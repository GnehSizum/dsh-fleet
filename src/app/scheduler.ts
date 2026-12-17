import { defaultPools, type DeploymentConfig } from '../deployment.ts'
import type { AgentAdapter, AgentKind, ProbeDetails, RunHandle, RunProbe, RunResult, StartSpec, TicketMode, WriteScope } from '../executors/adapter.ts'
import { failure } from '../executors/adapter.ts'
import { executorFailure, failureFromStop, providerHint, resumeUnavailable } from '../executors/errors.ts'
import { executionHostId, ProcessStop } from '../executors/process.ts'
import type { FleetHealth } from '../health.ts'
import { modelEffortConflict, type ExecutionConfig, type ModelOverrides, type ModelSource } from '../model-settings.ts'
import { nestedOrchestration, temporaryRoots } from '../permissions/policy.ts'
import type { PromptSettings } from '../prompt-settings.ts'
import { describeInvalidReport } from '../reports/parse.ts'
import type { Report } from '../reports/schema.ts'
import { frozenExpiry, type ExecutionRun, type ResultReport, type RunIdentity, type Ticket, type TicketStore } from '../store/db.ts'
import type { CancelRequest } from '../ticket-input.ts'
import { repositoryRoot } from '../worktree/path-leases.ts'
import type { FleetLimits } from './control.ts'
import { IdleMonitor } from './idle-monitor.ts'
import type { createModelCatalog } from './model-catalog.ts'
import { resolveExecutionConfig, ticketOverrides } from './model-settings.ts'
import { buildRunPrompt } from './prompt.ts'
import { quotaWarning, type createQuotaService } from './quota.ts'
import { redact } from './redact.ts'
import type { TraceDetails, TraceEntry } from './trace.ts'

export type AdapterDefaults = Pick<StartSpec, 'sandbox' | 'model' | 'effort' | 'timeoutMs' | 'idleTimeoutMs' | 'autoReview'>

type Catalog = ReturnType<typeof createModelCatalog>

interface Options {
  maxConcurrent: number
  repoConcurrency?: number
  pathLeaseTtlMs?: number
  deferRecovery?: boolean
  pools?: Readonly<Record<AgentKind, number>>
  fallback?: DeploymentConfig['fallback']
  budget?: DeploymentConfig['budget']
  quota?: ReturnType<typeof createQuotaService>
  defaults: ReadonlyMap<AgentKind, AdapterDefaults>
  modelCatalog?: Pick<Catalog, 'current' | 'refresh'> & Partial<Pick<Catalog, 'status'>>
  modelSettings?(): ModelOverrides
  sessionModelSettings?(sessionId: string): ModelOverrides
  judgeRevision?(): number
  promptSettings?(): PromptSettings
  prepare?(ticket: Ticket, signal: AbortSignal): Promise<Pick<Ticket, 'cwd' | 'branch' | 'baseCommit'>>
  checkTeamScope?(ticket: Ticket, signal: AbortSignal): Promise<boolean>
  artifacts?(ticket: Ticket, signal: AbortSignal, runId: string): Promise<Report['artifacts']>
  progressFingerprint?(ticket: Ticket, signal: AbortSignal): Promise<string | null>
  trace?(ticketId: string, entry: TraceEntry): void
  flushDeliveries?(): void
  onTicketError?(ticketId: string, operation: string, error: unknown): void
}

// Never infer retry permission from worker summaries or diagnostic text.
function teamTransient(result: RunResult) {
  if (!result.ok && result.error.category === 'transient' &&
      ['network', 'codex_error', 'ds_error', 'execution_error'].includes(result.error.code)) return result.error.code
}

const retryDelays = [15_000, 60_000]
export const maxAttempts = retryDelays.length + 1
const circuitMs = 10 * 60_000
const fallbackExclusions = new Set(['cancelled', 'policy_violation', 'invalid_report', 'unsupported_kind', 'circuit_open'])
const sourceLabel: Record<ModelSource, string> = { ticket: '工单', session: '会话', panel: '面板', config: '配置' }

function circuitFailure(kind: AgentKind): RunResult {
  return failure('circuit_open', `${kind} 暂停派工。${providerHint}如遇供应商限流，请稍后重试。`)
}

function normalizeLimit(value: number | undefined, current: number): number {
  if (value === undefined || !Number.isFinite(value)) return current
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(value)))
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve) => {
    const timer = setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
  })
}

interface Job {
  ticket: Ticket
  repo: string
  continuation?: ReturnType<TicketStore['continuationForTicket']>
  attempt: number
  runId?: string
  controller: AbortController
  cancellation?: ProcessStop
  approved?: () => boolean
  teamFailure?: string
  retryAllowed?: boolean
  confirmStop?: boolean
  stopFailed?: boolean
  cancelId?: string
  slot?: AgentKind
  lease?: { tokens: string[]; timer: NodeJS.Timeout }
  backoffCode?: string
  timeout?: { kind: 'idle' | 'duration'; timeoutMs: number; at: number }
  budgets?: { maxDurationMs: number; idleTimeoutMs?: number }
  runStartedAt?: number
  promise: Promise<RunResult>
  resolve(result: RunResult): void
  reject(error: unknown): void
}

