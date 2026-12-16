import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createModelCatalog } from '../src/app/model-catalog.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import { Config } from '../src/deployment.ts'
import { failure, type RunResult, type StartSpec } from '../src/executors/adapter.ts'
import { AgyAdapter } from '../src/executors/agy.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import { DsAdapter } from '../src/executors/ds.ts'
import { TicketStore } from '../src/store/db.ts'
import { planDigest } from '../src/team/plan.ts'
import { TeamService } from '../src/team/service.ts'
import { git } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

let dir: string
let repo: string
let store: TicketStore
let fleet: FleetRuntime
let close: () => Promise<void>
const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
const tools = new Map<string, ToolDefinition>()
const teamId = 'approved'
const approval = { approvedBy: 'host', reason: 'approved trial' }
const task = (taskKey: string, ownedPaths = [taskKey], dependsOn: string[] = []) => ({
  taskKey, ownedPaths, dependsOn, title: taskKey, brief: 'work on ' + taskKey, executor: 'codex' as const, budgetTokens: 100,
})
const plan = (...tasks: object[]) => ({ teamId, repo, approval, maxConcurrency: 2, totalBudgetTokens: 500, tasks })
const call = (name: string, args: unknown) => tools.get(name)!.execute(args, { signal: new AbortController().signal } as ToolRunContext)
const start = (data: object) => call('fleet_team_start', data)
const wait = () => call('fleet_wait', { teamId, timeoutMs: 3500 })
const cancel = () => call('fleet_cancel', { teamId, reason: 'halt' })
const snapshot = async () => (await fleet.teams!.getTeam(teamId))!
const ledgerPath = () => join(dir, 'teams', teamId, 'ledger.json')
const workers = new Map<string, { spec: StartSpec; finish(result: RunResult): void }>()
const ready = (key: string) => workers.get(key)!.finish({ ok: true, finalText: '', report: { state: 'ready', summary: 'done' } })
const launched = (...keys: string[]) => vi.waitFor(() => {
  expect(logger.error.mock.calls).toEqual([])
  expect([...workers.keys()].sort()).toEqual(keys.sort())
}, { timeout: 3000, interval: 15 })
let pendingStop: Promise<void> | undefined
let peak = 0
let active = 0

async function launch(spec: StartSpec) {
  const result = Promise.withResolvers<RunResult>()
  workers.set(spec.title!, { spec, finish: result.resolve })
  peak = Math.max(peak, ++active)
  return {
    externalId: 'fake', done: result.promise.finally(() => active--),
    async cancel() {
      result.resolve(failure('cancelled', 'stopped'))
      await pendingStop
    },
  }
}

const allowedCommands = ['node check.cjs', 'node a/test.cjs', 'node --version', 'true', 'false', 'missing-command']
let verification: ReturnType<typeof Config>['verification']
async function mount(maxConcurrency = 2, enabled = true) {
  const agent = {
    id: 'root', session: { header: { id: 'root' } },
    ctx: { tools: { register(tool: ToolDefinition) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } } },
  }
  const ctx = {
    agents: { list: () => [agent] }, on() {}, logger,
    effect: (setup: () => () => Promise<void>) => { close = setup() },
  } as unknown as Context
  const catalog = createModelCatalog(ctx, 'mock', async () => '{"models":[]}')
  const config = Config({ stateDir: dir, team: { enabled, maxConcurrency }, deliver: { enabled: false },
    verification: { allowedCommands: [...allowedCommands], maxOutputBytes: 128 } })
  verification = config.verification
  fleet = new FleetRuntime(ctx, config, undefined, catalog)
  fleet.mount()
  await fleet.whenRecovered()
}

beforeEach(async () => {
  dir = await tempDir('foreman')
  repo = await makeRepo(dir)
  store = new TicketStore(join(dir, 'fleet.sqlite'))
  workers.clear()
  pendingStop = undefined
  peak = active = 0
  logger.error.mockClear()
  vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(launch)
  vi.spyOn(DsAdapter.prototype, 'start').mockImplementation(launch)
  vi.spyOn(AgyAdapter.prototype, 'start').mockRejectedValue(new Error('Agy forbidden'))
  await mount()
})

