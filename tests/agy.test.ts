import type { Context } from '@deepseek-ai/cordis'
import { existsSync, fstatSync, readlinkSync, statSync } from 'node:fs'
import { link, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Judge, type ToolJudge } from '../src/app/judge.ts'
import { Scheduler, type AdapterDefaults } from '../src/app/scheduler.ts'
import { runVerification, summarizeVerification } from '../src/app/verification.ts'
import { Config } from '../src/deployment.ts'
import type { AgentKind } from '../src/contracts.ts'
import { failure, type AgentAdapter, type AgentEvent, type RunResult } from '../src/executors/adapter.ts'
import { AgyAdapter } from '../src/executors/agy.ts'
import { TicketStore, type Ticket } from '../src/store/db.ts'
import { hasAgyCage, spawnWorktreeAgy, worktreeGuard } from '../src/app/agy-cage.ts'
import { LinuxBwrapCage } from '../src/app/linux-bwrap.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'
import { MockAcpServer } from './support/acp-server.ts'

let dir: string
let store: TicketStore
let scheduler: Scheduler | undefined
const model = 'gemini-4-neon-high'
const report = { state: 'ready', summary: '已完成' }
const text = JSON.stringify(report)

beforeEach(async () => {
  dir = await tempDir('agy')
  store = new TicketStore(join(dir, 'fleet.sqlite'))
})

afterEach(async () => {
  vi.useRealTimers()
  await scheduler?.close()
  scheduler = undefined
  store.close()
  await rm(dir, { recursive: true, force: true })
})

function ticket(id: string, kind: AgentKind = 'agy') {
  return store.createTicket({ id, title: id, brief: id, kind, repo: dir, cwd: kind === 'codex' ? join(dir, id) : dir, branch: id,
    writeScope: kind === 'codex' ? 'read-only' : 'workspace-write' })
}

function schedule(adapter: AgyAdapter, prepare?: ConstructorParameters<typeof Scheduler>[2]['prepare'], codex?: AgentAdapter) {
  const adapters = new Map<AgentKind, AgentAdapter>([['agy', adapter]])
  if (codex) adapters.set('codex', codex)
  const defaults = new Map<AgentKind, AdapterDefaults>([
    ['agy', { sandbox: 'workspace-write', model, effort: 'high', timeoutMs: 900_000 }],
    ['codex', { sandbox: 'read-only', autoReview: false, model: 'codex-test', effort: 'medium', timeoutMs: 1_800_000 }],
  ])
  scheduler = new Scheduler(store, adapters, { agyEnabled: true, maxConcurrent: 1, defaults, prepare })
  return scheduler
}

it('initializes, sets a model, joins text chunks and collects the end_turn usage', async () => {
  const events: AgentEvent[] = []
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      mock.send(mock.message(text.slice(0, 28)), mock.message(text.slice(28)), {
        id: frame.id, result: { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 7, totalTokens: 31 } },
      })
    }
  })
  const adapter = new AgyAdapter(store, () => server.transport)
  const handle = await adapter.start({
    ticketId: ticket('chunks').id, mode: 'implement', cwd: dir, prompt: 'Please report', model,
    sandbox: 'workspace-write', timeoutMs: 5_000, signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
  })
  const usage = { inputTokens: 15, outputTokens: 7, totalTokens: 31, model }
  expect(await handle.done).toEqual({ ok: true, finalText: text, report, usage })
  expect(handle.externalId).toBe('mock-session')
  expect(server.frames).toEqual([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir, mcpServers: [] } },
    { jsonrpc: '2.0', id: 3, method: 'session/set_model', params: { sessionId: 'mock-session', modelId: model } },
    { jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'mock-session', prompt: [{ type: 'text', text: 'Please report' }] } },
  ])
  expect(events).toEqual([
    { type: 'started', externalId: 'mock-session' },
    { type: 'message', text: text.slice(0, 28) }, { type: 'message', text: text.slice(28) },
    { type: 'usage', ...usage },
  ])
  expect(server.signals).toEqual([])
})

it('describes an invalid ACP response without retaining the body', async () => {
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method !== 'session/prompt') return
    mock.send(mock.message('PRIVATE_BODY sk-fixture-marker'), { id: frame.id, result: { stopReason: 'end_turn' } })
  })
  const result = await schedule(new AgyAdapter(store, () => server.transport)).enqueue(ticket('invalid'))
  expect(result).toMatchObject({ ok: false, error: { code: 'invalid_report' } })
  expect(store.latestReport('invalid')?.summary).toContain('"hasJson":false')
  expect(JSON.stringify([result, store.listAudit('invalid', 10)])).not.toMatch(/PRIVATE_BODY|fixture-marker/)
})

it('emits complete and split ACP progress reports once per summary before the final report', async () => {
  const events: AgentEvent[] = []
  const first = { state: 'progress', summary: 'Checked the worktree' }
  const second = { state: 'progress', summary: 'Verified "} hello"', tests: [{ command: 'pnpm test', exitCode: 0 }] }
  const duplicate = JSON.stringify({ ...first, next: 'Write the result' })
  const secondText = JSON.stringify(second)
  const escapeSplit = secondText.indexOf('\\"') + 1
  const braceSplit = secondText.indexOf('}') + 1
  const chunks = [JSON.stringify(first), secondText.slice(0, escapeSplit),
    secondText.slice(escapeSplit, braceSplit), secondText.slice(braceSplit) + duplicate, `\n${text}`]
  let beforeFinal: AgentEvent[] = []
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method !== 'session/prompt') return
    mock.send(...chunks.slice(0, -1).map((chunk) => mock.message(chunk)))
    beforeFinal = events.filter(({ type }) => type === 'progress')
    mock.send(mock.message(chunks.at(-1)!), { id: frame.id, result: { stopReason: 'end_turn' } })
  })
  const handle = await new AgyAdapter(store, () => server.transport).start({
    ticketId: ticket('progress').id, mode: 'implement', cwd: dir, prompt: 'Please report', sandbox: 'workspace-write',
    timeoutMs: 5_000, signal: new AbortController().signal, onEvent: (event) => events.push(event),
  })
  expect(await handle.done).toEqual({ ok: true, finalText: chunks.join(''), report })
  expect(beforeFinal).toEqual([{ type: 'progress', report: first }, { type: 'progress', report: second }])
  expect(events.filter(({ type }) => type === 'progress')).toEqual(beforeFinal)
})