interface Dispatch {
  job: Job
  catalog?: 'pending' | 'ready'
  resume?: () => void
}

type RecheckResult =
  | { status: 200; body: { state: 'queued' | 'blocked'; probe: RunProbe; reason: string } }
  | { status: 404 | 409 | 500; body: { error: string } }

export class Scheduler {
  private readonly queue: Dispatch[] = []
  private readonly jobs = new Map<string, Job>()
  private readonly shutdown = new AbortController()
  private readonly openUntil = new Map<AgentKind, number>()
  private readonly activeByKind: Record<AgentKind, number> = { codex: 0, agy: 0, ds: 0 }
  // Insertion order tracks repository turns, values count held slots.
  private readonly activeByRepo = new Map<string, number>()
  private lastRepo?: string
  private readonly pathLeaseTtlMs: number
  private leaseWake?: NodeJS.Timeout
  private limits: FleetLimits = { maxConcurrent: 1, pools: { ...defaultPools } }
  private active = 0
  private closed = false
  private paused = false
  private recovering: boolean
  private readonly frozen = new Set<string>()

  constructor(
    private readonly store: TicketStore,
    private readonly adapters: ReadonlyMap<AgentKind, AgentAdapter>,
    private readonly options: Options,
  ) {
    this.pathLeaseTtlMs = normalizeLimit(options.pathLeaseTtlMs, 120_000)
    this.recovering = !!options.deferRecovery
    for (const row of this.store.listPathLeases()) {
      if (row.expiresAt === frozenExpiry) this.frozen.add(row.ticketId)
    }
    if (!this.recovering) this.store.purgeExpiredPathLeases()
    this.store.setSetting('fleet.host', executionHostId)
    this.setLimits(options)
  }

  async recover(signal: AbortSignal): Promise<number> {
    signal = AbortSignal.any([signal, this.shutdown.signal])
    if (signal.aborted) return 0
    const blocked = this.store.listBlockedForRecheck()
    let count = 0
    for (const ticket of this.store.listTickets({ state: 'running' })) {
      if (signal.aborted) break
      if (this.frozen.has(ticket.id) || this.store.teamBinding(ticket.id) !== undefined) continue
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
      if (this.frozen.has(ticket.id) || this.store.teamBinding(ticket.id) !== undefined) continue
      try {
        const run = this.store.getRun(ticket.currentRunId!)
        if (run && await this.recheckBlocked(ticket, run, signal)) count++
      } catch (error) {
        this.recordRecoveryError(ticket, error)
      }
    }
    if (!signal.aborted) {
      this.store.purgeExpiredPathLeases()
      this.recovering = false
      this.pump()
    }
    // Mount loads the persisted queue once both recovery passes have finished.
    return count
  }

  private recordRecoveryError(ticket: Ticket, error: unknown): void {
    this.options.onTicketError?.(ticket.id, 'recover', error)
    this.recordError(ticket, 'recovery_error', ticket.currentRunId
      ? { runId: ticket.currentRunId, generation: ticket.generation } : undefined)
    try {
      this.store.appendAudit(ticket.id, 'scheduler', 'recovery_error',
        JSON.stringify({ runId: ticket.currentRunId, state: ticket.state, error: String(error) }))
    } catch (auditError) {
      this.options.onTicketError?.(ticket.id, 'record recovery error', auditError)
    }
  }

  async recheck(ticketId: string): Promise<RecheckResult> {
    const conflict = (error: string): RecheckResult => ({ status: 409, body: { error } })
    if (this.closed) return conflict('Scheduler is closed')
    if (this.recovering || this.frozen.has(ticketId) || this.store.teamBinding(ticketId) !== undefined) return conflict('Team recovery requires host inspection')
    const ticket = this.store.getTicket(ticketId)
    if (!ticket) return { status: 404, body: { error: 'Ticket not found' } }
    if (ticket.state !== 'blocked' || this.store.pendingAttention(ticketId)) {
      return conflict('Ticket must be blocked without pending attention')
    }
    const run = ticket.currentRunId && this.store.getRun(ticket.currentRunId)
    if (!run || run.finishedAt !== null || (run.outcome !== 'alive' && run.outcome !== 'unknown')) {
      return conflict('Ticket has no unfinished recovery run')
    }
    const checked = await this.recheckBlocked(ticket, run, this.shutdown.signal)
    if (!checked) return conflict('Ticket state or current run changed during recheck')
    const { queued, reason, probe } = checked
    if (queued && !this.closed) {
      try {
        void this.enqueue(queued).catch((error) => this.onRecheckEnqueueError(queued, error))
      } catch (error) {
        this.onRecheckEnqueueError(queued, error)
        return { status: 500, body: { error: 'Could not enqueue the rechecked ticket' } }
      }
    }
    return { status: 200, body: { state: queued ? 'queued' : 'blocked', probe, reason } }
  }

  private onRecheckEnqueueError(ticket: Ticket, error: unknown): void {
    this.options.onTicketError?.(ticket.id, 'enqueue after recheck', error)
    try {
      const report = { state: 'failed', summary: '重新核查后入队失败，可重试工单' } as const
      const run = this.store.finishQueued(ticket, executionHostId, 'failed', report, `recheck_enqueue_failed: ${String(error)}`)
      if (run) {
        this.recordError(ticket, 'recheck_enqueue_failed', run)
        this.options.flushDeliveries?.()
      }
    } catch (persistError) {
      this.options.onTicketError?.(ticket.id, 'record recheck enqueue failure', persistError)
      this.recordError(ticket, 'recheck_enqueue_failed')
    }
  }

