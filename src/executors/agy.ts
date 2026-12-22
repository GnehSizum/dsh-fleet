import { z } from 'zod'
import { checkToolVerdict, reviewToolCall, type ToolJudge } from '../app/judge.ts'
import { redact } from '../app/redact.ts'
import { classify, policyAuditDetail, type ToolCall } from '../permissions/policy.ts'
import { describeInvalidReport, parseFinalReport, parseReport } from '../reports/parse.ts'
import { reportSchema } from '../reports/schema.ts'
import type { TicketStore } from '../store/db.ts'
import { AcpClient, AcpError, spawnAcp, type AcpTransport } from './acp.ts'
import { failure, type AgentAdapter, type RunHandle, type RunResult, type StartSpec } from './adapter.ts'
import { executorFailure, failureFromStop, resumeUnavailable } from './errors.ts'
import type { GuardProbe } from './guard.ts'
import { probeProcess, ProcessStop } from './process.ts'

const initialized = z.object({ agentInfo: z.object({ name: z.literal('Antigravity ACP Server') }) })
const session = z.object({
  sessionId: z.string().min(1),
  models: z.object({ currentModelId: z.string().min(1).nullish() }).nullish(),
})
const promptResult = z.object({ stopReason: z.string(), usage: reportSchema.shape.usage })
const toolCallSchema = z.object({
  toolCallId: z.string(), name: z.string().optional(), kind: z.string().optional(), status: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  locations: z.array(z.object({ path: z.string() })).optional(),
})
const updateParams = z.object({ sessionId: z.string().optional(), update: z.object({ sessionUpdate: z.string() }).passthrough() })
const permissionParams = z.object({
  sessionId: z.string(), toolCall: toolCallSchema,
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
})
const graceMs = 5_000

function resumeError(error: unknown) {
  const rpc = error instanceof AcpError ? error.rpc : undefined
  const data = rpc?.data as { code?: unknown; reason?: unknown; type?: unknown } | undefined
  const message = error instanceof Error ? error.message : ''
  const evidence = [message, data, data?.code, data?.reason, data?.type]
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.replace(/[_-]/g, ' ').trim())
  const details = error instanceof AcpError ? error.details : (error as NodeJS.ErrnoException)?.code
  const { category } = executorFailure('agy_error', message, details).error
  if (rpc?.code === 401 || rpc?.code === 403 ||
      evidence.some(v => /\b(permission denied|access denied|forbidden|unauthorized|auth required)\b/i.test(v))) return 'permission'
  if (category === 'provider') return 'provider'
  if (category === 'transient' ||
      evidence.some(v => /\b(connection (?:lost|reset|failed|refused)|timed? ?out|temporarily unavailable)\b/i.test(v))) return 'transient'
  // A transport failure or malformed response cannot establish that a session is gone.
  if (!rpc) return 'unknown'
  if (rpc.code === -32601 || evidence.some(v =>
    /^(?:method not found|unsupported method|unsupported session[ /](?:load|resume))[.!]?$/i.test(v) ||
    /^(?:session[ /])?(?:load|resume|resumption|method) (?:is )?(?:unsupported|not supported|not implemented)[.!]?$/i.test(v))) {
    return 'unsupported'
  }
  if (evidence.some(v => /^(?:session (?:not found|does not exist)|unknown session)(?:[.!]|: .+)?$/i.test(v))) return 'missing'
  return 'unknown'
}

function* completeJsonObjects(text: string, offset: number) {
  // Consume an unfinished string up to the end of the buffer, where the next chunk can finish it.
  const tokens = /"(?:[^"\\\r\n]|\\.)*(?:"|\\?$)|[{}]/g
  tokens.lastIndex = offset
  let depth = 0
  let start = offset
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (token === '{') {
      if (depth++ === 0) start = index
    } else if (token === '}' && depth > 0 && --depth === 0) {
      const end = index + 1
      yield { json: text.slice(start, end), end }
    }
  }
}

