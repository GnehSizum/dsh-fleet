import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recoveryNote, templateVersion } from '../src/app/prompt.ts'
import { maxAttempts, Scheduler } from '../src/app/scheduler.ts'
import { TraceStore } from '../src/app/trace.ts'
import { Config } from '../src/deployment.ts'
import { failure, type AgentAdapter, type RunHandle, type RunProbe, type RunResult, type StartSpec } from '../src/executors/adapter.ts'
import { executorFailure, resumeUnavailable, type FailureCategory } from '../src/executors/errors.ts'
import type { ModelOverrides } from '../src/app/model-settings.ts'
import type { AgentKind, ModelCatalog } from '../src/contracts.ts'
import { TicketStore } from '../src/store/db.ts'
import { tempDir } from './support.ts'

class FakeAdapter implements AgentAdapter {
  readonly order: string[] = []
  readonly pending = new Map<string, (result: RunResult) => void>()
  readonly events = new Map<string, StartSpec['onEvent']>()
  peak = 0

  constructor(readonly kind: AgentKind = 'codex') {}

  async start(spec: StartSpec): Promise<RunHandle> {
    const { ticketId, onEvent } = spec
    const externalId = `thread-${ticketId}`
    this.events.set(ticketId, onEvent)
    onEvent({ type: 'started', externalId })
    this.order.push(ticketId)
    const { promise, resolve } = Promise.withResolvers<RunResult>()
    this.pending.set(ticketId, (result) => {
      this.pending.delete(ticketId)
      resolve(result)
    })
    this.peak = Math.max(this.peak, this.pending.size)
    return {
      externalId, done: promise,
      cancel: async (reason) => { this.pending.get(ticketId)?.(failure('cancelled', reason)) },
    }
  }

  ready(ticketId: string): void {
    this.pending.get(ticketId)?.({ ok: true, finalText: '{}', report: { state: 'ready', summary: ticketId } })
  }
}

let dir: string
let store: TicketStore
let trace: TraceStore
let scheduler: Scheduler | undefined

beforeEach(async () => {
  dir = await tempDir('scheduler')
  store = new TicketStore(join(dir, 'fleet.sqlite'))
  trace = new TraceStore(dir)
})

afterEach(async () => {
  await scheduler?.close()
  scheduler = undefined
  store.close()
  await rm(dir, { recursive: true, force: true })
})

function scopedTicket(id: string, paths = [id], kind: AgentKind = 'codex', repo = dir) {
  return store.createTicket({ id, title: id, brief: id, kind, repo, cwd: join(dir, id), branch: id, context: { ownedPaths: paths } })
}

function ticket(id: string, kind: AgentKind = 'codex', repo = dir) {
  return store.createTicket({ id, title: id, brief: id, kind, repo, cwd: join(dir, id), branch: id })
}

const fallback = { enabled: true, from: 'codex', to: 'agy' } as const

function schedule(adapter: AgentAdapter, maxConcurrent: number, timeoutMs = 5_000, other?: AgentAdapter,
  fallbackConfig?: ConstructorParameters<typeof Scheduler>[2]['fallback'],
  options?: Partial<Pick<ConstructorParameters<typeof Scheduler>[2], 'repoConcurrency' | 'pathLeaseTtlMs' | 'modelCatalog' | 'modelSettings' | 'sessionModelSettings' | 'prepare' | 'quota' | 'budget'>>,
): Scheduler {
  const adapters = other ? [adapter, other] : [adapter]
  return new Scheduler(store, new Map(adapters.map((entry) => [entry.kind, entry])), {
    maxConcurrent, pools: { codex: 2, agy: 1, ds: 2 }, fallback: fallbackConfig,
    defaults: new Map(adapters.map(({ kind }) => [kind, { sandbox: 'workspace-write', timeoutMs }])),
    trace: (id, event) => trace.append(id, event),
    ...options,
  })
}

const catalog: ModelCatalog = {
  codex: [{ id: 'known', name: 'Known Codex', efforts: ['low', 'medium'] }, { id: 'no-data', name: 'No data', efforts: [] }],
  ds: [{ id: 'known', name: 'Known DeepSeek', efforts: ['low'] }],
  agy: [{ id: 'known', name: 'Known Antigravity' }],
}

it.each(['codex', 'ds'] as const)('rejects a known incompatible %s combination before claiming or preparing a run', async (kind) => {
  const adapter = new FakeAdapter(kind)
  const agy = new FakeAdapter('agy')
  const prepare = vi.fn()
  const current = vi.fn(() => ({ ...catalog, [kind]: [] }))
  const refresh = vi.fn(async () => { current.mockReturnValue(catalog) })
  scheduler = schedule(adapter, 1, 5_000, agy, fallback, {
    modelCatalog: { current, refresh }, prepare,
    modelSettings: () => ({ [kind]: { effort: 'high' } }),
    sessionModelSettings: () => ({ [kind]: { effort: 'ultra' } }),
  })
  const target = store.createTicket({ id: 'invalid', title: 'invalid', brief: 'invalid', repo: dir, cwd: dir, branch: 'invalid',
    kind, model: 'known', initiatorSession: 'root' })
  const result = await scheduler.enqueue(target)
  expect(result).toEqual({ ok: false, error: {
    code: 'model_effort_unsupported', retryable: false, category: 'config',
    message: expect.stringMatching(/模型 known（来源 工单）.*ultra（来源 会话）.*可用档位 low/),
  } })
  expect(refresh).toHaveBeenCalledOnce()
  expect(prepare).not.toHaveBeenCalled()
  expect(adapter.order).toEqual([])
  expect(agy.order).toEqual([])
  expect(store.getTicket(target.id)).toMatchObject({ state: 'failed', attempts: 0, currentRunId: undefined, fallbackFrom: undefined })
  expect(store.latestReport(target.id)?.summary).toContain(kind === 'codex' ? '可用档位 low、medium' : '可用档位 low')
  expect(scheduler.circuitState()[kind]).toEqual({ open: false })
})

it.each([
  { kind: 'codex', mode: 'plan', model: '', catalogModel: 'known', effort: 'low', expectedModel: 'known' },
  { kind: 'codex', mode: 'implement', model: 'custom', effort: 'ultra', expectedModel: 'custom' },
  { kind: 'codex', mode: 'implement', model: 'no-data', effort: 'ultra', expectedModel: 'no-data' },
  { kind: 'ds', mode: 'implement', model: 'known', effort: 'ultra', expectedModel: 'known', empty: true },
  { kind: 'agy', mode: 'implement', model: 'known', effort: 'ultra', expectedModel: 'known' },
] as const)('launches $kind $mode with model $model and effort $effort when compatible or unknown', async (input) => {
  const { kind, mode, model, effort, expectedModel } = input
  const adapter = new FakeAdapter(kind)
  const start = vi.spyOn(adapter, 'start')
  scheduler = schedule(adapter, 1, 5_000, undefined, undefined, {
    modelCatalog: { current: () => 'empty' in input ? { codex: [], ds: [], agy: [] } : catalog, async refresh() {} },
    modelSettings: () => 'catalogModel' in input ? { codex: { model: input.catalogModel } } : {},
  })
  const target = store.createTicket({ id: 'valid', title: 'valid', brief: 'valid', repo: dir, cwd: dir, branch: 'valid',
    kind, mode, model, effort })
  const result = scheduler.enqueue(target)
  await vi.waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({
    mode, model: expectedModel, effort: kind === 'agy' ? undefined : effort,
  })))
  expect(store.permissionHistory(target.id)[0].snapshot).toMatchObject(mode === 'plan'
    ? { sandbox: 'read-only', codexMode: 'explicit', temporaryRoots: [] }
    : kind === 'codex' ? { sandbox: 'workspace-write', codexMode: 'auto-review', temporaryRoots: null }
      : { sandbox: 'tool-policy', temporaryRoots: expect.arrayContaining(['/tmp']) })
  adapter.ready(target.id)
  await expect(result).resolves.toMatchObject({ ok: true })
})

it.each(['answer', 'retry', 'recovery'] as const)('checks current settings before the next run after %s', async (action) => {
  const adapter = new FakeAdapter()
  const resume = vi.fn()
  scheduler = schedule(Object.assign(adapter, { resume, probe: async () => 'gone' as const }), 1, 5_000, undefined, undefined, {
    modelCatalog: { current: () => catalog, async refresh() {} },
    modelSettings: () => ({ codex: { model: 'known', effort: 'high' } }),
  })
  const target = ticket(action)
  const runId = store.beginRun(target, 'test-host')!
  store.updateRun(runId, { externalId: 'old-thread' })
  if (action === 'answer') {
    store.finishRun(runId, 'blocked', { state: 'blocked', summary: 'Question', question: { text: 'Continue?' } }, '')
    const { attentionId } = store.pendingAttention(action)!
    expect(store.answer(action, { attentionId, requestId: 'answer-id', answer: 'Yes' }).status).toBe(200)
  } else if (action === 'retry') {
    store.finishRun(runId, 'failed', { state: 'failed', summary: 'Previous error' }, '')
    expect(store.retryTicket(action, { requestId: 'retry-id' }).status).toBe(200)
  } else {
    expect(await scheduler.recover(new AbortController().signal)).toBe(1)
  }
  const queued = store.getTicket(action)!
  await expect(scheduler.enqueue(queued)).resolves.toMatchObject({ error: { category: 'config', code: 'model_effort_unsupported' } })
  expect(store.getTicket(action)).toMatchObject({ state: 'failed', attempts: queued.attempts, generation: 2, currentRunId: undefined })
  const report = store.latestReportView(action)!
  expect(report).toMatchObject({ generation: 2, runId: expect.any(String) })
  expect(report.runId).not.toBe(runId)
  expect(store.getRun(report.runId!)).toMatchObject({ generation: 2, startedAt: null, outcome: 'failed' })
  expect(trace.read(action).find(({ event }) => event === 'error')).toMatchObject({
    code: 'model_effort_unsupported', runId: report.runId, generation: report.generation,
  })
  expect(resume).not.toHaveBeenCalled()
  expect(adapter.order).toEqual([])
  expect(scheduler.circuitState().codex).toEqual({ open: false })
})

it.each(['automatic retry', 'resume fallback'] as const)('rechecks before creating another run on %s', async (path) => {
  vi.useFakeTimers()
  try {
    const adapter = new FakeAdapter()
    const agy = new FakeAdapter('agy')
    let models: ModelOverrides = { codex: { model: 'known', effort: 'low' } }
    const resume = vi.fn(async () => {
      models = { codex: { model: 'known', effort: 'ultra' } }
      return { externalId: '', done: Promise.resolve(failure(resumeUnavailable, 'Missing session', 'resume-unavailable')), async cancel() {} }
    })
    scheduler = schedule(Object.assign(adapter, { resume }), 1, 60_000, agy, fallback, {
      modelCatalog: { current: () => catalog, async refresh() {} }, modelSettings: () => models,
    })
    const target = ticket(path.replace(' ', '-'))
    if (path === 'resume fallback') store.updateTicket(target.id, { externalId: 'old-thread' })
    const result = scheduler.enqueue(store.getTicket(target.id)!)
    await vi.advanceTimersByTimeAsync(0)
    const { currentRunId } = store.getTicket(target.id)!
    expect(currentRunId).toBeDefined()
    if (path === 'automatic retry') {
      adapter.pending.get(target.id)!(failure('temporary', 'Retry later', 'transient'))
      models = { codex: { model: 'known', effort: 'ultra' } }
      await vi.advanceTimersByTimeAsync(15_000)
    }
    await expect(result).resolves.toMatchObject({ error: { category: 'config', code: 'model_effort_unsupported' } })
    expect(store.getTicket(target.id)).toMatchObject({ state: 'failed', attempts: 1, currentRunId, fallbackFrom: undefined })
    expect(adapter.order).toEqual(path === 'automatic retry' ? [target.id] : [])
    expect(agy.order).toEqual([])
    expect(scheduler.circuitState().codex).toEqual({ open: false })
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  [0, ['a1', 'a2', 'a3', 'b1', 'b2', 'c1']],
  [1, ['a1', 'b1', 'c1', 'a2', 'b2', 'a3']],
] as const)('schedules a batch and late arrivals with one global slot and repoConcurrency=%i', async (repoConcurrency, order) => {
  expect(Config({ stateDir: dir }).schedule.repoConcurrency).toBe(0)
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 1, 5_000, undefined, undefined, Config({ stateDir: dir, schedule: { repoConcurrency } }).schedule)
  for (const name of ['a', 'b', 'c']) await mkdir(join(dir, name))
  const jobs = ['a1', 'a2', 'a3', 'b1', 'b2', 'c1'].map(id => scheduler!.enqueue(ticket(id, 'codex', join(dir, id[0]))))
  for (const id of order) {
    await vi.waitFor(() => expect([...adapter.pending.keys()]).toEqual([id]))
    adapter.ready(id)
  }
  await Promise.all(jobs)
  expect(adapter.order).toEqual(order)
  expect(adapter.peak).toBe(1)
})

