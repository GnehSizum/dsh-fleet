import { ProcessStop } from '../executors/process.ts'
import type { TicketStore } from '../store/db.ts'
import type { Job, SchedulerOptions } from './scheduler-job.ts'
import { normalizeLimit } from './scheduler-policy.ts'

// A retry or handoff can leave a pool slot without releasing its worktree.
export class DispatchResources {
  readonly pathLeaseTtlMs: number

  constructor(private readonly store: TicketStore, private readonly options: SchedulerOptions) {
    this.pathLeaseTtlMs = normalizeLimit(options.pathLeaseTtlMs, 120_000)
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