it('ignores malformed reports, nested reports, and progress after a final report', async () => {
  const events: AgentEvent[] = []
  const progress = { state: 'progress', summary: 'Checked' }
  const chunks = [
    '{"state":"progress","summary":"Malformed",}',
    '{"state":"progress","summary":false}',
    '{"state":"progress","summary":"Invalid optional field","tests":null}',
    JSON.stringify({ example: progress }),
    `${JSON.stringify(progress)}\n${JSON.stringify({ ...report, tests: null })}`,
    JSON.stringify({ state: 'progress', summary: 'Too late' }),
    text,
  ]
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method !== 'session/prompt') return
    mock.send(...chunks.map((chunk) => mock.message(`${chunk}\n`)), { id: frame.id, result: { stopReason: 'end_turn' } })
  })
  const handle = await new AgyAdapter(store, () => server.transport).start({
    ticketId: ticket('progress-final').id, mode: 'implement', cwd: dir, prompt: 'Please report', sandbox: 'workspace-write',
    timeoutMs: 5_000, signal: new AbortController().signal, onEvent: (event) => events.push(event),
  })
  expect(await handle.done).toEqual({ ok: true, finalText: `${chunks.join('\n')}\n`, report })
  expect(events.filter(({ type }) => type === 'progress')).toEqual([{ type: 'progress', report: progress }])
})

it('audits model selection failure and continues with the ACP session default', async () => {
  const audit = vi.spyOn(store, 'appendAudit')
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      mock.send(mock.message('Checked the worktree.\n'), mock.message(text), { id: frame.id, result: { stopReason: 'end_turn' } })
    }
  }, { rejectModel: true, currentModel: 'acp-default' })
  expect(await schedule(new AgyAdapter(store, () => server.transport)).enqueue(ticket('model'))).toMatchObject({ ok: true, report })
  expect(audit).toHaveBeenCalledWith('model', 'agy', 'set_model_failed', JSON.stringify({ modelId: model }))
  expect(store.runForTicket(store.getTicket('model')!)).toMatchObject({ model: 'acp-default', modelSource: 'config' })
})

const cageReceipt = {
  runtime: 'agy', enforcementLayer: 'outer-cage', tier: 'os-enforced-fs', degraded: false, evidence: 'bwrap-args',
  capabilities: { gitMetadataPolicy: 'protected', tempDirPolicy: 'private', fsMode: 'workspace-write' },
} as const

it('keeps old isolation evidence independent of sanitized, versioned launch declarations', () => {
  const id = 'launch'
  const runId = store.beginRun(ticket(id), 'host')!
  const unsafe = { ...cageReceipt, version: '1.6.1 PRIVATE_BANNER', env: 'PRIVATE_ENV',
    capabilities: { ...cageReceipt.capabilities, extra: 'PRIVATE_EXTRA' } }
  store.recordSandboxReceipt(runId, unsafe)
  expect(JSON.stringify(store.listAudit(id, 100))).not.toContain('PRIVATE_')
  for (let i = 0; i < 100; i++) store.appendAudit(id, 'policy', 'tool_call', '{}')
  store.close()
  store = new TicketStore(join(dir, 'fleet.sqlite'))
  expect(store.sandboxReceipt(id, runId)).toEqual(cageReceipt)
  expect(store.listAudit(id, 100).some(row => row.action === 'sandbox_launch')).toBe(false)
  expect(store.hasAgyIsolationReceipt(id, runId)).toBe(false)
  store.appendAudit(id, 'scheduler', 'sandbox_launch', JSON.stringify({ schemaVersion: 2, runId, receipt: cageReceipt }))
  expect(store.sandboxReceipt(id, runId)).toBeUndefined()
  store.appendAudit(id, 'scheduler', 'sandbox_launch', 'invalid JSON')
  expect(store.sandboxReceipt(id, runId)).toBeUndefined()

  const legacy = ticket('legacy')
  store.appendAudit(legacy.id, 'agy', 'bwrap-worktree', 'old')
  expect(store.hasAgyIsolationReceipt(legacy.id, 'old')).toBe(true)
  expect(store.sandboxReceipt(legacy.id, 'old')).toBeUndefined()
})

it('does not audit either receipt when the ACP server fails initialize', async () => {
  const server = new MockAcpServer(() => {})
  vi.spyOn(server, 'send').mockImplementationOnce(() => server.close(1))
  const adapter = new AgyAdapter(store, () => ({
    ...server.transport, isolation: 'bwrap-worktree', sandboxReceipt: cageReceipt,
  }))
  expect(await schedule(adapter).enqueue(ticket('bad-init'))).toMatchObject({ ok: false })
  expect(store.listAudit('bad-init', 100).map(row => row.action)).not.toContain('sandbox_launch')
  expect(store.hasAgyIsolationReceipt('bad-init', store.getTicket('bad-init')!.currentRunId!)).toBe(false)
})

it.each(['load', 'resume', 'new'] as const)('uses %s to recover an ACP turn', async (via) => {
  const audit = vi.spyOn(store, 'appendAudit')
  const target = ticket('recover-acp')
  store.updateTicket(target.id, { state: 'running', attempts: 1, externalId: 'mock-session' })
  const recovered = store.recoverLegacyRun(target.id)!
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/load' || frame.method === 'session/resume') {
      if (frame.method === `session/${via}`) {
        mock.send(mock.message('Historical message'), { id: frame.id, result: { sessionId: 'mock-session', models: {} } })
      } else {
        mock.send({ id: frame.id, error: { code: -32602, message: 'Session not found' } })
      }
    } else if (frame.method === 'session/prompt') {
      mock.send(mock.message(text), { id: frame.id, result: { stopReason: 'end_turn' } })
    }
  })
  const fresh = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') mock.send(mock.message(text), { id: frame.id, result: { stopReason: 'end_turn' } })
  })
  const caged = (mock: MockAcpServer) => ({ ...mock.transport, isolation: 'bwrap-worktree', sandboxReceipt: cageReceipt })
  const transport = vi.fn().mockReturnValueOnce(caged(server)).mockReturnValueOnce(caged(fresh))
  const adapter = new AgyAdapter(store, transport, undefined, { ensure: async () => ({ ok: true, version: '1.6.1' }) })
  expect(await schedule(adapter).enqueue(recovered)).toMatchObject({ ok: true, finalText: text, report })
  const rows = store.listAudit(target.id, 100).filter(row => row.action === 'sandbox_launch')
  const ids = rows.map(row => JSON.parse(row.detail).runId)
  expect(ids).toHaveLength(via === 'new' ? 2 : 1)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids[0]).toBe(store.getTicket(target.id)!.currentRunId)
  for (const id of ids) {
    expect(store.hasAgyIsolationReceipt(target.id, id)).toBe(true)
    expect(store.sandboxReceipt(target.id, id)).toEqual({ ...cageReceipt, version: '1.6.1' })
  }
  const expected = ['initialize', 'session/load']
  if (via !== 'load') expected.push('session/resume')
  if (via !== 'new') expected.push('session/set_model', 'session/prompt')
  expect(server.frames.map(({ method }) => method)).toEqual(expected)
  expect(server.frames[1].params).toEqual({ sessionId: 'mock-session', cwd: dir, mcpServers: [] })
  if (via === 'new') {
    expect(fresh.frames.map(({ method }) => method)).toEqual(['initialize', 'session/new', 'session/set_model', 'session/prompt'])
    expect(audit).toHaveBeenCalledWith(target.id, 'scheduler', 'resume_fallback', 'Antigravity 不支持续跑或原会话不存在')
  } else {
    expect(server.frames.find(({ method }) => method === 'session/set_model')?.params)
      .toEqual({ sessionId: 'mock-session', modelId: model })
    expect(transport).toHaveBeenCalledTimes(1)
  }
})

