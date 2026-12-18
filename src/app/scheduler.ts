import { defaultPools } from '../deployment.ts'
import type { AgentKind } from '../contracts.ts'
import type { AgentAdapter, RunProbe, RunResult, TicketMode, WriteScope } from '../executors/adapter.ts'
import { failure } from '../executors/adapter.ts'
import { executionHostId, ProcessStop } from '../executors/process.ts'
import { frozenExpiry, type Ticket, type TicketStore } from '../store/db.ts'
import { repositoryRoot } from '../worktree/path-leases.ts'
import type { FleetLimits } from './control.ts'
import type { FleetHealth } from './health.ts'
import type { CancelRequest } from './requests.ts'
import type { Job, SchedulerOptions } from './scheduler-job.ts'
import { maxAttempts, circuitFailure, normalizeLimit, waitForRetry, dispatchBinding } from './scheduler-policy.ts'
import { SchedulerExecution } from './scheduler-execution.ts'

export type { AdapterDefaults, SchedulerOptions } from './scheduler-job.ts'
export { maxAttempts } from './scheduler-policy.ts'

interface Dispatch {
  job: Job
  catalog?: 'pending' | 'ready'
  resume?: () => void
}

type RecheckResult =
  | { status: 200; body: { state: 'queued' | 'blocked'; probe: RunProbe; reason: string } }
  | { status: 404 | 409 | 500; body: { error: string } }

export class Scheduler extends SchedulerExecution {
  private readonly queue: Dispatch[] = []
  private readonly jobs = new Map<string, Job>()
  private readonly activeByKind: Record<AgentKind, number> = { codex: 0, agy: 0, ds: 0 }
  // Insertion order tracks repository turns, values count held slots.
  private readonly activeByRepo = new Map<string, number>()
  private lastRepo?: string
  private leaseWake?: NodeJS.Timeout
  private limits: FleetLimits = { maxConcurrent: 1, pools: { ...defaultPools } }
  private active = 0
  private paused = false
  private recovering: boolean

  constructor(store: TicketStore, adapters: ReadonlyMap<AgentKind, AgentAdapter>, options: SchedulerOptions) {
    super(store, adapters, options)
    this.recovering = !!options.deferRecovery
    for (const row of this.store.listPathLeases()) {
      if (row.expiresAt === frozenExpiry) this.frozen.add(row.ticketId)
    }
    if (!this.recovering) this.store.purgeExpiredPathLeases()
    this.store.setSetting('fleet.host', executionHostId)
    this.setLimits(options)
  }

  recover(signal: AbortSignal): Promise<number> {
    return this.recovery.reconcile(AbortSignal.any([signal, this.shutdown.signal]), () => {
      this.recovering = false
      this.pump()
    })
  }

  async recheck(ticketId: string): Promise<RecheckResult> {
    const conflict = (error: string): RecheckResult => ({ status: 409, body: { error } })
    if (this.closed) return conflict('Scheduler is closed')
    if (this.recovering || this.frozen.has(ticketId) || this.store.isTeamTicket(ticketId)) return conflict('Team recovery requires host inspection')
    const ticket = this.store.getTicket(ticketId)
    if (!ticket) return { status: 404, body: { error: 'Ticket not found' } }
    if (ticket.state !== 'blocked' || this.store.pendingAttention(ticketId)) {
      return conflict('Ticket must be blocked without pending attention')
    }
    const run = ticket.currentRunId && this.store.getRun(ticket.currentRunId)
    if (!run || run.finishedAt !== null || (run.outcome !== 'alive' && run.outcome !== 'unknown')) {
      return conflict('Ticket has no unfinished recovery run')
    }
    const checked = await this.recovery.recheckBlocked(ticket, run, this.shutdown.signal)
    if (!checked) return conflict('Ticket state or current run changed during recheck')
    const { queued, reason, probe } = checked
    if (queued && !this.closed) {
      try {
        void this.enqueue(queued).catch((error) => this.recovery.onRecheckEnqueueError(queued, error))
      } catch (error) {
        this.recovery.onRecheckEnqueueError(queued, error)
        return { status: 500, body: { error: 'Could not enqueue the rechecked ticket' } }
      }
    }
    return { status: 200, body: { state: queued ? 'queued' : 'blocked', probe, reason } }
  }

  freeze(ticketId: string) {
    if (this.frozen.has(ticketId)) return
    this.frozen.add(ticketId)
    this.store.changes.publish(ticketId)
    this.abortTeamJob(ticketId, 'Team ticket frozen')
  }

  abortTeamJob(ticketId: string, reason: string) {
    const job = this.jobs.get(ticketId)
    if (job?.approved) job.controller.abort(new ProcessStop('policy_violation', reason))
  }

