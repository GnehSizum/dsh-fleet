import { redact } from '../app/redact.ts'
import type { Scheduler } from '../app/scheduler.ts'
import type { DeploymentConfig } from '../deployment.ts'
import type { ExecutionRun, PathLease, Ticket, TicketStore } from '../store/db.ts'
import { pathLeaseScopes, repositoryRoot } from '../worktree/path-leases.ts'
import { TeamService } from './service.ts'
import { isTerminal, type Attempt, type Task, type Team } from './state.ts'

type Binding = { ticket: Ticket; run?: ExecutionRun; leases: PathLease[] }
type Audit = NonNullable<Team['audit']>[number]

function active(task: Task) {
  const attempt = task.attempts.at(-1)
  return attempt && !isTerminal(attempt.state) ? attempt : undefined
}

function scopes(repo: string, paths?: string[]) {
  try {
    return pathLeaseScopes(repo, paths)
  } catch {
    // An invalid alias must not narrow the scope of a freeze.
    try { repo = repositoryRoot(repo) } catch {}
    return { repo, paths: [''], invalid: true }
  }
}

function ticketState(ticket: Ticket, run?: ExecutionRun) {
  switch (ticket.state) {
    case 'ready':
    case 'done': return 'succeeded'
    case 'failed': return /^(idle_)?timeout:/.test(run?.reason ?? '') ? 'timed_out' : 'failed'
    case 'cancelled': return 'cancelled'
    case 'waiting':
    case 'blocked': return 'waiting'
  }
}

export class TeamCoordinator extends TeamService {
  constructor(config: DeploymentConfig, private readonly store: TicketStore, private readonly scheduler: Scheduler) {
    super(config)
  }

  private ticketId(attempt: Attempt) {
    return attempt.ticketId ?? (attempt.runId ? this.store.getRun(attempt.runId)?.ticketId : undefined)
  }

  // Old v1 snapshots had no owner. Require positive proof from all bound tickets
  // even when the caller only asks about one task.
  inScope(team: Team, session: string) {
    if (!session || (team.initiatorSession && team.initiatorSession !== session)) return false
    let owned = team.initiatorSession === session
    for (const task of team.tasks) {
      for (const attempt of task.attempts) {
        const id = this.ticketId(attempt)
        if (!id && !attempt.runId) continue
        if (!id || this.store.getTicket(id)?.initiatorSession !== session) return false
        if (attempt.runId && this.store.getRun(attempt.runId)?.ticketId !== id) return false
        owned = true
      }
    }
    return owned
  }

  private audit(team: Team, action: Audit['action'], reason: string, tickets: string[], taskKey?: string, actor = 'host') {
    const entry = { action, tickets, taskKey, reason: redact(reason).trim() || action, actor: redact(actor), at: Date.now() }
    team.audit ??= []
    team.audit.push(entry)
    for (const id of tickets) this.store.appendAudit(id, actor, action, JSON.stringify({ teamId: team.teamId, ...entry }))
  }

  private inspect(team: Team, task: Task, attempt: Attempt): Binding | 'orphan' | 'binding_mismatch' | 'lease_mismatch' {
    const id = this.ticketId(attempt)
    const ticket = id && this.store.getTicket(id)
    if (!ticket) return attempt.runId && this.store.getRun(attempt.runId) ? 'binding_mismatch' : 'orphan'
    const run = ticket.currentRunId ? this.store.getRun(ticket.currentRunId) : this.store.runForTicket(ticket)
    // finishQueued records a synthetic, never-launched run for a cancelled
    // reservation. Its first report is generation 1 but the reservation was 0.
    const unlaunched = !ticket.currentRunId && run?.startedAt === null && run.finishedAt !== null
    const cancelledReservation = unlaunched && ticket.state === 'cancelled' && run.outcome === 'cancelled' &&
      ticket.generation === 1 && attempt.generation === 0 && !attempt.runId
    if ((team.initiatorSession && team.initiatorSession !== ticket.initiatorSession) ||
        (ticket.kind !== task.executor && ticket.fallbackFrom !== task.executor) ||
        (ticket.state === 'running' && (!run || run.finishedAt !== null)) ||
        (run?.finishedAt === null && ticketState(ticket) && ticket.state !== 'blocked') ||
        (attempt.generation !== null && ticket.generation !== attempt.generation && !cancelledReservation) ||
        (attempt.runId && attempt.runId !== run?.runId) || (ticket.currentRunId && !run) ||
        (run && (run.ticketId !== ticket.id || run.generation !== ticket.generation)) ||
        this.store.hasRunInWorktree(ticket, ticket.cwd, run?.runId)) return 'binding_mismatch'
    const declared = scopes(team.repo, task.ownedPaths)
    const actual = scopes(ticket.repo, ticket.context?.ownedPaths)
    const leases = this.store.listPathLeases().filter(row => row.ticketId === id || row.runId === run?.runId)
    if ('invalid' in actual || 'invalid' in declared || actual.repo !== declared.repo ||
        actual.paths.length !== declared.paths.length || actual.paths.some(path => !declared.paths.includes(path)) ||
        (leases.length && leases.length !== actual.paths.length) ||
        leases.some(row => row.ticketId !== id || row.repo !== actual.repo || !actual.paths.includes(row.path) ||
          row.runId !== (unlaunched ? null : run?.runId ?? null))) return 'lease_mismatch'
    return { ticket, run, leases }
  }