it('enforces the repository cap across pools and keeps a blocked head ahead of its siblings', async () => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 4, 5_000, agy, undefined, { repoConcurrency: 1 })
  scheduler.setPaused(true)
  for (const name of ['a', 'b', 'c']) await mkdir(join(dir, name))
  const jobs = [
    scheduler.enqueue(ticket('a1', 'agy', join(dir, 'a'))),
    scheduler.enqueue(ticket('a2', 'codex', join(dir, 'a'))),
    scheduler.enqueue(ticket('b1', 'agy', join(dir, 'b'))),
    scheduler.enqueue(ticket('b2', 'codex', join(dir, 'b'))),
    scheduler.enqueue(ticket('c1', 'codex', join(dir, 'c'))),
  ]
  expect(scheduler.load()).toMatchObject({ active: 0, queued: 5 })
  scheduler.setPaused(false)
  await vi.waitFor(() => expect(codex.order).toEqual(['c1']))
  expect(agy.order).toEqual(['a1'])
  expect(scheduler.load()).toMatchObject({ active: 2, queued: 3 })
  agy.ready('a1')
  await vi.waitFor(() => expect(agy.order).toEqual(['a1', 'b1']))
  expect(codex.order).toEqual(['c1', 'a2'])
  codex.ready('c1')
  codex.ready('a2')
  await vi.waitFor(() => expect(scheduler!.load()).toMatchObject({ active: 1, queued: 1 }))
  agy.ready('b1')
  await vi.waitFor(() => expect(codex.order).toEqual(['c1', 'a2', 'b2']))
  codex.ready('b2')
  await Promise.all(jobs)
})

it('fills the configured number of slots for a single repository in FIFO order', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 4, 5_000, undefined, undefined, { repoConcurrency: 2 })
  scheduler.setLimits({ pools: { codex: 4 } })
  const jobs = ['a', 'b', 'c', 'd'].map(id => scheduler!.enqueue(scopedTicket(id)))
  await vi.waitFor(() => expect(adapter.order).toEqual(['a', 'b']))
  adapter.ready('b')
  await vi.waitFor(() => expect(adapter.order).toEqual(['a', 'b', 'c']))
  adapter.ready('c')
  await vi.waitFor(() => expect(adapter.order).toEqual(['a', 'b', 'c', 'd']))
  adapter.ready('a')
  adapter.ready('d')
  await Promise.all(jobs)
  expect(adapter.peak).toBe(2)
})

it('fills available slots in FIFO order, persists thread IDs and commits reports', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 2)
  const ids = ['a', 'b', 'c', 'd']
  for (const id of ids) await mkdir(join(dir, 'repo-' + id))
  const jobs = ids.map(id => scheduler!.enqueue(ticket(id, 'codex', join(dir, 'repo-' + id))))
  await vi.waitFor(() => expect(adapter.order).toEqual(['a', 'b']))
  expect(store.getTicket('a')).toMatchObject({ state: 'running', attempts: 1, externalId: 'thread-a' })
  expect(store.getTicket('c')?.state).toBe('queued')
  adapter.ready('b')
  await vi.waitFor(() => expect(adapter.order).toEqual(['a', 'b', 'c']))
  adapter.ready('a')
  await vi.waitFor(() => expect(adapter.order).toEqual(['a', 'b', 'c', 'd']))
  adapter.ready('c')
  adapter.ready('d')
  expect((await Promise.all(jobs)).every(({ ok }) => ok)).toBe(true)
  expect(adapter.peak).toBe(2)
  expect(store.listTickets({ state: 'ready' })).toHaveLength(4)
  expect(store.latestReport('d')).toEqual({ state: 'ready', summary: 'd' })
  for (const id of ['a', 'd']) {
    const { currentRunId, brief } = store.getTicket(id)!
    expect(brief).toBe(id)
    expect(store.getRun(currentRunId!)).toMatchObject({ promptVersion: templateVersion, promptFragments: ['base'] })
  }
})

it('gives a follow-up its own attempt budget while preserving the cumulative count', async () => {
  const adapter = new FakeAdapter()
  const start = vi.spyOn(adapter, 'start')
  scheduler = schedule(adapter, 1)
  const original = ticket('follow-up-at-limit')
  store.updateTicket(original.id, { state: 'ready', attempts: maxAttempts })
  const continuation = store.appendInput(original.id, { requestId: 'follow-up', text: 'Continue the task.' })
  if (continuation.status !== 200 || !continuation.queued) throw new Error('Expected a queued follow-up')
  const result = scheduler.enqueue(continuation.queued)
  await vi.waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    cwd: original.cwd, prompt: expect.stringContaining('[补充] Continue the task.'),
  })))
  adapter.ready(original.id)
  expect(await result).toMatchObject({ ok: true, report: { state: 'ready' } })
  expect(store.getTicket(original.id)).toMatchObject({ attempts: maxAttempts + 1, branch: original.branch })
})

it('streams progress while holding the slot, then settles waiting and ignores late events', async () => {
  const adapter = new FakeAdapter()
  const other = new FakeAdapter('agy')
  scheduler = schedule(adapter, 1, 5_000, other, fallback)
  const running = scheduler.enqueue(ticket('ongoing'))
  const queued = scheduler.enqueue(ticket('next'))
  await vi.waitFor(() => expect(adapter.order).toEqual(['ongoing']))
  const { currentRunId, generation } = store.getTicket('ongoing')!
  const send = adapter.events.get('ongoing')!
  const progress = (summary: string) => send({ type: 'progress', report: { state: 'progress', summary } })

  for (const summary of ['Read inputs', 'Processed records', 'Saved checkpoint']) {
    progress(summary)
    expect(store.getTicket('ongoing')).toMatchObject({ state: 'running', currentRunId, generation })
    expect(store.getRun(currentRunId!)).toMatchObject({ progressSummary: summary, finishedAt: null, outcome: null })
    expect(store.queryTickets({ state: 'open', q: summary }).items).toMatchObject([{ id: 'ongoing', summary }])
  }
  expect(scheduler.load()).toMatchObject({ active: 1, queued: 1 })
  expect(store.listReports('ongoing', 10)).toEqual([])
  expect(trace.read('ongoing').filter(({ event }) => event === 'progress')).toMatchObject([
    { runId: currentRunId, summary: 'Saved checkpoint' }, { summary: 'Processed records' }, { summary: 'Read inputs' },
  ])
  expect(store.listAudit('ongoing', 20).filter(({ action }) => action === 'progress')).toHaveLength(3)

  const report = { state: 'waiting', summary: 'Waiting for the export' } as const
  adapter.pending.get('ongoing')!({ ok: true, finalText: JSON.stringify(report), report })
  await expect(running).resolves.toMatchObject({ ok: true, report })
  await vi.waitFor(() => expect(adapter.order).toEqual(['ongoing', 'next']))
  progress('Late progress')
  expect(store.finishRun(currentRunId!, 'ready', { state: 'ready', summary: 'Late result' }, 'late')).toBe(false)
  expect(store.getTicket('ongoing')).toMatchObject({ state: 'waiting', currentRunId: undefined, generation, attempts: 1 })
  expect(store.getRun(currentRunId!)).toMatchObject({ progressSummary: 'Saved checkpoint' })
  expect(store.listReports('ongoing', 10)).toEqual([report])
  expect(store.listAudit('ongoing', 20).map(({ action }) => action)).toEqual([
    'stale_result', 'waiting', 'progress', 'progress', 'progress', 'write_scope', 'delegate',
  ])
  expect(trace.read('ongoing')).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: 'waiting', runId: currentRunId }),
    expect.objectContaining({ event: 'stale_result', phase: 'progress', runId: currentRunId }),
  ]))
  expect(other.order).toEqual([])
  adapter.ready('next')
  await expect(queued).resolves.toMatchObject({ ok: true })
})

it('rejects a progress-only final result as an invalid report', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 1)
  const result = scheduler.enqueue(ticket('invalid-final'))
  await vi.waitFor(() => expect(adapter.order).toEqual(['invalid-final']))
  adapter.pending.get('invalid-final')!({ ok: true, finalText: '{}', report: { state: 'progress', summary: 'Incomplete' } })
  await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'invalid_report' } })
  expect(store.getTicket('invalid-final')).toMatchObject({ state: 'failed', attempts: 1 })
  expect(store.latestReport('invalid-final')?.state).toBe('failed')
})

it('runs three Antigravity tickets serially when the pool has one slot', async () => {
  const adapter = new FakeAdapter('agy')
  scheduler = schedule(adapter, 4)
  const ids = ['agy-a', 'agy-b', 'agy-c']
  const jobs = ids.map((id) => scheduler!.enqueue(ticket(id, 'agy')))
  for (const [index, id] of ids.entries()) {
    await vi.waitFor(() => expect(adapter.order).toEqual(ids.slice(0, index + 1)))
    adapter.ready(id)
  }
  await Promise.all(jobs)
  expect(adapter.peak).toBe(1)
})

it('keeps queued tickets paused and cancellable while a running ticket finishes', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 2)
  const running = scheduler.enqueue(ticket('running'))
  await vi.waitFor(() => expect(adapter.order).toEqual(['running']))

  scheduler.setPaused(true)
  const queued = scheduler.enqueue(ticket('queued'))
  const cancelled = scheduler.enqueue(ticket('cancelled'))
  expect(scheduler.load()).toEqual({
    paused: true, active: 1, byKind: { codex: 1, agy: 0, ds: 0 }, queued: 2,
    limits: { maxConcurrent: 2, pools: { codex: 2, agy: 1, ds: 2 } },
  })
  expect(scheduler.pressure()).toMatchObject({ remaining: 1, reasons: { paused: 2 }, backoff: [] })
  expect(store.getTicket('queued')?.state).toBe('queued')
  expect(await scheduler.cancel('cancelled')).toBe(true)
  expect(await cancelled).toEqual(failure('cancelled', 'Cancelled'))

  adapter.ready('running')
  expect(await running).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(scheduler!.load()).toMatchObject({ active: 0, queued: 1 }))
  expect(adapter.order).toEqual(['running'])
  scheduler.setPaused(false)
  expect(scheduler.load()).toMatchObject({ paused: false, active: 1, queued: 0 })
  await vi.waitFor(() => expect(adapter.order).toEqual(['running', 'queued']))
  adapter.ready('queued')
  expect(await queued).toMatchObject({ ok: true })
})

it('applies lower limits without interruption and fills slots as limits increase', async () => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 2, 5_000, agy)
  const jobs = ['first', 'second', 'third'].map((id) => scheduler!.enqueue(scopedTicket(id)))
  jobs.push(scheduler.enqueue(scopedTicket('agy', ['agy'], 'agy')))
  await vi.waitFor(() => expect(codex.order).toEqual(['first', 'second']))

  scheduler.setLimits({ maxConcurrent: 1, pools: { codex: 1 } })
  expect(scheduler.load()).toMatchObject({ active: 2, queued: 2 })
  expect(scheduler.pressure()).toMatchObject({ remaining: 0, reasons: { global: 2 } })
  expect([...codex.pending.keys()]).toEqual(['first', 'second'])
  codex.ready('first')
  expect(await jobs[0]).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(scheduler!.load()).toMatchObject({ active: 1, queued: 2 }))

  scheduler.setLimits({ maxConcurrent: 3 })
  expect(scheduler.load()).toMatchObject({ active: 2, byKind: { codex: 1, agy: 1, ds: 0 }, queued: 1 })
  expect(scheduler.pressure()).toMatchObject({ remaining: 1, reasons: { codex: 1, global: 0 } })
  expect(store.getTicket('third')?.state).toBe('queued')
  scheduler.setLimits({ pools: { codex: 2 } })
  expect(scheduler.load()).toMatchObject({ active: 3, byKind: { codex: 2, agy: 1, ds: 0 }, queued: 0 })
  await vi.waitFor(() => {
    expect(codex.order).toEqual(['first', 'second', 'third'])
    expect(agy.order).toEqual(['agy'])
  })
  codex.ready('second')
  codex.ready('third')
  agy.ready('agy')
  expect((await Promise.all(jobs)).every(({ ok }) => ok)).toBe(true)
})

