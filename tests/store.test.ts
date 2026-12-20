import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { knownUsage, sumKnown, usageSince } from '../src/store/cost.ts'
import { TicketStore, type Ticket } from '../src/store/db.ts'
import { tempDir } from './support.ts'

let dir: string
let dbPath: string
let store: TicketStore

beforeEach(async () => {
  dir = await tempDir('store')
  dbPath = join(dir, 'fleet.sqlite')
  store = new TicketStore(dbPath)
})

afterEach(async () => {
  store.close()
  await rm(dir, { recursive: true, force: true })
})

function insert(id: string, fields: Partial<Pick<Ticket, 'title' | 'context' | 'kind' | 'repo' | 'mode' | 'writeScope' | 'initiatorSession'>> = {}) {
  return store.createTicket({
    id, title: 'Example', brief: '\n 原始需求\n', kind: 'codex', repo: dir, cwd: join(dir, id), branch: `fleet/test-${id}`,
    ...fields,
  }, 'audit note')
}

it('preserves run identity independently of completion', () => {
  const completed = store.beginRun(insert('completed'), 'test-host')!
  store.updateRun(completed, { pid: 123 })
  store.finishRun(completed, 'ready', { state: 'ready', summary: 'Finished' }, 'Finished')
  const starting = store.beginRun(insert('starting'), 'test-host')!
  const live = store.beginRun(insert('live'), 'test-host')!
  store.updateRun(live, { pid: 456, pidStart: '789' })
  expect(store.getRun(starting)).toMatchObject({ pid: null, pidStart: null, finishedAt: null })
  expect(store.getRun(live)).toMatchObject({ hostId: 'test-host', pid: 456, pidStart: '789', finishedAt: null })
  expect(store.getRun(completed)?.finishedAt).toEqual(expect.any(Number))
})

it('associates a queued settlement with the run prebound by a handoff', () => {
  const first = store.beginRun(insert('handoff'), 'first-host')!
  const queued = store.handoffRun(first, 'handoff-host', { from: 'codex', to: 'agy', code: 'provider_unavailable' })!
  const report = { state: 'failed', summary: 'Could not start the handoff' } as const
  const identity = { runId: queued.currentRunId, generation: 2 }
  expect(store.finishQueued(queued, 'settling-host', 'failed', report, report.summary)).toEqual(identity)
  expect(store.latestReportView(queued.id)).toMatchObject({ ...identity, report })
  expect(store.getRun(queued.currentRunId!)).toMatchObject({ hostId: 'handoff-host', startedAt: null, outcome: 'failed' })
  expect(store.finishQueued(queued, 'settling-host', 'failed', report, report.summary)).toBeUndefined()
})

it('reads the oldest current queue entry and latest failed ticket by failure time', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    expect(store.queuedHealth()).toEqual({ queued: 0, oldestQueuedAt: null })
    expect(store.lastFailure()).toBeUndefined()
    vi.setSystemTime(100)
    const early = insert('early')
    vi.setSystemTime(200)
    const late = insert('late')
    expect(store.queuedHealth()).toEqual({ queued: 2, oldestQueuedAt: 100 })
    vi.setSystemTime(300)
    store.finishQueued(late, 'test-host', 'failed', { state: 'failed', summary: 'Older failure' }, 'failed')
    vi.setSystemTime(400)
    store.finishQueued(early, 'test-host', 'failed', { state: 'failed', summary: 'Latest failure' }, 'failed')
    expect(store.lastFailure()).toEqual({ ticketId: 'early', title: 'Example', summary: 'Latest failure', at: 400 })
    vi.setSystemTime(500)
    expect(store.retryTicket('early', { requestId: 'retry' }).status).toBe(200)
    expect(store.queuedHealth()).toEqual({ queued: 1, oldestQueuedAt: 500 })
    expect(store.lastFailure()).toMatchObject({ ticketId: 'late', at: 300 })
  } finally {
    vi.useRealTimers()
  }
})

it('reads and replaces settings across SQLite connections and restarts', () => {
  expect(store.getSetting('fleet.control')).toBeUndefined()
  store.setSetting('fleet.control', '{"paused":true}')
  const second = new TicketStore(dbPath)
  try {
    expect(second.getSetting('fleet.control')).toBe('{"paused":true}')
    second.setSetting('fleet.control', '{"paused":false,"maxConcurrent":1}')
    second.setSetting('another', 'value')
  } finally {
    second.close()
  }
  store.close()
  store = new TicketStore(dbPath)
  expect(store.getSetting('fleet.control')).toBe('{"paused":false,"maxConcurrent":1}')
  expect(store.getSetting('another')).toBe('value')
})

it('creates, filters, updates and deletes a ticket with its reports', () => {
  const queued = insert('a')
  expect(store.getTicket('a')).toEqual(queued)
  expect(queued).toMatchObject({ brief: '\n 原始需求\n', state: 'queued', attempts: 0 })
  expect(store.listTickets({ state: 'running' })).toEqual([])
  const running = store.updateTicket('a', { state: 'running', attempts: 1, externalId: 'thread-a' })
  expect(store.listTickets({ state: 'running', kind: 'codex', repo: dir })).toEqual([running])
  store.appendReport('a', { state: 'progress', summary: 'First' })
  store.appendReport('a', { state: 'ready', summary: 'Latest' })
  store.appendAudit('a', 'main', 'checked', '')
  expect(store.latestReport('a')).toEqual({ state: 'ready', summary: 'Latest' })
  expect(store.listReports('a', 2).map(({ summary }) => summary)).toEqual(['Latest', 'First'])
  expect(store.listAudit('a', 1)).toEqual([{ actor: 'main', action: 'checked', detail: '', createdAt: expect.any(Number) }])
  expect(store.deleteTicket('a')).toBe(true)
  expect(store.getTicket('a')).toBeUndefined()
  expect(store.latestReport('a')).toBeUndefined()
  expect(store.listAudit('a', 1)).toEqual([])
  expect(store.deleteTicket('a')).toBe(false)
})

it('lists distinct repositories independently of filters and matches exact paths before pagination', () => {
  expect(store.listRepos()).toEqual([])
  const repo = '/work/代码 + 100%'
  insert('first', { repo, initiatorSession: 'one' })
  insert('second', { repo })
  insert('nested', { repo: repo + '/nested', initiatorSession: 'two' })
  insert('other', { repo: '/other' })
  insert('executor', { repo, kind: 'ds' })
  insert('title', { repo, title: 'Different' })
  insert('state', { repo })
  store.updateTicket('state', { state: 'done' })
  expect(store.listRepos()).toEqual(['/other', repo, repo + '/nested'])
  expect(store.listRepos('one')).toEqual([repo])
  const query = { repo, state: 'open', kind: 'codex', q: 'example', limit: 1 } as const
  expect(store.queryTickets(query)).toMatchObject({ total: 2, items: [{ id: 'second', repo }] })
  expect(store.queryTickets({ ...query, offset: 1 })).toMatchObject({ total: 2, items: [{ id: 'first', repo }] })
  expect(store.queryTickets({ ...query, repo: '/work' })).toMatchObject({ total: 0, items: [] })
})

