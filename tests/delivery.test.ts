import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { deliveryForResult, deliveryText, ResultDeliveryQueue } from '../src/app/delivery.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import { Config } from '../src/deployment.ts'
import { failure, type RunResult } from '../src/executors/adapter.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import type { Report } from '../src/reports/schema.ts'
import { TicketStore } from '../src/store/db.ts'
import { makeRepo, tempDir } from './support.ts'

const ready = { state: 'ready', summary: '回归检查通过' } as const
let dir: string
let stateDir: string
let stop: (() => Promise<void>) | undefined

beforeEach(async () => {
  dir = await tempDir('delivery')
  stateDir = join(dir, 'state')
})

afterEach(async () => {
  await stop?.()
  stop = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

function mockAgent(id: string, header: { parentSession?: string; origin?: 'subagent' } = {}) {
  return { id, session: { header }, followup: vi.fn<Agent['followup']>() }
}

function readDelivery(path: string, runKey: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT * FROM deliveries WHERE run_key = ?').get(runKey)
  } finally {
    db.close()
  }
}

function draft(runKey: string, sessionId = 'root') {
  return { runKey, ticketId: 'ticket', sessionId, text: 'Result notice', messageId: `message-${runKey}` }
}

function host() {
  const root = mockAgent('root')
  const other = mockAgent('other')
  const agents = new Map([[root.id, root], [other.id, other]])
  const resolveAgent = vi.fn(async (id: string) => {
    const agent = agents.get(id)
    return agent ? { agent } : { error: { code: 'session/not-found' } }
  })
  const warn = vi.fn()
  const ctx = {
    agents: { get: (id: string) => agents.get(id), list: () => [] },
    get: (name: string) => name === 'sessionController' ? { resolveAgent } : undefined,
    effect: (setup: () => () => Promise<void>) => { stop = setup() },
    on() {},
    logger: { info: vi.fn(), warn, error: vi.fn() },
  } as unknown as Context
  return { agents, ctx, root, other, warn, resolveAgent }
}

it.each([
  ['ready', '已完成。在「派工」标签查看报告。'],
  ['blocked', '需要你回答。打开「派工」标签作答。'],
  ['failed', '失败。可在「派工」标签重试。'],
  ['waiting', undefined],
  ['cancelled', undefined],
] as const)('settles %s and only sends eligible results to the initiating session', async (state, text) => {
  const { ctx, root, other } = host()
  const started = Promise.withResolvers<void>()
  const done = Promise.withResolvers<RunResult>()
  vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(async (spec) => {
    spec.onEvent({ type: 'progress', report: { state: 'progress', summary: '运行中' } })
    started.resolve()
    return { externalId: 'fixture', done: done.promise, async cancel() { done.resolve(failure('cancelled', 'Cancelled')) } }
  })
  const repo = await makeRepo(dir)
  const config = Config({ stateDir })
  const runtime = new FleetRuntime(ctx, config)
  runtime.mount()
  const { ticketId } = runtime.delegate({ kind: 'codex', repo, title: '数据检查', brief: 'Check data' },
    new AbortController().signal, root.id)
  await started.promise
  expect(runtime.detail(ticketId)?.ticket.state).toBe('running')
  const runId = runtime.detail(ticketId)!.ticket.currentRunId!
  expect(root.followup).not.toHaveBeenCalled()

  if (state === 'cancelled') {
    await expect(runtime.cancel(ticketId, 'Cancelled')).resolves.toEqual({ cancelled: true })
  } else if (state === 'failed') {
    done.resolve(failure('execution_error', '无法读取输入'))
  } else {
    const report: Report = { state, summary: ready.summary,
      ...(state === 'blocked' && { question: { text: '保留历史记录？' } }) }
    done.resolve({ ok: true, finalText: '{}', report })
  }
  await vi.waitFor(() => expect(runtime.detail(ticketId)?.ticket.state).toBe(state))
  const path = join(stateDir, 'fleet.sqlite')
  if (text) {
    expect(root.followup).toHaveBeenCalledExactlyOnceWith({
      id: expect.any(String), role: 'user', source: { kind: 'dsh-fleet', ticketId, generation: 1 },
      content: [{ type: 'text', text: `【Agent Fleet】#${ticketId.slice(0, 8)}《数据检查》` + text }],
    })
    expect(readDelivery(path, runId)).toMatchObject({ state: 'delivered', message_id: root.followup.mock.calls[0][0].id })
  } else {
    expect(root.followup).not.toHaveBeenCalled()
    expect(readDelivery(path, runId)).toBeUndefined()
  }
  expect(other.followup).not.toHaveBeenCalled()

  await stop?.()
  stop = undefined
  new FleetRuntime(ctx, config).mount()
  expect(root.followup).toHaveBeenCalledTimes(text ? 1 : 0)
})

it('keeps one immutable outbox entry across concurrent flushes and database reopen', async () => {
  const { ctx, root } = host()
  const path = join(dir, 'fleet.sqlite')
  const signal = new AbortController().signal
  const first = new TicketStore(path)
  const second = new TicketStore(path)
  try {
    expect(first.enqueueDelivery(draft('run-a'))).toBe(true)
    expect(second.enqueueDelivery({ ...draft('run-a'), text: 'Changed', messageId: 'changed' })).toBe(false)
    first.setSetting('fleet.delivered.legacy', '1')
    expect(second.enqueueDelivery(draft('legacy'))).toBe(false)
    await Promise.all([
      new ResultDeliveryQueue(ctx, first, signal).flushDeliveries(),
      new ResultDeliveryQueue(ctx, second, signal).flushDeliveries(),
    ])
    expect(root.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: 'message-run-a', content: [{ type: 'text', text: '【Agent Fleet】#ticket 请在「派工」标签查看详情。' }],
    }))
    expect(readDelivery(path, 'run-a')).toMatchObject({ state: 'delivered', attempts: 0, delivered_at: expect.any(Number) })
  } finally {
    first.close()
    second.close()
  }
  const reopened = new TicketStore(path)
  try {
    expect(reopened.enqueueDelivery(draft('run-a'))).toBe(false)
    await new ResultDeliveryQueue(ctx, reopened, signal).flushDeliveries()
    expect(root.followup).toHaveBeenCalledTimes(1)
  } finally {
    reopened.close()
  }
})

