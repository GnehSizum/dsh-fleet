import type { Context } from '@deepseek-ai/cordis'
import { projectToolSchema, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FleetRuntime } from '../src/app/runtime.ts'
import { Config } from '../src/deployment.ts'
import { failure, type RunResult } from '../src/executors/adapter.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import { executionHostId, processIdentity } from '../src/executors/process.ts'
import { TicketStore } from '../src/store/db.ts'
import { importLegacy } from '../src/team/legacy.ts'
import { deriveTeamState, type Attempt, type Team } from '../src/team/state.ts'
import { TeamService } from '../src/team/service.ts'
import { teamSnapshot, waitForChange } from '../src/team/wait.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { tempDir } from './support.ts'

let dir: string
let store: TicketStore
let ledger: TeamService
let runtime: FleetRuntime
let close: (() => Promise<void>) | undefined
const tools = new Map<string, ToolDefinition>()
const teamId = 'team'
const session = 'root'
const config = (enabled = true) => Config({ stateDir: dir, team: { enabled }, deliver: { enabled: false } })
const task = (taskKey: string) => ({ taskKey, ownedPaths: [taskKey], title: taskKey, brief: 'work', executor: 'codex' as const })
// Serialize historical fixtures before import, never mutate live service state.
let fixture: Team
function create(...keys: string[]) {
  fixture = { schemaVersion: 1, teamId, initiatorSession: session, repo: dir, createdAt: 1, updatedAt: 1,
    state: 'queued', tasks: keys.map(key => ({ ...task(key), state: 'queued', attempts: [] })) }
}
function bind(key: string, { requestId, ticketId = null, runId = null, generation = null }: {
  requestId: string; ticketId?: string | null; runId?: string | null; generation?: number | null
}, result: Partial<Attempt> = {}) {
  const initial = { ticketId, runId, generation }
  const attempt: Attempt = { requestId, initial, ...initial, tokens: null, elapsedMs: null, state: 'running', startedAt: 1,
    endedAt: null, retry: false, reportId: null, reviewVerdict: null, productionAccepted: null, evidenceDigest: null,
    error: null, stopReason: null, ...result }
  const t = fixture.tasks.find(t => t.taskKey === key)!
  t.state = attempt.retry ? 'waiting' : attempt.state
  t.attempts.push(attempt)
  fixture.state = deriveTeamState(fixture.tasks)
  return attempt
}
async function publishLegacy(team = fixture) {
  const root = join(dir, 'teams', team.teamId)
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'ledger.json'), JSON.stringify(team))
  const rows = team.tasks.flatMap(t => t.attempts.filter(a => a.ticketId || a.runId)
    .map(({ ticketId, runId }) => ({ ticketId, runId })))
  if (rows.length) await writeFile(join(root, 'bindings.json'), JSON.stringify(rows))
}
async function importFixture() {
  await publishLegacy()
  importLegacy(store, dir)
}
const call = (name: string, args: unknown, signal = new AbortController().signal) =>
  tools.get(name)!.execute(args, { signal } as ToolRunContext)
const wait = (args: unknown, signal?: AbortSignal) => call('fleet_wait', args, signal)
const cancel = (args: object = { teamId }) => call('fleet_cancel', { ...args, reason: 'stop work' })
const snapshot = () => ledger.getTeam(teamId)
const ledgerBytes = () => readFile(join(dir, 'teams', teamId, 'ledger.json'), 'utf8')

function ticket(id: string, initiatorSession = session, paths = [id]) {
  return store.createTicket({ id, initiatorSession, kind: 'codex', repo: dir, cwd: join(dir, id), branch: id,
    title: id, brief: id, context: { ownedPaths: paths } })
}

async function running(id: string, host = executionHostId, ttl = 60_000) {
  const t = ticket(id)
  const lease = store.acquirePathLeases(id, ttl)!
  const runId = store.beginRun(t, host, lease)!
  bind(id, { requestId: id, ticketId: id, runId, generation: 1 })
  return runId
}

