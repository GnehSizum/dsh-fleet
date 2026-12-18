import { isDeepStrictEqual } from 'node:util'
import { redact } from '../app/redact.ts'
import type { Scheduler } from '../app/scheduler.ts'
import type { DeploymentConfig } from '../deployment.ts'
import { frozenExpiry, type ExecutionRun, type PathLease, type Ticket, type TicketStore } from '../store/db.ts'
import { WorktreeManager } from '../worktree/manager.ts'
import { pathLeaseScopes, repositoryRoot } from '../worktree/path-leases.ts'
import { readTeam } from './ledger.ts'
import { importLegacy } from './legacy.ts'
import { knownUsage } from './report.ts'
import { TeamService } from './service.ts'
import { pathsUnchanged, type PlannedTask } from './plan.ts'
import { isStatic, isTerminal, type Attempt, type StaticTeam, type Task, type Team } from './state.ts'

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

export function ticketState(ticket: Ticket, run?: ExecutionRun) {
  switch (ticket.state) {
    case 'ready':
    case 'done': return 'succeeded'
    case 'failed': return /^(idle_)?timeout:/.test(run?.reason ?? '') ? 'timed_out' : 'failed'
    case 'cancelled': return 'cancelled'
    case 'waiting':
    case 'blocked': return 'waiting'
  }
}

export function bindingFor(team: Team, task: Task, attempt: Attempt) {
  const previous = task.attempts[task.attempts.indexOf(attempt) - 1]
  const policy = team.verificationPolicy
  return { teamId: team.teamId, taskKey: task.taskKey, requestId: attempt.requestId, planDigest: team.planDigest!,
    ...(team.approval && 'approvalId' in team.approval && { approval: team.approval }),
    baseCommit: attempt.baseCommit, upstream: attempt.upstream,
    ...(!previous && policy?.maxRetries ? { retryAllowed: true as const } : {}),
    ...(policy?.requireGate0 || policy?.requireVerifier ? { gated: true as const } : {}),
    ...(previous && { previous: { ticketId: previous.ticketId!, runId: previous.runId!, generation: previous.generation!,
      reportId: previous.reportId!, reason: previous.retryKind!, reviewRequestId: previous.reviewRequestId,
      evidenceDigest: previous.evidenceDigest } }),
  }
}

export function acceptanceFor(attempt: Attempt) {
  const { requestId, runId, generation, reportId, evidenceDigest, gate0Passed, reviewRequestId } = attempt
  return JSON.stringify({ requestId, runId, generation, reportId, evidenceDigest, gate0Passed, reviewRequestId })
}

export class TeamCoordinator extends TeamService {
  readonly quarantined = new Set<string>()
  protected readonly worktrees: WorktreeManager

  constructor(config: DeploymentConfig, store: TicketStore, protected readonly scheduler: Scheduler) {
    super(config, store)
    this.worktrees = new WorktreeManager(config.stateDir, config.baseRef)
  }

  private ticketId(attempt: Attempt) {
    return attempt.ticketId ?? (attempt.runId ? this.store.getRun(attempt.runId)?.ticketId : undefined)
  }

  // Check session ownership against the same read snapshot as the report and costs.
  scoped<T>(teamId: string, session: string, project: (team: Team) => T) {
    return this.store.teamTransaction(db => {
      const team = readTeam(db, teamId)?.team
      if (!team || !this.inScope(team, session)) return { status: 404, code: 'team_not_found' }
      return project(team)
    }, 'read')
  }