it('commits the report and its outbox entry together', () => {
  const path = join(dir, 'fleet.sqlite')
  const store = new TicketStore(path, deliveryForResult)
  const db = new DatabaseSync(path)
  try {
    const ticket = store.createTicket({ id: 'ticket', kind: 'codex', title: '数据检查', brief: 'Check data',
      repo: dir, cwd: dir, branch: 'fixture', initiatorSession: 'root' })
    db.exec(`CREATE TRIGGER reject_delivery BEFORE INSERT ON deliveries BEGIN
      SELECT RAISE(ABORT, 'Fixture outbox write failed');
    END`)
    expect(() => store.finishQueued(ticket, 'test-host', 'ready', ready, ready.summary)).toThrow('Fixture outbox write failed')
    expect(store.getTicket(ticket.id)).toMatchObject({ state: 'queued', generation: 0 })
    expect(store.runForTicket(ticket)).toBeUndefined()
    expect(store.latestReport(ticket.id)).toBeUndefined()

    db.exec('DROP TRIGGER reject_delivery')
    const run = store.finishQueued(ticket, 'test-host', 'ready', ready, ready.summary)!
    expect(store.latestReportView(ticket.id)).toMatchObject({ ...run, generation: 1 })
    expect(store.getRun(run.runId)).toMatchObject({ generation: 1, startedAt: null, outcome: 'ready' })
    expect(store.latestReport(ticket.id)).toEqual(ready)
    expect(readDelivery(path, 'queued.ticket.0')).toMatchObject({ state: 'pending', ticket_id: ticket.id })
  } finally {
    db.close()
    store.close()
  }
})