  teamStopReason(ticketId: string) {
    const job = this.jobs.get(ticketId)
    if (job?.approved && job.controller.signal.aborted) return (job.controller.signal.reason as ProcessStop).code
    return job?.teamFailure
  }

  isFrozen(ticketId: string) {
    return this.frozen.has(ticketId)
  }

  setLimits({ maxConcurrent, pools }: { maxConcurrent?: number; pools?: Partial<FleetLimits['pools']> }): void {
    const current = this.limits
    this.limits = {
      maxConcurrent: normalizeLimit(maxConcurrent, current.maxConcurrent),
      pools: {
        codex: normalizeLimit(pools?.codex, current.pools.codex),
        agy: normalizeLimit(pools?.agy, current.pools.agy),
        ds: normalizeLimit(pools?.ds, current.pools.ds),
      },
    }
    this.pump()
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (!paused) this.pump()
  }

  load(session?: string) {
    const { maxConcurrent, pools } = this.limits
    let active = this.active
    let queued = this.queue.length
    let byKind = { ...this.activeByKind }
    if (session !== undefined) {
      active = 0
      byKind = { codex: 0, agy: 0, ds: 0 }
      for (const { ticket, slot } of this.jobs.values()) {
        if (slot && ticket.initiatorSession === session) {
          active++
          byKind[slot]++
        }
      }
      queued = this.queue.filter(({ job }) => job.ticket.initiatorSession === session).length
    }
    return {
      active, byKind, queued,
      paused: this.paused, limits: { maxConcurrent, pools: { ...pools } },
    }
  }

  pressure() {
    const { maxConcurrent, pools } = this.limits
    const reasons = { paused: 0, catalog: 0, global: 0, codex: 0, agy: 0, ds: 0, dispatch: 0 }
    for (const { job: { ticket: { kind } }, catalog } of this.queue) {
      const reason = this.paused ? 'paused' : catalog === 'pending' ? 'catalog' : this.active >= maxConcurrent ? 'global'
        : this.activeByKind[kind] >= pools[kind] ? kind : 'dispatch'
      reasons[reason]++
    }
    const backoff = new Map<string, number>()
    for (const { backoffCode } of this.jobs.values()) {
      if (backoffCode !== undefined) backoff.set(backoffCode, (backoff.get(backoffCode) ?? 0) + 1)
    }
    return {
      remaining: Math.max(0, maxConcurrent - this.active), reasons, circuit: this.circuitState(),
      backoff: [...backoff].map(([code, count]) => ({ code, count })),
    }
  }

  circuitState(now = Date.now()): FleetHealth['circuit'] {
    const state = (kind: AgentKind) => {
      const until = this.openUntil.get(kind)
      return until !== undefined && until > now ? { open: true, until } : { open: false }
    }
    return { codex: state('codex'), agy: state('agy'), ds: state('ds') }
  }

  writeScope(kind: AgentKind, mode: TicketMode = 'implement'): WriteScope {
    return this.policy.writeScope(kind, mode)
  }

  enqueue(ticket: Ticket, approved?: () => boolean): Promise<RunResult> {
    if (this.closed) return Promise.reject(new Error('Scheduler is closed'))
    if (this.frozen.has(ticket.id)) return Promise.reject(new Error('Team ticket frozen'))
    const binding = dispatchBinding(this.store, ticket, approved)
    if (!binding) return Promise.reject(new Error('Invalid static dispatch'))
    const { marker, rework } = binding
    const existing = this.jobs.get(ticket.id)
    if (existing) return existing.promise
    if (ticket.state !== 'queued') return Promise.reject(new Error(`Ticket ${ticket.id} is not queued`))
    const { promise, resolve, reject } = Promise.withResolvers<RunResult>()
    const continuation = this.store.continuationForTicket(ticket)
    const job: Job = {
      ticket, approved, confirmStop: !!approved, repo: ticket.repo, continuation, attempt: ticket.attempts,
      retryAllowed: !!marker && !rework && JSON.parse(marker).retryAllowed === true,
      controller: new AbortController(), promise, resolve, reject,
    }
    const currentScope = this.writeScope(ticket.fallbackFrom ?? ticket.kind, ticket.mode)
    const blocked = !ticket.writeScope && this.writeScope('codex') === 'read-only'
      ? '旧工单未记录写权限，当前配置要求只读，无法安全恢复'
      : ticket.kind !== 'codex' && (ticket.writeScope === 'read-only' || currentScope === 'read-only')
        ? '当前执行器无法保证工单的只读权限，无法安全恢复' : undefined
    if (blocked) {
      const report = { state: 'blocked', summary: blocked, configurationBlocked: true } as const
      this.settle(job, { ok: true, finalText: JSON.stringify(report), report })
      return promise
    }
    if (!ticket.writeScope || (ticket.writeScope === 'workspace-write' && currentScope === 'read-only')) {
      const updated = this.store.recordWriteScope(ticket, currentScope, ticket.writeScope
        ? '当前配置将工单写权限收紧为 read-only' : '旧工单未记录写权限，按 workspace-write 恢复')
      if (!updated) {
        this.discard(job, 'write_scope', ticket.currentRunId)
        return promise
      }
      job.ticket = updated
    }
    const attemptsBefore = continuation?.executor === ticket.kind ? continuation.attemptsBefore : 0
    if (ticket.attempts - attemptsBefore >= maxAttempts) {
      this.settle(job, failure('attempt_limit', `已达恢复次数上限（${maxAttempts} 次尝试）`))
      return promise
    }
    if (!this.paused && this.isCircuitOpen(ticket.kind)) {
      this.settle(job, circuitFailure(ticket.kind))
      return promise
    }
    if (this.options.repoConcurrency) {
      try {
        job.repo = repositoryRoot(ticket.repo)
      } catch (error) {
        this.settle(job, failure('path_lease_error', String(error)))
        return promise
      }
    }
    this.queueJob(job)
    this.jobs.set(ticket.id, job)
    this.pump()
    return promise
  }