async function mount(enabled = true, recoveryFailed = false) {
  const agent = {
    id: session, session: { header: { id: session } },
    ctx: { tools: { register(tool: ToolDefinition) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } } },
  }
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  runtime = new FleetRuntime({
    agents: { list: () => [agent] }, on() {}, logger,
    effect: (setup: () => () => Promise<void>) => { close = setup() },
  } as unknown as Context, config(enabled))
  runtime.control({ paused: true })
  runtime.mount()
  await runtime.whenRecovered()
  if (recoveryFailed) expect(logger.error).toHaveBeenCalled()
  else expect(logger.error.mock.calls).toEqual([])
}

beforeEach(async () => {
  dir = await tempDir('team-runtime')
  store = new TicketStore(join(dir, 'fleet.sqlite'))
  ledger = new TeamService(config(), store)
  vi.spyOn(CodexAdapter.prototype, 'start').mockRejectedValue(new Error('No live calls'))
})
afterEach(async () => {
  vi.useRealTimers()
  await close?.()
  close = undefined
  vi.restoreAllMocks()
  store.close()
  await rm(dir, { recursive: true, force: true })
})

it('projects strict tool schemas and rejects out-of-session, ambiguous and unowned targets', async () => {
  await mount()
  expect(tools.size).toBe(15)
  for (const name of ['fleet_team_start', 'fleet_team_report', 'fleet_wait', 'fleet_cancel']) expect(() => projectToolSchema(tools.get(name)!, true)).not.toThrow()
  for (const input of [{}, { teamId, ticketId: 'x' }, { taskKey: 'a' }, { ticketId: 'x', taskKey: 'a' },
    { ticketId: ' ' }, { teamId: '../x' }, { teamId, taskKey: ' ' }, { teamId, global: true },
    ...[0, -1, 300_001, 1.1, '12', null].map(timeoutMs => ({ teamId, timeoutMs }))]) {
    expect(await wait(input)).toMatchObject({ status: 400 })
  }
  ticket('secret', 'other')
  create('secret')
  bind('secret', { requestId: 'x', ticketId: 'secret' })
  await importFixture()
  expect(await wait({ ticketId: 'secret' })).toMatchObject({ status: 404 })
  expect(await wait({ teamId })).toMatchObject({ status: 404 })
  expect(await cancel()).toMatchObject({ status: 404 })
  expect(await cancel({ teamId, global: true })).toMatchObject({ status: 400 })
  expect(await cancel({ teamId, ticketId: 'secret' })).toMatchObject({ status: 400 })
  expect(store.getTicket('secret')?.state).toBe('queued')
  await publishLegacy({ ...fixture, teamId: 'legacy', tasks: [], state: 'queued', initiatorSession: undefined })
  importLegacy(store, dir)
  expect(await wait({ teamId: 'legacy' })).toMatchObject({ status: 404 })
  expect(await cancel({ teamId: 'legacy' })).toMatchObject({ status: 404 })
})

