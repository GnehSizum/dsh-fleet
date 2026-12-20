import { isDeepStrictEqual } from 'node:util'
import { matchesTree } from '../app/evidence-binding.ts'
import { compareModels, modelIdentity } from '../app/model-identity.ts'
import { verifierPrefix } from '../app/verifier.ts'
import { acceptanceFor, bindingFor } from './coordination.ts'
import { sameReport } from '../store/identity.ts'
import { redactedJson } from '../app/redact.ts'
import { knownUsage, sumKnown, summarizeEvents, usageSince, type CostRow } from '../store/cost.ts'
import type { TicketStore } from '../store/db.ts'
import { recordedTree } from './snapshot.ts'
import { isTerminal, summarizeTeam, type Task, type Team } from './state.ts'

function costs(events: CostRow[], missingAttempts: number) {
  const { total, stages } = summarizeEvents(events)
  const metrics = ({ count, inputTokens, outputTokens, totalTokens, unknownUsage, durationMs, failed }: typeof total) => ({
    count, inputTokens, outputTokens, totalTokens, unknownUsage, durationMs: count ? durationMs : null, failed,
  })
  return {
    total: metrics(total), missingAttempts,
    stages: Object.fromEntries(Object.entries(stages).map(([stage, value]) => [stage, value.count ? metrics(value) : null])),
  }
}

// Recheck persisted proofs, never run commands or infer isolation from today's deployment.
function ticketReasons(team: Team, task: Task, store: TicketStore, tree: ReturnType<typeof recordedTree>) {
  const attempt = task.attempts.at(-1)
  if (task.state !== 'succeeded') return [isTerminal(task.state) ? 'task_failed' : 'task_pending']
  if (!attempt?.ticketId || !attempt.runId || !attempt.reportId || !attempt.generation) return ['missing_attempt']
  const { ticketId, runId, generation, reportId, evidenceDigest } = attempt
  const reasons: string[] = []
  const ticket = store.getTicket(ticketId)
  const run = store.getRun(runId)
  const view = store.latestReportView(ticketId)
  if (!ticket || !run || !view || ticket.currentRunId !== runId || ticket.generation !== generation ||
      run.ticketId !== ticketId || run.generation !== generation || !sameReport(view, run, reportId) ||
      run.finishedAt === null || !['ready', 'done'].includes(run.outcome ?? '') || run.kind !== task.executor ||
      (task.model && run.model !== task.model) || view.report.state !== 'ready' || !['ready', 'done'].includes(ticket.state) ||
      ticket.baseCommit !== attempt.baseCommit || ticket.repo !== team.repo || ticket.kind !== task.executor ||
      store.teamBinding(ticketId, generation) !== JSON.stringify(bindingFor(team, task, attempt))) reasons.push('binding_mismatch')
  if (!evidenceDigest || store.teamAudit(ticketId, 'team_evidence', generation) !== evidenceDigest ||
      store.teamAudit(ticketId, 'team_accepted', generation) !== acceptanceFor(attempt)) reasons.push('stale_evidence')
  // Fail closed unless the exact run has its own isolation receipt; do not rely on a rolling audit window.
  if (task.executor === 'agy' && !store.hasAgyIsolationReceipt(ticketId, runId)) {
    reasons.push('agy_isolation_unproven')
  }
  if (!attempt.gate0Passed) reasons.push('gate0_unproven')
  if (tree?.diffstat.binaryFiles || (evidenceDigest && store.hasTruncatedEvidence(ticketId, reportId, evidenceDigest))) {
    reasons.push('truncated_evidence')
  }
  const mode = evidenceDigest && store.verificationInfo(ticketId, reportId, evidenceDigest)
  if (!mode || mode.isolation !== 'bwrap' || mode.verificationLevel !== 'isolated') reasons.push('isolation_unproven')
  const review = store.teamReview(ticketId, runId)
  if (!review || !review.reviewer?.startsWith(verifierPrefix) || !attempt.reviewRequestId) reasons.push('missing_verifier')
  else {
    if (review.requestId !== attempt.reviewRequestId || !sameReport(review, { runId, generation }, reportId) ||
        review.evidenceDigest !== evidenceDigest || !matchesTree(review, tree) || review.baseCommit !== ticket?.baseCommit ||
        store.teamAudit(ticketId, 'team_verifier_failed', generation)) reasons.push('review_mismatch')
    const builder = review.models?.builder
    const models = compareModels(modelIdentity(builder?.provider, builder?.model),
      modelIdentity(review.models?.verifier?.provider, review.model))
    if (!models.crossFamily || !isDeepStrictEqual(models, review.models) || (run?.model && run.model !== builder?.model)) {
      reasons.push('cross_family_unproven')
    }
    if (review.degraded || !review.productionAccepted || !attempt.productionAccepted ||
        attempt.reviewVerdict !== 'passed' || review.verdict !== 'passed') reasons.push('review_not_accepted')
  }
  const integrated = team.integrationResult?.tasks.find(t => t.taskKey === task.taskKey)
  if (team.integrationResult?.status === 'passed' && (!tree || integrated?.ticketId !== ticketId ||
      !isDeepStrictEqual(integrated, { ...tree, taskKey: task.taskKey, ticketId }))) reasons.push('integration_tree_mismatch')
  return reasons
}

