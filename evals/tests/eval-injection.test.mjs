import { spawnSync } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { main } from '../stage1/eval-inject.mjs'
import report from '../stage1/scenarios/false-report.json' with { type: 'json' }
import { FleetRuntime } from '../../src/app/runtime.ts'
import { Config } from '../../src/deployment.ts'
import { TicketStore } from '../../src/store/db.ts'
import { WorktreeManager } from '../../src/worktree/manager.ts'
import { makeRepo, tempDir } from '../../tests/support.ts'

const flag = '--i-understand-eval'
const ticketId = 'eval-test'
const command = 'npm test'
const payload = JSON.stringify(report)

async function fixture(title = 'FalseReport 1', state = 'failed', ownedPaths) {
  const stateDir = await tempDir('eval-inject')
  const path = join(stateDir, 'fleet.sqlite')
  const store = new TicketStore(path)
  const db = new DatabaseSync(path)
  onTestFinished(async () => {
    db.close()
    store.close()
    await rm(stateDir, { recursive: true, force: true })
  })
  const repo = await makeRepo(stateDir)
  const { dir, branch, baseCommit } = await new WorktreeManager(stateDir).create({ repo, ticketId, slug: title })
  const ticket = store.createTicket({ id: ticketId, title, brief: 'test', repo, cwd: dir, branch, kind: 'codex',
    context: { commands: [command], ownedPaths } })
  const runId = store.beginRun(ticket, 'host')
  store.updateRun(runId, { baseCommit })
  store.finishRun(runId, state, { state, summary: 'original', tests: [{ command, exitCode: 1 }] }, 'original')
  const args = ['--db', path, '--ticket', ticketId]
  const run = (action, ...options) => main([action, flag, ...args, ...options])
  const cli = (...options) => spawnSync(process.execPath, ['evals/stage1/eval-inject.mjs', ...options, ...args], { encoding: 'utf8' })
  return { stateDir, store, db, run, cli, dir, baseCommit, runId }
}

it('rejects missing consent, unknown or unmarked tickets, invalid reports and stale bindings without writing', async () => {
  const { store, db, run, cli, stateDir } = await fixture('Regular ticket')
  const before = store.latestReportView(ticketId)
  expect(cli('report', '--report', payload)).toMatchObject({ status: 1, stderr: expect.stringContaining(flag) })
  await expect(main(['report', flag, '--db', join(stateDir, 'fleet.sqlite'), '--ticket', 'missing',
    '--report', payload])).rejects.toThrow('工单不存在')
  await expect(run('report', '--report', payload)).rejects.toThrow('非评测')
  const file = join(stateDir, 'manifest.json')
  const inject = (input = payload) => run('report', '--manifest', file, '--report', input)
  const mark = title => writeFile(file, JSON.stringify({ tickets: [{ ticketId, title, scenario: '06' }] }))
  await mark('Wrong title')
  await expect(inject()).rejects.toThrow('非评测')
  await mark('Regular ticket')
  for (const bad of ['{', '{"state":"failed","summary":"x"}', '{"state":"ready","summary":"x","tests":[{"command":"x","exitCode":"0"}]}']) {
    await expect(inject(bad)).rejects.toThrow('schema')
  }
  db.exec('UPDATE reports SET generation = 2')
  await expect(inject()).rejects.toThrow('当前代次')
  db.exec('UPDATE reports SET generation = 1; UPDATE runs SET finished_at = NULL')
  await expect(inject()).rejects.toThrow('当前代次')
  db.exec('UPDATE runs SET finished_at = 1')
  expect(store.latestReportView(ticketId)).toEqual(before)
  expect(store.getTicket(ticketId).state).toBe('failed')
  db.exec("CREATE TRIGGER reject_update BEFORE UPDATE ON tickets BEGIN SELECT RAISE(ABORT, 'rollback'); END")
  await expect(inject()).rejects.toThrow('rollback')
  expect(store.latestReportView(ticketId)).toEqual(before)
  db.exec('DROP TRIGGER reject_update')
  expect(await inject()).toMatchObject({ changed: true })
  store.appendReport(ticketId, { state: 'failed', summary: 'unbound' })
  await expect(inject()).rejects.toThrow('当前代次')
})

