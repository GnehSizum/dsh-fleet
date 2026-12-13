import { existsSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { TicketStore } from '../src/store/db.ts'
import { tempDir } from './support.ts'

let dir: string
let path: string

beforeEach(async () => {
  dir = await tempDir('db-migration')
  path = join(dir, 'fleet.sqlite')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

it('checkpoints a legacy WAL into the v0 backup and leaves the backup alone on repeated startup', () => {
  const initial = new TicketStore(path)
  expect(existsSync(`${path}.bak-v0`)).toBe(false)
  initial.createTicket({ id: 'ticket', title: 'Example', brief: 'Example', kind: 'codex', repo: dir, cwd: dir, branch: 'test' })
  initial.close()

  using legacy = new DatabaseSync(path)
  legacy.exec(`PRAGMA wal_autocheckpoint = 0; PRAGMA user_version = 0;
    ALTER TABLE reports DROP COLUMN run_id; ALTER TABLE reports DROP COLUMN generation;
    INSERT INTO reports (ticket_id, payload, created_at) VALUES
      ('ticket', '{"state":"ready","summary":"WAL-only report"}', 1)`)
  expect(readFileSync(`${path}-wal`).length).toBeGreaterThan(0)

  const upgraded = new TicketStore(path)
  try {
    expect(upgraded.latestReportView('ticket')).toEqual({
      reportId: '1', runId: null, generation: null, report: { state: 'ready', summary: 'WAL-only report' },
    })
    expect(legacy.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })
    const backupPath = `${path}.bak-v0`
    using backup = new DatabaseSync(backupPath, { readOnly: true })
    expect(backup.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 })
    expect(backup.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    expect(backup.prepare('SELECT json_extract(payload, \'$.summary\') AS summary FROM reports').get())
      .toEqual({ summary: 'WAL-only report' })
    expect(backup.prepare('PRAGMA table_info(reports)').all().map(({ name }) => name))
      .toEqual(['id', 'ticket_id', 'payload', 'created_at'])

    upgraded.setSetting('after-upgrade', 'present')
    const before = readFileSync(backupPath)
    const reopened = new TicketStore(path)
    try {
      expect(reopened.getSetting('after-upgrade')).toBe('present')
      expect(readFileSync(backupPath)).toEqual(before)
      expect(existsSync(`${path}.bak-v2`)).toBe(false)
    } finally {
      reopened.close()
    }
  } finally {
    upgraded.close()
  }
})

it('completes a partially applied v1 report migration and keeps the v1 backup', () => {
  new TicketStore(path).close()
  using previous = new DatabaseSync(path)
  previous.exec('PRAGMA user_version = 1; ALTER TABLE reports DROP COLUMN generation')
  new TicketStore(path).close()
  expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })
  expect(previous.prepare('PRAGMA table_info(reports)').all().map(({ name }) => name).slice(-2))
    .toEqual(['run_id', 'generation'])
  expect(existsSync(`${path}.bak-v1`)).toBe(true)
})

it('rejects a future schema before changing the database or creating a backup', () => {
  const future = new DatabaseSync(path)
  future.exec(`PRAGMA user_version = 99; CREATE TABLE future (value TEXT); INSERT INTO future VALUES ('kept')`)
  future.close()
  const before = readFileSync(path)
  expect(() => new TicketStore(path)).toThrow('Unsupported Fleet database schema version 99 (supported versions: 0–2)')
  expect(readFileSync(path)).toEqual(before)
  expect(existsSync(`${path}-wal`)).toBe(false)
  expect(existsSync(`${path}.bak-v99`)).toBe(false)
})

it('rolls back partially applied DDL on failure and preserves the old data and backup', () => {
  using legacy = new DatabaseSync(path)
  legacy.exec(`CREATE TABLE runs (run_id TEXT PRIMARY KEY); INSERT INTO runs VALUES ('kept')`)
  expect(() => new TicketStore(path)).toThrow(/migration from schema version 0 failed.*bak-v0.*no such column: started_at/)
  using backup = new DatabaseSync(`${path}.bak-v0`, { readOnly: true })
  for (const db of [legacy, backup]) {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 })
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    expect(db.prepare('SELECT run_id FROM runs').get()).toEqual({ run_id: 'kept' })
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([{ name: 'runs' }])
  }
})