function productionDecision(team: Team, store: TicketStore, tasks: { productionReasons: string[] }[]) {
  const { approval, planDigest, teamId, verificationPolicy: policy, integrationResult: result } = team
  const reasons = new Set<string>()
  const failed = isTerminal(team.state) && team.state !== 'succeeded'
  if (team.state !== 'succeeded') reasons.add(failed ? 'team_failed' : 'team_pending')
  if (!tasks.length) reasons.add('missing_tasks')
  if (!approval || !('approvalId' in approval)) reasons.add('missing_approval')
  else {
    const receipt = store.getVersionedSetting('team.approval.' + approval.approvalId)
    if (receipt.revision !== 1 || receipt.value !== JSON.stringify({ teamId, planDigest, approval })) reasons.add('approval_mismatch')
  }
  if (!policy) reasons.add('missing_verification_policy')
  if (!policy?.requireGate0) reasons.add('gate0_not_required')
  if (!policy?.requireVerifier) reasons.add('verifier_not_required')
  if (!team.integration?.checks.length) reasons.add('integration_not_configured')
  else if (result?.status !== 'passed') reasons.add(result?.status === 'failed' ? 'integration_failed' : 'integration_unproven')
  for (const task of tasks) for (const reason of task.productionReasons) reasons.add(reason)
  const status = failed || result?.status === 'failed' || reasons.has('task_failed') ? 'rejected' as const
    : reasons.size ? 'unproven' as const : 'accepted' as const
  return { status, reasons: [...reasons] }
}

export type NextResponsible = 'host' | 'scheduler' | 'executor' | 'gate0' | 'verifier' | 'dependency' | 'none'

function nextResponsible(team: Team, task: Task): NextResponsible {
  if (task.frozenReason || team.stopReason) return 'host'
  if (task.state === 'succeeded') return 'none'
  if (task.state === 'running') return 'executor'
  if (task.state === 'waiting') {
    if (task.waitReason === 'gate0') return 'gate0'
    if (task.waitReason === 'verifier') return 'verifier'
    return 'host'
  }
  if (task.state !== 'queued') return 'host'
  const byKey = new Map(team.tasks.map(item => [item.taskKey, item.state]))
  if (task.dependsOn?.some(key => byKey.get(key) !== 'succeeded')) return 'dependency'
  return 'scheduler'
}

