import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EvidenceCollector } from '../src/app/evidence.ts'
import * as linux from '../src/app/linux-canary.ts'
import { cliProfile } from '../src/app/sandbox.ts'
import * as verification from '../src/app/verification.ts'
import { Config } from '../src/deployment.ts'
import { probeRun } from '../src/store/canary.ts'
import { TicketStore } from '../src/store/db.ts'
import { observeSandbox } from '../src/store/sandbox-shadow.ts'
import { bindingFor } from '../src/team/coordination.ts'
import { planDigest } from '../src/team/plan.ts'
import { teamReport } from '../src/team/report.ts'
import { isStatic, teamSchema } from '../src/team/state.ts'
import { teamGate } from '../src/team/verification.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

let root: string
let store: TicketStore
let journal: DatabaseSync
const ticketId = 'private-ticket-marker'
const version = '0.179.0'
const success = { version, tree: '1111111', empty: undefined }
const scope = 'workspace-write'
const command = 'true'

beforeEach(async () => {
  root = await tempDir('shadow')
  store = new TicketStore(join(root, 'fleet.sqlite'))
  journal = new DatabaseSync(join(root, 'shadow.sqlite'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  store.close()
  journal.close()
  await rm(root, { recursive: true, force: true })
})

async function fixture(probe = true, exitCode = 0, kind: 'codex' | 'grok' | 'agy' = 'codex') {
  const repo = await makeRepo(root)
  const manager = new WorktreeManager(root)
  const { dir, branch, baseCommit } = await manager.create({ repo, ticketId, slug: 'test' })
  const ticket = store.createTicket({ id: ticketId, title: 'test', brief: 'private-brief', kind, repo, cwd: dir,
    branch, writeScope: scope, context: { commands: [command] } })
  const runId = store.beginRun(ticket, 'host')!
  store.updateRun(runId, { baseCommit }, { writeScope: scope, sandbox: kind === 'agy' ? 'tool-policy' : scope,
    temporaryRoots: null, judgeRevision: 0 })
  if (kind === 'codex') store.recordSandboxReceipt(runId, { ...cliProfile(scope), runtime: kind, degraded: false })
  vi.spyOn(linux, 'linuxCanary').mockResolvedValue(kind === 'agy' ? { ...success, empty: '1111111' } : success)
  const row = probe && await probeRun(store, runId)
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'private-summary', tests: [{ command, exitCode }] }, 'done')
  const defaults = { model: null, effort: 'medium' as const }
  const config = Config({ stateDir: root, verification: { allowedCommands: [command] } })
  const collector = new EvidenceCollector(store, manager, config.verification,
    { codex: defaults, agy: defaults, ds: defaults, grok: defaults }, 'ds', new AbortController().signal)
  const verify = vi.spyOn(verification, 'runVerification').mockResolvedValue([{
    command, status: 'completed', exitCode, output: 'private-output', outputHash: 'd'.repeat(64), durationMs: 1,
    truncated: false, isolation: 'bwrap', verificationLevel: 'isolated',
  }])
  const ready = store.getTicket(ticketId)!
  const evidence = await collector.readEvidence(ready, undefined, [])
  if (evidence.status !== 200) throw Error(evidence.error)
  const input = { stage: 'gate0', evidence } as const
  const options = { versions: new Map([[runId, version]]), required: [], journal }
  const observe = () => observeSandbox(store, input, { ...options, journal })
  return { runId, row, input, options, observe, verify, replay: () => collector.collectEvidence(ready) }
}