it('filters tickets by state groups, exact state and executor', () => {
  for (const state of ['queued', 'running', 'waiting', 'ready', 'blocked', 'failed', 'cancelled', 'done'] as const) {
    insert(state, { kind: state === 'running' || state === 'ready' ? 'ds' : 'agy' })
    store.updateTicket(state, { state })
  }

  expect(store.queryTickets({ state: 'open' })).toMatchObject({
    total: 3, items: [{ id: 'waiting' }, { id: 'running' }, { id: 'queued' }],
  })
  expect(store.queryTickets({ state: 'ended' })).toMatchObject({
    total: 4, items: [{ id: 'done' }, { id: 'cancelled' }, { id: 'failed' }, { id: 'ready' }],
  })
  expect(store.queryTickets({ state: 'blocked' })).toMatchObject({ total: 1, items: [{ id: 'blocked' }] })
  expect(store.queryTickets({ kind: 'ds' })).toMatchObject({
    total: 2, items: [{ id: 'ready' }, { id: 'running' }],
  })
  expect(store.queryTickets({ state: 'open', kind: 'ds' })).toMatchObject({ total: 1, items: [{ id: 'running' }] })
})

it.each([false, true])('keeps waiting open after restart and releases its lease (legacy=%s)', (legacy) => {
  const ticket = insert('idle')
  const runId = store.beginRun(ticket, 'test-host')!
  const report = { state: 'waiting', summary: 'Waiting for an upstream export' } as const
  expect(store.updateRun(runId, { externalId: 'idle-thread' })).toBe(true)
  expect(store.finishRun(runId, 'waiting', report, report.summary)).toBe(true)
  store.close()
  if (legacy) {
    const previous = new DatabaseSync(dbPath)
    try {
      previous.exec('PRAGMA user_version = 0; ALTER TABLE runs DROP COLUMN progress_summary')
      previous.prepare('UPDATE tickets SET current_run_id = ? WHERE id = ?').run(runId, ticket.id)
    } finally {
      previous.close()
    }
  }
  store = new TicketStore(dbPath)

  expect(store.recoverLegacyRun(ticket.id)).toBeUndefined()
  expect(store.getTicket(ticket.id)).toMatchObject({ state: 'waiting', currentRunId: undefined, generation: 1,
    cwd: ticket.cwd, branch: ticket.branch, externalId: 'idle-thread' })
  expect(store.runForTicket(store.getTicket(ticket.id)!)).toMatchObject({ runId, outcome: 'waiting', finishedAt: expect.any(Number) })
  expect(store.latestReport(ticket.id)).toEqual(report)
  expect(store.pendingAttention(ticket.id)).toBeUndefined()
  expect(store.queryTickets({ needs: true }).total).toBe(0)
  expect(store.queryTickets({ state: 'ended' }).total).toBe(0)
  expect(store.queryTickets({ state: 'open' }).items).toMatchObject([{ id: ticket.id, stage: null, summary: report.summary }])
  const next = store.updateTicket(insert('next').id, { cwd: ticket.cwd })
  expect(store.beginRun(next, 'test-host')).toMatch(/^[0-9a-f-]{36}$/)
})

it('searches titles and latest report summaries using literal case-insensitive substrings', () => {
  insert('title', { title: 'ÉCHANTILLON 100%' })
  insert('report', { kind: 'ds' })
  insert('unrelated', { title: 'ÉCHANTILLON 1000' })
  store.appendReport('report', { state: 'progress', summary: 'Old match' })
  store.appendReport('report', { state: 'ready', summary: 'New échantillon 100% complete' })

  expect(store.queryTickets({ q: 'Échantillon 100%' })).toMatchObject({
    total: 2, items: [{ id: 'report' }, { id: 'title' }],
  })
  expect(store.queryTickets({ q: '%', kind: 'ds' })).toMatchObject({ total: 1, items: [{ id: 'report' }] })
  expect(store.queryTickets({ q: 'old match' })).toEqual({ items: [], total: 0, running: 0 })
})

it('paginates by creation time and keeps a stable order for tickets created together', () => {
  const now = vi.spyOn(Date, 'now')
  try {
    for (let i = 0; i < 205; i++) {
      now.mockReturnValue(i < 2 ? 2 : 1)
      insert(String(i))
    }
  } finally {
    now.mockRestore()
  }
  const { items, total } = store.queryTickets()
  expect(total).toBe(205)
  expect(items).toHaveLength(50)
  expect(items.slice(0, 3).map(({ id }) => id)).toEqual(['1', '0', '204'])
  expect(store.queryTickets({ offset: 1, limit: 2 })).toMatchObject({
    total: 205, items: [{ id: '0' }, { id: '204' }],
  })
  expect(store.queryTickets({ offset: 204, limit: 10 })).toMatchObject({ total: 205, items: [{ id: '2' }] })
  expect(store.queryTickets({ offset: 205, limit: 10 })).toEqual({ total: 205, running: 0, items: [] })
  expect(store.queryTickets({ offset: -1, limit: 999 }).items).toHaveLength(200)
})

function block(ticket: Ticket, question: string): string {
  const runId = store.beginRun(ticket, 'test-host')!
  expect(store.finishRun(runId, 'blocked', { state: 'blocked', summary: 'Waiting for a decision',
    question: { text: question, options: ['Yes', 'No'] } }, 'Waiting for a decision')).toBe(true)
  return runId
}

it.each(['failed', 'waiting', 'blocked', 'ready'] as const)('reserves one durable continuation generation from %s', (state) => {
  const ticket = insert(state)
  const runId = store.beginRun(ticket, 'old-host')!
  expect(store.updateRun(runId, { externalId: 'saved-thread' })).toBe(true)
  expect(store.finishRun(runId, state, { state, summary: 'Previous result' }, 'Previous result')).toBe(true)
  const requestId = 'same-request'
  const text = '  new instructions\nsecond line  '
  const submit = (id = requestId) => state === 'failed'
    ? store.retryTicket(ticket.id, { requestId: id })
    : store.appendInput(ticket.id, { requestId: id, text })
  const action = state === 'failed' ? 'retry' : 'input'
  const attempts = state === 'failed' ? 0 : 1
  const result = { ticketId: ticket.id, requestId, generation: 2 }
  expect(submit()).toMatchObject({ status: 200, result, queued: {
    state: 'queued', generation: 2, attempts, cwd: ticket.cwd, branch: ticket.branch,
    currentRunId: undefined, externalId: 'saved-thread', brief: ticket.brief,
  } })
  expect(submit()).toEqual({ status: 200, result })
  expect(submit('different-request')).toEqual({ status: 409 })
  expect(store.appendInput(ticket.id, { requestId, text: 'different text' })).toEqual({ status: 409 })
  expect(store.appendInput(insert('other').id, { requestId, text })).toEqual({ status: 409 })
  expect(store.getRun(runId)).toMatchObject({ generation: 1, outcome: state })
  const previousReport = store.latestReportView(ticket.id)
  expect(previousReport).toMatchObject({ runId, generation: 1 })

  store.close()
  store = new TicketStore(dbPath)
  expect(submit()).toEqual({ status: 200, result })
  const queued = store.getTicket(ticket.id)!
  expect(store.continuationForTicket(queued)).toMatchObject({ kind: action, text: state === 'failed' ? 'Previous result' : text })
  const nextRun = store.beginRun(queued, 'new-host')!
  expect(store.getRun(nextRun)).toMatchObject({ generation: 2, externalId: 'saved-thread' })
  expect(store.beginRun(queued, 'new-host')).toBeUndefined()
  expect(store.finishRun(runId, 'ready', { state: 'ready', summary: 'Stale' }, 'Stale')).toBe(false)
  expect(store.latestReportView(ticket.id)).toEqual(previousReport)
  expect(store.finishRun(nextRun, 'ready', { state: 'ready', summary: 'Continued' }, 'Continued')).toBe(true)
  expect(store.latestReportView(ticket.id)).toMatchObject({ runId: nextRun, generation: 2, report: { summary: 'Continued' } })
  expect(store.latestReportView(ticket.id)?.reportId).not.toBe(previousReport?.reportId)
  expect(submit()).toEqual({ status: 200, result })
  expect(store.listAudit(ticket.id, 20).filter((entry) => entry.action === action)).toHaveLength(1)
  const reader = new DatabaseSync(dbPath, { readOnly: true })
  try {
    expect(reader.prepare('SELECT count(*) AS total FROM inputs').get()?.total).toBe(1)
  } finally {
    reader.close()
  }
})