  private async recheckBlocked(ticket: Ticket, run: ExecutionRun, signal: AbortSignal) {
    const probe = await this.probe(ticket, run, signal)
    if (signal.aborted) return
    const checked = this.store.recheckRun(ticket.id, run.runId, probe)
    if (checked) return { ...checked, probe: probe.probe }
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

  async probeTeam(ticket: Ticket, run: ExecutionRun, signal = this.shutdown.signal): Promise<ProbeDetails> {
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
      this.recordError(ticket, 'probe_error', run)
      return { probe: 'unknown' }
    } finally {
      deadline.removeEventListener('abort', onAbort)
    }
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
    if (mode === 'plan') return 'read-only'
    const codex = this.options.defaults.get('codex')
    return kind === 'codex' && codex?.autoReview === false && codex.sandbox === 'read-only' ? 'read-only' : 'workspace-write'
  }

  enqueue(ticket: Ticket, approved?: () => boolean): Promise<RunResult> {
    if (this.closed) return Promise.reject(new Error('Scheduler is closed'))
    if (this.frozen.has(ticket.id)) return Promise.reject(new Error('Team ticket frozen'))
    const marker = this.store.teamBinding(ticket.id)
    const rework = approved && ticket.generation >= 2 && ticket.generation <= 3 &&
      ticket.attempts === ticket.generation - 1 && !!this.store.teamBinding(ticket.id, ticket.generation)
    if ((marker !== undefined) !== !!approved ||
        (approved && ((!rework && (ticket.generation || ticket.attempts || ticket.externalId)) || ticket.fallbackFrom || ticket.kind === 'agy'))) {
      return Promise.reject(new Error('Invalid static dispatch'))
    }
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
    return !!job.cancellation || (job.controller.signal.aborted && !this.fallbackFor(job))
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

  private queueJob(job: Job): void {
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

  // A dispatch can stop waiting without cancelling the shared refresh for other consumers.
  private refreshCatalog(job: Job): Promise<void> | undefined {
    const catalog = this.options.modelCatalog
    const { kind } = job.ticket
    if (!catalog || kind === 'agy') return
    const pending = catalog.refresh(kind).catch(() => {})
    const status = catalog.status?.()[kind]
    if (status ? status.updatedAt !== null : catalog.current()[kind].length > 0) return
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, job.controller.signal, this.shutdown.signal])
    if (signal.aborted) return
    return Promise.race([pending, waitForRetry(1_000, signal)]).finally(() => stop.abort())
  }

