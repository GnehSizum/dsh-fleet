import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { planCliSandbox } from '../app/sandbox.ts'
import { maxModelLength } from '../contracts.ts'
import type { AgentAdapter, AgentEvent, RunHandle, RunResult, StartSpec, TicketMode } from './adapter.ts'
import { failure } from './adapter.ts'
import { executorFailure, failureFromStop, resumeUnavailable } from './errors.ts'
import { CodexCapabilityGuard } from './guard.ts'
import { probeProcess, ProcessStop, runProcess } from './process.ts'
import { describeInvalidReport, parseReport } from '../reports/parse.ts'
import { codexPlanReportSchema, codexReportSchema, type Usage } from '../reports/schema.ts'
import { tokens, type TokenSummary } from '../store/cost.ts'
import type { TicketStore } from '../store/db.ts'

function codexUsage(usage: Record<string, unknown> | undefined): Usage | undefined {
  if (!usage || typeof usage !== 'object') return
  return {
    inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined,
    outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined,
    totalTokens: typeof usage.total_tokens === 'number' ? usage.total_tokens : undefined,
    model: typeof usage.model === 'string' ? usage.model : undefined,
  }
}

// exec resume reports the thread snapshot. Subtract the same pre-launch baseline
// for every delivery, including the copy returned with the final report.
function turnUsage(usage: Usage, previous: TokenSummary): Usage {
  const current = tokens(usage)
  const delta: Usage = { model: usage.model }
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
    const before = previous[key]
    const after = current[key]
    if (before === null || after === null) continue
    if (after < before) return usage // Never subtract across a counter reset.
    delta[key] = after - before
  }
  return delta
}

// Resolve the model Codex uses when Fleet does not pin one. The Codex CLI reads
// this same config; recording it keeps the ticket display honest without
// changing Fleet's explicit-model selection semantics.
export function codexConfigModel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.codex')
  let text: string
  try {
    text = readFileSync(join(root, 'config.toml'), 'utf8')
  } catch {
    return
  }
  let table = ''
  let profile: string | undefined
  let topModel: string | undefined
  const profileModels = new Map<string, string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) {
      table = header[1].trim()
      continue
    }
    const match = /^([A-Za-z0-9_.-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(line)
    if (!match) continue
    const value = (match[2] ?? match[3] ?? '').trim()
    if (!value || value.length > maxModelLength || /\s|[\u0000-\u001f]/.test(value)) continue
    if (table === '') {
      if (match[1] === 'model') topModel = value
      else if (match[1] === 'profile') profile = value
    } else if (table.startsWith('profiles.') && match[1] === 'model') {
      profileModels.set(table.slice('profiles.'.length), value)
    }
  }
  return (profile && profileModels.get(profile)) || topModel
}

export function parseCodexLine(line: string): AgentEvent | undefined {
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return undefined
  }
  switch (frame?.type) {
    case 'thread.started':
      if (typeof frame.thread_id === 'string') return { type: 'started', externalId: frame.thread_id }
      break
    case 'turn.started':
      break // The thread event already reported start with the external ID.
    case 'item.started':
    case 'item.completed': {
      const item = frame.item
      if (!item || typeof item !== 'object') break
      const itemType = typeof item.type === 'string' ? item.type : undefined
      if (!itemType) break
      if (itemType === 'agent_message') {
        if (frame.type === 'item.completed' && typeof item.text === 'string') return { type: 'message', text: item.text }
        break
      }
      if (itemType === 'reasoning' || itemType === 'todo_list' || itemType === 'error') break
      const status = typeof item.status === 'string' ? item.status
        : frame.type === 'item.started' ? 'in_progress' : 'completed'
      const name = typeof item.name === 'string' && item.name ? item.name : itemType
      return { type: 'tool_call', status,
        toolCall: { toolCallId: typeof item.id === 'string' ? item.id : itemType, name, kind: itemType } }
    }
    case 'turn.completed': {
      const usage = codexUsage(frame.usage)
      if (usage) return { type: 'usage', ...usage }
      break
    }
    case 'error':
    case 'turn.failed': {
      const { code, message } = (frame.type === 'error' ? frame : frame.error) ?? {}
      const usage = codexUsage(frame.usage)
      return { type: 'error', ...(usage && { usage }), code: typeof code === 'string' ? code : 'codex_error',
        message: typeof message === 'string' ? message : 'Codex reported an error', retryable: false }
    }
  }
}

