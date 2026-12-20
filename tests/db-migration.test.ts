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
    expect(legacy.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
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
  expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
  expect(previous.prepare('PRAGMA table_info(reports)').all().map(({ name }) => name).slice(-2))
    .toEqual(['run_id', 'generation'])
  expect(existsSync(`${path}.bak-v1`)).toBe(true)
})

it('rejects a future schema before changing the database or creating a backup', () => {
  const future = new DatabaseSync(path)
  future.exec(`PRAGMA user_version = 99; CREATE TABLE future (value TEXT); INSERT INTO future VALUES ('kept')`)
  future.close()
  const before = readFileSync(path)
  expect(() => new TicketStore(path)).toThrow('Unsupported Fleet database schema version 99 (supported versions: 0–16)')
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

it('adds nullable DS turn evidence to v2 runs without losing the active lease', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'ds', title: 'DS', brief: 'Task', kind: 'ds', repo: dir, cwd: dir, branch: 'ds' })
  const runId = store.beginRun(ticket, 'old-host')!
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('ALTER TABLE runs DROP COLUMN ds_turn; PRAGMA user_version = 2')
  const upgraded = new TicketStore(path)
  try {
    expect(upgraded.getRun(runId)).toMatchObject({ finishedAt: null, dsTurn: null })
    expect(existsSync(`${path}.bak-v2`)).toBe(true)
  } finally {
    upgraded.close()
  }
})

it('preserves v4 reports as usage without inferring a worktree checkpoint', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'codex', repo: dir, cwd: dir, branch: 'old' })
  const run = store.beginRun(ticket, 'host')!
  store.finishRun(run, 'ready', { state: 'ready', summary: 'done', usage: { inputTokens: 10, outputTokens: 2 } }, 'done')
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('DROP TABLE run_usage; ALTER TABLE tickets DROP COLUMN base_commit; PRAGMA user_version = 4')
  const upgraded = new TicketStore(path)
  try {
    expect(upgraded.getTicket('old')?.baseCommit).toBeNull()
    expect(upgraded.usageByRun('old')).toMatchObject([{ runId: run, generation: 1, totalTokens: 12 }])
    expect(existsSync(`${path}.bak-v4`)).toBe(true)
  } finally {
    upgraded.close()
  }
})

it('attributes unambiguous v5 verdicts without inventing a historical sandbox', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'ds', repo: dir, cwd: dir, branch: 'old' })
  const run = store.beginRun(ticket, 'host')!
  store.appendAudit(ticket.id, 'judge', 'tool_call', JSON.stringify({ tool: 'bash', decision: 'deny', revision: 2, reason: 'disabled' }))
  store.finishRun(run, 'failed', { state: 'failed', summary: 'Failed' }, 'failed')
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec(`ALTER TABLE tickets DROP COLUMN model_kind; ALTER TABLE inputs DROP COLUMN retry_model;
    ALTER TABLE runs DROP COLUMN permissions; ALTER TABLE audit DROP COLUMN generation; PRAGMA user_version = 5`)
  const upgraded = new TicketStore(path)
  try {
    expect(existsSync(`${path}.bak-v5`)).toBe(true)
    expect(upgraded.permissionHistory(ticket.id)).toMatchObject([{
      generation: 1, snapshot: null, verdict: { tier: 'L2', decision: 'deny', revision: 2, reason: 'disabled' },
    }])
    expect(upgraded.retryTicket(ticket.id, { requestId: 'retry', expectedGeneration: 1, overrides: { model: 'fixed' } }))
      .toMatchObject({ status: 200, queued: { model: 'fixed' } })
  } finally {
    upgraded.close()
  }
})