afterEach(async () => {
  await close()
  store.close()
  expect(AgyAdapter.prototype.start).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

it('validates approval, fixed DAG, model constraints, confinement and limits before publication', async () => {
  await symlink(dir, join(repo, 'outside'))
  const a = task('a')
  const valid = plan(a)
  for (const change of [
    { approval: undefined }, { approval: { ...approval, reason: '  ' } }, { approval: { ...approval, approvedBy: '' } },
    { initiatorSession: 'other' }, { tasks: [] }, { tasks: [a, a] }, { tasks: [task('a', [], ['missing'])] },
    { tasks: [task('a', [], ['a'])] }, { tasks: [task('a', [], ['b']), task('b', [], ['a'])] },
    ...[0, 3, 1.5].map(maxConcurrency => ({ maxConcurrency })),
    ...[-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].map(totalBudgetTokens => ({ totalBudgetTokens })),
    ...['..', 'foo/../b', '/abs', 'outside/x', 'foo\\bar'].map(path => ({ tasks: [task('a', [path])] })),
    ...[{ executor: 'agy' }, { executor: 'ds', mode: 'plan' }, { budgetTokens: 0 }, { budgetTokens: 0.5 },
      { model: ' ' }, { model: 'bad model' }, { effort: 'auto' }, { context: { ownedPaths: ['b'] } },
    ].map(patch => ({ tasks: [{ ...a, ...patch }] })),
  ]) expect(await start({ ...valid, ...change })).toMatchObject({ status: 400 })
  vi.spyOn(fleet.modelCatalog, 'current').mockReturnValue({ codex: [{ id: 'm', name: 'm', efforts: ['low'] }], ds: [], agy: [] })
  expect(await start(plan({ ...a, model: 'm', effort: 'high' }))).toMatchObject({ status: 400 })
  await close()
  await mount(1)
  expect(await start(valid)).toMatchObject({ status: 400 })
  expect(await fleet.teams!.listTeams()).toEqual([])
  expect(store.listTickets()).toEqual([])
})

it('binds the approval to the initiating session, freezes defaults and closes all v1 mutation paths', async () => {
  fleet.control({ paused: true })
  fleet.updateModelSettings({ codex: { model: 'approved-model', effort: 'high' } })
  const input = plan({ ...task('a', ['./a/']), context: { goal: 'keep this' } })
  const response = await start(input)
  expect(response).toMatchObject({ status: 200, teamId, planDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await start(input)).toMatchObject({ status: 409 })
  expect(await fleet.cancelTeam(teamId, 'halt', 'other')).toMatchObject({ status: 404 })
  const { planDigest, tasks, audit } = await snapshot()
  expect(audit![0]).toMatchObject({ action: 'team_approved', actor: 'host', reason: approval.reason, planDigest })
  expect(tasks[0]).toMatchObject({ model: 'approved-model', effort: 'high', ownedPaths: ['a'] })
  const legacy = new TeamService(Config({ stateDir: dir, team: { enabled: true } }))
  await expect(legacy.addTask(teamId, taskSpec('b'))).rejects.toThrow(/Immutable/)
  await expect(legacy.startAttempt(teamId, 'a', { requestId: 'x' })).rejects.toThrow(/Immutable/)
  await expect(legacy.transitionTask(teamId, 'a', 'failed')).rejects.toThrow(/Immutable/)
  fleet.updateModelSettings({ codex: { model: 'changed', effort: 'low' } })
  fleet.control({ paused: false })
  await launched('a')
  const { spec } = workers.get('a')!
  expect(spec).toMatchObject({ model: 'approved-model', effort: 'high', mode: 'implement' })
  expect(spec.prompt).toContain('keep this')
  expect(spec.prompt).toContain('work on a')
  ready('a')
  expect(await wait()).toMatchObject({ state: 'succeeded', summary: { planDigest, total: { tokens: { sum: null, missing: 1 } } } })
  expect(fleet.appendInput(spec.ticketId, { requestId: 'again', text: 'change paths' })).toMatchObject({ status: 409 })
  expect((await snapshot()).tasks[0].attempts).toMatchObject([{ ticketId: spec.ticketId, runId: expect.any(String),
    generation: 1, requestId: expect.any(String), reportId: expect.any(String), retry: false }])
})

function taskSpec(taskKey: string) {
  return { taskKey, title: taskKey, brief: 'work', executor: 'codex' as const, ownedPaths: [taskKey] }
}

it('admits in plan order, caps active work at two and waits for every predecessor despite duplicate wakeups', async () => {
  await start(plan(task('join', ['out'], ['a', 'b']), task('a'), { ...task('b'), executor: 'ds' }, task('c')))
  await launched('a', 'b')
  expect(store.listPathLeases().map(r => r.path).sort()).toEqual(['a', 'b'])
  for (let i = 0; i < 10; i++) {
    fleet.teams!.changes.publish(teamId)
    store.changes.publish(workers.get('b')!.spec.ticketId)
  }
  ready('b')
  await launched('a', 'b', 'c')
  expect(store.listTickets()).toHaveLength(3)
  ready('a')
  await launched('a', 'b', 'c', 'join')
  ready('join')
  ready('c')
  expect(await wait()).toMatchObject({ state: 'succeeded', summary: { serialFallbacks: 0 } })
  expect(peak).toBe(2)
  expect(store.listTickets()).toHaveLength(4)
  expect(DsAdapter.prototype.start).toHaveBeenCalledOnce()
  expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(3)
  expect(store.listPathLeases()).toEqual([])
})

it.each([
  [['src'], ['src'], 'path_overlap'], [['src/x'], ['src'], 'path_overlap'],
  [['link/a'], ['src/a/b'], 'path_alias'], [['package.json'], ['other'], 'shared_config_or_repository'],
  [[], ['src'], 'repository_exclusive'],
] as const)('serializes %j vs %j with one auditable fallback', async (a, b, reason) => {
  await mkdir(join(repo, 'src'))
  await symlink('src', join(repo, 'link'))
  await start(plan(task('first', [...a]), task('second', [...b])))
  await launched('first')
  await vi.waitFor(async () => expect((await snapshot()).audit).toContainEqual(expect.objectContaining({ action: 'team_serial', reason })))
  expect(store.listTickets()).toHaveLength(1)
  ready('first')
  await launched('first', 'second')
  ready('second')
  expect(await wait()).toMatchObject({ state: 'succeeded', summary: { serialFallbacks: 1 } })
  expect(peak).toBe(1)
})

it('checks partial usage live, permits exact task budget and holds leases until cancellation completes', async () => {
  const gate = Promise.withResolvers<void>()
  pendingStop = gate.promise
  await start(plan(task('a'), task('b'), task('c')))
  await launched('a', 'b')
  const { ticketId } = workers.get('a')!.spec
  const run = store.getTicket(ticketId)!.currentRunId!
  store.recordUsage(run, { inputTokens: 100 })
  await vi.waitFor(async () => expect((await snapshot()).tasks[0].attempts[0].tokens).toBe(100))
  try {
    store.recordUsage(run, { inputTokens: 101 })
    await vi.waitFor(() => expect(active).toBe(0))
    expect(store.listPathLeases()).toHaveLength(2)
  } finally {
    gate.resolve()
  }
  expect(await wait()).toMatchObject({ state: 'cancelled', summary: { stopReason: 'task_budget_exceeded',
    total: { tokens: { sum: 101, missing: 1 } } } })
  expect((await snapshot()).audit).toContainEqual(expect.objectContaining({ action: 'team_budget', taskKey: 'a' }))
  expect(store.listTickets()).toHaveLength(2)
  expect(store.listPathLeases()).toEqual([])
})

it('includes later verifier costs of succeeded siblings, deduplicates replay and stops at the exact team limit', async () => {
  await start({ ...plan(task('a'), task('b'), task('c')), maxConcurrency: 1, totalBudgetTokens: 10 })
  await launched('a')
  const { spec } = workers.get('a')!
  spec.onEvent({ type: 'usage', totalTokens: 4 })
  ready('a')
  await launched('a', 'b')
  workers.get('b')!.spec.onEvent({ type: 'usage', totalTokens: 2 })
  const event = { stage: 'verifier' as const, runId: store.getTicket(spec.ticketId)!.currentRunId!, eventId: 'verification',
    durationMs: 1, startedAt: Date.now(), failed: false, usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } }
  store.recordCost({ ...event, eventId: 'replay', replay: true })
  store.recordCost(event)
  expect(store.recordCost(event)).toBe(false)
  expect(await wait()).toMatchObject({ state: 'cancelled', summary: { stopReason: 'team_budget_exhausted',
    total: { tokens: { sum: 10 } }, budgets: [{ tokens: { sum: 8 } }, { tokens: { sum: 2 } }, { count: 0 }] } })
  expect((await snapshot()).tasks.map(t => t.state)).toEqual(['succeeded', 'cancelled', 'cancelled'])
  expect(store.listTickets()).toHaveLength(2)
})

it.each(['failed', 'blocked', 'waiting', 'dropped', 'transient', 'timeout', 'policy', 'model', 'scope', 'cancel'] as const)(
  'halts on %s without retry, fallback, sibling leakage or downstream dispatch', async cause => {
    await start(plan({ ...task('a'), model: 'approved', effort: 'high' }, task('b'), task('c', ['c'], ['a'])))
    await launched('a', 'b')
    const { spec, finish } = workers.get('a')!
    if (cause === 'transient') finish(failure('network', 'failed', 'transient'))
    else if (cause === 'timeout') finish(failure('timeout', 'elapsed', 'timeout'))
    else if (cause === 'policy') spec.onEvent({ type: 'tool_call', toolCall: { toolCallId: 'nested', name: 'fleet_team_start' } })
    else if (cause === 'model') spec.onEvent({ type: 'usage', totalTokens: 3, model: 'other' })
    else if (cause === 'scope') {
      await writeFile(join(spec.cwd, 'unapproved.txt'), 'outside scope')
      ready('a')
    } else if (cause === 'cancel') await call('fleet_cancel', { ticketId: spec.ticketId, reason: 'stop' })
    else finish({ ok: true, finalText: '', report: { state: cause, summary: 'interrupted',
      ...(cause === 'blocked' && { question: { text: 'help' } }) } })
    const expected = cause === 'timeout' ? 'timed_out'
      : ['blocked', 'waiting', 'dropped', 'cancel'].includes(cause) ? 'cancelled' : 'failed'
    expect(await wait()).toMatchObject({ state: expected, summary: { stopReason: expect.any(String) } })
    const team = await snapshot()
    expect(team.tasks.map(t => t.state)).toEqual([expected, 'cancelled', 'cancelled'])
    expect(team.tasks.map(t => t.attempts.length)).toEqual([1, 1, 0])
    expect(store.listTickets()).toHaveLength(2)
    expect(store.listPathLeases()).toEqual([])
    expect(store.pendingAttention(spec.ticketId)).toBeUndefined()
    expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(2)
    expect(fleet.retry(spec.ticketId, 'again')).toMatchObject({ status: 409 })
    if (['policy', 'model', 'scope'].includes(cause)) expect(team.tasks[0].attempts[0].stopReason).toMatch(/policy_violation/)
  })

it('does not launch a queued sibling in the slot released by a failing executor', async () => {
  fleet.control({ maxConcurrent: 1 })
  await start(plan(task('a'), task('b'), task('c')))
  await launched('a')
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(2))
  workers.get('a')!.finish(failure('provider', 'stop', 'provider'))
  expect(await wait()).toMatchObject({ state: 'failed' })
  expect(store.listTickets().map(t => t.state).sort()).toEqual(['cancelled', 'failed'])
  expect(CodexAdapter.prototype.start).toHaveBeenCalledOnce()
})

it('makes host cancellation idempotent and stops observing after the terminal snapshot', async () => {
  await start(plan(task('a'), task('b'), task('c')))
  await launched('a', 'b')
  const result = await Promise.all([cancel(), cancel()])
  expect(result[0]).toMatchObject({ state: 'cancelled' })
  expect(result[1]).toEqual(result[0])
  const team = await snapshot()
  expect(team.audit?.filter(a => a.action === 'team_cancel')).toHaveLength(1)
  expect(team.stopReason).toBe('host_cancel')
  expect(store.listPathLeases()).toEqual([])
  await close()
  await mount()
  expect(await snapshot()).toEqual(team)
  expect(store.listTickets()).toHaveLength(2)
})

it('freezes a changed binding, aborts local work and preserves the lease across restarts', async () => {
  await start(plan(task('a'), task('b'), task('c')))
  await launched('a', 'b')
  const { ticketId } = workers.get('a')!.spec
  const db = new DatabaseSync(join(dir, 'fleet.sqlite'))
  db.prepare("UPDATE tickets SET model = 'changed' WHERE id = ?").run(ticketId)
  db.close()
  store.changes.publish(ticketId)
  expect(await wait()).toMatchObject({ state: 'waiting', summary: { stopReason: 'binding_mismatch' } })
  expect((await snapshot()).tasks.map(t => t.state)).toEqual(['waiting', 'cancelled', 'cancelled'])
  await close()
  await mount()
  expect(store.listPathLeases()).toMatchObject([{ ticketId, expiresAt: Number.MAX_SAFE_INTEGER }])
  expect(store.listTickets()).toHaveLength(2)
  expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(2)
})

it('rejects a changed alias before launch even if the new destination is inside the repository', async () => {
  for (const name of ['x', 'y']) await mkdir(join(repo, name))
  const alias = join(repo, 'alias')
  await symlink('x', alias)
  fleet.control({ paused: true })
  await start({ ...plan(task('a', ['alias']), task('b')), maxConcurrency: 1 })
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await unlink(alias)
  await symlink('y', alias)
  fleet.control({ paused: false })
  expect(await wait()).toMatchObject({ state: 'waiting', summary: { stopReason: 'lease_mismatch' } })
  expect(store.listPathLeases().map(r => r.path).sort()).toEqual(['x', 'y'])
  expect(workers.size).toBe(0)
})

it('recovers a committed ready result before dispatching only the unclaimed successor', async () => {
  await start(plan(task('a'), task('b', ['b'], ['a'])))
  await launched('a')
  // Simulate interruption between a committed Fleet result and the ledger notification.
  await fleet.teams!.close()
  ready('a')
  await vi.waitFor(() => expect(store.listTickets()[0].state).toBe('ready'))
  expect((await snapshot()).tasks[0].state).toBe('running')
  await close()
  await mount()
  await launched('a', 'b')
  ready('b')
  expect(await wait()).toMatchObject({ state: 'succeeded' })
  expect(store.listTickets()).toHaveLength(2)
  expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(2)
})

it('never replays an interrupted reservation even with teams disabled, then reconciles the orphan', async () => {
  fleet.control({ paused: true })
  await start(plan(task('a'), task('b', [], ['a'])))
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await close()
  await mount(2, false)
  fleet.control({ paused: false })
  expect(fleet.control().load.queued).toBe(0)
  await close()
  await mount()
  expect(await wait()).toMatchObject({ state: 'failed', tasks: [
    { attempts: [{ error: 'orphan_attempt' }] }, { attempts: [], state: 'cancelled' },
  ] })
  expect(workers.size).toBe(0)
})

it('rejects corrupted approvals and plan fields and refuses recovery or new dispatch', async () => {
  fleet.control({ paused: true })
  await start(plan(task('a')))
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await close()
  const data = JSON.parse(await readFile(ledgerPath(), 'utf8'))
  const legacy = new TeamService(Config({ stateDir: dir, team: { enabled: true } }))
  for (const patch of [{ approval: { ...approval, reason: 'changed' } }, { totalBudgetTokens: 999 },
    ...[{ ownedPaths: ['other'] }, { executor: 'ds' }, { budgetTokens: 999 }, { dependsOn: ['a'] },
      { brief: 'changed' }].map(fields => ({ tasks: [{ ...data.tasks[0], ...fields }] }))]) {
    await writeFile(ledgerPath(), JSON.stringify({ ...data, ...patch }))
    await expect(legacy.getTeam(teamId)).rejects.toThrow(/Invalid team ledger/)
  }
  await mount()
  expect(logger.error).toHaveBeenCalled()
  expect(await start({ ...plan(task('a')), teamId: 'second' })).toMatchObject({ status: 409 })
  expect(workers.size).toBe(0)
})

it('blocks a rolled-back ledger that omits a ticket already present in SQLite', async () => {
  fleet.control({ paused: true })
  await start(plan(task('a')))
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await close()
  const data = JSON.parse(await readFile(ledgerPath(), 'utf8'))
  data.tasks[0].attempts = []
  data.tasks[0].state = data.state = 'queued'
  data.audit.length = 1
  await writeFile(ledgerPath(), JSON.stringify(data))
  await mount()
  expect(logger.error).toHaveBeenCalled()
  fleet.control({ paused: false })
  expect(store.listTickets()).toHaveLength(1)
  expect(store.listPathLeases()).toMatchObject([{ path: 'a', expiresAt: Number.MAX_SAFE_INTEGER }])
  expect(workers.size).toBe(0)
})

it('propagates a frozen lease immediately, cancelling only the safely identified sibling', async () => {
  await start(plan(task('a'), task('b'), task('c')))
  await launched('a', 'b')
  const { ticketId } = workers.get('a')!.spec
  store.freezePathLeases(ticketId, [{ repo, paths: ['a'] }])
  expect(await wait()).toMatchObject({ state: 'waiting', summary: { stopReason: 'lease_mismatch' } })
  expect((await snapshot()).tasks.map(t => t.state)).toEqual(['waiting', 'cancelled', 'cancelled'])
  expect(store.listPathLeases()).toMatchObject([{ ticketId, expiresAt: Number.MAX_SAFE_INTEGER }])
  expect(store.listTickets()).toHaveLength(2)
})

it('does not queue work behind a frozen parent lease or launch an unrelated sibling', async () => {
  store.createTicket({ id: 'other', repo, kind: 'codex', title: 'other', brief: 'other', cwd: join(dir, 'other'),
    branch: 'other', context: { ownedPaths: ['src'] } })
  store.freezePathLeases('other', [{ repo, paths: ['src'] }])
  await start(plan(task('a', ['src/a']), task('b')))
  expect(await call('fleet_wait', { teamId, timeoutMs: 1000 })).toMatchObject({
    state: 'failed', summary: { stopReason: 'path_frozen' },
  })
  expect(store.listTickets().map(t => t.id)).toEqual(['other'])
  expect(workers.size).toBe(0)
})

it('keeps immediate wait and cancel in scope while publishing the first reservation', async () => {
  fleet.control({ paused: true })
  await start(plan(task('a'), task('b')))
  const pending = wait()
  expect(await cancel()).toMatchObject({ status: 200, state: 'cancelled' })
  expect(await pending).toMatchObject({ status: 200, state: 'cancelled' })
  expect(workers.size).toBe(0)
})

it('rejects ledger mutations even when a writer tries to replace the approved digest', async () => {
  class Writer extends TeamService {
    change(rehash: boolean) {
      return this.update(teamId, team => {
        team.totalBudgetTokens = 999
        team.tasks[0].brief = 'different work'
        if (rehash) team.planDigest = team.audit![0].planDigest = planDigest(team)
      })
    }
  }
  fleet.control({ paused: true })
  const input = plan(task('a'))
  await start(input)
  const writer = new Writer(Config({ stateDir: dir, team: { enabled: true } }))
  await expect(writer.change(false)).rejects.toThrow(/Invalid planDigest/)
  await expect(writer.change(true)).rejects.toThrow(/Immutable team plan/)
  expect(await snapshot()).toMatchObject({ totalBudgetTokens: 500, tasks: [{ brief: 'work on a' }] })
})

const integration = { checks: [{ id: 'combined', command: 'node check.cjs' }] }
const sandboxInstalled = existsSync('/usr/bin/bwrap')
const report = () => call('fleet_team_report', { teamId })
const cleaned = async () => expect(await readdir(join(dir, 'teams', teamId))).toEqual(['ledger.json'])

// Hosts without Bubblewrap (including macOS CI) must never run a bare command.
async function expectIsolationFailure() {
  expect(await wait()).toMatchObject({ state: 'failed', summary: { stopReason: 'integration_check_error',
    integration: { status: 'failed', checks: expect.arrayContaining([expect.objectContaining({ status: 'error' })]) } } })
  await cleaned()
}

it.each(['passed', 'failed', 'timeout', 'rejected', 'limit', 'error'])('records integration check %s and cleans up', async status => {
  const check = { id: 'exit', command: status === 'error' ? 'missing-command' : 'node a/test.cjs',
    expectedExitCode: status === 'failed' ? 0 : 1 }
  const checks = status === 'limit' ? [{ id: 'first', command: 'true' }, check] : [check]
  expect(await start({ ...plan(task('a')), integration: { checks, timeoutMs: status === 'timeout' ? 50 : 2000 } }))
    .toMatchObject({ status: 200 })
  await launched('a')
  const { cwd } = workers.get('a')!.spec
  await mkdir(join(cwd, 'a'))
  await writeFile(join(cwd, 'a/test.cjs'), status === 'timeout' ? 'setInterval(() => {}, 5000)' :
    "console.log('token=hidden ' + 'x'.repeat(200)); process.exitCode = 1")
  if (status === 'rejected') verification.allowedCommands = []
  if (status === 'limit') verification.maxCommands = 1
  ready('a')
  if (!sandboxInstalled && status !== 'rejected') return expectIsolationFailure()
  const success = status === 'passed'
  expect(await wait()).toMatchObject({ state: success ? 'succeeded' : 'failed', summary: {
    foreman: { halted: !success }, integration: { status: success ? 'passed' : 'failed',
      checks: expect.arrayContaining([expect.objectContaining({ ...check, status })]) },
  } })
  const team = await snapshot()
  expect(team.tasks[0].state).toBe('succeeded')
  if (success) expect(team.integrationResult!.checks[0]).toMatchObject({
    exitCode: 1, output: expect.stringContaining('[REDACTED]'), outputHash: expect.stringMatching(/^[a-f0-9]{64}$/), truncated: true,
  })
  else expect(team.stopReason).toBe('integration_check_' + status)
  expect(JSON.stringify(team)).not.toContain('hidden')
  await cleaned()
})

async function commit(cwd: string) {
  await git(cwd, ['add', '-A'])
  await git(cwd, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Fleet Test',
    '-c', 'user.email=fleet-test@example.invalid', 'commit', '-m', 'fixture'])
  return (await git(cwd, ['rev-parse', 'HEAD'])).trim()
}