  private stopping(job: Job): boolean {
    return !!job.cancellation || (job.controller.signal.aborted && !this.policy.fallbackFor(job))
  }

  canCancel(ticket: Ticket): boolean {
    if (this.frozen.has(ticket.id)) return false
    const job = this.jobs.get(ticket.id)
    if (!job) return !this.closed && ticket.state === 'queued' && !ticket.currentRunId
    if (this.stopping(job)) return false
    return job.runId ? ticket.state === 'running' && job.runId === ticket.currentRunId
      : ticket.state === 'queued' && ticket.generation === job.ticket.generation && ticket.currentRunId === job.ticket.currentRunId
  }

  async cancel(ticketId: string, reason = 'Cancelled', request: CancelRequest = {}, confirmStop = false): Promise<boolean | { currentGeneration: number }> {
    const job = this.jobs.get(ticketId)
    if (this.closed ? !job : this.frozen.has(ticketId)) return false
    if (job && request.requestId && job.cancelId === request.requestId) {
      const result = await job.promise
      return result.ok || result.error.code !== 'stale_result'
    }
    // A Codex timeout can still hand off the ticket after the old process exits.
    const decision = this.store.requestCancellation(ticketId, executionHostId, reason, request, job && {
      ticket: job.ticket, runId: job.runId,
      stopping: this.stopping(job),
    })
    if (decision === 'stale') {
      if (job) this.recordStale(job, 'cancel', job.runId ?? job.ticket.currentRunId)
      return false
    }
    if (decision !== 'abort') return decision
    if (!job) return false
    job.confirmStop ||= confirmStop
    job.cancelId = request.requestId
    job.cancellation = new ProcessStop('cancelled', reason)
    job.controller.abort(job.cancellation)
    const queued = this.queue.findIndex((entry) => entry.job === job && !entry.resume)
    if (queued >= 0) {
      this.queue.splice(queued, 1)
      this.settle(job, failure('cancelled', reason))
      // Let a cascade remove queued siblings before dispatching another job.
      if (confirmStop) queueMicrotask(() => this.pump())
      else this.pump()
    }
    const result = await job.promise
    return !job.stopFailed && (result.ok || result.error.code !== 'stale_result')
  }

  async cancelTeamMember(ticket: Ticket, reason: string) {
    const job = this.jobs.get(ticket.id)
    if (job?.cancellation || job?.teamFailure || (job?.approved && job.controller.signal.aborted)) {
      await job.promise
      return
    }
    await this.cancel(ticket.id, reason, {
      expectedGeneration: ticket.generation, expectedRunId: ticket.currentRunId ?? null,
    }, true)
  }