it('normalizes limits to positive integers and preserves omitted pools', () => {
  scheduler = schedule(new FakeAdapter(), 4)
  scheduler.setLimits({ maxConcurrent: 3.8, pools: { codex: -2, ds: 5.9 } })
  scheduler.setLimits({ maxConcurrent: NaN, pools: { ds: Infinity } })
  expect(scheduler.load().limits).toEqual({ maxConcurrent: 3, pools: { codex: 1, agy: 1, ds: 5 } })
})

it.each([1, 2])('schedules mixed pools with a global limit of %d', async (maxConcurrent) => {
  const agy = new FakeAdapter('agy')
  const codex = new FakeAdapter('codex')
  scheduler = schedule(agy, maxConcurrent, 5_000, codex)
  const first = scheduler.enqueue(scopedTicket('first', ['first'], 'agy'))
  const second = scheduler.enqueue(scopedTicket('second', ['second'], 'agy'))
  const third = scheduler.enqueue(scopedTicket('third'))
  await vi.waitFor(() => expect(agy.order).toEqual(['first']))
  if (maxConcurrent === 2) {
    await vi.waitFor(() => expect(codex.order).toEqual(['third']))
    expect(store.getTicket('second')?.state).toBe('queued')
    codex.ready('third')
  } else {
    expect(codex.order).toEqual([])
  }
  await scheduler.cancel('first', 'Release the Antigravity slot')
  await vi.waitFor(() => expect(agy.order).toEqual(['first', 'second']))
  if (maxConcurrent === 1) expect(codex.order).toEqual([])
  agy.ready('second')
  await vi.waitFor(() => expect(codex.order).toEqual(['third']))
  codex.ready('third')
  await Promise.all([first, second, third])
})

it('resumes with the stored ID and appends the recovery note after the original brief', async () => {
  const target = ticket('recover')
  store.updateTicket(target.id, { state: 'running', attempts: 1, externalId: 'previous-thread' })
  const recovered = store.recoverLegacyRun(target.id)!
  const adapter = new FakeAdapter()
  const resume = vi.fn(async (_spec: StartSpec, externalId: string): Promise<RunHandle> => ({
    externalId, done: Promise.resolve({ ok: true, finalText: '{}', report: { state: 'ready', summary: 'Resumed' } }),
    async cancel() {},
  }))
  scheduler = schedule(Object.assign(adapter, { resume }), 1)

  expect(await scheduler.enqueue(recovered)).toMatchObject({ ok: true })
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({ cwd: target.cwd }), 'previous-thread')
  expect(resume.mock.calls[0][0].prompt).toMatch(/^\[任务\] recover\n/)
  expect(resume.mock.calls[0][0].prompt.endsWith(recoveryNote)).toBe(true)
  expect(adapter.order).toEqual([])
  expect(store.getTicket(target.id)).toMatchObject({ attempts: 2, externalId: 'previous-thread', state: 'ready' })
  const runId = store.getTicket(target.id)!.currentRunId!
  const metadata = { promptVersion: templateVersion, promptFragments: ['base', 'recovery'] }
  expect(store.getRun(runId)).toMatchObject(metadata)
  expect(trace.read(target.id)).toContainEqual(expect.objectContaining({ event: 'launch', runId, ...metadata }))
})

it('falls back to start when resume explicitly reports that the session is missing', async () => {
  const target = ticket('fallback')
  store.updateTicket(target.id, { state: 'running', attempts: 2, externalId: 'missing-thread' })
  const recovered = store.recoverLegacyRun(target.id)!
  const adapter = new FakeAdapter()
  const start = vi.spyOn(adapter, 'start')
  const audit = vi.spyOn(store, 'appendAudit')
  const resume = async (): Promise<RunHandle> => {
    return { externalId: '', done: Promise.resolve(failure(resumeUnavailable, 'Session missing', 'resume-unavailable')), async cancel() {} }
  }
  scheduler = schedule(Object.assign(adapter, { resume }), 1)

  const result = scheduler.enqueue(recovered)
  await vi.waitFor(() => expect(adapter.order).toEqual([target.id]))
  expect(start.mock.calls[0][0].prompt.endsWith(recoveryNote)).toBe(true)
  expect(audit).toHaveBeenCalledWith(target.id, 'scheduler', 'resume_fallback', 'Session missing')
  adapter.ready(target.id)
  expect(await result).toMatchObject({ ok: true })
  expect(store.getTicket(target.id)).toMatchObject({ attempts: 3, externalId: 'thread-fallback' })
  const launches = trace.read(target.id).filter(({ event }) => event === 'launch')
  expect(launches).toHaveLength(2)
  expect(launches[0].runId).not.toBe(launches[1].runId)
  for (const { runId } of launches) {
    expect(store.getRun(runId!)).toMatchObject({ promptVersion: templateVersion, promptFragments: ['base', 'recovery'] })
  }
})

it.each(['Codex config could not be loaded', 'ECONNRESET'])('keeps a resume exception without starting a new session: %s', async (message) => {
  const target = ticket('resume-error')
  store.updateTicket(target.id, { state: 'running', attempts: 1, externalId: 'saved-thread' })
  const recovered = store.recoverLegacyRun(target.id)!
  const adapter = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  const resume = vi.fn(async () => { throw new Error(message) })
  scheduler = schedule(Object.assign(adapter, { resume }), 1, 5_000, agy, fallback)
  expect(await scheduler.enqueue(recovered)).toMatchObject({ ok: false, error: { message } })
  expect(resume).toHaveBeenCalledOnce()
  expect(adapter.order).toEqual([])
  expect(agy.order).toEqual([])
  expect(store.getTicket(target.id)).toMatchObject({ externalId: 'saved-thread', state: 'failed', attempts: 2 })
  expect(store.latestReport(target.id)?.summary).toBe(message)
})

it('detaches unstarted jobs on close while cancelling the running job', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 1)
  const running = scheduler.enqueue(ticket('running'))
  await vi.waitFor(() => expect(adapter.order).toEqual(['running']))
  const continued = store.updateTicket(ticket('continued').id, { state: 'waiting' })
  const continuation = store.appendInput(continued.id, { requestId: 'continue', text: 'Keep this input' })
  if (continuation.status !== 200 || !continuation.queued) throw new Error('Expected a queued continuation')
  const queued = scheduler.enqueue(continuation.queued)
  const before = store.getTicket(continued.id)
  const audit = store.listAudit(continued.id, 10)
  expect(scheduler.load()).toMatchObject({ paused: false, active: 1, queued: 1 })
  await scheduler.close()

  expect(await queued).toMatchObject({ ok: false, error: { code: 'scheduler_closed' } })
  expect(await running).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(store.getTicket(continued.id)).toEqual(before)
  expect(before).toMatchObject({ state: 'queued', generation: 1, attempts: 0 })
  expect(store.continuationForTicket(before!)?.text).toBe('Keep this input')
  expect(store.listAudit(continued.id, 10)).toEqual(audit)
  expect(scheduler.load()).toMatchObject({ active: 0, queued: 0 })
  expect(adapter.order).toEqual(['running'])
})

it('rechecks a blocked run, preserves its lease while unverified and continues once when it is gone', async () => {
  const target = ticket('recheck')
  const old = store.beginRun(target, 'old-host')!
  store.updateRun(old, { pid: 123, pidStart: '456', externalId: 'old-thread' })
  expect(store.recoverRun(old, 'unknown')).toBe(true)
  const probe = vi.fn<NonNullable<AgentAdapter['probe']>>().mockResolvedValueOnce('alive').mockResolvedValueOnce('gone')
  const adapter = Object.assign(new FakeAdapter(), { probe })
  scheduler = schedule(adapter, 1)
  const input = { requestId: 'follow-up', text: 'Continue after recovery' }

  expect(await scheduler.recheck(target.id)).toMatchObject({
    status: 200, body: { state: 'blocked', probe: 'alive', reason: expect.stringContaining('pid 123') },
  })
  expect(probe).toHaveBeenCalledWith(expect.objectContaining({ cwd: target.cwd, hostId: 'old-host', pid: 123, pidStart: '456' }), 'old-thread')
  expect(store.getRun(old)).toMatchObject({ outcome: 'alive', finishedAt: null })
  expect(store.latestReport(target.id)?.summary).toContain('pid 123')
  expect(store.listAudit(target.id, 1)[0]).toMatchObject({ action: 'recheck_blocked' })
  expect(store.appendInput(target.id, input)).toEqual({ status: 409 })
  expect(adapter.order).toEqual([])

  scheduler.setPaused(true)
  expect(await scheduler.recheck(target.id)).toMatchObject({ status: 200, body: { state: 'queued', probe: 'gone' } })
  expect(store.getRun(old)).toMatchObject({ outcome: 'recovered', finishedAt: expect.any(Number) })
  expect(store.listAudit(target.id, 10)).toContainEqual(expect.objectContaining({ action: 'recovered' }))
  const queued = store.getTicket(target.id)!
  expect(queued).toMatchObject({ state: 'queued', generation: 2, attempts: 1 })
  expect(queued.currentRunId).toBeUndefined()
  expect(await scheduler.recheck(target.id)).toMatchObject({ status: 409 })
  expect(scheduler.load().queued).toBe(1)

  scheduler.setPaused(false)
  await vi.waitFor(() => expect(adapter.order).toEqual([target.id]))
  const resumed = store.getTicket(target.id)!
  expect(resumed).toMatchObject({ state: 'running', generation: 2, attempts: 2 })
  expect(resumed.currentRunId).not.toBe(old)
  adapter.ready(target.id)
  await vi.waitFor(() => expect(store.getTicket(target.id)?.state).toBe('ready'))
  const continuation = store.appendInput(target.id, input)
  if (continuation.status !== 200 || !continuation.queued) throw new Error('Expected a queued continuation')
  const started = vi.spyOn(adapter, 'start')
  const continued = scheduler.enqueue(continuation.queued)
  await vi.waitFor(() => expect(started).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    prompt: expect.stringContaining(input.text),
  })))
  adapter.ready(target.id)
  await expect(continued).resolves.toMatchObject({ ok: true })
})

it.each([
  { method: 'continuationForTicket', status: 500 },
  { method: 'beginRun', status: 200 },
] as const)('keeps a ticket retryable when recheck scheduling fails at $method', async ({ method, status }) => {
  const target = ticket('recheck-enqueue-error')
  const old = store.beginRun(target, 'old-host')!
  expect(store.recoverRun(old, 'unknown')).toBe(true)
  const adapter = Object.assign(new FakeAdapter(), { probe: async (): Promise<RunProbe> => 'gone' })
  scheduler = schedule(adapter, 1)
  vi.spyOn(store, method).mockImplementationOnce(() => { throw new Error('injected enqueue failure') })

  expect(await scheduler.recheck(target.id)).toMatchObject({ status })
  await vi.waitFor(() => expect(store.getTicket(target.id)).toMatchObject({ state: 'failed', generation: 2, attempts: 1 }))
  expect(store.latestReport(target.id)).toMatchObject({ state: 'failed', summary: expect.stringContaining('可重试') })
  expect(store.listAudit(target.id, 5)).toContainEqual(expect.objectContaining({
    action: 'failed', detail: expect.stringContaining('recheck_enqueue_failed: Error: injected enqueue failure'),
  }))
  expect(store.getRun(old)).toMatchObject({ outcome: 'recovered', finishedAt: expect.any(Number) })
  expect(adapter.order).toEqual([])
  expect(scheduler.load().queued).toBe(0)

  const retry = store.retryTicket(target.id, { requestId: 'retry-failed-recheck' })
  if (retry.status !== 200 || !retry.queued) throw new Error('Expected a retryable ticket')
  const result = scheduler.enqueue(retry.queued)
  await vi.waitFor(() => expect(adapter.order).toEqual([target.id]))
  adapter.ready(target.id)
  await expect(result).resolves.toMatchObject({ ok: true })
  expect(store.getTicket(target.id)).toMatchObject({ state: 'ready', generation: 3, attempts: 1 })
})