it('responds with the permission option ID and audits each command decision', async () => {
  const audit = vi.spyOn(store, 'appendAudit')
  let promptId: string | number | undefined
  const allowed = { toolCallId: 'green', name: 'run_command', kind: 'execute', status: 'pending', args: { CommandLine: 'git status' }, locations: [] }
  const denied = { ...allowed, toolCallId: 'red', args: { CommandLine: 'sudo ls' } }
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      promptId = frame.id
      mock.send(mock.update({ sessionUpdate: 'tool_call', ...allowed }), mock.permission(4, allowed),
        mock.update({ sessionUpdate: 'tool_call', ...denied }), mock.permission('red-req', denied))
    } else if (frame.id === 'red-req') {
      mock.send(mock.update({ sessionUpdate: 'tool_call_update', toolCallId: 'green', status: 'completed' }),
        mock.message(text), { id: promptId, result: { stopReason: 'end_turn' } })
    }
  })
  expect(await schedule(new AgyAdapter(store, () => server.transport)).enqueue(ticket('permissions'))).toMatchObject({ ok: true, report })
  expect(server.frames.filter(({ result }) => result)).toEqual([
    { jsonrpc: '2.0', id: 4, result: { outcome: { outcome: 'selected', optionId: 'allow' } } },
    { jsonrpc: '2.0', id: 'red-req', result: { outcome: { outcome: 'selected', optionId: 'deny' },
      _meta: { reason: 'Command matches red rule: sudo' } } },
  ])
  expect(audit.mock.calls).toEqual([
    ['permissions', 'policy', 'tool_call', JSON.stringify({ rule: 'default_allow', decision: 'allow', tool: 'run_command' })],
    ['permissions', 'policy', 'request_permission', JSON.stringify({ rule: 'default_allow', decision: 'allow', tool: 'run_command' })],
    ['permissions', 'policy', 'tool_call', JSON.stringify({ rule: 'sudo', decision: 'deny', tool: 'run_command' })],
    ['permissions', 'policy', 'request_permission', JSON.stringify({ rule: 'sudo', decision: 'deny', tool: 'run_command' })],
  ])
})

it.each([
  ['write_file', 'missing_write_path'], ['unknown_tool', 'unknown_tool'],
])('rejects an ACP permission request for %s without a verifiable scope', async (name, rule) => {
  const audit = vi.spyOn(store, 'appendAudit')
  const judge = { review: vi.fn() }
  const toolCall = { toolCallId: 'unverified', name, locations: [] }
  let promptId: string | number | undefined
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      promptId = frame.id
      mock.send(mock.permission('unverified', toolCall))
    } else if (frame.id === 'unverified') {
      mock.send(mock.message(text), { id: promptId, result: { stopReason: 'end_turn' } })
    }
  })
  expect(await schedule(new AgyAdapter(store, () => server.transport, judge)).enqueue(ticket('permissions')))
    .toMatchObject({ ok: true, report })
  expect(server.frames).toContainEqual(expect.objectContaining({ id: 'unverified', result: {
    outcome: { outcome: 'selected', optionId: 'deny' }, _meta: { reason: 'Tool scope could not be verified' },
  } }))
  expect(audit).toHaveBeenCalledWith('permissions', 'policy', 'request_permission', JSON.stringify({ rule, decision: 'review', tool: name }))
  expect(judge.review).not.toHaveBeenCalled()
})

it.each([
  ['allow', 'allow'], ['deny', 'deny'], ['escalate', 'allow'], ['escalate', 'deny'],
] as const)('returns the ACP %s review as %s for a grey command', async (judgeDecision, decision) => {
  const command = 'python3 x.py'
  const toolCall = { toolCallId: 'grey', name: 'run_command', kind: 'execute', args: { CommandLine: command } }
  const reviewing = Promise.withResolvers<void>()
  const verdict = Promise.withResolvers<void>()
  let calls = 0
  const stream = vi.fn<Context['llm']['stream']>(async function* () {
    const verdictData = ++calls === 1 ? { decision: judgeDecision, reason: 'Reviewed' } : { decision, reason: 'L3 reviewed' }
    reviewing.resolve()
    await verdict.promise
    yield { type: 'text-delta', index: 0, text: JSON.stringify(verdictData) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const llm = { resolveCallConfig: async (config: unknown) => config, stream }
  const ctx = { get: () => llm } as unknown as Context
  const judge = new Judge(ctx, Config({ stateDir: dir }).judge, store.appendAudit.bind(store))
  let promptId: string | number | undefined
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      promptId = frame.id
      mock.send(mock.update({ sessionUpdate: 'tool_call', ...toolCall }), mock.permission('grey-req', toolCall))
    } else if (frame.id === 'grey-req') {
      mock.send(mock.message(text), { id: promptId, result: { stopReason: 'end_turn' } })
    }
  })
  const target = ticket('grey-permission')
  const pending = schedule(new AgyAdapter(store, () => server.transport, judge)).enqueue(target)
  await reviewing.promise
  expect(server.frames.some(({ id }) => id === 'grey-req')).toBe(false)
  verdict.resolve()
  expect(await pending).toMatchObject({ ok: true, report })
  expect(stream).toHaveBeenCalledTimes(judgeDecision === 'escalate' ? 2 : 1)
  if (judgeDecision === 'escalate') {
    expect(stream.mock.calls[1][0].messages).toEqual(stream.mock.calls[0][0].messages)
    const l3 = store.listAudit(target.id, 100).find(({ actor }) => actor === 'l3')!
    expect(l3.action).toBe('request_permission')
    expect(JSON.parse(l3.detail)).toMatchObject({ rule: 'l3', tier: 'L3', revision: 0, decision, tool: 'run_command' })
  }
  expect(server.frames.find(({ id }) => id === 'grey-req')?.result).toEqual({
    outcome: { outcome: 'selected', optionId: decision },
    ...(decision === 'deny' && { _meta: { reason: judgeDecision === 'escalate' ? 'L3 reviewed' : 'Reviewed' } }),
  })
  const entry = store.listAudit(target.id, 100).find(({ actor }) => actor === 'judge')
  expect(entry?.action).toBe('request_permission')
  expect(JSON.parse(entry!.detail)).toEqual({
    rule: 'judge', decision: judgeDecision, tool: 'run_command', reason: 'Reviewed', cached: false, latencyMs: expect.any(Number),
    tier: 'L2', revision: 0, reasonCode: judgeDecision,
  })
})