it('reads tickets only on commit, never scans on a timer, and cleans independent waiters on abort and timeout', async () => {
  await mount()
  const target = ticket('a')
  const reads = vi.spyOn(TicketStore.prototype, 'getTicket')
  vi.useFakeTimers()
  const abort = new AbortController()
  const input = { ticketId: 'a' }
  const first = wait(input)
  const second = wait(input)
  const interrupted = wait(input, abort.signal)
  const timeout = wait({ ...input, timeoutMs: 500 })
  await vi.advanceTimersByTimeAsync(499)
  expect(reads).toHaveBeenCalledTimes(4)
  expect(vi.getTimerCount()).toBe(4)
  abort.abort()
  await expect(interrupted).rejects.toMatchObject({ name: 'AbortError' })
  await vi.advanceTimersByTimeAsync(1)
  expect(await timeout).toEqual({ status: 408, code: 'wait_timeout' })
  expect(vi.getTimerCount()).toBe(2)
  expect(reads).toHaveBeenCalledTimes(4)
  const runId = store.beginRun(target, executionHostId)!
  await vi.advanceTimersByTimeAsync(10)
  store.finishRun(runId, 'waiting', { state: 'waiting', summary: 'more' }, 'next')
  await vi.advanceTimersByTimeAsync(10)
  expect(vi.getTimerCount()).toBe(2)
  const next = store.appendInput('a', { text: 'go', requestId: 'again' })
  if (next.status !== 200) throw new Error('missing continuation')
  const resumed = store.beginRun(next.queued!, executionHostId)!
  store.finishRun(resumed, 'blocked', { state: 'blocked', summary: 'ask', question: { text: 'why?' } }, 'ask')
  const expected = { ...input, state: 'blocked', generation: 2, runId: resumed, status: 200,
    attentionId: store.pendingAttention('a')!.attentionId }
  expect(await first).toEqual(expected)
  expect(await second).toEqual(expected)
  expect(await wait(input)).toEqual(expected)
  expect(vi.getTimerCount()).toBe(0)
  reads.mockClear()
  store.updateTicket('a', { state: 'failed' })
  expect(reads).toHaveBeenCalledTimes(1)
})

it.each(['failed', 'ready', 'cancelled'] as const)('wakes on %s, including a queued settlement without currentRunId', async state => {
  await mount()
  const t = ticket('a')
  const pending = wait({ ticketId: t.id })
  const run = store.finishQueued(t, executionHostId, state, { state: state === 'cancelled' ? 'dropped' : state, summary: state }, state)!
  expect(await pending).toMatchObject({ status: 200, state, ...run })
  expect(await wait({ ticketId: t.id })).toEqual(await pending)
})

it('wakes on a SQLite commit during an outstanding read and preserves retry history', async () => {
  create('a', 'b')
  bind('a', { requestId: 'one' }, { state: 'failed', retry: true, tokens: 7, endedAt: 1 })
  await publishLegacy()
  await mount()
  const gate = Promise.withResolvers<void>()
  const taskWait = waitForChange(ledger.changes, teamId, 3000, new AbortController().signal, async () => {
    const team = await snapshot()
    await gate.promise
    return teamSnapshot(team!, 'a')
  })
  expect(await wait({ teamId })).toMatchObject({ status: 200, state: 'waiting', summary: { total: { count: 1 } } })
  expect(await cancel()).toMatchObject({ status: 200, state: 'cancelled' })
  gate.resolve()
  expect(await taskWait).toMatchObject({ state: 'cancelled', tasks: [{ taskKey: 'a',
    attempts: [{ requestId: 'one', state: 'failed', retry: true, tokens: 7 }] }] })
  expect(await wait({ teamId, taskKey: 'no' })).toMatchObject({ status: 404 })
})

it('aborts outstanding ticket and ledger waits on plugin cleanup', async () => {
  await mount()
  ticket('a')
  create('a')
  await importFixture()
  const pending = Promise.allSettled([wait({ ticketId: 'a' }), wait({ teamId })])
  await close!()
  close = undefined
  expect(await pending).toMatchObject(Array(2).fill({ status: 'rejected', reason: { name: 'AbortError' } }))
})

