import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { grokEffortSchema } from '../app/model-settings.ts'
import { planCliSandbox } from '../app/sandbox.ts'
import { maxModelLength } from '../contracts.ts'
import { parseReport } from '../reports/parse.ts'
import { codexPlanReportSchema, codexReportSchema, usageSchema } from '../reports/schema.ts'
import { failure, type AgentAdapter, type RunHandle, type RunResult, type StartSpec } from './adapter.ts'
import { executorFailure, failureFromStop, resumeUnavailable } from './errors.ts'
import { probeProcess, ProcessStop, runProcess } from './process.ts'

const sessionId = z.string().regex(/^[a-zA-Z0-9][\w-]{0,199}$/)
const modelId = z.string().max(maxModelLength).regex(/^grok-[\w.-]+$/)
const grokUsage = usageSchema.extend({ model: modelId.optional() })
const response = z.object({
  stopReason: z.string(),
  sessionId: sessionId.optional(),
  structuredOutput: z.unknown().optional(),
  text: z.string().optional(),
  usage: grokUsage.optional(),
  modelUsage: z.record(modelId, grokUsage).optional(),
})
const forwardedEnv = ['PATH', 'HOME', 'LANG', 'http_proxy', 'https_proxy', 'no_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']

function decode(stdout: string) {
  try {
    return response.parse(JSON.parse(stdout))
  } catch {
    return undefined
  }
}

function failed(result: RunResult): RunHandle {
  return { externalId: '', done: Promise.resolve(result), async cancel() {} }
}

function stopped(reason: unknown) {
  return failureFromStop(reason instanceof ProcessStop ? reason : new ProcessStop('cancelled', 'Cancelled'))
}

export class GrokAdapter implements AgentAdapter {
  readonly kind = 'grok'
  readonly probe = probeProcess

  constructor(private readonly tempDir: string) {}

  async resume(spec: StartSpec, externalId: string): Promise<RunHandle> {
    if (!sessionId.safeParse(externalId).success) {
      return failed(failure(resumeUnavailable, 'Invalid Grok session ID', 'resume-unavailable'))
    }
    return this.run(spec, externalId)
  }

  start(spec: StartSpec): Promise<RunHandle> {
    return this.run(spec)
  }

  private async run(spec: StartSpec, resumeId?: string): Promise<RunHandle> {
    const { cwd, signal, model, effort, mode, timeoutMs, prompt } = spec
    if (signal.aborted) return failed(stopped(signal.reason))
    if ((effort && !grokEffortSchema.safeParse(effort).success) ||
        (model && (model.startsWith('-') || model.length > maxModelLength || /[\s\p{Cc}]/u.test(model)))) {
      return failed(failure('grok_error', 'Invalid Grok model or reasoning effort', 'config'))
    }

    // Leave room for the terminating NUL in a Unix socket address, including on macOS.
    const root = Buffer.byteLength(join(this.tempDir, 'grok-XXXXXX/leader.sock')) > 103 ? tmpdir() : this.tempDir
    const plan = planCliSandbox(mode === 'plan' ? 'read-only' : spec.sandbox, { runtime: 'grok' })
    let dir: string | undefined
    let child: ReturnType<typeof runProcess>
    try {
      await mkdir(root, { recursive: true, mode: 0o700 })
      dir = await mkdtemp(join(root, 'grok-'))
      const promptFile = join(dir, 'prompt.txt')
      await writeFile(promptFile, prompt, { mode: 0o600 })
      const args = [
        ...plan.args,
        '--permission-mode', 'bypassPermissions', '--disable-web-search', '--no-subagents', '--no-memory',
        '--leader-socket', join(dir, 'leader.sock'), '--cwd', cwd,
      ]
      if (resumeId) args.push('--resume', resumeId)
      if (model) args.push('--model', model)
      if (effort) args.push('--reasoning-effort', effort)
      args.push('--prompt-file', promptFile, '--json-schema', JSON.stringify(mode === 'plan' ? codexPlanReportSchema : codexReportSchema),
        '--output-format', 'json')
      const env = Object.fromEntries(forwardedEnv.map(key => [key, process.env[key]]))
      child = runProcess('grok', args, { cwd, signal, timeoutMs, env, captureStopEvidence: false })
    } catch {
      if (dir) await rm(dir, { recursive: true, force: true })
      return failed(signal.aborted ? stopped(signal.reason) : failure('grok_error', 'Could not start Grok CLI', 'config'))
    }

    let externalId = ''
    const finish = async (): Promise<RunResult> => {
      try {
        const { code, stdout, stderr } = await child.done
        if (code !== 0) {
          // Only fall back to a fresh session for an explicit missing-session error.
          if (resumeId && /^\s*(?:error:\s*)?session not found\s*$/im.test(stderr)) {
            return failure(resumeUnavailable, 'Grok session not found', 'resume-unavailable')
          }
          return executorFailure('grok_error', `Grok exited with code ${code}`, stderr)
        }
        const frame = decode(stdout)
        if (!frame) return failure('invalid_report', 'Invalid Grok response', 'task')
        if (frame.sessionId) {
          externalId = frame.sessionId
          spec.onEvent({ type: 'started', externalId })
        }
        const models = Object.keys(frame.modelUsage ?? {})
        const observed = models.length === 1 ? models[0] : frame.usage?.model
        const usage = observed ? { ...frame.modelUsage?.[observed], ...frame.usage, model: observed } : frame.usage
        if (usage) spec.onEvent({ type: 'usage', ...usage })
        if (frame.stopReason !== 'end_turn') {
          return { ...failure('grok_error', 'Grok stopped before completing the turn', 'task'), usage }
        }
        const finalText = frame.structuredOutput == null ? frame.text ?? '' : JSON.stringify(frame.structuredOutput)
        const report = parseReport(finalText, mode)
        // Only use metering and artifacts from the CLI envelope and host, never the worker's text.
        if (!report || report.state === 'progress' || report.usage || report.artifacts ||
            (mode !== 'plan' && report.plan) || (report.question && report.state !== 'blocked')) {
          return { ...failure('invalid_report', 'Invalid Grok report', 'task'), usage }
        }
        return { ok: true, report, finalText, usage }
      } catch (error) {
        if (error instanceof ProcessStop) {
          const result = stopped(error)
          if (result.error.category === 'timeout') result.error.processStopped = true
          return result
        }
        return failure('grok_error', 'Grok CLI execution failed', 'config')
      }
    }
    try {
      if (child.identity) spec.onEvent({ type: 'spawned', ...child.identity })
    } catch {
      child.stop(new Error('Could not record Grok process'))
    }
    const done = finish().finally(() => rm(dir, { recursive: true, force: true }))
      .catch(() => failure('grok_error', 'Grok temporary directory cleanup failed'))
    return {
      sandboxReceipt: plan.receipt, sandboxReady: child.spawned,
      get externalId() { return externalId },
      done,
      async cancel() {
        child.stop(signal.reason instanceof ProcessStop ? signal.reason : new ProcessStop('cancelled', 'Cancelled'))
        await done
      },
    }
  }
}
