import { z } from 'zod'
import { checkToolVerdict, reviewToolCall, type ToolJudge } from '../app/judge.ts'
import { redact } from '../app/redact.ts'
import { classify, policyAuditDetail, type ToolCall } from '../permissions/policy.ts'
import { describeInvalidReport, parseFinalReport, parseReport } from '../reports/parse.ts'
import { reportSchema } from '../reports/schema.ts'
import type { TicketStore } from '../store/db.ts'
import { AcpClient, AcpError, type AcpTransport } from './acp.ts'
import { failure, type AgentAdapter, type RunHandle, type RunResult, type StartSpec } from './adapter.ts'
import { executorFailure, failureFromStop, resumeUnavailable } from './errors.ts'
import type { GuardProbe } from './guard.ts'
import { probeProcess, ProcessStop } from './process.ts'

const initialized = z.object({ protocolVersion: z.literal(1), agentInfo: z.object({ name: z.literal('Antigravity ACP Server') }) })
const modelId = z.string().max(160).regex(/^(?:(?:google|models)\/)?[\w.:-]+$/).refine(id => redact(id) === id)
const session = z.object({
  sessionId: z.string().regex(/^[\w.:-]{1,256}$/).refine(id => redact(id) === id),
  models: z.object({ currentModelId: modelId.nullish() }).nullish(),
})
const promptResult = z.object({ stopReason: z.string(), usage: reportSchema.shape.usage })
const toolCallSchema = z.object({
  toolCallId: z.string(), name: z.string().regex(/^[\w.-]{1,128}$/).refine(id => redact(id) === id).optional(),
  kind: z.string().optional(), status: z.string().regex(/^[a-z_]{1,32}$/).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  locations: z.array(z.object({ path: z.string() })).optional(),
})
const updateParams = z.object({ sessionId: z.string().optional(), update: z.object({ sessionUpdate: z.string() }).passthrough() })
const permissionParams = z.object({
  sessionId: z.string(), toolCall: toolCallSchema,
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
})
const graceMs = 5_000

// Raw ACP messages, stderr and filesystem errors are classification inputs only.
function acpFailure(error: unknown) {
  const details = error instanceof AcpError ? error.details : (error as NodeJS.ErrnoException)?.code
  const message = error instanceof Error ? error.message : ''
  const status = /\bHTTP (5\d\d)\b/.exec(message)?.[1]
  return executorFailure('agy_error', status ? `HTTP ${status}: unavailable` : 'Antigravity ACP 执行失败',
    [message, details].join('\n'))
}