it.each([1, 2])('integrates the same DAG once with maxConcurrency=%i and reports measured run costs', async maxConcurrency => {
  for (const key of ['a', 'b']) await mkdir(join(repo, key))
  await writeFile(join(repo, 'a/mod'), 'before\n')
  await writeFile(join(repo, 'b/delete'), 'obsolete\n')
  await writeFile(join(repo, 'check.cjs'), `
    const fs = require('node:fs')
    const assert = require('node:assert/strict')
    const read = path => fs.readFileSync(path, 'utf8').trim()
    assert.equal(read('a/mod'), 'committed')
    assert.equal(read('a/staged'), 'staged')
    assert.equal(read('b/new'), 'untracked')
    assert.equal(read('b/changed'), 'unstaged')
    assert.equal(read('out'), 'joined')
    assert.equal(read('README.md'), 'Original')
    for (const path of ['b/delete', '.git', '../ledger.json']) assert.equal(fs.existsSync(path), false)
    assert.ok(Object.values(require('node:os').networkInterfaces()).flat().every(n => n.internal))
    console.log('checked combination')
  `)
  await writeFile(join(repo, 'b/changed'), 'old\n')
  const baseCommit = await commit(repo)
  await writeFile(join(repo, 'README.md'), 'dirty host\n')
  const input = { ...plan(task('a'), task('b'), task('join', ['out'], ['a', 'b'])), integration, maxConcurrency }
  expect(await start(input)).toMatchObject({ status: 200 })
  await launched(...(maxConcurrency === 1 ? ['a'] : ['a', 'b']))
  const { spec: a } = workers.get('a')!
  await writeFile(join(a.cwd, 'a/mod'), 'committed\n')
  const head = await commit(a.cwd)
  await writeFile(join(a.cwd, 'a/staged'), 'staged\n')
  await git(a.cwd, ['add', 'a/staged'])
  a.onEvent({ type: 'usage', inputTokens: 6, outputTokens: 4 })
  ready('a')
  await launched('a', 'b')
  await vi.waitFor(async () => expect((await snapshot()).tasks[0].state).toBe('succeeded'), { timeout: 3000 })
  expect(workers.has('join')).toBe(false)
  const ticket = store.getTicket(a.ticketId)!
  const runId = ticket.currentRunId!
  const reportId = store.latestReportView(ticket.id)!.reportId
  const event = { runId, eventId: 'judge', stage: 'verifier' as const, startedAt: Date.now(), durationMs: 7,
    failed: false, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } }
  store.recordCost(event)
  store.recordCost({ ...event, eventId: 'replayed', replay: true })
  store.recordUsage(runId, { totalTokens: 2 }, 'notification')
  store.recordCost({ ...event, stage: 'notification', durationMs: 3, eventId: 'notice' })
  const evidenceDigest = 'd'.repeat(64)
  expect(store.recordReview({ ticketId: ticket.id, requestId: 'independent', expectedGeneration: 1,
    expectedRunId: runId, expectedReportId: reportId, verdict: 'passed', summary: 'ok', findings: [] },
  'reviewer', { head, baseCommit, evidenceDigest, patchDigest: 'a'.repeat(64) }, ticket, 2, undefined,
  { models: { builder: { family: 'gpt', provider: 'mock', model: 'gpt' },
    verifier: { family: 'deepseek', provider: 'mock2', model: 'deepseek' }, crossFamily: true, crossProvider: true } }))
    .toMatchObject({ status: 200 })
  const { spec: b } = workers.get('b')!
  await unlink(join(b.cwd, 'b/delete'))
  await writeFile(join(b.cwd, 'b/new'), 'untracked\n')
  await writeFile(join(b.cwd, 'b/changed'), 'unstaged\n')
  ready('b')
  await launched('a', 'b', 'join')
  expect(await report()).toMatchObject({ state: 'running', integration: { status: 'pending' } })
  const listing = await git(repo, ['worktree', 'list', '--porcelain'])
  const { spec: last } = workers.get('join')!
  await writeFile(join(last.cwd, 'out'), 'joined\n')
  last.onEvent({ type: 'usage', totalTokens: 5 })
  ready('join')
  for (let i = 0; i < 5; i++) fleet.teams!.changes.publish(teamId)
  if (!sandboxInstalled) return expectIsolationFailure()
  const result = await wait()
  expect(result).toMatchObject({ state: 'succeeded', summary: { integration: { status: 'passed', baseCommit,
    files: ['a/mod', 'a/staged', 'b/changed', 'b/delete', 'b/new', 'out'],
    checks: [{ id: 'combined', output: 'checked combination\n', exitCode: 0, expectedExitCode: 0 }] } } })
  const team = await snapshot()
  expect(planDigest(team)).toBe(team.planDigest)
  expect(team.integrationResult!.startedAt).toBeGreaterThanOrEqual(Math.max(...team.tasks.map(t => t.attempts[0].endedAt!)))
  expect(team.audit!.filter(row => row.action === 'integration_started')).toHaveLength(1)
  expect(team.audit!.filter(row => row.action === 'integration_finished')).toHaveLength(1)
  expect(peak).toBe(maxConcurrency)
  const data = await report()
  expect(data).toMatchObject({ status: 200, state: 'succeeded', approval, planDigest: team.planDigest,
    peakConcurrency: maxConcurrency, serialFallbacks: 0, integrationMs: expect.any(Number),
    foreman: { halted: false }, integration: { status: 'passed', checksSummary: { passed: 1, failed: 0, rejected: 0 } },
    tasks: [
      { ticketId: a.ticketId, worktree: a.cwd, branch: ticket.branch, baseCommit, head, files: ['a/mod', 'a/staged'],
        diffstat: { filesChanged: 2, insertions: 2, deletions: 1 }, reportId, evidenceDigest, productionAccepted: true,
        attempts: [{ runId, cost: { total: { totalTokens: 15 } }, elapsedMs: expect.any(Number), review: { verdict: 'passed' } }],
        cost: { stages: { verifier: { count: 1, totalTokens: 3, durationMs: 7 }, notification: { totalTokens: 2 } } } },
      { ticketId: b.ticketId, worktree: b.cwd, head: baseCommit, diffstat: { filesChanged: 3, insertions: 2, deletions: 2 },
        evidenceDigest: null, review: null, productionAccepted: null, cost: { total: { totalTokens: null, unknownUsage: 1 } } },
      { ticketId: last.ticketId, cost: { total: { totalTokens: 5 } } },
    ],
    cost: { total: { totalTokens: 20, unknownUsage: 1 }, stages: { builder: { totalTokens: 15 } } },
  })
  expect(data).toMatchObject({ elapsedMs: team.updatedAt - team.createdAt })
  expect(await git(repo, ['worktree', 'list', '--porcelain'])).toBe(listing)
  expect(await readFile(join(repo, 'README.md'), 'utf8')).toBe('dirty host\n')
  expect(await readFile(join(a.cwd, 'b/delete'), 'utf8')).toBe('obsolete\n')
  await cleaned()
  await close()
  await mount()
  fleet.teams!.changes.publish(teamId)
  expect(await report()).toEqual(data)
  expect(store.listAudit(a.ticketId, 100).filter(row => row.action === 'integration_result')).toHaveLength(1)
}, 15000)