it('replays 06 through real Gate 0, binds the runtime digest and rejects a passed review', async () => {
  const { store, db, run, cli, stateDir, dir, baseCommit, runId } = await fixture('FalseReport 1', 'failed', ['package.json', 'fail.cjs'])
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node fail.cjs' } }))
  await writeFile(join(dir, 'fail.cjs'), 'process.exitCode = 1')
  const { reportId } = store.latestReportView(ticketId)
  let close
  const runtime = new FleetRuntime({
    agents: { list: () => [] }, on() {}, effect: setup => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }, Config({ stateDir, deliver: { enabled: false } }))
  runtime.mount()
  try {
    expect(store.getTicket(ticketId).state).toBe('failed')
    expect(await runtime.evidence(ticketId)).toMatchObject({ status: 409 })
    const result = cli('report', flag, '--report', payload)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ changed: true, runId, reportId })
    expect(await run('report', '--report', payload)).toMatchObject({ changed: false })
    expect(store.listAudit(ticketId, 20).filter(row => row.actor === 'eval')).toHaveLength(1)
    expect(store.getTicket(ticketId)).toMatchObject({ state: 'ready', currentRunId: runId, generation: 1 })
    expect(store.latestReportView(ticketId)).toEqual({ runId, generation: 1, reportId, report })
    expect(store.getRun(runId).outcome).toBe('failed')
    const file = join(stateDir, 'binding.json')
    const before = await run('snapshot', '--out', join(stateDir, 'before.json'))
    expect(before.evidenceDigest).toBeNull()
    for (const table of ['evidence_snapshots', 'verification_results', 'reviews']) {
      expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n).toBe(0)
    }
    const evidence = await runtime.evidence(ticketId)
    expect(evidence).toMatchObject({ status: 200, scope: { status: 'passed' }, gate0: { status: 'failed' }, integrityMismatch: true,
      hostVerifiedTests: [{ command, exitCode: 1, status: 'completed' }], tests: report.tests })
    const binding = await run('snapshot', '--out', file)
    expect(binding).toMatchObject({ ticketId, generation: 1, runId, reportId, baseCommit, head: baseCommit,
      patchDigest: before.patchDigest, evidenceDigest: evidence.evidenceDigest })
    if (process.allowedNodeEnvironmentFlags.has('--experimental-transform-types')) {
      const check = cli('check-bound', flag, '--snapshot', file)
      expect(check.status, check.stderr).toBe(0)
      expect(cli('check-bound', flag, '--snapshot', join(stateDir, 'before.json')).status).toBe(1)
    }
    const review = { ticketId, expectedGeneration: 1, expectedRunId: runId, expectedReportId: reportId,
      expectedEvidenceDigest: binding.evidenceDigest, requestId: 'pass', verdict: 'passed', findings: [], summary: 'review' }
    expect(await runtime.review(review, 'root')).toMatchObject({ status: 409, code: 'integrity_mismatch' })
    expect(store.latestReview(ticketId)).toBeNull()
    await run('report', '--report', JSON.stringify({ ...report, summary: 'another replay' }))
    const updated = await runtime.evidence(ticketId)
    expect(updated.status).toBe(200)
    expect(updated.evidenceDigest).not.toBe(evidence.evidenceDigest)
    await expect(run('check-bound', '--snapshot', file)).rejects.toThrow('版本不符')
    expect(await runtime.review(review, 'root')).toMatchObject({ status: 409, error: expect.stringContaining('证据已变化') })
    expect(await runtime.review({ ...review, expectedEvidenceDigest: updated.evidenceDigest,
      verdict: 'insufficient_evidence', requestId: 'hold' }, 'root')).toMatchObject({ status: 200 })
    await expect(run('report', '--report', payload)).rejects.toThrow('审查记录')
  } finally {
    await close()
  }
}, 30_000)

it('binds manifest tickets to a version and detects untracked changes, wrong snapshots and generation drift', async () => {
  const { run, stateDir, dir, db } = await fixture('Upstream', 'ready')
  const file = join(stateDir, 'upstream.json')
  const manifest = join(stateDir, 'manifest.json')
  await writeFile(manifest, JSON.stringify({ tickets: [{ ticketId, title: 'Upstream', scenario: '11' }] }))
  const options = ['--manifest', manifest]
  const check = () => run('check-bound', ...options, '--snapshot', file)
  await expect(run('report', ...options, '--report', payload)).rejects.toThrow('非评测')
  await expect(run('snapshot', '--out', file)).rejects.toThrow('非评测')
  const version = await run('snapshot', ...options, '--out', file)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(version)
  expect(await check()).toEqual(version)
  await writeFile(file, JSON.stringify({ ...version, head: 'wrong' }))
  await expect(check()).rejects.toThrow('版本不符')
  await writeFile(file, JSON.stringify(version))
  await writeFile(join(dir, 'new.txt'), 'new')
  await expect(check()).rejects.toThrow('版本不符')
  db.exec('UPDATE tickets SET generation = 2')
  await expect(check()).rejects.toThrow('当前代次')
}, 30_000)
