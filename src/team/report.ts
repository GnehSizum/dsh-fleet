import { redactedJson } from '../app/redact.ts'
import { summarizeEvents } from '../store/cost.ts'
import type { TicketStore } from '../store/db.ts'
import { recordedTree } from './snapshot.ts'
import { isTerminal, summarizeTeam, type Team } from './state.ts'

type Events = Parameters<typeof summarizeEvents>[0]

// run_usage is per step, while costSummary groups steps and removes replays.
// Count a notification delivery only once when its usage arrives separately.
export function knownUsage(store: TicketStore, ticketId: string, runId: string,
  events = store.costSummary(ticketId, { runId })?.events ?? []) {
  let sum = store.knownTokens(ticketId, 'executor', runId)
  const notices = store.knownTokens(ticketId, 'notification', runId)
  if (notices !== null) sum = (sum ?? 0) + notices
  for (const event of events) {
    if (['builder', 'retry', 'fallback'].includes(event.stage) || (event.stage === 'notification' && notices !== null)) continue
    if (event.totalTokens !== null || event.inputTokens !== null || event.outputTokens !== null) {
      sum = (sum ?? 0) + Math.max(event.totalTokens ?? 0, (event.inputTokens ?? 0) + (event.outputTokens ?? 0))
    }
  }
  return sum
}

function costs(events: Events, missingAttempts: number) {
  const { total, stages } = summarizeEvents(events)
  const metrics = ({ count, inputTokens, outputTokens, totalTokens, unknownUsage, durationMs, failed }: typeof total) => ({
    count, inputTokens, outputTokens, totalTokens, unknownUsage, durationMs: count ? durationMs : null, failed,
  })
  return {
    total: metrics(total), missingAttempts,
    stages: Object.fromEntries(Object.entries(stages).map(([stage, value]) => [stage, value.count ? metrics(value) : null])),
  }
}

export function teamReport(team: Team, store: TicketStore) {
  const summary = summarizeTeam(team)
  const events: Events = []
  const intervals: { at: number; change: number }[] = []
  const counted = new Set<string>()
  let missing = 0
  let knownTokens: number | null = null
  let lateUsage = 0
  const tasks = team.tasks.map(task => {
    const taskEvents: Events = []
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
      const review = latest && latest.runId === run?.runId && latest.generation === run.generation &&
        latest.reportId === reportId ? latest : null
      const evidenceDigest = review?.evidenceDigest ?? attempt.evidenceDigest
      const verification = ticketId && reportId && evidenceDigest && store.verificationInfo(ticketId, reportId, evidenceDigest)
      const cost = ticket && run && run.ticketId === ticket.id ? store.costSummary(ticket.id, { runId: run.runId }) : null
      const known = run && ticket && cost ? knownUsage(store, ticket.id, run.runId, cost.events) : null
      const late = isTerminal(team.state) && known !== null ? Math.max(0, known - (attempt.tokens ?? 0)) : 0
      if (run && cost && !counted.has(run.runId)) {
        if (known !== null) knownTokens = (knownTokens ?? 0) + known
        lateUsage += late
        counted.add(run.runId)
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
    const durations = attempts.flatMap(a => a.elapsedMs ?? [])
    return {
      waitReason: task.waitReason ?? null, taskKey: task.taskKey, title: task.title, state: task.state, ownedPaths: task.ownedPaths,
      executor: task.executor, dependsOn: task.dependsOn ?? null, mode: task.mode, model: task.model, effort: task.effort,
      budgetTokens: task.budgetTokens, frozenReason: task.frozenReason ?? null, ticketId: last?.ticketId ?? null,
      worktree: last?.worktree ?? null, branch: last?.branch ?? null, baseCommit: last?.baseCommit ?? tree?.baseCommit ?? null,
      upstream: last?.upstream ?? failure?.upstream ?? null, baselineConflicts: task.baselineConflicts ?? null,
      head: tree?.head ?? null, files: tree?.files ?? null, diffstat: tree?.diffstat ?? null,
      reportId: last?.reportId ?? null, review: last?.review ?? null, reviewVerdict: last?.reviewVerdict ?? null,
      ...(last?.isolation && { isolation: last.isolation, verificationLevel: last.verificationLevel }),
      evidenceDigest: last?.evidenceDigest ?? null, productionAccepted: last?.productionAccepted ?? null,
      elapsedMs: durations.length ? durations.reduce((a, b) => a + b) : null, missingDurations: attempts.length - durations.length,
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
  const report = {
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
    partialFailure: summary.partialFailure, tasks, cost: costs(events, missing),
    stops: team.audit?.filter(row => ['team_budget', 'team_stop', 'team_cancel', 'ticket_cancel', 'team_freeze'].includes(row.action)) ?? [],
  }
  return JSON.parse(redactedJson(report)) as typeof report
}
