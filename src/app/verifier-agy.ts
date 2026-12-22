import { randomUUID } from 'node:crypto'
import type { AcpTransport } from '../executors/acp.ts'
import { tokens, type TokenSummary } from '../store/cost.ts'
import { cageCwd, spawnCagedAgy } from './agy-cage.ts'
import { modelIdentity } from './model-identity.ts'
import { verdictSchema } from './review.ts'
import { verifierPrefix, verifierPrompt } from './verifier.ts'

const unknown = { status: 409, code: 'model_identity_unknown', error: '无法确认 Agy 验收模型身份' } as const
const unavailable = { status: 503, code: 'verifier_unavailable', error: 'Agy 空笼、二进制或个人 OAuth 不可用，请先 agy login，不能回退' } as const
const failed = { status: 502, code: 'verifier_failed', error: 'Agy 未正常完成只读验收' } as const
const invalid = { status: 502, code: 'verifier_invalid_json', error: 'Agy 输出不符合验收 JSON 契约' } as const

function gemini(raw: string) {
  const identity = modelIdentity('agy', raw)
  if (identity.family !== 'gemini' || /\b(?:host|fallback)\b/i.test(identity.model) ||
      !/^(?:(?:google|models)\/)?gemini-?\d+(?:[.-][a-z0-9]+)*$/i.test(identity.model)) return
  return identity.model.toLowerCase().replace(/^(?:google|models)\//, '')
}

export async function runAgyVerifier(evidence: object, model: string, timeoutMs: number, signal: AbortSignal,
  observe: (id: string, bytes: number, usage?: TokenSummary) => void, audit: { observedModel: string | null },
  spawn: () => AcpTransport = spawnCagedAgy) {
  const requested = gemini(model)
  if (!requested) return unknown
  if (signal.aborted) return failed
  const reviewer = verifierPrefix + 'agy-' + randomUUID()
  const text = verifierPrompt(evidence)
  const bytes = Buffer.byteLength(text)
  observe(reviewer, bytes)
  let transport: AcpTransport
  try { transport = spawn() } catch { return unavailable }
  let phase = 1
  let sessionId = ''
  let message = ''
  let pending = ''
  let size = 0
  let failure: typeof failed | typeof unknown | undefined
  function stop(reason: typeof failed | typeof unknown = failed) {
    if (failure) return
    failure = reason
    transport.signal('SIGKILL')
  }
  const abort = () => stop()
  const deadline = AbortSignal.timeout(timeoutMs)
  const interrupted = AbortSignal.any([deadline, signal])
  interrupted.addEventListener('abort', abort, { once: true })
  function send(frame: object) {
    transport.input.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }
  function confirm(raw: string) {
    const observed = gemini(raw)
    const matches = observed === requested
    if (!audit.observedModel || !matches) audit.observedModel = observed ? modelIdentity('agy', raw).model : 'unknown'
    if (!matches) stop(unknown)
  }
  function checkReports(...sources: unknown[]) {
    for (const source of sources) {
      if (!source || typeof source !== 'object') continue
      for (const key of ['model', 'modelId', 'currentModelId']) {
        if (Object.hasOwn(source, key)) confirm((source as Record<string, string>)[key])
      }
    }
  }
  // Unlike the worker, accept exactly three correlated replies. Never retry a
  // different session model or infer selection from a set_model acknowledgement.
  function event(line: string) {
    const frame = JSON.parse(line)
    if (frame?.jsonrpc !== '2.0' || 'error' in frame || phase === 4) return stop()
    if ('method' in frame) {
      if (frame.method === 'session/request_permission' && 'id' in frame) {
        send({ id: frame.id, result: { outcome: { outcome: 'cancelled' } } })
        return stop()
      }
      const update = frame.params?.update
      if (phase !== 3 || frame.method !== 'session/update' || 'id' in frame || 'result' in frame ||
          frame.params?.sessionId !== sessionId || !update) return stop()
      checkReports(frame.params, update, update.content)
      if (['available_commands_update', 'usage_update', 'session_info_update', 'agent_thought_chunk'].includes(update.sessionUpdate)) return
      if (update.sessionUpdate !== 'agent_message_chunk' ||
          update.content?.type !== 'text' || typeof update.content.text !== 'string') return stop()
      message += update.content.text
      return
    }
    const result = frame.result
    if (frame.id !== phase || !result || typeof result !== 'object') return stop()
    if (phase === 1) {
      if (result.protocolVersion !== 1 || result.agentInfo?.name !== 'Antigravity ACP Server') return stop()
      send({ id: ++phase, method: 'session/new', params: { cwd: cageCwd, mcpServers: [] } })
    } else if (phase === 2) {
      sessionId = result.sessionId
      if (typeof sessionId !== 'string' || !sessionId.trim()) return stop()
      confirm(result.models?.currentModelId)
      checkReports(result)
      if (!failure) send({ id: ++phase, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } })
    } else {
      observe(reviewer, bytes, tokens(result.usage ?? {}))
      checkReports(result, result.models, result.usage)
      if (result.stopReason !== 'end_turn') return stop()
      phase = 4
      transport.input.end()
    }
  }
  transport.input.on('error', abort)
  transport.output.on('error', abort).setEncoding('utf8').on('data', (chunk: string) => {
    try {
      size += chunk.length
      if (size > 2_000_000) return stop()
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()!
      for (const line of lines) {
        if (failure) break
        event(line)
      }
    } catch { stop() }
  })
  try {
    if (interrupted.aborted) abort()
    else send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
    const { code, error } = await transport.closed
    if (deadline.aborted) return { status: 504, code: 'verifier_timeout', error: 'Agy 验收超时' } as const
    if (failure) return failure
    if (phase === 1 && code !== 0) return unavailable
    if (code !== 0 || error || pending || phase !== 4 || signal.aborted) return failed
    try {
      const review = verdictSchema.parse(JSON.parse(message))
      return { status: 200 as const, reviewer, verifier: modelIdentity('agy', audit.observedModel), review }
    } catch { return invalid }
  } catch {
    stop()
    return failed
  } finally {
    interrupted.removeEventListener('abort', abort)
  }
}