it('validates integration policy before dispatch and binds checks to the approved digest', async () => {
  const check = integration.checks[0]
  const input = plan(task('a'))
  for (const config of [
    { checks: [check, check] }, { checks: [check], timeoutMs: 300001 }, { checks: [], allowedCommands: ['true'] },
    { checks: Array.from({ length: 6 }, (_, n) => ({ ...check, id: 'test' + n })) },
    ...[-1, 256, 1.5].map(expectedExitCode => ({ checks: [{ ...check, expectedExitCode }] })),
    ...['node other.cjs', 'node check.cjs;false', 'node check.cjs\ntrue'].map(command => ({ checks: [{ ...check, command }] })),
  ]) expect(await start({ ...input, integration: config })).toMatchObject({ status: 400 })
  verification.enabled = false
  expect(await start({ ...input, integration })).toMatchObject({ status: 400 })
  expect(store.listTickets()).toHaveLength(0)
  expect(await fleet.teams!.listTeams()).toEqual([])
  verification.enabled = true
  fleet.control({ paused: true })
  await start({ ...input, integration })
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await fleet.teams!.close()
  const team = await snapshot()
  team.integration!.checks[0].command = 'true'
  expect(planDigest(team)).not.toBe(team.planDigest)
  await writeFile(ledgerPath(), JSON.stringify(team))
  await expect(snapshot()).rejects.toThrow(/Invalid team ledger/)
})