  // Old v1 snapshots had no owner. Require positive proof from all bound tickets
  // even when the caller only asks about one task.
  private inScope(team: Team, session: string) {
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

  protected audit(team: Team, action: Audit['action'], reason: string, tickets: string[], taskKey?: string, actor = 'host') {
    const entry = { action, tickets, taskKey, reason: redact(reason).trim() || action, actor: redact(actor), at: Date.now() }
    team.audit ??= []
    team.audit.push(entry)
    for (const id of tickets) this.ticketAudit(team, id, actor, action, JSON.stringify({ teamId: team.teamId, ...entry }))
  }

  protected inspect(team: Team, task: Task, attempt: Attempt): Binding | 'orphan' | 'binding_mismatch' | 'lease_mismatch' {
    const id = this.ticketId(attempt)
    const ticket = id && this.store.getTicket(id)
    if (!ticket) return attempt.runId && this.store.getRun(attempt.runId) ? 'binding_mismatch' : 'orphan'
    const run = ticket.currentRunId ? this.store.getRun(ticket.currentRunId) : this.store.runForTicket(ticket)
    if (isStatic(team)) {
      const location = this.worktrees.location({ ticketId: ticket.id, slug: task.title })
      const generation = attempt.initial.generation ?? 1
      const queued = ticket.state === 'queued'
      const policy = team.verificationPolicy
      if (attempt.state === 'succeeded' && (policy?.requireGate0 || policy?.requireVerifier) &&
          (this.store.teamAudit(ticket.id, 'team_accepted', generation) !== acceptanceFor(attempt) ||
            this.store.latestReportView(ticket.id)?.reportId !== attempt.reportId)) return 'binding_mismatch'
      for (const prior of task.attempts.slice(0, -1)) {
        const old = this.store.getRun(prior.runId!)
        if (!old || old.ticketId !== prior.ticketId || old.generation !== prior.generation ||
            this.store.teamBinding(old.ticketId, old.generation) !== JSON.stringify(bindingFor(team, task, prior)) ||
            (prior.retryKind === 'transient' && (old.outcome !== 'failed' ||
              !this.store.teamAudit(old.ticketId, 'team_transient', old.generation))) ||
            (prior.retryKind === 'rework' && (old.outcome !== 'ready' ||
              this.store.teamReview(old.ticketId, old.runId)?.requestId !== prior.reviewRequestId))) return 'binding_mismatch'
      }
      if (ticket.cwd !== location.dir || ticket.branch !== location.branch ||
          (attempt.state === 'succeeded' && ticketState(ticket, run) !== 'succeeded') ||
          (attempt.baseCommit && ticket.baseCommit && attempt.baseCommit !== ticket.baseCommit) ||
          this.store.teamBinding(ticket.id, generation) !== JSON.stringify(bindingFor(team, task, attempt)) ||
          ticket.repo !== team.repo || ticket.kind !== task.executor || ticket.fallbackFrom || ticket.modelKind ||
          ticket.title !== task.title || ticket.brief !== task.brief || ticket.mode !== task.mode ||
          (ticket.model ?? null) !== task.model || ticket.effort !== task.effort ||
          !isDeepStrictEqual(ticket.context, task.context) || ticket.attempts > generation || ticket.generation > generation ||
          (generation > 1 && (ticket.generation !== generation || ticket.attempts < generation - 1 ||
            !ticket.baseCommit || !this.store.matchesRework(ticket, attempt.requestId))) ||
          (queued && (ticket.generation !== (generation === 1 ? 0 : generation) || ticket.attempts !== generation - 1 ||
            (generation === 1 && ticket.externalId) || run)) ||
          (run && (run.generation !== generation || run.kind !== task.executor || (task.model && run.model && run.model !== task.model) ||
            (run.effort && run.effort !== task.effort))) ||
          (ticketState(ticket) === 'succeeded' && (!run || !['ready', 'done'].includes(run.outcome ?? '') ||
            !ticket.baseCommit || ticket.attempts !== generation || !run.startedAt || !run.finishedAt || !run.modelSource ||
            run.effort !== task.effort ||
            (task.model && run.model !== task.model) || this.store.latestReportView(ticket.id)?.runId !== run.runId))) {
        return 'binding_mismatch'
      }
      if (!pathsUnchanged(team.repo, task as PlannedTask)) return 'lease_mismatch'
    }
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
    if (isStatic(team) && ((ticket.state === 'running' && !leases.length) ||
        leases.some(row => row.expiresAt === frozenExpiry))) return 'lease_mismatch'
    if ('invalid' in actual || 'invalid' in declared || actual.repo !== declared.repo ||
        actual.paths.length !== declared.paths.length || actual.paths.some(path => !declared.paths.includes(path)) ||
        (leases.length && leases.length !== actual.paths.length) ||
        leases.some(row => row.ticketId !== id || row.repo !== actual.repo || !actual.paths.includes(row.path) ||
          row.runId !== (unlaunched ? null : run?.runId ?? null))) return 'lease_mismatch'
    return { ticket, run, leases }
  }

  protected freeze(team: Team, task: Task, attempt: Attempt, reason: string) {
    const ids = new Set<string>()
    if (attempt.ticketId) ids.add(attempt.ticketId)
    const owner = attempt.runId && this.store.getRun(attempt.runId)?.ticketId
    if (owner) ids.add(owner)
    for (const id of ids) {
      this.scheduler.freeze(id)
      const ticket = this.store.getTicket(id)
      if (ticket) this.store.freezePathLeases(id, [
        scopes(team.repo, task.ownedPaths), scopes(ticket.repo, ticket.context?.ownedPaths),
        ...(task.leasePaths ? [{ repo: team.repo, paths: task.leasePaths }] : []),
      ])
    }
    delete task.waitReason
    if (!isTerminal(attempt.state)) task.state = attempt.state = 'waiting'
    if (task.frozenReason === reason) return
    task.frozenReason = reason
    this.audit(team, 'team_freeze', reason, [...ids], task.taskKey)
  }

  protected sync(team: Team, task: Task, attempt: Attempt, ticket: Ticket, run?: ExecutionRun,
    state: Exclude<Attempt['state'], 'running'> | undefined = ticketState(ticket, run)) {
    delete task.waitReason
    if (!state) return this.freeze(team, task, attempt, 'ticket_changed')
    task.state = attempt.state = state
    attempt.ticketId ??= ticket.id
    if (isStatic(team) && run) {
      attempt.generation ??= run.generation
      attempt.runId ??= run.runId
    }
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
      const review = !team.verificationPolicy?.requireVerifier ? this.store.latestReview(ticket.id) : null
      if (review?.runId === run.runId && review.generation === run.generation && review.reportId === attempt.reportId &&
          (!attempt.evidenceDigest || attempt.evidenceDigest === review.evidenceDigest) &&
          (!attempt.reviewVerdict || attempt.reviewVerdict === review.verdict)) {
        attempt.evidenceDigest ??= review.evidenceDigest
        attempt.reviewVerdict ??= review.verdict
        attempt.productionAccepted ??= review.productionAccepted
      }
    }
    if (isStatic(team)) attempt.tokens = knownUsage(this.store, ticket.id, run.runId) ?? attempt.tokens
    else attempt.tokens ??= this.store.costSummary(ticket.id, { runId: run.runId })?.total.totalTokens ?? null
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
    // Static success and retries must pass Foreman's cost and gate checks, also on recovery.
    if (!isTerminal(before) && (!isStatic(team) || interrupted)) {
      const current = this.store.getTicket(ticket.id)!
      this.sync(team, task, attempt, current, this.store.runForTicket(current))
      if (interrupted) attempt.error ??= reason
    }
    if (before !== attempt.state || leases.length) this.audit(team, 'team_reconcile', reason, [ticket.id], task.taskKey)
  }