it('rejects an old probe result after a concurrent recheck has launched a new run', async () => {
  const target = ticket('stale-probe')
  const old = store.beginRun(target, 'old-host')!
  expect(store.recoverRun(old, 'alive')).toBe(true)
  const late = Promise.withResolvers<RunProbe>()
  const probe = vi.fn<NonNullable<AgentAdapter['probe']>>().mockReturnValueOnce(late.promise).mockResolvedValueOnce('gone')
  const adapter = Object.assign(new FakeAdapter(), { probe })
  scheduler = schedule(adapter, 1)
  const stale = scheduler.recheck(target.id)
  expect(await scheduler.recheck(target.id)).toMatchObject({ status: 200, body: { state: 'queued', probe: 'gone' } })
  await vi.waitFor(() => expect(adapter.order).toEqual([target.id]))
  const current = store.getTicket(target.id)!
  late.resolve('unknown')
  expect(await stale).toMatchObject({ status: 409 })
  expect(store.getTicket(target.id)).toEqual(current)
  expect(store.getRun(old)).toMatchObject({ outcome: 'recovered' })
  expect(store.finishRun(old, 'ready', { state: 'ready', summary: 'Late result' }, 'Late result')).toBe(false)
  expect(store.listAudit(target.id, 10).filter(({ action }) => action === 'recovered')).toHaveLength(1)
})

it('does not probe tickets without a blocked run or tickets with pending attention', async () => {
  const probe = vi.fn<NonNullable<AgentAdapter['probe']>>()
  scheduler = schedule(Object.assign(new FakeAdapter(), { probe }), 1)
  expect(await scheduler.recheck('missing')).toMatchObject({ status: 404 })
  const plain = ticket('plain')
  expect(await scheduler.recheck(plain.id)).toMatchObject({ status: 409 })
  store.updateTicket(plain.id, { state: 'blocked' })
  expect(await scheduler.recheck(plain.id)).toEqual({ status: 409, body: { error: 'Ticket has no unfinished recovery run' } })
  const historical = ticket('historical')
  const finished = store.beginRun(historical, 'old-host')!
  expect(store.finishRun(finished, 'blocked', { state: 'blocked', summary: 'Old report' }, 'Old report')).toBe(true)
  expect(await scheduler.recheck(historical.id)).toMatchObject({ status: 409 })
  const questioned = ticket('questioned')
  const run = store.beginRun(questioned, 'old-host')!
  expect(store.finishRun(run, 'blocked', { state: 'blocked', summary: 'Waiting', question: { text: 'Proceed?' } }, 'Waiting')).toBe(true)
  expect(await scheduler.recheck(questioned.id)).toMatchObject({ status: 409 })
  expect(probe).not.toHaveBeenCalled()
  expect(store.pendingAttention(questioned.id)).toMatchObject({ question: 'Proceed?' })
})

it('cancels queued and running work without launching the queued ticket', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 1)
  const running = scheduler.enqueue(ticket('running'))
  const queued = scheduler.enqueue(ticket('queued'))
  await vi.waitFor(() => expect(adapter.order).toEqual(['running']))
  expect(await scheduler.cancel('queued', 'No longer needed')).toBe(true)
  expect(await scheduler.cancel('running', 'Stop now')).toBe(true)
  expect(await scheduler.cancel('running', 'Again')).toBe(false)
  expect(await queued).toEqual(failure('cancelled', 'No longer needed'))
  expect(await running).toEqual(failure('cancelled', 'Stop now', 'cancelled'))
  expect(store.listTickets({ state: 'cancelled' }).map(({ attempts }) => attempts)).toEqual([1, 0])
  expect(trace.read('queued').map(({ event }) => event)).toEqual(['finished', 'report', 'cancelled', 'queued'])
  expect(trace.read('running', 3).map(({ event }) => event)).toEqual(['finished', 'report', 'cancelled'])
  expect(adapter.pending.size).toBe(0)
})

it('reports a non-retryable timeout and releases the slot after cancellation', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 1, 100)
  const timed = scheduler.enqueue(ticket('timed'))
  const next = scheduler.enqueue(ticket('next'))
  expect(await timed).toEqual(failure('timeout', 'Timed out after 100 ms', 'timeout'))
  await vi.waitFor(() => expect(adapter.pending.has('next')).toBe(true), { interval: 5 })
  adapter.ready('next')
  expect(await next).toMatchObject({ ok: true })
  expect(adapter.peak).toBe(1)
  expect(store.getTicket('timed')?.state).toBe('failed')
  expect(store.latestReport('timed')).toEqual({ state: 'failed', summary: 'Timed out after 100 ms' })
  const { runId, generation } = store.latestReportView('timed')!
  expect(store.getRun(runId!)?.generation).toBe(generation)
  expect(trace.read('timed').find(({ event }) => event === 'error')).toMatchObject({
    ticketId: 'timed', code: 'timeout', runId, generation: 1,
  })
  expect(trace.read('timed', 3).map(({ event }) => event)).toEqual(['finished', 'report', 'timeout'])
  const timeoutAudit = store.listAudit('timed', 100).find(({ action }) => action === 'timeout')
  expect(JSON.parse(timeoutAudit!.detail)).toMatchObject({
    reason: 'duration', code: 'timeout', timeoutMs: 100, maxDurationMs: 100,
  })
  expect(trace.read('timed')).toContainEqual(expect.objectContaining({
    event: 'timeout', reason: 'duration', timeoutMs: 100,
  }))
})

const networkFailure = executorFailure('network', 'Connection reset', 'ECONNRESET')
const idleSlots = { active: 0, byKind: { codex: 0, agy: 0, ds: 0 }, queued: 0 }

it.each([
  { maxConcurrent: 1, codex: 1, repoConcurrency: 0 },
  { maxConcurrent: 2, codex: 1, repoConcurrency: 0 },
  { maxConcurrent: 2, codex: 2, repoConcurrency: 1 },
])('releases retry slots and redispatches in FIFO order with limits %o', async ({ maxConcurrent, codex, repoConcurrency }) => {
  vi.useFakeTimers()
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, maxConcurrent, 120_000, undefined, undefined, { repoConcurrency })
  scheduler.setLimits({ pools: { codex } })
  try {
    const first = scopedTicket('a')
    const a = scheduler.enqueue(first)
    const b = scheduler.enqueue(scopedTicket('b'))
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.order).toEqual(['a'])
    const { currentRunId, generation } = store.getTicket('a')!
    adapter.pending.get('a')!(networkFailure)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(adapter.order).toEqual(['a', 'b'])
    expect(scheduler.load()).toMatchObject({ active: 1, byKind: { codex: 1 }, queued: 0 })
    expect(scheduler.pressure().backoff).toEqual([{ code: 'network', count: 1 }])
    expect(scheduler.enqueue(first)).toBe(a)
    expect(store.getTicket('a')).toMatchObject({ state: 'running', currentRunId, generation, attempts: 1 })
    expect(store.getRun(currentRunId!)?.finishedAt).toBeNull()

    const c = scheduler.enqueue(scopedTicket('c'))
    await vi.advanceTimersByTimeAsync(1)
    expect(scheduler.load()).toMatchObject({ active: 1, byKind: { codex: 1 }, queued: 2 })
    expect(scheduler.pressure().backoff).toEqual([])
    expect(store.getTicket('a')).toMatchObject({ currentRunId, attempts: 1 })
    scheduler.setPaused(true)
    adapter.ready('b')
    await expect(b).resolves.toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.order).toEqual(['a', 'b'])
    expect(scheduler.load()).toMatchObject({ active: 0, byKind: { codex: 0 }, queued: 2 })

    scheduler.setPaused(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.order).toEqual(['a', 'b', 'c'])
    adapter.ready('c')
    await expect(c).resolves.toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.order).toEqual(['a', 'b', 'c', 'a'])
    expect(store.getTicket('a')).toMatchObject({ state: 'running', generation: generation + 1, attempts: 2 })
    expect(store.getRun(currentRunId!)?.outcome).toBe('retry')
    adapter.ready('a')
    await expect(a).resolves.toMatchObject({ ok: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.peak).toBe(1)
    expect(scheduler.load()).toMatchObject(idleSlots)
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['cancel', 0], ['close', 0], ['cancel', 15_000], ['close', 15_000],
] as const)('can %s a parked retry after %i ms', async (operation, elapsed) => {
  vi.useFakeTimers()
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 1, 120_000)
  try {
    const result = scheduler.enqueue(ticket('parked'))
    await vi.advanceTimersByTimeAsync(0)
    const { currentRunId } = store.getTicket('parked')!
    scheduler.setPaused(true)
    adapter.pending.get('parked')!(networkFailure)
    await vi.advanceTimersByTimeAsync(elapsed)
    expect(scheduler.load()).toMatchObject({ active: 0, byKind: { codex: 0 }, queued: Number(elapsed > 0) })
    if (operation === 'close') await scheduler.close()
    else expect(await scheduler.cancel('parked')).toBe(true)
    await expect(result).resolves.toMatchObject({ ok: false, error: { code: 'cancelled', category: 'cancelled' } })
    scheduler.setPaused(false)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(adapter.order).toEqual(['parked'])
    expect(store.getTicket('parked')).toMatchObject({ state: 'cancelled', attempts: 1, currentRunId })
    expect(store.getRun(currentRunId!)?.outcome).toBe('cancelled')
    expect(scheduler.load()).toMatchObject(idleSlots)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('applies the existing timeout to a retry waiting for dispatch', async () => {
  vi.useFakeTimers()
  const adapter = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(adapter, 1, 16_000, agy, fallback)
  try {
    const result = scheduler.enqueue(ticket('retry-timeout'))
    await vi.advanceTimersByTimeAsync(0)
    scheduler.setPaused(true)
    adapter.pending.get('retry-timeout')!(networkFailure)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(scheduler.load()).toMatchObject({ active: 0, queued: 1 })
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(result).resolves.toEqual(failure('timeout', 'Timed out after 16000 ms', 'timeout'))
    scheduler.setPaused(false)
    expect(adapter.order).toEqual(['retry-timeout'])
    expect(agy.order).toEqual([])
    expect(scheduler.load()).toMatchObject(idleSlots)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['unsupported_model', 'model_not_found'])('fails only the affected Codex ticket on %s', async (code) => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 1, 5_000, agy, fallback)
  const bad = scheduler.enqueue(ticket('bad-model'))
  const healthy = scheduler.enqueue(ticket('healthy-model'))
  await vi.waitFor(() => expect(codex.order).toEqual(['bad-model']))
  codex.pending.get('bad-model')!(executorFailure('codex_error', 'HTTP 403: Model unavailable', code))
  await expect(bad).resolves.toMatchObject({ ok: false, error: { code: 'model_unavailable', category: 'config', retryable: false } })
  expect(scheduler.circuitState().codex).toEqual({ open: false })
  expect(agy.order).toEqual([])
  expect(store.getTicket('bad-model')).toMatchObject({ state: 'failed', kind: 'codex', attempts: 1, fallbackFrom: undefined })
  expect(store.latestReport('bad-model')).toMatchObject({ state: 'failed', summary: expect.stringMatching(/模型不可用.*检查.*模型配置/) })
  await vi.waitFor(() => expect(codex.order).toEqual(['bad-model', 'healthy-model']))
  codex.ready('healthy-model')
  await expect(healthy).resolves.toMatchObject({ ok: true })
})

it.each(['HTTP 401: authentication failed', 'HTTP 403: forbidden', 'HTTP 429: throttled'])('opens the Codex circuit and hands off on %s', async (message) => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 1, 5_000, agy, fallback)
  const result = scheduler.enqueue(ticket('provider-error'))
  await vi.waitFor(() => expect(codex.order).toEqual(['provider-error']))
  codex.pending.get('provider-error')!(executorFailure('codex_error', message))
  await vi.waitFor(() => expect(agy.order).toEqual(['provider-error']))
  const { codex: circuit, agy: other } = scheduler.circuitState()
  expect(circuit).toMatchObject({ open: true, until: expect.any(Number) })
  expect(other).toEqual({ open: false })
  agy.ready('provider-error')
  await expect(result).resolves.toMatchObject({ ok: true })
  expect(store.getTicket('provider-error')).toMatchObject({ state: 'ready', kind: 'agy', fallbackFrom: 'codex' })
})

