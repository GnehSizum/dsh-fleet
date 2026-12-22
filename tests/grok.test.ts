import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentEvent, StartSpec } from '../src/executors/adapter.ts'
import { GrokAdapter } from '../src/executors/grok.ts'
import { ProcessStop } from '../src/executors/process.ts'
import { codexPlanReportSchema, codexReportSchema } from '../src/reports/schema.ts'
import { tempDir } from './support.ts'

let cwd: string
let adapter: GrokAdapter
let spec: StartSpec
let events: AgentEvent[]
const report = { state: 'ready', summary: '已完成', body: null, tests: null, question: null, next: null }
const usage = { inputTokens: 200, outputTokens: 11, totalTokens: 211 }
const frame = { sessionId: 'run-1', stopReason: 'end_turn', structuredOutput: report, usage,
  modelUsage: { 'grok-4.7-build': usage }, text: 'ignored' }

async function fake(body: string) {
  await writeFile(join(cwd, 'grok'), `#!${process.execPath}
const fs = process.getBuiltinModule('node:fs')
const args = process.argv.slice(2)
const socket = args[args.indexOf('--leader-socket') + 1]
fs.writeFileSync(socket, '')
const prompt = fs.readFileSync(args[args.indexOf('--prompt-file') + 1], 'utf8')
fs.writeFileSync('request.json', JSON.stringify({ args, prompt, socket, extra: process.env.FLEET_PRIVATE_TEST }))
${body}`, { mode: 0o700 })
}

async function request() {
  const raw = await readFile(join(cwd, 'request.json'), 'utf8')
  return JSON.parse(raw) as { args: string[]; prompt: string; socket: string; extra?: string }
}

