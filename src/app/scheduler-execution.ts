import type { AgentKind } from '../contracts.ts'
import type { AgentAdapter, RunHandle, RunResult, StartSpec } from '../executors/adapter.ts'
import { failure } from '../executors/adapter.ts'
import { executorFailure, failureFromStop, resumeUnavailable } from '../executors/errors.ts'
import { executionHostId, ProcessStop } from '../executors/process.ts'
import { temporaryRoots } from '../permissions/policy.ts'
import { describeInvalidReport } from '../reports/parse.ts'
import type { Report } from '../reports/schema.ts'
import type { ExecutionRun, ResultReport, RunIdentity, Ticket, TicketStore } from '../store/db.ts'
import type { ExecutionConfig } from './model-settings.ts'
import { buildRunPrompt } from './prompt.ts'
import { quotaWarning } from './quota.ts'
import { redact } from './redact.ts'
import type { TraceDetails } from './trace.ts'
import { recordError, type Job, type SchedulerOptions } from './scheduler-job.ts'
import { teamTransient, retryDelays, circuitMs, circuitFailure, mayFallback, DispatchPolicy } from './scheduler-policy.ts'
import { DispatchResources } from './scheduler-resources.ts'
import { SchedulerRecovery } from './scheduler-recovery.ts'
import { executionSession } from './scheduler-attempt.ts'

// The queue owns slots, parking and re-entry. Only this layer claims and
// settles runs, including early failures before an executor was launched.
export abstract class SchedulerExecution {
  protected readonly shutdown = new AbortController()
  protected readonly openUntil = new Map<AgentKind, number>()
  protected readonly frozen = new Set<string>()
  protected closed = false
  protected readonly policy: DispatchPolicy
  protected readonly resources: DispatchResources
  protected readonly recovery: SchedulerRecovery

  protected abstract queueJob(job: Job): void
  protected abstract waitForRetrySlot(job: Job, delay: number): Promise<void>
  protected abstract finishJob(job: Job): void
  abstract freeze(ticketId: string): void

  constructor(
    protected readonly store: TicketStore,
    protected readonly adapters: ReadonlyMap<AgentKind, AgentAdapter>,
    protected readonly options: SchedulerOptions,
  ) {
    this.policy = new DispatchPolicy(store, options)
    this.resources = new DispatchResources(store, options, this.shutdown.signal)
    this.recovery = new SchedulerRecovery(store, adapters, options, this.frozen)
  }

  probeTeam(ticket: Ticket, run: ExecutionRun, signal = this.shutdown.signal) {
    return this.recovery.probeTeam(ticket, run, signal)
  }

  protected isCircuitOpen(kind: AgentKind): boolean {
    return (this.openUntil.get(kind) ?? 0) > Date.now()
  }

  protected record(job: Job, event: TraceDetails): void {
    this.options.trace?.(job.ticket.id, { ...event, kind: job.ticket.kind, mode: job.ticket.mode,
      attempt: job.attempt, ...(job.runId && { runId: job.runId }) })
  }

  protected recordJobError(job: Job, code: string, run?: RunIdentity): void {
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
    recordError(this.options, job.ticket, code, run ?? (job.runId ? { runId: job.runId, generation: null } : undefined), job.attempt)
  }