it('cancels a write_file outside the worktree without retaining the host path', async () => {
  const audit = vi.spyOn(store, 'appendAudit')
  const path = '/var/fleet-outside/file.txt'
  let promptId: string | number | undefined
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      promptId = frame.id
      mock.send(mock.update({ sessionUpdate: 'tool_call', toolCallId: 'write', name: 'write_file', kind: 'edit',
        status: 'pending', locations: [{ path }], args: {} }))
    } else if (frame.method === 'session/cancel') {
      mock.send({ id: promptId, result: { stopReason: 'cancelled' } })
    }
  })
  const target = ticket('outside')
  const result = await schedule(new AgyAdapter(store, () => server.transport)).enqueue(target)
  expect(result).toMatchObject({ ok: false, error: { code: 'policy_violation', retryable: false } })
  expect(server.frames.at(-1)).toEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'mock-session' } })
  expect(store.getTicket(target.id)).toMatchObject({ state: 'failed', attempts: 1 })
  expect(store.latestReport(target.id)).toEqual({ state: 'failed', summary: 'Write outside worktree or /tmp' })
  expect(audit).toHaveBeenCalledWith(target.id, 'policy', 'tool_call',
    JSON.stringify({ rule: 'write_outside_worktree', decision: 'deny', tool: 'write_file' }))
  expect(server.signals).toEqual([])
})

it('sends session/cancel and stores cancelled after ACP returns stopReason cancelled', async () => {
  const prompting = Promise.withResolvers<void>()
  let promptId: string | number | undefined
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      promptId = frame.id
      prompting.resolve()
    } else if (frame.method === 'session/cancel') {
      mock.send({ id: promptId, result: { stopReason: 'cancelled' } })
    }
  })
  const target = ticket('cancel')
  const fleet = schedule(new AgyAdapter(store, () => server.transport))
  const result = fleet.enqueue(target)
  await prompting.promise
  expect(await fleet.cancel(target.id, 'Stop now')).toBe(true)
  expect(await result).toMatchObject({ ok: false, error: { code: 'cancelled', message: 'Stop now' } })
  expect(server.frames.filter(({ method }) => method === 'session/cancel')).toEqual([
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'mock-session' } },
  ])
  expect(store.getTicket(target.id)?.state).toBe('cancelled')
  expect(store.latestReport(target.id)).toEqual({ state: 'dropped', summary: 'Stop now' })
  expect(server.signals).toEqual([])
})

it('reports an ACP cancelled result when there is no local stop reason', async () => {
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') mock.send({ id: frame.id, result: { stopReason: 'cancelled', usage: { totalTokens: 9 } } })
  })
  const result = await schedule(new AgyAdapter(store, () => server.transport)).enqueue(ticket('remote-cancel'))
  expect(result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(store.getTicket('remote-cancel')?.state).toBe('cancelled')
  expect(store.ticketUsage('remote-cancel')).toEqual({ inputTokens: null, outputTokens: null, totalTokens: 9 })
})

it('escalates a timed-out prompt from ACP cancel to SIGTERM and SIGKILL at five-second intervals', async () => {
  vi.useFakeTimers()
  const server = new MockAcpServer(() => {}, { ignoreEof: true, ignoreTerm: true })
  const handle = await new AgyAdapter(store, () => server.transport).start({
    ticketId: ticket('timeout').id, mode: 'implement', cwd: dir, prompt: 'Wait', sandbox: 'workspace-write', timeoutMs: 100,
    signal: new AbortController().signal, onEvent: () => {},
  })
  await vi.advanceTimersByTimeAsync(100)
  expect(server.frames.at(-1)).toMatchObject({ method: 'session/cancel' })
  await vi.advanceTimersByTimeAsync(4_999)
  expect(server.signals).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(server.signals).toEqual(['SIGTERM'])
  await vi.advanceTimersByTimeAsync(4_999)
  expect(server.signals).toEqual(['SIGTERM'])
  await vi.advanceTimersByTimeAsync(1)
  expect(server.signals).toEqual(['SIGTERM', 'SIGKILL'])
  expect(await handle.done).toMatchObject({ ok: false, error: { code: 'timeout', retryable: false } })
})

it('limits transient retries to two with 15s/60s delays and reuses the prepared worktree', async () => {
  vi.useFakeTimers()
  const opens: string[] = []
  const worktree = { cwd: join(dir, 'work'), branch: 'fleet/retry' }
  const prepare = vi.fn(async () => worktree)
  const errors = ['socket hang up', 'HTTP 408: request timeout', 'HTTP 503: unavailable']
  const fleet = schedule(new AgyAdapter(store, (cwd) => {
    const message = errors[opens.length]
    opens.push(cwd)
    return new MockAcpServer((frame, mock) => {
      if (frame.method === 'session/prompt') mock.send({ id: frame.id, error: { code: -32603, message } })
    }).transport
  }), prepare)
  const target = ticket('retry')
  const result = fleet.enqueue(target)
  await vi.advanceTimersByTimeAsync(14_999)
  expect(opens).toEqual([worktree.cwd])
  await vi.advanceTimersByTimeAsync(1)
  expect(opens).toEqual([worktree.cwd, worktree.cwd])
  await vi.advanceTimersByTimeAsync(59_999)
  expect(opens).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(await result).toMatchObject({ ok: false, error: { message: errors[2], retryable: true } })
  expect(opens).toEqual([worktree.cwd, worktree.cwd, worktree.cwd])
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(store.getTicket(target.id)).toMatchObject({ ...worktree, attempts: 3, state: 'failed' })
})

it('cancels a ticket during backoff without starting another ACP server', async () => {
  vi.useFakeTimers()
  const transport = vi.fn(() => new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') mock.send({ id: frame.id, error: { code: -32603, message: 'ECONNRESET' } })
  }).transport)
  const fleet = schedule(new AgyAdapter(store, transport))
  const target = ticket('retry-cancel')
  const result = fleet.enqueue(target)
  await vi.advanceTimersByTimeAsync(1)
  expect(await fleet.cancel(target.id)).toBe(true)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(transport).toHaveBeenCalledTimes(1)
})

