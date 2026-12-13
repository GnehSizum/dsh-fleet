import { defaultPools, type DeploymentConfig } from '../deployment.ts'
import type { AgentAdapter, AgentKind, RunHandle, RunProbe, RunResult, StartSpec, TicketMode, WriteScope } from '../executors/adapter.ts'
import { failure } from '../executors/adapter.ts'
import { executorFailure, providerHint, resumeUnavailable } from '../executors/errors.ts'
import { executionHostId, ProcessStop } from '../executors/process.ts'
import type { FleetHealth } from '../health.ts'
import { modelEffortConflict, type ExecutionConfig, type ModelOverrides, type ModelSource } from '../model-settings.ts'
import type { PromptSettings } from '../prompt-settings.ts'
import { describeInvalidReport } from '../reports/parse.ts'
import type { Report } from '../reports/schema.ts'
import type { ExecutionRun, RunIdentity, Ticket, TicketStore } from '../store/db.ts'
import type { FleetLimits } from './control.ts'
import type { createModelCatalog } from './model-catalog.ts'
import { resolveExecutionConfig } from './model-settings.ts'
import { buildRunPrompt } from './prompt.ts'
import { redact } from './redact.ts'
import type { TraceDetails, TraceEntry } from './trace.ts'

export type AdapterDefaults = Pick<StartSpec, 'sandbox' | 'model' | 'effort' | 'timeoutMs' | 'autoReview'>

interface Options {
  maxConcurrent: number
  pools?: Readonly<Record<AgentKind, number>>
  fallback?: DeploymentConfig['fallback']
  defaults: ReadonlyMap<AgentKind, AdapterDefaults>
  modelCatalog?: Pick<ReturnType<typeof createModelCatalog>, 'current' | 'refresh'>
  modelSettings?(): ModelOverrides
  sessionModelSettings?(sessionId: string): ModelOverrides
  promptSettings?(): PromptSettings
  prepare?(ticket: Ticket, signal: AbortSignal): Promise<Pick<Ticket, 'cwd' | 'branch'>>
  artifacts?(ticket: Ticket, signal: AbortSignal, runId: string): Promise<Report['artifacts']>
  trace?(ticketId: string, entry: TraceEntry): void
  flushDeliveries?(): void
  onTicketError?(ticketId: string, operation: string, error: unknown): void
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
  continuation?: ReturnType<TicketStore['continuationForTicket']>
  attempt: number
  runId?: string
  controller: AbortController
  cancellation?: ProcessStop
  slot?: AgentKind
  promise: Promise<RunResult>
  resolve(result: RunResult): void
  reject(error: unknown): void
}

interface Dispatch {
  job: Job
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
  private limits: FleetLimits = { maxConcurrent: 1, pools: { ...defaultPools } }
  private active = 0
  private closed = false
  private paused = false