it.each<[string, FailureCategory | undefined, boolean]>([
  ['network', 'transient', true], ['provider_unavailable', 'provider', true], ['timeout', 'timeout', false],
  ['codex_error', undefined, false], ['cancelled', 'cancelled', false], ['policy_violation', 'task', false],
  ['invalid_report', 'task', false], ['unsupported_kind', undefined, false], ['circuit_open', undefined, false],
  ['execution_error', undefined, false],
])('classifies fallback for %s (%s)', async (code, category, eligible) => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 1, 5_000, agy, fallback)
  const target = store.updateTicket(ticket('classify').id, { attempts: maxAttempts - 1 })
  const result = scheduler.enqueue(target)
  await vi.waitFor(() => expect(codex.order).toEqual([target.id]))
  const error = { code, message: 'Executor failed', retryable: true, category }
  codex.pending.get(target.id)?.({ ok: false, error })
  if (eligible) {
    await vi.waitFor(() => expect(agy.order).toEqual([target.id]))
    expect(store.getTicket(target.id)).toMatchObject({ kind: 'agy', attempts: 1, fallbackFrom: 'codex' })
    agy.ready(target.id)
    expect(await result).toMatchObject({ ok: true })
  } else {
    expect(await result).toEqual({ ok: false, error })
    expect(store.getTicket(target.id)).toMatchObject({ kind: 'codex', fallbackFrom: undefined })
    expect(agy.order).toEqual([])
  }
})

it.each([
  failure('provider_unavailable', 'Provider unavailable', 'provider'),
  { ok: false as const, error: { ...failure('timeout', 'Timed out', 'timeout').error, processStopped: true as const } },
])('keeps plan tickets on Codex after a fallback-eligible failure ($error.code)', async (outcome) => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 1, 5_000, agy, fallback)
  const target = store.createTicket({
    id: 'plan', title: 'Plan', brief: 'Inspect', kind: 'codex', mode: 'plan', repo: dir, cwd: dir, branch: 'plan',
  })
  const result = scheduler.enqueue(target)
  await vi.waitFor(() => expect(codex.order).toEqual([target.id]))
  codex.pending.get(target.id)?.(outcome)
  expect(await result).toEqual(outcome)
  expect(agy.order).toEqual([])
  expect(store.getTicket(target.id)).toMatchObject({ mode: 'plan', kind: 'codex', state: 'failed', writeScope: 'read-only' })
  expect(trace.read(target.id)).not.toContainEqual(expect.objectContaining({ event: 'fallback' }))
})

it('keeps the executor of an answered ticket when the continuation hits a provider error', async () => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  const target = ticket('answered')
  const runId = store.beginRun(target, 'test-host')!
  const report = { state: 'blocked', summary: 'Awaiting a decision', question: { text: 'Proceed?' } } as const
  expect(store.finishRun(runId, 'blocked', report, report.summary)).toBe(true)
  const { attentionId } = store.pendingAttention(target.id)!
  const answer = store.answer(target.id, { attentionId, requestId: 'answer', answer: 'Yes' })
  if (answer.status !== 200 || !answer.queued) throw new Error('Expected a queued continuation')

  scheduler = schedule(codex, 1, 5_000, agy, fallback)
  const result = scheduler.enqueue(answer.queued)
  await vi.waitFor(() => expect(codex.order).toEqual([target.id]))
  const error = failure('provider_unavailable', 'Provider unavailable', 'provider')
  codex.pending.get(target.id)?.(error)
  expect(await result).toEqual(error)
  expect(agy.order).toEqual([])
  expect(store.getTicket(target.id)).toMatchObject({ state: 'failed', kind: 'codex', generation: 2 })
})

it('exhausts Codex retries before handing off and settles an Antigravity failure once', async () => {
  vi.useFakeTimers()
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  const start = vi.spyOn(agy, 'start')
  scheduler = schedule(codex, 1, 120_000, agy, fallback)
  try {
    const target = ticket('handoff')
    const result = scheduler.enqueue(target)
    await vi.advanceTimersByTimeAsync(0)
    for (const delay of [15_000, 60_000, 0]) {
      expect(agy.order).toEqual([])
      expect(codex.pending.has(target.id)).toBe(true)
      codex.events.get(target.id)?.({ type: 'usage', inputTokens: 7, outputTokens: 3 })
      codex.pending.get(target.id)?.(executorFailure('network', 'private output', 'ECONNRESET'))
      await vi.advanceTimersByTimeAsync(delay)
    }
    expect(codex.order).toEqual([target.id, target.id, target.id])
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: target.cwd,
      prompt: expect.stringMatching(/^\[降级\].*以 network 失败。.*\n\[任务\] handoff\n/),
    }))
    const error = { ...failure('timeout', 'Antigravity timed out'), usage: { totalTokens: 12 } }
    agy.pending.get(target.id)?.(error)
    expect(await result).toEqual(error)
    expect(store.getTicket(target.id)).toMatchObject({ kind: 'agy', fallbackFrom: 'codex', state: 'failed', attempts: 1 })
    expect(store.ticketUsage(target.id)).toEqual({ inputTokens: 21, outputTokens: 9, totalTokens: 42 })
    expect(store.usageByRun(target.id)).toMatchObject([
      { generation: 1, kind: 'codex', totalTokens: 10 }, { generation: 2, kind: 'codex', totalTokens: 10 },
      { generation: 3, kind: 'codex', totalTokens: 10 }, { generation: 4, kind: 'agy', inputTokens: null, totalTokens: 12 },
    ])
    const launches = trace.read(target.id).filter(({ event }) => event === 'launch')
    expect(launches).toHaveLength(4)
    expect(new Set(launches.map(({ runId }) => runId)).size).toBe(4)
    for (const [index, launch] of launches.entries()) {
      const metadata = { promptVersion: templateVersion, promptFragments: index === 0 ? ['base', 'fallback'] : ['base'] }
      expect(launch).toMatchObject(metadata)
      expect(store.getRun(launch.runId!)).toMatchObject(metadata)
    }
    expect(trace.read(target.id).filter(({ event }) => event === 'fallback')).toEqual([expect.objectContaining({
      from: 'codex', to: 'agy', code: 'network', kind: 'codex', attempt: 3,
    })])
    expect(store.listAudit(target.id, 10).filter(({ action }) => action === 'fallback')).toEqual([expect.objectContaining({
      detail: JSON.stringify({ from: 'codex', to: 'agy', code: 'network', category: 'transient' }),
    })])
    expect(start.mock.calls[0][0].prompt).not.toContain('private output')
    const retry = { requestId: 'correct-handoff', expectedGeneration: 4 }
    expect(store.retryTicket(target.id, { ...retry, overrides: { model: 'fixed', effort: 'high' } }))
      .toEqual({ status: 409, code: 'invalid_retry_model' })
    const corrected = store.retryTicket(target.id, { ...retry, overrides: { model: 'fixed' } })
    if (corrected.status !== 200 || !corrected.queued) throw new Error('Expected a queued correction')
    const retried = scheduler.enqueue(corrected.queued)
    await vi.advanceTimersByTimeAsync(0)
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'fixed', effort: undefined }))
    agy.ready(target.id)
    expect((await retried).ok).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it.each([undefined, false])('keeps eligible provider failures on Codex with fallback.enabled=%s', async enabled => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 1, 5_000, agy, Config({ stateDir: dir, fallback: enabled === undefined ? undefined : { enabled } }).fallback)
  const result = scheduler.enqueue(ticket('disabled'))
  await vi.waitFor(() => expect(codex.order).toEqual(['disabled']))
  const error = failure('provider_unavailable', 'Provider unavailable', 'provider')
  codex.pending.get('disabled')?.(error)
  expect(await result).toEqual(error)
  expect(store.getTicket('disabled')).toMatchObject({ kind: 'codex', state: 'failed', fallbackFrom: undefined })
  expect(agy.order).toEqual([])
})

it('does not retry an unclassified Codex error even if a legacy adapter marks it retryable', async () => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 1, 5_000, agy, fallback)
  const target = ticket('unknown-exit')
  const pending = scheduler.enqueue(target)
  await vi.waitFor(() => expect(codex.order).toEqual([target.id]))
  const error = { code: 'codex_error', message: 'Unexpected exit', retryable: true }
  codex.pending.get(target.id)?.({ ok: false, error })
  expect(await pending).toEqual({ ok: false, error })
  expect(store.getTicket(target.id)).toMatchObject({ attempts: 1, state: 'failed' })
  expect(agy.order).toEqual([])
})

it('keeps a failed task report with Codex', async () => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 1, 5_000, agy, fallback)
  const result = scheduler.enqueue(ticket('task-failed'))
  await vi.waitFor(() => expect(codex.order).toEqual(['task-failed']))
  const report = { state: 'failed', summary: 'The task did not pass its checks' } as const
  codex.pending.get('task-failed')?.({ ok: true, finalText: JSON.stringify(report), report })
  expect(await result).toMatchObject({ ok: true, report })
  expect(store.getTicket('task-failed')).toMatchObject({ kind: 'codex', state: 'failed', fallbackFrom: undefined })
  expect(agy.order).toEqual([])
})

it('queues fallback while paused, clears the old session, then waits for an Antigravity slot', async () => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  const resume = vi.fn(agy.start.bind(agy))
  scheduler = schedule(codex, 2, 5_000, Object.assign(agy, { resume }), fallback)
  const agyJob = scheduler.enqueue(scopedTicket('occupies-agy', ['occupies-agy'], 'agy'))
  const target = scopedTicket('paused')
  const job = scheduler.enqueue(target)
  await vi.waitFor(() => expect(store.getTicket(target.id)?.externalId).toBe(`thread-${target.id}`))
  scheduler.setPaused(true)
  codex.pending.get(target.id)?.(executorFailure('codex_error', 'HTTP 401'))
  await vi.waitFor(() => expect(scheduler!.load()).toMatchObject({ active: 1, queued: 1, paused: true }))
  const queued = store.getTicket(target.id)!
  expect(queued).toMatchObject({ kind: 'agy', fallbackFrom: 'codex', state: 'queued', attempts: 0, externalId: undefined })
  expect(scheduler.enqueue(queued)).toBe(job)
  scheduler.setPaused(false)
  expect(agy.order).toEqual(['occupies-agy'])
  agy.ready('occupies-agy')
  await agyJob
  await vi.waitFor(() => expect(agy.order).toEqual(['occupies-agy', target.id]))
  expect(resume).not.toHaveBeenCalled()
  agy.ready(target.id)
  expect(await job).toMatchObject({ ok: true })
})

it.each([false, true])('hands off a scheduler timeout unless the user cancels while it stops (%s)', async (cancel) => {
  vi.useFakeTimers()
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  const stop = vi.fn(async () => {})
  const done = Promise.withResolvers<RunResult>()
  vi.spyOn(codex, 'start').mockResolvedValue({ externalId: '', done: done.promise, cancel: stop })
  scheduler = schedule(codex, 1, 100, agy, fallback)
  try {
    const job = scheduler.enqueue(ticket('timed-fallback'))
    await vi.advanceTimersByTimeAsync(100)
    expect(stop).toHaveBeenCalledOnce()
    expect(agy.order).toEqual([])
    const cancelling = cancel ? scheduler.cancel('timed-fallback', 'Stop now') : undefined
    const stopped = failure('timeout', 'Process stopped', 'timeout')
    stopped.error.processStopped = true
    done.resolve(stopped)
    await vi.advanceTimersByTimeAsync(0)
    if (cancel) {
      expect(await cancelling).toBe(true)
      expect(await job).toEqual(failure('cancelled', 'Stop now', 'cancelled'))
      expect(agy.order).toEqual([])
    } else {
      expect(agy.order).toEqual(['timed-fallback'])
      agy.ready('timed-fallback')
      expect(await job).toMatchObject({ ok: true })
      expect(trace.read('timed-fallback')).toContainEqual(expect.objectContaining({ event: 'fallback', code: 'timeout' }))
    }
  } finally {
    done.resolve(failure('cancelled', 'Test finished'))
    vi.useRealTimers()
  }
})