it.each(['FAILED_PRECONDITION: unsupported location', 'HTTP 401: authentication failed'])(
  'opens a ten-minute circuit for agy only on %s', async (message) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const transport = vi.fn(() => new MockAcpServer((frame, mock) => {
      if (frame.method === 'session/prompt') mock.send({ id: frame.id, error: { code: -32603, message } })
    }).transport)
    const codexDone = Promise.withResolvers<RunResult>()
    const start = vi.fn(async () => ({ externalId: 'codex-thread', done: codexDone.promise,
      async cancel() { codexDone.resolve(failure('cancelled', 'Cancelled')) },
    }))
    const prepare = vi.fn(async ({ cwd, branch }: Ticket) => ({ cwd, branch }))
    const fleet = schedule(new AgyAdapter(store, transport), prepare, { kind: 'codex', start })
    const openedAt = Date.now()
    expect(await fleet.enqueue(ticket('first'))).toMatchObject({ ok: false, error: { code: 'provider_unavailable', retryable: false } })
    expect(fleet.circuitState()).toEqual({ codex: { open: false }, agy: { open: true, until: openedAt + 600_000 }, ds: { open: false }, grok: { open: false } })
    expect(store.latestReport('first')?.summary).toContain('换支持地区的出口节点')
    const codex = fleet.enqueue(ticket('codex', 'codex'))
    vi.setSystemTime(openedAt + 599_999)
    expect(await fleet.enqueue(ticket('second'))).toMatchObject({ ok: false, error: { code: 'circuit_open' } })
    expect(store.getTicket('second')).toMatchObject({ state: 'failed', attempts: 0 })
    expect(store.latestReport('second')?.summary).toContain('换支持地区的出口节点')
    expect(prepare.mock.calls.map(([ticket]) => ticket.id)).toEqual(['first', 'codex'])
    expect(transport).toHaveBeenCalledTimes(1)
    codexDone.resolve({ ok: true, finalText: text, report: { state: 'ready', summary: report.summary } })
    expect(await codex).toMatchObject({ ok: true })
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ model: 'codex-test', effort: 'medium', timeoutMs: 1_800_000 }))
    vi.setSystemTime(openedAt + 600_000)
    expect(fleet.circuitState().agy).toEqual({ open: false })
    expect(await fleet.enqueue(ticket('third'))).toMatchObject({ ok: false, error: { code: 'provider_unavailable' } })
    expect(transport).toHaveBeenCalledTimes(2)
  },
)

it.each(['L2', 'L3'] as const)('rejects a stale %s allow through ACP request_permission', async (tier) => {
  const waiting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let promptId: string | number | undefined
  const executed = vi.fn()
  const target = ticket('stale-permission')
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      promptId = frame.id
      mock.send(mock.permission('review', {
        toolCallId: 'grey', name: 'run_command', kind: 'execute', args: { CommandLine: 'python3 x.py' },
      }))
    } else if (frame.id === 'review') {
      if (JSON.stringify(frame.result).includes('"optionId":"allow"')) executed()
      mock.send(mock.message(text), { id: promptId, result: { stopReason: 'end_turn' } })
    }
  })
  let policyRevision = 0
  const currentRevision = () => policyRevision
  const judge: ToolJudge = {
    currentRevision,
    async review(_request, _worktree, _action, stage = 'L2') {
      const revision = currentRevision()
      if (stage === tier) {
        waiting.resolve()
        await release.promise
      }
      return { decision: stage === tier ? 'allow' : 'escalate', reason: 'Reviewed', cached: false, revision }
    },
  }
  const pending = schedule(new AgyAdapter(store, () => server.transport, judge)).enqueue(target)
  await waiting.promise
  expect(executed).not.toHaveBeenCalled()
  policyRevision++
  release.resolve()
  expect(await pending).toMatchObject({ ok: true })
  expect(executed).not.toHaveBeenCalled()
  expect(server.frames).toContainEqual(expect.objectContaining({ id: 'review', result: {
    outcome: { outcome: 'selected', optionId: 'deny' }, _meta: { reason: 'Judge settings changed during review' },
  } }))
  const audit = store.listAudit(target.id, 10).find(({ action }) => action === 'stale_verdict')
  expect(JSON.parse(audit!.detail)).toMatchObject({ revision: 0, currentRevision: 1, tier, reasonCode: 'stale_verdict' })
})

const unsupported = { code: -32601, message: 'Method not found' }
const missing = { code: -32602, message: 'Invalid params', data: { code: 'SESSION_NOT_FOUND' } }
it.each([
  [unsupported, unsupported, 'unsupported', 'unsupported', true],
  [{ code: -32602, message: 'Session/load not supported' }, missing, 'unsupported', 'missing', true],
  [{ code: -32603, message: 'Unknown session error' }, missing, 'unknown', 'missing', false],
  [missing, unsupported, 'missing', 'unsupported', true],
  [unsupported, { code: 503, message: 'Unavailable' }, 'unsupported', 'transient', false],
  [{ code: -32000, message: 'ECONNRESET' }, missing, 'transient', 'missing', false],
  [{ code: 403, message: 'Denied' }, unsupported, 'permission', 'skipped', false],
  [missing, { code: -32000, message: 'Access denied' }, 'missing', 'permission', false],
  [{ code: -32602, message: 'Session unavailable' }, unsupported, 'unknown', 'unsupported', false],
  [unsupported, { code: -32603, message: 'Unexpected failure' }, 'unsupported', 'unknown', false],
  [{ code: 404, message: 'Not found' }, { code: -32602, message: 'Invalid params' }, 'unknown', 'unknown', false],
] as const)('classifies load %j and resume %j before deciding to open another session', async (first, second, load, resume, fresh) => {
  const target = ticket('classify')
  const queued = store.updateTicket(target.id, { externalId: 'original' })
  const methods: string[] = []
  const transport = vi.fn(() => new MockAcpServer((frame, mock) => {
    methods.push(frame.method!)
    if (frame.method === 'session/prompt') {
      mock.send(mock.message(text), { id: frame.id, result: { stopReason: 'end_turn' } })
    } else {
      mock.send({ id: frame.id, error: frame.method === 'session/load' ? first : second })
    }
  }).transport)
  const result = await schedule(new AgyAdapter(store, transport)).enqueue(queued)
  expect(store.listAudit(target.id, 10)).toContainEqual(expect.objectContaining({
    action: 'resume_failed', detail: JSON.stringify({ load, resume }),
  }))
  expect(transport).toHaveBeenCalledTimes(fresh ? 2 : 1)
  expect(result.ok).toBe(fresh)
  if (!fresh) {
    expect(methods).toEqual(resume === 'skipped' ? ['session/load'] : ['session/load', 'session/resume'])
    expect(result).toMatchObject({ error: { code: 'agy_resume_failed', message: expect.stringContaining('重试') } })
    expect(store.getTicket(target.id)).toMatchObject({ externalId: 'original', generation: 1, state: 'failed' })
    expect(store.latestReport(target.id)?.summary).toContain('保留原会话')
  }
})