function resumeError(error: unknown) {
  const rpc = error instanceof AcpError ? error.rpc : undefined
  const data = rpc?.data as { code?: unknown; reason?: unknown; type?: unknown } | undefined
  const message = error instanceof Error ? error.message : ''
  const evidence = [message, data, data?.code, data?.reason, data?.type]
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.replace(/[_-]/g, ' ').trim())
  const { category } = acpFailure(error).error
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
    private readonly transport: (cwd: string) => AcpTransport,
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
    // Stop evidence belongs to the caller and can contain untrusted stderr.
    const abortReason = () => signal.reason instanceof ProcessStop
      ? new ProcessStop(signal.reason.code, signal.reason.message) : new ProcessStop('cancelled', 'Cancelled')
    function rejected(result: RunResult): RunHandle {
      return { externalId: '', done: Promise.resolve(result), async cancel() {} }
    }
    if (signal.aborted) return rejected(failureFromStop(abortReason()))
    if (spec.mode !== 'implement' || spec.sandbox !== 'workspace-write') {
      return rejected(failure('unsupported_kind', 'Agy 仅允许可写实现工单', 'config'))
    }
    const guardFailure = () => rejected(failure('nested_guard_unavailable', '无法确认 Antigravity ACP 工具边界，拒绝派工', 'config'))
    let capability
    try { capability = await this.guard?.ensure() } catch { return guardFailure() }
    if (signal.aborted) return rejected(failureFromStop(abortReason()))
    if (capability && !capability.ok) return guardFailure()

    const runId = store.getTicket?.(ticketId)?.currentRunId
    let transport: AcpTransport
    try {
      transport = this.transport(cwd)
    } catch {
      return rejected(failure('agy_error', 'Agy 启动失败，请检查运行依赖和个人 OAuth 登录状态', 'config'))
    }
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
      if (result.rule === 'write_outside_worktree') {
        result.reason = 'Write outside worktree or /tmp'
        delete result.path
      }
      this.store.appendAudit(ticketId, 'policy', action, policyAuditDetail(toolCall.name ?? 'unknown', result))
      return result
    }

    const client = new AcpClient(transport, (frame) => {
      if ('id' in frame) {
        if (frame.method !== 'session/request_permission') {
          client.respond(frame.id, { error: { code: -32601, message: 'Method not found' } })
          return
        }
        const params = permissionParams.safeParse(frame.params)
        if (!params.success || !externalId || params.data.sessionId !== externalId || stopped ||
            new Set(params.data.options.map(option => option.optionId)).size !== params.data.options.length) {
          client.respond(frame.id, { result: { outcome: { outcome: 'cancelled' } } })
          return
        }
        return respondPermission(frame.id, params.data)
      }

      if (frame.method !== 'session/update' || !externalId || stopped) return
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
          if (!parsed.success) {
            stop(failure('policy_violation', 'Invalid ACP tool notification', 'task'))
            break
          }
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
          ticketId, tool: toolCall.name ?? 'unknown', command: policy.command, path: policy.path,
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

    const onAbort = () => stop(failureFromStop(abortReason()))
    signal.addEventListener('abort', onAbort, { once: true })
    const timeout = setTimeout(() => stop(failureFromStop(new ProcessStop('timeout', `Timed out after ${timeoutMs} ms`))), timeoutMs)
    if (signal.aborted) onAbort()

    const prompt = async (): Promise<RunResult> => {
      if (stopped) return stopped
      initialized.parse(await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} }))
      if (stopped) return stopped
      initializedAcp.resolve(true)
      if (transport.isolation && runId) store.appendAudit(ticketId, 'agy', transport.isolation, runId)
      const params = { cwd, mcpServers: [] }
      let opened: Partial<z.output<typeof session>>
      if (resumeId) {
        const resumeParams = { sessionId: resumeId, ...params }
        try {
          opened = session.parse(await client.request('session/load', resumeParams))
        } catch (loadError) {
          if (stopped) return stopped
          const load = resumeError(loadError)
          if (load === 'permission' || load === 'provider') {
            store.appendAudit(ticketId, 'agy', 'resume_failed', JSON.stringify({ load, resume: 'skipped' }))
            return failure('agy_resume_failed', 'Antigravity 续跑失败，已保留原会话。请检查登录状态及权限后重试', 'task')
          }
          try {
            opened = session.partial().parse(await client.request('session/resume', resumeParams))
          } catch (error) {
            if (stopped) return stopped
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
        } catch (error) {
          if (!stopped) {
            const result = acpFailure(error)
            // Only an unsupported method or invalid model parameter permits the session default.
            if (result.error.category || !(error instanceof AcpError) || resumeError(error) === 'permission' ||
                ![-32601, -32602].includes(error.rpc?.code ?? 0)) return result
            this.store.appendAudit(ticketId, 'agy', 'set_model_failed', JSON.stringify({ modelId: modelId.safeParse(spec.model).data ?? 'unknown' }))
            spec.onEvent({ type: 'model_fallback', model: model ?? null })
          }
        }
      }
      if (stopped) return stopped
      const { stopReason, usage } = promptResult.parse(await client.request('session/prompt', {
        sessionId: externalId, prompt: [{ type: 'text', text: spec.prompt }],
      }))
      // Preserve explicit model drift for the scheduler's approved-model check.
      if (usage?.model) modelId.parse(usage.model)
      const reportedModel = transport.isolation ? usage?.model || model : model
      const tokens = usage && { ...usage, ...(reportedModel && { model: reportedModel }) }
      if (tokens) spec.onEvent({ type: 'usage', ...tokens })
      if (stopReason === 'cancelled') return failure('cancelled', 'Antigravity ACP cancelled the turn', 'cancelled')
      if (stopReason !== 'end_turn') return failure('agy_stop', 'Antigravity ACP 未正常完成', 'task')
      const report = parseFinalReport(finalText)
      if (!report) return failure('invalid_report', `Invalid Antigravity report: ${describeInvalidReport(finalText)}`, 'task')
      return { ok: true, finalText, report, usage: tokens }
    }

    const done = async (): Promise<RunResult> => {
      let result: RunResult
      let closed: Awaited<AcpTransport['closed']>
      try {
        if (transport.identity) spec.onEvent({ type: 'spawned', ...transport.identity })
        result = await prompt()
      } catch (error) {
        result = acpFailure(error)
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
      if (closed.cleanupFailed) {
        store.appendAudit(ticketId, 'agy', 'cleanup_failed', 'Agy 临时 HOME 清理失败')
        if (!stopped) return failure('agy_error', 'Agy 临时 HOME 清理失败，请人工检查', 'task')
      }
      if (!stopped && (result.ok || result.error.code === resumeUnavailable) && (closed.error || closed.code !== 0)) {
        return failure('agy_error', 'Antigravity ACP 异常退出', 'task')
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
