import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Config } from '../src/deployment.ts'
import { TicketStore } from '../src/store/db.ts'
import { importLegacy } from '../src/team/legacy.ts'
import { TeamService } from '../src/team/service.ts'
import { tempDir } from './support.ts'

let stateDir: string
let root: string
let file: string
let store: TicketStore
let db: DatabaseSync
let service: TeamService
const initial = { ticketId: 'ticket', runId: 'run', generation: 1 }
const attempt = { ...initial, initial, requestId: 'req', startedAt: 1, endedAt: 2, retry: false, state: 'failed',
  tokens: 17, elapsedMs: null, error: 'failed', stopReason: null, reportId: null, reviewVerdict: null,
  evidenceDigest: null, productionAccepted: null }
const task = { taskKey: 't', title: 'Check', brief: 'Check', executor: 'ds', ownedPaths: [], state: 'failed', attempts: [attempt] }
const legacy = { teamId: 'old', repo: '/repo', schemaVersion: 1, state: 'failed', createdAt: 1, updatedAt: 2, tasks: [task] }
const config = () => Config({ stateDir, team: { enabled: true } })
const row = (id = 'old') => db.prepare('SELECT * FROM team_imports WHERE team_id = ?').get(id)
const payload = () => db.prepare('SELECT payload FROM teams WHERE team_id = ?').get('old')?.payload

beforeEach(async () => {
  stateDir = await tempDir('team-ledger')
  root = join(stateDir, 'teams')
  file = join(root, 'old', 'ledger.json')
  await mkdir(join(root, 'old'), { recursive: true })
  await writeFile(file, JSON.stringify(legacy))
  store = new TicketStore(join(stateDir, 'fleet.sqlite'))
  db = new DatabaseSync(join(stateDir, 'fleet.sqlite'))
  service = new TeamService(config(), store)
})
afterEach(async () => {
  db.close()
  store.close()
  await rm(stateDir, { recursive: true, force: true })
})

it('imports once, publishes after commit, indexes request ownership and reloads without legacy files', async () => {
  const bytes = await readFile(file)
  const index = join(root, 'old', 'bindings.json')
  const bindings = JSON.stringify([{ ticketId: 'ticket', runId: 'run' }])
  await writeFile(index, bindings)
  const notify = vi.fn(() => expect(payload()).toBeTruthy())
  const off = service.changes.subscribe('old', notify)
  importLegacy(store, stateDir)
  const imported = row()
  expect(imported).toMatchObject({ digest: expect.stringMatching(/^[a-f0-9]{64}$/), error: null, recorded_at: expect.any(Number) })
  importLegacy(store, stateDir)
  off()
  expect(notify).toHaveBeenCalledOnce()
  expect(row()).toEqual(imported)
  expect(await readdir(join(root, 'old'))).toHaveLength(2)
  expect(await readFile(file)).toEqual(bytes)
  expect(await readFile(index, 'utf8')).toBe(bindings)
  expect(db.prepare('SELECT position FROM team_tasks WHERE team_id = ? AND task_key = ?').get('old', 't')).toEqual({ position: 0 })
  expect(db.prepare('SELECT * FROM team_attempts WHERE request_id = ?').get('req')).toMatchObject({
    team_id: 'old', task_key: 't', ticket_id: 'ticket', run_id: 'run', generation: 1, position: 0,
  })
  await rm(root, { recursive: true })
  store.close()
  store = new TicketStore(join(stateDir, 'fleet.sqlite'))
  const reopened = new TeamService(config(), store)
  expect(await reopened.listTeams()).toEqual([legacy])
  expect(await reopened.summary('old')).toMatchObject({ total: { tokens: { sum: 17, missing: 0 } } })
})

it('does not overwrite the database or silently re-import a changed source', async () => {
  importLegacy(store, stateDir)
  const original = payload()
  const changed = JSON.stringify({ ...legacy, updatedAt: 88 })
  await writeFile(file, changed)
  importLegacy(store, stateDir)
  expect(payload()).toBe(original)
  expect(row()?.error).toBe('source_conflict')
  expect(await readFile(file, 'utf8')).toBe(changed)
  await expect(service.getTeam('old')).rejects.toThrow(/quarantined/)
})