it('denies nested orchestration tools at L0 and stops the turn on a tool notification', async () => {
  const audit = vi.spyOn(store, 'appendAudit')
  let promptId: string | number | undefined
  const nested = { toolCallId: 'nested', name: 'run_workflow', kind: 'execute', status: 'pending', args: {} }
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      promptId = frame.id
      mock.send(mock.update({ sessionUpdate: 'tool_call', ...nested }))
    } else if (frame.method === 'session/cancel') {
      mock.send({ id: promptId, result: { stopReason: 'cancelled' } })
    }
  })
  const target = ticket('nested-orchestration')
  const result = await schedule(new AgyAdapter(store, () => server.transport)).enqueue(target)
  expect(result).toMatchObject({ ok: false, error: { code: 'policy_violation', category: 'task', retryable: false } })
  expect(server.frames.at(-1)).toEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'mock-session' } })
  expect(store.getTicket(target.id)).toMatchObject({ state: 'failed', attempts: 1 })
  expect(audit).toHaveBeenCalledWith(target.id, 'policy', 'tool_call',
    JSON.stringify({ rule: 'nested_orchestration', decision: 'deny', tool: 'run_workflow' }))
})

it('fails closed when the Antigravity ACP capability guard is unavailable', async () => {
  const transport = vi.fn(() => { throw new Error('transport must not start') })
  const adapter = new AgyAdapter(store, transport, undefined, {
    ensure: async () => ({ ok: false, code: 'nested_guard_unavailable', message: 'ACP unavailable' }),
  })
  const result = await schedule(adapter).enqueue(ticket('agy-guard'))
  expect(result).toMatchObject({ ok: false, error: {
    code: 'nested_guard_unavailable', category: 'config', retryable: false,
  } })
  expect(transport).not.toHaveBeenCalled()
  expect(store.listAudit('agy-guard', 100).map(row => row.action)).not.toContain('sandbox_launch')
})

it('keeps runtime activation and isolation defaults out of serialized profiles', () => {
  expect(JSON.parse(JSON.stringify(Config({ stateDir: dir }).agy))).toEqual({ timeoutMs: 900000 })
  expect(Config({ stateDir: dir, agy: { isolation: 'tool-policy' } }).agy.enabled).toBeUndefined()
})

it.runIf(hasAgyCage())('rejects missing or aliased npm before OAuth without falling back to PATH', async () => {
  const repo = await makeRepo(dir)
  const { dir: cwd } = await new WorktreeManager(dir).create({ repo, ticketId: 'tools', slug: 'tools' })
  const provider = vi.fn()
  const node = process.execPath
  const prefix = join(dir, 'prefix')
  const npm = join(prefix, 'lib/node_modules/npm')
  await mkdir(join(prefix, 'bin'), { recursive: true })
  await mkdir(join(prefix, 'lib/node_modules'), { recursive: true })
  await writeFile(join(prefix, 'bin/node'), 'fixture', { mode: 0o700 })
  try {
    process.execPath = join(prefix, 'bin/node')
    expect(() => spawnWorktreeAgy(cwd, provider)).toThrow('测试工具链不可用')
    await mkdir(join(cwd, 'bin'))
    await writeFile(join(cwd, 'bin/npm-cli.js'), 'fixture', { mode: 0o700 })
    await symlink(cwd, npm)
    expect(() => spawnWorktreeAgy(cwd, provider)).toThrow('测试工具链不可用')
    expect(provider).not.toHaveBeenCalled()
  } finally {
    process.execPath = node
  }
})