it('keeps v6 failures pending until explicitly acknowledged, including generation zero', () => {
  const store = new TicketStore(path)
  store.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'ds', repo: dir, cwd: dir, branch: 'old' })
  store.updateTicket('old', { state: 'failed' })
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('ALTER TABLE tickets DROP COLUMN acknowledged_generation; PRAGMA user_version = 6')
  const upgraded = new TicketStore(path)
  try {
    expect(existsSync(`${path}.bak-v6`)).toBe(true)
    expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    expect(previous.prepare('SELECT acknowledged_generation FROM tickets').get()).toEqual({ acknowledged_generation: null })
    expect(upgraded.queryTickets({ needs: true }).items).toMatchObject([
      { id: 'old', generation: 0, acknowledged: false, stage: 'failedUnreviewed' },
    ])
    expect(upgraded.acknowledge('old', true)).toBe(200)
    expect(upgraded.getTicket('old')?.acknowledged).toBe(true)
    expect(upgraded.queryTickets({ needs: true }).total).toBe(0)
  } finally {
    upgraded.close()
  }
})

it('migrates v7 tickets to nullable context and empty reviews without losing reports', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'ds', repo: dir, cwd: dir, branch: 'old' })
  const run = store.beginRun(ticket, 'host')!
  store.finishRun(run, 'ready', { state: 'ready', summary: 'ready' }, 'ready')
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('DROP TABLE reviews; ALTER TABLE tickets DROP COLUMN context; PRAGMA user_version = 7')
  const upgraded = new TicketStore(path)
  try {
    expect(existsSync(`${path}.bak-v7`)).toBe(true)
    expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    expect(upgraded.latestReportView('old')).toMatchObject({ runId: run, generation: 1 })
    expect(upgraded.latestReview('old')).toBeNull()
    expect(upgraded.queryTickets().items[0]).toMatchObject({ context: undefined, review: null })
  } finally {
    upgraded.close()
  }
})

it('adds bounded audit snapshots and host results to v8 without losing ready tickets', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'ds', repo: dir, cwd: dir,
    branch: 'old', context: { commands: ['pytest'] } })
  const runId = store.beginRun(ticket, 'host')!
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'ready' }, 'ready')
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('DROP TABLE evidence_snapshots; DROP TABLE verification_results; PRAGMA user_version = 8')
  const upgraded = new TicketStore(path)
  try {
    expect(existsSync(path + '.bak-v8')).toBe(true)
    expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    expect(upgraded.getTicket('old')).toMatchObject({ state: 'ready', context: { commands: ['pytest'] } })
    const key = { ticketId: 'old', generation: 1, runId, reportId: upgraded.latestReportView('old')!.reportId, head: 'a' }
    for (let i = 0; i < 21; i++) upgraded.appendAudit('old', 'host', 'example', String(i))
    const snapshot = upgraded.evidenceSnapshot(key)
    expect(snapshot.audit).toHaveLength(20)
    upgraded.appendAudit('old', 'host', 'new', 'later')
    expect(upgraded.evidenceSnapshot(key)).toEqual(snapshot)
    expect(upgraded.evidenceSnapshot({ ...key, head: 'b' }).audit[0].action).toBe('new')
    expect(upgraded.verifiedTests(key, 'commands')).toBeUndefined()
    expect(upgraded.saveVerifiedTests(key, 'commands', [])).toEqual([])
    expect(upgraded.verifiedTests(key, 'changed')).toBeUndefined()
  } finally {
    upgraded.close()
  }
})

it('keeps v9 rework history when adding verifier request and patch bindings', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'ds', repo: dir, cwd: dir, branch: 'old' })
  const runId = store.beginRun(ticket, 'host')!
  store.updateRun(runId, { baseCommit: 'base' })
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'ready' }, 'ready')
  const binding = { baseCommit: 'base', head: 'head', patchDigest: 'a'.repeat(64), evidenceDigest: 'b'.repeat(64) }
  const request = { ticketId: 'old', requestId: 'prior', expectedGeneration: 1, expectedRunId: runId,
    expectedReportId: '1', verdict: 'changes_requested' as const, rework: true, summary: 'fix issue', findings: [] }
  expect(store.recordReview(request, 'root', binding, store.getTicket('old')!).status).toBe(200)
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('ALTER TABLE reviews DROP COLUMN patch_digest; ALTER TABLE reviews DROP COLUMN verify_request; PRAGMA user_version = 9')
  const upgraded = new TicketStore(path)
  try {
    expect(existsSync(path + '.bak-v9')).toBe(true)
    expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    expect(upgraded.replayReview(request, 'root')).toMatchObject({ status: 200, result: { generation: 2 } })
    expect(upgraded.replayVerify('old', 'prior', '[]')).toMatchObject({ status: 409 })
    const second = upgraded.beginRun(upgraded.getTicket('old')!, 'host')!
    upgraded.finishRun(second, 'ready', { state: 'ready', summary: 'updated' }, 'ready')
    const next = { ...request, expectedGeneration: 2, expectedRunId: second, expectedReportId: '2', requestId: 'new' }
    expect(upgraded.recordReview(next, 'root', binding, upgraded.getTicket('old')!, 1))
      .toMatchObject({ status: 409, code: 'rework_limit' })
  } finally {
    upgraded.close()
  }
})

