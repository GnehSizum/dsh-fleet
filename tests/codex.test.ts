import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentEvent, StartSpec } from '../src/executors/adapter.ts'
import { CodexAdapter, codexConfigModel, codexResult, parseCodexLine } from '../src/executors/codex.ts'
import { ProcessStop } from '../src/executors/process.ts'
import { parseFinalReport } from '../src/reports/parse.ts'
import { TicketStore } from '../src/store/db.ts'
import { tempDir } from './support.ts'

const ready = await readFile(new URL('./fixtures/codex/ready.jsonl', import.meta.url), 'utf8')
const error = await readFile(new URL('./fixtures/codex/error.jsonl', import.meta.url), 'utf8')
const planningReport = {
  state: 'ready', summary: 'Plan ready', body: null,
  plan: { goal: 'Improve dispatch', steps: ['List callers'], files: ['src/index.ts'], risks: [], verification: ['pnpm check'] },
  question: null, next: null,
}

afterEach(() => vi.unstubAllEnvs())

it('reads the configured Codex default model without changing explicit selection', async () => {
  const dir = await tempDir('codex-default-model')
  try {
    await writeFile(join(dir, 'config.toml'), 'model = "gpt-6.3-astra"\n[profiles.fast]\nmodel = "gpt-fast"\n')
    expect(codexConfigModel({ CODEX_HOME: dir })).toBe('gpt-6.3-astra')
    await writeFile(join(dir, 'config.toml'), 'profile = "fast"\n[profiles.fast]\nmodel = "gpt-fast"\n')
    expect(codexConfigModel({ CODEX_HOME: dir })).toBe('gpt-fast')
    expect(codexConfigModel({ CODEX_HOME: join(dir, 'missing') })).toBeUndefined()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('normalizes recorded JSONL messages and parses the full ready report', () => {
  const events = ready.trimEnd().split('\n').map(parseCodexLine).filter((event) => event !== undefined)
  expect(events.map(({ type }) => type)).toEqual(['started', 'tool_call', 'message', 'usage'])
  expect(events[0]).toEqual({ type: 'started', externalId: '019ab834-2299-7862-89a6-949a2b6da68a' })
  expect(events[1]).toMatchObject({ type: 'tool_call', toolCall: { name: 'command_execution' }, status: 'completed' })
  expect(events[3]).toMatchObject({ type: 'usage', inputTokens: 29486, outputTokens: 95 })
  if (events[2].type !== 'message') throw new Error('Missing agent message')
  expect(codexResult(events[2].text)).toMatchObject({
    ok: true,
    report: { state: 'ready', summary: 'Created hello.txt', tests: [{ command: 'test -f hello.txt', exitCode: 0 }] },
  })
  expect(error.trimEnd().split('\n').map(parseCodexLine).filter(Boolean).at(-1))
    .toEqual({ type: 'error', code: 'codex_error', message: 'Request failed', retryable: false })
  expect(parseCodexLine('{"type":"turn.failed","usage":{"total_tokens":15},"error":{"message":"stopped"}}'))
    .toMatchObject({ type: 'error', message: 'stopped', usage: { totalTokens: 15 } })
  expect(parseCodexLine('not a JSONL event')).toBeUndefined()
})

it('accepts a final fenced JSON report and describes invalid output without its contents', () => {
  expect(codexResult('Done.\n```json\n{"state":"blocked","summary":"Need a decision","question":{"text":"Which option?","options":null}}\n```'))
    .toMatchObject({ ok: true, report: { state: 'blocked', summary: 'Need a decision', question: { text: 'Which option?' } } })
  expect(codexResult('a'.repeat(4_001))).toEqual({
    ok: false, error: { code: 'invalid_report', message: 'Invalid Codex report: {"hasJson":false,"keys":[],"state":null,"length":4001}', retryable: false, category: 'task' },
  })
  expect(codexResult(JSON.stringify({ state: 'ready', summary: '长'.repeat(401) }))).toMatchObject({ ok: false })
})

it('accepts a waiting report without a question and rejects progress as a final Codex report', () => {
  const waiting = { state: 'waiting', summary: 'Awaiting an external export' }
  expect(parseFinalReport(`Checkpoint saved.\n${JSON.stringify({ ...waiting, question: null })}`)).toEqual(waiting)
  expect(codexResult(JSON.stringify({ ...waiting, question: { text: 'Proceed?' } }))).toMatchObject({ ok: false })
  expect(codexResult(JSON.stringify({ state: 'progress', summary: 'Working' })))
    .toMatchObject({ ok: false, error: { code: 'invalid_report' } })
})

it.each([undefined, null, { text: '' }, { text: ' \t\n' }])('rejects a new blocked report with question %j', (question) => {
  expect(codexResult(JSON.stringify({ state: 'blocked', summary: 'Need a decision', question })))
    .toMatchObject({ ok: false, error: { code: 'invalid_report', category: 'task' } })
})

it('validates the complete planning contract and normalizes nullable fields', () => {
  const { question, next, body, ...normalized } = planningReport
  expect(codexResult(JSON.stringify(planningReport), undefined, 'plan'))
    .toMatchObject({ ok: true, report: normalized })
  const blocked = { ...planningReport, state: 'blocked', question: { text: 'Which API?', options: null } }
  expect(codexResult(JSON.stringify(blocked), undefined, 'plan'))
    .toMatchObject({ ok: true, report: { state: 'blocked', question: { text: 'Which API?' } } })
  expect(codexResult(JSON.stringify({ ...planningReport, state: 'failed' }), undefined, 'plan'))
    .toMatchObject({ ok: true, report: { state: 'failed' } })
  for (const invalid of [
    { ...planningReport, state: 'waiting' },
    { ...planningReport, state: 'blocked' },
    { ...planningReport, plan: undefined },
    { ...planningReport, plan: { ...planningReport.plan, risks: undefined } },
    { ...planningReport, plan: { ...planningReport.plan, extra: true } },
    { ...planningReport, tests: null },
    { ...planningReport, next: undefined },
  ]) {
    expect(codexResult(JSON.stringify(invalid), undefined, 'plan'))
      .toMatchObject({ ok: false, error: { code: 'invalid_report' } })
  }
})

async function fakeCodex(dir: string, source: string): Promise<void> {
  await writeFile(join(dir, 'codex'), `#!${process.execPath}
const argv = process.argv.slice(2)
if (argv[0] === '--version') { process.stdout.write('codex-cli test\\n'); process.exit(0) }
if (argv[0] === 'features' && argv[1] === 'list') {
  process.stdout.write('multi_agent deprecated true\\nmulti_agent_v2 stable false\\n')
  process.exit(0)
}
${source}`, { mode: 0o700 })
  vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`)
}

function spec(cwd: string, onEvent: (event: AgentEvent) => void, timeoutMs = 5_000): StartSpec {
  return { ticketId: 'id', mode: 'implement', cwd, prompt: 'Keep this\nexactly.', sandbox: 'workspace-write',
    timeoutMs, signal: new AbortController().signal, onEvent }
}

it.each([false, true])('enforces read-only and writes the strict plan schema (resume=%s)', async (resume) => {
  const dir = await tempDir('codex-plan')
  try {
    await fakeCodex(dir, `
      import assert from 'node:assert/strict'
      import fs from 'node:fs'
      const args = process.argv.slice(2)
      const option = (name) => args[args.indexOf(name) + 1]
      assert.ok(!args.includes('--approve-for-me'))
      assert.ok(args.includes('approval_policy="never"'))
      if (${resume}) {
        assert.deepEqual(args.slice(0, 3), ['exec', 'resume', 'plan-thread'])
        assert.ok(args.includes('sandbox_mode="read-only"'))
      } else {
        assert.equal(option('-s'), 'read-only')
      }
      const schema = JSON.parse(fs.readFileSync(option('--output-schema')))
      assert.equal(schema.additionalProperties, false)
      assert.deepEqual(schema.properties.state.enum, ['ready', 'blocked', 'failed'])
      assert.deepEqual(schema.required.sort(), ['body', 'next', 'plan', 'question', 'state', 'summary'])
      assert.equal(schema.properties.plan.additionalProperties, false)
      assert.deepEqual(schema.properties.plan.required.sort(), ['files', 'goal', 'risks', 'steps', 'verification'])
      const question = schema.properties.question.anyOf.find((entry) => entry.type === 'object')
      assert.equal(question.additionalProperties, false)
      assert.deepEqual(question.required.sort(), ['options', 'text'])
      assert.ok(question.properties.options.anyOf.some((entry) => entry.type === 'null'))
      assert.ok(schema.properties.question.anyOf.some((entry) => entry.type === 'null'))
      assert.ok(schema.properties.next.type.includes('null'))
      fs.readFileSync(0, 'utf8')
      fs.writeFileSync(option('-o'), ${JSON.stringify(JSON.stringify(planningReport))})
    `)
    const adapter = new CodexAdapter(join(dir, 'runs'))
    const planSpec = { ...spec(dir, () => {}), mode: 'plan' as const, autoReview: true }
    const handle = resume ? await adapter.resume(planSpec, 'plan-thread') : await adapter.start(planSpec)
    const result = await handle.done
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, report: { plan: planningReport.plan } })
    if (process.platform === 'linux') expect(handle.sandboxReceipt).toMatchObject({
      runtime: 'codex', tier: 'os-enforced-fs', enforcementLayer: 'native', version: 'codex-cli test',
      capabilities: { fsMode: 'read-only', gitMetadataPolicy: 'unverified' }, degraded: false,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('passes the prompt on stdin, prefers the final-message file and removes run files', async () => {
  const dir = await tempDir('codex')
  try {
    await fakeCodex(dir, `
      import fs from 'node:fs'
      const args = process.argv.slice(2)
      if (!['--disable', 'multi_agent', 'multi_agent_v2'].every((arg) => args.includes(arg))) process.exit(2)
      const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1]))
      if (args.at(-1) !== '-' || schema.additionalProperties !== false || process.env.DSH_FLEET_TEST_SECRET) process.exit(2)
      const input = fs.readFileSync(0, 'utf8')
      process.stdout.write(${JSON.stringify(ready)})
      fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ state: 'ready', summary: input }))
    `)
    vi.stubEnv('DSH_FLEET_TEST_SECRET', 'fake-secret')
    const events: AgentEvent[] = []
    const adapter = new CodexAdapter(join(dir, 'runs'))
    const handle = await adapter.start(spec(dir, (event) => events.push(event)))
    const result = await handle.done
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, report: { summary: 'Keep this\nexactly.' } })
    expect(handle.externalId).toBe('019ab834-2299-7862-89a6-949a2b6da68a')
    expect(events.map(({ type }) => type)).toEqual(['spawned', 'started', 'tool_call', 'message', 'usage'])
    expect(events[0]).toMatchObject({ pid: expect.any(Number), pidStart: expect.stringMatching(/^\d+$/) })
    expect(await readdir(join(dir, 'runs'))).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('emits progress from intermediate JSONL messages and returns waiting from the final-message file', async () => {
  const dir = await tempDir('codex-progress')
  try {
    await fakeCodex(dir, `
      import assert from 'node:assert/strict'
      import fs from 'node:fs'
      const args = process.argv.slice(2)
      const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1]))
      assert.ok(schema.properties.state.enum.includes('waiting'))
      assert.ok(!schema.properties.state.enum.includes('progress'))
      fs.readFileSync(0, 'utf8')
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-progress' }))
      for (const text of [JSON.stringify({ state: 'progress', summary: 'Checkpoint saved' }), '{"state":"progress"}',
        JSON.stringify({ state: 'ready', summary: 'Ignore this stream result' })]) {
        console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
      }
      fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ state: 'waiting', summary: 'Awaiting export', question: null }))
    `)
    const events: AgentEvent[] = []
    const handle = await new CodexAdapter(join(dir, 'runs')).start(spec(dir, (event) => events.push(event)))
    expect(await handle.done).toMatchObject({ ok: true, report: { state: 'waiting', summary: 'Awaiting export' } })
    expect(events.filter(({ type }) => type === 'progress')).toEqual([
      { type: 'progress', report: { state: 'progress', summary: 'Checkpoint saved' } },
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([
  { type: 'turn.failed', error: { message: "The 'fleet-fixture' model is not supported." } },
  { type: 'turn.failed', error: { code: 'unsupported_model', message: 'Request rejected' } },
  { type: 'error', code: 'model_not_found', message: 'Request rejected' },
])('classifies Codex model diagnostics as configuration errors (%j)', async (frame) => {
  const dir = await tempDir('codex-model')
  try {
    await fakeCodex(dir, `
      console.log(${JSON.stringify(JSON.stringify(frame))})
      process.exitCode = 1
    `)
    const handle = await new CodexAdapter(join(dir, 'runs')).start(spec(dir, () => {}))
    expect(await handle.done).toEqual({ ok: false, error: {
      code: 'model_unavailable', category: 'config', retryable: false,
      message: 'Codex 模型不可用，请检查 Fleet 的 Codex 模型配置及账号权限。',
    } })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('charges Codex thread snapshots once across resume, repeated events and final reports', async () => {
  const dir = await tempDir('codex-usage')
  const store = new TicketStore(join(dir, 'fleet.sqlite'))
  try {
    await fakeCodex(dir, `
      import fs from 'node:fs'
      const [thread_id, input_tokens, output_tokens, total_tokens] = JSON.parse(fs.readFileSync(0, 'utf8'))
      console.log(JSON.stringify({ type: 'thread.started', thread_id }))
      const usage = { input_tokens, output_tokens, total_tokens, cached_input_tokens: 1 }
      for (let i = 0; i < 2; i++) console.log(JSON.stringify({ type: 'turn.completed', usage }))
      fs.writeFileSync(argv[argv.indexOf('-o') + 1], JSON.stringify({ state: 'ready', summary: 'done' }))
    `)
    store.createTicket({ id: 'id', title: '', brief: '', kind: 'codex', repo: dir, cwd: dir, branch: 'test' })
    async function run(thread: string, input?: number, output?: number, total?: number) {
      const ticket = store.getTicket('id')!
      if (ticket.generation) store.appendInput(ticket.id, { requestId: String(ticket.generation), text: 'continue' })
      const runId = store.beginRun(store.getTicket('id')!, 'host')!
      const adapter = new CodexAdapter(join(dir, 'runs'), undefined, store)
      const request = { ...spec(dir, event => {
        if (event.type === 'started') store.updateRun(runId, { externalId: event.externalId })
        if (event.type === 'usage') store.recordUsage(runId, event)
      }), prompt: JSON.stringify([thread, input, output, total]) }
      const handle = await (ticket.externalId ? adapter.resume(request, ticket.externalId) : adapter.start(request))
      const result = await handle.done
      if (!result.ok || !result.usage) throw new Error('missing usage')
      const { inputTokens, outputTokens } = result.usage
      expect(store.usageByRun('id').at(-1)).toMatchObject({ inputTokens: inputTokens ?? null, outputTokens: outputTokens ?? null })
      store.recordUsage(runId, result.usage)
      store.finishRun(runId, 'ready', { state: 'ready', summary: 'done', usage: result.usage }, 'done')
      return result.usage
    }
    await run('thread', 107035, 1448)
    expect(await run('thread', 215557, 2788)).toMatchObject({ inputTokens: 108522, outputTokens: 1340 })
    expect(store.knownTokens('id')).toBe(218345)
    expect(store.costSummary('id')!.stages.builder.totalTokens).toBe(218345)
    store.recordUsage(store.getTicket('id')!.currentRunId!, { totalTokens: 25 }, 'notification', 1)
    expect(await run('thread', 215657, 2800, 218457)).toMatchObject({ inputTokens: 100, outputTokens: 12, totalTokens: 112 })
    expect(await run('thread', undefined, undefined, 218460)).toMatchObject({ totalTokens: 3 })
    const partial = await run('thread', 215700, 2810)
    expect(partial.totalTokens).toBe(50)
    expect(partial.inputTokens).toBeUndefined()
    expect(partial.outputTokens).toBeUndefined()
    expect(await run('replacement', 220000, 3000)).toMatchObject({ inputTokens: 220000, outputTokens: 3000 })
    expect(await run('replacement', 100, 2)).toMatchObject({ inputTokens: 100, outputTokens: 2 })
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('resumes the saved thread in the supplied cwd and recognizes a missing thread', async () => {
  const dir = await tempDir('codex-resume')
  const threadId = '019ab834-2299-7862-89a6-949a2b6da68a'
  try {
    await fakeCodex(dir, `
      import assert from 'node:assert/strict'
      import fs from 'node:fs'
      const args = process.argv.slice(2)
      const id = args[2]
      const after = args.slice(7)
      if (id === ${JSON.stringify(threadId)}) {
        assert.deepEqual(after.slice(6, 10), ['-c', 'model_reasoning_effort=ultra', '--model', 'ticket-codex'])
        after.splice(6, 4)
      }
      assert.deepEqual(args.slice(0, 3), ['exec', 'resume', id])
      assert.deepEqual(args.slice(3, 7), ['--disable', 'multi_agent', '--disable', 'multi_agent_v2'])
      assert.deepEqual(after, ['--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"',
        '-c', 'approval_policy="never"', '-o', after[7], '--output-schema', after[9], '-'])
      const last = after[7]
      const schema = after[9]
      assert.equal(process.cwd(), ${JSON.stringify(dir)})
      assert.equal(JSON.parse(fs.readFileSync(schema)).additionalProperties, false)
      const input = fs.readFileSync(0, 'utf8')
      if (id === 'list-turns') {
        console.error('list_turns is not supported yet (-32601)')
        process.exit(1)
      }
      if (id === 'broken-config') {
        console.error('Session storage not found: invalid configuration')
        process.exit(1)
      }
      if (id !== ${JSON.stringify(threadId)}) {
        console.error('No saved session found with ID ' + id)
        process.exit(1)
      }
      process.stdout.write(${JSON.stringify(ready)})
      fs.writeFileSync(last, JSON.stringify({ state: 'ready', summary: input }))
    `)
    const adapter = new CodexAdapter(join(dir, 'runs'))
    const handle = await adapter.resume({ ...spec(dir, () => {}), model: 'ticket-codex', effort: 'ultra' }, threadId)
    expect(await handle.done).toMatchObject({ ok: true, report: { summary: 'Keep this\nexactly.' } })
    expect(handle.externalId).toBe(threadId)
    const missing = await adapter.resume(spec(dir, () => {}), 'missing-id')
    expect(await missing.done).toMatchObject({ ok: false, error: { code: 'resume_unavailable', category: 'resume-unavailable', retryable: false } })
    const unsupported = await adapter.resume(spec(dir, () => {}), 'list-turns')
    expect(await unsupported.done).toMatchObject({ ok: false, error: { code: 'resume_unavailable', category: 'resume-unavailable', retryable: false } })
    const broken = await adapter.resume(spec(dir, () => {}), 'broken-config')
    expect(await broken.done).toEqual({ ok: false, error: {
      code: 'codex_error', message: 'Session storage not found: invalid configuration', retryable: false,
    } })
    expect(await readdir(join(dir, 'runs'))).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('cancels and times out a local stand-in process', async () => {
  const dir = await tempDir('codex-stop')
  try {
    await fakeCodex(dir, `
      process.on('SIGTERM', () => process.exit(0))
      process.stdout.write(${JSON.stringify(ready.split('\n')[0] + '\n')})
      setInterval(() => {}, 1000)
    `)
    const adapter = new CodexAdapter(join(dir, 'runs'))
    const started = Promise.withResolvers<void>()
    const handle = await adapter.start(spec(dir, () => started.resolve()))
    await Promise.race([started.promise, handle.done])
    await handle.cancel('test cancelled')
    expect(await handle.done).toEqual({ ok: false, error: { code: 'cancelled', message: 'test cancelled', retryable: false, category: 'cancelled' } })
    const timed = await adapter.start(spec(dir, () => {}, 100))
    expect(await timed.done).toMatchObject({ ok: false, error: { code: 'timeout', retryable: false, category: 'timeout', processStopped: true } })
    expect(await readdir(join(dir, 'runs'))).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 10_000)

it('reports idle_timeout with bounded stderr evidence when the scheduler aborts a stalled process', async () => {
  const dir = await tempDir('codex-idle')
  try {
    await fakeCodex(dir, `
      process.on('SIGTERM', () => process.exit(0))
      console.error('partial diagnostic from codex')
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'idle-thread' }))
      setInterval(() => {}, 1000)
    `)
    const started = Promise.withResolvers<void>()
    const controller = new AbortController()
    const handle = await new CodexAdapter(join(dir, 'runs')).start({ ...spec(dir, () => {}),
      signal: controller.signal, onEvent: (event) => { if (event.type === 'started') started.resolve() } })
    await started.promise
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort(new ProcessStop('idle_timeout', 'Idle timeout after 100 ms without progress'))
    await expect(handle.done).resolves.toMatchObject({ ok: false, error: {
      code: 'idle_timeout', category: 'timeout', processStopped: true,
      evidence: expect.stringContaining('partial diagnostic from codex'),
    } })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 10_000)