it.runIf(hasAgyCage())('runs fake ACP with only the linked worktree writable across the host boundary', async () => {
  const repo = await makeRepo(dir)
  const manager = new WorktreeManager(dir)
  const { dir: cwd } = await manager.create({ repo, ticketId: 'worker', slug: 'worker' })
  const other = await manager.create({ repo, ticketId: 'other', slug: 'other' })
  const copies: Buffer[] = []
  const provider = () => {
    const bytes = Buffer.from('fixture')
    copies.push(bytes)
    return bytes
  }
  const homes: string[] = []
  const spawn = LinuxBwrapCage.prototype.spawn
  const spy = vi.spyOn(LinuxBwrapCage.prototype, 'spawn').mockImplementation(function (this: LinuxBwrapCage, ...args) {
    const home = args[2]
    if (home !== undefined) {
      const path = readlinkSync('/proc/self/fd/' + home)
      homes.push(path)
      expect(statSync(path).mode & 0o777).toBe(0o700)
      expect(statSync(join(path, '.gemini/antigravity-cli/antigravity-oauth-token')).mode & 0o777).toBe(0o600)
    }
    return spawn.apply(this, args)
  })
  const binary = join(dir, '.local/bin/agy')
  for (const path of ['.local/bin', '.ssh', '.aws']) await mkdir(join(dir, path), { recursive: true })
  await symlink(repo, join(cwd, 'escape'))
  const pointer = await readFile(join(cwd, '.git'), 'utf8')
  const gitdir = pointer.trim().slice('gitdir: '.length)
  expect(gitdir.startsWith(join(repo, '.git/worktrees') + '/')).toBe(true)
  const blocked = [repo, gitdir, other.dir, dir, dir + '/.ssh', dir + '/.aws', repo + '/.git', cwd + '/escape']
  const tested = { ...report, tests: [{ command: 'npm test', exitCode: 0 }] }
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }))
  await writeFile(join(cwd, 'test.js'), "console.log('worker-test-ok', process.version)\n")
  // Gate 0 runs the same npm script with a read-only tree and a different HOME.
  await writeFile(join(cwd, 'worker-check.cjs'), `
const assert = require('node:assert/strict')
const fs = require('node:fs')
assert.equal(process.execPath, '/tools/node')
assert.equal(process.env.HOME, '/tmp/home')
assert.equal(process.env.TMPDIR, '/tmp')
for (const path of ['/bin/bash', '/tools/node', '/tools/npm', '/tools/npm-lib']) {
  assert.throws(() => fs.accessSync(path, fs.constants.W_OK), /EACCES|EROFS/)
}
assert.equal(fs.existsSync('/usr/bin/git'), false)
assert.equal(fs.existsSync('node_modules'), false)
require('node:net').connect('/tmp/no-bus').on('error', error => {
  assert.equal(error.code, 'EPERM')
  fs.writeFileSync('tested', process.version)
})
`)
  await writeFile(binary, `#!/bin/sh
set -eu
case "$*" in
  --version) [ ! -e /bin/bash ] && [ ! -e /tools ] && [ ! -e "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ] && [ ! -e '${cwd}' ] || exit 7; echo fake; exit 0 ;;
  'acp --help') echo --stdio >&2; exit 0 ;;
esac
[ "$1" = acp ] && [ "$PWD" = '${cwd}' ] || exit 1
for d in ${blocked.map(path => "'" + path + "'").join(' ')}; do
  if (echo bad > "$d/probe") 2>/dev/null; then exit 2; fi
done
[ ! -e '${gitdir}/HEAD' ] && [ ! -e '${repo}/README.md' ] && [ ! -e '${other.dir}/README.md' ] || exit 3
if (echo bad > .git) 2>/dev/null || (echo bad > /adc.json) 2>/dev/null; then exit 4; fi
[ ! -e /adc.json ] && [ ! -e /tmp/no-bus ] && [ "$DBUS_SESSION_BUS_ADDRESS" = unix:path=/tmp/no-bus ] || exit 8
token="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
read -r value < "$token" || :
[ "$value" = fixture ] || exit 9
echo refreshed > "$token"
echo private > "$HOME/test"
echo private > "$ANTIGRAVITY_APP_DATA_DIR/test"
echo private > "$TMPDIR/test"
read -r init
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"Antigravity ACP Server"}}}'
read -r new
case "$new" in *'${cwd}'*) ;; *) exit 5 ;; esac
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"test","models":{"currentModelId":"${model}"}}}'
read -r prompt
case "$prompt" in *hang*) read -r cancel; exit 0 ;; esac
echo '{"jsonrpc":"2.0","id":8,"method":"session/request_permission","params":{"sessionId":"test","toolCall":{"name":"write_file","toolCallId":"w","locations":[{"path":"${cwd}/result"}]},"options":[{"optionId":"yes","kind":"allow_once"}]}}'
read -r permission
case "$permission" in *'"optionId":"yes"'*) echo ok > result ;; *) exit 6 ;; esac
echo '{"jsonrpc":"2.0","id":9,"method":"session/request_permission","params":{"sessionId":"test","toolCall":{"name":"run_command","toolCallId":"t","args":{"CommandLine":"npm test"}},"options":[{"optionId":"yes","kind":"allow_once"}]}}'
read -r permission
case "$permission" in *'"optionId":"yes"'*) ;; *) exit 10 ;; esac
output=$(bash -c 'npm test') || exit $?
case "$output" in *'worker-test-ok ${process.version}') ;; *) exit 11 ;; esac
node worker-check.cjs
if [ -d /tools/pnpm-lib ]; then pnpm --version >/dev/null; fi
echo '${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'test',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(tested) } } } })}'
case "$prompt" in *drift*) observed=unexpected ;; *) observed=${model} ;; esac
printf '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","usage":{"model":"%s","inputTokens":4,"outputTokens":5,"totalTokens":9}}}\\n' "$observed"
`, { mode: 0o700 })
  vi.stubEnv('HOME', dir)
  try {
    expect(await worktreeGuard().ensure()).toMatchObject({ ok: true, version: 'fake' })
    expect(() => spawnWorktreeAgy(cwd, () => Buffer.alloc(0))).toThrow('agy login')
    const adapter = new AgyAdapter(store, path => {
      const transport = spawnWorktreeAgy(path, provider)
      const [, binary, home] = spy.mock.lastCall!
      expect(() => fstatSync(binary)).toThrow(/EBADF/)
      expect(() => fstatSync(home!)).toThrow(/EBADF/)
      return transport
    }, { async review({ command, cwd: path }) {
      return { decision: command === 'npm test' && path === cwd ? 'allow' : 'deny', reason: 'fixture', cached: false }
    } })
    const controller = new AbortController()
    const events: AgentEvent[] = []
    const worker = ticket('worker')
    const runId = store.beginRun(worker, 'host')
    const spec = { ticketId: worker.id, cwd, model, mode: 'implement', sandbox: 'workspace-write',
      signal: controller.signal, prompt: 'report', timeoutMs: 6000, onEvent: (e: AgentEvent) => events.push(e) } as const
    const handle = await adapter.start(spec)
    const result = await handle.done
    expect(result).toMatchObject({ ok: true, report: tested, usage: { model, totalTokens: 9 } })
    if (!result.ok || !result.report) throw Error('Missing worker report')
    expect(await readFile(join(cwd, 'tested'), 'utf8')).toBe(process.version)
    const host = await runVerification(cwd, ['npm test'], Config({ stateDir: dir }).verification, controller.signal,
      async () => { expect(await readFile(join(cwd, '.git'), 'utf8')).toBe(pointer) })
    expect(host).toMatchObject([{ isolation: 'bwrap', exitCode: 0, output: expect.stringContaining('worker-test-ok') }])
    expect(summarizeVerification(true, host, result.report.tests)).toMatchObject({
      integrityMismatch: false, gate0: { status: 'passed', executed: 1, workerReported: 1 },
    })
    expect(handle.sandboxReceipt).toMatchObject({
      runtime: 'agy', enforcementLayer: 'outer-cage', tier: 'os-enforced-fs', degraded: false,
      capabilities: { gitMetadataPolicy: 'protected', tempDirPolicy: 'private', fsMode: 'workspace-write' },
    })
    expect(await readFile(join(cwd, '.git'), 'utf8')).toBe(pointer)
    expect(await readFile(join(cwd, 'result'), 'utf8')).toBe('ok\n')
    expect(events.some(e => e.type === 'spawned')).toBe(true)
    expect(store.listAudit(worker.id, 10)).toContainEqual(expect.objectContaining({
      actor: 'agy', action: 'bwrap-worktree', detail: runId,
    }))
    for (const path of blocked) await expect(readFile(join(path, 'probe'))).rejects.toMatchObject({ code: 'ENOENT' })
    const drift = await adapter.start({ ...spec, prompt: 'drift' })
    expect(await drift.done).toMatchObject({ usage: { model: 'unexpected' } })
    const timeout = await adapter.start({ ...spec, prompt: 'hang', timeoutMs: 300 })
    expect(await timeout.done).toMatchObject({ ok: false, error: { code: 'timeout', processStopped: true } })
    const cancel = await adapter.start({ ...spec, prompt: 'hang' })
    await vi.waitFor(() => expect(cancel.externalId).toBe('test'))
    controller.abort()
    expect(await cancel.done).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(homes).toHaveLength(4)
    expect(new Set(homes).size).toBe(4)
    for (const home of homes) expect(existsSync(home)).toBe(false)
    for (const copy of copies) expect(copy.every(byte => byte === 0)).toBe(true)
    for (const event of events) {
      if (event.type === 'spawned') expect(() => process.kill(-event.pid, 0)).toThrow(/ESRCH/)
    }
    let failedHome = ''
    spy.mockImplementationOnce((_, _binary, home) => {
      failedHome = readlinkSync('/proc/self/fd/' + home)
      throw Error('spawn failed')
    })
    const failed = await adapter.start({ ...spec, signal: new AbortController().signal })
    expect(await failed.done).toMatchObject({ ok: false, error: { category: 'config' } })
    expect(failedHome).not.toBe('')
    expect(existsSync(failedHome)).toBe(false)
    const [, binaryFd, homeFd] = spy.mock.lastCall!
    expect(() => fstatSync(binaryFd)).toThrow(/EBADF/)
    expect(() => fstatSync(homeFd!)).toThrow(/EBADF/)
    await link(join(repo, 'README.md'), join(cwd, 'alias'))
    expect(() => spawnWorktreeAgy(cwd, provider)).toThrow(/Unsafe worktree/)
  } finally {
    spy.mockRestore()
    vi.unstubAllEnvs()
  }
}, 15000)

