import { readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as linux from '../src/app/linux-canary.ts'
import { canaryTarget, executeCanary, filesystemVerdict, type CanaryIdentity } from '../src/app/sandbox-canary.ts'
import { cliProfile } from '../src/app/sandbox.ts'
import { probeRun, readRunCanary, runFilesystemVerdict } from '../src/store/canary.ts'
import { TicketStore } from '../src/store/db.ts'
import { tempDir } from './support.ts'

const supported = process.platform === 'linux' && process.arch === 'x64'
const input = { ticketId: 'ticket', runId: 'run', generation: 1, runtime: 'codex', fsMode: 'workspace-write' } as const
const success = { version: '0.179.0', tree: '1111111', empty: undefined }
const receipt = { ...cliProfile(input.fsMode), runtime: input.runtime, degraded: false, version: 'codex-cli ' + success.version }
let store: TicketStore
let dir: string | undefined

function begin(runtime: CanaryIdentity['runtime'] = 'codex', fsMode: CanaryIdentity['fsMode'] = 'workspace-write') {
  const ticket = store.createTicket({ id: input.ticketId, title: 'Test', brief: 'Test', kind: runtime,
    repo: '/never-mounted', cwd: '/never-mounted/tree', branch: 'test', writeScope: fsMode })
  const runId = store.beginRun(ticket, 'test')!
  return { ...input, runtime, fsMode, runId }
}

beforeEach(() => { store = new TicketStore(':memory:') })

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  store.close()
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

it('normalizes effective policy separately from run identity and binds both mode and backend', () => {
  const target = canaryTarget(input)
  const { ticketId, generation, runId, fsMode, runtime } = input
  expect(canaryTarget({ generation, runId, fsMode, runtime, ticketId })).toEqual(target)
  expect(canaryTarget({ ...input, runId: 'other' }).policyDigest).toBe(target.policyDigest)
  for (const extra of [{ runtime: 'grok' }, { runtime: 'agy' }, { fsMode: 'read-only' }] as const) {
    expect(canaryTarget({ ...input, ...extra }).policyDigest).not.toBe(target.policyDigest)
  }
})

it('never invokes Grok or accepts a fabricated Grok success', async () => {
  const probe = vi.spyOn(linux, 'linuxCanary')
  const binding = begin('grok')
  const row = await probeRun(store, binding.runId)
  expect(probe).not.toHaveBeenCalled()
  expect(readRunCanary(store, binding.runId)).toEqual(row)
  expect(row.worktree.outside).toBe('unsupported')
  const worktree = Object.fromEntries(Object.keys(row.worktree).map(k => [k, 'verified']))
  expect(filesystemVerdict([{ ...row, worktree, backendVersion: success.version }], canaryTarget(binding), success.version))
    .toBe('unsupported')
})

it.runIf(supported)('rejects stale, conflicting, degraded, malformed and misbound evidence offline', async () => {
  vi.spyOn(linux, 'linuxCanary').mockResolvedValue(success)
  const row = await executeCanary(input)
  const expected = canaryTarget(input)
  const check = (patch: object) => filesystemVerdict([{ ...row, ...patch }], expected, success.version)
  expect(check({})).toBe('verified')
  expect(filesystemVerdict([], expected, success.version)).toBe('unverified')
  expect(filesystemVerdict([row, row], expected, success.version)).toBe('unverified')
  expect(filesystemVerdict([row], expected, null)).toBe('unverified')
  expect(filesystemVerdict([row], expected, '0.180.0')).toBe('unverified')
  expect(filesystemVerdict([row], expected, success.version, row.startedAt + 300_000)).toBe('unverified')
  expect(filesystemVerdict([row], expected, success.version, row.startedAt - 1)).toBe('unverified')
  expect(filesystemVerdict([row], { ...expected, policyDigest: 'a'.repeat(64) }, success.version)).toBe('unverified')
  for (const patch of [
    { ticketId: 'other' }, { runId: 'other' }, { generation: 2 }, { runtime: 'grok' }, { fsMode: 'read-only' },
    { backend: 'linux-bwrap' }, { platform: 'darwin-x64' }, { policyDigest: 'a'.repeat(64) },
    { configFingerprint: 'b'.repeat(64) }, { degraded: true }, { finishedAt: row.startedAt - 1 },
    { schemaVersion: 2 }, { empty: row.worktree }, { worktree: {} }, { network: 'verified' },
    { credentials: 'verified' }, { nesting: 'verified' }, { extra: '/private' },
  ]) expect(check(patch)).toBe('unverified')
  for (const key of Object.keys(row.worktree)) {
    expect(check({ worktree: { ...row.worktree, [key]: 'failed' } })).toBe('failed')
    for (const status of ['unsupported', 'unverified']) {
      expect(check({ worktree: { ...row.worktree, [key]: status } })).toBe('unverified')
    }
  }
})

it.runIf(supported)('requires the empty Agy cage independently and fails closed on missing tools or errors', async () => {
  const id = { ...input, runtime: 'agy' } as const
  const target = canaryTarget(id)
  const probe = vi.spyOn(linux, 'linuxCanary').mockResolvedValueOnce({ ...success, empty: '1110111' })
    .mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('/private/banner'))
  const row = await executeCanary(id)
  expect(row.empty?.workspace).toBe('failed')
  expect(filesystemVerdict([row], target, success.version)).toBe('failed')
  expect(filesystemVerdict([{ ...row, empty: null }], target, success.version)).toBe('unverified')
  for (let i = 0; i < 2; i++) {
    const missing = await executeCanary(id)
    expect(JSON.stringify(missing)).not.toContain('private')
    expect(missing.worktree.gitPointer).toBe('unverified')
    expect(filesystemVerdict([missing], target, success.version)).toBe('unverified')
  }
  expect(probe).toHaveBeenCalledTimes(3)
})