it('cascades to an active executor, queued work and waiting retry, keeping paths until cancel confirms shutdown', async () => {
  await mount()
  create('a', 'b', 'queued', 'retry', 'done')
  const done = bind('done', { requestId: 'done' }, { state: 'succeeded', endedAt: 1, tokens: 4 })
  const retry = bind('retry', { requestId: 'retry' }, { state: 'failed', retry: true, endedAt: 1 })
  const launched = Promise.withResolvers<void>()
  const stopping = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const result = Promise.withResolvers<RunResult>()
  vi.spyOn(WorktreeManager.prototype, 'create').mockResolvedValue({ dir, branch: 'b', baseCommit: 'base' })
  vi.mocked(CodexAdapter.prototype.start).mockImplementation(async () => {
    launched.resolve()
    return { externalId: 'fake', done: result.promise, async cancel() {
      result.resolve(failure('cancelled', 'done'))
      stopping.resolve()
      await stopped.promise
    } }
  })
  runtime.control({ maxConcurrent: 1 })
  const delegate = (key: string) => runtime.delegate({ kind: 'codex', brief: key, repo: dir, context: { ownedPaths: [key] } },
    new AbortController().signal, session)
  const a = delegate('a')
  const b = delegate('b')
  bind('a', { requestId: 'one', ...a })
  bind('b', { requestId: 'two', ...b })
  await importFixture()
  runtime.control({ paused: false })
  await launched.promise
  const waiting = wait(a)
  const pending = cancel()
  const repeated = cancel()
  try {
    await stopping.promise
    expect(store.getTicket(a.ticketId)?.state).toBe('running')
    expect(store.getTicket(b.ticketId)?.state).toBe('cancelled')
    expect(store.listPathLeases()).toMatchObject([{ ticketId: a.ticketId, path: 'a' }])
    expect((await snapshot())?.state).toBe('running')
    ticket('contender', session, ['a/file'])
    expect(store.acquirePathLeases('contender', 100)).toBeUndefined()
  } finally {
    stopped.resolve()
  }
  expect(await waiting).toMatchObject({ state: 'cancelled', generation: 1 })
  expect(await pending).toEqual({ status: 200, state: 'cancelled', teamId, cancelled: true })
  expect(await repeated).toEqual(await pending)
  expect(CodexAdapter.prototype.start).toHaveBeenCalledOnce()
  expect(store.listPathLeases()).toEqual([])
  const team = (await snapshot())!
  expect(team.tasks.map(t => t.state)).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled', 'succeeded'])
  expect(team.tasks.map(t => t.attempts.at(-1)?.state)).toEqual(['cancelled', 'cancelled', undefined, 'failed', 'succeeded'])
  expect(team.tasks[3].attempts[0]).toEqual(retry)
  expect(team.tasks[4].attempts[0]).toEqual(done)
  for (const { ticketId } of [a, b]) {
    const entries = store.listAudit(ticketId, 20).filter(row => row.action === 'team_cancel')
    expect(entries).toHaveLength(1)
    expect(entries[0].actor).toBe(session)
    expect(JSON.parse(entries[0].detail)).toMatchObject({ teamId, tickets: [a.ticketId, b.ticketId], reason: 'stop work' })
  }
  const bytes = await ledgerBytes()
  const settled = await snapshot()
  expect(await cancel()).toEqual(await pending)
  expect(await ledgerBytes()).toBe(bytes)
  expect(await snapshot()).toEqual(settled)
})

it('preserves single-ticket cancellation shape and synchronizes only the linked active attempt', async () => {
  await mount()
  create('a', 'b')
  ticket('a')
  bind('a', { ticketId: 'a', requestId: 'a' })
  await importFixture()
  expect(await cancel({ ticketId: 'a' })).toEqual({ cancelled: true })
  expect(await cancel({ ticketId: 'a' })).toEqual({ cancelled: false })
  expect(await snapshot()).toMatchObject({ state: 'running', tasks: [
    { state: 'cancelled', attempts: [{ state: 'cancelled', endedAt: expect.any(Number) }] }, { state: 'queued' },
  ] })
})

