import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { compareModels, modelIdentity } from '../app/model-identity.ts'
import type { FleetRuntime } from '../app/runtime.ts'
import type { Scheduler } from '../app/scheduler.ts'
import { verifierPrefix } from '../app/verifier.ts'
import type { DeploymentConfig } from '../deployment.ts'
import { frozenExpiry, type TeamBinding, type Ticket, type TicketStore } from '../store/db.ts'
import { pathsConflict } from '../worktree/path-leases.ts'
import { approvedPlan } from './approval.ts'
import { prepareBaseline } from './composition.ts'
import { acceptanceFor, bindingFor, TeamCoordinator, ticketState } from './coordination.ts'
import { beginIntegration, integrate, removeSnapshot, snapshotPath, type Integration } from './integration.ts'
import { pathsUnchanged, serialReason, type PlanInput, type PlannedTask, type RequestedTask } from './plan.ts'
import { knownUsage } from './report.ts'
import { isStatic, isTerminal, type Attempt, type StaticTask, type StaticTeam, type Team } from './state.ts'

type Evidence = Extract<Awaited<ReturnType<FleetRuntime['evidence']>>, { status: 200 }> & { patchDigest: string }
type Proofs = Map<string, Evidence | undefined>

interface Host {
  evidence(ticket: Ticket, signal: AbortSignal): Promise<Evidence | undefined>
  resolve(task: RequestedTask, session: string): Pick<PlannedTask, 'model' | 'effort'>
  create(ticketId: string, task: PlannedTask, repo: string, session: string, binding: TeamBinding): Ticket
  error(error: unknown): void
}

interface Watch {
  team: StaticTeam
  subscriptions: Map<string, () => void>
  detach(): void
  dirty: boolean
  running?: Promise<void>
  integration?: { controller: AbortController; work?: Promise<Integration> }
}

type Fault = { reason: string; taskKey?: string }

export class Foreman extends TeamCoordinator {
  private readonly watches = new Map<string, Watch>()
  private readonly shutdown = new AbortController()
  private closed = false
  private recovered = false
  recoveryFailure?: { stage: 'reconcile' | 'resume'; at: number }

  constructor(private readonly config: DeploymentConfig, store: TicketStore, scheduler: Scheduler, private readonly host: Host) {
    super(config, store, scheduler)
  }

  get available() {
    return this.recovered && !this.closed
  }

  async start(input: PlanInput, session: string) {
    if (!this.available) throw new Error('Foreman unavailable')
    const plan = await approvedPlan(input, session, this.config, repo => this.worktrees.resolveBase(repo, this.shutdown.signal))
    for (const task of plan.tasks) {
      const { model, effort } = this.host.resolve(task, session)
      if (task.model !== model || task.effort !== effort) throw new Error('Approved model changed')
    }
    const { teamId, planDigest, approval, baseCommit } = plan
    const now = Date.now()
    const team = await this.create({
      ...plan, schemaVersion: 2, createdAt: now, updatedAt: now, state: 'queued',
      tasks: plan.tasks.map(task => ({ ...task, state: 'queued', attempts: [] })),
      audit: [{ action: 'team_approved', approval, baseCommit, actor: approval.approvedBy, reason: approval.reason, at: now, planDigest, tickets: [] }],
    }, () => {
      // Burn the approval before publication. A crash can require reapproval,
      // but even a lost ledger must not permit a second start.
      const receipt = { teamId, planDigest, approval }
      const claim = this.store.updateVersionedSetting('team.approval.' + approval.approvalId, before => before === undefined
        ? { value: JSON.stringify(receipt), actor: approval.approvedBy, action: 'team_approved', before: null, after: receipt }
        : undefined)
      if (!claim) throw new Error('Replayed approval')
    })
    this.watch(team)
    return { teamId, planDigest }
  }

  async resume() {
    const pending: Team[] = []
    for (const team of await this.listTeams()) {
      if (this.watches.has(team.teamId)) continue
      if (isStatic(team) && team.integrationResult?.status === 'running') {
        // The process may have exited after executing any subset of the checks.
        // An outstanding claim is never permission to replay it.
        await this.update(team.teamId, async current => {
          if (!isStatic(current) || current.integrationResult?.status !== 'running') return
          const result = current.integrationResult
          result.reason = 'interrupted'
          await removeSnapshot(snapshotPath(this.config.stateDir, team.teamId, result))
            .catch(() => { result.reason = 'cleanup_failed' })
          this.finishIntegration(current, result)
        })
      } else pending.push(team)
    }
    // Do not dispatch a prefix if a later integration cannot be reconciled.
    for (const team of pending) this.watch(team)
    this.recovered = true
  }