it('drops missing and deleted sessions, workers, the reviewer, and child sessions', async () => {
  const { agents, ctx, warn, resolveAgent } = host()
  for (const agent of [
    mockAgent('fleet-worker'), mockAgent('fleet-reviewer'),
    mockAgent('child', { parentSession: 'root' }), mockAgent('subagent', { origin: 'subagent' }),
  ]) agents.set(agent.id, agent)
  const lookup = resolveAgent.getMockImplementation()!
  resolveAgent.mockImplementation(async id => {
    if (id === 'deleted') return { error: { code: 'session/deleted' } }
    if (id === 'cold-subagent') return { error: { code: 'session/agent-busy',
      details: { reason: 'use subagent delivery for this child session' } } }
    return lookup(id)
  })
  const path = join(dir, 'fleet.sqlite')
  const store = new TicketStore(path)
  const queue = new ResultDeliveryQueue(ctx, store, new AbortController().signal)
  try {
    const ticket = store.createTicket({ id: 'ticket', kind: 'codex', title: '数据检查', brief: 'Check data',
      repo: dir, cwd: dir, branch: 'fixture' })
    expect(deliveryForResult(ticket, 'no-recipient', ready)).toBeUndefined()
    const recipients = ['missing', 'deleted', 'fleet-worker', 'fleet-reviewer', 'child', 'subagent', 'cold-subagent']
    for (const id of recipients) store.enqueueDelivery(draft(id, id))
    await queue.flushDeliveries()
    await queue.flushDeliveries()
    expect(resolveAgent.mock.calls.map(([id]) => id).sort()).toEqual(['cold-subagent', 'deleted', 'missing'])
    expect(warn).not.toHaveBeenCalled()
    for (const id of recipients) expect(readDelivery(path, id)).toMatchObject({
      state: 'dropped', attempts: 0, last_error: id === 'missing' ? 'session/not-found'
        : id === 'deleted' ? 'session/deleted' : 'session/worker',
    })
    for (const agent of agents.values()) expect(agent.followup).not.toHaveBeenCalled()
  } finally {
    store.close()
  }
})

it.each([
  [false, 'status'], [true, 'status'], [true, 'panel'], [true, 'summary'],
] as const)('preserves ready state with enabled=%s mode=%s when the host throws', async (enabled, mode) => {
  const { ctx, root, warn } = host()
  root.followup.mockImplementation(() => { throw new Error('DSH rejected the follow-up') })
  vi.spyOn(CodexAdapter.prototype, 'start').mockResolvedValue({
    externalId: 'fixture', done: Promise.resolve({ ok: true, finalText: '{}', report: ready }), async cancel() {},
  })
  const repo = await makeRepo(dir)
  const runtime = new FleetRuntime(ctx, Config({ stateDir, deliver: { enabled, mode } }))
  runtime.mount()
  const { ticketId } = runtime.delegate({ kind: 'codex', repo, brief: 'Check data' }, new AbortController().signal, root.id)
  await vi.waitFor(() => expect(runtime.detail(ticketId)?.ticket.state).toBe('ready'))
  const notify = enabled && mode !== 'panel'
  expect(root.followup).toHaveBeenCalledTimes(notify ? 1 : 0)
  expect(warn).toHaveBeenCalledTimes(notify ? 1 : 0)
  const row = readDelivery(join(stateDir, 'fleet.sqlite'), runtime.detail(ticketId)!.ticket.currentRunId!)
  if (mode === 'summary') expect(row?.text).toContain(ready.summary)
  if (notify) expect(row).toMatchObject({ state: 'pending', attempts: 1, last_error: 'Error' })
  else expect(row).toBeUndefined()
})

