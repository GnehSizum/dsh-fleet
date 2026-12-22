import type { Context } from '@deepseek-ai/cordis'
import type { TicketStore } from '../store/db.ts'
import type { Foreman } from '../team/foreman.ts'
import type { PlanInput } from '../team/plan.ts'
import { teamReport } from '../team/report.ts'
import { teamSnapshot, waitForChange, type WaitRequest } from '../team/wait.ts'
import { savedControlSchema, type FleetControlUpdate } from './control.ts'
import type { SessionController } from './ds-host.ts'
import { assessHealth, type probeExecutors, type FleetHealth } from './health.ts'
import type { CancelRequest } from './requests.ts'
import type { Scheduler } from './scheduler.ts'
import { service } from './service.ts'

const controlKey = 'fleet.control'

export class RuntimeOperations {
  constructor(private readonly ctx: Context, private readonly store: TicketStore, private readonly scheduler: Scheduler,
    private readonly teams: Foreman | undefined, private readonly cleanup: AbortSignal,
    private readonly recovery: () => Promise<void> | undefined, private readonly probe: ReturnType<typeof probeExecutors>) {
    const savedControl = this.store.getSetting(controlKey)
    if (savedControl !== undefined) {
      try {
        this.applyControl(savedControlSchema.parse(JSON.parse(savedControl)))
      } catch {
        this.ctx.logger.warn('Invalid saved Fleet control settings; using profile defaults')
      }
    }
  }

  async startTeam(input: PlanInput, signal: AbortSignal, session: string) {
    await this.recovery()
    signal.throwIfAborted()
    if (!this.teams?.available || ('teamId' in input && this.teams.quarantined.has(input.teamId)) || this.cleanup.aborted) return { status: 409, code: 'team_unavailable' }
    try {
      return { status: 200, ...await this.teams.start(input, session) }
    } catch (error) {
      if (error instanceof Error && error.message === 'Team quarantined') return { status: 409, code: 'team_unavailable' }
      if (error instanceof Error && error.message === 'Duplicate teamId') return { status: 409, code: 'duplicate_team' }
      return { status: 400, code: 'team_start_rejected' }
    }
  }

  scopedTicket(id: string, session?: string, hideForeign = false) {
    const ticket = this.store.getTicket(id)
    if (ticket && session !== undefined && ticket.initiatorSession !== session) {
      if (hideForeign) return
      throw new Error('工单不属于当前会话，跨会话操作需显式指定 global: true')
    }
    return ticket
  }

  control(update: FleetControlUpdate = {}, session?: string) {
    const { codex, agy, ds, grok } = update.pools ?? {}
    if ([update.paused, update.maxConcurrent, codex, agy, ds, grok].some((value) => value !== undefined)) {
      if (session !== undefined) throw new Error('修改全局调度设置需显式指定 global: true')
      const current = this.scheduler.load()
      const settings = savedControlSchema.parse({
        paused: update.paused ?? current.paused,
        maxConcurrent: update.maxConcurrent ?? current.limits.maxConcurrent,
        pools: {
          codex: codex ?? current.limits.pools.codex,
          agy: agy ?? current.limits.pools.agy,
          ds: ds ?? current.limits.pools.ds,
          grok: grok ?? current.limits.pools.grok,
        },
      })
      this.store.setSetting(controlKey, JSON.stringify(settings))
      this.applyControl(settings)
    }
    const { paused, limits, ...load } = this.scheduler.load(session)
    return { paused, limits, load,
      ...(this.teams && { team: { available: this.teams.available, recoveryFailure: this.teams.recoveryFailure ?? null } }),
      ...(session === undefined && { pressure: this.scheduler.pressure() }) }
  }

  async health(): Promise<FleetHealth> {
    const executors = await this.probe(() => !!service<SessionController>(this.ctx, 'sessionController'))
    const checkedAt = Date.now()
    return {
      ...assessHealth(checkedAt, executors, this.scheduler.circuitState(checkedAt),
        this.store.queuedHealth(), this.store.lastFailure(), this.store.deliveryHealth()),
    }
  }