  async close() {
    this.closed = true
    this.shutdown.abort()
    const watches = [...this.watches.values()]
    for (const watch of watches) {
      watch.integration?.controller.abort()
      watch.detach()
    }
    await Promise.allSettled(watches.map(watch => watch.running))
  }

  private watch(team: Team) {
    if (this.closed || !isStatic(team) || isTerminal(team.state) || this.watches.has(team.teamId)) return
    const unsubscribe = this.changes.subscribe(team.teamId, () => this.wake(watch))
    const watch: Watch = {
      team, dirty: false, subscriptions: new Map(),
      detach: () => {
        unsubscribe()
        for (const off of watch.subscriptions.values()) off()
        this.watches.delete(team.teamId)
      },
    }
    this.watches.set(team.teamId, watch)
    this.subscribe(watch)
    this.wake(watch)
  }

  private subscribe(watch: Watch) {
    // Completed siblings may still accrue verification or notification costs.
    for (const attempt of watch.team.tasks.flatMap(t => t.attempts)) {
      const id = attempt.ticketId
      if (id && !watch.subscriptions.has(id)) {
        watch.subscriptions.set(id, this.store.changes.subscribe(id, () => {
          if (watch.integration) {
            try {
              if (this.observe(watch.team, false)) watch.integration.controller.abort()
            } catch {
              watch.integration.controller.abort()
            }
          }
          this.wake(watch)
        }))
      }
    }
  }

  private wake(watch: Watch) {
    if (this.closed || this.watches.get(watch.team.teamId) !== watch) return
    watch.dirty = true
    if (watch.running) return
    watch.running = this.drain(watch).catch(error => {
      watch.detach()
      if (this.closed) return
      // An unreadable ledger must never authorize another launch.
      for (const task of watch.team.tasks) {
        const id = task.attempts.at(-1)?.ticketId
        if (id && !isTerminal(task.state)) this.scheduler.abortTeamJob(id, 'Team ledger unavailable')
      }
      this.host.error(error)
    }).finally(() => {
      watch.running = undefined
      if (watch.dirty && this.watches.has(watch.team.teamId)) this.wake(watch)
    })
  }