export class AgyAdapter implements AgentAdapter {
  readonly kind = 'agy'
  readonly probe = probeProcess

  constructor(
    private readonly store: Pick<TicketStore, 'appendAudit'> & Partial<Pick<TicketStore, 'getTicket'>>,
    private readonly transport: (cwd: string) => AcpTransport = spawnAcp,
    private readonly judge?: ToolJudge,
    private readonly guard?: GuardProbe,
  ) {}

  start(spec: StartSpec): Promise<RunHandle> {
    return this.run(spec)
  }

  resume(spec: StartSpec, externalId: string): Promise<RunHandle> {
    return this.run(spec, externalId)
  }

  private async run(spec: StartSpec, resumeId?: string): Promise<RunHandle> {
    const { cwd, ticketId, signal, timeoutMs } = spec
    const { judge, store } = this
    const abortReason = () => signal.reason instanceof ProcessStop
      ? signal.reason : new ProcessStop('cancelled', 'Cancelled')
    if (signal.aborted) {
      const { code, message } = abortReason()
      return { externalId: '', done: Promise.resolve(failureFromStop(new ProcessStop(code, message))), cancel: async () => {} }
    }
    const capability = await this.guard?.ensure()
    if (capability && !capability.ok) {
      return { externalId: '',
        done: Promise.resolve(failure('nested_guard_unavailable', capability.message, 'config')),
        async cancel() {} }
    }
    if (signal.aborted) {
      const { code, message } = abortReason()
      return { externalId: '', done: Promise.resolve(failureFromStop(new ProcessStop(code, message))), cancel: async () => {} }
    }

    const runId = store.getTicket?.(ticketId)?.currentRunId
    const transport = this.transport(cwd)
    const initializedAcp = Promise.withResolvers<boolean>()
    const sandboxReceipt = transport.sandboxReceipt && {
      ...transport.sandboxReceipt, ...(capability?.version && { version: capability.version }),
    }
    let externalId = ''
    let finalText = ''
    let reportOffset = 0
    let sawFinalReport = false
    const progressSummaries = new Set<string>()
    let model: string | undefined
    let stopped: RunResult & { ok: false } | undefined
    let termTimer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined
    let cancelSent = false
    const permissionLifetime = new AbortController()

    const decide = (toolCall: ToolCall, action: string) => {
      const result = classify(toolCall, { cwd })
      this.store.appendAudit(ticketId, 'policy', action, policyAuditDetail(toolCall.name ?? toolCall.toolCallId, result))
      return result
    }

    const client = new AcpClient(transport, (frame) => {
      if ('id' in frame) {
        if (frame.method !== 'session/request_permission') {
          client.respond(frame.id, { error: { code: -32601, message: 'Method not found' } })
          return
        }
        const params = permissionParams.safeParse(frame.params)
        if (!params.success || !externalId || params.data.sessionId !== externalId || stopped) {
          client.respond(frame.id, { result: { outcome: { outcome: 'cancelled' } } })
          return
        }
        return respondPermission(frame.id, params.data)
      }

      if (frame.method !== 'session/update' || !externalId) return
      const params = updateParams.safeParse(frame.params)
      if (!params.success || (params.data.sessionId !== undefined && params.data.sessionId !== externalId)) return
      const { update } = params.data
      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          const content = z.object({ type: z.literal('text'), text: z.string() }).safeParse(update.content)
          if (!content.success) break
          finalText += content.data.text
          spec.onEvent({ type: 'message', text: content.data.text })
          if (!stopped && !sawFinalReport && content.data.text.includes('}')) {
            for (const { json, end } of completeJsonObjects(finalText, reportOffset)) {
              reportOffset = end
              let value: unknown
              try { value = JSON.parse(json) } catch { continue }
              if (value && typeof value === 'object' && 'state' in value && value.state === 'progress') {
                const result = reportSchema.safeParse(value)
                if (!result.success || progressSummaries.has(result.data.summary)) continue
                progressSummaries.add(result.data.summary)
                spec.onEvent({ type: 'progress', report: result.data })
              } else if (parseReport(json)) {
                sawFinalReport = true
                break
              }
            }
          }
          break
        }
        case 'tool_call': {
          const parsed = toolCallSchema.safeParse(update)
          if (!parsed.success) break
          const { status, ...toolCall } = parsed.data
          const { rule, reason } = decide(toolCall, 'tool_call')
          // Commands are rejected through request_permission, even when a notification arrives first.
          if (rule === 'write_outside_worktree' || rule === 'nested_orchestration') {
            stop(failure('policy_violation', reason, 'task'))
          }
          spec.onEvent({ type: 'tool_call', toolCall, status })
          break
        }
        case 'tool_call_update':
          if (typeof update.toolCallId === 'string') {
            spec.onEvent({ type: 'tool_call_update', toolCallId: update.toolCallId,
              status: typeof update.status === 'string' ? update.status : undefined })
          }
          break
      }
    })

    async function respondPermission(id: string | number, { toolCall, options }: z.infer<typeof permissionParams>): Promise<void> {
      const policy = decide(toolCall, 'request_permission')
      let { decision, reason } = policy
      if (decision === 'review') {
        const request = {
          ticketId, tool: toolCall.name ?? toolCall.toolCallId, command: policy.command, path: policy.path,
          cwd: policy.commandCwd ?? cwd, signal: permissionLifetime.signal,
        }
        const audit = store.appendAudit.bind(store)
        const reviewed = await reviewToolCall(judge, request, cwd, 'request_permission', audit)
        const verdict = checkToolVerdict(judge, reviewed, request, audit)
        decision = verdict.decision
        reason = verdict.reason
      }
      const option = !permissionLifetime.signal.aborted &&
        options.find(({ kind }) => kind === (decision === 'allow' ? 'allow_once' : 'reject_once'))
      const outcome = option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' }
      client.respond(id, { result: { outcome, ...(decision === 'deny' && { _meta: { reason } }) } })
    }

    function sendCancel(): void {
      if (!externalId || cancelSent) return
      cancelSent = true
      client.notify('session/cancel', { sessionId: externalId })
    }

    function escalate(): void {
      termTimer ??= setTimeout(() => {
        transport.signal('SIGTERM')
        killTimer = setTimeout(() => transport.signal('SIGKILL'), graceMs)
      }, graceMs)
    }

    function stop(result: RunResult & { ok: false }): void {
      if (stopped) return
      stopped = result
      permissionLifetime.abort()
      sendCancel()
      escalate()
    }

    const onAbort = () => {
      const { code, message } = abortReason()
      stop(failureFromStop(new ProcessStop(code, message)))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const timeout = setTimeout(() => stop(failureFromStop(new ProcessStop('timeout', `Timed out after ${timeoutMs} ms`))), timeoutMs)
    if (signal.aborted) onAbort()

    const prompt = async (): Promise<RunResult> => {
      if (stopped) return stopped
      initialized.parse(await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} }))
      initializedAcp.resolve(true)
      if (transport.isolation && runId) store.appendAudit(ticketId, 'agy', transport.isolation, runId)
      if (stopped) return stopped
      const params = { cwd, mcpServers: [] }
      let opened: Partial<z.output<typeof session>>
      if (resumeId) {
        const resumeParams = { sessionId: resumeId, ...params }
        try {
          opened = session.parse(await client.request('session/load', resumeParams))
        } catch (loadError) {
          if (stopped) return stopped
          try {
            opened = session.partial().parse(await client.request('session/resume', resumeParams))
          } catch (error) {
            if (stopped) return stopped
            const load = resumeError(loadError)
            const resume = resumeError(error)
            store.appendAudit(ticketId, 'agy', 'resume_failed', JSON.stringify({ load, resume }))
            const causes = [load, resume]
            if (causes.every(cause => cause === 'unsupported' || cause === 'missing')) {
              return failure(resumeUnavailable, 'Antigravity 不支持续跑或原会话不存在', 'resume-unavailable')
            }
            const hint = causes.includes('permission') ? '请检查登录状态和会话访问权限后重试'
              : causes.includes('provider') ? '请检查账号认证及额度后重试'
                : causes.includes('transient') ? '请检查连接后重试' : '请检查 ACP 服务和会话状态后重试'
            return failure('agy_resume_failed', 'Antigravity 续跑失败，已保留原会话。' + hint,
              causes.includes('transient') ? 'transient' : 'task')
          }
        }
        externalId = opened.sessionId ?? resumeId
      } else {
        const created = session.parse(await client.request('session/new', params))
        externalId = created.sessionId
        opened = created
      }
      if (stopped) {
        sendCancel()
        return stopped
      }
      spec.onEvent({ type: 'started', externalId })
      model = opened.models?.currentModelId ?? undefined
      if (spec.model && spec.model !== model && !stopped) {
        try {
          await client.request('session/set_model', { sessionId: externalId, modelId: spec.model })
          model = spec.model
        } catch {
          if (!stopped) {
            this.store.appendAudit(ticketId, 'agy', 'set_model_failed', JSON.stringify({ modelId: spec.model }))
            spec.onEvent({ type: 'model_fallback', model: model ?? null })
          }
        }
      }
      if (stopped) return stopped
      const { stopReason, usage } = promptResult.parse(await client.request('session/prompt', {
        sessionId: externalId, prompt: [{ type: 'text', text: spec.prompt }],
      }))
      // Preserve explicit model drift for the scheduler's approved-model check.
      const reportedModel = transport.isolation ? usage?.model || model : model
      const tokens = usage && { ...usage, ...(reportedModel && { model: reportedModel }) }
      if (tokens) spec.onEvent({ type: 'usage', ...tokens })
      if (stopReason === 'cancelled') return failure('cancelled', 'Antigravity ACP cancelled the turn', 'cancelled')
      if (stopReason !== 'end_turn') return failure('agy_stop', `Antigravity ACP stopped: ${stopReason}`, 'task')
      const report = parseFinalReport(finalText)
      if (!report) return failure('invalid_report', `Invalid Antigravity report: ${describeInvalidReport(finalText)}`, 'task')
      return { ok: true, finalText, report, usage: tokens }
    }

    const done = async (): Promise<RunResult> => {
      let result: RunResult
      let closed: { code: number | null; stderr: string; error?: Error } | undefined
      try {
        if (transport.identity) spec.onEvent({ type: 'spawned', ...transport.identity })
        result = await prompt()
      } catch (error) {
        const cause = error as NodeJS.ErrnoException
        result = executorFailure('agy_error', error instanceof Error ? error.message : String(error),
          error instanceof AcpError ? error.details : cause?.code)
      } finally {
        permissionLifetime.abort()
        initializedAcp.resolve(false)
        transport.input.end()
        escalate()
        closed = await transport.closed
        clearTimeout(timeout)
        clearTimeout(termTimer)
        clearTimeout(killTimer)
        signal.removeEventListener('abort', onAbort)
      }
      if (stopped && !stopped.error.evidence && closed?.stderr.trim()) {
        stopped.error.evidence = redact(closed.stderr).trim().slice(-1_000)
      }
      if (stopped?.error.category === 'timeout') stopped.error.processStopped = true
      return stopped ?? result
    }

    const result = done()
    return {
      sandboxReceipt, sandboxReady: initializedAcp.promise,
      get externalId() { return externalId || resumeId || '' },
      done: result,
      async cancel(reason) {
        const cause = signal.aborted ? abortReason() : new ProcessStop('cancelled', reason)
        stop(failureFromStop(cause))
        await result
      },
    }
  }
}