it('rejects ineligible continuations and preserves pending answers and unverified execution leases', () => {
  const body = { requestId: 'request', text: 'Continue' }
  expect(store.appendInput('unknown', body)).toEqual({ status: 404 })
  expect(store.retryTicket('unknown', body)).toEqual({ status: 404 })
  const failed = store.updateTicket(insert('failed').id, { state: 'failed' })
  expect(store.appendInput(failed.id, body)).toEqual({ status: 409 })
  const cancelled = store.updateTicket(insert('cancelled').id, { state: 'cancelled' })
  expect(store.appendInput(cancelled.id, body)).toEqual({ status: 409 })
  expect(store.retryTicket(cancelled.id, body)).toEqual({ status: 409 })
  const questioned = insert('questioned')
  block(questioned, 'Proceed?')
  expect(store.appendInput(questioned.id, body)).toEqual({ status: 409 })
  expect(store.pendingAttention(questioned.id)).toMatchObject({ question: 'Proceed?' })
  const running = insert('unknown-run')
  const runId = store.beginRun(running, 'old-host')!
  expect(store.recoverRun(runId, 'unknown')).toBe(true)
  expect(store.appendInput(running.id, body)).toEqual({ status: 409 })
  expect(store.getTicket(running.id)).toMatchObject({ generation: 1, currentRunId: runId, state: 'blocked' })
})

it('filters by exact initiating session before combining needs, state, kind and pagination', () => {
  const initiatorSession = 'session-a'
  insert('own-queued', { kind: 'ds', initiatorSession })
  insert('own-legacy-blocked', { kind: 'ds', initiatorSession })
  store.updateTicket('own-legacy-blocked', { state: 'blocked' })
  block(insert('own-question', { kind: 'ds', initiatorSession }), 'Proceed?')
  block(insert('own-codex-question', { initiatorSession }), 'Continue?')
  insert('own-failed', { kind: 'ds', initiatorSession })
  store.updateTicket('own-failed', { state: 'failed' })
  block(insert('other-question', { kind: 'ds', initiatorSession: 'session-a-suffix' }), 'Proceed?')
  block(insert('legacy-no-session', { kind: 'ds' }), 'Proceed?')

  const own = store.queryTickets({ initiatorSession })
  expect(own.total).toBe(5)
  expect(own.items.every((ticket) => ticket.initiatorSession === initiatorSession)).toBe(true)
  expect(store.queryTickets({ initiatorSession, needs: true, state: 'blocked', kind: 'ds', limit: 1 })).toMatchObject({
    total: 2, items: [{ id: 'own-question', initiatorSession, stage: 'attention' }],
  })
  expect(store.queryTickets({ initiatorSession, needs: true, state: 'blocked', kind: 'ds', offset: 1 })).toMatchObject({
    total: 2, items: [{ id: 'own-legacy-blocked', initiatorSession, stage: 'blockedLegacy' }],
  })
  expect(store.queryTickets({ initiatorSession: 'missing-session' })).toEqual({ total: 0, running: 0, items: [] })
  expect(store.queryTickets().total).toBe(7)
})

it('returns the most recently updated session tickets before paginating', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const initiatorSession = 'session-a'
    vi.setSystemTime(100)
    insert('first', { initiatorSession })
    vi.setSystemTime(200)
    insert('second', { initiatorSession })
    vi.setSystemTime(300)
    store.updateTicket('first', { state: 'running' })
    expect(store.queryTickets({ initiatorSession, limit: 1 })).toMatchObject({ total: 2, items: [{ id: 'first' }] })
    expect(store.queryTickets({ initiatorSession, limit: 1, offset: 1 })).toMatchObject({ total: 2, running: 1, items: [{ id: 'second' }] })
    expect(store.queryTickets({}).items.map(({ id }) => id)).toEqual(['second', 'first'])
  } finally {
    vi.useRealTimers()
  }
})

it('selects active and pending session tickets before limiting the deprecated cluster preview', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const initiatorSession = 'preview'
    for (const [id, state] of [
      ['running-old', 'running'], ['waiting', 'waiting'], ['blocked', 'blocked'],
      ['running-new', 'running'], ['queued', 'queued'], ['failed', 'failed'],
    ] as const) {
      vi.setSystemTime(100 + store.queryTickets().total)
      insert(id, { initiatorSession })
      store.updateTicket(id, { state })
    }
    vi.setSystemTime(1_000)
    for (let i = 0; i < 67; i++) {
      insert(`idle-${i}`, { initiatorSession })
      store.updateTicket(`idle-${i}`, { state: 'done' })
    }
    insert('outside-session', { initiatorSession: 'elsewhere' })
    const query = { initiatorSession, limit: 50 }
    expect(store.queryTickets(query).items.every(row => row.state === 'done')).toBe(true)
    const preview = store.queryTickets({ ...query, cluster: true })
    expect(preview).toMatchObject({ total: 73, running: 2 })
    expect(preview.items).toHaveLength(50)
    expect(preview.items.slice(0, 7).map(row => row.id)).toEqual([
      'running-new', 'running-old', 'blocked', 'waiting', 'queued', 'failed', 'idle-66',
    ])
    expect(store.queryTickets({ ...query, cluster: true, offset: 50 })).toMatchObject({
      total: 73, running: 2, items: Array.from({ length: 23 }, (_, i) => ({ id: `idle-${22 - i}` })),
    })
  } finally {
    vi.useRealTimers()
  }
})

it('reads current or most recent run settings for the ticket page', () => {
  const initiatorSession = 'session-models'
  const ticket = insert('configured', { initiatorSession })
  const empty = insert('no-run', { initiatorSession })
  const rows = () => Object.fromEntries(store.queryTickets({ initiatorSession }).items.map(row => [row.id, row]))

  const runId = store.beginRun(ticket, 'test-host')!
  expect(store.updateRun(runId, { model: 'first-model', effort: 'max' })).toBe(true)
  expect(rows()[ticket.id]).toMatchObject({ runModel: 'first-model', runEffort: 'max' })
  expect(rows()[empty.id]).toMatchObject({ runModel: null, runEffort: null })

  expect(store.finishRun(runId, 'waiting', { state: 'waiting', summary: 'Waiting for input' }, 'waiting')).toBe(true)
  expect(store.getTicket(ticket.id)?.currentRunId).toBeUndefined()
  expect(rows()[ticket.id]).toMatchObject({ runModel: 'first-model', runEffort: 'max' })

  const continuation = store.appendInput(ticket.id, { requestId: 'follow-up', text: 'Continue' })
  if (continuation.status !== 200 || !continuation.queued) throw new Error('Expected a queued continuation')
  const nextRunId = store.beginRun(continuation.queued, 'test-host')!
  expect(store.updateRun(nextRunId, { model: 'next-model', effort: null })).toBe(true)
  expect(rows()[ticket.id]).toMatchObject({ runModel: 'next-model', runEffort: null })
})