  private async drain(watch: Watch) {
    let prepared: { key: string; baseline: Awaited<ReturnType<typeof prepareBaseline>> } | undefined
    while (watch.dirty && !this.closed) {
      watch.dirty = false
      const requestId = randomUUID()
      // Git inspection never holds the ledger writer or starts a verifier.
      const proofs = await this.proofs(watch.team)
      const { team, ticket, claim, candidate } = await this.update(watch.team.teamId, async team => {
        if (!isStatic(team) || team.planDigest !== watch.team.planDigest ||
            watch.team.tasks.some((task, index) => task.attempts.some((a, i) =>
              a.requestId !== team.tasks[index].attempts[i]?.requestId))) {
          throw new Error('Static plan or reservation changed')
        }
        if (isTerminal(team.state) || team.integrationResult || this.closed) return { team }
        const fault = this.observe(team, true, proofs)
        if (fault) {
          await this.halt(team, fault)
          return { team }
        }
        if (team.integration?.checks.length && team.tasks.every(t => t.state === 'succeeded')) {
          const tickets = team.tasks.map(t => t.attempts.at(-1)!.ticketId!)
          if (tickets.some(id => this.store.teamAudit(id, 'integration_started'))) {
            await this.halt(team, { reason: 'integration_claim_exists' })
            return { team }
          }
          team.integrationResult = beginIntegration(team)
          this.audit(team, 'integration_started', team.integrationResult.id, tickets, undefined, 'foreman')
          watch.integration = { controller: new AbortController() }
          return { team, claim: watch.integration }
        }
        const task = this.candidate(team)
        if (!task) return { team }
        const previous = task.attempts.at(-1)
        const baseline = previous?.retry ? { baseCommit: previous.baseCommit!, upstream: previous.upstream! }
          : !task.dependsOn.length && team.baseCommit ? { baseCommit: team.baseCommit, upstream: [] }
          : prepared?.key === task.taskKey ? prepared.baseline : undefined
        if (!baseline) return { team, candidate: task }
        if (!await this.reserve(team, task, requestId, baseline)) return { team }
        // Publish the marked ticket before the ledger references it, so even
        // immediate wait/cancel can verify ownership. Only enqueue after fsync.
        // Recovery rejects a ticket left between these two commits.
        const attempt = task.attempts.at(-1)!
        try {
          const binding = bindingFor(team, task, attempt)
          if (previous?.retryKind === 'rework') {
            const ticket = this.store.queueTeamRework(this.store.getTicket(attempt.ticketId!)!, previous.reviewRequestId!,
              binding, Math.min(team.verificationPolicy!.maxReworks, this.config.review.maxReworks))
            if (ticket) return { team, ticket }
            // No SQL reservation was made, so discard only the unpublished claim.
            task.attempts.pop()
            team.audit!.pop()
            previous.retry = false
            delete previous.retryKind
            task.state = 'failed'
            await this.halt(team, { reason: 'rework_rejected', taskKey: task.taskKey })
            return { team }
          }
          const ticket = this.host.create(attempt.ticketId!, task, team.repo, team.initiatorSession, binding)
          return { team, ticket }
        } catch (error) {
          this.host.error(error)
          await this.halt(team, this.observe(team) ?? { reason: 'dispatch_failed', taskKey: task.taskKey })
          return { team }
        }
      }, requestId)
      watch.team = team
      // Git inspection can be slow. Let cancellation and other teams take the
      // writer lock, then repeat admission against the latest durable ledger.
      if (candidate && isStatic(team)) {
        const baseline = await prepareBaseline(team, candidate, this.store, this.worktrees, this.config.stateDir, this.shutdown.signal)
        prepared = { key: candidate.taskKey, baseline }
        watch.dirty = true
        continue
      }
      prepared = undefined
      if (claim && isStatic(team)) {
        // Run only after the claim is durable, outside the shared ledger lock.
        if (this.closed) claim.controller.abort()
        claim.work = integrate(team, this.store, this.worktrees, this.config, claim.controller.signal)
        const result = await claim.work
        await this.update(team.teamId, async current => {
          if (!isStatic(current) || current.integrationResult?.id !== result.id ||
              current.integrationResult.status !== 'running') return
          const fault = this.observe(current)
          if (fault) {
            if (result.reason !== 'cleanup_failed') result.reason = fault.reason
            await this.halt(current, fault)
          }
          this.finishIntegration(current, result)
        })
        return watch.detach()
      }
      if (isTerminal(team.state) || team.stopReason || this.closed) return watch.detach()
      if (!ticket) continue
      this.subscribe(watch)
      const approved = () => {
        if (this.closed || this.watches.get(team.teamId) !== watch) return false
        try {
          return !this.observe(watch.team, false)
        } catch {
          return false
        }
      }
      void this.scheduler.enqueue(ticket, approved).catch(error => {
        if (this.closed) return
        this.scheduler.freeze(ticket.id)
        this.wake(watch)
        this.host.error(error)
      })
    }
  }

  protected override async cancelIntegration(team: StaticTeam) {
    const active = this.watches.get(team.teamId)?.integration
    active?.controller.abort()
    // Only wait for process exit and cleanup here. Publishing the result also
    // needs the writer lock, which this cancellation already owns.
    const result = await active?.work ?? team.integrationResult!
    if (result.reason !== 'cleanup_failed') result.reason = 'host_cancel'
    this.finishIntegration(team, result)
  }

  private finishIntegration(team: StaticTeam, result: Integration) {
    result.endedAt = Math.max(Date.now(), result.startedAt)
    result.status = result.reason ? 'failed' : 'passed'
    team.integrationResult = result
    const tickets = team.tasks.map(t => t.attempts.at(-1)!.ticketId!)
    if (result.reason && !team.stopReason) {
      team.stopReason = 'integration_' + result.reason
      this.audit(team, 'team_stop', team.stopReason, tickets, undefined, 'foreman')
    }
    this.audit(team, 'integration_finished', result.reason ?? 'passed', tickets, undefined, 'foreman')
    this.store.appendAudit(tickets[0], 'foreman', 'integration_result', JSON.stringify(result))
  }

  private candidate(team: StaticTeam) {
    const active = team.tasks.filter(t => t.state === 'running')
    if (active.length >= Math.min(2, team.maxConcurrency, this.maxConcurrency)) return
    const succeeded = new Set(team.tasks.filter(t => t.state === 'succeeded').map(t => t.taskKey))
    const task = team.tasks.find(t => t.state === 'waiting' && t.attempts.at(-1)?.retry) ??
      team.tasks.find(t => t.state === 'queued' && !t.attempts.length && t.dependsOn.every(key => succeeded.has(key)))
    if (!task) return
    if (active.length) {
      const reason = serialReason(active[0], task)
      if (reason) {
        const id = active[0].attempts.at(-1)!.ticketId!
        if (!team.audit!.some(a => a.action === 'team_serial' && a.taskKey === task.taskKey && a.tickets.includes(id))) {
          this.audit(team, 'team_serial', reason, [id], task.taskKey, 'foreman')
        }
        return
      }
    }
    return task
  }