it('reconciles v1 ready and failed results with bound review and usage, once, preserving missing metrics', async () => {
  create('a', 'b')
  delete fixture.initiatorSession
  const a = await running('a')
  const b = await running('b')
  store.updateRun(a, { baseCommit: 'base' })
  store.finishRun(a, 'ready', { state: 'ready', summary: 'done', usage: { totalTokens: 17 } }, 'ok')
  const reportId = store.latestReportView('a')!.reportId
  expect(store.recordReview({ ticketId: 'a', requestId: 'review', expectedGeneration: 1, expectedRunId: a,
    expectedReportId: reportId, verdict: 'changes_requested', findings: [], summary: 'fix' }, 'reviewer',
  { baseCommit: 'base', head: 'head', evidenceDigest: 'digest', patchDigest: 'patch' }, store.getTicket('a')!).status).toBe(200)
  store.finishRun(b, 'failed', { state: 'failed', summary: 'no' }, 'failed')
  const released = vi.spyOn(TicketStore.prototype, 'releasePathLease')
  await publishLegacy()
  await mount()
  expect(await wait({ teamId })).toMatchObject({ state: 'failed', summary: {
    partialFailure: true, total: { tokens: { sum: 17, missing: 1 } },
  }, tasks: [
    { state: 'succeeded', attempts: [{ reportId, runId: a, evidenceDigest: 'digest', reviewVerdict: 'changes_requested',
      productionAccepted: false, tokens: 17, elapsedMs: expect.any(Number) }] },
    { state: 'failed', attempts: [{ runId: b, reviewVerdict: null, productionAccepted: null, tokens: null }] },
  ] })
  expect(store.listPathLeases()).toEqual([])
  const bytes = await ledgerBytes()
  const settled = await snapshot()
  await close!()
  await mount()
  expect(await ledgerBytes()).toBe(bytes)
  expect(await snapshot()).toEqual(settled)
  expect(settled?.initiatorSession).toBeUndefined()
  expect(released).toHaveBeenCalledTimes(2)
  expect(await cancel()).toMatchObject({ state: 'failed', cancelled: false })
  expect(await ledgerBytes()).toBe(bytes)
  expect(await snapshot()).toEqual(settled)
})

it('fails an orphan and an unlaunched reservation without dispatch or loss of the reason', async () => {
  create('a', 'b')
  bind('a', { requestId: 'a' })
  ticket('b')
  store.acquirePathLeases('b', 120_000)
  bind('b', { requestId: 'b', ticketId: 'b' })
  await publishLegacy()
  await mount()
  expect(await snapshot()).toMatchObject({ state: 'failed', tasks: [
    { attempts: [{ state: 'failed', error: 'orphan_attempt', runId: null }] },
    { attempts: [{ state: 'failed', runId: null, tokens: null, elapsedMs: null }] },
  ], audit: [{ reason: 'orphan_attempt' }, { reason: 'orphan_attempt' }] })
  expect(store.getTicket('b')?.state).toBe('failed')
  expect(store.listPathLeases()).toEqual([])
  expect(CodexAdapter.prototype.start).not.toHaveBeenCalled()
})

it('reclaims a dead executor without restarting it, while ordinary recovery still requeues an unrelated ticket', async () => {
  create('a')
  const runId = await running('a')
  const other = store.beginRun(ticket('other'), executionHostId)!
  const child = spawn('sleep', ['30'], { detached: true })
  const exit = once(child, 'close')
  const identity = processIdentity(child.pid)!
  child.kill()
  await exit
  expect(identity).toBeDefined()
  store.updateRun(runId, identity)
  store.updateRun(other, identity)
  await publishLegacy()
  await mount()
  expect(await snapshot()).toMatchObject({ state: 'failed', tasks: [{ attempts: [{ stopReason: 'executor_exited' }] }] })
  expect(store.getRun(runId)).toMatchObject({ outcome: 'failed', finishedAt: expect.any(Number) })
  expect(store.listPathLeases()).toEqual([])
  expect(store.getTicket('other')?.state).toBe('queued')
  expect(store.getRun(other)?.outcome).toBe('recovered')
})