describe.runIf(process.platform === 'linux' && process.arch === 'x64')('offline sandbox replay', () => {
  it.each([
    [0, false, 'legacy_only'], [1, true, 'candidate_only'], [0, true, 'same'], [1, false, 'same'],
  ] as const)('compares Gate 0 exit %i and probe %s without changing either input', async (code, probe, difference) => {
    const { input, observe, verify, replay } = await fixture(probe, code)
    const before = JSON.stringify(input.evidence)
    const audit = store.listAudit(ticketId, 20, 'evidence')
    const { record, storage } = observe()
    expect(storage).toBe('saved')
    expect(record).toMatchObject({
      legacy: { status: code ? 'failed' : 'passed', reasons: code ? ['verification_failed'] : [] },
      sandbox: { passed: probe, verified: Number(probe), total: 1, difference, reasons: probe ? [] : ['missing'] },
      candidate: { passed: !code && probe },
    })
    expect(record.durationMs).toBeGreaterThanOrEqual(0)
    const saved = journal.prepare('SELECT payload FROM sandbox_shadow').get()!.payload as string
    expect(JSON.parse(saved)).toEqual(record)
    expect(saved).not.toMatch(/private-|\/home|true[\x22]|fleet.sqlite/)
    expect(store.listAudit(ticketId, 20, 'evidence')).toEqual(audit)
    expect(JSON.stringify(await replay())).toBe(before)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(store.teamTransaction(db => db.prepare('PRAGMA user_version').get()?.user_version)).toBe(17)
    if (!probe) expect(store.teamTransaction(db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sandbox_canaries'").get())).toBeUndefined()
  })

  it('binds one completed probe to its original run, policy, platform, config, version and lifetime', async () => {
    const { row, observe, input, options } = await fixture()
    if (!row) throw Error()
    const change = (patch: object) => store.teamTransaction(db => db.prepare('UPDATE sandbox_canaries SET payload = ?')
      .run(JSON.stringify({ ...row, ...patch })))
    for (const [patch, reason] of [
      [{ ticketId: 'other' }, 'binding_mismatch'], [{ generation: 2 }, 'binding_mismatch'],
      [{ runId: 'other' }, 'binding_mismatch'], [{ runtime: 'grok' }, 'binding_mismatch'],
      [{ fsMode: 'read-only' }, 'binding_mismatch'], [{ policyDigest: 'a'.repeat(64) }, 'policy_mismatch'],
      [{ configFingerprint: 'b'.repeat(64) }, 'config_mismatch'], [{ backendVersion: '0.1.0' }, 'version_mismatch'],
      [{ backendVersion: null }, 'version_unavailable'], [{ degraded: true }, 'degraded'],
      [{ platform: 'darwin-x64' }, 'platform_mismatch'], [{ schemaVersion: 2 }, 'invalid'],
      [{ startedAt: 1 }, 'outside_run'], [{ worktree: { ...row.worktree, home: 'unverified' } }, 'incomplete'],
      [{ worktree: { ...row.worktree, outside: 'failed' } }, 'filesystem_failed'],
    ] as const) {
      change(patch)
      expect(observe().record).toMatchObject({ legacy: { status: 'passed' },
        sandbox: { passed: false, reasons: [reason] }, candidate: { passed: false } })
    }
    change({})
    expect(observeSandbox(store, input, { ...options, versions: new Map() }).record.sandbox.reasons).toEqual(['version_unavailable'])
    vi.spyOn(Date, 'now').mockReturnValue(row.startedAt + 300_000)
    expect(observe().record.sandbox.reasons).toEqual(['expired'])
  })

  it('requires independent host, launch consistency and permission bindings', async () => {
    const { observe, runId } = await fixture()
    store.appendAudit(ticketId, 'host', 'gate0', JSON.stringify({ runId, status: 'passed' }))
    expect(observe().record).toMatchObject({ legacy: { status: 'passed' }, sandbox: { passed: true },
      candidate: { passed: false, reasons: ['host_binding_unproven'] } })
    store.appendAudit(ticketId, 'scheduler', 'sandbox_launch', JSON.stringify({ schemaVersion: 1, runId,
      receipt: { ...cliProfile(scope), runtime: 'codex', degraded: true } }))
    expect(observe().record.sandbox.reasons).toEqual(['launch_degraded'])
    store.teamTransaction(db => db.exec('UPDATE runs SET permissions = NULL'))
    expect(observe().record.sandbox.reasons).toEqual(['permissions_mismatch'])
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' })
      expect(observe().record.sandbox.reasons).toEqual(['platform_unsupported'])
    } finally { Object.defineProperty(process, 'platform', platform) }
  })

  it('never extrapolates even a complete pair of Agy layouts', async () => {
    const { input, options, observe } = await fixture(true, 0, 'agy')
    expect(observe().record.sandbox.passed).toBe(true)
    const { record } = observeSandbox(store, input, { ...options,
      required: ['network', 'credentials', 'nesting', 'worker_launch', 'current_worktree', 'host_commands', 'reviewer'] })
    expect(record.sandbox.reasons).toEqual(record.sandbox.required.map(name => name + '_unsupported'))
    expect(record.sandbox.verified).toBe(1)
    expect(record.candidate.passed).toBe(false)
    expect(store.hasAgyIsolationReceipt(ticketId, input.evidence.runId)).toBe(false)
  })

  it('discards late, cancelled or exceptional calculations and isolates journal failures', async () => {
    const { input, options, observe } = await fixture()
    const controller = new AbortController()
    const versions = new Map(options.versions)
    vi.spyOn(versions, 'get').mockImplementationOnce(() => { throw Error('private-error') })
      .mockImplementationOnce(() => { controller.abort(); return version })
    for (const [extra, reason] of [
      [{ timeoutMs: 0 }, 'timeout'], [{ versions }, 'unavailable'],
      [{ versions, signal: controller.signal }, 'cancelled'], [{ signal: controller.signal }, 'cancelled'],
    ] as const) {
      const { record } = observeSandbox(store, input, { ...options, ...extra })
      expect(JSON.stringify(record)).not.toContain('private')
      expect(record).toMatchObject({ legacy: { status: 'passed' }, sandbox: { passed: false, reasons: [reason], runs: [] },
        candidate: { passed: false } })
    }
    journal.exec('PRAGMA query_only = ON')
    expect(observe().storage).toBe('unavailable')
    expect(input.evidence.gate0.status).toBe('passed')
    expect(store.teamTransaction(db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sandbox_shadow'").get())).toBeUndefined()
  })

  it('deduplicates across connections and restart, and never reuses a prior pass after interruption or conflict', async () => {
    const { input, options, observe, runId } = await fixture()
    const first = observe()
    const other = new DatabaseSync(join(root, 'shadow.sqlite'))
    try {
      expect(observeSandbox(store, input, { ...options, journal: other }).storage).toBe('duplicate')
      other.exec('BEGIN IMMEDIATE')
      expect(observe().storage).toBe('unavailable')
    } finally { other.close() }
    store.close()
    journal.close()
    store = new TicketStore(join(root, 'fleet.sqlite'))
    journal = new DatabaseSync(join(root, 'shadow.sqlite'))
    expect(observe()).toMatchObject({ storage: 'duplicate', record: { id: first.record.id } })
    store.teamTransaction(db => db.prepare('INSERT INTO sandbox_canaries(run_id) VALUES (?)').run(runId))
    expect(observe().record.sandbox.reasons).toEqual(['conflict'])
    store.teamTransaction(db => db.exec('DELETE FROM sandbox_canaries WHERE payload IS NOT NULL'))
    expect(observe().record.sandbox.reasons).toEqual(['interrupted'])
    expect(journal.prepare('SELECT count(*) AS n FROM sandbox_shadow').get()?.n).toBe(3)
    expect(input.evidence.gate0.status).toBe('passed')
  })

  it('replays the Foreman gate and production report from the same ledger without settling a task', async () => {
    const { input: { evidence }, options, runId } = await fixture()
    const { baseCommit, generation } = evidence
    const binding = { ticketId, runId, generation }
    const attempt = { ...binding, initial: binding, requestId: 'dispatch', reportId: null, evidenceDigest: null,
      baseCommit, upstream: [], reviewVerdict: null, productionAccepted: null, state: 'running', startedAt: 3,
      endedAt: null, tokens: null, elapsedMs: null, retry: false, stopReason: null, error: null }
    const plan = { teamId: 'team', repo: store.getTicket(ticketId)!.repo, initiatorSession: 'session', baseCommit, totalBudgetTokens: null,
      approval: { approvedBy: 'host', reason: 'trial' }, maxConcurrency: 1, verificationPolicy: { requireGate0: true },
      tasks: [{ taskKey: 'a', title: 'a', brief: 'a', executor: 'codex', ownedPaths: ['a'], budgetTokens: null,
        dependsOn: [], context: { ownedPaths: ['a'], commands: [command] }, mode: 'implement', model: 'gpt-5', effort: 'medium',
        leasePaths: ['a'], resolvedPaths: ['a'], state: 'running', attempts: [attempt] }] }
    const digest = planDigest(plan)
    const team = teamSchema.parse({ ...plan, schemaVersion: 2, createdAt: 2, updatedAt: 3, state: 'running', planDigest: digest,
      audit: [
        { action: 'team_approved', baseCommit, actor: 'host', reason: 'trial', planDigest: digest, tickets: [], at: 2 },
        { action: 'team_dispatch', baseCommit, upstream: [], actor: 'foreman', reason: 'dispatch', planDigest: digest,
          taskKey: 'a', tickets: [ticketId], at: 3 },
      ] })
    if (!isStatic(team)) throw Error()
    const payload = JSON.stringify(team)
    store.teamTransaction(db => db.prepare('INSERT INTO teams (team_id, payload) VALUES (?, ?)').run(team.teamId, payload))
    store.appendAudit(ticketId, 'foreman', 'team_dispatch', JSON.stringify(bindingFor(team, team.tasks[0], team.tasks[0].attempts[0])))
    store.appendAudit(ticketId, 'foreman', 'team_tree', JSON.stringify({ baseCommit, head: evidence.head,
      fingerprint: evidence.patchDigest, files: [], diffstat: { filesChanged: 0, insertions: 0, deletions: 0, binaryFiles: 0 } }))
    store.appendAudit(ticketId, 'foreman', 'team_evidence', evidence.evidenceDigest)
    const before = teamReport(team, store)
    const proofs = new Map([[runId, evidence]])
    const input = { stage: 'teamGate', teamId: team.teamId, taskKey: 'a', maxReworks: 1, proofs } as const
    expect(teamGate(store, 1, team, store.getTicket(ticketId)!, { ...team.tasks[0].attempts[0] }, proofs)).toEqual({})
    expect(observeSandbox(store, input, options).record).toMatchObject({ legacy: { status: 'passed' }, candidate: { passed: true } })
    expect(observeSandbox(store, { ...input, proofs: new Map() }, options).record).toMatchObject({
      legacy: { status: 'waiting', reasons: ['gate0'] }, candidate: { passed: false } })
    const report = observeSandbox(store, { stage: 'teamReport', teamId: team.teamId }, options).record
    expect(report.legacy).toEqual(before.production)
    expect(report.sandbox.difference).toBe('candidate_only')
    expect(report.candidate.passed).toBe(false)
    expect(teamReport(team, store)).toEqual({ ...before, elapsedMs: expect.any(Number) })
    store.appendAudit(ticketId, 'foreman', 'team_tree', JSON.stringify({ baseCommit, head: evidence.head,
      fingerprint: 'a'.repeat(64), files: [], diffstat: { filesChanged: 0, insertions: 0, deletions: 0, binaryFiles: 0 } }))
    expect(observeSandbox(store, input, options).record.candidate).toMatchObject({ passed: false, reasons: ['tree_unproven'] })
    store.appendAudit(ticketId, 'foreman', 'team_evidence', 'stale')
    expect(observeSandbox(store, input, options).record.legacy).toEqual({ status: 'failed', reasons: ['stale_evidence'] })
    expect(store.teamTransaction(db => db.prepare('SELECT payload FROM teams').get()?.payload)).toBe(payload)
  })
})

it('reports Grok as unsupported without starting it', async () => {
  const { observe } = await fixture(true, 0, 'grok')
  expect(observe().record.sandbox.reasons).toEqual(['grok_unsupported'])
  expect(linux.linuxCanary).not.toHaveBeenCalled()
})
