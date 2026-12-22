import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReasoningEffort } from '../contracts.ts'
import { ProcessStop, runProcess } from '../executors/process.ts'
import { tokens, type TokenSummary } from '../store/cost.ts'
import { modelIdentity } from './model-identity.ts'
import { planCliSandbox } from './sandbox.ts'
import { verdictSchema } from './review.ts'
import { verifierPrefix, verifierPrompt } from './verifier.ts'

// Structured outputs require every property. Convert nullable finding fields back to omissions.
const schema = {
  type: 'object', additionalProperties: false, required: ['verdict', 'summary', 'findings'],
  properties: {
    verdict: { type: 'string', enum: verdictSchema.shape.verdict.options },
    summary: { type: 'string', minLength: 1, maxLength: 1000 },
    findings: { type: 'array', maxItems: 50, items: {
      type: 'object', additionalProperties: false, required: ['severity', 'file', 'line', 'message', 'evidence'],
      properties: {
        severity: { type: 'string', enum: verdictSchema.shape.findings.element.shape.severity.options },
        message: { type: 'string', minLength: 1, maxLength: 1000 },
        file: { type: ['string', 'null'], minLength: 1, maxLength: 512 },
        line: { type: ['integer', 'null'], minimum: 1 },
        evidence: { type: ['string', 'null'], minLength: 1, maxLength: 1000 },
      },
    } },
  },
}

const failed = { status: 502, code: 'verifier_failed', error: 'Codex 未正常完成只读验收' } as const
const invalid = { status: 502, code: 'verifier_invalid_json', error: 'Codex 输出不符合验收 JSON 契约' } as const
const unknown = { status: 409, code: 'model_identity_unknown', error: '无法确认 Codex 验收模型身份' } as const

export function codexIdentity(model?: string) {
  if (!model?.trim()) return { status: 400, code: 'verifier_model_required', error: '请显式配置 review.codex.model 或 codex.model' } as const
  const identity = modelIdentity('codex', model)
  if (identity.family !== 'gpt' || !/^(?:(?:chat)?gpt-?\d|o[134]\b|codex-mini\b)[a-z0-9.-]*$/i.test(identity.model)) return unknown
  return { status: 200, identity } as const
}

export async function runCodexVerifier(evidence: object, model: string | undefined, effort: ReasoningEffort | undefined,
  timeoutMs: number, signal: AbortSignal, observe: (id: string, bytes: number, usage?: TokenSummary) => void) {
  const selected = codexIdentity(model)
  if (selected.status !== 200) return selected
  const verifier = selected.identity
  const reviewer = verifierPrefix + 'codex-' + randomUUID()
  const input = verifierPrompt(evidence) + '\n可选发现字段无值时填 null。'
  const bytes = Buffer.byteLength(input)
  observe(reviewer, bytes)
  const mismatch = new Error(unknown.code)
  let root: string | undefined
  try {
    signal.throwIfAborted()
    // Never trust TMPDIR to point outside the worktree. Keep even the schema outside cwd.
    root = await mkdtemp('/tmp/fleet-verifier-')
    const cwd = join(root, 'empty')
    const path = join(root, 'verdict.json')
    await mkdir(cwd, { mode: 0o700 })
    await writeFile(path, JSON.stringify(schema), { mode: 0o600 })
    const plan = planCliSandbox('read-only', { runtime: 'codex', mode: 'explicit' })
    const args = ['-a', 'never', 'exec', ...plan.args, '--ephemeral', '--no-subagents',
      '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--disable', 'shell_tool',
      '--disable', 'apps', '--disable', 'hooks', '--ignore-user-config', '--ignore-rules',
      '--skip-git-repo-check', '--json', '--output-schema', path, '-m', verifier.model]
    if (effort) args.push('-c', 'model_reasoning_effort=' + effort)
    const env: NodeJS.ProcessEnv = {}
    for (const key of ['HOME', 'PATH', 'LANG', 'OPENAI_API_KEY', 'CODEX_API_KEY']) env[key] = process.env[key]
    let pending = ''
    let size = 0
    let message: string | undefined
    let reportedModel: string | undefined
    let phase = 'initial'
    function event(line: string) {
      const frame = JSON.parse(line)
      if (phase === 'done') throw new Error(failed.code)
      for (const reported of [frame.model, frame.usage?.model, frame.item?.model]) {
        if (reported === undefined) continue
        if (reported !== verifier.model) throw mismatch
        reportedModel = verifier.model
      }
      if (frame.type === 'thread.started' && phase === 'initial') phase = 'thread'
      else if (frame.type === 'turn.started' && phase === 'thread') phase = 'turn'
      else if (phase === 'turn' && message === undefined && ['item.started', 'item.completed'].includes(frame.type)) {
        if (frame.item?.type === 'reasoning') return
        if (frame.item?.type !== 'agent_message') throw new Error(failed.code)
        if (frame.type === 'item.completed') {
          if (typeof frame.item.text !== 'string') throw new SyntaxError(invalid.code)
          message = frame.item.text
        }
      } else if (phase === 'turn' && frame.type === 'turn.completed') {
        phase = 'done'
        const usage = frame.usage
        observe(reviewer, bytes, tokens({ inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens,
          totalTokens: usage?.total_tokens }))
      } else throw new Error(failed.code)
    }
    const { code } = await runProcess('codex', [...args, '-'], {
      cwd, env, input, signal, timeoutMs,
      onStdout(chunk) {
        size += chunk.length
        if (size > 2_000_000) throw new Error(failed.code)
        const lines = (pending + chunk).split('\n')
        pending = lines.pop()!
        for (const line of lines) event(line)
      },
    }).done
    if (code !== 0 || signal.aborted) return failed
    if (pending) event(pending)
    if (phase !== 'done' || !message) return failed
    const output = JSON.parse(message, (_, value) => {
      // A valid verdict must not echo even a nonstandard credential format.
      if (typeof value === 'string' && [env.OPENAI_API_KEY, env.CODEX_API_KEY].some(key => key && value.includes(key))) {
        throw new Error(failed.code)
      }
      return value
    })
    if (Array.isArray(output?.findings)) {
      for (const finding of output.findings) {
        for (const key of ['file', 'line', 'evidence']) if (finding?.[key] === null) delete finding[key]
      }
    }
    const parsed = verdictSchema.safeParse(output)
    if (!parsed.success) return invalid
    return { status: 200 as const, reviewer, verifier, reportedModel, review: parsed.data }
  } catch (error) {
    if (error instanceof ProcessStop && error.code === 'timeout') {
      return { status: 504 as const, code: 'verifier_timeout', error: 'Codex 验收超时' }
    }
    if (error instanceof SyntaxError) return invalid
    return error === mismatch ? unknown : failed
  } finally {
    if (root) await rm(root, { recursive: true, force: true })
  }
}
