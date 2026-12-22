import type { RunHandle, RunResult, StartSpec } from '../executors/adapter.ts'
import { failure } from '../executors/adapter.ts'
import { ProcessStop } from '../executors/process.ts'
import { nestedOrchestration } from '../permissions/policy.ts'
import type { TicketStore } from '../store/db.ts'
import { IdleMonitor } from './idle-monitor.ts'
import type { ExecutionConfig } from './model-settings.ts'
import { redact } from './redact.ts'
import type { TraceDetails } from './trace.ts'
import type { Job, AdapterDefaults, SchedulerOptions } from './scheduler-job.ts'

// One dispatch may launch several handles. Duration covers preparation and
// backoff, while idle progress, tool states and cancellation belong to a handle.
export function executionSession(job: Job, settings: AdapterDefaults, store: TicketStore, options: SchedulerOptions,
  currentRun: () => string, record: (job: Job, event: TraceDetails) => void,
  recordStale: (job: Job, phase: string, runId: string) => void) {
  const { controller, ticket } = job
  const { signal } = controller
  const { kind } = ticket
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
  let lastToolNames = new Map<string, string>()
  const stop = () => {
    if (handle && !stopping) stopping = handle.cancel(signal.reason.message).catch(() => {
      if (job.confirmStop) job.stopFailed = true
    })
  }
  signal.addEventListener('abort', stop, { once: true })
  if (job.approved) signal.addEventListener('abort', () => store.changes.publish(ticket.id), { once: true })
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
          store.appendAudit(job.ticket.id, 'scheduler', 'idle_warning', JSON.stringify({
            runId: currentRun(), idleTimeoutMs, idleMs: elapsed,
          }))
          record(job, { event: 'warning', message: `No effective progress for ${elapsed} ms` })
        },
        ...(options.progressFingerprint && {
          fingerprint: () => options.progressFingerprint!(job.ticket, signal),
        }),
      })
    }
    activeMonitor = monitor
    lastProgressSummary = undefined
    lastToolState = new Map()
    lastToolNames = new Map()
    monitor?.start()
    try {
      const runId = currentRun()
      handle = await launch()
      if (signal.aborted) stop()
      if (handle.sandboxReceipt && await handle.sandboxReady) {
        try {
          store.recordSandboxReceipt(runId, handle.sandboxReceipt)
        } catch (error) {
          // A failed audit write must not release the worktree while the child is alive.
          await handle.cancel('Sandbox audit failed').catch(() => { job.stopFailed = true })
          await handle.done
          throw error
        }
      }
      const outcome = await handle.done
      if (outcome.usage && store.isRunCurrent(currentRun())) store.recordUsage(currentRun(), outcome.usage)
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

  const makeSpec = (boundRunId: string, cwd: string, prompt: string, config: ExecutionConfig): StartSpec => ({
    ...settings,
    model: config.model ?? undefined, effort: config.effort ?? undefined,
    ...(ticket.writeScope === 'read-only' && { sandbox: 'read-only', autoReview: false }),
    ticketId: ticket.id, mode: ticket.mode, title: ticket.title, cwd,
    prompt,
    signal,
    onEvent: (event) => {
      if (event.type === 'progress') {
        if (event.report.state !== 'progress') return
        const summary = redact(event.report.summary).slice(0, 400)
        if (!store.recordProgress(boundRunId, summary)) {
          recordStale(job, 'progress', boundRunId)
        } else {
          record(job, { event: 'progress', summary })
          if (summary !== lastProgressSummary) {
            lastProgressSummary = summary
            activeMonitor?.progress()
          }
        }
        return
      }
      if (job.approved && (event.type === 'model_fallback' ||
          (event.type === 'usage' && event.model && ticket.model && event.model !== ticket.model))) {
        if (event.type === 'usage') store.recordUsage(boundRunId, event)
        controller.abort(new ProcessStop('policy_violation', 'Executor reported an unapproved model'))
        return
      }
      const reportedModel = (kind === 'codex' || kind === 'grok') && event.type === 'usage' && event.model !== config.model ? event.model : undefined
      const patch = event.type === 'spawned' ? { pid: event.pid, pidStart: event.pidStart }
        : event.type === 'ds_turn' ? { dsTurn: event.turn }
          : event.type === 'started' ? { externalId: event.externalId }
            : event.type === 'model_fallback' ? { model: event.model, modelSource: 'config' as const }
              : reportedModel ? { model: reportedModel } : undefined
      const current = patch ? store.updateRun(boundRunId, patch) : store.isRunCurrent(boundRunId)
      if (!current) {
        recordStale(job, event.type, boundRunId)
        if (currentRun() === boundRunId) controller.abort(new ProcessStop('cancelled', 'Execution generation changed'))
        return
      }
      if (event.type === 'tool_call') {
        const nested = nestedOrchestration(event.toolCall.name)
        if (nested) {
          store.appendAudit(ticket.id, 'scheduler', 'guard_violation', JSON.stringify({
            runId: boundRunId, rule: 'nested_orchestration', tool: nested,
          }))
          record(job, { event: 'guard_violation', rule: 'nested_orchestration', tool: nested })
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
        if (event.type === 'tool_call') lastToolNames.set(key, event.toolCall.name ?? '')
        if (/command|shell|bash|exec|terminal/i.test(lastToolNames.get(key) ?? '')) {
          if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'canceled') activeMonitor?.releaseIdle(key)
          else activeMonitor?.holdIdle(key)
        }
        if (!lastToolState.has(key) || lastToolState.get(key) !== status) {
          lastToolState.set(key, status)
          progressed = true
        }
      }
      if (progressed) activeMonitor?.progress()
      const usage = event.type === 'usage' ? event : event.type === 'error' ? event.usage : undefined
      if (usage) store.recordUsage(boundRunId, usage)
      if (event.type === 'started') {
        if (kind === 'agy') session.resumeFailed = false
        record(job, { event: 'started' })
      } else if (event.type === 'model_fallback') {
        record(job, { event: 'warning', message: 'model selection failed; using executor default', model: event.model, modelSource: 'config' })
      } else if (reportedModel) {
        record(job, { event: 'model_reported', model: reportedModel, modelSource: config.modelSource })
      } else if (event.type === 'tool_call') {
        const { name } = event.toolCall
        record(job, { event: 'tool', name: name?.slice(0, 200), status: event.status?.slice(0, 200) })
      }
    },
  })

  function dispose() {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }

  const session = { resumeFailed: false, execute, makeSpec, dispose }
  return session
}
