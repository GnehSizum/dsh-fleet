import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { operate } from '../src/app/ops.ts'
import { executionHostId, processIdentity } from '../src/executors/process.ts'
import { frozenExpiry, TicketStore } from '../src/store/db.ts'
import { importLegacy } from '../src/team/legacy.ts'
import { git, WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

let dir: string
let repo: string
let db: DatabaseSync
let store: TicketStore
const id = 'ticket'
const actor = ['--operator', 'admin', '--reason', 'verified exit']
const ops = (...args: string[]) => operate([...args, '--state-dir', dir])
const release = (...args: string[]) => ops('unfreeze', '--ticket', id, ...actor, ...args)
const gc = (...args: string[]) => ops('gc-worktrees', ...args)
const audit = () => db.prepare("SELECT actor, action, detail FROM audit WHERE actor = 'admin'").all()

beforeEach(async () => {
  dir = await tempDir('ops')
  repo = await makeRepo(dir)
  store = new TicketStore(join(dir, 'fleet.sqlite'))
  db = new DatabaseSync(join(dir, 'fleet.sqlite'))
})

afterEach(async () => {
  db.close()
  store.close()
  await rm(dir, { recursive: true, force: true })
})

async function fixture(mode: 'gone' | 'alive' | 'unknown' | 'running' | 'recheck' = 'gone') {
  const { dir: cwd, branch } = await new WorktreeManager(dir).create({ repo, ticketId: id, slug: id })
  const ticket = store.createTicket({ id, repo, cwd, branch, title: id, brief: id, kind: 'codex' })
  const tokens = store.acquirePathLeases(id, 60000)!
  const runId = store.beginRun(ticket, mode === 'unknown' ? 'foreign' : executionHostId, tokens)!
  store.updateRun(runId, mode === 'alive' ? processIdentity(process.pid)! : { pid: 2147483646, pidStart: '123' })
  if (mode === 'recheck') store.recoverRun(runId, 'unknown')
  else if (mode !== 'running') store.finishRun(runId, 'ready', { state: 'ready', summary: 'ok' }, 'ok')
  return { cwd, branch, tokens, runId }
}

it('inspects a frozen binding without exposing lease tokens, validates attribution and audits only applied release', async () => {
  const { tokens, runId } = await fixture()
  store.freezePathLeases(id, [])
  const frozen = await ops('inspect-frozen')
  expect(frozen).toMatchObject({ frozen: [{ ticketId: id, runId, expiresAt: frozenExpiry }] })
  expect(JSON.stringify(frozen)).not.toContain(tokens[0])
  store.recordCost({ runId, stage: 'review', eventId: 'review', startedAt: 100, durationMs: 2, failed: false,
    usage: { inputTokens: 12, outputTokens: null, totalTokens: null } })
  expect(await ops('inspect')).toMatchObject({ tickets: [{ knownTokens: { sum: 12 }, runs: [{ runId, probe: 'gone' }], reviews: [], verification: [] }] })
  await expect(ops('unfreeze', '--ticket', id)).rejects.toThrow('operator')
  await release('--dry-run')
  expect(audit()).toEqual([])
  expect(await ops('inspect-frozen')).toEqual(frozen)
  await release()
  expect(store.listPathLeases()).toEqual([])
  expect(audit()).toMatchObject([{ action: 'unfreeze', detail: expect.stringContaining('verified exit') }])
})

it.each(['alive', 'unknown', 'running', 'recheck'] as const)('protects %s processes and pending rechecks', async mode => {
  const { cwd, tokens } = await fixture(mode)
  store.releasePathLease(tokens)
  expect(await gc('--apply', ...actor)).toMatchObject({ results: [{ skip: expect.any(String) }] })
  store.freezePathLeases(id, [{ repo, paths: [''] }])
  await expect(release()).rejects.toThrow(/active_or_unknown|ticket_state/)
  expect(store.listPathLeases()[0].expiresAt).toBe(frozenExpiry)
  expect(existsSync(cwd)).toBe(true)
  expect(audit()).toEqual([])
})

it('rejects mismatched frozen lease and skips frozen GC', async () => {
  await fixture()
  store.freezePathLeases(id, [])
  db.exec('UPDATE path_leases SET run_id = NULL')
  await expect(release()).rejects.toThrow('lease_mismatch')
  expect(await gc()).toMatchObject({ results: [{ skip: 'frozen' }] })
})

it('inspects unimported and quarantined ledgers without importing or repairing them', async () => {
  const root = join(dir, 'teams', 'old')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'ledger.json'), '{')
  expect(await ops('inspect-quarantine')).toMatchObject({ legacy: [{ status: 'unimported' }], imports: [] })
  importLegacy(store, dir)
  expect(await ops('inspect-quarantine')).toMatchObject({ quarantine: [{ teamId: 'old', error: 'invalid_ledger' }] })
})

it('refuses to migrate or create databases during inspection', async () => {
  db.exec('PRAGMA user_version = 14')
  await expect(ops('inspect')).rejects.toThrow('v17')
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(14)
  await expect(operate(['inspect', '--state-dir', repo])).rejects.toThrow()
  expect(existsSync(join(repo, 'fleet.sqlite'))).toBe(false)
})

it('retains a terminal ticket referenced by a running v1 team', async () => {
  const { tokens, runId } = await fixture()
  store.releasePathLease(tokens)
  const initial = { ticketId: id, generation: 1, runId }
  const attempt = { ...initial, initial, requestId: 'req', state: 'running', startedAt: 1, endedAt: null, retry: false,
    tokens: null, elapsedMs: null, error: null, stopReason: null, reportId: null, reviewVerdict: null,
    evidenceDigest: null, productionAccepted: null }
  const task = { taskKey: 'task', title: id, brief: id, executor: 'codex', ownedPaths: [], state: 'running', attempts: [attempt] }
  db.prepare('INSERT INTO teams(team_id, payload) VALUES (?, ?)').run('old', JSON.stringify({
    teamId: 'old', repo, schemaVersion: 1, state: 'running', createdAt: 1, updatedAt: 2, tasks: [task],
  }))
  expect(await gc()).toMatchObject({ results: [{ skip: 'active_team' }] })
})

it('plans by default and removes only the clean linked Fleet checkout and its merged branch', async () => {
  const { cwd, branch, tokens } = await fixture()
  store.releasePathLease(tokens)
  expect(await gc()).toMatchObject({ dryRun: true, results: [{ planned: true }] })
  expect(existsSync(cwd)).toBe(true)
  expect(audit()).toEqual([])
  expect(await gc('--apply', ...actor)).toMatchObject({ results: [{ status: 'removed' }] })
  expect(existsSync(cwd)).toBe(false)
  expect(await git(repo, ['branch', '--list', branch])).toBe('')
  expect((await git(repo, ['branch', '--show-current'])).trim()).toBe('main')
  expect(audit().map(a => a.action)).toEqual(['gc_planned', 'gc_worktrees'])
})

it('leaves dirty worktrees and non-Fleet branches untouched', async () => {
  const { cwd, tokens } = await fixture()
  store.releasePathLease(tokens)
  await writeFile(join(cwd, 'local'), 'keep')
  expect(await gc('--apply', ...actor)).toMatchObject({ results: [{ skip: 'unsafe_checkout' }] })
  await git(cwd, ['switch', '-c', 'personal'])
  expect(await gc('--apply', ...actor)).toMatchObject({ results: [{ skip: 'unsafe_checkout' }] })
  expect(existsSync(join(cwd, 'local'))).toBe(true)
})
