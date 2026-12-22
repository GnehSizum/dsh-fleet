import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, link, mkdir, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { approve } from '../scripts/approve-team.ts'
import { fileHash } from '../src/team/approval.ts'
import { matchesEvidence, matchesReview, matchesTree } from '../src/app/evidence-binding.ts'
import { summarizeChecks, summarizeVerification } from '../src/app/verification.ts'
import { recordedTree } from '../src/team/snapshot.ts'
import { patchViolations } from '../src/worktree/evidence.ts'
import * as availability from '../src/app/agy-availability.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import { Config } from '../src/deployment.ts'
import { failure, type RunResult, type StartSpec } from '../src/executors/adapter.ts'
import { AgyAdapter } from '../src/executors/agy.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import { DsAdapter } from '../src/executors/ds.ts'
import { executionHostId } from '../src/executors/process.ts'
import * as linux from '../src/app/linux-canary.ts'
import { probeRun } from '../src/store/canary.ts'
import { observeSandbox } from '../src/store/sandbox-shadow.ts'
import { Foreman } from '../src/team/foreman.ts'
import { TicketStore } from '../src/store/db.ts'
import { planDigest } from '../src/team/plan.ts'
import { TeamService } from '../src/team/service.ts'
import { git, WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

let dir: string
let repo: string
let store: TicketStore
let fleet: FleetRuntime
let close: () => Promise<void>
const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
const tools = new Map<string, ToolDefinition>()
const teamId = 'approved'
let hashes: string[]
const approval = { approvedBy: 'host', reason: 'approved trial' }
const task = (taskKey: string, ownedPaths = [taskKey], dependsOn: string[] = []) => ({
  taskKey, ownedPaths, dependsOn, title: taskKey, brief: 'work on ' + taskKey, executor: 'codex' as const, budgetTokens: 100, model: 'gpt-5', effort: 'medium',
})
const plan = (...tasks: object[]) => ({ teamId, repo, maxConcurrency: 2, totalBudgetTokens: 500, tasks })
const call = (name: string, args: unknown) => tools.get(name)!.execute(args, { signal: new AbortController().signal } as ToolRunContext)
const issue = (template: object) => approve(dir, { ...approval, expiresAt: Date.now() + 60_000, initiatorSession: 'root', template })
async function authorize(template: object) {
  const record = await issue(template)
  hashes.push(record.fileHash)
  return record.input
}
const submit = (input: object) => call('fleet_team_start', input)
const start = async (template: object) => submit(await authorize(template))
const wait = () => call('fleet_wait', { teamId, timeoutMs: 3500 })
const cancel = () => call('fleet_cancel', { teamId, reason: 'halt' })
const snapshot = async () => (await fleet.teams!.getTeam(teamId))!
const ledgerPath = () => join(dir, 'teams', teamId, 'ledger.json')
const persisted = () => store.teamTransaction(db =>
  JSON.parse(String(db.prepare('SELECT payload FROM teams WHERE team_id = ?').get(teamId)!.payload)), 'read')
const replaceSnapshot = (snapshot: object) => store.teamTransaction(db =>
  db.prepare('UPDATE teams SET payload = ? WHERE team_id = ?').run(JSON.stringify(snapshot), teamId))
const loseSnapshot = () => store.teamTransaction(db => db.prepare('DELETE FROM teams WHERE team_id = ?').run(teamId))
async function legacySnapshot(bytes: string) {
  loseSnapshot()
  await mkdir(join(dir, 'teams', teamId), { recursive: true })
  await writeFile(ledgerPath(), bytes)
}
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
let verdict = 'passed'
let verifierModel = 'deepseek-chat'
const runVerifier = vi.fn(async ({ childId }: { childId: string }) => ({
  childId, dispose: async () => {},
  result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: JSON.stringify({
    verdict, summary: verdict, findings: verdict === 'changes_requested' ? [{ severity: 'major', message: 'fix ' + childId }] : [],
  }) }] }),
}))
async function mount(maxConcurrency = 2, enabled = true, degraded = false, agyEnabled: boolean | 'auto' = false, isolation?: 'bwrap' | 'tool-policy') {
  const agent = {
    id: 'root', session: { header: { id: 'root' } },
    ctx: { tools: { register(tool: ToolDefinition) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } } },
  }
  const ctx = {
    agents: { list: () => [agent], get: (id: string) => ({ id, model: {
      current: () => ({ provider: 'mock', model: verifierModel }),
    } }) }, on() {}, logger,
    get: (name: string) => name === 'subagents' ? { startActivation: runVerifier } : undefined,
    effect: (setup: () => () => Promise<void>) => { close = setup() },
  } as unknown as Context
  const config = Config({ stateDir: dir, agy: { enabled: agyEnabled === 'auto' ? undefined : agyEnabled, isolation }, team: { enabled, maxConcurrency }, deliver: { enabled: false },
    verification: { allowedCommands: [...allowedCommands], maxOutputBytes: 128 } })
  if (degraded) Object.assign(config.review, { requireCrossFamily: false, degradationReason: 'test', degradationScope: 'local' })
  hashes = []
  config.team.approvalHashes = hashes
  verification = config.verification
  fleet = new FleetRuntime(ctx, config)
  fleet.mount()
  await fleet.whenRecovered()
}

beforeEach(async () => {
  dir = await tempDir('foreman')
  repo = await makeRepo(dir)
  store = new TicketStore(join(dir, 'fleet.sqlite'))
  workers.clear()
  verdict = 'passed'
  verifierModel = 'deepseek-chat'
  runVerifier.mockClear()
  pendingStop = undefined
  peak = active = 0
  logger.error.mockClear()
  vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(launch)
  vi.spyOn(CodexAdapter.prototype, 'resume').mockImplementation(launch)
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

it('requires a pinned Agy approval and explicit bwrap deployment before dispatch', async () => {
  const resolve = availability.resolveAgy
  vi.spyOn(availability, 'resolveAgy').mockImplementation(config => resolve(config, () => undefined))
  const template = plan({ ...task('a'), executor: 'agy', model: 'gemini-4-neon-high' })
  const record = await issue(template)
  hashes.push(record.fileHash)
  expect(await submit(record.lightweight)).toMatchObject({ status: 400 })
  await close()
  await mount(2, true, false, 'auto', 'bwrap')
  hashes.push(record.fileHash)
  expect(await submit(record.input)).toMatchObject({ status: 400 })
  expect(store.listTickets()).toEqual([])
  await close()
  await mount(2, true, false, true, 'tool-policy')
  hashes.push(record.fileHash)
  expect(await submit(record.input)).toMatchObject({ status: 400 })
  await close()
  await mount(2, true, false, true, 'bwrap')
  expect(await submit(record.input)).toMatchObject({ status: 400 })
  expect(store.listTickets()).toEqual([])
  hashes.push(record.fileHash)
  vi.mocked(AgyAdapter.prototype.start).mockImplementationOnce(launch)
  await submit(record.lightweight)
  await launched('a')
  expect(workers.get('a')!.spec.model).toBe('gemini-4-neon-high')
  ready('a')
  expect(await wait()).toMatchObject({ state: 'succeeded' })
  expect(await report()).toMatchObject({ production: { reasons: expect.arrayContaining(['agy_isolation_unproven']) } })
  expect(AgyAdapter.prototype.start).toHaveBeenCalledTimes(1)
  vi.mocked(AgyAdapter.prototype.start).mockClear()
})

it('rejects Agy in static plans even when enabled for ordinary tickets', async () => {
  await close()
  await mount(2, true, false, true)
  const a = task('a')
  const valid = await authorize(plan(a))
  expect(await submit({ ...valid, tasks: [{ ...a, executor: 'agy' }] })).toMatchObject({ status: 400 })
  expect(store.listTickets()).toEqual([])
})

it('validates approval, fixed DAG, model constraints, confinement and limits before publication', async () => {
  await symlink(dir, join(repo, 'outside'))
  const a = task('a')
  const valid = await authorize(plan(a))
  await expect(issue(plan(a, a))).rejects.toThrow(/Duplicate taskKey/)
  await expect(issue(plan(task('a', [], ['b']), task('b', [], ['a'])))).rejects.toThrow(/Cyclic/)
  await expect(issue(plan(task('a', ['outside/x'])))).rejects.toThrow()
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
  ]) expect(await submit({ ...valid, ...change })).toMatchObject({ status: 400 })
  await close()
  await mount(1)
  expect(await start(plan(a))).toMatchObject({ status: 400 })
  expect(await fleet.teams!.listTeams()).toEqual([])
  expect(store.listTickets()).toEqual([])
})