  private async reserve(team: StaticTeam, task: StaticTask, requestId: string,
    baseline: Awaited<ReturnType<typeof prepareBaseline>>) {
    if (baseline.conflicts) {
      const reason = 'baseline_' + baseline.conflicts[0].reason
      task.state = 'failed'
      task.baselineConflicts = baseline.conflicts
      const tickets = team.tasks.filter(t => task.dependsOn.includes(t.taskKey)).map(t => t.attempts.at(-1)!.ticketId!)
      const entry = { actor: 'foreman', action: 'baseline_failed' as const, at: Date.now(), tickets, reason,
        taskKey: task.taskKey, conflicts: baseline.conflicts, upstream: baseline.upstream }
      team.audit!.push(entry)
      for (const id of tickets) this.store.appendAudit(id, 'foreman', entry.action, JSON.stringify({ teamId: team.teamId, ...entry }))
      await this.halt(team, { reason, taskKey: task.taskKey })
      return
    }
    const previous = task.attempts.at(-1)
    const rework = previous?.retryKind === 'rework'
    const ticketId = rework ? previous.ticketId! : randomUUID()
    const generation = rework ? previous.generation! + 1 : null
    const attempt = this.beginAttempt(team, task, requestId, { ticketId, runId: null, generation })
    attempt.baseCommit = baseline.baseCommit
    attempt.upstream = baseline.upstream
    team.audit!.push({ actor: 'foreman', action: 'team_dispatch', at: Date.now(), tickets: [ticketId],
      reason: requestId, taskKey: task.taskKey, planDigest: team.planDigest,
      baseCommit: baseline.baseCommit, upstream: baseline.upstream })
    return true
  }

  private async proofs(team: StaticTeam) {
    const proofs: Proofs = new Map()
    const policy = team.verificationPolicy
    if (!policy?.requireGate0 && !policy?.requireVerifier) return proofs
    for (const task of team.tasks) {
      const attempt = task.attempts.at(-1)
      if (!attempt || isTerminal(attempt.state) || task.frozenReason) continue
      const ticket = this.store.getTicket(attempt.ticketId!)
      if (!ticket?.currentRunId || ticket.state !== 'ready') continue
      const receipt = this.store.teamAudit(ticket.id, 'team_evidence', ticket.generation)
      if (!receipt) continue
      // Sibling progress must not trigger another Git scan while only the reviewer is outstanding.
      if (task.waitReason === 'verifier' && attempt.evidenceDigest === receipt &&
          !this.store.latestReview(ticket.id, ticket.currentRunId)) continue
      proofs.set(ticket.currentRunId, await this.host.evidence(ticket, this.shutdown.signal))
    }
    return proofs
  }