it.each(['alive', 'unknown', 'group'] as const)('freezes an %s executor across restarts and refuses takeover', async condition => {
  create('a')
  const runId = await running('a', condition === 'unknown' ? 'foreign' : executionHostId, 1)
  const child = spawn('sleep', ['30'], { detached: true })
  const exit = once(child, 'close')
  try {
    const identity = processIdentity(child.pid)!
    // Reused leader identity alone would probe gone. The surviving group vetoes release.
    if (condition === 'group') identity.pidStart += '1'
    store.updateRun(runId, identity)
    const [{ token }] = store.listPathLeases()
    await publishLegacy()
    await mount()
    const reason = condition === 'unknown' ? 'executor_unknown' : 'executor_alive'
    const frozen = { taskKey: 'a', ownedPaths: ['a'], reason }
    expect(await wait({ teamId })).toMatchObject({ state: 'waiting', summary: { frozen: [frozen] } })
    expect(await ledger.summary(teamId)).toMatchObject({ frozen: [frozen] })
    expect(store.getTicket('a')?.state).toBe('blocked')
    expect(store.listAudit('a', 1)[0]).toMatchObject({ action: 'team_freeze', actor: 'host' })
    expect(store.listPathLeases()).toMatchObject([{ token, runId }])
    expect(await runtime.recheck('a')).toMatchObject({ status: 409 })
    expect(await cancel()).toMatchObject({ status: 409, state: 'waiting', cancelled: false })
    expect(child.signalCode).toBeNull()
    await close!()
    close = undefined
  } finally {
    child.kill()
    await exit
  }
  await mount()
  expect(store.listPathLeases()).toMatchObject([{ runId }])
  ticket('other', session, ['a/child'])
  expect(store.acquirePathLeases('other', 120)).toBeUndefined()
  expect(store.getRun(runId)?.finishedAt).toBeNull()
  expect((await snapshot())?.tasks[0].frozenReason).toBeDefined()
})

it('protects expired misbound leases even for a finished ticket and freezes the missing scope', async () => {
  create('a')
  const runId = await running('a', executionHostId, 1)
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'ok' }, 'ok')
  using db = new DatabaseSync(join(dir, 'fleet.sqlite'))
  db.exec("UPDATE path_leases SET path = 'wrong', run_id = NULL, expires_at = 0")
  const [{ token }] = store.listPathLeases()
  await publishLegacy()
  await mount()
  expect(await ledger.summary(teamId)).toMatchObject({ state: 'waiting', frozen: [{ reason: 'lease_mismatch' }] })
  expect(store.listPathLeases()).toContainEqual(expect.objectContaining({ token, path: 'wrong' }))
  expect(store.purgeExpiredPathLeases(Date.now() + 500_000)).toBe(0)
  ticket('other', session, ['a/file'])
  expect(store.acquirePathLeases('other', 500)).toBeUndefined()
  expect(store.getTicket('a')?.state).toBe('ready')
})

it('cancels waiting and blocked tickets without replacing completed run outcomes or leaving pending attention', async () => {
  create('a', 'b')
  const a = await running('a')
  const b = await running('b')
  store.finishRun(a, 'waiting', { state: 'waiting', summary: 'next' }, 'next')
  store.finishRun(b, 'blocked', { state: 'blocked', summary: 'help', question: { text: 'help?' } }, 'help')
  await publishLegacy()
  await mount()
  expect(await ledger.summary(teamId)).toMatchObject({ state: 'waiting', attempts: { waiting: 2 } })
  expect(store.pendingAttention('b')).toBeDefined()
  expect(await call('fleet_pending', {})).toMatchObject({ total: 1, items: [
    { kind: 'attention', ticketId: 'b', teamId, runId: b, action: 'viewTeam', question: 'help?', options: [] },
  ] })
  expect(await cancel()).toMatchObject({ status: 200, state: 'cancelled' })
  expect(store.getTicket('a')?.state).toBe('cancelled')
  expect(store.getTicket('b')?.state).toBe('cancelled')
  expect(store.pendingAttention('b')).toBeUndefined()
  expect(await call('fleet_pending', {})).toEqual({ total: 0, items: [] })
  expect(store.getRun(a)?.outcome).toBe('waiting')
  expect(store.getRun(b)?.outcome).toBe('blocked')
})