it.each([false, true])('delivers a blocked settlement before launch or after recovery (recover: %s)', async (recover) => {
  const { ctx, root } = host()
  const config = Config({ stateDir, codex: { autoReview: false, sandbox: 'read-only' } })
  await mkdir(stateDir)
  const db = join(stateDir, 'fleet.sqlite')
  const store = new TicketStore(db)
  let key = 'queued.ticket.0'
  try {
    const ticket = store.createTicket({
      id: 'ticket', kind: 'codex', title: '数据检查', brief: 'Check data',
      repo: dir, cwd: dir, branch: 'fixture', initiatorSession: root.id,
    })
    if (recover) {
      const runId = store.beginRun(ticket, 'foreign-host')
      if (!runId || runId === 'busy') throw new Error('Expected a running ticket')
      key = runId
    }
  } finally {
    store.close()
  }
  const runtime = new FleetRuntime(ctx, config)
  runtime.mount()
  await vi.waitFor(() => expect(root.followup).toHaveBeenCalledOnce())
  expect(runtime.detail('ticket')?.ticket.state).toBe('blocked')
  expect(readDelivery(db, key)).toMatchObject({ state: 'delivered', text: '【Agent Fleet】#ticket《数据检查》受阻。在「派工」标签查看详情。' })
  expect(root.followup.mock.calls[0][0].source).toEqual({ kind: 'dsh-fleet', ticketId: 'ticket', generation: 1 })
})

it('recovers a pending delivery on mount and retries a busy session on the flush timer', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(100_000)
  const { agents, ctx, root, resolveAgent } = host()
  agents.delete(root.id)
  resolveAgent.mockResolvedValueOnce({ error: { code: 'session/agent-busy' } }).mockResolvedValueOnce({ agent: root })
  await mkdir(stateDir)
  const path = join(stateDir, 'fleet.sqlite')
  const store = new TicketStore(path)
  store.enqueueDelivery(draft('run-a'))
  store.close()

  new FleetRuntime(ctx, Config({ stateDir })).mount()
  await vi.advanceTimersByTimeAsync(0)
  expect(readDelivery(path, 'run-a')).toMatchObject({ state: 'pending', attempts: 1, next_at: 110_000,
    last_error: 'session/agent-busy', message_id: 'message-run-a', locked_at: null })
  await vi.advanceTimersByTimeAsync(9_999)
  expect(resolveAgent).toHaveBeenCalledTimes(1)
  expect(root.followup).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(root.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'message-run-a' }))
  expect(readDelivery(path, 'run-a')).toMatchObject({ state: 'delivered', attempts: 1, last_error: null })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(root.followup).toHaveBeenCalledOnce()
  await stop?.()
  stop = undefined
  expect(vi.getTimerCount()).toBe(0)
})

it('reclaims an expired lock on restart and prevents the old claim from finalizing the new one', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(100_000)
  const { ctx, root } = host()
  const path = join(dir, 'fleet.sqlite')
  const first = new TicketStore(path)
  first.enqueueDelivery(draft('run-a'))
  first.enqueueDelivery(draft('run-b'))
  expect(first.claimDueDeliveries(100_000, 1)).toEqual([{ ...draft('run-a'), generation: 0, attempts: 0, lockedAt: 100_000 }])
  expect(first.claimDueDeliveries(100_000, 1)).toMatchObject([{ runKey: 'run-b' }])
  first.close()

  const reopened = new TicketStore(path)
  try {
    expect(reopened.claimDueDeliveries(160_000, 10)).toEqual([])
    expect(reopened.claimDueDeliveries(160_001, 1)).toEqual([{ ...draft('run-a'), generation: 0, attempts: 0, lockedAt: 160_001 }])
    reopened.markDelivered('run-a', 100_000)
    expect(readDelivery(path, 'run-a')).toMatchObject({ state: 'sending', locked_at: 160_001 })

    vi.mocked(Date.now).mockReturnValue(160_001)
    await new ResultDeliveryQueue(ctx, reopened, new AbortController().signal).flushDeliveries()
    expect(root.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'message-run-b' }))
    expect(readDelivery(path, 'run-b')).toMatchObject({ state: 'delivered' })
  } finally {
    reopened.close()
  }
})