  protected async run(job: Job): Promise<void> {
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
    let initial = this.policy.resolveConfig(job, settings)
    if (signal.aborted) {
      const reason: ProcessStop = signal.reason
      this.settle(job, failureFromStop(reason))
      return
    }
    const invalid = this.policy.tokenLimit(ticket.id) ?? this.policy.invalidConfig(kind, initial)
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
    const session = executionSession(job, settings, this.store, this.options,
      () => runId, this.record.bind(this), this.recordStale.bind(this))

    let result: RunResult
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
      initial = this.policy.resolveConfig(job, settings)
      const promptOptions = {
        context: ticket.context,
        mode: ticket.mode,
        fallbackFrom: ticket.fallbackFrom,
        failure: ticket.fallbackFrom && this.store.fallbackCode(ticket.id),
        answerInput,
        input: continuation?.kind === 'input' ? continuation.text : undefined,
        retry: continuation?.kind === 'retry' ? continuation.text : undefined,
      }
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
        const limit = this.policy.tokenLimit(ticket.id)
        if (limit) return limit
        if (job.approved && !job.approved()) return failure('cancelled', 'Static dispatch stopped')
        const { prompt, metadata } = buildRunPrompt(ticket.brief, worktree.cwd, recovered, {
          ...promptOptions, promptSettings: this.options.promptSettings?.(),
        })
        const spec = session.makeSpec(runId, worktree.cwd, prompt, config)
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
        return session.execute(() => run(spec))
      }
      const start = async (config: ExecutionConfig, tryResume: boolean): Promise<RunResult> => {
        if (tryResume && resumeId && resume) {
          session.resumeFailed = kind === 'codex' || kind === 'agy'
          const outcome = await launch(config, (spec) => resume.call(adapter, spec, resumeId))
          if (job.approved || outcome.ok || outcome.error.code !== resumeUnavailable) return outcome
          const limit = this.policy.tokenLimit(ticket.id)
          if (limit) return limit
          await this.resources.refreshCatalog(job)
          signal.throwIfAborted()
          config = this.policy.resolveConfig(job, settings)
          const invalid = this.policy.invalidConfig(kind, config)
          if (invalid) return invalid
          const next = this.store.nextAttempt(runId, executionHostId, resumeUnavailable, false)
          if (!next) return failure('stale_result', 'Execution generation changed')
          job.runId = runId = next
          const message = redact(outcome.error.message)
          this.store.appendAudit(ticket.id, 'scheduler', 'resume_fallback', message.slice(0, 4_000))
          this.record(job, { event: 'resume_fallback', message: message.slice(0, 1_000) })
          session.resumeFailed = false
        }
        return launch(config, (spec) => adapter.start(spec), true)
      }
      const attemptsBefore = continuation?.executor === kind ? continuation.attemptsBefore : 0
      let retryCode: string | undefined
      for (let attempts = ticket.attempts + 1; ; attempts++) {
        if (retryCode !== undefined) await this.resources.refreshCatalog(job)
        signal.throwIfAborted()
        const first = attempts === ticket.attempts + 1
        const config = first ? initial : this.policy.resolveConfig(job, settings)
        const invalid = this.policy.invalidConfig(kind, config)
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
        if (job.approved || result.ok || result.error.category !== 'transient' || delay === undefined || signal.aborted || session.resumeFailed) break
        const limit = this.policy.tokenLimit(ticket.id)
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
      session.dispose()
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
      const fallback = this.policy.fallbackFor(job)
      if (fallback && mayFallback(result)) {
        try {
          const { from, to } = fallback
          const reason = answerInput ? '回答续跑及其自动重试须保留原执行器'
            : session.resumeFailed ? '原会话恢复失败，保留原执行器'
              : ticket.writeScope === 'read-only' ? '降级会放宽写权限' : undefined
          if (reason) {
            this.store.appendAudit(ticket.id, 'scheduler', 'fallback_denied', JSON.stringify({ from, to, code, category, reason }))
            this.record(job, { event: 'fallback_denied', from, to, code, category, reason })
            this.settle(job, answerInput || session.resumeFailed ? result : failure(code, `${reason}。${result.error.message}`, category))
            return
          }
          const limit = this.policy.tokenLimit(ticket.id)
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

  protected recordStale(job: Job, phase: string, runId?: string): void {
    if (this.store.getTicket(job.ticket.id)) {
      this.store.appendAudit(job.ticket.id, 'scheduler', 'stale_result', JSON.stringify({ runId, phase }))
    }
    const kind = (runId && this.store.getRun(runId) || job.ticket).kind
    this.options.trace?.(job.ticket.id, { event: 'stale_result', kind, attempt: job.attempt, runId, phase })
  }

  protected discard(job: Job, phase: string, runId?: string): void {
    this.finishJob(job)
    if (job.cancelId) this.store.finishCancellation(job.cancelId, false)
    this.recordStale(job, phase, runId)
    job.resolve(failure('stale_result', 'Execution generation changed'))
  }

  protected settle(job: Job, result: RunResult, artifacts?: Report['artifacts']): void {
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