  private applyControl(settings: ReturnType<typeof savedControlSchema.parse>): void {
    // A combined pause and limit increase must not dispatch queued work.
    if (settings.paused) this.scheduler.setPaused(true)
    this.scheduler.setLimits(settings)
    if (!settings.paused) this.scheduler.setPaused(false)
  }

  wait({ ticketId, teamId, taskKey, timeoutMs }: WaitRequest, session: string, signal: AbortSignal) {
    const teams = this.teams
    if (!teams || !session) return { status: 403 }
    const lifetime = AbortSignal.any([signal, this.cleanup])
    if (ticketId) {
      return waitForChange(this.store.changes, ticketId, timeoutMs, lifetime, () => {
        const ticket = this.scopedTicket(ticketId, session, true)
        if (!ticket) return { status: 404, code: 'ticket_not_found' }
        if (['queued', 'running', 'waiting'].includes(ticket.state)) return
        const attention = ticket.state === 'blocked' && this.store.pendingAttention(ticketId)
        return {
          status: 200, ticketId, state: ticket.state, generation: ticket.generation,
          runId: ticket.currentRunId ?? this.store.runForTicket(ticket)?.runId ?? null,
          ...(attention && { attentionId: attention.attentionId }),
        }
      })
    }
    if (teams.recoveryFailure || teams.quarantined.has(teamId!)) return { status: 409, code: 'team_unavailable' }
    return waitForChange(teams.changes, teamId!, timeoutMs, lifetime,
      () => teams.scoped(teamId!, session, team => teamSnapshot(team, taskKey)))
  }

  async hostTeams(teamId?: string, cancelReason?: string) {
    const teams = this.teams
    const missing = { status: 404, code: 'team_not_found' }
    const unavailable = { status: 409, code: 'team_unavailable' }
    if (!teams) return missing
    if (!teams.available || teams.recoveryFailure || this.cleanup.aborted) return unavailable
    if (!teamId) {
      const rows = (await teams.listTeams()).filter(team => !teams.quarantined.has(team.teamId))
      return { status: 200, teams: rows.map(team => {
        const { teamId, state, repo, tasks, frozen, integration, production } = teamReport(team, this.store)
        return { teamId, state, repo, total: tasks.length, succeeded: tasks.filter(t => t.state === 'succeeded').length,
          frozen: frozen.length, integration: integration.status, production: production.status }
      }) }
    }
    if (teams.quarantined.has(teamId)) return unavailable
    const team = await teams.getTeam(teamId)
    if (!team) return missing
    if (cancelReason === undefined) return teamReport(team, this.store)
    return teams.cancelFromHost(teamId, cancelReason)
  }

  async teamReport(teamId: string, session: string) {
    if (!this.teams || !session) return { status: 403 }
    if (this.teams.recoveryFailure || this.teams.quarantined.has(teamId)) return { status: 409, code: 'team_unavailable' }
    return this.teams.scoped(teamId, session, team => teamReport(team, this.store))
  }

  async cancelTeam(teamId: string, reason: string, session: string) {
    if (!this.teams) return { status: 403 }
    await this.recovery()
    if (!this.teams.available || this.teams.quarantined.has(teamId)) return { status: 409, code: 'team_unavailable' }
    return this.teams.cancelTeam(teamId, reason, session)
  }

  async cancel(ticketId: string, reason: string, request?: CancelRequest, session?: string) {
    if (session !== undefined) this.scopedTicket(ticketId, session)
    if (this.teams) await this.recovery()
    const result = await this.scheduler.cancel(ticketId, reason, request, !!this.teams)
    if (this.teams?.available && (result === true || this.scheduler.isFrozen(ticketId))) {
      await this.teams.syncCancellation(ticketId, reason, session ?? 'host')
    }
    return typeof result === 'boolean' ? { cancelled: result } : result
  }
}