it('traces retry attempts and tool metadata without recording arguments or failure output', async () => {
  vi.useFakeTimers()
  const adapter = new FakeAdapter('agy')
  const start = adapter.start.bind(adapter)
  vi.spyOn(adapter, 'start').mockImplementation(async (spec) => {
    const handle = await start(spec)
    spec.onEvent({ type: 'tool_call', toolCall: {
      toolCallId: 'tool-id', name: 'run_command', args: { CommandLine: 'private command' },
    }, status: 'completed' })
    return handle
  })
  scheduler = schedule(adapter, 1, 30_000)
  try {
    const job = scheduler.enqueue(ticket('retry', 'agy'))
    await vi.advanceTimersByTimeAsync(0)
    adapter.pending.get('retry')?.(executorFailure('network', 'private output', 'ECONNRESET'))
    await vi.advanceTimersByTimeAsync(15_000)
    adapter.ready('retry')
    await expect(job).resolves.toMatchObject({ ok: true })
    const entries = trace.read('retry').reverse().map(({ event, attempt }) => [event, attempt])
    expect(entries).toEqual([
      ['queued', 0], ['launch', 1], ['started', 1], ['tool', 1], ['retry', 1],
      ['launch', 2], ['started', 2], ['tool', 2], ['report', 2], ['finished', 2],
    ])
    expect(trace.read('retry')).toContainEqual(expect.objectContaining({ event: 'tool', name: 'run_command', status: 'completed' }))
    expect(JSON.stringify(trace.read('retry'))).not.toContain('private')
  } finally {
    vi.useRealTimers()
  }
})

it('ignores a late result and events from the prior generation after a new report is saved', async () => {
  const old = new FakeAdapter()
  const start = vi.spyOn(old, 'start')
  scheduler = schedule(old, 1)
  const target = ticket('stale')
  const pending = scheduler.enqueue(target)
  await vi.waitFor(() => expect(old.order).toEqual([target.id]))
  const oldRunId = store.getTicket(target.id)!.currentRunId!
  // The previous executor can finish while its delivery is still pending.
  expect(store.recoverRun(oldRunId, 'gone')).toBe(true)
  const nextAdapter = new FakeAdapter()
  const replacement = schedule(nextAdapter, 1)
  try {
    const next = replacement.enqueue(store.getTicket(target.id)!)
    await vi.waitFor(() => expect(nextAdapter.order).toEqual([target.id]))
    nextAdapter.ready(target.id)
    expect(await next).toMatchObject({ ok: true })
    const latest = store.getTicket(target.id)
    expect(latest).toMatchObject({ generation: 2, state: 'ready', externalId: 'thread-stale' })

    expect(await scheduler.cancel(target.id, 'Late cancel')).toBe(false)
    old.pending.get(target.id)!({ ok: true, finalText: '', report: { state: 'failed', summary: 'Old report' } })
    start.mock.calls[0][0].onEvent({ type: 'started', externalId: 'old-thread' })
    expect(await pending).toMatchObject({ ok: false, error: { code: 'stale_result' } })
    expect(store.getTicket(target.id)).toEqual(latest)
    expect(store.listReports(target.id, 5)).toEqual([{ state: 'ready', summary: target.id }])
    expect(store.listAudit(target.id, 10)).toContainEqual(expect.objectContaining({
      action: 'stale_result', detail: expect.stringContaining(oldRunId),
    }))
    expect(trace.read(target.id)).toContainEqual(expect.objectContaining({ event: 'stale_result', runId: oldRunId }))
  } finally {
    await replacement.close()
    start.mockRestore()
  }
})

it('keeps a cold catalog lookup out of the slot, dispatches at its budget and ignores late completion', async () => {
  vi.useFakeTimers()
  try {
    const cold = Promise.withResolvers<void>()
    const refresh = vi.fn(() => cold.promise)
    const adapter = new FakeAdapter()
    const agy = new FakeAdapter('agy')
    scheduler = schedule(adapter, 1, 5_000, agy, undefined, {
      modelCatalog: { current: () => ({ ...catalog, codex: [] }), refresh },
      modelSettings: () => ({ codex: { model: 'known' } }),
    })
    const slow = scheduler.enqueue(ticket('slow'))
    const fast = scheduler.enqueue(ticket('fast', 'agy'))
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledExactlyOnceWith('codex')
    expect(scheduler.pressure().reasons.catalog).toBe(1)
    expect(agy.order).toEqual(['fast'])
    agy.ready('fast')
    await fast
    await vi.advanceTimersByTimeAsync(999)
    expect(adapter.order).toEqual([])
    expect(scheduler.load()).toMatchObject({ active: 0, queued: 1 })
    await vi.advanceTimersByTimeAsync(1)
    expect(adapter.order).toEqual(['slow'])
    cold.resolve()
    adapter.ready('slow')
    expect((await slow).ok).toBe(true)
    expect(adapter.order).toEqual(['slow'])
  } finally {
    vi.useRealTimers()
  }
})

it('cancels a queued DS catalog wait without waiting for or launching the executor', async () => {
  const adapter = new FakeAdapter('ds')
  const cold = Promise.withResolvers<void>()
  const refresh = vi.fn(() => cold.promise)
  scheduler = schedule(adapter, 1, 5_000, undefined, undefined, {
    modelCatalog: { current: () => ({ ...catalog, ds: [] }), refresh },
    modelSettings: () => ({ ds: { model: 'known' } }),
  })
  const result = scheduler.enqueue(ticket('cancel-probe', 'ds'))
  expect(refresh).toHaveBeenCalledExactlyOnceWith('ds')
  expect(await scheduler.cancel('cancel-probe')).toBe(true)
  expect(await result).toMatchObject({ error: { code: 'cancelled' } })
  cold.resolve()
  expect(scheduler.load()).toMatchObject({ active: 0, queued: 0 })
  expect(adapter.order).toEqual([])
})

it('uses stale data immediately for dispatch and for known effort conflicts during a slow refresh', async () => {
  const adapter = new FakeAdapter()
  const cold = Promise.withResolvers<void>()
  const stale = { state: 'stale' as const, updatedAt: 123 }
  let effort = 'high' as 'high' | 'low'
  scheduler = schedule(adapter, 1, 5_000, undefined, undefined, {
    modelCatalog: { current: () => catalog, refresh: () => cold.promise, status: () => ({ codex: stale, ds: stale, agy: stale }) },
    modelSettings: () => ({ codex: { model: 'known', effort } }),
  })
  const invalid = scheduler.enqueue(ticket('invalid-cache'))
  await vi.waitFor(() => expect(store.getTicket('invalid-cache')?.state).toBe('failed'), { timeout: 400 })
  expect(await invalid).toMatchObject({ error: { code: 'model_effort_unsupported' } })
  effort = 'low'
  const next = scheduler.enqueue(ticket('cached'))
  await vi.waitFor(() => expect(adapter.order).toEqual(['cached']), { timeout: 400 })
  adapter.ready('cached')
  expect((await next).ok).toBe(true)
  cold.resolve()
})

it('persists DS evidence per run and displays the reason until recheck confirms the turn end', async () => {
  const turn = { promptId: 'only-this-turn', preset: 'standard', capability: 'native' as const }
  const target = ticket('ds-proof', 'ds')
  const runId = store.beginRun(target, 'old-host')!
  store.updateRun(runId, { dsTurn: turn, externalId: 'fleet-ds-proof' })
  const probe = vi.fn<NonNullable<AgentAdapter['probe']>>()
    .mockResolvedValueOnce({ probe: 'unknown', reason: 'DS 会话空闲，缺少本轮结束证据' })
    .mockResolvedValueOnce({ probe: 'gone', endSeq: 17 })
  const adapter = Object.assign(new FakeAdapter('ds'), { probe })
  scheduler = schedule(adapter, 1)
  scheduler.setPaused(true)
  await scheduler.recover(new AbortController().signal)
  expect(store.getRun(runId)).toMatchObject({ dsTurn: turn, finishedAt: null, outcome: 'unknown' })
  expect(store.latestReport(target.id)?.summary).toContain('空闲')
  expect(await scheduler.recheck(target.id)).toMatchObject({ body: { state: 'queued', probe: 'gone' } })
  expect(store.getRun(runId)).toMatchObject({ dsTurn: { ...turn, endSeq: 17 }, outcome: 'recovered' })
  expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ dsTurn: turn }), 'fleet-ds-proof')
  expect(adapter.order).toEqual([])
})

it('checks the active binding before aborting and replays cancellations after settlement', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 1)
  const target = ticket('cancel-binding')
  const done = scheduler.enqueue(target)
  await vi.waitFor(() => expect(adapter.pending.has(target.id)).toBe(true))
  const request = { expectedGeneration: 1, expectedRunId: store.getTicket(target.id)!.currentRunId, requestId: 'cancel' }
  expect(await scheduler.cancel(target.id, 'Stop', { ...request, expectedGeneration: 0 })).toEqual({ currentGeneration: 1 })
  expect(await scheduler.cancel(target.id, 'Stop', { ...request, expectedRunId: 'old' })).toEqual({ currentGeneration: 1 })
  expect(adapter.pending.has(target.id)).toBe(true)
  const cancel = () => scheduler!.cancel(target.id, 'Stop', request)
  expect(await Promise.all([cancel(), cancel()])).toEqual([true, true])
  expect(await done).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(await cancel()).toBe(true)
  expect(store.listReports(target.id, 10)).toHaveLength(1)

  const queued = ticket('queued-binding')
  const before = { expectedGeneration: 0, expectedRunId: null, requestId: 'queued-cancel' }
  expect(await scheduler.cancel(queued.id, 'Stop', before)).toBe(true)
  expect(await scheduler.cancel(queued.id, 'Stop', before)).toBe(true)
  expect(await scheduler.cancel(queued.id, 'Stop', { ...before, requestId: 'another' })).toEqual({ currentGeneration: 1 })
})

it.each(['retry', 'input'] as const)('protects automatic answer retries but permits fallback after independent %s', async action => {
  vi.useFakeTimers()
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  const start = vi.spyOn(codex, 'start')
  const target = ticket('answer-chain')
  const initial = store.beginRun(target, 'host')!
  store.finishRun(initial, 'blocked', { state: 'blocked', summary: 'Question', question: { text: 'Proceed?' } }, 'Ask')
  const { attentionId } = store.pendingAttention(target.id)!
  store.answer(target.id, { attentionId, requestId: 'answer', answer: 'Old decision' })
  scheduler = schedule(codex, 1, 120_000, agy, fallback)
  try {
    const run = scheduler.enqueue(store.getTicket(target.id)!)
    await vi.advanceTimersByTimeAsync(0)
    for (const delay of [15_000, 60_000, 0]) {
      const { currentRunId } = store.getTicket(target.id)!
      expect(store.answerForRun(currentRunId!)?.answer).toBe('Old decision')
      codex.pending.get(target.id)!(executorFailure('network', 'ECONNRESET'))
      await vi.advanceTimersByTimeAsync(delay)
    }
    expect(await run).toMatchObject({ ok: false })
    expect(agy.order).toEqual([])
    expect(trace.read(target.id)).toContainEqual(expect.objectContaining({
      event: 'fallback_denied', reason: expect.stringContaining('回答续跑'),
    }))
    expect(store.listAudit(target.id, 10)).toContainEqual(expect.objectContaining({
      action: 'fallback_denied', detail: expect.stringContaining('回答续跑'),
    }))
    if (action === 'retry') {
      expect(store.retryTicket(target.id, { requestId: 'retry' }).status).toBe(200)
    } else {
      store.updateTicket(target.id, { state: 'ready' })
      expect(store.appendInput(target.id, { requestId: 'input', text: 'Independent' }).status).toBe(200)
    }
    const next = scheduler.enqueue(store.getTicket(target.id)!)
    await vi.advanceTimersByTimeAsync(0)
    expect(start.mock.calls.at(-1)![0].prompt).not.toContain('Old decision')
    codex.pending.get(target.id)!(failure('provider_unavailable', 'Provider unavailable', 'provider'))
    await vi.advanceTimersByTimeAsync(0)
    expect(agy.order).toEqual([target.id])
    agy.ready(target.id)
    expect(await next).toMatchObject({ ok: true })
  } finally {
    vi.useRealTimers()
  }
})