  private freeze(team: Team, task: Task, attempt: Attempt, reason: string) {
    const ids = new Set<string>()
    if (attempt.ticketId) ids.add(attempt.ticketId)
    const owner = attempt.runId && this.store.getRun(attempt.runId)?.ticketId
    if (owner) ids.add(owner)
    for (const id of ids) {
      this.scheduler.freeze(id)
      const ticket = this.store.getTicket(id)
      if (ticket) this.store.freezePathLeases(id, [scopes(team.repo, task.ownedPaths), scopes(ticket.repo, ticket.context?.ownedPaths)])
    }
    if (!isTerminal(attempt.state)) task.state = attempt.state = 'waiting'
    if (task.frozenReason === reason) return
    task.frozenReason = reason
    this.audit(team, 'team_freeze', reason, [...ids], task.taskKey)
  }

  private sync(team: Team, task: Task, attempt: Attempt, ticket: Ticket, run?: ExecutionRun) {
    const state = ticketState(ticket, run)
    if (!state) return this.freeze(team, task, attempt, 'ticket_changed')
    task.state = attempt.state = state
    attempt.ticketId ??= ticket.id
    if (state === 'waiting') return
    attempt.endedAt = Math.max(team.updatedAt, attempt.startedAt, run?.finishedAt ?? Date.now())
    if (!run) return
    if (state !== 'succeeded') attempt.stopReason ??= run.reason?.trim() || null
    attempt.generation ??= run.generation
    if (attempt.generation !== run.generation) return
    attempt.runId ??= run.runId
    const view = this.store.latestReportView(ticket.id)
    if (view?.runId === run.runId && view.generation === run.generation) {
      attempt.reportId ??= view.reportId
      const review = this.store.latestReview(ticket.id)
      if (review?.runId === run.runId && review.generation === run.generation && review.reportId === attempt.reportId &&
          (!attempt.evidenceDigest || attempt.evidenceDigest === review.evidenceDigest) &&
          (!attempt.reviewVerdict || attempt.reviewVerdict === review.verdict)) {
        attempt.evidenceDigest ??= review.evidenceDigest
        attempt.reviewVerdict ??= review.verdict
        attempt.productionAccepted ??= review.productionAccepted
      }
    }
    attempt.tokens ??= this.store.costSummary(ticket.id, { runId: run.runId })?.total.totalTokens ?? null
    if (run.startedAt !== null && run.finishedAt !== null) attempt.elapsedMs ??= Math.max(0, run.finishedAt - run.startedAt)
  }

  private async reconcileTask(team: Team, task: Task, attempt: Attempt, signal: AbortSignal) {
    if (task.frozenReason) return this.freeze(team, task, attempt, task.frozenReason)
    const binding = this.inspect(team, task, attempt)
    if (binding === 'orphan') {
      if (isTerminal(attempt.state)) return
      task.state = attempt.state = 'failed'
      attempt.endedAt = Math.max(team.updatedAt, Date.now())
      attempt.error ??= 'orphan_attempt'
      this.audit(team, 'team_reconcile', 'orphan_attempt', attempt.ticketId ? [attempt.ticketId] : [], task.taskKey)
      return
    }
    if (typeof binding === 'string') return this.freeze(team, task, attempt, binding)
    const { ticket, run, leases } = binding
    const unfinished = run?.finishedAt === null
    if (run && ((unfinished && run.startedAt !== null) || run.pid !== null || run.pidStart !== null)) {
      const { probe } = await this.scheduler.probeTeam(ticket, run, signal)
      signal.throwIfAborted()
      if (probe !== 'gone') {
        if (ticket.state === 'running' && unfinished) this.store.recoverRun(run.runId, probe)
        return this.freeze(team, task, attempt, 'executor_' + probe)
      }
    }
    const interrupted = !ticketState(ticket, run) || unfinished
    if (interrupted && isTerminal(attempt.state)) return this.freeze(team, task, attempt, 'binding_mismatch')
    const reason = !interrupted ? ticket.state : run?.startedAt != null ? 'executor_exited' : 'orphan_attempt'
    if (!this.store.settleTeamTicket(ticket, run, leases, interrupted ? 'failed' : undefined, reason)) {
      return this.freeze(team, task, attempt, 'binding_changed')
    }
    const before = attempt.state
    if (!isTerminal(before)) {
      const current = this.store.getTicket(ticket.id)!
      this.sync(team, task, attempt, current, this.store.runForTicket(current))
      if (interrupted) attempt.error ??= reason
    }
    if (before !== attempt.state || leases.length) this.audit(team, 'team_reconcile', reason, [ticket.id], task.taskKey)
  }

