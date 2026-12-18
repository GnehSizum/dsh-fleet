import { ProcessStop } from '../executors/process.ts'
import type { TicketStore } from '../store/db.ts'
import type { Job, SchedulerOptions } from './scheduler-job.ts'
import { normalizeLimit, waitForRetry } from './scheduler-policy.ts'

// A retry or handoff can leave a pool slot without releasing its worktree.
export class DispatchResources {
  readonly pathLeaseTtlMs: number

  constructor(private readonly store: TicketStore, private readonly options: SchedulerOptions,
    private readonly shutdown: AbortSignal) {
    this.pathLeaseTtlMs = normalizeLimit(options.pathLeaseTtlMs, 120_000)
  }

  // A dispatch can stop waiting without cancelling the shared refresh for other consumers.
  refreshCatalog(job: Job): Promise<void> | undefined {
    const catalog = this.options.modelCatalog
    const { kind } = job.ticket
    if (!catalog || kind === 'agy') return
    const pending = catalog.refresh(kind).catch(() => {})
    const status = catalog.status?.()[kind]
    if (status ? status.updatedAt !== null : catalog.current()[kind].length > 0) return
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, job.controller.signal, this.shutdown])
    if (signal.aborted) return
    return Promise.race([pending, waitForRetry(1_000, signal)]).finally(() => stop.abort())
  }

  acquireLease(job: Job): boolean {
    if (job.lease) return true // Retries and executor handoffs retain the same reservation.
    const tokens = this.store.acquirePathLeases(job.ticket.id, this.pathLeaseTtlMs)
    if (!tokens) return false
    const timer = setInterval(() => {
      try {
        if (this.store.renewPathLease(tokens, this.pathLeaseTtlMs)) return
        throw new Error('路径租约已失效')
      } catch (error) {
        this.options.onTicketError?.(job.ticket.id, 'renew path lease', error)
        job.controller.abort(new ProcessStop('policy_violation', '无法续订路径租约，已停止执行'))
      }
    }, Math.max(1, Math.floor(this.pathLeaseTtlMs / 3)))
    timer.unref()
    job.lease = { tokens, timer }
    return true
  }

  releaseLease(job: Job, frozen: boolean) {
    if (!job.lease) return
    clearInterval(job.lease.timer)
    if (job.stopFailed || frozen) return
    try {
      this.store.releasePathLease(job.lease.tokens)
    } catch (error) {
      this.options.onTicketError?.(job.ticket.id, 'release path lease', error)
    }
    job.lease = undefined
  }
}