  protected afterReconcile?(team: Team): Promise<void>
  protected cancelIntegration?(team: StaticTeam): Promise<void>

  async quarantine(stage: 'reconcile' | 'resume', onError: (error: unknown) => void, only?: Set<string>) {
    const leases = new Set(this.store.listPathLeases().map(row => row.ticketId))
    const affected = this.store.listTickets().filter(ticket => only ? only.has(ticket.id) : this.store.isTeamTicket(ticket.id))
    // Fence the whole set before attempting any per-ticket audit writes.
    for (const ticket of affected) this.scheduler.freeze(ticket.id)
    for (const ticket of affected) {
      const { id, state } = ticket
      try {
        // Preserve expired reservations without creating global conflicts for
        // historical or never-launched tickets.
        if (leases.has(id) || state === 'running' || this.store.runForTicket(ticket)?.finishedAt === null) {
          this.store.freezePathLeases(id, [scopes(ticket.repo, ticket.context?.ownedPaths)])
        }
        if (leases.has(id) || ['queued', 'running', 'blocked', 'waiting'].includes(state)) {
          this.store.appendAudit(id, 'host', 'team_recovery_failed', stage)
        }
      } catch (error) {
        onError(error)
      }
    }
  }

  async reconcile(signal: AbortSignal) {
    importLegacy(this.store, this.stateDir)
    const blocked = new Set<string>()
    const complete = this.store.teamTransaction(db => {
      for (const row of db.prepare('SELECT team_id FROM team_imports WHERE error IS NOT NULL').all()) {
        this.quarantined.add(String(row.team_id))
      }
      if (this.quarantined.size) {
        for (const row of db.prepare(`SELECT ticket_id FROM team_denied UNION
          SELECT runs.ticket_id FROM runs JOIN team_denied USING (run_id) WHERE runs.run_id IS NOT NULL UNION
          SELECT ticket_id FROM team_attempts JOIN team_imports USING (team_id) WHERE error IS NOT NULL`).all()) {
          if (row.ticket_id) blocked.add(String(row.ticket_id))
        }
      }
      // A restored legacy snapshot must account for every existing dispatch.
      const owner = db.prepare(`SELECT 1 FROM team_attempts WHERE request_id = ? AND team_id = ?
        AND task_key = ? AND ticket_id = ?`)
      for (const { ticketId, detail } of this.store.teamDispatches()) {
        const { teamId, taskKey, requestId } = JSON.parse(detail)
        if (this.quarantined.has(teamId)) blocked.add(ticketId)
        else if (!owner.get(requestId, teamId, taskKey, ticketId)) {
          this.scheduler.freeze(ticketId)
          const ticket = this.store.getTicket(ticketId)
          if (ticket) this.store.freezePathLeases(ticketId, [scopes(ticket.repo, ticket.context?.ownedPaths)])
          return false
        }
      }
      return true
    })
    if (!complete) throw new Error('Missing team dispatch reservation')
    if (blocked.size) await this.quarantine('reconcile', error => { throw error }, blocked)
    const teams = (await this.listTeams()).filter(team => !isTerminal(team.state))
    const held = new Set(this.store.listPathLeases().map(row => row.runId))
    // A finished sibling can still own a residual lease. Never infer its
    // ownership from ticketId alone after another generation has started.
    const pending = (task: Task) => active(task) ?? task.attempts.find(a => a.runId && held.has(a.runId))
    for (const snapshot of teams) {
      if (!snapshot.tasks.some(pending)) continue
      await this.coordinate(snapshot.teamId, async team => {
        for (const task of team.tasks) {
          signal.throwIfAborted()
          const attempt = pending(task)
          if (!attempt) continue
          await this.reconcileTask(team, task, attempt, signal)
        }
        await this.afterReconcile?.(team)
      })
    }
  }