it('does not even enumerate the teams directory during disabled recovery', async () => {
  create('a')
  const a = await running('a')
  store.finishRun(a, 'ready', { state: 'ready', summary: 'ok' }, 'ok')
  await publishLegacy()
  const old = await ledgerBytes()
  const list = vi.spyOn(TeamService.prototype, 'listTeams')
  const read = vi.spyOn(TeamService.prototype, 'getTeam')
  await mount(false)
  expect(runtime.teams).toBeUndefined()
  expect(tools.size).toBe(12)
  expect(tools.has('fleet_wait')).toBe(false)
  await expect(cancel()).rejects.toMatchObject({ code: 'INVALID_ARGS' })
  expect(list).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  expect(await ledgerBytes()).toBe(old)
  expect(store.listPathLeases()).toHaveLength(1)
})

it('keeps frozen leases immune to stale release, renewal and lifecycle changes while approval is pending', async () => {
  create('a')
  const run = await running('a')
  const [{ token }] = store.listPathLeases()
  await publishLegacy()
  await mount()
  expect(store.renewPathLease(token, 100)).toBe(false)
  expect(store.releasePathLease(token)).toBe(false)
  expect(store.listPathLeases()).toMatchObject([{ runId: run }])
  expect(await ledger.summary(teamId)).toMatchObject({ state: 'waiting', frozen: [{ reason: 'executor_unknown' }] })
})

it('freezes both claims rather than letting duplicate bindings release a shared ticket', async () => {
  create('a')
  const runId = await running('a')
  const other = structuredClone(fixture)
  other.teamId = 'other'
  other.tasks[0].attempts[0].requestId = 'other'
  await publishLegacy(other)
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'ok' }, 'ok')
  await publishLegacy()
  await mount()
  for (const id of [teamId, 'other']) {
    await expect(ledger.getTeam(id)).rejects.toThrow(/quarantined/)
  }
  expect(store.listPathLeases()).toMatchObject([{ runId }])
})

it('retains the lease and freezes the attempt if an executor rejects stop after completing its result', async () => {
  await mount()
  create('a')
  const launched = Promise.withResolvers<void>()
  const result = Promise.withResolvers<RunResult>()
  vi.spyOn(WorktreeManager.prototype, 'create').mockResolvedValue({ dir, branch: 'b', baseCommit: 'base' })
  vi.mocked(CodexAdapter.prototype.start).mockImplementation(async () => {
    launched.resolve()
    return { externalId: 'fake', done: result.promise, async cancel() {
      result.resolve(failure('cancelled', 'gone?'))
      throw new Error('unable to confirm stop')
    } }
  })
  const a = runtime.delegate({ kind: 'codex', repo: dir, brief: 'a', context: { ownedPaths: ['a'] } },
    new AbortController().signal, session)
  bind('a', { requestId: 'one', ...a })
  await importFixture()
  runtime.control({ paused: false })
  await launched.promise
  expect(await cancel()).toMatchObject({ status: 409, cancelled: false })
  expect(await ledger.summary(teamId)).toMatchObject({ state: 'waiting', frozen: [{ reason: 'stop_unconfirmed' }] })
  expect(store.listPathLeases()).toMatchObject([{ ticketId: a.ticketId }])
  expect(store.getTicket(a.ticketId)?.state).toBe('blocked')
})

it('reclaims a terminal sibling lease without rewriting prior results or running its queued sibling', async () => {
  create('a', 'b')
  const runId = await running('a')
  store.finishRun(runId, 'failed', { state: 'failed', summary: 'no' }, 'no')
  const original = fixture.tasks[0].attempts[0]
  Object.assign(original, { state: 'failed', endedAt: 1, tokens: 5 })
  fixture.tasks[0].state = 'failed'
  await publishLegacy()
  await mount()
  expect(store.listPathLeases()).toEqual([])
  expect((await snapshot())?.tasks[0].attempts).toEqual([original])
  expect(await cancel()).toMatchObject({ status: 200, state: 'cancelled' })
  expect((await snapshot())?.tasks[0].attempts).toEqual([original])
})

