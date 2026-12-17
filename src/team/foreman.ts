import { randomUUID } from 'node:crypto'
import type { Scheduler } from '../app/scheduler.ts'
import type { DeploymentConfig } from '../deployment.ts'
import { frozenExpiry, type TeamBinding, type Ticket, type TicketStore } from '../store/db.ts'
import { pathsConflict } from '../worktree/path-leases.ts'
import { prepareBaseline } from './composition.ts'
import { bindingFor, TeamCoordinator, ticketState } from './coordination.ts'
import { beginIntegration, integrate, removeSnapshot, snapshotPath, type Integration } from './integration.ts'
import { freezePlan, pathsUnchanged, serialReason, type PlanInput, type PlannedTask, type RequestedTask } from './plan.ts'
import { isStatic, isTerminal, type StaticTask, type StaticTeam, type Team } from './state.ts'

interface Host {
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

  constructor(private readonly config: DeploymentConfig, store: TicketStore, scheduler: Scheduler, private readonly host: Host) {
    super(config, store, scheduler)
  }

  get available() {
    return this.recovered && !this.closed
  }

  async start(input: PlanInput, session: string) {
    if (!this.available) throw new Error('Foreman unavailable')
    const plan = await freezePlan(input, session, this.maxConcurrency, task => this.host.resolve(task, session),
      this.config.verification, repo => this.worktrees.resolveBase(repo, this.shutdown.signal))
    const { teamId, planDigest, approval, baseCommit } = plan
    const now = Date.now()
    const team = await this.create({
      ...plan, schemaVersion: 2, createdAt: now, updatedAt: now, state: 'queued',
      tasks: plan.tasks.map(task => ({ ...task, state: 'queued', attempts: [] })),
      audit: [{ action: 'team_approved', baseCommit, actor: approval.approvedBy, reason: approval.reason, at: now, planDigest, tickets: [] }],
    })
    this.watch(team)
    return { teamId, planDigest }
  }

  async resume() {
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
      } else this.watch(team)
    }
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
    for (const task of watch.team.tasks) {
      const id = task.attempts[0]?.ticketId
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
        const id = task.attempts[0]?.ticketId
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
      const { team, ticket, claim, candidate } = await this.update(watch.team.teamId, async team => {
        if (!isStatic(team) || team.planDigest !== watch.team.planDigest ||
            watch.team.tasks.some((task, index) => task.attempts.length &&
              task.attempts[0].requestId !== team.tasks[index].attempts[0]?.requestId)) {
          throw new Error('Static plan or reservation changed')
        }
        if (isTerminal(team.state) || team.integrationResult || this.closed) return { team }
        const fault = this.observe(team)
        if (fault) {
          await this.halt(team, fault)
          return { team }
        }
        if (team.integration?.checks.length && team.tasks.every(t => t.state === 'succeeded')) {
          const tickets = team.tasks.map(t => t.attempts[0].ticketId!)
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
        const baseline = !task.dependsOn.length && team.baseCommit ? { baseCommit: team.baseCommit, upstream: [] }
          : prepared?.key === task.taskKey ? prepared.baseline : undefined
        if (!baseline) return { team, candidate: task }
        if (!await this.reserve(team, task, requestId, baseline)) return { team }
        // Publish the marked ticket before the ledger references it, so even
        // immediate wait/cancel can verify ownership. Only enqueue after fsync.
        // Recovery rejects a ticket left between these two commits.
        const attempt = task.attempts[0]
        try {
          const ticket = this.host.create(attempt.ticketId!, task, team.repo, team.initiatorSession, bindingFor(team, task, attempt))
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
    const tickets = team.tasks.map(t => t.attempts[0].ticketId!)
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
    const task = team.tasks.find(t => t.state === 'queued' && !t.attempts.length && t.dependsOn.every(key => succeeded.has(key)))
    if (!task) return
    if (active.length) {
      const reason = serialReason(active[0], task)
      if (reason) {
        const id = active[0].attempts[0].ticketId!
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
      const tickets = team.tasks.filter(t => task.dependsOn.includes(t.taskKey)).map(t => t.attempts[0].ticketId!)
      const entry = { actor: 'foreman', action: 'baseline_failed' as const, at: Date.now(), tickets, reason,
        taskKey: task.taskKey, conflicts: baseline.conflicts, upstream: baseline.upstream }
      team.audit!.push(entry)
      for (const id of tickets) this.store.appendAudit(id, 'foreman', entry.action, JSON.stringify({ teamId: team.teamId, ...entry }))
      await this.halt(team, { reason, taskKey: task.taskKey })
      return
    }
    const ticketId = randomUUID()
    const attempt = this.beginAttempt(team, task, requestId, { ticketId, runId: null, generation: null })
    attempt.baseCommit = baseline.baseCommit
    attempt.upstream = baseline.upstream
    team.audit!.push({ actor: 'foreman', action: 'team_dispatch', at: Date.now(), tickets: [ticketId],
      reason: requestId, taskKey: task.taskKey, planDigest: team.planDigest,
      baseCommit: baseline.baseCommit, upstream: baseline.upstream })
    return true
  }

  // The scheduler uses the same checks synchronously before acquiring a lease
  // and immediately before launch. Only the ledger transaction can mutate state.
  private observe(team: StaticTeam, write = true): Fault | undefined {
    let fault: Fault | undefined
    let total = 0
    if (team.stopReason) return { reason: team.stopReason }
    const frozen = this.store.listPathLeases(team.repo).filter(row => row.expiresAt === frozenExpiry)
    for (const task of team.tasks) {
      const { taskKey, frozenReason } = task
      const attempt = task.attempts[0]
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
      if (stopping || (state && state !== 'succeeded')) {
        const policy = run?.reason?.startsWith('policy_violation:')
        fault ??= { taskKey, reason: stopping ?? (policy ? 'policy_violation' : state === 'waiting' ? ticket.state : state!) }
      }
      if (write && !isTerminal(attempt.state)) {
        if (run) {
          attempt.runId ??= run.runId
          attempt.generation ??= run.generation
        }
        if (state) {
          this.sync(team, task, attempt, ticket, run)
          this.audit(team, 'team_reconcile', ticket.state, [id], taskKey, 'foreman')
        }
      }
      const tokens = this.usage(id) ?? attempt.tokens
      if (write) attempt.tokens = tokens
      if (tokens !== null) {
        total += tokens
        if (tokens > task.budgetTokens) fault = { taskKey, reason: 'task_budget_exceeded' }
      }
    }
    return total >= team.totalBudgetTokens ? { reason: 'team_budget_exhausted' } : fault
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