it('derives and prioritizes needs before pagination and tracks the report that was read', () => {
  insert('old-blocked', { kind: 'ds' })
  store.updateTicket('old-blocked', { state: 'blocked' })
  store.appendReport('old-blocked', { state: 'blocked', summary: 'Historical block' })
  insert('failed')
  store.updateTicket('failed', { state: 'failed' })
  const originalRun = block(insert('question', { kind: 'ds' }), 'Proceed?')
  insert('ready')
  store.updateTicket('ready', { state: 'ready' })
  store.appendReport('ready', { state: 'ready', summary: 'First delivery' })
  for (let i = 0; i < 45; i++) insert(`healthy-${i}`)

  expect(store.queryTickets({ limit: 20 }).items.every(({ stage }) => stage === null)).toBe(true)
  expect(store.queryTickets({ needs: true, limit: 20 })).toMatchObject({ total: 4, items: [
    { id: 'question', stage: 'attention' }, { id: 'failed', stage: 'failedUnreviewed' },
    { id: 'ready', stage: 'readyUnreviewed' }, { id: 'old-blocked', stage: 'blockedLegacy' },
  ] })
  expect(store.queryTickets({ needs: true, kind: 'ds', offset: 1, limit: 1 })).toMatchObject({
    total: 2, items: [{ id: 'old-blocked', stage: 'blockedLegacy' }],
  })
  expect(store.queryTickets({ needs: true, state: 'blocked', q: 'historical' })).toMatchObject({
    total: 1, items: [{ id: 'old-blocked', stage: 'blockedLegacy' }],
  })
  expect(store.latestReport('old-blocked')).toEqual({ state: 'blocked', summary: 'Historical block', legacy: true })
  expect(store.pendingAttention('old-blocked')).toBeUndefined()
  expect(store.answer('old-blocked', { attentionId: 'missing', requestId: 'legacy', answer: 'Yes' })).toEqual({ status: 404 })

  const { attentionId } = store.pendingAttention('question')!
  const answer = { attentionId, requestId: 'request', answer: 'Yes' }
  expect(store.answer('question', answer)).toMatchObject({ status: 200, queued: { generation: 2, currentRunId: undefined } })
  const { reportId } = store.latestReportView('ready')!
  expect(store.markRead('ready', reportId)).toBe(200)
  expect(store.markRead('ready', reportId)).toBe(200)
  expect(store.queryTickets({ needs: true })).toMatchObject({ total: 2, items: [{ id: 'failed' }, { id: 'old-blocked' }] })
  expect(store.queryTickets({ state: 'ready' })).toMatchObject({ total: 1, items: [{ id: 'ready', stage: null }] })

  store.close()
  store = new TicketStore(dbPath)
  expect(store.queryTickets({ needs: true }).total).toBe(2)
  store.appendReport('ready', { state: 'ready', summary: 'First delivery' })
  expect(store.latestReportView('ready')?.reportId).not.toBe(reportId)
  expect(store.markRead('ready', reportId)).toBe(409)
  expect(store.queryTickets({ needs: true })).toMatchObject({
    total: 3, items: [{ id: 'failed' }, { id: 'ready', stage: 'readyUnreviewed' }, { id: 'old-blocked' }],
  })
  expect(store.getRun(originalRun)?.outcome).toBe('blocked')
})

it('lists one current pending item per session ticket by decision time without changing needs or receipts', () => {
  const initiatorSession = 'root'
  const now = vi.spyOn(Date, 'now').mockReturnValue(100)
  try {
    const question = insert('question', { initiatorSession })
    block(question, 'Previous question?')
    const previous = store.pendingAttention(question.id)!
    store.answer(question.id, { attentionId: previous.attentionId, requestId: 'first', answer: 'Previous answer' })
    block(insert('foreign', { initiatorSession: 'other' }), 'Foreign question?')
    block(insert('unscoped'), 'Unscoped question?')
    insert('ready', { initiatorSession })
    store.updateTicket('ready', { state: 'ready' })
    store.appendReport('ready', { state: 'ready', summary: 'Superseded' })
    now.mockReturnValue(200)
    store.appendReport('ready', { state: 'ready', summary: 'Latest' })
    now.mockReturnValue(300)
    store.updateTicket(insert('legacy', { initiatorSession }).id, { state: 'blocked' })
    const failed = store.finishQueued(insert('failed', { initiatorSession }), 'host', 'failed',
      { state: 'failed', summary: 'Failed' }, 'failed')!
    now.mockReturnValue(400)
    const runId = block(store.getTicket(question.id)!, 'Current question?')
    const { attentionId } = store.pendingAttention(question.id)!

    const needs = () => store.queryTickets({ initiatorSession, needs: true }).items.map(row => row.id)
    const changes = () => store.teamTransaction(db => db.prepare('SELECT total_changes() AS count').get()!.count, 'read')
    const before = changes()
    const snapshot = store.pending(initiatorSession)
    expect(snapshot).toMatchObject({ total: 4, items: [
      { ticketId: 'ready', kind: 'readyUnreviewed', action: 'readReport', summary: 'Latest', createdAt: 200 },
      { ticketId: 'failed', kind: 'failedUnreviewed', action: 'reviewFailure', runId: failed.runId, createdAt: 300 },
      { ticketId: 'legacy', kind: 'blockedLegacy', action: 'inspectBlock', runId: null, question: null, options: [], createdAt: 300 },
      { ticketId: 'question', kind: 'attention', id: attentionId, question: 'Current question?', generation: 2, runId, createdAt: 400 },
    ] })
    expect(new Set(snapshot.items.map(item => item.id)).size).toBe(4)
    expect(store.pending(initiatorSession)).toEqual(snapshot)
    expect(changes()).toBe(before)
    expect(needs()).toEqual(['question', 'failed', 'ready', 'legacy'])
    expect(store.pending('missing')).toEqual({ total: 0, items: [] })
    store.markRead('ready')
    store.acknowledge('failed', true)
    store.answer(question.id, { attentionId, requestId: 'second', answer: 'Yes' })
    expect(store.pending(initiatorSession)).toMatchObject({ total: 1, items: [{ ticketId: 'legacy' }] })
  } finally {
    now.mockRestore()
  }
})

it('keeps the oldest question beyond the first needs page without reordering that page', () => {
  const initiatorSession = 'root'
  const now = vi.spyOn(Date, 'now')
  try {
    for (let i = 1; i <= 51; i++) {
      now.mockReturnValue(i)
      block(insert(String(i), { initiatorSession }), 'Continue?')
    }
    const { items, total } = store.pending(initiatorSession)
    expect(total).toBe(51)
    expect(items.map(item => item.ticketId)).toEqual(Array.from({ length: 51 }, (_, i) => String(i + 1)))
    expect(store.queryTickets({ initiatorSession, needs: true }).items.map(ticket => ticket.id))
      .toEqual(Array.from({ length: 50 }, (_, i) => String(51 - i)))
  } finally {
    now.mockRestore()
  }
})

it('allows only redacted display fields and current identifiers in pending items', () => {
  const ticket = insert('display', { initiatorSession: 'private-session', title: 'secret=fixture',
    context: { ownedPaths: ['private-path'] } })
  const runId = store.beginRun(ticket, 'host')!
  store.updateRun(runId, { externalId: 'private-thread' })
  store.finishRun(runId, 'blocked', { state: 'blocked', summary: 'secret=fixture', body: 'private body',
    question: { text: 'Check secret=fixture', options: ['secret=fixture', 'Skip'] }, next: 'private next' }, 'private detail')
  const { attentionId } = store.pendingAttention(ticket.id)!
  expect(store.pending('private-session')).toEqual({ total: 1, items: [{
    kind: 'attention', id: attentionId, attentionId, ticketId: ticket.id, teamId: null, generation: 1, runId,
    title: 'secret=[REDACTED]', summary: 'secret=[REDACTED]', question: 'Check secret=[REDACTED]',
    options: ['secret=[REDACTED]', 'Skip'], createdAt: expect.any(Number), action: 'askUser',
  }] })
})