it.runIf(supported)('preserves v17 launch audit and frozen windows, persists independently and rejects conflicts', async () => {
  vi.spyOn(linux, 'linuxCanary').mockResolvedValue(success)
  dir = await tempDir('canary')
  const path = join(dir, 'fleet.sqlite')
  store.close()
  store = new TicketStore(path)
  const binding = begin()
  const { runId, ticketId } = binding
  store.recordSandboxReceipt(runId, receipt)
  const verdict = () => runFilesystemVerdict(store, binding, success.version)
  const audit = store.listAudit(ticketId, 20, 'evidence')
  expect(readRunCanary(store, runId)).toBeUndefined()
  expect(verdict()).toBe('unverified')
  expect(store.teamTransaction(db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sandbox_canaries'").get())).toBeUndefined()
  const row = await probeRun(store, runId)
  store.close()
  store = new TicketStore(path)
  expect(store.teamTransaction(db => db.prepare('PRAGMA user_version').get()?.user_version)).toBe(17)
  expect(store.listAudit(ticketId, 20, 'evidence')).toEqual(audit)
  expect(store.sandboxReceipt(ticketId, runId)).toEqual(receipt)
  expect(readRunCanary(store, runId)).toEqual(row)
  expect(verdict()).toBe('verified')
  expect(runFilesystemVerdict(store, { ...binding, generation: 2 }, success.version)).toBe('unverified')
  store.recordSandboxReceipt(runId, { ...receipt, degraded: true })
  expect(verdict()).toBe('unverified')
})

it.runIf(supported)('uses launch data only to veto and rejects stale generations even after success', async () => {
  vi.spyOn(linux, 'linuxCanary').mockResolvedValue(success)
  const binding = begin()
  await probeRun(store, binding.runId)
  const verdict = () => runFilesystemVerdict(store, binding, success.version)
  expect(verdict()).toBe('verified')
  store.recordSandboxReceipt(binding.runId, { ...receipt, version: '0.180.0' })
  expect(verdict()).toBe('unverified')
  const next = store.nextAttempt(binding.runId, 'host', 'retry', true)!
  await probeRun(store, next)
  const second = { ...binding, generation: 2, runId: next }
  expect(runFilesystemVerdict(store, second, success.version)).toBe('verified')
  store.nextAttempt(next, 'host', 'retry', true)
  expect(runFilesystemVerdict(store, second, success.version)).toBe('unverified')
})

it.runIf(supported)('never picks a successful row over a failed or interrupted attempt', async () => {
  const binding = begin()
  vi.spyOn(linux, 'linuxCanary').mockResolvedValueOnce({ ...success, tree: '0111111' }).mockResolvedValue(success)
  await probeRun(store, binding.runId)
  expect(runFilesystemVerdict(store, binding, success.version)).toBe('failed')
  await probeRun(store, binding.runId)
  expect(runFilesystemVerdict(store, binding, success.version)).toBe('unverified')
  const next = store.nextAttempt(binding.runId, 'host', 'retry', true)!
  const pending = probeRun(store, next)
  store.nextAttempt(next, 'host', 'retry', true)
  await expect(pending).rejects.toThrow(/Stale/)
  expect(readRunCanary(store, next)).toBeUndefined()
  await expect(probeRun(store, next)).rejects.toThrow(/active/)
})

it.runIf(supported && process.env.FLEET_CANARY_LOCAL === '1').each([
  ['agy', 'workspace-write'], ['codex', 'read-only'], ['codex', 'workspace-write'],
] as const)('checks local %s %s on disconnected synthetic data', async (runtime, mode) => {
  const binding = begin(runtime, mode)
  const fixtures = async () => (await readdir(tmpdir())).filter(name => name.startsWith('fleet-canary-')).sort()
  vi.stubEnv('FLEET_SYNTHETIC_SECRET', 'marker')
  const before = await fixtures()
  const row = await probeRun(store, binding.runId)
  expect(await fixtures()).toEqual(before)
  expect(row).toMatchObject({ network: 'unsupported', nesting: 'unsupported', credentials: 'unsupported' })
  expect(row.backendVersion).toBeTruthy()
  expect(JSON.stringify(row)).not.toMatch(/marker|never-mounted|\/home\//)
  console.info(runtime, mode, row.backendVersion, row.worktree, row.empty)
  expect(runFilesystemVerdict(store, binding, row.backendVersion), JSON.stringify(row)).toBe('verified')
}, 20000)