it('leaves an in-flight lookup for restart without waiting for the host during shutdown', async () => {
  const { agents, ctx, root, resolveAgent, warn } = host()
  agents.delete(root.id)
  const lookup = Promise.withResolvers<{ agent: typeof root }>()
  resolveAgent.mockReturnValueOnce(lookup.promise)
  await mkdir(stateDir)
  const path = join(stateDir, 'fleet.sqlite')
  const store = new TicketStore(path)
  store.enqueueDelivery(draft('run-a'))
  store.close()
  new FleetRuntime(ctx, Config({ stateDir })).mount()
  expect(resolveAgent).toHaveBeenCalledOnce()

  await stop?.()
  stop = undefined
  lookup.resolve({ agent: root })
  await new Promise(resolve => setImmediate(resolve))
  expect(root.followup).not.toHaveBeenCalled()
  expect(warn).not.toHaveBeenCalled()
  expect(readDelivery(path, 'run-a')).toMatchObject({ state: 'sending', attempts: 0 })
})

it('surfaces pending, sending, stuck and dropped deliveries after five failures with the same message ID', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
  const { ctx, root, agents, resolveAgent } = host()
  root.followup.mockImplementation(() => { throw Object.assign(new Error('network failure'), { code: 'ECONNRESET' }) })
  await mkdir(stateDir)
  const path = join(stateDir, 'fleet.sqlite')
  const store = new TicketStore(path)
  const runtime = new FleetRuntime(ctx, Config({ stateDir, deliver: { enabled: false } }), async () => ({
    codex: { available: true }, agy: { available: true }, ds: { available: true },
  }))
  runtime.mount()
  const queue = new ResultDeliveryQueue(ctx, store, new AbortController().signal)
  try {
    const ticket = store.createTicket({ id: 'ticket', title: 'Result', brief: 'Check data', kind: 'codex',
      repo: dir, cwd: dir, branch: 'fixture' })
    store.finishQueued(ticket, 'test-host', 'ready', ready, 'Completed')
    expect(runtime.detail('ticket')?.delivery).toBeNull()

    store.enqueueDelivery(draft('run-a'))
    expect(runtime.detail('ticket')?.delivery).toEqual({
      state: 'pending', attempts: 0, lastError: null, nextAt: 100_000, createdAt: 100_000, deliveredAt: null,
    })
    expect(await runtime.health()).toMatchObject({ status: 'ok', pendingDeliveries: 1, stuckDeliveries: 0, droppedDeliveries: 0 })

    agents.delete(root.id)
    const lookup = Promise.withResolvers<{ agent: typeof root }>()
    resolveAgent.mockReturnValueOnce(lookup.promise)
    const firstFlush = queue.flushDeliveries()
    expect(runtime.detail('ticket')?.delivery).toMatchObject({ state: 'sending', attempts: 0 })
    expect(await runtime.health()).toMatchObject({ status: 'ok', pendingDeliveries: 1, stuckDeliveries: 0, droppedDeliveries: 0 })
    agents.set(root.id, root)
    lookup.resolve({ agent: root })
    await firstFlush

    let due = Date.now()
    for (const [index, backoff] of [10_000, 20_000, 40_000, 80_000].entries()) {
      clock.mockReturnValue(due)
      if (index > 0) await queue.flushDeliveries()
      due += backoff
      expect(readDelivery(path, 'run-a')).toMatchObject({ state: 'pending', attempts: index + 1, next_at: due })
      expect(await runtime.health()).toMatchObject({
        pendingDeliveries: 1, stuckDeliveries: index >= 2 ? 1 : 0, droppedDeliveries: 0,
      })
    }
    clock.mockReturnValue(due)
    await queue.flushDeliveries()
    expect(readDelivery(path, 'run-a')).toMatchObject({ state: 'dropped', attempts: 5, last_error: 'ECONNRESET' })
    expect(await runtime.health()).toMatchObject({
      status: 'degraded', pendingDeliveries: 0, stuckDeliveries: 0, droppedDeliveries: 1,
    })
    expect(runtime.detail('ticket')?.delivery).toEqual({
      state: 'dropped', attempts: 5, lastError: 'ECONNRESET', nextAt: due, createdAt: 100_000, deliveredAt: null,
    })
    clock.mockReturnValue(due + 600_000)
    await queue.flushDeliveries()
    expect(root.followup.mock.calls.map(([message]) => message.id)).toEqual(Array(5).fill('message-run-a'))

    store.enqueueDelivery(draft('newer-delivery'))
    store.enqueueDelivery({ ...draft('other-ticket'), ticketId: 'other-ticket' })
    expect(runtime.detail('ticket')?.delivery).toMatchObject({ state: 'pending', attempts: 0 })
  } finally {
    store.close()
  }
})