it('acknowledges only the failed generation without changing the ticket or its execution history', () => {
  const ticket = insert('failure', { initiatorSession: 'session' })
  const needs = () => store.queryTickets({ needs: true, initiatorSession: 'session' })
  expect(store.acknowledge('missing', true)).toBe(404)
  expect(store.acknowledge(ticket.id, true)).toBe(409)
  const first = store.beginRun(ticket, 'host')!
  const failure = { state: 'failed', summary: 'Failed' } as const
  store.finishRun(first, 'failed', failure, failure.summary)
  const before = store.getTicket(ticket.id)!
  const report = store.latestReportView(ticket.id)
  const run = store.getRun(first)
  const audit = store.listAudit(ticket.id, 100)
  expect(before).toMatchObject({ acknowledged: false, generation: 1, state: 'failed' })
  expect(store.markBatchRead([ticket.id])).toEqual({ read: 1, missing: [] })
  expect(needs().total).toBe(1)
  expect(store.acknowledge(ticket.id, true)).toBe(200)
  expect(store.acknowledge(ticket.id, true)).toBe(200)
  store.close()
  store = new TicketStore(dbPath)
  expect(needs()).toMatchObject({ total: 0, items: [] })
  expect(store.queryTickets({ state: 'failed' }).items).toMatchObject([{ ...before, acknowledged: true, stage: null }])
  expect(store.getTicket(ticket.id)).toEqual({ ...before, acknowledged: true })
  expect(store.latestReportView(ticket.id)).toEqual(report)
  expect(store.getRun(first)).toEqual(run)
  expect(store.listAudit(ticket.id, 100)).toEqual(audit)

  expect(store.acknowledge(ticket.id, false)).toBe(200)
  expect(needs()).toMatchObject({ total: 1, items: [{ ...before, stage: 'failedUnreviewed' }] })
  expect(store.acknowledge(ticket.id, true)).toBe(200)
  expect(store.retryTicket(ticket.id, { requestId: 'retry' })).toMatchObject({
    status: 200, queued: { generation: 2, acknowledged: false },
  })
  expect(store.acknowledge(ticket.id, false)).toBe(409)
  const second = store.beginRun(store.getTicket(ticket.id)!, 'host')!
  store.finishRun(second, 'failed', failure, failure.summary)
  expect(needs()).toMatchObject({ total: 1, items: [{ generation: 2, acknowledged: false, stage: 'failedUnreviewed' }] })
  using db = new DatabaseSync(dbPath, { readOnly: true })
  expect(db.prepare('SELECT acknowledged_generation FROM tickets WHERE id = ?').get(ticket.id))
    .toEqual({ acknowledged_generation: 1 })
})

it('marks the latest reports once per ticket and skips only missing tickets', () => {
  for (const id of ['a', 'b', 'no-report']) {
    insert(id)
    store.updateTicket(id, { state: 'ready' })
  }
  const report = { state: 'ready', summary: 'Finished' } as const
  store.appendReport('a', report)
  store.appendReport('b', report)
  store.appendReport('a', report)
  expect(store.queryTickets({ needs: true }).total).toBe(2)
  expect(store.markBatchRead(['a', 'missing', 'a', 'no-report', 'missing', 'b']))
    .toEqual({ read: 3, missing: ['missing'] })
  expect(store.queryTickets({ needs: true }).total).toBe(0)
  expect(store.markBatchRead(['a', 'b'])).toEqual({ read: 2, missing: [] })
  store.appendReport('a', report)
  store.appendReport('no-report', report)
  expect(store.queryTickets({ needs: true }).total).toBe(2)
})

it('checks the raw batch size before deduplication or writes', () => {
  insert('a')
  expect(() => store.markBatchRead([])).toThrow(RangeError)
  expect(() => store.markBatchRead(Array(101).fill('a'))).toThrow(RangeError)
  expect(store.markBatchRead(Array(100).fill('a'))).toEqual({ read: 1, missing: [] })
})

it('rolls back the entire batch on a database error', () => {
  for (const id of ['a', 'b']) {
    insert(id)
    store.updateTicket(id, { state: 'ready' })
    store.appendReport(id, { state: 'ready', summary: 'Finished' })
  }
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`CREATE TRIGGER fail_read BEFORE UPDATE OF last_read_report_id ON tickets
      WHEN OLD.id = 'b' BEGIN SELECT RAISE(ABORT, 'failed receipt'); END`)
  } finally {
    db.close()
  }
  expect(() => store.markBatchRead(['a', 'b'])).toThrow('failed receipt')
  expect(store.queryTickets({ needs: true }).total).toBe(2)
})

it('withdraws an older pending question and retains the answer attached to each run', () => {
  const ticket = insert('repeat')
  block(ticket, 'First question')
  const first = store.pendingAttention(ticket.id)!
  const nextQueued = store.updateTicket(ticket.id, { state: 'queued' })
  block(nextQueued, 'Replacement question')
  const second = store.pendingAttention(ticket.id)!
  expect(second).toMatchObject({ question: 'Replacement question', options: ['Yes', 'No'] })
  expect(store.answer(ticket.id, { attentionId: first.attentionId, requestId: 'old', answer: 'Yes' })).toEqual({ status: 409 })
  expect(store.listAudit(ticket.id, 10)).toContainEqual(expect.objectContaining({
    actor: 'host', action: 'withdrawn', detail: JSON.stringify({ attentionId: first.attentionId }),
  }))
  const firstAnswer = store.answer(ticket.id, { attentionId: second.attentionId, requestId: 'answer-1', answer: 'Yes' })
  expect(firstAnswer.status).toBe(200)

  const continuedRun = block(store.getTicket(ticket.id)!, 'Follow-up question')
  expect(store.getRun(continuedRun)?.generation).toBe(3)
  expect(store.answerForRun(continuedRun)).toEqual({ question: 'Replacement question', answer: 'Yes' })
  const followUp = store.pendingAttention(ticket.id)!
  store.answer(ticket.id, { attentionId: followUp.attentionId, requestId: 'answer-2', answer: 'No' })
  const followUpRun = store.beginRun(store.getTicket(ticket.id)!, 'test-host')!
  expect(store.getRun(followUpRun)?.generation).toBe(4)
  expect(store.answerForRun(followUpRun)).toEqual({ question: 'Follow-up question', answer: 'No' })
  expect(store.answerForRun(continuedRun)).toEqual({ question: 'Replacement question', answer: 'Yes' })
})

it.each(['cancelled', 'failed'] as const)('cannot revive a %s ticket with a known question', (state) => {
  const ticket = insert('terminal')
  block(ticket, 'Proceed?')
  const pending = store.pendingAttention(ticket.id)!
  store.updateTicket(ticket.id, { state })
  expect(store.answer(ticket.id, { attentionId: pending.attentionId, requestId: 'terminal', answer: 'Yes' })).toEqual({ status: 409 })
  expect(store.getTicket(ticket.id)).toMatchObject({ state, generation: 1 })
})