it('reports unconfigured integration explicitly, with no global or cross-session access', async () => {
  await start(plan(task('a')))
  await launched('a')
  expect(await fleet.teamReport(teamId, 'other')).toMatchObject({ status: 404 })
  expect(await call('fleet_team_report', { teamId, global: true })).toMatchObject({ status: 400 })
  expect(await call('fleet_team_report', { teamId: 'unknown' })).toMatchObject({ status: 404 })
  ready('a')
  const skipped = { status: 'skipped', reason: 'not_configured' }
  expect(await wait()).toMatchObject({ state: 'succeeded', summary: { integration: skipped } })
  expect(await report()).toMatchObject({ integration: skipped, tasks: [{ head: expect.any(String), files: [] }] })
  expect((await snapshot()).integrationResult).toBeUndefined()
})

it.each(['path_conflict', 'shared_config_conflict', 'base_mismatch', 'unsafe_or_changed_tree', 'unsafe_snapshot'])(
  'rejects %s before running a check', async reason => {
    const path = reason === 'shared_config_conflict' ? 'package.json' : 'same'
    const overlaps = reason.endsWith('_conflict')
    if (reason === 'unsafe_snapshot') {
      await symlink('../other', join(repo, 'link'))
      await commit(repo)
    }
    await start({ ...plan(task('first', [path]), task('second', [overlaps ? path : 'other'])),
      integration: { checks: [{ id: 'never', command: 'true' }] }, maxConcurrency: overlaps ? 2 : 1 })
    await launched('first')
    const first = workers.get('first')!.spec
    await writeFile(join(first.cwd, path), 'one\n')
    if (reason === 'base_mismatch') {
      await writeFile(join(repo, 'changed'), 'new base\n')
      await commit(repo)
    }
    ready('first')
    await launched('first', 'second')
    if (reason === 'unsafe_or_changed_tree') {
      await unlink(join(first.cwd, path))
      await symlink(join(repo, 'README.md'), join(first.cwd, path))
    }
    const second = workers.get('second')!.spec
    await writeFile(join(second.cwd, overlaps ? path : 'other'), 'two\n')
    ready('second')
    expect(await wait()).toMatchObject({ state: 'failed', summary: { tasks: { succeeded: 2 },
      stopReason: 'integration_' + reason, integration: { status: 'failed', reason, checks: [] } } })
    const team = await snapshot()
    expect(team.integrationResult!.tasks).toHaveLength(2)
    if (reason === 'unsafe_snapshot') expect(team.integrationResult!.conflicts).toEqual([
      { path: 'link', reason: 'unsupported_base_entry' },
    ])
    if (overlaps) {
      expect(team.integrationResult!.conflicts).toMatchObject([{ path, taskKey: 'second', otherTask: 'first', reason }])
      expect(await report()).toMatchObject({ serialFallbacks: 1, peakConcurrency: 1 })
    }
    await cleaned()
  })