it('keeps frozen v10 audit snapshots and persists checks separately from ticket context', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'ds', repo: dir, cwd: dir, branch: 'old' })
  const runId = store.beginRun(ticket, 'host')!
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'ready' }, 'ready')
  const key = { ticketId: ticket.id, generation: 1, runId, reportId: '1', head: 'head' }
  const snapshot = store.evidenceSnapshot(key)
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('ALTER TABLE evidence_snapshots DROP COLUMN checks; PRAGMA user_version = 10')
  const upgraded = new TicketStore(path)
  const checks = [{ id: 'boundary', command: 'pytest', expectedExitCode: 0 }]
  try {
    expect(existsSync(path + '.bak-v10')).toBe(true)
    expect(upgraded.evidenceChecks(key)).toEqual([])
    expect(upgraded.evidenceSnapshot(key, checks)).toEqual(snapshot)
  } finally {
    upgraded.close()
  }
  const reopened = new TicketStore(path)
  try {
    expect(reopened.evidenceChecks(key)).toEqual(checks)
    expect(reopened.evidenceSnapshot(key)).toEqual(snapshot)
    expect(reopened.getTicket(ticket.id)?.context).toBeUndefined()
  } finally {
    reopened.close()
  }
})

it('adds empty path leases in v12 without changing v11 tickets or runs', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'prior', title: 'Example', brief: 'Example', repo: dir, cwd: dir,
    branch: 'prior', kind: 'codex', context: { ownedPaths: ['src'] } })
  const runId = store.beginRun(ticket, 'prior-host')!
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('DROP TABLE path_leases; PRAGMA user_version = 11')
  const upgraded = new TicketStore(path)
  try {
    expect(existsSync(path + '.bak-v11')).toBe(true)
    expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    expect(upgraded.listPathLeases()).toEqual([])
    expect(upgraded.getTicket(ticket.id)).toMatchObject({ currentRunId: runId, context: ticket.context })
    expect(upgraded.getRun(runId)).toMatchObject({ finishedAt: null })
  } finally {
    upgraded.close()
  }
})

it('upgrades v12 without granting historical passes production acceptance or inventing identities', () => {
  const store = new TicketStore(path)
  const ticket = store.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'ds', repo: dir, cwd: dir, branch: 'old' })
  const runId = store.beginRun(ticket, 'host')!
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'ready' }, 'ready')
  store.close()
  using previous = new DatabaseSync(path)
  previous.exec('ALTER TABLE reviews DROP COLUMN degraded; ALTER TABLE reviews DROP COLUMN models; PRAGMA user_version = 12')
  previous.prepare(`INSERT INTO reviews (ticket_id, generation, run_id, report_id, base_commit, head, verdict, summary,
    findings, reviewer, created_at, evidence_digest, request_id, rework, verify_request)
    VALUES ('old', 1, ?, 1, 'base', 'head', 'passed', 'legacy', '[]', 'root', 0, 'digest', 'prior', 0, '[]')`).run(runId)
  const upgraded = new TicketStore(path)
  try {
    expect(existsSync(path + '.bak-v12')).toBe(true)
    expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    const legacy = { verdict: 'passed', degraded: false, productionAccepted: false, models: null }
    expect(upgraded.latestReview('old')).toMatchObject(legacy)
    expect(upgraded.queryTickets().items[0].review).toMatchObject(legacy)
    expect(upgraded.replayVerify('old', 'prior', '[]')).toMatchObject({ status: 200, review: legacy })
  } finally {
    upgraded.close()
  }
})