  protected queueJob(job: Job): void {
    this.record(job, { event: 'queued' })
    this.queue.push({ job })
  }

  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.leaseWake)
    for (const { job, resume } of this.queue.splice(0)) {
      if (resume) continue // Retries already hold a run and follow running-job cancellation.
      this.finishJob(job)
      job.resolve(failure('scheduler_closed', 'Plugin shutting down; ticket remains queued'))
    }
    this.shutdown.abort()
    const jobs = [...this.jobs.values()]
    await Promise.allSettled(jobs.map(async (job) => {
      await this.cancel(job.ticket.id, 'Plugin shutting down')
      await job.promise
    }))
  }

  protected finishJob(job: Job): void {
    this.jobs.delete(job.ticket.id)
    this.resources.releaseLease(job, this.frozen.has(job.ticket.id))
  }

  private nextDispatch(skipped: Set<Dispatch>): number {
    const available = ({ job: { slot, ticket: { id, kind } }, catalog }: Dispatch) =>
      !this.frozen.has(id) && catalog !== 'pending' && slot === undefined && this.activeByKind[kind] < this.limits.pools[kind]
    const limit = this.options.repoConcurrency
    if (!limit) return this.queue.findIndex(entry => !skipped.has(entry) && available(entry))

    // Preserve pool FIFO within a repository, except for entries waiting on paths.
    const heads = new Map<string, number>()
    this.queue.forEach((entry, index) => {
      const { repo } = entry.job
      if (!skipped.has(entry) && !heads.has(repo)) heads.set(repo, index)
      if (!this.activeByRepo.has(repo)) this.activeByRepo.set(repo, 0)
    })
    // Rotate after admitting arrivals since the previous dispatch, including with one global slot.
    if (this.lastRepo !== undefined) {
      const active = this.activeByRepo.get(this.lastRepo)!
      this.activeByRepo.delete(this.lastRepo)
      this.activeByRepo.set(this.lastRepo, active)
      this.lastRepo = undefined
    }
    for (const [repo, active] of this.activeByRepo) {
      const index = heads.get(repo)
      if (index === undefined && !active) this.activeByRepo.delete(repo)
      if (index !== undefined && active < limit && available(this.queue[index])) return index
    }
    return -1
  }

  private pump(): void {
    clearTimeout(this.leaseWake)
    const skipped = new Set<Dispatch>()
    while (!this.closed && !this.paused && !this.recovering && this.active < this.limits.maxConcurrent) {
      const index = this.nextDispatch(skipped)
      if (index < 0) {
        // A lease from another host can expire or be released without a local slot event.
        if (skipped.size) {
          this.leaseWake = setTimeout(() => this.pump(), Math.min(this.resources.pathLeaseTtlMs, 1_000))
          this.leaseWake.unref()
        }
        return
      }
      const entry = this.queue[index]
      const { job, resume } = entry
      const { repo, ticket: { kind } } = job
      // A release can pump the next slot before Foreman processes the preceding result.
      if (job.approved && !job.approved()) {
        this.queue.splice(index, 1)
        this.settle(job, failure('cancelled', 'Static dispatch stopped'))
        continue
      }
      const settings = this.options.defaults.get(kind)
      if (!resume && !entry.catalog && kind !== 'agy' && this.options.modelCatalog && settings) {
        // Leave the slot available to unrelated jobs while the first lookup is pending.
        const waiting = this.policy.resolveConfig(job, settings).model && this.resources.refreshCatalog(job)
        if (waiting) {
          entry.catalog = 'pending'
          void waiting.then(() => {
            entry.catalog = 'ready'
            this.pump()
          })
          continue
        }
        entry.catalog = 'ready'
      }
      try {
        if (!this.resources.acquireLease(job)) {
          skipped.add(entry)
          continue
        }
      } catch (error) {
        this.queue.splice(index, 1)
        this.settle(job, failure('path_lease_error', String(error)))
        continue
      }
      this.queue.splice(index, 1)
      job.slot = kind
      this.active++
      this.activeByKind[kind]++
      if (this.options.repoConcurrency) {
        this.activeByRepo.set(repo, this.activeByRepo.get(repo)! + 1)
        this.lastRepo = repo
      }
      if (resume) {
        resume()
        continue
      }
      void this.run(job).then(() => this.releaseSlot(job), (error) => {
        this.finishJob(job)
        this.recordJobError(job, 'dispatch_error')
        job.reject(error)
        this.releaseSlot(job)
      })
    }
  }

  private releaseSlot(job: Job): void {
    const kind = job.slot
    if (kind === undefined) return this.pump() // A parked retry ended without a slot.
    job.slot = undefined
    this.active--
    this.activeByKind[kind]--
    if (this.options.repoConcurrency) {
      const { repo } = job
      this.activeByRepo.set(repo, this.activeByRepo.get(repo)! - 1)
    }
    this.pump()
  }

  protected async waitForRetrySlot(job: Job, delay: number): Promise<void> {
    const signal = AbortSignal.any([job.controller.signal, this.shutdown.signal])
    const backoff = waitForRetry(delay, signal)
    this.releaseSlot(job)
    await backoff
    job.backoffCode = undefined
    signal.throwIfAborted()

    const { promise, resolve } = Promise.withResolvers<void>()
    const entry = { job, resume: resolve }
    const onAbort = () => {
      const index = this.queue.indexOf(entry)
      if (index >= 0) {
        this.queue.splice(index, 1)
        this.pump()
      }
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    this.queue.push(entry)
    try {
      this.pump()
      await promise
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}