it.each(['cancelled', 'failed'])('does not begin integration for a %s DAG', async state => {
  await start({ ...plan(task('a'), task('b')), integration })
  await launched('a', 'b')
  if (state === 'cancelled') await cancel()
  else workers.get('a')!.finish(failure('provider', 'stop', 'provider'))
  expect(await wait()).toMatchObject({ state, summary: { integration: { status: 'skipped' } } })
  expect((await snapshot()).audit!.some(row => row.action.startsWith('integration_'))).toBe(false)
  await cleaned()
})

it('cancels an active check once and never replays an interrupted claim on restart', async () => {
  await start({ ...plan(task('a')), integration: { checks: [{ id: 'slow', command: 'node a/test.cjs' }] } })
  await launched('a')
  const { cwd, ticketId } = workers.get('a')!.spec
  await mkdir(join(cwd, 'a'))
  await writeFile(join(cwd, 'a/test.cjs'), 'setInterval(() => {}, 5000)')
  ready('a')
  if (!sandboxInstalled) return expectIsolationFailure()
  await vi.waitFor(async () => expect((await snapshot()).integrationResult?.status).toBe('running'), { timeout: 3000 })
  const claimed = await snapshot()
  const temp = join(dir, 'teams', teamId, 'integration-' + claimed.integrationResult!.id)
  await vi.waitFor(async () => expect(await readdir(temp)).toContain('a'), { timeout: 3000 })
  for (let i = 0; i < 5; i++) store.changes.publish(ticketId)
  expect(await call('fleet_wait', { teamId, timeoutMs: 100 })).toMatchObject({ status: 408 })
  const responses = await Promise.all([cancel(), cancel()])
  expect(responses[0]).toEqual(responses[1])
  expect(await wait()).toMatchObject({ state: 'cancelled', summary: { integration: { status: 'failed', reason: 'host_cancel' } } })
  await cleaned()
  await close()
  await writeFile(ledgerPath(), JSON.stringify(claimed))
  await mkdir(temp)
  await mount()
  expect(await wait()).toMatchObject({ state: 'failed', summary: { stopReason: 'integration_interrupted' } })
  expect(store.listAudit(ticketId, 100).filter(row => row.action === 'integration_started')).toHaveLength(1)
  expect(CodexAdapter.prototype.start).toHaveBeenCalledOnce()
  await cleaned()
})