it('rejects a stale binding without cancelling a newer queued ticket', async () => {
  await mount()
  create('a')
  ticket('a')
  bind('a', { requestId: 'stale', ticketId: 'a', generation: 5 })
  await importFixture()
  expect(await cancel()).toMatchObject({ status: 409, cancelled: false })
  expect(store.getTicket('a')?.state).toBe('queued')
  expect(await ledger.summary(teamId)).toMatchObject({ frozen: [{ reason: 'binding_mismatch' }] })
  expect(store.listPathLeases()).toMatchObject([{ path: 'a', ticketId: 'a' }])
})

it('recognizes a cancelled generation-zero reservation without rebinding it to a synthetic run', async () => {
  await mount()
  create('a')
  ticket('a')
  store.acquirePathLeases('a', 60_000)
  bind('a', { ticketId: 'a', generation: 0, requestId: 'a' })
  await importFixture()
  expect(await cancel({ ticketId: 'a' })).toEqual({ cancelled: true })
  expect(await snapshot()).toMatchObject({ state: 'cancelled', tasks: [
    { attempts: [{ state: 'cancelled', generation: 0, runId: null }] },
  ] })
  expect(store.listPathLeases()).toEqual([])
})

it('maps cancelled and timed out runs without inferring acceptance or rerunning work', async () => {
  create('a', 'b')
  const a = await running('a')
  const b = await running('b')
  store.finishRun(a, 'cancelled', { state: 'dropped', summary: 'stop' }, 'cancelled: stop')
  store.finishRun(b, 'failed', { state: 'failed', summary: 'idle' }, 'idle_timeout: idle')
  await publishLegacy()
  await mount()
  expect(await wait({ teamId })).toMatchObject({ state: 'timed_out', tasks: [
    { state: 'cancelled', attempts: [{ state: 'cancelled', productionAccepted: null }] },
    { state: 'timed_out', attempts: [{ state: 'timed_out', productionAccepted: null }] },
  ] })
  expect(store.listPathLeases()).toEqual([])
  expect(CodexAdapter.prototype.start).not.toHaveBeenCalled()
})

it('uses v1 binding exclusions on corruption and retains expired leases and frozen queued tickets', async () => {
  create('a', 'b')
  const run = await running('a', executionHostId, 1)
  ticket('b')
  bind('b', { requestId: 'b', ticketId: 'b' })
  ticket('unrelated')
  await publishLegacy()
  await writeFile(join(dir, 'teams', teamId, 'ledger.json'), '{')
  await mount()
  expect(runtime.teams?.quarantined.has(teamId)).toBe(true)
  expect(await wait({ teamId })).toMatchObject({ status: 409 })
  expect(await cancel()).toMatchObject({ status: 409 })
  expect(runtime.control().load.queued).toBe(1)
  expect(store.getTicket('a')?.state).toBe('running')
  expect(store.getRun(run)?.outcome).toBeNull()
  expect(store.listPathLeases()).toMatchObject([{ ticketId: 'a', expiresAt: Number.MAX_SAFE_INTEGER }])
  expect(await cancel({ ticketId: 'b' })).toEqual({ cancelled: false })
  expect(await cancel({ ticketId: 'unrelated' })).toEqual({ cancelled: true })
  expect(store.getTicket('b')?.state).toBe('queued')
  expect(await ledgerBytes()).toBe('{')
})

it('keeps ordinary queued work recoverable while a root writer lock fences old tickets', async () => {
  create('member')
  ticket('member')
  bind('member', { requestId: 'reserved', ticketId: 'member' })
  ticket('ordinary')
  await publishLegacy()
  const path = join(dir, 'teams', '.writer.lock')
  await writeFile(path, 'stale')
  await mount(true, true)
  expect(runtime.teams?.available).toBe(false)
  expect(runtime.control().load.queued).toBe(1)
  expect(await cancel({ ticketId: 'member' })).toEqual({ cancelled: false })
  expect(await cancel({ ticketId: 'ordinary' })).toEqual({ cancelled: true })
  expect(await readFile(path, 'utf8')).toBe('stale')
})