it('uses WAL and recovers running tickets once, preserving the external ID and recording an audit row', () => {
  insert('running')
  insert('queued')
  store.updateTicket('running', { state: 'running', attempts: 1, externalId: 'previous-thread' })
  expect(store.recoverLegacyRun('running')).toMatchObject({ id: 'running', state: 'queued', attempts: 1, externalId: 'previous-thread' })
  expect(store.recoverLegacyRun('running')).toBeUndefined()
  expect(store.getTicket('running')).toMatchObject({ state: 'queued', attempts: 1, externalId: 'previous-thread' })
  expect(store.getTicket('queued')?.state).toBe('queued')
  expect(store.latestReport('running')).toBeUndefined()
  const reader = new DatabaseSync(dbPath, { readOnly: true })
  try {
    expect(reader.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' })
    expect(reader.prepare("SELECT action, detail FROM audit WHERE action = 'recovered'").all())
      .toEqual([{ action: 'recovered', detail: 'legacy: host restarted while running' }])
  } finally {
    reader.close()
  }
})

it('adds execution and permission metadata to a legacy database and preserves existing data', () => {
  insert('legacy')
  store.updateTicket('legacy', { state: 'running', externalId: 'old-thread', attempts: 2 })
  store.appendReport('legacy', { state: 'progress', summary: 'Preserved report' })
  store.close()
  const legacy = new DatabaseSync(dbPath)
  try {
    legacy.exec(`PRAGMA user_version = 0; ALTER TABLE reports DROP COLUMN run_id; ALTER TABLE reports DROP COLUMN generation;
      DROP TABLE team_attempts; DROP TABLE team_tasks; DROP TABLE teams;
      DROP INDEX tickets_current_run; DROP TABLE attention; DROP TABLE runs; ALTER TABLE settings DROP COLUMN revision`)
    for (const column of ['mode', 'fallback_from', 'write_scope', 'initiator_session', 'policy_revision', 'current_run_id', 'generation', 'last_read_report_id']) {
      legacy.exec(`ALTER TABLE tickets DROP COLUMN ${column}`)
    }
  } finally {
    legacy.close()
  }

  store = new TicketStore(dbPath)
  expect(store.getTicket('legacy')).toMatchObject({ kind: 'codex', mode: 'implement', externalId: 'old-thread', fallbackFrom: undefined,
    writeScope: undefined, initiatorSession: undefined, policyRevision: undefined, generation: 0, currentRunId: undefined })
  expect(store.latestReportView('legacy')).toMatchObject({ runId: null, generation: null, report: { summary: 'Preserved report' } })
  expect(store.listAudit('legacy', 1)[0].action).toBe('delegate')
  const queued = store.recoverLegacyRun('legacy')!
  const runId = store.beginRun(queued, 'test-host')!
  expect(store.handoffRun(runId, 'test-host', { from: 'codex', to: 'agy', code: 'codex_error' }))
    .toMatchObject({ generation: 2 })
  store.close()

  store = new TicketStore(dbPath)
  expect(store.queryTickets({ kind: 'codex' }).total).toBe(0)
  expect(store.queryTickets({ kind: 'agy' }).items).toMatchObject([{
    id: 'legacy', kind: 'agy', fallbackFrom: 'codex', state: 'queued', attempts: 0, externalId: undefined,
  }])
  expect(store.fallbackCode('legacy')).toBe('codex_error')
  expect(store.getTicket('legacy')?.mode).toBe('implement')
})

it('persists plan mode and read-only scope through retry, append and DB reopen', () => {
  expect(() => insert('invalid', { kind: 'ds', mode: 'plan' })).toThrow('requires kind="codex"')
  expect(store.getTicket('invalid')).toBeUndefined()
  const scope = { kind: 'codex', mode: 'plan', writeScope: 'read-only', context: { goal: 'token=[REDACTED]' } }
  const ticket = insert('plan', { mode: 'plan', writeScope: 'workspace-write', context: { goal: 'token=fixture-marker' } })
  expect(ticket).toMatchObject(scope)
  const runId = store.beginRun(ticket, 'host')!
  for (const to of ['agy', 'ds'] as const) {
    expect(() => store.handoffRun(runId, 'host', { from: 'codex', to, code: 'timeout' }))
      .toThrow('降级会放宽写权限')
  }
  expect(store.finishRun(runId, 'failed', { state: 'failed', summary: 'Timed out' }, 'Timed out')).toBe(true)
  store.close()
  store = new TicketStore(dbPath)
  const retry = store.retryTicket(ticket.id, { requestId: 'retry-plan' })
  expect(retry).toMatchObject({ status: 200, queued: scope })
  if (retry.status !== 200 || !retry.queued) throw new Error('Missing queued retry')
  const report = {
    state: 'ready' as const, summary: 'Planned', plan: { goal: 'Goal', steps: ['Inspect'], files: [], risks: [], verification: [] },
  }
  expect(store.finishRun(store.beginRun(retry.queued, 'host')!, 'ready', report, report.summary)).toBe(true)
  expect(store.latestReport(ticket.id)).toEqual(report)
  expect(store.appendInput(ticket.id, { requestId: 'append-plan', text: 'Add verification' }))
    .toMatchObject({ status: 200, queued: scope })
})

it('refuses a persisted read-only handoff in the store', () => {
  const id = 'read-only'
  store.createTicket({ id, kind: 'codex', title: id, brief: id, repo: dir, cwd: dir, branch: id, writeScope: 'read-only' })
  const runId = store.beginRun(store.getTicket(id)!, 'test-host')!
  store.updateRun(runId, { externalId: 'codex-thread' })
  expect(() => store.handoffRun(runId, 'test-host', { from: 'codex', to: 'agy', code: 'provider_unavailable' }))
    .toThrow('降级会放宽写权限')
  expect(store.getTicket(id)).toMatchObject({ kind: 'codex', state: 'running', attempts: 1, externalId: 'codex-thread' })
})

it('migrates existing runs with unknown prompt and execution metadata and persists new metadata', () => {
  const oldRunId = store.beginRun(insert('old'), 'test-host')!
  const legacy = new DatabaseSync(dbPath)
  try {
    for (const column of ['prompt_version', 'prompt_fragments', 'package_version', 'prompt_revision', 'prompt_overrides',
      'progress_summary', 'model', 'effort', 'model_source', 'effort_source']) {
      legacy.exec(`ALTER TABLE runs DROP COLUMN ${column}`)
    }
    legacy.exec('PRAGMA user_version = 0; ALTER TABLE tickets DROP COLUMN model; ALTER TABLE tickets DROP COLUMN effort')
  } finally {
    legacy.close()
  }
  store.close()
  store = new TicketStore(dbPath)
  const unknown = { promptVersion: null, promptFragments: null, packageVersion: null, promptRevision: null, overrides: null,
    model: null, effort: null, modelSource: null, effortSource: null }
  expect(store.getRun(oldRunId)).toMatchObject({ ...unknown, ticketId: 'old' })
  expect(store.getTicket('old')).toMatchObject({ model: undefined, effort: undefined })

  const runId = store.beginRun(insert('new'), 'test-host')!
  const metadata = {
    promptVersion: '0123456789abcdef', promptFragments: ['base', 'recovery'], packageVersion: '0.2.6',
    promptRevision: 2, overrides: ['boundary', 'team'] as ['boundary', 'team'],
    model: 'new-model', effort: 'low' as const, modelSource: 'ticket' as const, effortSource: 'panel' as const,
  }
  expect(store.updateRun(runId, metadata)).toBe(true)
  expect(store.updateRun(runId, { externalId: 'thread-new' })).toBe(true)
  store.close()
  store = new TicketStore(dbPath)
  expect(store.getRun(runId)).toMatchObject({ ...metadata, externalId: 'thread-new' })
  expect(store.getRun(oldRunId)).toMatchObject(unknown)
})

it('keeps existing prompt versions when adding override metadata to an older database', () => {
  const runId = store.beginRun(insert('pre-overrides'), 'test-host')!
  const metadata = { promptVersion: '0123456789abcdef', promptFragments: ['base'], packageVersion: '0.2.5' }
  expect(store.updateRun(runId, metadata)).toBe(true)
  store.close()
  const legacy = new DatabaseSync(dbPath)
  try {
    legacy.exec('PRAGMA user_version = 0; ALTER TABLE runs DROP COLUMN prompt_revision; ALTER TABLE runs DROP COLUMN prompt_overrides')
  } finally {
    legacy.close()
  }
  store = new TicketStore(dbPath)
  expect(store.getRun(runId)).toMatchObject({ ...metadata, promptRevision: null, overrides: null })
})

it('commits twenty writes across concurrent SQLite connections', async () => {
  const url = new URL('../src/store/db.ts', import.meta.url).href
  const writers = Array.from({ length: 4 }, (_, worker) => new Promise<void>((resolve, reject) => {
    const writer = new Worker(`
      const { workerData } = require('node:worker_threads')
      void (async () => {
        const { TicketStore } = await import(workerData.url)
        const store = new TicketStore(workerData.dbPath)
        try {
          for (let i = 0; i < 5; i++) {
            const id = workerData.worker + '-' + i
            store.createTicket({ id, title: id, brief: id, kind: 'codex', repo: '/', cwd: '/', branch: id })
          }
        } finally { store.close() }
      })().catch(error => { throw error })
    `, { eval: true, workerData: { url, dbPath, worker } })
    writer.once('error', reject)
    writer.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Writer exited with ${code}`)))
  }))
  const results = await Promise.allSettled(writers)
  expect(results).toEqual(Array.from({ length: 4 }, () => ({ status: 'fulfilled', value: undefined })))
  expect(store.listTickets()).toHaveLength(20)
})

it('filters exactly the stuck and latest non-withdrawn failures and only retries eligible targets', () => {
  const seed = (id: string, sessionId = 'root') => {
    const ticket = insert(id, { initiatorSession: 'root' })
    store.finishQueued(ticket, 'host', 'ready', { state: 'ready', summary: 'Ready' }, 'Ready')
    store.enqueueDelivery({ ticketId: id, runKey: id, sessionId, messageId: 'notice-' + id, text: 'notice' })
  }
  for (const reason of ['session/deleted', 'session/not-found', 'session/worker', 'withdrawn']) {
    seed(reason)
    const [claim] = store.claimDueDeliveries(Date.now(), 1)
    store.markDropped(reason, reason, claim.lockedAt)
    expect(store.latestDelivery(reason)?.canRetry).toBe(false)
    expect(store.retryDelivery(reason, reason)).toBe(false)
  }
  seed('mismatch', 'other')
  const [other] = store.claimDueDeliveries(Date.now(), 1)
  store.markDropped(other.runKey, 'ECONNRESET', other.lockedAt)
  expect(store.retryDelivery('mismatch', other.runKey)).toBe(false)
  seed('12345678-stuck')
  for (let i = 0; i < 3; i++) {
    const [claim] = store.claimDueDeliveries(Date.now(), 1)
    expect(store.retryDelivery(claim.ticketId, claim.runKey)).toBe(false)
    store.markRetry(claim.runKey, 'ECONNRESET', Date.now(), claim.lockedAt)
  }
  seed('pending')
  expect(store.deliveryHealth()).toEqual({ pendingDeliveries: 2, stuckDeliveries: 1, droppedDeliveries: 4 })
  expect(store.queryTickets({ deliveryIssues: true }).items.map(row => row.id).sort()).toEqual([
    '12345678-stuck', 'mismatch', 'session/deleted', 'session/not-found', 'session/worker',
  ])
  expect(store.queryTickets({ deliveryIssues: true, q: '#12345678' })).toMatchObject({ total: 1, items: [{ id: '12345678-stuck' }] })
  expect(store.retryDelivery('12345678-stuck', '12345678-stuck')).toBe(true)
  expect(store.retryDelivery('12345678-stuck', '12345678-stuck')).toBe(false)
  expect(store.queryTickets({ deliveryIssues: true }).total).toBe(4)
  expect(store.claimDueDeliveries(Date.now(), 2)).toContainEqual(expect.objectContaining({ messageId: 'notice-12345678-stuck' }))
})

it('rolls back a rework if recording its review fails and rejects a superseded report', () => {
  const ticket = insert('review')
  const runId = store.beginRun(ticket, 'test-host')!
  const binding = { baseCommit: 'a'.repeat(40), head: 'b'.repeat(40), patchDigest: 'd'.repeat(64), evidenceDigest: 'c'.repeat(64) }
  store.updateRun(runId, { baseCommit: binding.baseCommit })
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'done' }, 'done')
  const ready = store.getTicket(ticket.id)!
  const request = {
    ticketId: ticket.id, expectedGeneration: ready.generation, expectedRunId: runId,
    expectedReportId: store.latestReportView(ticket.id)!.reportId, expectedEvidenceDigest: binding.evidenceDigest,
    requestId: 'review-request', verdict: 'changes_requested' as const, rework: true, summary: 'revise', findings: [],
  }
  const submit = () => store.recordReview(request, 'root', binding, ready)
  using db = new DatabaseSync(dbPath)
  db.exec("CREATE TRIGGER reject_review BEFORE INSERT ON reviews BEGIN SELECT raise(ABORT, 'write rejected'); END")
  expect(submit).toThrow('write rejected')
  expect(store.getTicket(ticket.id)).toEqual(ready)
  expect(store.continuationForTicket(ready)).toBeUndefined()
  expect(store.latestReview(ticket.id)).toBeNull()
  db.exec('DROP TRIGGER reject_review')
  expect(store.recordReview({ ...request, rework: false, verdict: 'insufficient_evidence', requestId: 'first' },
    'root', binding, ready)).toMatchObject({ status: 200 })
  expect(store.latestReview(ticket.id)).toMatchObject({ verdict: 'insufficient_evidence', generation: 1 })
  store.appendReport(ticket.id, { state: 'ready', summary: 'replacement' })
  expect(submit()).toEqual({ status: 409 })
  expect(store.getTicket(ticket.id)).toEqual(ready)
})

it('counts each run and usage step once, preserving failed attempts, handoffs and wall time', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(100)
    const ticket = insert('cost')
    vi.setSystemTime(105)
    const builder = store.beginRun(ticket, 'host')!
    store.recordUsage(builder, { inputTokens: 5, outputTokens: 3 })
    store.recordUsage(builder, { totalTokens: 8 })
    vi.setSystemTime(115)
    store.finishRun(builder, 'failed', { state: 'failed', summary: 'failed', usage: { totalTokens: 8 } }, 'failed')
    vi.setSystemTime(120)
    expect(store.retryTicket(ticket.id, { requestId: 'again' })).toMatchObject({ status: 200 })
    const manual = store.beginRun(store.getTicket(ticket.id)!, 'host')!
    store.recordUsage(manual, { totalTokens: 4 })
    vi.setSystemTime(140)
    const automatic = store.nextAttempt(manual, 'host', 'timeout', true)!
    store.recordUsage(automatic, { totalTokens: 2 })
    vi.setSystemTime(150)
    const queued = store.handoffRun(automatic, 'host', { from: 'codex', to: 'ds', code: 'unavailable' })!
    vi.setSystemTime(160)
    const fallback = store.beginRun(queued, 'host')!
    for (const seq of [5, 5, 6]) store.recordUsage(fallback, { inputTokens: 2, outputTokens: 1 }, 'executor', seq)
    vi.setSystemTime(180)
    store.finishRun(fallback, 'ready', { state: 'ready', summary: 'done', usage: { totalTokens: 6 } }, 'done')
    const event = { stage: 'verifier' as const, runId: fallback, eventId: 'activation', requestId: 'verify',
      startedAt: 195, durationMs: 10, failed: true, usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } }
    expect(store.recordCost(event)).toBe(true)
    expect(store.recordCost(event)).toBe(false)
    store.recordCost({ ...event, stage: 'evidence', startedAt: 190, failed: false, usage: undefined,
      cacheHit: true, patchBytes: 120, contextBytes: 12 })
    expect(store.costSummary(ticket.id)).toMatchObject({
      ticketId: ticket.id, target: 'ds', generation: 4,
      total: { durationMs: 105, totalTokens: 24, failed: { durationMs: 50, totalTokens: 18 } },
      stages: {
        builder: { count: 1, durationMs: 10, totalTokens: 8, failed: { count: 1 } },
        retry: { count: 2, durationMs: 30, totalTokens: 6, failed: { count: 2 } },
        fallback: { count: 1, durationMs: 20, inputTokens: 4, outputTokens: 2, totalTokens: 6 },
        evidence: { durationMs: 10, cacheHit: 1, bytes: { patch: 120, context: 12 }, totalTokens: null },
        verifier: { count: 1, durationMs: 10, failed: { totalTokens: 4 } },
      },
    })
    expect(store.costSummary(ticket.id, { requestId: 'again' })?.total.totalTokens).toBe(12)
    expect(store.costSummary(ticket.id, { requestId: 'verify' })?.total.durationMs).toBe(15)
    expect(store.costSummary(ticket.id, { generation: 4, runId: fallback, stage: 'verifier' })?.events)
      .toMatchObject([{ requestId: 'verify', totalTokens: 4 }])
    expect(store.costSummary(ticket.id, { generation: 3, runId: fallback })?.events).toEqual([])
    expect(store.ticketUsage(ticket.id).totalTokens).toBe(20)
    expect(store.costSummary(insert('unrelated').id)?.total.totalTokens).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('commits or rolls back approval, team indexes, leased run, evidence, review and delivery as one unit', () => {
  const id = 'atomic'
  const observed = vi.fn()
  const unsubscribe = store.changes.subscribe(id, observed)
  const tables = ['settings', 'teams', 'team_tasks', 'team_attempts', 'tickets', 'audit', 'path_leases', 'runs',
    'run_usage', 'reports', 'evidence_snapshots', 'reviews', 'deliveries']
  using reader = new DatabaseSync(dbPath, { readOnly: true })
  const counts = () => tables.map(table => reader.prepare('SELECT count(*) AS n FROM ' + table).get()!.n)
  const before = counts()
  const write = (abort: boolean) => store.teamTransaction(db => {
    const teamId = 'team'
    const approvalId = 'approval'
    const taskKey = 'task'
    const requestId = 'dispatch'
    store.updateVersionedSetting('team.approval.' + approvalId, () => ({
      value: teamId, actor: 'host', action: 'team_approved', before: null, after: teamId,
    }))
    const ticket = store.createTicket({ id, title: id, brief: id, kind: 'codex', repo: dir, cwd: join(dir, id),
      branch: id, initiatorSession: 'root' }, undefined, { teamId, requestId, taskKey, planDigest: 'a'.repeat(64) })
    const leases = store.acquirePathLeases(id, 60000)!
    const runId = store.beginRun(ticket, 'test-host', leases)!
    const binding = { baseCommit: 'a'.repeat(40), head: 'b'.repeat(40), patchDigest: 'd'.repeat(64), evidenceDigest: 'c'.repeat(64) }
    store.updateRun(runId, { baseCommit: binding.baseCommit })
    store.finishRun(runId, 'ready', { state: 'ready', summary: 'done', usage: { inputTokens: 5 } }, 'done')
    const { reportId } = store.latestReportView(id)!
    store.evidenceSnapshot({ ticketId: id, runId, reportId, head: binding.head, generation: 1 })
    expect(store.recordReview({ ticketId: id, expectedGeneration: 1, expectedRunId: runId, expectedReportId: reportId,
      requestId: 'review', verdict: 'insufficient_evidence', summary: 'missing', findings: [] },
      'root', binding, store.getTicket(id)!)).toMatchObject({ status: 200 })
    expect(store.enqueueDelivery({ ticketId: id, runKey: runId, sessionId: 'root', text: 'done', messageId: 'm' })).toBe(true)
    const attempt = { requestId, ticketId: id, generation: 1, runId }
    db.prepare('INSERT INTO teams(team_id, payload) VALUES (?, ?)').run(teamId, JSON.stringify({
      teamId, approval: { approvalId }, tasks: [{ taskKey, attempts: [attempt] }],
    }))
    store.teamTransaction(inner => {
      expect(inner).toBe(db)
      expect(inner.prepare('SELECT run_id FROM team_attempts').get()?.run_id).toBe(runId)
      expect(store.listPathLeases()[0].runId).toBe(runId)
      expect(counts()).toEqual(before)
      expect(observed).not.toHaveBeenCalled()
      if (abort) throw new Error('after delivery')
    })
  })
  try {
    expect(() => write(true)).toThrow('after delivery')
    expect(counts()).toEqual(before)
    expect(observed).not.toHaveBeenCalled()
    write(false)
    expect(observed).toHaveBeenCalledOnce()
    expect(counts().every((count, i) => Number(count) > Number(before[i]))).toBe(true)
  } finally { unsubscribe() }
})

it('keeps ticket totals and run lower bounds distinct across partial steps, replay and late notices', () => {
  const { id } = insert('partial')
  const runId = store.beginRun(store.getTicket(id)!, 'host')!
  const known = () => knownUsage(store, id, runId)
  expect(known()).toBeNull()
  expect(sumKnown([null, null])).toEqual({ sum: null, missing: 2 })
  expect(sumKnown([null, 0])).toEqual({ sum: 0, missing: 1 })
  store.recordUsage(runId, { inputTokens: 5, outputTokens: 4, totalTokens: 7 }, 'executor', 1)
  store.recordUsage(runId, { outputTokens: 2 }, 'executor', 2)
  expect(store.knownTokens(id)).toBe(9)
  expect(known()).toBe(11)
  const cost = { runId, startedAt: 1, durationMs: 1, failed: false, usage: { inputTokens: 3, outputTokens: null, totalTokens: null } }
  for (let i = 0; i < 2; i++) {
    store.recordCost({ ...cost, stage: 'verifier', eventId: 'verify' })
    store.recordCost({ ...cost, stage: 'verifier', eventId: 'duplicate', replay: true })
    store.recordCost({ ...cost, stage: 'notification', eventId: 'notice' })
  }
  const settled = known()
  expect(settled).toBe(17)
  for (let i = 0; i < 2; i++) store.recordUsage(runId, { inputTokens: 8 }, 'notification', 1)
  expect(known()).toBe(22)
  expect(usageSince(known(), settled)).toBe(5)
  expect(store.costSummary(id)).toMatchObject({ total: { totalTokens: 7, unknownUsage: 3 }, replay: { verify: 1 } })
})