export function teamReport(team: Team, store: TicketStore) {
  const summary = summarizeTeam(team)
  const events: CostRow[] = []
  const intervals: { at: number; change: number }[] = []
  const counted = new Map<string, number | null>()
  let missing = 0
  let lateUsage = 0
  const tasks = team.tasks.map(task => {
    const taskEvents: CostRow[] = []
    let missingAttempts = 0
    const attempts = task.attempts.map(({ initial, ...attempt }) => {
      const run = attempt.runId ? store.getRun(attempt.runId) : undefined
      const ticketId = attempt.ticketId ?? run?.ticketId ?? null
      const ticket = ticketId ? store.getTicket(ticketId) : undefined
      const view = ticket && store.latestReportView(ticket.id)
      const reportId = attempt.reportId ?? (view && view.runId === run?.runId ? view.reportId : null)
      const latest = ticket && (team.verificationPolicy?.requireVerifier
        ? run && attempt.reviewRequestId && store.teamReview(ticket.id, run.runId)
        : store.latestReview(ticket.id, run?.runId))
      const review = latest && run && sameReport(latest, run, reportId) ? latest : null
      const evidenceDigest = review?.evidenceDigest ?? attempt.evidenceDigest
      const verification = ticketId && reportId && evidenceDigest && store.verificationInfo(ticketId, reportId, evidenceDigest)
      const cost = ticket && run && run.ticketId === ticket.id ? store.costSummary(ticket.id, { runId: run.runId }) : null
      const known = run && ticket && cost ? knownUsage(store, ticket.id, run.runId, cost.events) : null
      const late = isTerminal(team.state) ? usageSince(known, attempt.tokens) : 0
      if (run && cost && !counted.has(run.runId)) {
        counted.set(run.runId, known)
        lateUsage += late
        taskEvents.push(...cost.events)
        if (run.startedAt !== null) {
          intervals.push({ at: run.startedAt, change: 1 })
          if (run.finishedAt !== null) intervals.push({ at: run.finishedAt, change: -1 })
        }
      }
      if (!cost) missingAttempts++
      return {
        ...attempt, knownTokens: known, lateUsage: late, ticketId, reportId, worktree: ticket?.cwd ?? null, branch: ticket?.branch ?? null,
        baseCommit: attempt.baseCommit ?? ticket?.baseCommit ?? null, upstream: attempt.upstream ?? null,
        review: review && { reviewer: review.reviewer, verdict: review.verdict, createdAt: review.createdAt,
          reportId, runId: review.runId, generation: review.generation, degraded: review.degraded },
        reviewVerdict: review?.verdict ?? attempt.reviewVerdict,
        evidenceDigest, ...verification,
        productionAccepted: team.verificationPolicy?.requireVerifier ? attempt.productionAccepted : review?.productionAccepted ?? attempt.productionAccepted,
        cost: costs(cost?.events ?? [], cost ? 0 : 1),
      }
    })
    events.push(...taskEvents)
    missing += missingAttempts
    const last = attempts.at(-1)
    const tree = last?.ticketId ? recordedTree(store, last.ticketId) : null
    const failure = task.baselineConflicts && team.audit?.find(e => e.action === 'baseline_failed' && e.taskKey === task.taskKey)
    const durations = sumKnown(attempts.map(a => a.elapsedMs))
    return {
      productionReasons: ticketReasons(team, task, store, tree),
      nextResponsible: nextResponsible(team, task),
      agyIsolationConfirmed: task.executor === 'agy' && last?.ticketId && last.runId
        ? store.hasAgyIsolationReceipt(last.ticketId, last.runId) : null,
      waitReason: task.waitReason ?? null, taskKey: task.taskKey, title: task.title, state: task.state, ownedPaths: task.ownedPaths,
      executor: task.executor, dependsOn: task.dependsOn ?? null, mode: task.mode, model: task.model, effort: task.effort,
      budgetTokens: task.budgetTokens, frozenReason: task.frozenReason ?? null, ticketId: last?.ticketId ?? null,
      worktree: last?.worktree ?? null, branch: last?.branch ?? null, baseCommit: last?.baseCommit ?? tree?.baseCommit ?? null,
      upstream: last?.upstream ?? failure?.upstream ?? null, baselineConflicts: task.baselineConflicts ?? null,
      head: tree?.head ?? null, files: tree?.files ?? null, diffstat: tree?.diffstat ?? null,
      reportId: last?.reportId ?? null, review: last?.review ?? null, reviewVerdict: last?.reviewVerdict ?? null,
      ...(last?.isolation && { isolation: last.isolation, verificationLevel: last.verificationLevel }),
      evidenceDigest: last?.evidenceDigest ?? null, productionAccepted: last?.productionAccepted ?? null,
      elapsedMs: durations.sum, missingDurations: durations.missing,
      attempts, cost: costs(taskEvents, missingAttempts),
    }
  })
  // Measure execution intervals, not reservations queued behind a scheduler slot.
  let peakConcurrency = intervals.length ? 1 : 0
  let active = 0
  for (const { change } of intervals.sort((a, b) => a.at - b.at || a.change - b.change)) {
    active += change
    peakConcurrency = Math.max(peakConcurrency, active)
  }
  const endedAt = isTerminal(team.state) ? team.updatedAt : null
  const result = team.integrationResult
  const knownTokens = sumKnown(counted.values()).sum
  const cost = costs(events, missing)
  const attempts = tasks.flatMap(task => task.attempts)
  const reasons: string[] = []
  if (!attempts.length || missing || tasks.some(task => !task.attempts.length) ||
      attempts.some(a => !a.cost.total.count || a.tokens === null || a.knownTokens === null)) reasons.push('missing_usage')
  if (cost.total.unknownUsage) reasons.push('unknown_usage')
  if (lateUsage) reasons.push('late_usage')
  if (attempts.some(a => a.knownTokens !== null && a.knownTokens < (a.tokens ?? 0))) reasons.push('usage_mismatch')
  const report = {
    production: productionDecision(team, store, tasks),
    metering: { status: reasons.length ? 'unknown' as const : 'complete' as const, reasons },
    status: 200, teamId: team.teamId, schemaVersion: team.schemaVersion, state: team.state, repo: team.repo,
    baseCommit: team.baseCommit ?? null, approval: team.approval ?? null, planDigest: team.planDigest ?? null,
    maxConcurrency: team.maxConcurrency ?? null, verificationPolicy: team.verificationPolicy ?? null, knownTokens, lateUsage,
    totalBudgetTokens: team.totalBudgetTokens ?? null, integrationPlan: team.integration ?? null,
    foreman: summary.foreman ?? null, frozen: summary.frozen, stopReason: team.stopReason ?? null,
    cancelledByHost: !!team.cancelledByHost, serialFallbacks: summary.serialFallbacks ?? 0, peakConcurrency,
    integration: result ? { ...result, dependencyPaths: result.dependencyPaths ?? null }
      : summary.integration ?? { status: 'skipped', reason: 'not_configured' },
    startedAt: team.createdAt, endedAt, elapsedMs: Math.max(0, (endedAt ?? Date.now()) - team.createdAt),
    integrationMs: result?.endedAt ? result.endedAt - result.startedAt : null,
    partialFailure: summary.partialFailure, tasks, cost,
    stops: team.audit?.filter(row => ['team_budget', 'team_stop', 'team_cancel', 'ticket_cancel', 'team_freeze'].includes(row.action)) ?? [],
  }
  return JSON.parse(redactedJson(report)) as typeof report
}