it('upgrades v13 without rebilling the existing run_usage ledger', () => {
  const old = new TicketStore(path)
  const ticket = old.createTicket({ id: 'old', title: 'Old', brief: 'Task', kind: 'codex', repo: dir, cwd: dir, branch: 'old' })
  const runId = old.beginRun(ticket, 'host')!
  old.finishRun(runId, 'ready', { state: 'ready', summary: 'done', usage: { totalTokens: 21 } }, 'done')
  old.close()
  using previous = new DatabaseSync(path)
  previous.exec('DROP TABLE cost_events; ALTER TABLE runs DROP COLUMN context_bytes; PRAGMA user_version = 13')
  const upgraded = new TicketStore(path)
  try {
    expect(previous.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    expect(existsSync(`${path}.bak-v13`)).toBe(true)
    expect(upgraded.costSummary('old')?.total.totalTokens).toBe(21)
    expect(upgraded.recordCost({ runId, stage: 'review', eventId: 'review', requestId: 'r',
      startedAt: 100, durationMs: 2, failed: false })).toBe(true)
  } finally {
    upgraded.close()
  }
  const reopened = new TicketStore(path)
  try {
    expect(reopened.costSummary('old')).toMatchObject({ total: { totalTokens: 21 }, stages: { review: { count: 1 } } })
  } finally {
    reopened.close()
  }
})

it('backs up v14 and adds empty team indexes without rewriting old settings, tickets, runs or costs', () => {
  const old = new TicketStore(path)
  const ticket = old.createTicket({ id: 'member', title: 'Old', brief: 'Task', kind: 'codex', repo: dir, cwd: dir, branch: 'old' })
  old.setSetting('team.approval.old', 'used')
  old.setSetting('fleet.prompt', 'legacy-invalid-json')
  old.appendAudit(ticket.id, 'foreman', 'team_dispatch', 'original')
  const run = old.beginRun(ticket, 'host')!
  old.updateRun(run, { model: 'prior', modelSource: 'session', effort: 'low', effortSource: 'panel', promptRevision: 4 })
  old.finishRun(run, 'ready', { state: 'ready', summary: 'done', usage: { totalTokens: 17 } }, 'done')
  old.close()
  using db = new DatabaseSync(path)
  db.exec("INSERT INTO session_models VALUES ('root', '{}', 3, 210)")
  db.exec(`DROP VIEW team_denied; DROP TABLE team_imports; DROP TABLE team_attempts;
    DROP TABLE team_tasks; DROP TABLE teams; PRAGMA user_version = 14`)
  const upgraded = new TicketStore(path)
  try {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    using backup = new DatabaseSync(path + '.bak-v14', { readOnly: true })
    expect(backup.prepare('PRAGMA user_version').get()).toEqual({ user_version: 14 })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    for (const table of ['teams', 'team_tasks', 'team_attempts', 'team_imports']) {
      expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
    }
    expect(upgraded.hasLegacyOverrides()).toBe(true)
    expect(upgraded.getSetting('fleet.prompt')).toBe('legacy-invalid-json')
    expect(db.prepare('SELECT * FROM session_models').all()).toEqual(backup.prepare('SELECT * FROM session_models').all())
    expect(upgraded.getRun(run)).toMatchObject({
      model: 'prior', modelSource: 'session', effort: 'low', effortSource: 'panel', promptRevision: 4,
    })
    expect(upgraded.getSetting('team.approval.old')).toBe('used')
    expect(upgraded.teamBinding(ticket.id)).toBe('original')
    expect(upgraded.getTicket(ticket.id)?.currentRunId).toBe(run)
    expect(upgraded.costSummary(ticket.id)?.total.totalTokens).toBe(17)
  } finally { upgraded.close() }
})

it('can open a v15 database without the retired session settings table', () => {
  new TicketStore(path).close()
  using db = new DatabaseSync(path)
  db.exec('DROP TABLE session_models')
  const reopened = new TicketStore(path)
  try {
    expect(reopened.hasLegacyOverrides()).toBe(false)
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'session_models'").get()).toBeUndefined()
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
  } finally { reopened.close() }
})