it('rejects self-approval, unpinned or altered files and mismatched frozen plans without publishing anything', async () => {
  const template = { ...plan(task('a'), task('b', ['b'], ['a'])), verificationPolicy: { requireGate0: true }, integration }
  const record = await issue(template)
  const { input, path, lightweight } = record
  for (const args of [template, { ...template, approval }, input, lightweight,
    ...[randomUUID(), '../bad', '/abs'].map(approvalId => ({ ...template, approval: { approvalId } }))]) {
    expect(await submit(args)).toMatchObject({ status: 400 })
  }
  hashes.push(record.fileHash)
  for (const change of [{ approvalId: randomUUID() }, { expectedPlanDigest: '0'.repeat(64) },
    { expectedPlanDigest: '0' }, { extra: true }, { approvalId: '../bad' }]) {
    expect(await submit({ ...lightweight, ...change })).toMatchObject({ status: 400 })
  }
  expect(await fleet.startTeam(lightweight, new AbortController().signal, 'foreign')).toMatchObject({ status: 400 })
  expect(await fleet.startTeam(input, new AbortController().signal, 'foreign')).toMatchObject({ status: 400 })
  for (const change of [
    { approval: { ...input.approval, ...approval } }, { teamId: 'another' }, { repo: dir }, { maxConcurrency: 1 },
    { totalBudgetTokens: 501 }, { integration: undefined }, { verificationPolicy: {} },
    ...[{ dependsOn: [] }, { model: 'other' }, { effort: 'high' }, { executor: 'ds' }, { ownedPaths: ['other'] },
      { budgetTokens: 120 }, { context: { goal: 'other' } }, { mode: 'plan' }, { brief: 'other' },
    ].map(patch => ({ tasks: [input.tasks[0], { ...input.tasks[1], ...patch }] })),
  ]) expect(await submit({ ...input, ...change })).toMatchObject({ status: 400 })
  const bytes = await readFile(path)
  const data = JSON.parse(bytes.toString())
  expect(fileHash(bytes)).toBe(record.fileHash)
  await writeFile(path, JSON.stringify({ ...data, reason: 'substituted' }) + '\n')
  for (const args of [input, lightweight]) expect(await submit(args)).toMatchObject({ status: 400 })
  for (const patch of [{ expiresAt: Date.now() - 1 }, { approvedAt: Date.now() + 1_000_000 },
    { extra: 1 }, { approvalId: randomUUID() }, { approvedBy: '' }]) {
    const modified = Buffer.from(JSON.stringify({ ...data, ...patch }) + '\n')
    hashes.push(fileHash(modified))
    await writeFile(path, modified)
    for (const args of [input, lightweight]) expect(await submit(args)).toMatchObject({ status: 400 })
  }
  await writeFile(path, '{')
  for (const args of [input, lightweight]) expect(await submit(args)).toMatchObject({ status: 400 })
  await writeFile(path, bytes)
  await writeFile(join(repo, 'another'), 'changed')
  await commit(repo)
  for (const args of [input, lightweight]) expect(await submit(args)).toMatchObject({ status: 400 })
  expect(await fleet.teams!.listTeams()).toEqual([])
  expect(store.listTickets()).toEqual([])
  expect(existsSync(ledgerPath())).toBe(false)
})

it('does not follow a redirected stateDir or repository during host approval', async () => {
  const alias = join(dir, 'alias')
  await symlink(dir, alias)
  await expect(approve(alias, { ...approval, initiatorSession: 'root',
    expiresAt: Date.now() + 60_000, template: plan(task('a')) })).rejects.toThrow(/Unsafe state/)
  await expect(issue({ ...plan(task('a')), repo: join(alias, 'repo') })).rejects.toThrow(/canonical/)
  expect(existsSync(join(dir, 'team-approvals'))).toBe(false)
})

it('rejects unsafe approval permissions, links and redirected directories even when pinned', async () => {
  const { input, path, fileHash } = await issue(plan(task('a')))
  hashes.push(fileHash)
  const root = join(dir, 'team-approvals')
  const reject = async () => expect(await submit(input)).toMatchObject({ status: 400 })
  await chmod(path, 0o644)
  await reject()
  await chmod(path, 0o600)
  await chmod(root, 0o770)
  await reject()
  await chmod(root, 0o700)
  await link(path, path + '.link')
  await reject()
  await unlink(path)
  await symlink(path + '.link', path)
  await reject()
  await unlink(path)
  await rename(path + '.link', path)
  await rename(root, root + '-outside')
  await symlink(root + '-outside', root)
  await reject()
  expect(store.listTickets()).toEqual([])
  expect(existsSync(ledgerPath())).toBe(false)
})

it('rolls back approval, audit and publication together and permits a clean retry', async () => {
  fleet.control({ paused: true })
  const input = await authorize(plan(task('a')))
  const key = 'team.approval.' + input.approval.approvalId
  using db = new DatabaseSync(join(dir, 'fleet.sqlite'))
  db.exec("CREATE TRIGGER interrupt AFTER INSERT ON teams BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
  const observed = vi.fn(() => {
    expect(store.getSetting(key)).toBeDefined()
    expect(persisted().teamId).toBe(teamId)
  })
  const off = fleet.teams!.changes.subscribe(teamId, observed)
  try {
    expect(await submit(input)).toMatchObject({ status: 400 })
    expect(observed).not.toHaveBeenCalled()
    expect(db.prepare('SELECT 1 FROM settings WHERE key GLOB ?').get(key + '*')).toBeUndefined()
    expect(await fleet.teams!.listTeams()).toEqual([])
    db.exec('DROP TRIGGER interrupt')
    expect(await submit(input)).toMatchObject({ status: 200 })
    expect(observed).toHaveBeenCalled()
  } finally { off() }
})

it('rolls back the ticket, marker and attempt together when publishing a reservation fails', async () => {
  fleet.control({ paused: true })
  using db = new DatabaseSync(join(dir, 'fleet.sqlite'))
  db.exec("CREATE TRIGGER interrupt AFTER INSERT ON team_attempts BEGIN SELECT RAISE(ABORT, 'interrupted'); END")
  const observed = vi.fn()
  const off = fleet.teams!.changes.subscribe(teamId, observed)
  try {
    expect(await start(plan(task('a')))).toMatchObject({ status: 200 })
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalled())
    expect(observed).toHaveBeenCalledOnce()
    expect(store.teamDispatches()).toEqual([])
    expect(store.listTickets()).toEqual([])
    expect(persisted().tasks[0].attempts).toEqual([])
    expect(workers.size).toBe(0)
    await close()
    db.exec('DROP TRIGGER interrupt')
    logger.error.mockClear()
    await mount()
    await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
    expect(store.teamDispatches()).toHaveLength(1)
    expect(persisted().tasks[0].attempts).toHaveLength(1)
    expect(existsSync(join(dir, 'teams'))).toBe(false)
  } finally { off() }
})

it('rechecks the committed receipt before admitting a paused reservation', async () => {
  fleet.control({ paused: true })
  const input = await authorize(plan(task('a')))
  await submit(input)
  await vi.waitFor(() => expect(fleet.control().load.queued).toBe(1))
  store.setSetting('team.approval.' + input.approval.approvalId, '{}')
  fleet.control({ paused: false })
  await vi.waitFor(() => expect(store.listTickets()[0].state).toBe('cancelled'))
  expect(CodexAdapter.prototype.start).not.toHaveBeenCalled()
})

it('rejects a missing or damaged durable host receipt at recovery', async () => {
  fleet.control({ paused: true })
  const input = await authorize(plan(task('a')))
  await submit(input)
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await close()
  store.setSetting('team.approval.' + input.approval.approvalId, '{}')
  await mount()
  expect(fleet.teams?.recoveryFailure?.stage).toBe('reconcile')
  expect(await report()).toMatchObject({ status: 409 })
  expect(workers.size).toBe(0)
})

it('starts with the pinned digest and exposes the same report and ticket binding to the host', async () => {
  fleet.control({ paused: true })
  const record = await issue(plan(task('a')))
  hashes.push(record.fileHash)
  expect(await submit(record.lightweight)).toEqual({ status: 200, teamId, planDigest: record.lightweight.expectedPlanDigest })
  expect(await submit(record.input)).toMatchObject({ status: 409, code: 'duplicate_team' })
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  expect(fleet.detail(store.listTickets()[0].id)?.teamId).toBe(teamId)
  expect(await fleet.hostTeams()).toMatchObject({ teams: [{ teamId, total: 1, succeeded: 0 }] })
  expect(await fleet.hostTeams('missing')).toMatchObject({ status: 404 })
  expect(await fleet.cancelTeam(teamId, 'halt', 'foreign')).toMatchObject({ status: 404 })
  expect(await fleet.hostTeams(teamId, 'halt')).toMatchObject({ status: 200, cancelled: true })
  expect(await fleet.hostTeams(teamId)).toEqual(await report())
  fleet.teams!.quarantined.add(teamId)
  expect(await fleet.hostTeams(teamId)).toMatchObject({ status: 409 })
  expect(await fleet.hostTeams(teamId, 'halt')).toMatchObject({ status: 409 })
  fleet.teams!.quarantined.delete(teamId)
  expect((await snapshot()).audit).toContainEqual(expect.objectContaining({ action: 'team_cancel', actor: 'host', reason: 'halt' }))
})