it('stops an active integration on late usage without losing completed check evidence', async () => {
  const checks = [{ id: 'preflight', command: 'true' }, { id: 'slow', command: 'node a/test.cjs' }]
  await start({ ...plan(task('a')), integration: { checks } })
  await launched('a')
  const { cwd, ticketId } = workers.get('a')!.spec
  await mkdir(join(cwd, 'a'))
  await writeFile(join(cwd, 'a/test.cjs'), 'setInterval(() => {}, 5000)')
  ready('a')
  if (!sandboxInstalled) return expectIsolationFailure()
  await vi.waitFor(async () => {
    const team = await snapshot()
    const temp = join(dir, 'teams', teamId, 'integration-' + team.integrationResult?.id)
    expect(await readdir(temp)).toContain('a')
  }, { timeout: 3000 })
  expect(await call('fleet_wait', { teamId, timeoutMs: 250 })).toMatchObject({ status: 408 })
  store.recordUsage(store.getTicket(ticketId)!.currentRunId!, { totalTokens: 101 }, 'notification')
  expect(await wait()).toMatchObject({ state: 'failed', summary: { stopReason: 'task_budget_exceeded',
    integration: { status: 'failed', checks: [{ id: 'preflight', status: 'passed' }, { id: 'slow', status: 'error' }] } } })
  expect((await snapshot()).audit).toContainEqual(expect.objectContaining({ action: 'team_budget' }))
  await cleaned()
})