  private acquireLease(job: Job): boolean {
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

  private finishJob(job: Job): void {
    this.jobs.delete(job.ticket.id)
    if (!job.lease) return
    clearInterval(job.lease.timer)
    if (job.stopFailed || this.frozen.has(job.ticket.id)) return
    try {
      this.store.releasePathLease(job.lease.tokens)
    } catch (error) {
      this.options.onTicketError?.(job.ticket.id, 'release path lease', error)
    }
    job.lease = undefined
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
          this.leaseWake = setTimeout(() => this.pump(), Math.min(this.pathLeaseTtlMs, 1_000))
          this.leaseWake.unref()
        }
        return
      }
      const entry = this.queue[index]
      const { job, resume } = entry
      const { repo, ticket: { kind } } = job
      // A release can pump the next slot before the asynchronous ledger writer wakes.
      if (job.approved && !job.approved()) {
        this.queue.splice(index, 1)
        this.settle(job, failure('cancelled', 'Static dispatch stopped'))
        continue
      }
      const settings = this.options.defaults.get(kind)
      if (!resume && !entry.catalog && kind !== 'agy' && this.options.modelCatalog && settings) {
        // Leave the slot available to unrelated jobs while the first lookup is pending.
        const waiting = this.resolveConfig(job, settings).model && this.refreshCatalog(job)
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
        if (!this.acquireLease(job)) {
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

  private async waitForRetrySlot(job: Job, delay: number): Promise<void> {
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

  private isCircuitOpen(kind: AgentKind): boolean {
    return (this.openUntil.get(kind) ?? 0) > Date.now()
  }

  private record(job: Job, event: TraceDetails): void {
    this.options.trace?.(job.ticket.id, { ...event, kind: job.ticket.kind, mode: job.ticket.mode,
      attempt: job.attempt, ...(job.runId && { runId: job.runId }) })
  }

  private recordError(ticket: Ticket, code: string, run?: { runId: string; generation: number | null },
    attempt = ticket.attempts): void {
    this.options.trace?.(ticket.id, { event: 'error', code, runId: run?.runId ?? null,
      generation: run ? run.generation : ticket.generation, kind: ticket.kind, mode: ticket.mode, attempt })
  }

  private recordJobError(job: Job, code: string, run?: RunIdentity): void {
    if (!this.options.trace) return
    const runId = job.runId ?? job.ticket.currentRunId
    if (!run && runId) {
      try {
        const candidate = this.store.getRun(runId)
        if (job.runId || candidate?.finishedAt === null) run = candidate
      } catch {
        // A store failure can prevent reading run metadata for this error.
      }
    }
    this.recordError(job.ticket, code, run ?? (job.runId ? { runId: job.runId, generation: null } : undefined), job.attempt)
  }

  private fallbackFor({ ticket, approved }: Job) {
    if (approved) return
    const fallback = this.options.fallback
    if (ticket.mode !== 'plan' && fallback?.enabled && ticket.kind === fallback.from && !ticket.fallbackFrom) return fallback
  }

  private resolveConfig({ ticket, approved }: Job, settings: AdapterDefaults): ExecutionConfig {
    const { kind, initiatorSession } = ticket
    if (approved) return resolveExecutionConfig(kind, {}, undefined, undefined, ticket)
    const session = initiatorSession ? this.options.sessionModelSettings?.(initiatorSession) : undefined
    return resolveExecutionConfig(kind, settings, this.options.modelSettings?.()[kind],
      session?.[kind], ticketOverrides(ticket))
  }

  private invalidConfig(kind: AgentKind, config: ExecutionConfig) {
    const { model, effort, modelSource, effortSource } = config
    const conflict = effort && modelEffortConflict(this.options.modelCatalog?.current()[kind], model, effort)
    if (conflict && modelSource && effortSource) {
      return failure('model_effort_unsupported', `${kind} 模型 ${model}（来源 ${sourceLabel[modelSource]}）` +
        `不支持推理强度 ${effort}（来源 ${sourceLabel[effortSource]}）。可用档位 ${conflict.choices.join('、')}。`, 'config')
    }
  }

  private tokenLimit(ticketId: string) {
    const limit = this.options.budget?.maxTicketTokens
    if (!limit) return
    const totalTokens = this.store.knownTokens(ticketId)
    if (totalTokens !== null && totalTokens >= limit) {
      return failure('ticket_token_limit', `工单已知用量 ${totalTokens} token，达到单票上限 ${limit}，请调整预算后重试`)
    }
  }

  private async run(job: Job): Promise<void> {
    const { controller, ticket, continuation } = job
    const { signal } = controller
    const { kind } = ticket
    const { prepare, artifacts, defaults } = this.options
    const adapter = this.adapters.get(kind)
    const settings = defaults.get(kind)
    if (!adapter || !settings) {
      this.settle(job, failure('unsupported_kind', `No adapter configured for ${kind}`))
      return
    }
    let initial = this.resolveConfig(job, settings)
    if (signal.aborted) {
      const reason: ProcessStop = signal.reason
      this.settle(job, failureFromStop(reason))
      return
    }
    const invalid = this.tokenLimit(ticket.id) ?? this.invalidConfig(kind, initial)
    if (invalid || this.isCircuitOpen(kind)) {
      this.settle(job, invalid ?? circuitFailure(kind))
      return
    }
    const claimed = this.store.beginRun(ticket, executionHostId, job.lease!.tokens)
    if (claimed === 'busy') {
      const report = { state: 'blocked', summary: '工作树已有未确认结束的执行，待核查' } as const
      this.settle(job, { ok: true, finalText: JSON.stringify(report), report })
      return
    }
    if (!claimed) {
      this.discard(job, 'claim', ticket.currentRunId)
      return
    }
    let runId = claimed
    job.runId = runId
    job.attempt++
    job.timeout = undefined
    const answerInput = this.store.answerForRun(runId)
    const { timeoutMs } = settings
    const idleTimeoutMs = settings.idleTimeoutMs && settings.idleTimeoutMs > 0 ? settings.idleTimeoutMs : undefined
    job.budgets = { maxDurationMs: timeoutMs, ...(idleTimeoutMs && { idleTimeoutMs }) }
    job.runStartedAt = Date.now()
    const timer = setTimeout(() => {
      if (signal.aborted || job.timeout) return
      job.timeout = { kind: 'duration', timeoutMs, at: Date.now() }
      controller.abort(new ProcessStop('timeout', `Timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    let handle: RunHandle | undefined
    let stopping: Promise<void> | undefined
    let activeMonitor: IdleMonitor | undefined
    let lastProgressSummary: string | undefined
    let lastToolState = new Map<string, string | undefined>()
    const stop = () => {
      if (handle && !stopping) stopping = handle.cancel(signal.reason.message).catch(() => {
        if (job.confirmStop) job.stopFailed = true
      })
    }
    signal.addEventListener('abort', stop, { once: true })
    if (job.approved) signal.addEventListener('abort', () => this.store.changes.publish(ticket.id), { once: true })
    const execute = async (launch: () => Promise<RunHandle>): Promise<RunResult> => {
      let monitor: IdleMonitor | undefined
      if (idleTimeoutMs) {
        monitor = new IdleMonitor({
          idleTimeoutMs,
          onIdle: () => {
            if (signal.aborted || job.timeout) return
            job.timeout = { kind: 'idle', timeoutMs: idleTimeoutMs, at: Date.now() }
            controller.abort(new ProcessStop('idle_timeout', `Idle timeout after ${idleTimeoutMs} ms without progress`))
          },
          onWarning: () => {
            if (signal.aborted || job.timeout) return
            const elapsed = monitor?.idleElapsedMs ?? Math.floor(idleTimeoutMs / 2)
            this.store.appendAudit(job.ticket.id, 'scheduler', 'idle_warning', JSON.stringify({
              runId, idleTimeoutMs, idleMs: elapsed,
            }))
            this.record(job, { event: 'warning', message: `No effective progress for ${elapsed} ms` })
          },
          ...(this.options.progressFingerprint && {
            fingerprint: () => this.options.progressFingerprint!(job.ticket, signal),
          }),
        })
      }
      activeMonitor = monitor
      lastProgressSummary = undefined
      lastToolState = new Map()
      monitor?.start()
      try {
        handle = await launch()
        if (signal.aborted) stop()
        const outcome = await handle.done
        if (outcome.usage && this.store.isRunCurrent(runId)) this.store.recordUsage(runId, outcome.usage)
        const reported = outcome.usage?.model ?? (outcome.ok ? outcome.report?.usage?.model : undefined)
        if (job.approved && ticket.model && reported && ticket.model !== reported) {
          return failure('policy_violation', 'Executor reported an unapproved model')
        }
        return outcome
      } finally {
        monitor?.stop()
        if (activeMonitor === monitor) activeMonitor = undefined
        await stopping
        handle = undefined
        stopping = undefined
      }
    }

    let result: RunResult
    let resumeFailed = false
    let reportArtifacts: Report['artifacts']
    try {
      const recovered = !!ticket.externalId || this.store.wasRecovered(ticket.id)
      const worktree = await prepare?.(ticket, signal) ?? ticket
      const checkpoint = { cwd: worktree.cwd, branch: worktree.branch, baseCommit: worktree.baseCommit }
      signal.throwIfAborted()
      if (!this.store.updateRun(runId, checkpoint)) {
        this.discard(job, 'prepare', runId)
        return
      }
      const prepared = job.ticket = { ...ticket, ...checkpoint }
      // Settings saved while the worktree was being prepared must apply to this launch.
      initial = this.resolveConfig(job, settings)
      const promptOptions = {
        context: ticket.context,
        mode: ticket.mode,
        fallbackFrom: ticket.fallbackFrom,
        failure: ticket.fallbackFrom && this.store.fallbackCode(ticket.id),
        answerInput,
        input: continuation?.kind === 'input' ? continuation.text : undefined,
        retry: continuation?.kind === 'retry' ? continuation.text : undefined,
      }
      const makeSpec = (boundRunId: string, prompt: string, config: ExecutionConfig): StartSpec => ({
        ...settings,
        model: config.model ?? undefined, effort: config.effort ?? undefined,
        ...(ticket.writeScope === 'read-only' && { sandbox: 'read-only', autoReview: false }),
        ticketId: ticket.id, mode: ticket.mode, title: ticket.title, cwd: worktree.cwd,
        prompt,
        signal,
        onEvent: (event) => {
          if (event.type === 'progress') {
            if (event.report.state !== 'progress') return
            const summary = redact(event.report.summary).slice(0, 400)
            if (!this.store.recordProgress(boundRunId, summary)) {
              this.recordStale(job, 'progress', boundRunId)
            } else {
              this.record(job, { event: 'progress', summary })
              if (summary !== lastProgressSummary) {
                lastProgressSummary = summary
                activeMonitor?.progress()
              }
            }
            return
          }
          if (job.approved && (event.type === 'model_fallback' ||
              (event.type === 'usage' && event.model && ticket.model && event.model !== ticket.model))) {
            if (event.type === 'usage') this.store.recordUsage(boundRunId, event)
            controller.abort(new ProcessStop('policy_violation', 'Executor reported an unapproved model'))
            return
          }
          const reportedModel = kind === 'codex' && event.type === 'usage' && event.model !== config.model ? event.model : undefined
          const patch = event.type === 'spawned' ? { pid: event.pid, pidStart: event.pidStart }
            : event.type === 'ds_turn' ? { dsTurn: event.turn }
              : event.type === 'started' ? { externalId: event.externalId }
                : event.type === 'model_fallback' ? { model: event.model, modelSource: 'config' as const }
                  : reportedModel ? { model: reportedModel } : undefined
          const current = patch ? this.store.updateRun(boundRunId, patch) : this.store.isRunCurrent(boundRunId)
          if (!current) {
            this.recordStale(job, event.type, boundRunId)
            if (runId === boundRunId) controller.abort(new ProcessStop('cancelled', 'Execution generation changed'))
            return
          }
          if (event.type === 'tool_call') {
            const nested = nestedOrchestration(event.toolCall.name)
            if (nested) {
              this.store.appendAudit(ticket.id, 'scheduler', 'guard_violation', JSON.stringify({
                runId: boundRunId, rule: 'nested_orchestration', tool: nested,
              }))
              this.record(job, { event: 'guard_violation', rule: 'nested_orchestration', tool: nested })
              if (!signal.aborted) {
                controller.abort(new ProcessStop('policy_violation', `Nested orchestration tool is disabled: ${nested}`))
              }
              return
            }
          }
          let progressed = event.type === 'spawned' || event.type === 'started' || event.type === 'ds_turn' ||
            event.type === 'model_fallback'
          if (event.type === 'tool_call' || event.type === 'tool_call_update') {
            const key = event.type === 'tool_call' ? event.toolCall.toolCallId : event.toolCallId
            const status = event.status
            if (!lastToolState.has(key) || lastToolState.get(key) !== status) {
              lastToolState.set(key, status)
              progressed = true
            }
          }
          if (progressed) activeMonitor?.progress()
          const usage = event.type === 'usage' ? event : event.type === 'error' ? event.usage : undefined
          if (usage) this.store.recordUsage(boundRunId, usage)
          if (event.type === 'started') {
            if (kind === 'agy') resumeFailed = false
            this.record(job, { event: 'started' })
          } else if (event.type === 'model_fallback') {
            this.record(job, { event: 'warning', message: 'model selection failed; using executor default', model: event.model, modelSource: 'config' })
          } else if (reportedModel) {
            this.record(job, { event: 'model_reported', model: reportedModel, modelSource: config.modelSource })
          } else if (event.type === 'tool_call') {
            const { name } = event.toolCall
            this.record(job, { event: 'tool', name: name?.slice(0, 200), status: event.status?.slice(0, 200) })
          }
        },
      })
      const resumeId = ticket.externalId
      const resume = adapter.resume
      const launch = async (config: ExecutionConfig, run: (spec: StartSpec) => Promise<RunHandle>, fresh = false): Promise<RunResult> => {
        const { quota, budget } = this.options
        if (quota && budget) {
          const snapshot = await quota(false, kind, budget.pauseOnLowQuota ? 'wait' : 'cached')
          signal.throwIfAborted()
          const message = quotaWarning(snapshot, kind, budget.lowQuotaPercent)
          if (message) {
            this.record(job, { event: 'warning', message })
            if (budget.pauseOnLowQuota) return failure('low_quota', `${message}，暂停启动，请在额度恢复后重试`)
          }
        }
        if ((runId !== claimed || budget?.pauseOnLowQuota) && prepared.baseCommit) {
          await prepare?.(prepared, signal)
          signal.throwIfAborted()
        }
        const limit = this.tokenLimit(ticket.id)
        if (limit) return limit
        if (job.approved && !job.approved()) return failure('cancelled', 'Static dispatch stopped')
        const { prompt, metadata } = buildRunPrompt(ticket.brief, worktree.cwd, recovered, {
          ...promptOptions, promptSettings: this.options.promptSettings?.(),
        })
        const spec = makeSpec(runId, prompt, config)
        const autoReview = kind === 'codex' && fresh && (spec.autoReview ?? true)
        const sandbox = kind !== 'codex' ? 'tool-policy' : autoReview ? 'workspace-write' : spec.sandbox
        if (!this.store.updateRun(runId, { ...metadata, ...config, ...(fresh && { externalId: undefined }) }, {
          writeScope: ticket.writeScope, sandbox,
          codexMode: kind !== 'codex' ? undefined : !fresh ? 'resume' : autoReview ? 'auto-review' : 'explicit',
          temporaryRoots: sandbox === 'read-only' ? [] : sandbox === 'tool-policy' ? temporaryRoots : null,
          judgeRevision: this.options.judgeRevision?.() ?? ticket.policyRevision ?? 0,
        })) {
          return failure('stale_result', 'Execution generation changed')
        }
        this.record(job, { event: 'launch', ...metadata, ...config })
        return execute(() => run(spec))
      }
      const start = async (config: ExecutionConfig, tryResume: boolean): Promise<RunResult> => {
        if (tryResume && resumeId && resume) {
          resumeFailed = kind === 'codex' || kind === 'agy'
          const outcome = await launch(config, (spec) => resume.call(adapter, spec, resumeId))
          if (job.approved || outcome.ok || outcome.error.code !== resumeUnavailable) return outcome
          const limit = this.tokenLimit(ticket.id)
          if (limit) return limit
          await this.refreshCatalog(job)
          signal.throwIfAborted()
          config = this.resolveConfig(job, settings)
          const invalid = this.invalidConfig(kind, config)
          if (invalid) return invalid
          const next = this.store.nextAttempt(runId, executionHostId, resumeUnavailable, false)
          if (!next) return failure('stale_result', 'Execution generation changed')
          job.runId = runId = next
          const message = redact(outcome.error.message)
          this.store.appendAudit(ticket.id, 'scheduler', 'resume_fallback', message.slice(0, 4_000))
          this.record(job, { event: 'resume_fallback', message: message.slice(0, 1_000) })
          resumeFailed = false
        }
        return launch(config, (spec) => adapter.start(spec), true)
      }
      const attemptsBefore = continuation?.executor === kind ? continuation.attemptsBefore : 0
      let retryCode: string | undefined
      for (let attempts = ticket.attempts + 1; ; attempts++) {
        if (retryCode !== undefined) await this.refreshCatalog(job)
        signal.throwIfAborted()
        const first = attempts === ticket.attempts + 1
        const config = first ? initial : this.resolveConfig(job, settings)
        const invalid = this.invalidConfig(kind, config)
        if (invalid || this.isCircuitOpen(kind)) {
          result = invalid ?? circuitFailure(kind)
          break
        }
        if (retryCode !== undefined) {
          const next = this.store.nextAttempt(runId, executionHostId, retryCode, true)
          if (!next) {
            this.discard(job, 'retry', runId)
            return
          }
          job.runId = runId = next
          job.attempt = attempts
        }
        try {
          result = await start(config, first)
        } catch (error) {
          result = executorFailure('execution_error', error instanceof Error ? error.message : String(error),
            (error as NodeJS.ErrnoException)?.code)
        }
        if (!this.store.isRunCurrent(runId)) {
          this.discard(job, 'result', runId)
          return
        }
        if (!result.ok && result.error.category === 'provider') {
          this.openUntil.set(kind, Date.now() + circuitMs)
          break
        }
        const delay = retryDelays[attempts - attemptsBefore - 1]
        if (job.approved || result.ok || result.error.category !== 'transient' || delay === undefined || signal.aborted || resumeFailed) break
        const limit = this.tokenLimit(ticket.id)
        if (limit) {
          result = limit
          break
        }
        const { code, category } = result.error
        retryCode = code
        this.store.appendAudit(ticket.id, 'scheduler', 'retry', JSON.stringify({ attempt: attempts + 1, delay, code, category }))
        this.record(job, { event: 'retry', delayMs: delay, code: code.slice(0, 200), category })
        job.backoffCode = redact(code).slice(0, 200)
        await this.waitForRetrySlot(job, delay)
      }
      const mayRetry = job.retryAllowed && teamTransient(result)
      if (job.approved && (mayRetry || (result.ok && result.report?.state === 'ready')) && !signal.aborted &&
          !await this.options.checkTeamScope?.(prepared, signal)) {
        result = failure('policy_violation', 'Changes outside approved scope')
      }
      // Fence siblings before collecting artifacts or probing for exit. Preserve
      // this worker's actual result when the cancellation cascade reaches it.
      if (job.approved && !(mayRetry && teamTransient(result)) && (!result.ok || result.report?.state !== 'ready')) {
        job.teamFailure = result.ok ? result.report?.state ?? 'invalid_report' : result.error.code
        this.store.changes.publish(ticket.id)
      }
      if (result.ok && result.report?.state !== 'progress' && ticket.mode === 'implement' && artifacts &&
          !signal.aborted && this.store.isRunCurrent(runId)) {
        reportArtifacts = await artifacts(prepared, signal, runId)
      }
    } catch (error) {
      result = failure('execution_error', error instanceof Error ? error.message : String(error))
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }

    if (!this.store.isRunCurrent(runId)) {
      this.discard(job, 'settle', runId)
      return
    }
    if (job.confirmStop) {
      const run = this.store.getRun(runId)!
      const probe = run.pid !== null || (job.approved && signal.aborted && run.kind === 'ds' && run.externalId)
      if (job.stopFailed || (probe && (await this.probeTeam(ticket, run)).probe !== 'gone')) {
        job.stopFailed = true
        this.freeze(ticket.id)
        this.store.recoverRun(runId, 'unknown')
        this.discard(job, 'stop_unconfirmed', runId)
        return
      }
    }
    if (signal.aborted && (result.ok || result.error.code !== 'policy_violation')) {
      if (job.cancellation || result.ok || result.error.category !== 'timeout') {
        const reason: ProcessStop = job.cancellation ?? signal.reason
        result = failureFromStop(reason)
      }
    }
    if (!result.ok && !this.closed) {
      const { code, category } = result.error
      const fallback = this.fallbackFor(job)
      if (fallback && !fallbackExclusions.has(code) &&
          (category === 'transient' || category === 'provider' || (category === 'timeout' && result.error.processStopped))) {
        try {
          const { from, to } = fallback
          const reason = answerInput ? '回答续跑及其自动重试须保留原执行器'
            : resumeFailed ? '原会话恢复失败，保留原执行器'
              : ticket.writeScope === 'read-only' ? '降级会放宽写权限' : undefined
          if (reason) {
            this.store.appendAudit(ticket.id, 'scheduler', 'fallback_denied', JSON.stringify({ from, to, code, category, reason }))
            this.record(job, { event: 'fallback_denied', from, to, code, category, reason })
            this.settle(job, answerInput || resumeFailed ? result : failure(code, `${reason}。${result.error.message}`, category))
            return
          }
          const limit = this.tokenLimit(ticket.id)
          if (limit) {
            this.settle(job, limit)
            return
          }
          if (job.ticket.baseCommit && prepare) {
            try {
              await prepare(job.ticket, this.shutdown.signal)
            } catch (error) {
              this.settle(job, failure('worktree_checkpoint', String(error)))
              return
            }
            if (job.cancellation || this.closed) {
              this.settle(job, failure('cancelled', job.cancellation?.message ?? 'Plugin shutting down'))
              return
            }
          }
          const next = this.store.handoffRun(runId, executionHostId, { from, to, code, category })
          if (!next) {
            this.discard(job, 'fallback', runId)
            return
          }
          if (code === 'timeout' || code === 'idle_timeout') {
            this.record(job, { event: 'timeout', reason: code === 'idle_timeout' ? 'idle' : 'duration' })
          }
          this.record(job, { event: 'fallback', from, to, code, category, message: 'model dropped on fallback' })
          // Keep the original job promise while the new executor waits for its pool slot.
          job.ticket = next
          job.runId = undefined
          job.attempt = next.attempts
          job.controller = new AbortController()
          this.queueJob(job)
        } catch (error) {
          this.finishJob(job)
          this.recordJobError(job, 'handoff_error')
          job.reject(error)
        }
        return
      }
    }
    this.settle(job, result, reportArtifacts)
  }

  private recordStale(job: Job, phase: string, runId?: string): void {
    if (this.store.getTicket(job.ticket.id)) {
      this.store.appendAudit(job.ticket.id, 'scheduler', 'stale_result', JSON.stringify({ runId, phase }))
    }
    const kind = (runId && this.store.getRun(runId) || job.ticket).kind
    this.options.trace?.(job.ticket.id, { event: 'stale_result', kind, attempt: job.attempt, runId, phase })
  }

  private discard(job: Job, phase: string, runId?: string): void {
    this.finishJob(job)
    if (job.cancelId) this.store.finishCancellation(job.cancelId, false)
    this.recordStale(job, phase, runId)
    job.resolve(failure('stale_result', 'Execution generation changed'))
  }

  private settle(job: Job, result: RunResult, artifacts?: Report['artifacts']): void {
    const { id } = job.ticket
    let queuedRun: RunIdentity | undefined
    const finish = (state: Parameters<TicketStore['finishRun']>[1], report: ResultReport, detail: string) => {
      if (job.runId) return this.store.finishRun(job.runId, state, report, detail, job.cancelId,
        job.retryAllowed ? teamTransient(result) : undefined)
      queuedRun = this.store.finishQueued(job.ticket, executionHostId, state, report, detail, job.cancelId)
      if (queuedRun) job.runId = queuedRun.runId
      return !!queuedRun
    }
    try {
      const report: Report | undefined = result.ok
        ? result.report ?? { state: 'failed', summary: 'Adapter returned no report' }
        : undefined
      if (result.ok && report && report.state !== 'progress') {
        const state = report.state === 'dropped' ? 'cancelled' : report.state
        const storedReport = { ...report, summary: redact(report.summary).slice(0, 400), usage: result.usage ?? report.usage }
        if (artifacts) storedReport.artifacts = [...(report.artifacts ?? []), ...artifacts]
        if (!finish(state, storedReport, storedReport.summary)) {
          this.discard(job, 'settle', job.runId ?? job.ticket.currentRunId)
          return
        }
        if (state === 'failed') this.recordJobError(job, 'report_failed', queuedRun)
        this.recordFinished(job, state, storedReport)
        job.resolve({ ...result, report: storedReport })
      } else {
        const failed = result.ok
          ? failure('invalid_report', `Executor ended with progress: ${describeInvalidReport(result.finalText)}`, 'task')
          : result
        const { code } = failed.error
        const message = redact(failed.error.message)
        const cancelled = code === 'cancelled'
        const state = cancelled ? 'cancelled' : 'failed'
        const report: ResultReport = {
          state: cancelled ? 'dropped' : 'failed', summary: message.slice(0, 400),
          ...(failed.error.category === 'config' && { configurationBlocked: true }),
        }
        if (!finish(state, report, `${code}: ${message}`)) {
          this.discard(job, 'settle', job.runId ?? job.ticket.currentRunId)
          return
        }
        if (!cancelled) this.recordJobError(job, code, queuedRun)
        if (code === 'timeout' || code === 'idle_timeout') this.recordTimeout(job, code, failed.error.evidence)
        if (code === 'nested_guard_unavailable') {
          this.store.appendAudit(id, 'scheduler', 'guard_unavailable', JSON.stringify({ code, message: message.slice(0, 500) }))
        }
        this.recordFinished(job, state, report)
        job.resolve(failed)
      }
    } catch (error) {
      this.recordJobError(job, 'settlement_error', queuedRun)
      job.reject(error)
    } finally {
      this.finishJob(job)
    }
  }

  private recordTimeout(job: Job, code: string, evidence?: string): void {
    const kind = job.timeout?.kind ?? (code === 'idle_timeout' ? 'idle' : 'duration')
    const timeoutMs = job.timeout?.timeoutMs ?? job.budgets?.maxDurationMs ?? null
    const detail = {
      reason: kind, code, timeoutMs,
      maxDurationMs: job.budgets?.maxDurationMs ?? null,
      idleTimeoutMs: job.budgets?.idleTimeoutMs ?? null,
      elapsedMs: job.runStartedAt === undefined ? null : Math.max(0, Date.now() - job.runStartedAt),
      evidence: evidence ? evidence.slice(0, 1_000) : null,
    }
    this.store.appendAudit(job.ticket.id, 'scheduler', 'timeout', JSON.stringify(detail))
    this.record(job, { event: 'timeout', reason: kind, ...(timeoutMs !== null && { timeoutMs }) })
  }

  private recordFinished(job: Job, state: Ticket['state'], report: Report): void {
    if (state === 'cancelled') this.record(job, { event: 'cancelled' })
    if (state === 'waiting') this.record(job, { event: 'waiting' })
    this.record(job, { event: 'report', state: report.state })
    this.record(job, { event: 'finished', state })
    if (state === 'ready' || state === 'blocked' || state === 'failed') {
      this.options.flushDeliveries?.()
    }
  }
}
