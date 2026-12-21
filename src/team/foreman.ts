import { randomUUID } from 'node:crypto'
import type { Evidence } from '../app/evidence.ts'
import { redact } from '../app/redact.ts'
import { bindAgyApproval } from '../app/scheduler-policy.ts'
import type { Scheduler } from '../app/scheduler.ts'
import { evidenceLimits, type DeploymentConfig } from '../deployment.ts'
import { knownUsage } from '../store/cost.ts'
import { frozenExpiry, type TeamBinding, type Ticket, type TicketStore } from '../store/db.ts'
import { pathsConflict } from '../worktree/path-leases.ts'
import { approvedPlan } from './approval.ts'
import { prepareBaseline } from './composition.ts'
import { acceptanceFor, bindingFor, TeamCoordinator, ticketState } from './coordination.ts'
import { beginIntegration, integrate, removeSnapshot, snapshotPath, type Integration } from './integration.ts'
import { readTeam } from './ledger.ts'
import { pathsUnchanged, serialReason, teamAgyEnabled, type PlanInput, type PlannedTask, type RequestedTask } from './plan.ts'
import { isStatic, isTerminal, type StaticTask, type StaticTeam, type Team } from './state.ts'
import { teamGate, type Proofs } from './verification.ts'

interface Host {
  evidence(ticket: Ticket, signal: AbortSignal): Promise<Evidence | undefined>
  resolve(task: RequestedTask): Pick<PlannedTask, 'model' | 'effort'>
  create(ticketId: string, task: PlannedTask, repo: string, session: string, binding: TeamBinding): Ticket
  dispatched(ticket: Ticket): void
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
    if (this.quarantined.has(plan.teamId)) throw new Error('Team quarantined')
    for (const task of plan.tasks) {
      const { model, effort } = this.host.resolve(task)
      if (task.model !== model || task.effort !== effort) throw new Error('Approved model changed')
    }
    const { teamId, planDigest, approval, baseCommit } = plan
    const now = Date.now()
    const team = this.create({
      ...plan, schemaVersion: 2, createdAt: now, updatedAt: now, state: 'queued',
      tasks: plan.tasks.map(task => ({ ...task, state: 'queued', attempts: [] })),
      audit: [{ action: 'team_approved', approval, baseCommit, actor: approval.approvedBy, reason: approval.reason, at: now, planDigest, tickets: [] }],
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
        await this.coordinate(team.teamId, async current => {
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
      const { team, ticket, claim, candidate } = await this.update(watch.team.teamId, team => {
        if (!isStatic(team) || team.planDigest !== watch.team.planDigest ||
            watch.team.tasks.some((task, index) => task.attempts.some((a, i) =>
              a.requestId !== team.tasks[index].attempts[i]?.requestId))) {
          throw new Error('Static plan or reservation changed')
        }
        if (isTerminal(team.state) || team.integrationResult || this.closed) return { team }
        const fault = this.observe(team, true, proofs)
        if (fault) {
          this.recordStop(team, fault)
          return { team }
        }
        if (team.integration?.checks.length && team.tasks.every(t => t.state === 'succeeded')) {
          const tickets = team.tasks.map(t => t.attempts.at(-1)!.ticketId!)
          if (tickets.some(id => this.store.teamAudit(id, 'integration_started'))) {
            this.recordStop(team, { reason: 'integration_claim_exists' })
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
        if (!this.reserve(team, task, requestId, baseline)) return { team }
        // The ticket, audit marker and attempt commit together. Never enqueue
        // or emit a trace for a reservation rejected by a SQLite constraint.
        const attempt = task.attempts.at(-1)!
        const binding = bindingFor(team, task, attempt)
        if (previous?.retryKind === 'rework') {
          const ticket = this.store.queueTeamRework(this.store.getTicket(attempt.ticketId!)!, previous.reviewRequestId!,
            binding, Math.min(team.verificationPolicy!.maxReworks, this.config.review.maxReworks))
          if (ticket) return { team, ticket }
          task.attempts.pop()
          team.audit!.pop()
          previous.retry = false
          delete previous.retryKind
          task.state = 'failed'
          this.recordStop(team, { reason: 'rework_rejected', taskKey: task.taskKey })
          return { team }
        }
        const ticket = this.host.create(attempt.ticketId!, task, team.repo, team.initiatorSession, binding)
        return { team, ticket }
      })
      if (ticket && !ticket.generation) this.host.dispatched(ticket)
      if (team.stopReason && !isTerminal(team.state)) {
        // Persist the stop before signalling executors. Recovery completes an
        // interrupted cascade without admitting any new work.
        await this.coordinate(team.teamId, async current => {
          if (!isTerminal(current.state)) await this.cascade(current, team.stopReason!)
        })
        return watch.detach()
      }
      watch.team = team
      // Prepare Git objects outside the transaction, then repeat admission.
      if (candidate && isStatic(team)) {
        const baseline = await prepareBaseline(team, candidate, this.store, this.worktrees, this.config.stateDir, this.shutdown.signal, evidenceLimits(this.config).maxSnapshotBytes)
        prepared = { key: candidate.taskKey, baseline }
        watch.dirty = true
        continue
      }
      prepared = undefined
      if (claim && isStatic(team)) {
        // Run only after the claim commits.
        if (this.closed) claim.controller.abort()
        claim.work = integrate(team, this.store, this.worktrees, this.config, claim.controller.signal)
        const result = await claim.work
        await this.coordinate(team.teamId, async current => {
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
          // A queued slot can outlive the snapshot that reserved it. Recheck
          // the durable receipt and request at both scheduler admission points.
          return this.store.teamTransaction(db => {
            const current = readTeam(db, team.teamId)?.team
            return !!current && isStatic(current) && current.planDigest === team.planDigest &&
              current.tasks.some(t => t.state === 'running' && t.attempts.at(-1)?.requestId === requestId) &&
              !this.observe(current, false)
          }, 'read')
        } catch {
          return false
        }
      }
      void this.scheduler.enqueue(ticket, bindAgyApproval(ticket, this.config.agy, approved)).catch(error => {
        if (this.closed) return
        this.scheduler.freeze(ticket.id)
        this.wake(watch)
        this.host.error(error)
      })
    }
  }

  // Host requests have no initiating session, including for ownerless v1 ledgers.
  // Use the same ordered stop and staged audit as session cancellation.
  async cancelFromHost(teamId: string, reason: string) {
    const team = await this.coordinate(teamId, async current => {
      if (isTerminal(current.state) || (isStatic(current) && current.audit?.some(a => a.action === 'team_cancel'))) return current
      const tickets = new Set<string>()
      for (const task of current.tasks) {
        const attempt = task.attempts.at(-1)
        if (!attempt || isTerminal(attempt.state)) continue
        const id = attempt.ticketId ?? (attempt.runId && this.store.getRun(attempt.runId)?.ticketId)
        if (id) tickets.add(id)
      }
      if (isStatic(current)) {
        current.stopReason ??= 'host_cancel'
        if (current.integrationResult?.status === 'running') await this.cancelIntegration(current)
      }
      await this.cascade(current, redact(reason))
      if (current.tasks.every(task => isTerminal(task.state)) &&
          (!current.tasks.length || current.tasks.some(task => task.state === 'cancelled') ||
            (current.integration?.checks.length && current.stopReason === 'host_cancel'))) current.cancelledByHost = true
      this.audit(current, 'team_cancel', reason, [...tickets])
      return current
    })
    return { status: isTerminal(team.state) ? 200 : 409, teamId, state: team.state, cancelled: team.state === 'cancelled' }
  }

  protected override async cancelIntegration(team: StaticTeam) {
    const active = this.watches.get(team.teamId)?.integration
    active?.controller.abort()
    // Only wait for process exit and cleanup. The cancellation publishes the result.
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
    this.ticketAudit(team, tickets[0], 'foreman', 'integration_result', JSON.stringify(result))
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

  private reserve(team: StaticTeam, task: StaticTask, requestId: string,
    baseline: Awaited<ReturnType<typeof prepareBaseline>>) {
    if (baseline.conflicts) {
      const reason = 'baseline_' + baseline.conflicts[0].reason
      task.state = 'failed'
      task.baselineConflicts = baseline.conflicts
      const tickets = team.tasks.filter(t => task.dependsOn.includes(t.taskKey)).map(t => t.attempts.at(-1)!.ticketId!)
      const entry = { actor: 'foreman', action: 'baseline_failed' as const, at: Date.now(), tickets, reason,
        taskKey: task.taskKey, conflicts: baseline.conflicts, upstream: baseline.upstream }
      team.audit!.push(entry)
      for (const id of tickets) this.ticketAudit(team, id, 'foreman', entry.action, JSON.stringify({ teamId: team.teamId, ...entry }))
      this.recordStop(team, { reason, taskKey: task.taskKey })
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
        if (task.budgetTokens !== null && used >= task.budgetTokens && !isTerminal(attempt.state) &&
            (!runId || !this.store.getRun(runId)?.modelSource)) fault = { taskKey: task.taskKey, reason: 'task_budget_exhausted' }
        used += tokens ?? 0
      }
      spending.set(task.taskKey, used)
      total += used
      if (task.budgetTokens !== null && used > task.budgetTokens) fault = { taskKey: task.taskKey, reason: 'task_budget_exceeded' }
    }
    if (team.totalBudgetTokens !== null && total >= team.totalBudgetTokens) fault = { reason: 'team_budget_exhausted' }
    return { spending, fault }
  }

  // The scheduler uses the same checks synchronously before acquiring a lease
  // and immediately before launch. Only the ledger transaction can mutate state.
  private observe(team: StaticTeam, write = true, proofs: Proofs = new Map()): Fault | undefined {
    if (team.tasks.some(t => t.executor === 'agy') && (!teamAgyEnabled(this.config.agy) ||
        !('fileHash' in team.approval) || !this.config.team.approvalHashes?.includes(team.approval.fileHash))) {
      return { reason: 'agy_team_not_authorized' }
    }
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
      const exhausted = task.budgetTokens !== null && spending.get(taskKey)! >= task.budgetTokens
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
      const gate = state === 'succeeded' && !budget ? teamGate(this.store, this.config.review.maxReworks, team, ticket, attempt, proofs) : {}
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
        this.ticketAudit(team, id, 'foreman', 'team_accepted', acceptanceFor(attempt))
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

  private recordStop(team: StaticTeam, { reason, taskKey }: Fault) {
    if (!team.stopReason) {
      team.stopReason = reason
      const tickets = team.tasks.flatMap(task => task.attempts.map(attempt => attempt.ticketId!))
      this.audit(team, reason.includes('budget') ? 'team_budget' : 'team_stop', reason, tickets, taskKey, 'foreman')
    }
  }

  private async halt(team: StaticTeam, fault: Fault) {
    this.recordStop(team, fault)
    await this.cascade(team, fault.reason)
  }
}