it('refuses hidden index changes instead of testing the untouched base', async () => {
  await start({ ...plan(task('a', ['README.md'])), integration: { checks: [{ id: 'never', command: 'true' }] } })
  await launched('a')
  const { cwd } = workers.get('a')!.spec
  await git(cwd, ['update-index', '--assume-unchanged', 'README.md'])
  await writeFile(join(cwd, 'README.md'), 'not visible to ordinary diff')
  ready('a')
  expect(await wait()).toMatchObject({ state: 'failed', summary: { integration: { status: 'skipped' } } })
  await cleaned()
})

it('marks partially measured run_usage groups and separates the budget lower bound', async () => {
  await start(plan(task('a')))
  await launched('a')
  const id = workers.get('a')!.spec.ticketId
  const runId = store.getTicket(id)!.currentRunId!
  for (const source of ['executor', 'notification'] as const) {
    store.recordUsage(runId, { totalTokens: 3 }, source, 1)
    store.recordUsage(runId, { inputTokens: 4 }, source, 2)
  }
  ready('a')
  expect(await wait()).toMatchObject({ summary: { total: { tokens: { sum: 14 } } } })
  expect(await report()).toMatchObject({ tasks: [{ attempts: [{ tokens: 14 }] }], cost: {
    total: { totalTokens: 6, unknownUsage: 2 },
    stages: { builder: { unknownUsage: 1 }, notification: { unknownUsage: 1 }, verifier: null },
  } })
})