it('limits notice and detail length and falls back to the summary for an empty question', () => {
  const text = deliveryText({ id: 'ticket', title: '题'.repeat(160) }, { state: 'blocked', question: { text: '  ' },
    summary: '🧪'.repeat(130) }, 'summary')!
  expect(Array.from(text)).toHaveLength(200)
  expect(text).toContain('🧪'.repeat(119) + '…。在「派工」标签查看详情。')
  expect(deliveryText({ id: 'ticket', title: '数据检查' }, { state: 'blocked', summary: '需要确认范围' }))
    .toBe('【Agent Fleet】#ticket《数据检查》受阻。在「派工」标签查看详情。')
})

it('omits command and path details from the notice', () => {
  expect(deliveryText({ id: 'ticket', title: '数据检查' }, {
    state: 'ready', summary: '检查了 /workspace/data，并通过 pnpm check。\n$ cat a.txt',
    tests: [{ command: 'private-command', exitCode: 0 }],
    artifacts: [{ path: '/private/report', kind: 'file' }],
  }, 'summary')).toBe('【Agent Fleet】#ticket《数据检查》已完成：检查了，并通过。在「派工」标签查看报告。')
})

it('redacts summary notices and keeps executor text out of status notices', () => {
  const ticket = { id: '12345678-extra', title: '数据检查 sk-fixture' }
  const report = { state: 'blocked', summary: 'PRIVATE_BODY', question: { text: '选择 token=fixture' } } as const
  expect(deliveryText(ticket, report)).toBe('【Agent Fleet】#12345678《数据检查 [REDACTED]》需要你回答。打开「派工」标签作答。')
  expect(deliveryText(ticket, report, 'summary')).toContain('选择 token=[REDACTED]。打开「派工」标签作答。')
  expect(deliveryText(ticket, report, 'panel')).toBeUndefined()
})

it('uses the original generation and status when replaying an older summary in status mode', async () => {
  const { ctx, root } = host()
  const store = new TicketStore(join(dir, 'fleet.sqlite'), (ticket, key, report) =>
    deliveryForResult(ticket, key, report, 'summary'))
  try {
    const ticket = store.createTicket({ id: 'ticket', kind: 'ds', repo: dir, cwd: dir, branch: 'test',
      title: '数据检查', brief: 'Test', initiatorSession: root.id })
    store.finishQueued(ticket, 'test-host', 'ready', ready, ready.summary)
    expect(store.appendInput(ticket.id, { requestId: 'input', text: 'Continue' }).status).toBe(200)
    expect(store.getTicket(ticket.id)?.generation).toBe(2)
    await new ResultDeliveryQueue(ctx, store, new AbortController().signal).flushDeliveries()
    expect(root.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: { kind: 'dsh-fleet', ticketId: ticket.id, generation: 1 },
      content: [{ type: 'text', text: '【Agent Fleet】#ticket《数据检查》已完成。在「派工」标签查看报告。' }],
    }))
  } finally {
    store.close()
  }
})