  async reconcile(signal: AbortSignal) {
    const teams = (await this.listTeams()).filter(team => !isTerminal(team.state))
    const claims = new Map<string, number>()
    const held = new Set(this.store.listPathLeases().map(row => row.runId))
    for (const team of teams) {
      for (const task of team.tasks) {
        const attempt = active(task)
        const id = attempt && this.ticketId(attempt)
        if (id) claims.set(id, (claims.get(id) ?? 0) + 1)
      }
    }
    // A finished sibling can still own a residual lease. Never infer its
    // ownership from ticketId alone after another generation has started.
    const pending = (task: Task) => active(task) ?? task.attempts.find(a => a.runId && held.has(a.runId))
    for (const snapshot of teams) {
      if (!snapshot.tasks.some(pending)) continue
      await this.update(snapshot.teamId, async team => {
        for (const task of team.tasks) {
          signal.throwIfAborted()
          const attempt = pending(task)
          if (!attempt) continue
          const id = this.ticketId(attempt)
          if (id && (claims.get(id) ?? 0) > 1) this.freeze(team, task, attempt, 'duplicate_binding')
          else await this.reconcileTask(team, task, attempt, signal)
        }
      })
    }
  }

  private async stop(team: Team, task: Task, reason: string) {
    if (isTerminal(task.state) || task.frozenReason) return
    const attempt = active(task)
    if (!attempt) {
      task.state = 'cancelled'
      return
    }
    const binding = this.inspect(team, task, attempt)
    if (binding === 'orphan') {
      task.state = attempt.state = 'cancelled'
      attempt.endedAt = Math.max(team.updatedAt, Date.now())
      attempt.stopReason ??= reason
      return
    }
    if (typeof binding === 'string') return this.freeze(team, task, attempt, binding)
    const { ticket, run, leases } = binding
    const state = ticketState(ticket, run)
    if (!state) {
      await this.scheduler.cancelTeamMember(ticket, reason)
    } else if (state === 'waiting' || leases.length) {
      if (run?.finishedAt === null || (run && (run.pid !== null || run.pidStart !== null) &&
          (await this.scheduler.probeTeam(ticket, run)).probe !== 'gone') ||
          !this.store.settleTeamTicket(ticket, run, leases, state === 'waiting' ? 'cancelled' : undefined, reason)) {
        return this.freeze(team, task, attempt, 'stop_unconfirmed')
      }
    }
    const current = this.store.getTicket(ticket.id)
    const queued = ticket.state === 'queued' && !ticket.currentRunId
    if (!current || current.generation !== (queued && !ticket.generation ? 1 : ticket.generation) ||
        (ticket.currentRunId && ticket.currentRunId !== current.currentRunId) ||
        !ticketState(current) || ticketState(current) === 'waiting') {
      return this.freeze(team, task, attempt, 'stop_unconfirmed')
    }
    const settled = this.store.runForTicket(current)
    if (queued && leases.length && this.store.listPathLeases().some(row => row.ticketId === ticket.id) &&
        !this.store.settleTeamTicket(current, settled, leases)) {
      return this.freeze(team, task, attempt, 'lease_mismatch')
    }
    this.sync(team, task, attempt, current, settled)
  }

  async cancelTeam(teamId: string, reason: string, session: string) {
    const snapshot = await this.getTeam(teamId)
    if (!snapshot || !this.inScope(snapshot, session)) return { status: 404 }
    const team = await this.update(teamId, async team => {
      if (!this.inScope(team, session)) return
      if (isTerminal(team.state)) return team
      const tickets = new Set<string>()
      for (const task of team.tasks) {
        const attempt = active(task)
        const id = attempt && this.ticketId(attempt)
        if (id) tickets.add(id)
      }
      const safeReason = redact(reason)
      const results = await Promise.allSettled(team.tasks.map(task => this.stop(team, task, safeReason)))
      const failure = results.find(result => result.status === 'rejected')
      if (failure) throw failure.reason
      if (team.tasks.every(task => isTerminal(task.state)) &&
          (!team.tasks.length || team.tasks.some(task => task.state === 'cancelled'))) team.cancelledByHost = true
      this.audit(team, 'team_cancel', reason, [...tickets], undefined, session)
      return team
    })
    if (!team) return { status: 404 }
    return { status: isTerminal(team.state) ? 200 : 409, teamId, state: team.state, cancelled: team.state === 'cancelled' }
  }

  async syncCancellation(ticketId: string, reason: string, actor: string) {
    const matches = (task: Task) => {
      const attempt = active(task)
      return attempt && this.ticketId(attempt) === ticketId
    }
    for (const snapshot of await this.listTeams()) {
      if (!snapshot.tasks.some(matches)) continue
      await this.update(snapshot.teamId, async team => {
        for (const task of team.tasks) {
          if (!matches(task) || task.frozenReason) continue
          const attempt = active(task)!
          if (this.scheduler.isFrozen(ticketId)) this.freeze(team, task, attempt, 'stop_unconfirmed')
          else if (this.store.getTicket(ticketId)?.state === 'cancelled') {
            await this.stop(team, task, reason)
            this.audit(team, 'ticket_cancel', reason, [ticketId], task.taskKey, actor)
          }
        }
      })
    }
  }
}