it('claims an approval once under concurrent starts, persists its audit and refuses replay after ledger loss', async () => {
  fleet.control({ paused: true })
  const { input, lightweight, fileHash } = await issue(plan(task('a')))
  hashes.push(fileHash)
  const results = await Promise.all([submit(input), submit(lightweight)])
  expect(results).toContainEqual(expect.objectContaining({ status: 409 }))
  expect(results).toContainEqual(expect.objectContaining({ status: 200 }))
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  const team = await snapshot()
  const receipt = { ...approval, ...input.approval, approvedAt: expect.any(Number), expiresAt: expect.any(Number), fileHash: hashes[0] }
  expect(team.approval).toEqual(receipt)
  expect(team.audit![0]).toMatchObject({ approval: receipt, planDigest: team.planDigest })
  expect(JSON.parse(store.teamDispatches()[0].detail)).toMatchObject({ approval: receipt, planDigest: team.planDigest })
  expect(await report()).toMatchObject({ approval: receipt, planDigest: team.planDigest })
  await cancel()
  loseSnapshot()
  expect(await submit(lightweight)).toMatchObject({ status: 400 })
  expect(await submit(input)).toMatchObject({ status: 400 })
  expect(existsSync(ledgerPath())).toBe(false)
  expect(store.listTickets()).toHaveLength(1)
})