  private gate(team: StaticTeam, ticket: Ticket, attempt: Attempt, proofs: Proofs) {
    const policy = team.verificationPolicy
    if (!policy?.requireGate0 && !policy?.requireVerifier) return {}
    const { id, generation, currentRunId: runId } = ticket
    if (!runId || ticket.state !== 'ready') return { failure: 'missing_evidence' }
    if (policy.requireVerifier && this.store.teamAudit(id, 'team_verifier_failed', generation)) {
      return { failure: 'verifier_failed' }
    }
    const view = this.store.latestReportView(id)!
    if (attempt.reportId && attempt.reportId !== view.reportId) return { failure: 'stale_report' }
    attempt.reportId = view.reportId
    if (!proofs.has(runId)) {
      const verifier = policy.requireVerifier && (!policy.requireGate0 || attempt.gate0Passed)
      return { wait: verifier ? 'verifier' as const : 'gate0' as const }
    }
    const evidence = proofs.get(runId)
    if (!evidence || evidence.ticketId !== id || evidence.runId !== runId || evidence.generation !== generation ||
        evidence.reportId !== view.reportId || evidence.baseCommit !== ticket.baseCommit ||
        this.store.teamAudit(id, 'team_evidence', generation) !== evidence.evidenceDigest) return { failure: 'stale_evidence' }
    attempt.evidenceDigest = evidence.evidenceDigest
    if (evidence.scope.violations.length) return { failure: 'scope_violation' }
    if (evidence.antiCheat.status === 'blocked') return { failure: 'anti_cheat_blocked' }
    if (evidence.integrityMismatch) return { failure: 'integrity_mismatch' }
    const { gate0, hostVerifiedTests, checksSummary, acceptanceChecks } = evidence
    const commands = [...new Set(ticket.context?.commands?.map(c => c.replace(/ +/g, ' ')))]
    attempt.gate0Passed = gate0.status === 'passed' && gate0.executed > 0 && gate0.executed === commands.length &&
      hostVerifiedTests.length === commands.length && hostVerifiedTests.every((t, i) =>
        t.command === commands[i] && t.status === 'completed' && t.exitCode === 0 && !!t.outputHash)
    if ((policy.requireGate0 || ticket.context?.commands?.length) && !attempt.gate0Passed) return { failure: 'gate0_failed' }
    if (checksSummary.failed || checksSummary.rejected || checksSummary.passed !== acceptanceChecks.length ||
        acceptanceChecks.some(c => c.status !== 'passed' || !c.outputHash)) return { failure: 'check_failed' }
    if (!policy.requireVerifier) return {}
    if (!this.store.latestReview(id, runId)) return { wait: 'verifier' as const }
    const review = this.store.teamReview(id, runId)
    if (!review?.reviewer?.startsWith(verifierPrefix) || review.generation !== generation || review.reportId !== view.reportId ||
        review.evidenceDigest !== evidence.evidenceDigest || review.patchDigest !== evidence.patchDigest ||
        review.baseCommit !== evidence.baseCommit || review.head !== evidence.head) return { failure: 'unbound_review' }
    attempt.reviewRequestId = review.requestId
    attempt.reviewVerdict = review.verdict
    attempt.productionAccepted = false
    const verifier = modelIdentity(review.models?.verifier?.provider, review.model)
    const models = compareModels(evidence.builder, verifier)
    if (!models.crossFamily || !isDeepStrictEqual(models, review.models) || review.degraded) return { failure: 'review_identity' }
    if (review.verdict === 'passed' && review.productionAccepted) {
      attempt.productionAccepted = true
      return {}
    }
    if (review.verdict === 'changes_requested' && review.requested &&
        generation <= Math.min(policy.maxReworks, this.config.review.maxReworks)) return { rework: true }
    return { failure: review.verdict === 'passed' ? 'review_not_accepted' : review.verdict }
  }

  // Settle every known run before deciding on success, integration or another reservation.
  private budget(team: StaticTeam, write: boolean) {
    let total = 0
    let fault: Fault | undefined
    const spending = new Map<string, number>()
    for (const task of team.tasks) {
      let used = 0
      for (const attempt of task.attempts) {
        const id = attempt.ticketId!
        const runId = attempt.runId ?? this.store.getTicket(id)?.currentRunId
        const tokens = (runId ? knownUsage(this.store, id, runId) : null) ?? attempt.tokens
        if (write) attempt.tokens = tokens
        // Late usage may exhaust the prior reservation while its successor is queued.
        if (used >= task.budgetTokens && !isTerminal(attempt.state) &&
            (!runId || !this.store.getRun(runId)?.modelSource)) fault = { taskKey: task.taskKey, reason: 'task_budget_exhausted' }
        used += tokens ?? 0
      }
      spending.set(task.taskKey, used)
      total += used
      if (used > task.budgetTokens) fault = { taskKey: task.taskKey, reason: 'task_budget_exceeded' }
    }
    if (total >= team.totalBudgetTokens) fault = { reason: 'team_budget_exhausted' }
    return { spending, fault }
  }