  private async stop(team: Team, task: Task, reason: string): Promise<void> {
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
    if (!state && isStatic(team) && current && ticketState(current) === 'waiting' &&
        current.generation === ticket.generation && !this.scheduler.isFrozen(ticket.id)) {
      return this.stop(team, task, reason)
    }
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
    const unaccepted = isStatic(team) && ticketState(current) === 'succeeded'
    this.sync(team, task, attempt, current, settled, unaccepted ? 'cancelled' : ticketState(current, settled))
    if (unaccepted) attempt.stopReason = reason
  }

  protected async cascade(team: Team, reason: string) {
    const results = await Promise.allSettled(team.tasks.map(task => this.stop(team, task, reason)))
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  }

  async cancelTeam(teamId: string, reason: string, session: string) {
    const snapshot = await this.getTeam(teamId)
    if (!snapshot || !this.inScope(snapshot, session)) return { status: 404 }
    const team = await this.coordinate(teamId, async team => {
      if (!this.inScope(team, session)) return
      if (isTerminal(team.state) || (isStatic(team) && team.audit?.some(a => a.action === 'team_cancel'))) return team
      const tickets = new Set<string>()
      for (const task of team.tasks) {
        const attempt = active(task)
        const id = attempt && this.ticketId(attempt)
        if (id) tickets.add(id)
      }
      const safeReason = redact(reason)
      if (isStatic(team)) {
        team.stopReason ??= 'host_cancel'
        if (team.integrationResult?.status === 'running') await this.cancelIntegration?.(team)
      }
      await this.cascade(team, safeReason)
      if (team.tasks.every(task => isTerminal(task.state)) &&
          (!team.tasks.length || team.tasks.some(task => task.state === 'cancelled') ||
            (team.integration?.checks.length && team.stopReason === 'host_cancel'))) team.cancelledByHost = true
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
    const owner = this.store.teamTransaction(db => db.prepare(
      'SELECT team_id FROM team_attempts WHERE ticket_id = ? LIMIT 1').get(ticketId), 'read')
    if (owner && !this.quarantined.has(String(owner.team_id))) {
      await this.coordinate(String(owner.team_id), async team => {
        if (!team.tasks.some(matches)) return
        for (const task of team.tasks) {
          if (!matches(task) || task.frozenReason) continue
          const attempt = active(task)!
          if (this.scheduler.isFrozen(ticketId)) this.freeze(team, task, attempt, 'stop_unconfirmed')
          else if (this.store.getTicket(ticketId)?.state === 'cancelled') {
            await this.stop(team, task, reason)
            this.audit(team, 'ticket_cancel', reason, [ticketId], task.taskKey, actor)
          }
        }
        await this.afterReconcile?.(team)
      })
    }
  }
}
