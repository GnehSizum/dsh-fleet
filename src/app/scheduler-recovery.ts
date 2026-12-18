import { agyDisabled } from '../deployment.ts'
import type { AgentKind } from '../contracts.ts'
import type { AgentAdapter, ProbeDetails } from '../executors/adapter.ts'
import { executionHostId } from '../executors/process.ts'
import type { ExecutionRun, Ticket, TicketStore } from '../store/db.ts'
import { recordError, type SchedulerOptions } from './scheduler-job.ts'

export class SchedulerRecovery {
  constructor(private readonly store: TicketStore, private readonly adapters: ReadonlyMap<AgentKind, AgentAdapter>,
    private readonly options: SchedulerOptions, private readonly frozen: ReadonlySet<string>) {}

  async reconcile(signal: AbortSignal, resume: () => void): Promise<number> {
    if (signal.aborted) return 0
    const blocked = this.store.listBlockedForRecheck()
    let count = 0
    for (const ticket of this.store.listTickets({ state: 'running' })) {
      if (signal.aborted) break
      if (this.frozen.has(ticket.id) || this.store.isTeamTicket(ticket.id)) continue
      try {
        if (!ticket.currentRunId) {
          if (this.store.recoverLegacyRun(ticket.id)) count++
          continue
        }
        const run = this.store.getRun(ticket.currentRunId)
        if (!run) continue
        const result = await this.probe(ticket, run, signal)
        if (!signal.aborted && this.store.recoverRun(run.runId, result)) {
          count++
          if (result.probe !== 'gone') this.options.flushDeliveries?.()
        }
      } catch (error) {
        this.recordRecoveryError(ticket, error)
      }
    }
    for (const ticket of blocked) {
      if (signal.aborted) break
      if (this.frozen.has(ticket.id) || this.store.isTeamTicket(ticket.id)) continue
      try {
        const run = this.store.getRun(ticket.currentRunId!)
        if (run && await this.recheckBlocked(ticket, run, signal)) count++
      } catch (error) {
        this.recordRecoveryError(ticket, error)
      }
    }
    if (!signal.aborted) {
      this.store.purgeExpiredPathLeases()
      resume()
    }
    // Mount loads the persisted queue once both recovery passes have finished.
    return count
  }

  private recordRecoveryError(ticket: Ticket, error: unknown): void {
    this.options.onTicketError?.(ticket.id, 'recover', error)
    recordError(this.options, ticket, 'recovery_error', ticket.currentRunId
      ? { runId: ticket.currentRunId, generation: ticket.generation } : undefined)
    try {
      this.store.appendAudit(ticket.id, 'scheduler', 'recovery_error',
        JSON.stringify({ runId: ticket.currentRunId, state: ticket.state, error: String(error) }))
    } catch (auditError) {
      this.options.onTicketError?.(ticket.id, 'record recovery error', auditError)
    }
  }

  onRecheckEnqueueError(ticket: Ticket, error: unknown): void {
    this.options.onTicketError?.(ticket.id, 'enqueue after recheck', error)
    try {
      const report = { state: 'failed', summary: '重新核查后入队失败，可重试工单' } as const
      const run = this.store.finishQueued(ticket, executionHostId, 'failed', report, `recheck_enqueue_failed: ${String(error)}`)
      if (run) {
        recordError(this.options, ticket, 'recheck_enqueue_failed', run)
        this.options.flushDeliveries?.()
      }
    } catch (persistError) {
      this.options.onTicketError?.(ticket.id, 'record recheck enqueue failure', persistError)
      recordError(this.options, ticket, 'recheck_enqueue_failed')
    }
  }

  async recheckBlocked(ticket: Ticket, run: ExecutionRun, signal: AbortSignal) {
    const probe = await this.probe(ticket, run, signal)
    if (signal.aborted) return
    const checked = this.store.recheckRun(ticket.id, run.runId, probe)
    if (checked) return { ...checked, probe: probe.probe }
  }

  async probeTeam(ticket: Ticket, run: ExecutionRun, signal: AbortSignal): Promise<ProbeDetails> {
    const result = await this.probe(ticket, run, signal)
    if (result.probe !== 'gone' || run.kind === 'ds') return result
    // A CLI leader can exit before its detached process group. Never signal a
    // possibly reused PID. Only ESRCH proves the entire group is gone.
    if (!run.pid || run.pid <= 1) return { probe: 'unknown' }
    try {
      process.kill(-run.pid, 0)
      return { probe: 'alive' }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? result : { probe: 'unknown' }
    }
  }

  private async probe(ticket: Ticket, run: ExecutionRun, signal: AbortSignal): Promise<ProbeDetails> {
    if (run.kind === 'agy' && this.options.agyEnabled !== true) {
      return { probe: 'unknown', reason: agyDisabled.error + '。无法确认上一轮是否结束' }
    }
    const adapter = this.adapters.get(run.kind)
    if (signal.aborted || !adapter?.probe) return { probe: 'unknown' }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
    const timedOut = Promise.withResolvers<ProbeDetails>()
    const onAbort = () => timedOut.resolve({ probe: 'unknown', reason: '上一轮执行核查超时，待重新核查' })
    deadline.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await Promise.race([adapter.probe({ dsTurn: run.dsTurn, cwd: ticket.cwd, hostId: run.hostId, pid: run.pid,
        pidStart: run.pidStart, signal: deadline }, run.externalId), timedOut.promise])
      return typeof result === 'string' ? { probe: result } : result
    } catch (error) {
      // Missing or inaccessible host metadata is insufficient to release the worktree.
      this.options.onTicketError?.(ticket.id, 'probe', error)
      recordError(this.options, ticket, 'probe_error', run)
      return { probe: 'unknown' }
    } finally {
      deadline.removeEventListener('abort', onAbort)
    }
  }
}