  // The scheduler uses the same checks synchronously before acquiring a lease
  // and immediately before launch. Only the ledger transaction can mutate state.
  private observe(team: StaticTeam, write = true, proofs: Proofs = new Map()): Fault | undefined {
    const { spending, fault: budget } = this.budget(team, write)
    let fault = budget
    if (team.stopReason) return { reason: team.stopReason }
    const frozen = this.store.listPathLeases(team.repo).filter(row => row.expiresAt === frozenExpiry)
    for (const task of team.tasks) {
      const { taskKey, frozenReason } = task
      const attempt = task.attempts.at(-1)
      if (frozenReason || (isTerminal(task.state) && task.state !== 'succeeded')) {
        fault ??= { taskKey, reason: frozenReason ?? attempt?.error ?? task.state }
      }
      const conflict = !isTerminal(task.state) && frozen.some(row => row.ticketId !== attempt?.ticketId &&
        task.leasePaths.some(path => pathsConflict(row.path, path)))
      if (conflict) fault ??= { taskKey, reason: 'path_frozen' }
      if (!attempt) {
        if (conflict || !pathsUnchanged(team.repo, task)) {
          const reason = conflict ? 'path_frozen' : 'lease_mismatch'
          fault ??= { taskKey, reason }
          if (write && task.state === 'queued') {
            task.state = 'failed'
            task.frozenReason = reason
            this.audit(team, 'team_freeze', reason, [], taskKey)
          }
        }
        continue
      }
      const id = attempt.ticketId!
      const binding = this.inspect(team, task, attempt)
      if (typeof binding === 'string' || this.scheduler.isFrozen(id)) {
        const reason = frozenReason ?? (typeof binding === 'string' ? binding : 'stop_unconfirmed')
        fault ??= { taskKey, reason }
        if (write && !frozenReason) {
          delete task.waitReason
          if (binding === 'orphan' && !isTerminal(attempt.state)) {
            this.scheduler.abortTeamJob(id, reason)
            task.state = attempt.state = 'failed'
            attempt.error = 'orphan_attempt'
            attempt.endedAt = Math.max(Date.now(), team.updatedAt)
          } else this.freeze(team, task, attempt, reason)
        }
        continue
      }
      const { ticket, run } = binding
      const state = ticketState(ticket, run)
      const stopping = this.scheduler.teamStopReason(id)
      const exhausted = spending.get(taskKey)! >= task.budgetTokens
      if (attempt.retry) {
        if (exhausted) fault ??= { taskKey, reason: 'task_budget_exhausted' }
        continue
      }
      const transient = state === 'failed' && !stopping && !budget && !exhausted && run?.outcome === 'failed' &&
        task.attempts.length === 1 && team.verificationPolicy?.maxRetries &&
        this.store.teamAudit(id, 'team_transient', run.generation)
      if (stopping || (state && state !== 'succeeded' && !transient)) {
        const policy = run?.reason?.startsWith('policy_violation:')
        fault ??= { taskKey, reason: stopping ?? (policy ? 'policy_violation' : state === 'waiting' ? ticket.state : state!) }
      }
      if (!write || isTerminal(attempt.state)) continue
      if (run) {
        attempt.runId ??= run.runId
        attempt.generation ??= run.generation
      }
      if (!state) continue
      const gate = state === 'succeeded' && !budget ? this.gate(team, ticket, attempt, proofs) : {}
      if (gate.wait) {
        task.state = attempt.state = 'waiting'
        task.waitReason = gate.wait
        continue
      }
      const failure = budget?.reason ?? gate.failure ?? (gate.rework && exhausted ? 'task_budget_exhausted' : undefined)
      if (failure) fault ??= { taskKey, reason: failure }
      const retryKind = transient ? 'transient' : gate.rework && !failure ? 'rework' : undefined
      const target = state === 'succeeded' && (failure || retryKind) ? 'failed' : state
      this.sync(team, task, attempt, ticket, run, target)
      if (target === 'succeeded' && (team.verificationPolicy?.requireGate0 || team.verificationPolicy?.requireVerifier)) {
        this.store.appendAudit(id, 'foreman', 'team_accepted', acceptanceFor(attempt))
      }
      if (failure || retryKind === 'rework') attempt.stopReason = failure ?? 'changes_requested'
      if (retryKind) {
        attempt.retry = true
        attempt.retryKind = retryKind
        task.state = 'waiting'
        this.audit(team, transient ? 'team_retry' : 'team_rework', transient || 'changes_requested', [id], taskKey, 'foreman')
      } else this.audit(team, 'team_reconcile', failure ?? ticket.state, [id], taskKey, 'foreman')
    }
    return fault
  }

  protected override async afterReconcile(team: Team) {
    if (!isStatic(team)) return
    const fault = this.observe(team)
    if (fault) await this.halt(team, fault)
  }

  private async halt(team: StaticTeam, { reason, taskKey }: Fault) {
    if (!team.stopReason) {
      team.stopReason = reason
      const tickets = team.tasks.flatMap(task => task.attempts.map(attempt => attempt.ticketId!))
      this.audit(team, reason.includes('budget') ? 'team_budget' : 'team_stop', reason, tickets, taskKey, 'foreman')
    }
    await this.cascade(team, reason)
  }
}