it('binds the approval to the initiating session, freezes explicit models and closes all v1 mutation paths', async () => {
  fleet.control({ paused: true })
  const input = await authorize(plan({ ...task('a', ['./a/']), model: 'approved-model', effort: 'high', context: { goal: 'keep this' } }))
  const response = await submit(input)
  expect(response).toMatchObject({ status: 200, teamId, planDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await submit(input)).toMatchObject({ status: 409 })
  expect(await fleet.cancelTeam(teamId, 'halt', 'other')).toMatchObject({ status: 404 })
  const { planDigest, tasks, audit } = await snapshot()
  expect(audit![0]).toMatchObject({ action: 'team_approved', actor: 'host', reason: approval.reason, planDigest })
  expect(tasks[0]).toMatchObject({ model: 'approved-model', effort: 'high', ownedPaths: ['a'] })
  for (const method of ['createTeam', 'addTask', 'transitionTask', 'startAttempt', 'transitionAttempt',
    'recordAttemptResult', 'finalizeAttempt']) expect(fleet.teams).not.toHaveProperty(method)
  store.setSetting('fleet.models', JSON.stringify({ codex: { model: 'changed', effort: 'low' }, revision: 1 }))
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
  await symlink('y', alias + '-replacement')
  await rename(alias + '-replacement', alias)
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

it('reconciles an active legacy v2 reservation without requiring or inventing a file receipt', async () => {
  fleet.control({ paused: true })
  await start(plan(task('a')))
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await close()
  const legacy = persisted()
  legacy.approval = approval
  delete legacy.audit[0].approval
  legacy.planDigest = planDigest(legacy)
  for (const entry of legacy.audit) if (entry.planDigest) entry.planDigest = legacy.planDigest
  await legacySnapshot(JSON.stringify(legacy))
  const binding = JSON.parse(store.teamDispatches()[0].detail)
  delete binding.approval
  binding.planDigest = legacy.planDigest
  using db = new DatabaseSync(join(dir, 'fleet.sqlite'))
  db.prepare("UPDATE audit SET detail = ? WHERE action = 'team_dispatch'").run(JSON.stringify(binding))
  await mount()
  expect(fleet.teams?.available).toBe(true)
  expect(await report()).toMatchObject({ state: 'failed', approval, planDigest: legacy.planDigest })
  expect((await snapshot()).tasks[0].attempts[0].error).toBe('orphan_attempt')
  expect(workers.size).toBe(0)
})

it('rejects corrupted approvals and plan fields and refuses recovery or new dispatch', async () => {
  fleet.control({ paused: true })
  await start(plan(task('a')))
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await close()
  const data = persisted()
  const legacy = new TeamService(Config({ stateDir: dir, team: { enabled: true } }), store)
  for (const patch of [{ approval: { ...approval, reason: 'changed' } }, { totalBudgetTokens: 999 },
    ...[{ ownedPaths: ['other'] }, { executor: 'ds' }, { budgetTokens: 999 }, { dependsOn: ['a'] },
      { brief: 'changed' }].map(fields => ({ tasks: [{ ...data.tasks[0], ...fields }] }))]) {
    replaceSnapshot({ ...data, ...patch })
    await expect(legacy.getTeam(teamId)).rejects.toThrow(/Invalid team ledger/)
  }
  await mount()
  expect(logger.error).toHaveBeenCalled()
  expect(await start({ ...plan(task('a')), teamId: 'second' })).toMatchObject({ status: 409 })
  expect(workers.size).toBe(0)
})

it.each(['corrupt', 'audit', 'reconcile', 'resume'] as const)('isolates %s recovery while executing ordinary queued and recovered tickets', async failure => {
  fleet.control({ paused: true })
  await start(plan(task('member')))
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  const [member] = store.listTickets()
  await close()
  const worktrees = new WorktreeManager(dir)
  const ordinary = (id: string) => {
    const { dir: cwd, branch } = worktrees.location({ ticketId: id, slug: id })
    return store.createTicket({ id, title: id, brief: id, kind: 'codex', repo, cwd, branch, initiatorSession: 'root',
      context: { ownedPaths: [id] } })
  }
  ordinary('queued')
  const running = ordinary('running')
  const old = store.beginRun(running, executionHostId, store.acquirePathLeases(running.id, 60_000))!
  const tree = await worktrees.create({ repo, ticketId: running.id, slug: running.title })
  store.updateRun(old, { baseCommit: tree.baseCommit, pid: 2147483647, pidStart: '1' })
  ordinary('frozen')
  store.freezePathLeases('frozen', [{ repo, paths: ['frozen'] }])
  const [token] = store.acquirePathLeases(member.id, 1)!
  const runId = store.beginRun(member, executionHostId, [token])!
  if (failure === 'corrupt' || failure === 'audit') {
    replaceSnapshot({ ...persisted(), planDigest: 'corrupt' })
    if (failure === 'audit') vi.spyOn(TicketStore.prototype, 'appendAudit').mockImplementationOnce(() => { throw new Error('audit') })
  } else vi.spyOn(Foreman.prototype, failure).mockRejectedValueOnce(new Error('injected'))
  await mount()
  expect(logger.error).toHaveBeenCalled()
  expect(fleet.control().team).toMatchObject({ available: false, recoveryFailure: {
    stage: failure === 'resume' ? 'resume' : 'reconcile', at: expect.any(Number),
  } })
  expect(await report()).toMatchObject({ status: 409, code: 'team_unavailable' })
  expect(await cancel()).toMatchObject({ status: 409 })
  expect(store.getRun(old)?.outcome).toBe('recovered')
  expect(store.getRun(runId)?.finishedAt).toBeNull()
  if (failure === 'audit') expect(logger.error).toHaveBeenCalledTimes(2)
  else expect(store.listAudit(member.id, 10)).toContainEqual(expect.objectContaining({ action: 'team_recovery_failed' }))
  expect(store.releasePathLease(token)).toBe(false)
  expect(store.purgeExpiredPathLeases(Date.now() + 500_000)).toBe(0)
  expect(fleet.control().load.queued).toBe(2)
  logger.error.mockClear()
  fleet.control({ paused: false })
  await launched('running', 'queued')
  ready('queued')
  ready('running')
  await vi.waitFor(() => expect(store.listTickets({ state: 'ready' })).toHaveLength(2))
  expect(store.getTicket('frozen')?.state).toBe('queued')
  expect(store.getRun(runId)?.finishedAt).toBeNull()
  expect(store.listPathLeases()).toContainEqual(expect.objectContaining({ token, expiresAt: Number.MAX_SAFE_INTEGER }))
})

it('blocks a rolled-back ledger that omits a ticket already present in SQLite', async () => {
  fleet.control({ paused: true })
  await start(plan(task('a')))
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(1))
  await close()
  const data = persisted()
  data.tasks[0].attempts = []
  data.tasks[0].state = data.state = 'queued'
  data.audit.length = 1
  replaceSnapshot(data)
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
  const writer = new Writer(Config({ stateDir: dir, team: { enabled: true } }), store)
  await expect(writer.change(false)).rejects.toThrow(/Invalid planDigest/)
  await expect(writer.change(true)).rejects.toThrow(/Immutable team plan/)
  expect(await snapshot()).toMatchObject({ totalBudgetTokens: 500, tasks: [{ brief: 'work on a' }] })
})

const integration = { checks: [{ id: 'combined', command: 'node check.cjs' }] }
const sandboxInstalled = existsSync('/usr/bin/bwrap')
const report = () => call('fleet_team_report', { teamId })
const cleaned = async () => {
  const path = join(dir, 'teams', teamId)
  if (existsSync(path)) expect(await readdir(path)).toEqual([])
}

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
  expect(await git(last.cwd, ['status', '--porcelain'])).toBe('')
  for (const [path, value] of Object.entries({ 'a/mod': 'committed', 'a/staged': 'staged', 'b/new': 'untracked', 'b/changed': 'unstaged' })) {
    expect(await readFile(join(last.cwd, path), 'utf8')).toBe(value + '\n')
  }
  expect(existsSync(join(last.cwd, 'b/delete'))).toBe(false)
  expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(baseCommit + '\n')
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
  const valid = await authorize({ ...input, integration })
  for (const config of [
    { checks: [check, check] }, { checks: [check], timeoutMs: 300001 }, { checks: [], allowedCommands: ['true'] },
    { checks: Array.from({ length: 6 }, (_, n) => ({ ...check, id: 'test' + n })) },
    ...[-1, 256, 1.5].map(expectedExitCode => ({ checks: [{ ...check, expectedExitCode }] })),
    ...['node other.cjs', 'node check.cjs;false', 'node check.cjs\ntrue'].map(command => ({ checks: [{ ...check, command }] })),
  ]) expect(await submit({ ...valid, integration: config })).toMatchObject({ status: 400 })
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
  replaceSnapshot(team)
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
    if (reason === 'base_mismatch') {
      // Moving HEAD no longer changes a frozen root. Inject mismatched evidence instead.
      const base = (await git(repo, ['rev-parse', 'HEAD'])).trim()
      expect(store.getTicket(workers.get('second')!.spec.ticketId)!.baseCommit).not.toBe(base)
      const db = new DatabaseSync(join(dir, 'fleet.sqlite'))
      db.prepare("UPDATE audit SET detail = json_set(detail, '$.baseCommit', ?) WHERE ticket_id = ? AND action = 'team_tree'")
        .run(base, first.ticketId)
      db.close()
    }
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
  replaceSnapshot(claimed)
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

it('passes a transitive same-file baseline through recovery and integrates only each task’s delta', async () => {
  await writeFile(join(repo, 'check.cjs'), `
    const fs = require('node:fs')
    const assert = require('node:assert/strict')
    assert.equal(fs.readFileSync('README.md', 'utf8'), 'ABC')
    assert.equal(require('./mod.cjs'), 42)
    assert.ok(fs.statSync('mod.cjs').mode & 0o100)
  `)
  const root = await commit(repo)
  await writeFile(join(repo, 'README.md'), 'host edits')
  await git(repo, ['add', 'README.md'])
  await start({ ...plan(task('c', ['README.md'], ['b']), task('b', ['README.md'], ['a']),
    task('a', ['README.md', 'mod.cjs'])), integration })
  await launched('a')
  const a = workers.get('a')!.spec
  await writeFile(join(a.cwd, 'README.md'), 'A')
  await writeFile(join(a.cwd, 'mod.cjs'), 'module.exports = 42')
  await chmod(join(a.cwd, 'mod.cjs'), 0o755)
  ready('a')
  await launched('a', 'b')
  const b = workers.get('b')!.spec
  const bBase = (await git(b.cwd, ['rev-parse', 'HEAD'])).trim()
  expect(bBase).not.toBe(root)
  expect(await git(b.cwd, ['rev-parse', 'HEAD^'])).toBe(root + '\n')
  expect(await readFile(join(b.cwd, 'README.md'), 'utf8')).toBe('A')
  expect((await stat(join(b.cwd, 'mod.cjs'))).mode & 0o100).toBeTruthy()
  await writeFile(join(b.cwd, 'README.md'), 'AB')
  await git(b.cwd, ['add', 'README.md'])
  // Crash window after the second SQLite result and before ledger reconciliation.
  await fleet.teams!.close()
  ready('b')
  await vi.waitFor(() => expect(store.getTicket(b.ticketId)?.state).toBe('ready'), { timeout: 3000 })
  expect((await snapshot()).tasks[1].attempts[0]).toMatchObject({ baseCommit: bBase, upstream: [{ taskKey: 'a' }] })
  await close()
  await mount()
  await launched('a', 'b', 'c')
  const c = workers.get('c')!.spec
  expect(await readFile(join(c.cwd, 'README.md'), 'utf8')).toBe('AB')
  expect(await readFile(join(c.cwd, 'mod.cjs'), 'utf8')).toBe('module.exports = 42')
  expect(await call('fleet_evidence', { ticketId: b.ticketId })).toMatchObject({
    baseCommit: bBase, files: ['README.md'], patch: expect.stringContaining('-A'),
  })
  await writeFile(join(c.cwd, 'README.md'), 'ABC')
  ready('c')
  if (!sandboxInstalled) return expectIsolationFailure()
  expect(await wait()).toMatchObject({ state: 'succeeded' })
  expect(await report()).toMatchObject({ baseCommit: root,
    tasks: [{ upstream: [{ taskKey: 'a' }, { taskKey: 'b', baseCommit: bBase }] },
      { baseCommit: bBase, files: ['README.md'] }, { baseCommit: root, upstream: [] }],
    integration: { baseCommit: root, tasks: [{ taskKey: 'a' }, { taskKey: 'b' }, { taskKey: 'c' }] },
  })
  expect(JSON.parse(store.teamBinding(b.ticketId)!)).toMatchObject({ baseCommit: bBase, upstream: [{ taskKey: 'a' }] })
  expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(root + '\n')
  expect(await git(repo, ['status', '--porcelain'])).toBe('M  README.md\n')
  expect(await readFile(join(repo, 'README.md'), 'utf8')).toBe('host edits')
  expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(3)
  await cleaned()
}, 15000)

it.each(['path_conflict', 'drift', 'hidden'])('refuses to dispatch a join after %s', async cause => {
  const path = cause === 'path_conflict' ? 'a' : 'b'
  await start({ ...plan(task('a'), task('b', [path]), task('join', ['out'], ['a', 'b'])), integration, maxConcurrency: 1 })
  await launched('a')
  const a = workers.get('a')!.spec
  await writeFile(join(a.cwd, 'a'), 'one')
  ready('a')
  await launched('a', 'b')
  if (cause === 'drift') await writeFile(join(a.cwd, 'a'), 'changed after completion')
  if (cause === 'hidden') await git(a.cwd, ['update-index', '--skip-worktree', 'README.md'])
  await writeFile(join(workers.get('b')!.spec.cwd, path), 'two')
  ready('b')
  const reason = cause === 'path_conflict' ? cause : 'unsafe_or_changed_tree'
  expect(await wait()).toMatchObject({ state: 'failed', summary: { stopReason: 'baseline_' + reason } })
  expect((await snapshot()).tasks[2]).toMatchObject({ state: 'failed', attempts: [], baselineConflicts: [{ reason }] })
  expect(store.listAudit(a.ticketId, 100)).toContainEqual(expect.objectContaining({ action: 'baseline_failed' }))
  expect(store.listTickets()).toHaveLength(2)
  expect(workers.has('join')).toBe(false)
  await cleaned()
})

it.each([true, false])('mounts only declared dependencies read-only and isolates writable caches (declared=%s)', async declared => {
  verification.isolation = 'host' // A ticket override must never disable integration isolation.
  await writeFile(join(repo, '.gitignore'), 'node_modules/\n')
  await writeFile(join(repo, 'check.cjs'), `
    const fs = require('node:fs')
    const assert = require('node:assert/strict')
    assert.equal(process.cwd(), '/work')
    assert.equal(require('fixture'), 42)
    for (const target of ['node_modules/fixture/index.js', 'README.md', 'node_modules/new', 'new']) {
      assert.throws(() => fs.writeFileSync(target, 'unexpected'), { code: 'EROFS' })
    }
    const names = ['TMPDIR', 'XDG_CACHE_HOME', 'npm_config_cache', 'YARN_CACHE_FOLDER', 'PIP_CACHE_DIR']
    const dirs = names.map(k => process.env[k])
    assert.equal(new Set(dirs).size, names.length)
    for (const dir of dirs) {
      assert.ok(dir.startsWith('/tmp/'))
      fs.writeFileSync(dir + '/test', 'ok', { flag: 'wx' })
    }
    console.log('isolated', ${JSON.stringify(join(repo, 'node_modules'))})
  `)
  await commit(repo)
  await mkdir(join(repo, 'node_modules/fixture'), { recursive: true })
  const dep = join(repo, 'node_modules/fixture/index.js')
  await writeFile(dep, 'module.exports = 42')
  const dependencyPaths = declared ? ['node_modules'] : []
  const checks = [...integration.checks, { ...integration.checks[0], id: 'again', command: 'node --version' }]
  expect(await start({ ...plan(task('a')), integration: { checks, ...(declared && { dependencyPaths }) } }))
    .toMatchObject({ status: 200 })
  await launched('a')
  expect(existsSync(join(workers.get('a')!.spec.cwd, 'node_modules'))).toBe(false)
  ready('a')
  if (!sandboxInstalled) return expectIsolationFailure()
  expect(await wait()).toMatchObject({ state: declared ? 'succeeded' : 'failed' })
  const result = await report()
  expect(result).toMatchObject({ integration: { dependencyPaths, checks: [
    { status: declared ? 'passed' : 'failed', output: expect.stringContaining(declared ? 'isolated' : 'Cannot find module') },
    { status: 'passed' },
  ] } })
  expect(JSON.stringify(result)).not.toContain(join(repo, 'node_modules'))
  expect(JSON.stringify(persisted())).not.toContain(join(repo, 'node_modules'))
  if (declared) expect(result).toMatchObject({ integration: { checks: [
    { output: expect.stringContaining('/work/node_modules') }, { status: 'passed' },
  ] } })
  expect(await readFile(dep, 'utf8')).toBe('module.exports = 42')
  expect(await git(repo, ['status', '--porcelain'])).toBe('')
  await cleaned()
})

it('rejects unsafe or missing layers at approval, and rechecks approved paths before use', async () => {
  const deps = join(repo, 'deps')
  await mkdir(deps)
  await symlink(dir, join(repo, 'escape'))
  const withDeps = (...dependencyPaths: string[]) => ({ ...plan(task('a')), integration: { ...integration, dependencyPaths } })
  for (const path of ['.', 'deps/..', '/abs', 'bad\npath', 'deps/.git', '.git', '.aws', 'deps/.env', 'escape', 'missing', 'README.md']) {
    await expect(issue(withDeps(path))).rejects.toThrow()
  }
  await expect(issue(withDeps('deps', 'deps'))).rejects.toThrow()
  const approved = await authorize(withDeps('deps'))
  await symlink('../../', join(deps, 'nested'))
  expect(await submit(approved)).toMatchObject({ status: 400 })
  await unlink(join(deps, 'nested'))
  expect(await start(withDeps('deps'))).toMatchObject({ status: 200 })
  await launched('a')
  const frozen = await snapshot()
  frozen.integration!.dependencyPaths = []
  expect(planDigest(frozen)).not.toBe(frozen.planDigest)
  await rename(deps, deps + '-old')
  await symlink(dir, deps)
  ready('a')
  expect(await wait()).toMatchObject({ state: 'failed', summary: {
    integration: { checks: [], conflicts: [{ reason: 'unsafe_dependency' }] },
  } })
  await cleaned()
})

it('never shadows tracked files with a dependency mount', async () => {
  await mkdir(join(repo, 'deps'))
  await writeFile(join(repo, 'deps/tracked'), 'tracked')
  await commit(repo)
  await start({ ...plan(task('a')), integration: { ...integration, dependencyPaths: ['deps'] } })
  await launched('a')
  ready('a')
  expect(await wait()).toMatchObject({ state: 'failed', summary: {
    integration: { checks: [], conflicts: [{ reason: 'dependency_conflict', path: 'deps' }] },
  } })
  await cleaned()
})

async function withGitlink() {
  const hash = (await git(repo, ['rev-parse', 'HEAD'])).trim()
  await mkdir(join(repo, 'src'))
  await symlink('../README.md', join(repo, 'src/link'))
  await writeFile(join(repo, 'check.cjs'), `
    const fs = require('node:fs')
    const assert = require('node:assert/strict')
    assert.ok(fs.lstatSync('src/link').isSymbolicLink())
    assert.equal(fs.readFileSync('src/link', 'utf8'), 'updated')
    assert.ok(!fs.existsSync('vendor') || fs.readdirSync('vendor').length === 0)
  `)
  await git(repo, ['add', '-A'])
  await git(repo, ['update-index', '--add', '--cacheinfo', '160000,' + hash + ',vendor'])
  await git(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Fleet Test',
    '-c', 'user.email=fleet-test@example.invalid', 'commit', '-m', 'gitlink fixture'])
}

it('preserves safe relative base links and uninitialized gitlinks through dispatch and integration', async () => {
  await withGitlink()
  await start({ ...plan(task('a', ['README.md']), task('b', ['b'], ['a'])), integration })
  await launched('a')
  await writeFile(join(workers.get('a')!.spec.cwd, 'README.md'), 'updated')
  ready('a')
  await launched('a', 'b')
  const { cwd } = workers.get('b')!.spec
  expect(await readFile(join(cwd, 'src/link'), 'utf8')).toBe('updated')
  expect(await readdir(join(cwd, 'vendor'))).toEqual([])
  ready('b')
  if (!sandboxInstalled) return expectIsolationFailure()
  expect(await wait()).toMatchObject({ state: 'succeeded' })
  await cleaned()
})

it.each(['delete', 'rewrite', 'replace', 'dirty gitlink', 'removed gitlink', 'sensitive', 'new link'])(
  'blocks downstream dispatch on unsafe task changes (%s)', async cause => {
    await withGitlink()
    await start({ ...plan(task('a', []), task('b', ['b'], ['a'])), integration })
    await launched('a')
    const { cwd } = workers.get('a')!.spec
    const link = join(cwd, 'src/link')
    if (cause === 'dirty gitlink') await writeFile(join(cwd, 'vendor/local'), 'not part of the base')
    else if (cause === 'removed gitlink') await rm(join(cwd, 'vendor'), { recursive: true })
    else if (cause === 'sensitive') await writeFile(join(cwd, '.env'), 'fixture')
    else if (cause === 'new link') await symlink('README.md', join(cwd, 'other'))
    else {
      await unlink(link)
      if (cause === 'rewrite') await symlink('../check.cjs', link)
      if (cause === 'replace') await writeFile(link, 'not a link')
    }
    ready('a')
    expect(await wait()).toMatchObject({ state: 'failed', summary: { integration: { status: 'skipped' } } })
    expect(store.listTickets()).toHaveLength(1)
    await cleaned()
  })

it.each(['absolute', 'escape', 'chain'])('rejects an unsafe %s link when composing a dependency base', async cause => {
  await mkdir(join(repo, 'src'))
  if (cause === 'chain') await symlink('..', join(repo, 'src/up'))
  await symlink(cause === 'absolute' ? join(repo, 'README.md') : cause === 'chain' ? 'up/../outside' : '../../outside',
    join(repo, 'src/link'))
  await commit(repo)
  await start(plan(task('a'), task('b', ['b'], ['a'])))
  await launched('a')
  ready('a')
  expect(await wait()).toMatchObject({ state: 'failed', summary: { stopReason: 'baseline_unsupported_base_entry' } })
  expect(store.listTickets()).toHaveLength(1)
  await cleaned()
})

it('checks upstream fingerprints again before starting a previously queued worker', async () => {
  await start(plan(task('a'), task('b', ['b'], ['a'])))
  await launched('a')
  fleet.control({ paused: true })
  const { cwd } = workers.get('a')!.spec
  await writeFile(join(cwd, 'a'), 'approved')
  ready('a')
  await vi.waitFor(() => expect(store.listTickets()).toHaveLength(2), { timeout: 3000 })
  const reserved = store.listTickets().find(t => t.title === 'b')!
  await writeFile(join(cwd, 'a'), 'drift')
  fleet.control({ paused: false })
  expect(await wait()).toMatchObject({ state: 'failed' })
  expect(store.listAudit(reserved.id, 100)).toContainEqual(expect.objectContaining({ action: 'baseline_failed' }))
  expect(workers.has('b')).toBe(false)
  await cleaned()
})

it('combines independent workers in frozen order even when the second finishes first', async () => {
  await writeFile(join(repo, 'check.cjs'), `
    const fs = require('node:fs')
    require('node:assert/strict').equal(fs.readFileSync('x', 'utf8') + fs.readFileSync('y', 'utf8'), 'xy')
  `)
  const root = await commit(repo)
  await start({ ...plan(task('x'), task('y')), integration })
  await launched('x', 'y')
  for (const key of ['y', 'x']) {
    await writeFile(join(workers.get(key)!.spec.cwd, key), key)
    ready(key)
    if (key === 'y') await vi.waitFor(async () => expect((await snapshot()).tasks[1].state).toBe('succeeded'), { timeout: 3000 })
  }
  if (!sandboxInstalled) return expectIsolationFailure()
  expect(await wait()).toMatchObject({ state: 'succeeded', summary: { integration: {
    files: ['x', 'y'], tasks: [{ taskKey: 'x', baseCommit: root }, { taskKey: 'y', baseCommit: root }],
  } } })
  expect(peak).toBe(2)
  await cleaned()
})

it('propagates executable-only changes even when Git is configured to ignore file modes', async () => {
  await git(repo, ['config', 'core.filemode', 'false'])
  await start(plan(task('a', ['README.md']), task('b', ['b'], ['a'])))
  await launched('a')
  await chmod(join(workers.get('a')!.spec.cwd, 'README.md'), 0o755)
  ready('a')
  await launched('a', 'b')
  expect((await stat(join(workers.get('b')!.spec.cwd, 'README.md'))).mode & 0o100).toBeTruthy()
  ready('b')
  expect(await wait()).toMatchObject({ state: 'succeeded' })
})

it('loads an earlier v2 terminal ledger without synthesizing provenance or replaying work', async () => {
  await start(plan(task('a')))
  await launched('a')
  ready('a')
  expect(await wait()).toMatchObject({ state: 'succeeded' })
  await close()
  const legacy = persisted()
  legacy.approval = approval
  delete legacy.audit[0].approval
  delete legacy.baseCommit
  delete legacy.tasks[0].attempts[0].baseCommit
  delete legacy.tasks[0].attempts[0].upstream
  legacy.planDigest = planDigest(legacy)
  for (const entry of legacy.audit) {
    delete entry.baseCommit
    delete entry.upstream
    if (entry.planDigest) entry.planDigest = legacy.planDigest
  }
  const bytes = JSON.stringify(legacy)
  await legacySnapshot(bytes)
  store.setSetting('fleet.models', 'invalid legacy JSON')
  await mount()
  expect(await readFile(ledgerPath(), 'utf8')).toBe(bytes)
  expect(await report()).toMatchObject({ baseCommit: null, state: 'succeeded', tasks: [
    { upstream: null, attempts: [{ upstream: null }], baselineConflicts: null },
  ] })
  expect(CodexAdapter.prototype.start).toHaveBeenCalledOnce()
})

it('does not launch against checkout transformations that change the proven upstream bytes', async () => {
  await writeFile(join(repo, '.gitattributes'), 'a text eol=crlf\n')
  await commit(repo)
  await start(plan(task('a'), task('b', ['b'], ['a'])))
  await launched('a')
  await writeFile(join(workers.get('a')!.spec.cwd, 'a'), 'raw LF\n')
  ready('a')
  expect(await wait()).toMatchObject({ state: 'failed' })
  expect(workers.has('b')).toBe(false)
  const ticket = store.listTickets().find(t => t.title === 'b')!
  expect(store.listAudit(ticket.id, 100)).toContainEqual(expect.objectContaining({
    action: 'baseline_failed', detail: 'checkout_mismatch',
  }))
  await cleaned()
})

it.each([
  [101, null, 'task_budget_exceeded'], [100, 500, undefined], [101, 500, 'task_budget_exceeded'],
  [99, 100, undefined], [100, 100, 'team_budget_exhausted'], [101, 100, 'team_budget_exhausted'],
] as const)('checks the last ready report (%i tokens, team limit %s) before success', async (totalTokens, totalBudgetTokens, reason) => {
  await start({ ...plan(task('a')), totalBudgetTokens })
  await launched('a')
  workers.get('a')!.finish({ ok: true, finalText: '', report: { state: 'ready', summary: 'ok', usage: { totalTokens } } })
  const state = reason ? 'failed' : 'succeeded'
  expect(await wait()).toMatchObject({ state, tasks: [{ state, attempts: [{ state, tokens: totalTokens }] }] })
  expect((await snapshot()).stopReason).toBe(reason)
})

const gated = (key = 'a', deps: string[] = []) => ({
  ...task(key, [key], deps), model: 'gpt-5', context: { commands: ['true'] },
})
const gates = { requireGate0: true, requireVerifier: true }
const current = (key = 'a') => store.getTicket(workers.get(key)!.spec.ticketId)!
const checked = async (key = 'a', totalTokens = 3) => {
  workers.get(key)!.finish({ ok: true, finalText: '', report: {
    state: 'ready', summary: 'done', tests: [{ command: 'true', exitCode: 0 }], usage: { totalTokens },
  } })
  await vi.waitFor(() => expect(current(key).state).toBe('ready'), { timeout: 3000 })
}
const verify = (requestId: string, key = 'a', extra = {}) =>
  call('fleet_verify', { ticketId: current(key).id, rework: true, requestId, ...extra })
const settled = async (state: string) => {
  await vi.waitFor(async () => {
    expect(logger.error.mock.calls).toEqual([])
    expect((await snapshot()).state).toBe(state)
  }, { timeout: 5000 })
  return snapshot()
}

it.runIf(sandboxInstalled && process.platform === 'linux' && process.arch === 'x64')(
  'keeps accepted production and its full report unchanged across shadow comparisons', async () => {
    await start({ ...plan(gated(), gated('b')), verificationPolicy: gates,
      integration: { checks: [{ id: 'final', command: 'true' }] } })
    await launched('a', 'b')
    const versions = new Map<string, string>()
    vi.spyOn(linux, 'linuxCanary').mockResolvedValue({ version: '1.2.3', tree: '1111111', empty: undefined })
    for (const key of ['a', 'b']) {
      const runId = current(key).currentRunId!
      versions.set(runId, '1.2.3')
      await probeRun(store, runId)
      await writeFile(join(current(key).cwd, key), key)
      await checked(key)
      await verify('verify-' + key, key)
    }
    await settled('succeeded')
    const before = await report()
    expect(before).toMatchObject({ production: { status: 'accepted' } })
    const compare = () => observeSandbox(store, { stage: 'teamReport', teamId }, { versions, required: [] }).record
    expect(compare()).toMatchObject({ legacy: { status: 'accepted' }, candidate: { passed: true },
      sandbox: { verified: 2, total: 2 } })
    versions.delete(current('b').currentRunId!)
    expect(compare()).toMatchObject({ legacy: { status: 'accepted' }, candidate: { passed: false, difference: 'legacy_only' },
      sandbox: { verified: 1, total: 2, reasons: ['version_unavailable'] } })
    expect(await report()).toStrictEqual(before)
  }, 15000)

it('rejects malformed policies and freezes all four settings into the approval', async () => {
  const input = plan(gated())
  const valid = await authorize(input)
  for (const verificationPolicy of [null, { maxRetries: 2 }, { maxRetries: -1 }, { maxReworks: 1 },
    { ...gates, maxReworks: 3 }, { ...gates, maxReworks: 1.5 }, { requireGate0: 1 }, { bypass: true }]) {
    expect(await submit({ ...valid, verificationPolicy })).toMatchObject({ status: 400 })
  }
  await start({ ...input, verificationPolicy: { ...gates, maxRetries: 1, maxReworks: 2 } })
  await launched('a')
  const data = await snapshot()
  for (const field of Object.keys(data.verificationPolicy!)) {
    const changed = { ...data.verificationPolicy, [field]: field.startsWith('max') ? 0 : false }
    if (!changed.requireVerifier) changed.maxReworks = 0
    expect(planDigest({ ...data, verificationPolicy: changed })).not.toEqual(data.planDigest)
  }
  await cancel()
})

it('waits for Gate 0 across restart, frees the only slot and never runs a verifier', async () => {
  await start({ ...plan(gated(), gated('b')), maxConcurrency: 1, verificationPolicy: { requireGate0: true } })
  await launched('a')
  await checked()
  await launched('a', 'b')
  const snap = await wait() as { tasks: Array<{ waitReason: string | null }>; summary: { stopReason: string | null } }
  expect(snap).toMatchObject({ tasks: [{ state: 'waiting', waitReason: 'gate0' }, { state: 'running' }] })
  expect(snap.tasks[1].waitReason).toBeNull()
  expect(snap.summary.stopReason).toBeNull()
  expect(JSON.parse(JSON.stringify(snap))).toStrictEqual(snap)
  await checked('b')
  await settled('waiting')
  expect(store.listPathLeases()).toEqual([])
  await close()
  await mount()
  expect(await report()).toMatchObject({ tasks: [{ waitReason: 'gate0' }, { waitReason: 'gate0' }] })
  verification.isolation = 'host'
  for (const key of ['a', 'b']) {
    expect(await call('fleet_evidence', { ticketId: current(key).id })).toMatchObject({ gate0: { status: 'passed' } })
  }
  const team = await settled('succeeded')
  expect(team.tasks[0].attempts[0]).toMatchObject({ gate0Passed: true, evidenceDigest: expect.any(String) })
  const mode = { isolation: 'host', verificationLevel: 'unisolated' }
  expect(await report()).toMatchObject({ tasks: [{ ...mode, attempts: [mode] }, mode] })
  expect(runVerifier).not.toHaveBeenCalled()
  expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(2)
})

it('rebuilds the public evidence digest from the frozen team tree and the original v1 field order', async () => {
  await start({ ...plan(gated()), verificationPolicy: { requireGate0: true } })
  await launched('a')
  await writeFile(join(current().cwd, 'a'), 'accepted')
  await checked()
  const ticket = current()
  const view = store.latestReportView(ticket.id)!
  const tree = recordedTree(store, ticket.id)!
  const evidence = await fleet.evidence(ticket.id, 'root')
  if (evidence.status !== 200) throw new Error(evidence.error)
  const { head, fingerprint, baseCommit } = tree
  const identity = { ticketId: ticket.id, generation: ticket.generation, runId: ticket.currentRunId!,
    reportId: view.reportId, baseCommit, head }
  const snapshot = store.evidenceSnapshot(identity)
  const publicTests = summarizeVerification(true, evidence.hostVerifiedTests, view.report.tests)
  const acceptance = { checksHash: createHash('sha256').update('[]').digest('hex'), ...summarizeChecks([], []) }
  const evidenceDigest = createHash('sha256').update(JSON.stringify([
    identity, fingerprint, ticket.brief, ticket.context, view.report, snapshot, evidence.scope,
    publicTests, acceptance, evidence.antiCheat, evidence.builder,
  ])).digest('hex')
  expect(evidence).toMatchObject({ ...identity, evidenceDigest })
  expect(evidence).not.toHaveProperty('patchDigest')
  expect((await settled('succeeded')).tasks[0].attempts[0]).toMatchObject({ evidenceDigest, gate0Passed: true })
  const proof = { ...identity, patchDigest: fingerprint, evidenceDigest }
  expect(matchesTree(proof, tree)).toBe(true)
  expect(matchesEvidence(proof, ticket, view.reportId, evidenceDigest)).toBe(true)
  expect(matchesReview(proof, proof)).toBe(true)
  for (const field of ['generation', 'runId', 'reportId', 'head', 'baseCommit', 'patchDigest', 'evidenceDigest']) {
    expect(matchesReview({ ...proof, [field]: 'changed' }, proof)).toBe(false)
  }
  expect(matchesEvidence({ ...proof, ticketId: 'other' }, ticket, view.reportId, evidenceDigest)).toBe(false)
  expect(runVerifier).not.toHaveBeenCalled()
})

it.each(['skipped', 'rejected', 'failed', 'integrity', 'antiCheat', 'checks', 'drift'])(
  'does not accept %s evidence or launch the dependent', async cause => {
    const commands = cause === 'skipped' ? [] : cause === 'failed' ? ['false'] : cause === 'rejected' ? ['true', 'forbidden'] : ['true']
    await start({ ...plan({ ...gated(), context: { commands } }, gated('b', ['a'])),
      verificationPolicy: { requireGate0: true, maxRetries: 1 } })
    await launched('a')
    if (cause === 'antiCheat') {
      await mkdir(join(current().cwd, 'a'))
      await writeFile(join(current().cwd, 'a/a.test.ts'), 'it.skip("bad", () => {})')
    }
    if (cause === 'integrity') ready('a')
    else await checked()
    await settled('waiting')
    if (cause === 'drift') await writeFile(join(current().cwd, 'outside'), 'changed')
    const evidence = await call('fleet_evidence', { ticketId: current().id,
      ...(cause === 'checks' && { checks: [{ id: 'bad', command: 'false' }] }) }) as Awaited<ReturnType<FleetRuntime['evidence']>>
    if (evidence.status !== 200) throw new Error(evidence.error)
    expect(patchViolations(evidence)).toEqual({ scope: cause === 'drift', antiCheat: cause === 'antiCheat' })
    const team = await settled('failed')
    if (cause === 'antiCheat') expect(team.stopReason).toBe('anti_cheat_blocked')
    expect(team.tasks.map(t => t.state)).toEqual(['failed', 'cancelled'])
    expect(store.listTickets()).toHaveLength(1)
    expect(store.listPathLeases()).toEqual([])
  })

it('binds the independent verifier to the current evidence and advances only the verified dependency', async () => {
  await start({ ...plan(gated(), gated('b', ['a'])), verificationPolicy: gates })
  await launched('a')
  await writeFile(join(current().cwd, 'a'), 'accepted')
  await checked()
  const evidence = await call('fleet_evidence', { ticketId: current().id, checks: [{ id: 'extra', command: 'node --version' }] })
  await vi.waitFor(async () => expect((await snapshot()).tasks[0].waitReason).toBe('verifier'), { timeout: 3000 })
  expect(store.listTickets()).toHaveLength(1)
  expect(await verify('accept')).toMatchObject({ status: 200, review: {
    verdict: 'passed', productionAccepted: true, evidenceDigest: (evidence as { evidenceDigest: string }).evidenceDigest,
  } })
  await launched('a', 'b')
  expect(await readFile(join(current('b').cwd, 'a'), 'utf8')).toBe('accepted')
  await checked('b')
  await verify('accept-b', 'b')
  await settled('succeeded')
  expect(runVerifier).toHaveBeenCalledTimes(2)
}, 10000)

it.each(['unknown', 'gpt-4', 'insufficient_evidence', 'changes_requested'])('rejects %s at Gate 1', async cause => {
  await start({ ...plan(gated()), verificationPolicy: gates })
  await launched('a')
  await checked()
  if (cause.includes('_')) verdict = cause
  else verifierModel = cause
  await verify('reject')
  await settled('failed')
  expect(store.listTickets()).toHaveLength(1)
})

it.each([[3, 100, 500], [1_000_000, null, null]] as const)('reworks and integrates the verified second generation after %i tokens', async (tokens, budgetTokens, totalBudgetTokens) => {
  await start({ ...plan({ ...gated(), budgetTokens }), totalBudgetTokens,
    verificationPolicy: { ...gates, maxReworks: 1 },
    integration: { checks: [{ id: 'final', command: 'true' }] } })
  await launched('a')
  const first = current()
  workers.get('a')!.spec.onEvent({ type: 'started', externalId: 'mock-session' })
  await writeFile(join(first.cwd, 'a'), 'bad')
  await checked('a', tokens)
  verdict = 'changes_requested'
  const checks = [{ id: 'extra', command: 'node --version' }]
  expect(await verify('revise', 'a', { checks })).toMatchObject({ status: 200, review: { verdict } })
  await vi.waitFor(() => expect(CodexAdapter.prototype.resume).toHaveBeenCalledOnce(), { timeout: 3000 })
  expect(current()).toMatchObject({ id: first.id, generation: 2, cwd: first.cwd })
  expect(workers.get('a')!.spec.prompt).toContain('审查返工')
  expect(workers.get('a')!.spec.prompt).not.toContain(checks[0].command)
  await writeFile(join(first.cwd, 'a'), 'good')
  await checked('a', 5)
  await settled('waiting')
  await close()
  await mount()
  expect((await snapshot()).tasks[0].state).toBe('waiting')
  verdict = 'passed'
  await verify('accept')
  const data = await settled(sandboxInstalled ? 'succeeded' : 'failed')
  const review = store.latestReview(first.id)!
  expect(store.evidenceChecks({ ticketId: first.id, ...review })).toMatchObject(checks)
  if (sandboxInstalled) expect(data.integrationResult?.status).toBe('passed')
  else await expectIsolationFailure()
  expect(data.tasks[0].attempts).toMatchObject([
    { runId: first.currentRunId, generation: 1, reportId: expect.any(String), tokens, retryKind: 'rework',
      reviewVerdict: 'changes_requested', evidenceDigest: expect.any(String) },
    { runId: current().currentRunId, generation: 2, tokens: 5, reviewVerdict: 'passed', productionAccepted: true },
  ])
  expect(await report()).toMatchObject({ knownTokens: tokens + 5, cost: { total: { totalTokens: tokens + 5 } } })
  expect(store.listPathLeases()).toEqual([])
})

it.each([[4, 100, 500], [1_000_000, null, null]] as const)('retries a transient failure on a fresh ticket after %i tokens', async (tokens, budgetTokens, totalBudgetTokens) => {
  await start({ ...plan({ ...task('a'), budgetTokens }, { ...task('b', ['out'], ['a']), budgetTokens }),
    totalBudgetTokens, verificationPolicy: { maxRetries: 1 } })
  await launched('a')
  const first = current()
  workers.get('a')!.finish({ ...failure('network', 'reset', 'transient'), usage: { totalTokens: tokens } })
  await vi.waitFor(() => expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(2), { timeout: 3000 })
  expect(current().id).not.toBe(first.id)
  await checked('a', 7)
  await launched('a', 'b')
  ready('b')
  const data = await settled('succeeded')
  expect(data.tasks[0].attempts).toMatchObject([
    { state: 'failed', retryKind: 'transient', tokens }, { state: 'succeeded', tokens: 7 },
  ])
  expect(new Set(data.tasks[0].attempts.map(a => a.requestId)).size).toBe(2)
  expect(data.tasks[1].attempts[0].upstream?.[0].ticketId).toBe(current().id)
  expect(await report()).toMatchObject({ knownTokens: tokens + 7, cost: { total: { totalTokens: tokens + 7 } } })
  expect(store.listPathLeases()).toEqual([])
})

it('reports late partial usage once without changing a valid terminal decision', async () => {
  await start(plan(task('a')))
  await launched('a')
  ready('a')
  const data = await settled('succeeded')
  const run = current().currentRunId!
  for (let i = 0; i < 2; i++) store.recordUsage(run, { outputTokens: 101 })
  expect(await report()).toMatchObject({ state: 'succeeded', stopReason: null, knownTokens: 101, lateUsage: 101,
    cost: { total: { totalTokens: null, unknownUsage: 1 } } })
  expect(await snapshot()).toEqual(data)
})

it('rejects a degraded passed verifier even when both identities are known', async () => {
  await close()
  await mount(2, true, true)
  await start({ ...plan(gated()), verificationPolicy: gates })
  await launched('a')
  await checked()
  expect(await verify('debug')).toMatchObject({ review: { verdict: 'passed', productionAccepted: false } })
  expect((await settled('failed')).stopReason).toBe('review_identity')
})

it('never promotes a manual or forged review to an independent activation', async () => {
  await start({ ...plan(gated()), verificationPolicy: gates })
  await launched('a')
  await checked()
  const ticket = current()
  const evidence = await fleet.evidence(ticket.id, 'root')
  if (evidence.status !== 200) throw new Error('No evidence')
  const { reportId, runId, builder } = evidence
  store.recordReview({ ticketId: ticket.id, requestId: 'manual', expectedGeneration: 1,
    expectedRunId: runId, expectedReportId: reportId, verdict: 'passed', summary: 'ok', findings: [] },
  'root', { ...evidence, patchDigest: 'a'.repeat(64) }, ticket, 2, undefined,
  { models: { builder, verifier: { family: 'deepseek', provider: 'mock', model: 'deepseek-chat' },
    crossFamily: true, crossProvider: true } })
  expect((await settled('failed')).stopReason).toBe('unbound_review')
  expect(await report()).toMatchObject({ tasks: [{ productionAccepted: null }] })
})

it.each(['generation', 'digest', 'worktree'])('rejects a stale %s at verifier recovery', async changed => {
  await start({ ...plan(gated()), verificationPolicy: gates })
  await launched('a')
  await checked()
  await settled('waiting')
  await fleet.teams!.close()
  expect(await verify('verified')).toMatchObject({ status: 200 })
  const db = new DatabaseSync(join(dir, 'fleet.sqlite'))
  if (changed === 'generation') db.exec('UPDATE reviews SET generation = 2')
  if (changed === 'digest') db.exec("UPDATE reviews SET evidence_digest = 'altered'")
  db.close()
  if (changed === 'worktree') await writeFile(join(current().cwd, 'a'), 'changed')
  await close()
  await mount()
  await settled('failed')
  expect(CodexAdapter.prototype.start).toHaveBeenCalledOnce()
})

it('stops at three generations and keeps each failed review and cost', async () => {
  await start({ ...plan(gated()), verificationPolicy: { ...gates, maxReworks: 2 } })
  verdict = 'changes_requested'
  for (let i = 1; i <= 3; i++) {
    await vi.waitFor(() => expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(i), { timeout: 3000 })
    await writeFile(join(current().cwd, 'a'), 'revision ' + i)
    await checked('a', i)
    expect(await verify('change-' + i)).toMatchObject({ status: 200 })
  }
  const team = await settled('failed')
  expect(team.stopReason).toBe('changes_requested')
  expect(team.tasks[0].attempts.map(a => [a.generation, a.tokens, a.reviewVerdict])).toEqual(
    [1, 2, 3].map(i => [i, i, 'changes_requested']))
  expect(store.listTickets()).toHaveLength(1)
  expect(store.listPathLeases()).toEqual([])
}, 10000)

it.each(['gate', 'rework', 'retry'])('cancels during %s and recovers without another launch', async stage => {
  await start({ ...plan(gated()), verificationPolicy: { ...gates, maxReworks: 1, maxRetries: 1 } })
  await launched('a')
  if (stage === 'retry') workers.get('a')!.finish(failure('network', 'reset', 'transient'))
  else {
    await checked()
    await settled('waiting')
    if (stage === 'rework') {
      verdict = 'changes_requested'
      await verify('revision')
    }
  }
  const count = stage === 'gate' ? 1 : 2
  await vi.waitFor(() => expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(count), { timeout: 3000 })
  expect(await cancel()).toMatchObject({ state: 'cancelled' })
  const data = await snapshot()
  await close()
  await mount()
  expect(await snapshot()).toEqual(data)
  expect(store.listPathLeases()).toEqual([])
  expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(count)
})

it.each(['network', 'policy_violation', 'cancelled', 'config', 'task', 'task_limit', 'team_limit'])(
  'does not retry permanent, misclassified or exhausted failures (%s)', async cause => {
    await start({ ...plan(task('a')), totalBudgetTokens: cause === 'team_limit' ? 100 : 500, verificationPolicy: { maxRetries: 1 } })
    await launched('a')
    const result = cause === 'network' ? failure('network', 'permanent', 'task')
      : cause === 'task' ? { ok: true as const, finalText: '', report: { state: 'failed' as const, summary: 'network: transient' } }
        : cause === 'config' ? failure('codex_error', 'invalid model', 'config')
          : failure(cause.endsWith('_limit') ? 'network' : cause, 'no', 'transient')
    workers.get('a')!.finish({ ...result, usage: { inputTokens: cause.endsWith('_limit') ? 100 : 1 } })
    await vi.waitFor(async () => expect((await snapshot()).stopReason).toBeTruthy(), { timeout: 3000 })
    expect(store.listTickets()).toHaveLength(1)
    expect(CodexAdapter.prototype.start).toHaveBeenCalledOnce()
  })

it('stops a second transient failure, and never replays the retry after restart', async () => {
  await start({ ...plan(task('a')), verificationPolicy: { maxRetries: 1 } })
  for (const n of [1, 2]) {
    await vi.waitFor(() => expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(n), { timeout: 3000 })
    workers.get('a')!.finish({ ...failure('network', 'reset', 'transient'), usage: { totalTokens: n } })
  }
  await settled('failed')
  await close()
  await mount()
  expect(await report()).toMatchObject({ knownTokens: 3, state: 'failed' })
  expect(store.listTickets()).toHaveLength(2)
  expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(2)
})

it('charges usage from the first ticket while its retry is still running', async () => {
  await start({ ...plan(task('a')), verificationPolicy: { maxRetries: 1 } })
  await launched('a')
  const run = current().currentRunId!
  workers.get('a')!.finish({ ...failure('network', 'reset', 'transient'), usage: { totalTokens: 1 } })
  await vi.waitFor(() => expect(CodexAdapter.prototype.start).toHaveBeenCalledTimes(2), { timeout: 3000 })
  workers.get('a')!.spec.onEvent({ type: 'usage', inputTokens: 60 })
  store.recordUsage(run, { outputTokens: 40 }, 'notification')
  await settled('cancelled')
  expect(await report()).toMatchObject({ knownTokens: 101, stopReason: 'task_budget_exceeded' })
  expect(store.listPathLeases()).toEqual([])
})

it('merges the last report into an earlier partial counter before success', async () => {
  await start(plan(task('a')))
  await launched('a')
  workers.get('a')!.spec.onEvent({ type: 'usage', inputTokens: 80 })
  await checked('a', 101)
  expect((await settled('failed')).stopReason).toBe('task_budget_exceeded')
  expect(await report()).toMatchObject({ knownTokens: 101 })
})

it.each(['drift', 'late_usage', 'restart'])('does not launch a queued revision after %s', async cause => {
  await start({ ...plan(gated()), verificationPolicy: { ...gates, maxReworks: 1 } })
  await launched('a')
  const first = current()
  await checked()
  fleet.control({ paused: true })
  verdict = 'changes_requested'
  await verify('revise')
  await vi.waitFor(async () => expect((await snapshot()).tasks[0].attempts).toHaveLength(2), { timeout: 3000 })
  if (cause === 'restart') {
    await close()
    await mount()
  } else if (cause === 'drift') await writeFile(join(first.cwd, 'a'), 'after approval')
  else store.recordUsage(first.currentRunId!, { totalTokens: 97 }, 'notification')
  fleet.control({ paused: false })
  await vi.waitFor(async () => expect((await snapshot()).stopReason).toBeTruthy(), { timeout: 3000 })
  expect(CodexAdapter.prototype.start).toHaveBeenCalledOnce()
  expect(store.listPathLeases()).toEqual([])
})

it('rejects a scope violation even if the adapter ends with a transient error', async () => {
  await start({ ...plan(task('a')), verificationPolicy: { maxRetries: 1 } })
  await launched('a')
  await writeFile(join(current().cwd, 'outside'), 'outside')
  workers.get('a')!.finish(failure('network', 'temporary', 'transient'))
  await settled('failed')
  expect(store.listTickets()).toHaveLength(1)
})

it('reads a pre-B1 v2 success with a recorded budget stop as failed, without rewriting it', async () => {
  await start(plan(task('a')))
  await launched('a')
  ready('a')
  const old = await settled('succeeded')
  await close()
  old.stopReason = 'task_budget_exceeded'
  old.tasks[0].attempts[0].tokens = 101
  old.audit!.push({ action: 'team_budget', actor: 'foreman', reason: old.stopReason, at: old.updatedAt,
    taskKey: 'a', tickets: [old.tasks[0].attempts[0].ticketId!] })
  const bytes = JSON.stringify(old)
  await legacySnapshot(bytes)
  await mount()
  expect(await report()).toMatchObject({ state: 'failed', stopReason: old.stopReason })
  expect(await readFile(ledgerPath(), 'utf8')).toEqual(bytes)
  expect(CodexAdapter.prototype.start).toHaveBeenCalledOnce()
})

it('does not let a smaller worker report erase host-measured usage', async () => {
  await start(plan(task('a')))
  await launched('a')
  workers.get('a')!.spec.onEvent({ type: 'usage', totalTokens: 73 })
  await checked('a', 4)
  await settled('succeeded')
  expect(await report()).toMatchObject({ knownTokens: 73, cost: { total: { totalTokens: 73 } } })
})

it('allows verifier-only plans without public commands, but never skips provided checks', async () => {
  await start({ ...plan({ ...task('a'), model: 'gpt-5' }), verificationPolicy: { requireVerifier: true } })
  await launched('a')
  ready('a')
  expect(await wait()).toMatchObject({ tasks: [{ state: 'waiting', waitReason: 'verifier' }] })
  await verify('only', 'a', { checks: [{ id: 'host', command: 'true' }] })
  const team = await settled('succeeded')
  expect(team.tasks[0].attempts[0]).toMatchObject({ gate0Passed: false, productionAccepted: true })
})

it.each([null, 500])('starts a pinned uncapped task with team limit %s', async totalBudgetTokens => {
  const record = await issue({ ...plan({ ...task('a'), budgetTokens: null }), totalBudgetTokens })
  hashes.push(record.fileHash)
  expect(await submit(record.lightweight)).toEqual({ status: 200, teamId, planDigest: record.lightweight.expectedPlanDigest })
  await launched('a')
  workers.get('a')!.finish({ ok: true, finalText: '', report: { state: 'ready', summary: 'ok', usage: { totalTokens: 500 } } })
  await settled(totalBudgetTokens === null ? 'succeeded' : 'failed')
  expect(await report()).toMatchObject({ totalBudgetTokens, knownTokens: 500, tasks: [{ budgetTokens: null }],
    stopReason: totalBudgetTokens === null ? null : 'team_budget_exhausted' })
})
