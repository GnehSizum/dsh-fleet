import { redact } from '../app/redact.ts'
import { reportContract } from '../app/prompt.ts'
import { describeInvalidReport, parseFinalReport } from '../reports/parse.ts'
import { failure, type AgentAdapter, type ProbeDetails, type ProbeSpec, type RunProbe, type RunHandle, type RunResult, type StartSpec } from './adapter.ts'
import { failureFromStop } from './errors.ts'
import { ProcessStop } from './process.ts'
import type { ModelOptions } from '../app/model-settings.ts'

export class DsBindingError extends Error {
  constructor() {
    super('DS worker binding failed: verify session ID, agent and header.cwd')
  }
}

export interface DsHost {
  probe?(spec: ProbeSpec, sessionId: string): Promise<RunProbe | ProbeDetails>
  ensure(sessionId: string, cwd: string, title: string, selection?: ModelOptions): Promise<void>
  prompt(sessionId: string, text: string, signal: AbortSignal, cwd: string, onEvent?: StartSpec['onEvent']): Promise<void>
  transcript(sessionId: string): Promise<string>
  /** Best-effort diagnostic text for an empty or broken turn. */
  diagnose?(sessionId: string): Promise<string>
  cancel(sessionId: string, reason: string): Promise<void>
  archive?(sessionId: string): Promise<void>
}

export class DsAdapter implements AgentAdapter {
  readonly kind = 'ds'

  constructor(
    private readonly host: DsHost,
    /** Optional audit sink; failures include large diagnostics that a report summary cannot hold. */
    private readonly audit?: (ticketId: string, action: string, detail: string) => void,
  ) {}

  async probe(spec: ProbeSpec, externalId: string | null): Promise<RunProbe | ProbeDetails> {
    return externalId && await this.host.probe?.(spec, externalId) || 'unknown'
  }

  async start(spec: StartSpec): Promise<RunHandle> {
    const { ticketId, cwd, title = ticketId, signal, timeoutMs, onEvent } = spec
    const sessionId = `fleet-${ticketId}`
    const turn = new AbortController()
    let externalId = ''
    let ensured = false
    let prompting = false
    let stopping: Promise<void> | undefined

    const stop = (cause: ProcessStop) => {
      if (turn.signal.aborted) return
      turn.abort(cause)
      if (prompting) stopping = Promise.resolve().then(() => this.host.cancel(sessionId, cause.message)).catch(() => {})
    }
    const onAbort = () => stop(signal.reason instanceof ProcessStop ? signal.reason : new ProcessStop('cancelled', 'Cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    const timeout = setTimeout(() => stop(new ProcessStop('timeout', `Timed out after ${timeoutMs} ms`)), timeoutMs)

    const run = async (): Promise<RunResult> => {
      try {
        turn.signal.throwIfAborted()
        await this.host.ensure(sessionId, cwd, title, { model: spec.model, effort: spec.effort })
        ensured = true
        turn.signal.throwIfAborted()
        externalId = sessionId
        onEvent({ type: 'started', externalId })
        turn.signal.throwIfAborted()
        const text = spec.prompt.includes(reportContract) ? spec.prompt : `${spec.prompt}\n\n${reportContract}`
        prompting = true
        try {
          // TODO: Emit progress if DsHost exposes live assistant messages during prompt().
          await this.host.prompt(sessionId, text, turn.signal, cwd, onEvent)
        } finally {
          prompting = false
        }
        turn.signal.throwIfAborted()
        const finalText = await this.host.transcript(sessionId)
        turn.signal.throwIfAborted()
        if (!finalText.trim()) {
          const diagnostic = redact(await this.host.diagnose?.(sessionId).catch(() => '') ?? '')
          if (diagnostic) this.audit?.(ticketId, 'diagnostics', diagnostic)
          return failure('ds_no_output', `The DSH worker produced no assistant message.${diagnostic ? ` ${diagnostic}` : ''}`)
        }
        const report = parseFinalReport(finalText)
        if (!report) return failure('invalid_report', `Invalid DeepSeek report: ${describeInvalidReport(finalText)}`, 'task')
        onEvent({ type: 'message', text: finalText })
        return { ok: true, finalText, report }
      } catch (error) {
        const cause = turn.signal.aborted ? turn.signal.reason : error
        if (cause instanceof ProcessStop) return failureFromStop(cause)
        if (cause instanceof DsBindingError) return failure('ds_binding_error', cause.message, 'task')
        return failure('ds_error', 'DSH worker request failed.')
      } finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', onAbort)
        await stopping
        if (ensured) await this.host.archive?.(sessionId).catch(() => {})
      }
    }

    const done = run()
    return {
      get externalId() { return externalId },
      done,
      async cancel(reason) {
        stop(new ProcessStop('cancelled', reason))
        await done
      },
    }
  }
}