it('does not cancel a replacement run when ownership changes while stopping', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 1)
  const target = ticket('cancel-recovery')
  const done = scheduler.enqueue(target)
  await vi.waitFor(() => expect(adapter.pending.has(target.id)).toBe(true))
  const runId = store.getTicket(target.id)!.currentRunId!
  const request = { requestId: 'stop', expectedRunId: runId, expectedGeneration: 1 }
  const stopping = scheduler.cancel(target.id, 'Stop', request)
  expect(store.recoverRun(runId, 'gone')).toBe(true)
  const replacement = store.beginRun(store.getTicket(target.id)!, 'replacement')!
  expect(await stopping).toBe(false)
  expect(await done).toMatchObject({ error: { code: 'stale_result' } })
  expect(await scheduler.cancel(target.id, 'Stop', request)).toBe(false)
  expect(await scheduler.cancel(target.id, 'Stop', { ...request, requestId: 'new' })).toEqual({ currentGeneration: 2 })
  expect(store.isRunCurrent(replacement)).toBe(true)
})

it('counts each generation once, leaves missing counters null and prevents another launch at the ticket limit', async () => {
  const adapter = new FakeAdapter()
  const budget = Config({ stateDir: dir, budget: { maxTicketTokens: 15 } }).budget
  scheduler = schedule(adapter, 1, 5_000, undefined, undefined, { budget })
  const target = ticket('budget')
  const first = scheduler.enqueue(target)
  await vi.waitFor(() => expect(adapter.order).toHaveLength(1))
  const usage = { inputTokens: 6, outputTokens: 4 }
  adapter.events.get(target.id)!({ type: 'usage', ...usage })
  adapter.pending.get(target.id)!({ ok: true, usage, finalText: '{}', report: { state: 'ready', summary: 'done', usage } })
  await first
  expect(store.ticketUsage(target.id)).toEqual({ ...usage, totalTokens: 10 })
  const follow = store.appendInput(target.id, { requestId: 'add', text: 'continue' })
  if (follow.status !== 200) throw new Error('follow-up rejected')
  const second = scheduler.enqueue(follow.queued!)
  await vi.waitFor(() => expect(adapter.order).toHaveLength(2))
  adapter.events.get(target.id)!({ type: 'usage', totalTokens: 5 })
  adapter.pending.get(target.id)!(failure('failed', 'attempt failed'))
  await second
  const retry = store.retryTicket(target.id, { requestId: 'retry' })
  if (retry.status !== 200) throw new Error('retry rejected')
  expect(await scheduler.enqueue(retry.queued!)).toMatchObject({ ok: false, error: { code: 'ticket_token_limit' } })
  expect(adapter.order).toHaveLength(2)
  expect(store.latestReport(target.id)?.summary).toContain('上限 15')
  expect(store.usageByRun(target.id)).toMatchObject([
    { generation: 1, ...usage, totalTokens: 10 }, { generation: 2, inputTokens: null, outputTokens: null, totalTokens: 5 },
    { generation: 3, inputTokens: null, outputTokens: null, totalTokens: null },
  ])
  expect(store.ticketUsage(ticket('unknown').id)).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null })
})

it.each([false, true])('warns on low quota and only pauses if configured (%s)', async (pause) => {
  const adapter = new FakeAdapter()
  const budget = Config({ stateDir: dir, ...(pause && { budget: { pauseOnLowQuota: true } }) }).budget
  expect(budget).toEqual({ maxTicketTokens: 0, lowQuotaPercent: 10, pauseOnLowQuota: pause })
  scheduler = schedule(adapter, 1, 5_000, undefined, undefined, {
    budget, quota: async () => ({
      codex: { status: 'ok', checkedAt: Date.now(), windows: [{ label: 'week', remainingPercent: 4, usedPercent: 96 }] },
      agy: { status: 'error', checkedAt: 0 }, ds: { status: 'error', checkedAt: 0 },
    }),
  })
  const result = scheduler.enqueue(ticket('low'))
  if (pause) {
    expect(await result).toMatchObject({ ok: false, error: { code: 'low_quota' } })
    expect(adapter.order).toEqual([])
  } else {
    await vi.waitFor(() => expect(adapter.order).toEqual(['low']))
    adapter.ready('low')
    expect(await result).toMatchObject({ ok: true })
  }
  expect(trace.read('low')).toContainEqual(expect.objectContaining({ event: 'warning', message: expect.stringContaining('4%') }))
})

it('blocks a handoff even when only the input counter reaches the budget', async () => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  const budget = Config({ stateDir: dir, budget: { maxTicketTokens: 12 } }).budget
  scheduler = schedule(codex, 1, 5_000, agy, fallback, { budget })
  const target = ticket('partial')
  const result = scheduler.enqueue(target)
  await vi.waitFor(() => expect(codex.order).toEqual([target.id]))
  codex.events.get(target.id)!({ type: 'error', code: 'provider', message: 'stopped', retryable: false, usage: { inputTokens: 12 } })
  codex.pending.get(target.id)!(failure('provider', 'stopped', 'provider'))
  expect(await result).toMatchObject({ ok: false, error: { code: 'ticket_token_limit' } })
  expect(store.ticketUsage(target.id)).toEqual({ inputTokens: 12, outputTokens: null, totalTokens: null })
  expect(agy.order).toEqual([])
  expect(store.getTicket(target.id)?.kind).toBe('codex')
})

function scheduleIdle(adapter: AgentAdapter, idleTimeoutMs: number, timeoutMs = 5_000,
  progressFingerprint?: ConstructorParameters<typeof Scheduler>[2]['progressFingerprint']): Scheduler {
  return new Scheduler(store, new Map([[adapter.kind, adapter]]), {
    maxConcurrent: 1,
    defaults: new Map([[adapter.kind, { sandbox: 'workspace-write', timeoutMs, idleTimeoutMs }]]),
    trace: (id, event) => trace.append(id, event),
    ...(progressFingerprint && { progressFingerprint }),
  })
}

it('raises idle_timeout after ineffective output and records warning and timeout evidence', async () => {
  vi.useFakeTimers()
  const adapter = new FakeAdapter()
  scheduler = scheduleIdle(adapter, 100)
  try {
    const job = scheduler.enqueue(ticket('idle-stop'))
    await vi.advanceTimersByTimeAsync(0)
    for (let index = 0; index < 5; index++) {
      adapter.events.get('idle-stop')!({ type: 'message', text: 'heartbeat' })
      await vi.advanceTimersByTimeAsync(10)
    }
    expect(adapter.pending.has('idle-stop')).toBe(true)
    await vi.advanceTimersByTimeAsync(60)
    await expect(job).resolves.toMatchObject({ ok: false, error: {
      code: 'idle_timeout', category: 'timeout', message: 'Idle timeout after 100 ms without progress',
    } })
    const audits = store.listAudit('idle-stop', 100)
    expect(audits).toContainEqual(expect.objectContaining({ actor: 'scheduler', action: 'idle_warning' }))
    const timeout = audits.find(({ action }) => action === 'timeout')
    expect(JSON.parse(timeout!.detail)).toMatchObject({
      reason: 'idle', code: 'idle_timeout', timeoutMs: 100, idleTimeoutMs: 100, maxDurationMs: 5_000,
    })
    expect(trace.read('idle-stop')).toContainEqual(expect.objectContaining({
      event: 'timeout', reason: 'idle', timeoutMs: 100,
    }))
  } finally {
    await scheduler?.close()
    scheduler = undefined
    vi.useRealTimers()
  }
})

it('resets idle time on tool calls and new progress reports but not repeated summaries', async () => {
  vi.useFakeTimers()
  const adapter = new FakeAdapter()
  scheduler = scheduleIdle(adapter, 100)
  try {
    const job = scheduler.enqueue(ticket('idle-reset'))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(70)
    adapter.events.get('idle-reset')!({ type: 'tool_call', toolCall: {
      toolCallId: 'tool', name: 'read_file',
    }, status: 'in_progress' })
    await vi.advanceTimersByTimeAsync(70)
    expect(adapter.pending.has('idle-reset')).toBe(true)
    adapter.events.get('idle-reset')!({ type: 'progress', report: { state: 'progress', summary: 'step' } })
    await vi.advanceTimersByTimeAsync(60)
    adapter.events.get('idle-reset')!({ type: 'progress', report: { state: 'progress', summary: 'step' } })
    await vi.advanceTimersByTimeAsync(60)
    await expect(job).resolves.toMatchObject({ ok: false, error: { code: 'idle_timeout', category: 'timeout' } })
  } finally {
    await scheduler?.close()
    scheduler = undefined
    vi.useRealTimers()
  }
})

it('does not reset idle time for duplicate tool updates with unchanged status', async () => {
  vi.useFakeTimers()
  const adapter = new FakeAdapter()
  scheduler = scheduleIdle(adapter, 100)
  try {
    const job = scheduler.enqueue(ticket('idle-tool-duplicate'))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(60)
    adapter.events.get('idle-tool-duplicate')!({ type: 'tool_call', toolCall: {
      toolCallId: 'tool', name: 'read_file',
    }, status: 'in_progress' })
    await vi.advanceTimersByTimeAsync(40)
    adapter.events.get('idle-tool-duplicate')!({ type: 'tool_call_update', toolCallId: 'tool', status: 'in_progress' })
    await vi.advanceTimersByTimeAsync(70)
    await expect(job).resolves.toMatchObject({ ok: false, error: { code: 'idle_timeout', category: 'timeout' } })
  } finally {
    await scheduler?.close()
    scheduler = undefined
    vi.useRealTimers()
  }
})

it('blocks nested orchestration tool events with policy_violation and guard evidence', async () => {
  const adapter = new FakeAdapter('agy')
  scheduler = schedule(adapter, 1)
  const target = ticket('nested-guard', 'agy')
  const job = scheduler.enqueue(target)
  await vi.waitFor(() => expect(adapter.pending.has(target.id)).toBe(true))
  adapter.events.get(target.id)!({ type: 'tool_call', toolCall: {
    toolCallId: 'nested', name: 'collab_tool_call',
  }, status: 'in_progress' })
  await expect(job).resolves.toMatchObject({ ok: false, error: {
    code: 'policy_violation', category: 'task', retryable: false,
  } })
  expect(store.listAudit(target.id, 100)).toContainEqual(expect.objectContaining({
    actor: 'scheduler', action: 'guard_violation',
  }))
  expect(trace.read(target.id)).toContainEqual(expect.objectContaining({
    event: 'guard_violation', rule: 'nested_orchestration', tool: 'collab_tool_call',
  }))
})

it('records guard_unavailable failures from executors', async () => {
  const adapter = new FakeAdapter()
  vi.spyOn(adapter, 'start').mockResolvedValue({ externalId: '',
    done: Promise.resolve(failure('nested_guard_unavailable', 'blocked', 'config')), async cancel() {} })
  scheduler = schedule(adapter, 1)
  await expect(scheduler.enqueue(ticket('guard-unavailable'))).resolves.toMatchObject({ ok: false, error: {
    code: 'nested_guard_unavailable', category: 'config',
  } })
  expect(store.listAudit('guard-unavailable', 100)).toContainEqual(expect.objectContaining({
    actor: 'scheduler', action: 'guard_unavailable',
  }))
})