  constructor(
    private readonly store: TicketStore,
    private readonly adapters: ReadonlyMap<AgentKind, AgentAdapter>,
    private readonly options: Options,
  ) {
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
          if (result !== 'gone') this.options.flushDeliveries?.()
        }
      } catch (error) {
        this.recordRecoveryError(ticket, error)
      }
    }
    for (const ticket of blocked) {
      if (signal.aborted) break
      try {
        const run = this.store.getRun(ticket.currentRunId!)
        if (run && await this.recheckBlocked(ticket, run, signal)) count++
      } catch (error) {
        this.recordRecoveryError(ticket, error)
      }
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
    if (checked) return { ...checked, probe }
  }

  private async probe(ticket: Ticket, run: ExecutionRun, signal: AbortSignal): Promise<RunProbe> {
    const adapter = this.adapters.get(run.kind)
    if (signal.aborted || !adapter?.probe) return 'unknown'
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
    const timedOut = Promise.withResolvers<RunProbe>()
    const onAbort = () => timedOut.resolve('unknown')
    deadline.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([adapter.probe({ cwd: ticket.cwd, hostId: run.hostId, pid: run.pid,
        pidStart: run.pidStart, signal: deadline }, run.externalId), timedOut.promise])
    } catch (error) {
      // Missing or inaccessible host metadata is insufficient to release the worktree.
      this.options.onTicketError?.(ticket.id, 'probe', error)
      this.recordError(ticket, 'probe_error', run)
      return 'unknown'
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

  load() {
    const { maxConcurrent, pools } = this.limits
    return {
      active: this.active, byKind: { ...this.activeByKind }, queued: this.queue.length,
      paused: this.paused, limits: { maxConcurrent, pools: { ...pools } },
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

  enqueue(ticket: Ticket): Promise<RunResult> {
    if (this.closed) return Promise.reject(new Error('Scheduler is closed'))
    const existing = this.jobs.get(ticket.id)
    if (existing) return existing.promise
    if (ticket.state !== 'queued') return Promise.reject(new Error(`Ticket ${ticket.id} is not queued`))
    const { promise, resolve, reject } = Promise.withResolvers<RunResult>()
    const continuation = this.store.continuationForTicket(ticket)
    const job: Job = { ticket, continuation, attempt: ticket.attempts, controller: new AbortController(), promise, resolve, reject }
    const currentScope = this.writeScope(ticket.fallbackFrom ?? ticket.kind, ticket.mode)
    const blocked = !ticket.writeScope && this.writeScope('codex') === 'read-only'
      ? '旧工单未记录写权限，当前配置要求只读，无法安全恢复'
      : ticket.kind !== 'codex' && (ticket.writeScope === 'read-only' || currentScope === 'read-only')
        ? '当前执行器无法保证工单的只读权限，无法安全恢复' : undefined
    if (blocked) {
      const report = { state: 'blocked', summary: blocked } as const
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
    this.queueJob(job)
    this.jobs.set(ticket.id, job)
    this.pump()
    return promise
  }

  async cancel(ticketId: string, reason = 'Cancelled'): Promise<boolean> {
    const job = this.jobs.get(ticketId)
    if (!job) return !this.closed && this.store.cancelQueued(ticketId, executionHostId, reason)
    // A Codex timeout can still hand off the ticket after the old process exits.
    if (job.cancellation || (job.controller.signal.aborted && !this.fallbackFor(job.ticket))) return false
    const current = this.store.getTicket(ticketId)
    if (job.runId ? !this.store.isRunCurrent(job.runId)
      : current?.state !== 'queued' || current.generation !== job.ticket.generation ||
        current.attempts !== job.ticket.attempts) {
      this.recordStale(job, 'cancel', job.runId ?? job.ticket.currentRunId)
      return false
    }
    job.cancellation = new ProcessStop('cancelled', reason)
    job.controller.abort(job.cancellation)
    const queued = this.queue.findIndex((entry) => entry.job === job && !entry.resume)
    if (queued >= 0) {
      this.queue.splice(queued, 1)
      this.settle(job, failure('cancelled', reason))
    }
    const result = await job.promise
    return result.ok || result.error.code !== 'stale_result'
  }

  private queueJob(job: Job): void {
    this.record(job, { event: 'queued' })
    this.queue.push({ job })
  }

  async close(): Promise<void> {
    this.closed = true
    for (const { job, resume } of this.queue.splice(0)) {
      if (resume) continue // Retries already hold a run and follow running-job cancellation.
      this.jobs.delete(job.ticket.id)
      job.resolve(failure('scheduler_closed', 'Plugin shutting down; ticket remains queued'))
    }
    this.shutdown.abort()
    const jobs = [...this.jobs.values()]
    await Promise.allSettled(jobs.map(async (job) => {
      await this.cancel(job.ticket.id, 'Plugin shutting down')
      await job.promise
    }))
  }

  private pump(): void {
    while (!this.closed && !this.paused && this.active < this.limits.maxConcurrent) {
      const index = this.queue.findIndex(({ job: { slot, ticket: { kind } } }) =>
        slot === undefined && this.activeByKind[kind] < this.limits.pools[kind])
      if (index < 0) return
      const [{ job, resume }] = this.queue.splice(index, 1)
      const { kind } = job.ticket
      job.slot = kind
      this.active++
      this.activeByKind[kind]++
      if (resume) {
        resume()
        continue
      }
      void this.run(job).then(() => this.releaseSlot(job), (error) => {
        this.jobs.delete(job.ticket.id)
        this.recordJobError(job, 'dispatch_error')
        job.reject(error)
        this.releaseSlot(job)
      })
    }
  }

  private releaseSlot(job: Job): void {
    const kind = job.slot
    if (kind === undefined) return
    job.slot = undefined
    this.active--
    this.activeByKind[kind]--
    this.pump()
  }

  private async waitForRetrySlot(job: Job, delay: number): Promise<void> {
    const signal = AbortSignal.any([job.controller.signal, this.shutdown.signal])
    const backoff = waitForRetry(delay, signal)
    this.releaseSlot(job)
    await backoff
    signal.throwIfAborted()

    const { promise, resolve } = Promise.withResolvers<void>()
    const entry = { job, resume: resolve }
    const onAbort = () => {
      const index = this.queue.indexOf(entry)
      if (index >= 0) this.queue.splice(index, 1)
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

  private fallbackFor(ticket: Ticket) {
    const fallback = this.options.fallback
    if (ticket.mode !== 'plan' && fallback?.enabled && ticket.kind === fallback.from && !ticket.fallbackFrom) return fallback
  }

  private resolveConfig(ticket: Ticket, settings: AdapterDefaults): ExecutionConfig {
    const { kind, initiatorSession } = ticket
    const session = initiatorSession ? this.options.sessionModelSettings?.(initiatorSession) : undefined
    // A ticket override belongs to the original executor, including after a retry of a fallback run.
    return resolveExecutionConfig(kind, settings, this.options.modelSettings?.()[kind],
      session?.[kind], ticket.fallbackFrom ? undefined : ticket)
  }

  private invalidConfig(kind: AgentKind, config: ExecutionConfig) {
    const { model, effort, modelSource, effortSource } = config
    const conflict = effort && modelEffortConflict(this.options.modelCatalog?.current()[kind], model, effort)
    if (conflict && modelSource && effortSource) {
      return failure('model_effort_unsupported', `${kind} 模型 ${model}（来源 ${sourceLabel[modelSource]}）` +
        `不支持推理强度 ${effort}（来源 ${sourceLabel[effortSource]}）。可用档位 ${conflict.choices.join('、')}。`, 'config')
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
    const catalog = kind === 'agy' ? undefined : this.options.modelCatalog
    let initial = this.resolveConfig(ticket, settings)
    if (catalog && initial.model) {
      await catalog.refresh()
      initial = this.resolveConfig(ticket, settings)
    }
    if (signal.aborted) {
      const reason: ProcessStop = signal.reason
      this.settle(job, failure(reason.code, reason.message, reason.code))
      return
    }
    const invalid = this.invalidConfig(kind, initial)
    if (invalid || this.isCircuitOpen(kind)) {
      this.settle(job, invalid ?? circuitFailure(kind))
      return
    }
    const claimed = this.store.beginRun(ticket, executionHostId)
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
    const answerInput = this.store.answerForRun(runId)
    const { timeoutMs } = settings
    const timer = setTimeout(() => controller.abort(new ProcessStop('timeout', `Timed out after ${timeoutMs} ms`)), timeoutMs)
    let handle: RunHandle | undefined
    let stopping: Promise<void> | undefined
    const stop = () => {
      if (handle && !stopping) stopping = handle.cancel(signal.reason.message).catch(() => {})
    }
    signal.addEventListener('abort', stop, { once: true })
    const execute = async (launch: () => Promise<RunHandle>): Promise<RunResult> => {
      try {
        handle = await launch()
        if (signal.aborted) stop()
        return await handle.done
      } finally {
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
      signal.throwIfAborted()
      if (!this.store.updateRun(runId, { cwd: worktree.cwd, branch: worktree.branch })) {
        this.discard(job, 'prepare', runId)
        return
      }
      // Settings saved while the worktree was being prepared must apply to this launch.
      initial = this.resolveConfig(ticket, settings)
      const promptOptions = {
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
            }
            return
          }
          const reportedModel = kind === 'codex' && event.type === 'usage' && event.model !== config.model ? event.model : undefined
          const patch = event.type === 'spawned' ? { pid: event.pid, pidStart: event.pidStart }
            : event.type === 'started' ? { externalId: event.externalId }
              : event.type === 'model_fallback' ? { model: event.model, modelSource: 'config' as const }
                : reportedModel ? { model: reportedModel } : undefined
          const current = patch ? this.store.updateRun(boundRunId, patch) : this.store.isRunCurrent(boundRunId)
          if (!current) {
            this.recordStale(job, event.type, boundRunId)
            if (runId === boundRunId) controller.abort(new ProcessStop('cancelled', 'Execution generation changed'))
            return
          }
          if (event.type === 'started') {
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
      const launch = (config: ExecutionConfig, run: (spec: StartSpec) => Promise<RunHandle>, fresh = false): Promise<RunResult> => {
        const { prompt, metadata } = buildRunPrompt(ticket.brief, worktree.cwd, recovered, {
          ...promptOptions, promptSettings: this.options.promptSettings?.(),
        })
        if (!this.store.updateRun(runId, { ...metadata, ...config, ...(fresh && { externalId: undefined }) })) {
          return Promise.resolve(failure('stale_result', 'Execution generation changed'))
        }
        this.record(job, { event: 'launch', ...metadata, ...config })
        return execute(() => run(makeSpec(runId, prompt, config)))
      }
      const start = async (config: ExecutionConfig, tryResume: boolean): Promise<RunResult> => {
        if (tryResume && resumeId && resume) {
          resumeFailed = kind === 'codex'
          const outcome = await launch(config, (spec) => resume.call(adapter, spec, resumeId))
          if (outcome.ok || outcome.error.code !== resumeUnavailable) return outcome
          if (catalog) await catalog.refresh()
          signal.throwIfAborted()
          config = this.resolveConfig(ticket, settings)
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
        if (retryCode !== undefined && catalog) await catalog.refresh()
        signal.throwIfAborted()
        const first = attempts === ticket.attempts + 1
        const config = first ? initial : this.resolveConfig(ticket, settings)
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
        if (result.ok || result.error.category !== 'transient' || delay === undefined || signal.aborted || resumeFailed) break
        const { code, category } = result.error
        retryCode = code
        this.store.appendAudit(ticket.id, 'scheduler', 'retry', JSON.stringify({ attempt: attempts + 1, delay, code, category }))
        this.record(job, { event: 'retry', delayMs: delay, code: code.slice(0, 200), category })
        await this.waitForRetrySlot(job, delay)
      }
      if (result.ok && result.report?.state !== 'progress' && ticket.mode === 'implement' && artifacts &&
          !signal.aborted && this.store.isRunCurrent(runId)) {
        reportArtifacts = await artifacts({ ...ticket, cwd: worktree.cwd, branch: worktree.branch }, signal, runId)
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
    if (signal.aborted && (result.ok || result.error.code !== 'policy_violation')) {
      if (job.cancellation || result.ok || result.error.category !== 'timeout') {
        const reason: ProcessStop = job.cancellation ?? signal.reason
        result = failure(reason.code, reason.message, reason.code)
      }
    }
    if (!result.ok && !this.closed && !resumeFailed && !answerInput) {
      const { code, category } = result.error
      const fallback = this.fallbackFor(ticket)
      if (fallback && !fallbackExclusions.has(code) &&
          (category === 'transient' || category === 'provider' || (category === 'timeout' && result.error.processStopped))) {
        try {
          const { from, to } = fallback
          if (ticket.writeScope === 'read-only') {
            const reason = '降级会放宽写权限'
            this.store.appendAudit(ticket.id, 'scheduler', 'fallback_denied', JSON.stringify({ from, to, code, category, reason }))
            this.record(job, { event: 'fallback_denied', from, to, code, category, reason })
            this.settle(job, failure(code, `${reason}。${result.error.message}`, category))
            return
          }
          const next = this.store.handoffRun(runId, executionHostId, { from, to, code, category })
          if (!next) {
            this.discard(job, 'fallback', runId)
            return
          }
          if (code === 'timeout') this.record(job, { event: 'timeout' })
          this.record(job, { event: 'fallback', from, to, code, category, message: 'model dropped on fallback' })
          // Keep the original job promise while the new executor waits for its pool slot.
          job.ticket = next
          job.runId = undefined
          job.attempt = next.attempts
          job.controller = new AbortController()
          this.queueJob(job)
        } catch (error) {
          this.jobs.delete(ticket.id)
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
    this.jobs.delete(job.ticket.id)
    this.recordStale(job, phase, runId)
    job.resolve(failure('stale_result', 'Execution generation changed'))
  }

  private settle(job: Job, result: RunResult, artifacts?: Report['artifacts']): void {
    const { id } = job.ticket
    this.jobs.delete(id)
    let queuedRun: RunIdentity | undefined
    const finish = (state: Parameters<TicketStore['finishRun']>[1], report: Report, detail: string) => {
      if (job.runId) return this.store.finishRun(job.runId, state, report, detail)
      queuedRun = this.store.finishQueued(job.ticket, executionHostId, state, report, detail)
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
        const report: Report = {
          state: cancelled ? 'dropped' : 'failed', summary: message.slice(0, 400),
        }
        if (!finish(state, report, `${code}: ${message}`)) {
          this.discard(job, 'settle', job.runId ?? job.ticket.currentRunId)
          return
        }
        if (!cancelled) this.recordJobError(job, code, queuedRun)
        if (code === 'timeout') this.record(job, { event: 'timeout' })
        this.recordFinished(job, state, report)
        job.resolve(failed)
      }
    } catch (error) {
      this.recordJobError(job, 'settlement_error', queuedRun)
      job.reject(error)
    }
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