export function codexResult(finalText: string, usage?: Usage, mode: TicketMode = 'implement'): RunResult {
  const report = parseReport(finalText, mode)
  if (!report || report.state === 'progress') return failure('invalid_report', `Invalid Codex report: ${describeInvalidReport(finalText)}`, 'task')
  return { ok: true, finalText, report, usage }
}

const forwardedEnv = ['PATH', 'HOME', 'LANG', 'http_proxy', 'https_proxy', 'no_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const
const missingSession = /\bno (?:saved )?(?:thread|session|rollout) (?:found|exists)\b|\b(?:thread|session|rollout)(?: was| is)? (?:not found|does not exist|not resumable)\b/i

// Codex 0.174 can reject resume before opening the thread (e.g. app-server list_turns gaps).
const unsupportedResume = /\blist_turns\b[^\n]*(?:not supported|unsupported)|-32601\b/i

function isMissingSession(message: string, id: string): boolean {
  return missingSession.test(message) || unsupportedResume.test(message) || [...message.matchAll(
    /\b(?:thread|session|rollout) (?:id )?["']?([\w-]+)["']?(?: was| is)? (?:not found|does not exist|not resumable)\b/gi,
  )].some((match) => match[1] === id)
}

export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex'
  readonly probe = probeProcess

  constructor(private readonly tempDir: string, private readonly guard = new CodexCapabilityGuard(),
    private readonly store?: Pick<TicketStore, 'codexThreadUsage'>) {}

  start(spec: StartSpec): Promise<RunHandle> {
    return this.run(spec)
  }

  resume(spec: StartSpec, externalId: string): Promise<RunHandle> {
    return this.run(spec, externalId)
  }

  private async run(spec: StartSpec, resumeId?: string): Promise<RunHandle> {
    const { cwd, effort, model, mode, timeoutMs, prompt, signal } = spec
    const planning = mode === 'plan'
    const sandbox = planning ? 'read-only' : spec.sandbox
    const autoReview = !planning && (spec.autoReview ?? true)
    const aborted = (): RunHandle => {
      const reason = signal.reason instanceof ProcessStop ? signal.reason : new ProcessStop('cancelled', 'Cancelled')
      return { externalId: '', done: Promise.resolve(failureFromStop(reason)), cancel: async () => {} }
    }
    if (signal.aborted) return aborted()
    const capability = await this.guard.ensure()
    if (!capability.ok) {
      return { externalId: '',
        done: Promise.resolve(failure('nested_guard_unavailable', capability.message, 'config')),
        async cancel() {} }
    }
    if (signal.aborted) return aborted()
    const plan = planCliSandbox(sandbox, {
      runtime: 'codex', mode: resumeId ? 'resume' : autoReview ? 'auto-review' : 'explicit', version: capability.version,
    })
    const previous = resumeId && this.store?.codexThreadUsage(spec.ticketId, resumeId)
    await mkdir(this.tempDir, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(this.tempDir, 'codex-'))
    const last = join(dir, 'last.json')
    const schema = join(dir, 'report.schema.json')
    let externalId = ''
    let output = ''
    let pending = ''
    let usage: Usage | undefined
    const cliErrors: Extract<AgentEvent, { type: 'error' }>[] = []
    const defaultModel = model ?? codexConfigModel()

    function receive(line: string): void {
      let event = parseCodexLine(line)
      if (!event) return
      if (previous && previous.totalTokens !== null && externalId === resumeId) {
        if (event.type === 'usage') event = { type: 'usage', ...turnUsage(event, previous) }
        if (event.type === 'error' && event.usage) event.usage = turnUsage(event.usage, previous)
      }
      switch (event.type) {
        case 'started': externalId = event.externalId; break
        case 'message': {
          output = event.text
          const report = parseReport(output)
          if (report?.state === 'progress') {
            spec.onEvent({ type: 'progress', report })
            return
          }
          break
        }
        case 'usage': {
          const { type: _, ...tokens } = event
          const resolvedModel = tokens.model ?? defaultModel
          usage = { ...tokens, model: resolvedModel }
          spec.onEvent(resolvedModel ? { ...event, model: resolvedModel } : event)
          return
        }
        case 'error': cliErrors.push(event); break
      }
      spec.onEvent(event)
    }

    const done = async (): Promise<RunResult> => {
      try {
        const result = await child.done
        if (pending) receive(pending)
        if (result.code !== 0) {
          if (resumeId && !externalId) {
            const missing = [...cliErrors.map(({ message }) => message), result.stderr].find((message) => message && isMissingSession(message, resumeId))
            if (missing) return failure(resumeUnavailable, missing, 'resume-unavailable')
          }
          const specific = cliErrors.find(({ code }) => code !== 'codex_error')
          const diagnostic = specific?.message || cliErrors.at(-1)?.message || result.stderr.trim() ||
            `Codex exited with code ${result.code}`
          const details = [...cliErrors.map(({ code, message }) => `${code}\n${message}`), result.stderr].join('\n')
          return executorFailure('codex_error', diagnostic, details)
        }
        const finalText = await readFile(last, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return output
          throw error
        })
        return codexResult(finalText, usage, mode)
      } catch (error) {
        if (error instanceof ProcessStop) {
          // runProcess settles on child close after signalling its process group.
          const stopped = failureFromStop(error)
          if (error.code === 'timeout' || error.code === 'idle_timeout') stopped.error.processStopped = true
          return stopped
        }
        return executorFailure('codex_error', error instanceof Error ? error.message : String(error),
          (error as NodeJS.ErrnoException)?.code)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }

    let child: ReturnType<typeof runProcess>
    try {
      await writeFile(schema, JSON.stringify(planning ? codexPlanReportSchema : codexReportSchema))
      let args: string[]
      if (resumeId) {
        args = ['exec', 'resume', resumeId, ...capability.disableArgs, '--json', '--skip-git-repo-check',
          ...plan.args]
        if (effort) args.push('-c', `model_reasoning_effort=${effort}`)
        if (model) args.push('--model', model)
        args.push('-o', last, '--output-schema', schema, '-')
      } else {
        args = ['exec', ...capability.disableArgs, '--json', '-C', cwd, '--skip-git-repo-check',
          '-c', `model_reasoning_effort=${effort ?? 'medium'}`]
        args.push(...plan.args)
        if (planning) args.push('-c', 'approval_policy="never"')
        if (model) args.push('--model', model)
        args.push('--output-schema', schema, '-o', last, '-')
      }
      const env = Object.fromEntries(forwardedEnv.map((key) => [key, process.env[key]]))
      child = runProcess('codex', args, {
        cwd, signal, timeoutMs, env, input: prompt,
        onStdout(chunk) {
          const lines = (pending + chunk).split('\n')
          pending = lines.pop() ?? ''
          for (const line of lines) receive(line)
        },
      })
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      if (signal.aborted) return aborted()
      throw error
    }

    try {
      if (child.identity) spec.onEvent({ type: 'spawned', ...child.identity })
    } catch (error) {
      child.stop(error instanceof Error ? error : new Error(String(error)))
    }
    const result = done().catch((error: Error) => failure('codex_error', error.message))
    return {
      sandboxReceipt: plan.receipt, sandboxReady: child.spawned,
      get externalId() { return externalId },
      done: result,
      async cancel(reason) {
        child.stop(signal.reason instanceof ProcessStop ? signal.reason : new ProcessStop('cancelled', reason))
        await result
      },
    }
  }
}