const diagnostic = 'secret-tool RAW_VALUE ya29.synthetic person@example.invalid /home/private/.gemini'

it.each(['initialize', 'missing-version', 'auth', 'rpc', 'stop', 'exit', 'cleanup', 'spawn'] as const)(
  'fails closed without persisting private ACP diagnostics on %s', async mode => {
    const server = new MockAcpServer((frame, mock) => {
      if (frame.method !== 'session/prompt') return
      if (mode === 'rpc') mock.send({ id: frame.id, error: { code: -32603, message: diagnostic, data: diagnostic } })
      else mock.send(mock.message(text), { id: frame.id, result: { stopReason: mode === 'stop' ? diagnostic : 'end_turn' } })
    })
    const send = server.send.bind(server)
    if (mode === 'initialize' || mode === 'missing-version') vi.spyOn(server, 'send').mockImplementationOnce(() =>
      send({ id: 1, result: { agentInfo: { name: 'Antigravity ACP Server' }, protocolVersion: mode === 'initialize' ? 2 : undefined } }))
    if (mode === 'auth') vi.spyOn(server, 'send').mockImplementation((...frames) => {
      if (frames[0].id === 3) send({ id: 3, error: { code: 401, message: diagnostic } })
      else send(...frames)
    })
    const adapter = new AgyAdapter(store, () => {
      if (mode === 'spawn') throw Error(diagnostic)
      return { ...server.transport, isolation: 'bwrap-worktree', sandboxReceipt: cageReceipt,
        closed: server.transport.closed.then(() => ({
          code: mode === 'exit' ? 1 : 0, cleanupFailed: mode === 'cleanup', error: mode === 'cleanup' ? Error(diagnostic) : undefined, stderr: diagnostic,
        })) }
    })
    const target = ticket(mode)
    const result = await schedule(adapter).enqueue(target)
    const audit = store.listAudit(mode, 100)
    expect(JSON.stringify([result, audit, store.latestReport(mode), store.lastFailure()])).not.toMatch(/RAW_VALUE|example.invalid|ya29|\/home\/private|secret-tool/)
    expect(result.ok).toBe(false)
    if (mode === 'cleanup') expect(audit.some(row => row.action === 'cleanup_failed')).toBe(true)
    if (mode === 'auth') expect(result).toMatchObject({ error: { category: 'provider' } })
    if (['initialize', 'missing-version', 'auth', 'spawn'].includes(mode)) expect(server.frames.some(f => f.method === 'session/prompt')).toBe(false)
    if (['initialize', 'missing-version', 'spawn'].includes(mode)) expect(audit.some(row => ['sandbox_launch', 'bwrap-worktree'].includes(row.action))).toBe(false)
  })

it('does not attach private stderr to a timeout or grant late permissions', async () => {
  vi.useFakeTimers()
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/cancel') mock.send(mock.permission('late', { toolCallId: 't', name: 'read_file' }))
  }, { ignoreTerm: true, ignoreEof: true })
  const adapter = new AgyAdapter(store, () => ({ ...server.transport,
    closed: server.transport.closed.then(exit => ({ ...exit, stderr: diagnostic })) }))
  const handle = await adapter.start({ ticketId: ticket('late').id, mode: 'implement', cwd: dir, prompt: 'wait',
    sandbox: 'workspace-write', timeoutMs: 100, signal: new AbortController().signal, onEvent() {} })
  await vi.advanceTimersByTimeAsync(10100)
  expect(server.frames.at(-1)).toMatchObject({ id: 'late', result: { outcome: { outcome: 'cancelled' } } })
  const result = await handle.done
  expect(result).toMatchObject({ error: { code: 'timeout', processStopped: true } })
  expect(result).not.toHaveProperty('error.evidence')
})

it.each(['plan', 'read-only'] as const)('refuses %s before probing or spawning ACP', async restriction => {
  const ensure = vi.fn()
  const spawn = vi.fn()
  const adapter = new AgyAdapter(store, spawn, undefined, { ensure })
  const handle = await adapter.start({
    ticketId: 'rejected', cwd: dir, mode: restriction === 'plan' ? 'plan' : 'implement', prompt: 'test',
    sandbox: restriction === 'read-only' ? 'read-only' : 'workspace-write',
    timeoutMs: 1000, signal: new AbortController().signal, onEvent() {},
  })
  expect(await handle.done).toMatchObject({ ok: false, error: { category: 'config' } })
  expect(ensure).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})

it('cancels ambiguous permission options without sending a selectable ID', async () => {
  let prompt: string | number | undefined
  const server = new MockAcpServer((frame, mock) => {
    if (frame.method === 'session/prompt') {
      prompt = frame.id
      mock.send({ id: 'duplicate', method: 'session/request_permission', params: {
        sessionId: 'mock-session', toolCall: { toolCallId: 'test', name: 'run_command', args: { CommandLine: 'sudo ls' } },
        options: [{ optionId: 'same', kind: 'allow_once' }, { optionId: 'same', kind: 'reject_once' }],
      } })
    } else if (frame.id === 'duplicate') mock.send({ id: prompt, result: { stopReason: 'cancelled' } })
  })
  const result = await schedule(new AgyAdapter(store, () => server.transport)).enqueue(ticket('ambiguous'))
  expect(result).toMatchObject({ error: { code: 'cancelled' } })
  expect(server.frames.at(-1)?.result).toEqual({ outcome: { outcome: 'cancelled' } })
})