it.each([0, 2])('skips a conflicting head before claiming a slot or run with repoConcurrency=%i', async repoConcurrency => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 2, 5_000, undefined, undefined, { repoConcurrency })
  const first = scheduler.enqueue(scopedTicket('first', ['src/a']))
  const child = scheduler.enqueue(scopedTicket('child', ['src/a/new.ts']))
  const sibling = scheduler.enqueue(scopedTicket('sibling', ['src/ab']))
  await vi.waitFor(() => expect(adapter.order).toEqual(['first', 'sibling']))
  expect(scheduler.load()).toMatchObject({ active: 2, queued: 1 })
  expect(store.getTicket('child')).toMatchObject({ state: 'queued', currentRunId: undefined, attempts: 0, generation: 0 })
  expect(store.listPathLeases()).toHaveLength(2)
  adapter.ready('first')
  await vi.waitFor(() => expect(adapter.order).toEqual(['first', 'sibling', 'child']))
  adapter.ready('child')
  adapter.ready('sibling')
  expect((await Promise.all([first, child, sibling])).every(result => result.ok)).toBe(true)
  expect(store.listPathLeases()).toEqual([])
})

it.each([
  { a: ['src/a'], b: ['./src/a/'] },
  { a: ['src/a/file'], b: ['src'] },
  { a: ['src/link-a'], b: ['src/a/new'] },
  { a: [], b: ['src'] },
  { a: ['src'], b: ['tsconfig.build.json'] },
  { a: ['packages'], b: ['src'] },
])('serializes conflicting reservations $a and $b across pools and repository aliases', async ({ a, b }) => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  await mkdir(join(dir, 'src/a'), { recursive: true })
  await symlink('a', join(dir, 'src/link-a'))
  await symlink('.', join(dir, 'repo-alias'))
  await mkdir(join(dir, 'packages/lib'), { recursive: true })
  await writeFile(join(dir, 'packages/lib/package.json'), '{}')
  scheduler = schedule(codex, 2, 5_000, agy)
  const first = scheduler.enqueue(scopedTicket('first', a))
  const next = scheduler.enqueue(scopedTicket('next', b, 'agy', join(dir, 'repo-alias')))
  await vi.waitFor(() => expect(codex.order).toEqual(['first']))
  expect(agy.order).toEqual([])
  expect(scheduler.load()).toMatchObject({ active: 1, queued: 1, byKind: { agy: 0 } })
  expect(store.listPathLeases()).toMatchObject([{ ticketId: 'first', runId: store.getTicket('first')!.currentRunId }])
  codex.ready('first')
  await vi.waitFor(() => expect(agy.order).toEqual(['next']))
  agy.ready('next')
  expect((await Promise.all([first, next])).every(result => result.ok)).toBe(true)
  expect(store.listPathLeases()).toEqual([])
})

it('rejects an escaping link before prepare, and releases paths on a prepare error', async () => {
  await symlink('..', join(dir, 'escape'))
  const adapter = new FakeAdapter()
  const prepare = vi.fn(async (task: ReturnType<typeof ticket>) => {
    if (task.id === 'broken') throw new Error('prepare failed')
    return task
  })
  scheduler = schedule(adapter, 2, 5_000, undefined, undefined, { prepare })
  await expect(scheduler.enqueue(scopedTicket('unsafe', ['escape/new']))).resolves.toMatchObject({
    ok: false, error: { code: 'path_lease_error' },
  })
  expect(prepare).not.toHaveBeenCalled()
  expect(store.getTicket('unsafe')).toMatchObject({ state: 'failed', attempts: 0 })
  const broken = scheduler.enqueue(ticket('broken'))
  const next = scheduler.enqueue(ticket('normal'))
  await expect(broken).resolves.toMatchObject({ ok: false, error: { code: 'execution_error' } })
  await vi.waitFor(() => expect(adapter.order).toEqual(['normal']))
  adapter.ready('normal')
  await next
  expect(store.listPathLeases()).toEqual([])
})

it.each(['cancel', 'close'] as const)('waits for executor shutdown after done before releasing paths on %s', async operation => {
  const adapter = new FakeAdapter()
  const stopped = Promise.withResolvers<void>()
  const done = Promise.withResolvers<RunResult>()
  const cancel = vi.fn(async () => {
    done.resolve(failure('cancelled', 'stop'))
    await stopped.promise
  })
  vi.spyOn(adapter, 'start').mockResolvedValueOnce({ externalId: 'old', done: done.promise, cancel })
  scheduler = schedule(adapter, 2)
  const old = scheduler.enqueue(ticket('old'))
  const next = scheduler.enqueue(ticket('next'))
  await vi.waitFor(() => expect(adapter.start).toHaveBeenCalledOnce())
  const closing = operation === 'close' ? scheduler.close() : scheduler.cancel('old')
  try {
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    await new Promise(resolve => setImmediate(resolve))
    expect(store.listPathLeases()).toMatchObject([{ ticketId: 'old', path: '' }])
    expect(adapter.start).toHaveBeenCalledOnce()
  } finally {
    stopped.resolve()
  }
  await closing
  await expect(old).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
  if (operation === 'cancel') {
    await vi.waitFor(() => expect(adapter.order).toEqual(['next']))
    adapter.ready('next')
    await expect(next).resolves.toMatchObject({ ok: true })
  } else {
    await expect(next).resolves.toMatchObject({ error: { code: 'scheduler_closed' } })
    expect(store.getTicket('next')?.state).toBe('queued')
  }
  expect(store.listPathLeases()).toEqual([])
})

it('renews at TTL/3 and retains the same lease across backoff, retry and fallback', async () => {
  vi.useFakeTimers()
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 2, 60_000, agy, fallback, { pathLeaseTtlMs: 3_000, repoConcurrency: 2 })
  try {
    const job = scheduler.enqueue(ticket('owner'))
    const waiting = scheduler.enqueue(ticket('other', 'agy'))
    await vi.advanceTimersByTimeAsync(0)
    const [lease] = store.listPathLeases()
    expect(lease.expiresAt - lease.acquiredAt).toBe(3_000)
    codex.pending.get('owner')!(networkFailure)
    await vi.advanceTimersByTimeAsync(999)
    expect(store.listPathLeases()).toEqual([lease])
    await vi.advanceTimersByTimeAsync(1)
    expect(store.listPathLeases()).toMatchObject([{ token: lease.token, renewedAt: lease.acquiredAt + 1_000 }])
    expect(scheduler.load()).toMatchObject({ active: 0, queued: 1 })
    await vi.advanceTimersByTimeAsync(14_000)
    expect(codex.order).toEqual(['owner', 'owner'])
    expect(agy.order).toEqual([])
    expect(store.listPathLeases()).toMatchObject([{ token: lease.token, runId: store.getTicket('owner')!.currentRunId }])
    scheduler.setPaused(true)
    codex.pending.get('owner')!(executorFailure('codex_error', 'HTTP 401'))
    await vi.advanceTimersByTimeAsync(4_000)
    const pending = store.getTicket('owner')!
    expect(pending).toMatchObject({ state: 'queued', kind: 'agy' })
    expect(store.listPathLeases()).toMatchObject([{ token: lease.token, runId: pending.currentRunId }])
    scheduler.setPaused(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(agy.order).toEqual(['owner'])
    expect(store.listPathLeases()).toMatchObject([{ token: lease.token }])
    agy.ready('owner')
    await vi.advanceTimersByTimeAsync(0)
    expect(agy.order).toEqual(['owner', 'other'])
    agy.ready('other')
    await Promise.all([job, waiting])
    await vi.advanceTimersByTimeAsync(0)
    expect(store.listPathLeases()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('rechecks a conflicting pre-dispatch lease after expiry without a local slot event', async () => {
  vi.useFakeTimers()
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 2, 5_000, undefined, undefined, { pathLeaseTtlMs: 90 })
  try {
    const prior = ticket('prior')
    store.acquirePathLeases(prior.id, 90)
    const job = scheduler.enqueue(ticket('waiting'))
    expect(scheduler.load()).toMatchObject({ active: 0, queued: 1 })
    await vi.advanceTimersByTimeAsync(90)
    expect(adapter.order).toEqual(['waiting'])
    adapter.ready('waiting')
    await job
    expect(store.listPathLeases()).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it('recovers only stopped executors and keeps expired paths frozen on an unknown probe', async () => {
  const prior = ticket('prior')
  const lease = store.acquirePathLeases(prior.id, 10)!
  const run = store.beginRun(prior, 'prior-host', lease)!
  const probe = vi.fn<() => Promise<RunProbe>>().mockResolvedValueOnce('unknown').mockResolvedValue('gone')
  const adapter = Object.assign(new FakeAdapter(), { probe })
  scheduler = schedule(adapter, 2)
  await new Promise(resolve => setTimeout(resolve, 15))
  const signal = new AbortController().signal
  expect(await scheduler.recover(signal)).toBe(1)
  expect(store.listPathLeases()).toMatchObject([{ runId: run }])
  expect(store.getTicket(prior.id)?.state).toBe('blocked')
  const queued = scheduler.enqueue(ticket('contender'))
  expect(scheduler.load()).toMatchObject({ active: 0, queued: 1 })
  expect(await scheduler.recover(signal)).toBe(1)
  await vi.waitFor(() => expect(adapter.order).toEqual(['contender']))
  expect(store.listPathLeases()).toMatchObject([{ ticketId: 'contender' }])
  adapter.ready('contender')
  await queued
  expect(store.listPathLeases()).toEqual([])
})

it('applies a repository cap across aliases even for independent paths', async () => {
  const adapter = new FakeAdapter()
  scheduler = schedule(adapter, 2, 5_000, undefined, undefined, { repoConcurrency: 1 })
  const alias = join(dir, 'alias')
  await symlink('.', alias)
  const first = scheduler.enqueue(scopedTicket('first'))
  const second = scheduler.enqueue(scopedTicket('second', ['second'], 'codex', alias))
  await vi.waitFor(() => expect(adapter.order).toEqual(['first']))
  expect(scheduler.load()).toMatchObject({ active: 1, queued: 1 })
  adapter.ready('first')
  await vi.waitFor(() => expect(adapter.order).toEqual(['first', 'second']))
  adapter.ready('second')
  await Promise.all([first, second])
})

it.each(['close', 'cancel'] as const)('releases a queued fallback lease on %s', async operation => {
  const codex = new FakeAdapter()
  const agy = new FakeAdapter('agy')
  scheduler = schedule(codex, 2, 5_000, agy, fallback)
  const result = scheduler.enqueue(ticket('owner'))
  await vi.waitFor(() => expect(codex.order).toEqual(['owner']))
  scheduler.setPaused(true)
  codex.pending.get('owner')!(executorFailure('codex_error', 'HTTP 401'))
  await vi.waitFor(() => expect(scheduler!.load()).toMatchObject({ active: 0, queued: 1 }))
  expect(store.listPathLeases()).toMatchObject([{ ticketId: 'owner' }])
  if (operation === 'close') await scheduler.close()
  else expect(await scheduler.cancel('owner')).toBe(true)
  expect((await result).ok).toBe(false)
  expect(agy.order).toEqual([])
  expect(store.listPathLeases()).toEqual([])
})

it('keeps one settlement and one lease while a resumed run falls back to a fresh session', async () => {
  const adapter = new FakeAdapter()
  const target = scopedTicket('resume-lease')
  const old = store.beginRun(target, 'host')!
  store.updateRun(old, { externalId: 'expired' })
  store.finishRun(old, 'waiting', { state: 'waiting', summary: 'pause' }, 'pause')
  const input = store.appendInput(target.id, { requestId: 'next', text: 'continue' })
  if (input.status !== 200 || !input.queued) throw new Error('missing continuation')
  const leases: string[] = []
  const resume = vi.fn(async () => {
    leases.push(store.listPathLeases()[0].token)
    return { externalId: 'expired', done: Promise.resolve(failure(resumeUnavailable, 'expired')), cancel: async () => {} }
  })
  scheduler = schedule(Object.assign(adapter, { resume }), 1)
  const settle = vi.spyOn(store, 'finishRun')
  const done = scheduler.enqueue(input.queued)
  await vi.waitFor(() => expect(adapter.order).toEqual([target.id]))
  expect(resume).toHaveBeenCalledOnce()
  expect(store.listPathLeases()).toMatchObject([{ token: leases[0], runId: store.getTicket(target.id)!.currentRunId }])
  expect(scheduler.load()).toMatchObject({ active: 1, queued: 0 })
  adapter.ready(target.id)
  expect(await done).toMatchObject({ ok: true })
  expect(settle).toHaveBeenCalledOnce()
  expect(store.listPathLeases()).toEqual([])
  expect(store.latestReportView(target.id)).toMatchObject({ generation: 3, report: { state: 'ready' } })
})