beforeEach(async () => {
  cwd = await tempDir('fake-grok')
  vi.stubEnv('PATH', cwd)
  vi.stubEnv('TMPDIR', cwd)
  vi.stubEnv('FLEET_PRIVATE_TEST', 'unrelated')
  events = []
  spec = { ticketId: 'ticket', cwd, mode: 'implement', sandbox: 'workspace-write', timeoutMs: 5000,
    signal: new AbortController().signal, prompt: '任务🐟\n'.repeat(50000), onEvent: event => events.push(event) }
  adapter = new GrokAdapter(join(cwd, 'tmp'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(cwd, { recursive: true, force: true })
})

it('runs a workspace task over a UTF-8 prompt file and reports the observed model and session', async () => {
  await fake(`console.log(JSON.stringify(${JSON.stringify(frame)}))`)
  const handle = await adapter.start({ ...spec, model: 'grok-4.7', effort: 'xhigh' })
  const observed = { ...usage, model: 'grok-4.7-build' }
  expect(await handle.done).toEqual({ ok: true, finalText: JSON.stringify(report),
    report: { state: 'ready', summary: '已完成' }, usage: observed })
  if (process.platform === 'linux') expect(handle.sandboxReceipt).toMatchObject({
    runtime: 'grok', tier: 'os-enforced-fs', enforcementLayer: 'native', degraded: false,
    capabilities: { fsMode: 'workspace-write', gitMetadataPolicy: 'unverified' },
  })
  expect(handle.externalId).toBe('run-1')
  expect(events).toContainEqual({ type: 'started', externalId: 'run-1' })
  expect(events).toContainEqual({ type: 'usage', ...observed })
  const { args, prompt, socket, extra } = await request()
  expect(prompt).toBe(spec.prompt)
  expect(extra).toBeUndefined()
  const promptFile = args[args.indexOf('--prompt-file') + 1]
  expect(promptFile).toMatch(/\/grok-[^/]+\/prompt\.txt$/)
  expect(args).toEqual(['--sandbox', 'workspace', '--permission-mode', 'bypassPermissions', '--disable-web-search',
    '--no-subagents', '--no-memory', '--leader-socket', socket, '--cwd', cwd, '--model', 'grok-4.7',
    '--reasoning-effort', 'xhigh', '--prompt-file', promptFile, '--json-schema', JSON.stringify(codexReportSchema),
    '--output-format', 'json'])
  expect(socket).toMatch(/\/grok-[^/]+\/leader\.sock$/)
  expect(existsSync(dirname(socket))).toBe(false)
  await expect((await adapter.resume(spec, handle.externalId)).done).resolves.toMatchObject({ ok: true })
  expect((await request()).socket).not.toBe(socket)
  const resumed = await request()
  expect(resumed.args[resumed.args.indexOf('--resume') + 1]).toBe('run-1')
  expect(existsSync(dirname(resumed.socket))).toBe(false)
})

it('forces planning into a read-only sandbox and accepts a validated text plan', async () => {
  const plan = { goal: 'plan', steps: [], risks: [], files: [], verification: [] }
  const output = { stopReason: 'end_turn', text: JSON.stringify({ ...report, tests: undefined, plan }),
    usage: { ...usage, model: 'grok-4.6' } }
  await fake(`console.log(JSON.stringify(${JSON.stringify(output)}))`)
  expect(await (await adapter.start({ ...spec, mode: 'plan' })).done).toMatchObject({
    ok: true, report: { plan }, usage: { model: 'grok-4.6' },
  })
  const { args } = await request()
  expect(args.slice(0, 2)).toEqual(['--sandbox', 'read-only'])
  expect(args).toContain(JSON.stringify(codexPlanReportSchema))
  expect(args).not.toContain('--model')
  expect(args).not.toContain('--reasoning-effort')
})

it.each([
  ['no plan', frame], ['progress', { ...frame, structuredOutput: { state: 'progress', summary: 'partial' } }],
  ['blocked', { ...frame, structuredOutput: { ...report, state: 'blocked' }, text: JSON.stringify(report) }],
  ['invalid usage', { ...frame, usage: { inputTokens: -1 } }], ['truncated', { ...frame, stopReason: 'max_tokens' }],
  ['self-reported usage', { ...frame, structuredOutput: { ...report, usage } }],
  ['malformed', null],
] as const)('rejects %s and removes the socket directory', async (label, output) => {
  await fake(output ? `console.log(JSON.stringify(${JSON.stringify(output)}))` : 'console.log("private output")')
  const result = await (await adapter.start({ ...spec, mode: label === 'no plan' ? 'plan' : 'implement' })).done
  expect(result).toMatchObject({ ok: false, error: { code: label === 'truncated' ? 'grok_error' : 'invalid_report' } })
  expect(JSON.stringify(result)).not.toContain('private')
  expect(existsSync(dirname((await request()).socket))).toBe(false)
})

it('preserves an existing read-only scope on implementation tickets and uses single-model counters', async () => {
  const output = { ...frame, usage: undefined }
  await fake(`console.log(JSON.stringify(${JSON.stringify(output)}))`)
  const handle = await adapter.start({ ...spec, sandbox: 'read-only' })
  expect(await handle.done).toMatchObject({ ok: true, usage: { ...usage, model: 'grok-4.7-build' } })
  expect((await request()).args.slice(0, 2)).toEqual(['--sandbox', 'read-only'])
})

it('fails safely when Grok is missing or the request is already cancelled', async () => {
  const missing = await adapter.start(spec)
  expect(await missing.done).toMatchObject({ ok: false, error: { code: 'grok_error', category: 'config' } })
  const cancelled = await adapter.start({ ...spec, signal: AbortSignal.abort() })
  expect(await cancelled.done).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(events).toEqual([])
})

it('classifies a failed process without exposing stderr and handles unavailable sessions', async () => {
  await fake('console.error("HTTP 401 private output"); process.exitCode = 1')
  const result = await (await adapter.start(spec)).done
  expect(result).toMatchObject({ ok: false, error: { category: 'provider' } })
  expect(JSON.stringify(result)).not.toContain('private')
  expect(existsSync(dirname((await request()).socket))).toBe(false)
  await fake('console.error("Session not found"); process.exitCode = 1')
  expect(await (await adapter.resume(spec, 'missing')).done).toMatchObject({ ok: false, error: { code: 'resume_unavailable' } })
})

it.each(['timeout', 'idle_timeout', 'cancelled'] as const)('waits for shutdown on %s without leaking stderr', async code => {
  const abort = new AbortController()
  await fake('console.error("private diagnostic"); setInterval(() => {}, 1000)')
  const handle = await adapter.start({ ...spec, signal: abort.signal, timeoutMs: code === 'timeout' ? 1000 : 5000 })
  await vi.waitFor(() => expect(existsSync(join(cwd, 'request.json'))).toBe(true))
  if (code === 'idle_timeout') abort.abort(new ProcessStop(code, 'Idle timeout'))
  if (code === 'cancelled') await handle.cancel('Cancelled')
  const result = await handle.done
  expect(result).toMatchObject({ ok: false, error: { code, ...(code !== 'cancelled' && { processStopped: true }) } })
  expect(JSON.stringify(result)).not.toContain('private')
  expect(abort.signal.reason?.evidence).toBeUndefined()
  expect(existsSync(dirname((await request()).socket))).toBe(false)
})