it.each(['utf8', 'schema', 'duplicate', 'malformed', 'redirect', 'directory', 'missing', 'bindings', 'mismatch', 'lock'])(
  'quarantines %s without taking file ownership or hiding independent teams', async fault => {
    const path = join(root, 'old', 'bindings.json')
    if (fault === 'utf8') {
      const data = await readFile(file)
      data[data.indexOf('Check')] = 0xff
      await writeFile(file, data)
    }
    if (fault === 'schema') await writeFile(file, JSON.stringify({ ...legacy, schemaVersion: 3 }))
    if (fault === 'duplicate') await writeFile(file, JSON.stringify({ ...legacy, tasks: [task, task] }))
    if (fault === 'malformed') await writeFile(file, '{')
    if (fault === 'bindings') await writeFile(path, '[{"ticketId":"x","extra":true}]')
    if (fault === 'mismatch') await writeFile(path, '[{"ticketId":"x","runId":null}]')
    if (fault === 'missing') {
      await rm(file)
      await writeFile(path, '[{"ticketId":"x","runId":null}]')
    }
    if (fault === 'lock') await writeFile(join(root, 'old', '.writer.lock'), '{}')
    if (fault === 'redirect') {
      await rm(file)
      await symlink('../healthy/ledger.json', file)
    }
    if (fault === 'directory') {
      await rm(join(root, 'old'), { recursive: true })
      await symlink('healthy', join(root, 'old'))
    }
    await mkdir(join(root, 'healthy'))
    const healthy = { ...legacy, teamId: 'healthy', tasks: [], state: 'queued' }
    await writeFile(join(root, 'healthy', 'ledger.json'), JSON.stringify(healthy))
    importLegacy(store, stateDir)
    expect(payload()).toBeUndefined()
    expect(row()?.error).toBeTruthy()
    await expect(service.getTeam('old')).rejects.toThrow(/quarantined/)
    expect(await service.listTeams()).toEqual([healthy])
    await expect(service.getTeam('../old')).rejects.toThrow()
  })

it('preserves a stale writer lock and only salvages deny-only ticket identity', async () => {
  const lock = join(root, '.writer.lock')
  await writeFile(lock, '{')
  expect(() => importLegacy(store, stateDir)).toThrow(/writer locked/)
  expect(payload()).toBeUndefined()
  expect(store.isTeamTicket('ticket')).toBe(true)
  expect(await readFile(lock, 'utf8')).toBe('{')
})

it.each(['request', 'run', 'ticket', 'generation'])('rolls back all derived keys on duplicate %s ownership', async key => {
  importLegacy(store, stateDir)
  const binding = { ticketId: key === 'ticket' || key === 'generation' ? 'ticket' : 'other',
    runId: key === 'run' ? 'run' : 'other', generation: key === 'generation' ? 2 : 1 }
  const second = { ...attempt, ...binding, initial: binding, requestId: key === 'request' ? 'req' : 'other' }
  const other = { ...legacy, teamId: 'second', tasks: [{ ...task, attempts: [second] }] }
  expect(() => db.prepare('INSERT INTO teams(team_id, payload) VALUES (?, ?)').run('second', JSON.stringify(other)))
    .toThrow(/UNIQUE|Conflicting team ticket/)
  expect(await service.listTeams()).toEqual([legacy])
  expect(db.prepare('SELECT count(*) AS n FROM team_tasks').get()?.n).toBe(1)
  expect(db.prepare('SELECT count(*) AS n FROM team_attempts').get()?.n).toBe(1)
})

it('loses no committed state if a process exits with an unfinished write transaction', async () => {
  importLegacy(store, stateDir)
  const before = payload()
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(process.argv[1])
    db.exec("BEGIN IMMEDIATE; DELETE FROM teams; DELETE FROM team_imports")
    process.exit(0)
  `, join(stateDir, 'fleet.sqlite')])
  expect(payload()).toBe(before)
  expect(row()?.error).toBeNull()
  expect(await service.getTeam('old')).toEqual(legacy)
  expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
})

it('rejects stale probe results after a concurrent commit without leaking the staged ticket audit or notification', async () => {
  const begun = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  class Probe extends TeamService {
    reconcile() {
      return this.coordinate('old', async team => {
        this.ticketAudit(team, 'ticket', 'host', 'team_reconcile', 'stale')
        begun.resolve()
        await release.promise
        team.tasks[0].frozenReason = 'stale'
      })
    }
  }
  store.createTicket({ id: 'ticket', kind: 'ds', title: 'A', brief: 'A', repo: stateDir, cwd: stateDir, branch: 't' })
  importLegacy(store, stateDir)
  const notify = vi.fn()
  const off = service.changes.subscribe('old', notify)
  try {
    const operation = new Probe(config(), store).reconcile()
    await begun.promise
    db.exec("UPDATE teams SET payload = json_set(payload, '$.updatedAt', 3), revision = revision + 1")
    release.resolve()
    await expect(operation).rejects.toThrow(/changed during reconciliation/)
    expect(notify).not.toHaveBeenCalled()
    expect(await service.getTeam('old')).toEqual({ ...legacy, updatedAt: 3 })
    expect(store.listAudit('ticket', 10).map(row => row.action)).toEqual(['delegate'])
  } finally { off() }
})

it('leaves conflicting cross-team requests unimported with no partial task rows', async () => {
  const second = join(root, 'second')
  await mkdir(second)
  const binding = { ticketId: 'another', runId: null, generation: 1 }
  const data = { ...legacy, teamId: 'second', tasks: [{ ...task, attempts: [{ ...attempt, ...binding, initial: binding }] }] }
  await writeFile(join(second, 'ledger.json'), JSON.stringify(data))
  importLegacy(store, stateDir)
  expect(row('second')?.error).toBe('import_conflict')
  expect(await service.listTeams()).toEqual([legacy])
  expect(db.prepare('SELECT team_id FROM team_tasks').all()).toEqual([{ team_id: 'old' }])
  expect(db.prepare('SELECT team_id FROM team_attempts').all()).toEqual([{ team_id: 'old' }])
})
