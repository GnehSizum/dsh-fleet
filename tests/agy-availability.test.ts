import type { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { agyIssue, currentAgy, resolveAgy } from '../src/app/agy-availability.ts'
import { spawnCagedAgy } from '../src/app/agy-cage.ts'
import { assessHealth, probeExecutors } from '../src/app/health.ts'
import { bwrapIssue, cageRuntime, hasLinuxBwrap } from '../src/app/linux-bwrap.ts'
import { createModelCatalog } from '../src/app/model-catalog.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import { createQuotaService } from '../src/app/quota-probe.ts'
import { sandboxStatus } from '../src/app/sandbox-status.ts'
import { healthIssues } from '../src/client/control.ts'
import { Config } from '../src/deployment.ts'
import { TicketStore } from '../src/store/db.ts'
import { teamAgyEnabled } from '../src/team/plan.ts'
import { makeRepo, tempDir } from './support.ts'

// Even if a regression reached privateHome, never consult the host credential store.
const bridge = vi.hoisted(() => ({ path: '/fixture/missing', privateHome: vi.fn(() => { throw Error('unexpected login') }) }))
vi.mock('../src/app/agy-oauth.ts', () => ({
  get secretTool() { return bridge.path }, privateHome: bridge.privateHome, cageEnv: {},
}))

afterEach(() => {
  bridge.path = '/fixture/missing'
  vi.unstubAllEnvs()
  expect(bridge.privateHome).not.toHaveBeenCalled()
})

it.each([['linux', 'arm64'], ['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64']] as const)(
  'rejects %s %s before executing a probe', (platform, arch) => {
    expect(resolveAgy({}, () => bwrapIssue(platform, arch))).toMatchObject({
      enabled: false, activation: 'auto', isolation: 'bwrap', reason: 'unsupported_platform',
    })
  })

it.each(['unsupported_platform', 'bwrap_unavailable', 'version_probe_failed', 'cage_probe_failed',
  'not_found', 'missing_runtime_dependency'] as const)('does not bypass %s or retry with tool policy', async reason => {
  for (const enabled of [undefined, true]) {
    const check = vi.fn(() => reason)
    const status = resolveAgy({ enabled }, check)
    expect(check).toHaveBeenCalledExactlyOnceWith(true)
    expect(status).toMatchObject({ enabled: false, isolation: 'bwrap', available: false, reason })
    expect(await currentAgy(status)).toEqual(status)
  }
})

it('retains omitted profile fields and requires a separate explicit opt-in for weaker isolation', () => {
  const check = vi.fn(() => undefined)
  for (const agy of [undefined, { model: 'legacy' }, { enabled: true }, { isolation: 'bwrap' as const }]) {
    const config = Config({ stateDir: '/fixture', agy })
    const before = JSON.stringify(config)
    const status = resolveAgy(config.agy, check)
    expect(status).toEqual({ enabled: true, activation: agy?.enabled ? 'explicit' : 'auto',
      isolation: 'bwrap', defaultIsolation: !agy?.isolation, available: false, reason: 'auth_probe_unavailable' })
    expect(JSON.stringify(config)).toBe(before)
    expect(JSON.parse(before).agy).toEqual({ timeoutMs: 900000, ...agy })
    expect(teamAgyEnabled(config.agy)).toBe(false)
  }
  expect(check.mock.calls).toEqual([[true], [true], [true], [true]])
  check.mockClear()
  for (const isolation of [undefined, 'tool-policy', 'bwrap'] as const) {
    expect(resolveAgy({ enabled: false, isolation }, check)).toMatchObject({ enabled: false, reason: 'disabled' })
  }
  expect(resolveAgy({ isolation: 'tool-policy' }, check)).toMatchObject({ enabled: false, reason: 'unconfigured' })
  expect(check).not.toHaveBeenCalled()
  const weak = Config({ stateDir: '/fixture', agy: { enabled: true, isolation: 'tool-policy' } }).agy
  expect(resolveAgy(weak, check)).toMatchObject({ enabled: true, activation: 'explicit', isolation: 'tool-policy' })
  expect(check).toHaveBeenCalledExactlyOnceWith(false)
  expect(teamAgyEnabled(weak)).toBe(false)
  expect(teamAgyEnabled({ ...weak, isolation: 'bwrap' })).toBe(true)
})

const passed = { available: true, version: '0.9.0', usernsSeccomp: 'passed' } as const

it('rejects PATH substitutes, aliases and unsafe files without running Agy', async () => {
  const home = await tempDir('fixture-private')
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  vi.stubEnv('HOME', home)
  vi.stubEnv('PATH', home)
  const binary = join(home, '.local/bin/agy')
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await writeFile(join(home, 'agy'), 'fixture', { mode: 0o700 })
  expect(agyIssue(false)).toBeUndefined()
  expect(agyIssue(true, passed)).toBe('not_found')
  await symlink(join(home, 'agy'), binary)
  expect(agyIssue(true, passed)).toBe('not_found')
  await rm(binary)
  await writeFile(binary, 'fixture')
  await chmod(binary, 0o777)
  expect(agyIssue(true, passed)).toBe('not_found')
  await chmod(binary, 0o700)
  expect(agyIssue(true, passed)).toBe('missing_runtime_dependency')
  if (hasLinuxBwrap()) {
    bridge.path = '/usr/bin/true'
    const auto = resolveAgy({})
    expect(auto).toMatchObject({ enabled: true, available: false, reason: 'auth_probe_unavailable' })
    expect(await currentAgy(auto)).toEqual(auto)
    const original = cageRuntime[0]
    try {
      cageRuntime[0] = '/fixture/missing-loader'
      for (const enabled of [undefined, true]) {
        expect(resolveAgy({ enabled })).toMatchObject({ enabled: false, reason: 'missing_runtime_dependency' })
      }
      expect(await currentAgy(auto, passed)).toMatchObject({ reason: 'missing_runtime_dependency' })
      expect(() => spawnCagedAgy()).toThrow('运行依赖')
    } finally {
      cageRuntime[0] = original
    }
    bridge.path = '/fixture/missing'
    expect(await currentAgy(auto, passed)).toMatchObject({ reason: 'missing_runtime_dependency' })
  }
})

it.runIf(hasLinuxBwrap())('auto-registers the caged guard and fails before login on incompatible ACP', async () => {
  const stateDir = await tempDir('auto-guard')
  const repo = await makeRepo(stateDir)
  let stop: (() => Promise<void>) | undefined
  onTestFinished(async () => {
    await stop?.()
    await rm(stateDir, { recursive: true, force: true })
  })
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { stop = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const bin = join(stateDir, '.local/bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'agy'), `#!/bin/sh
if [ "$HOME" != /tmp/home ]; then echo bare > '${stateDir}/unexpected'; fi
echo 'private diagnostic' >&2
exit 1
`, { mode: 0o700 })
  vi.stubEnv('HOME', stateDir)
  vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  bridge.path = '/usr/bin/true'
  const runtime = new FleetRuntime(ctx, Config({ stateDir, deliver: { enabled: false } }))
  runtime.mount()
  expect((await runtime.sandboxPolicy()).executors.agy).toMatchObject({
    enabled: true, activation: 'auto', reason: 'auth_probe_unavailable', enforcementLayer: 'outer-cage',
  })
  const result = runtime.delegate({ kind: 'agy', brief: 'fake', repo }, new AbortController().signal, 'root')
  if (!('ticketId' in result)) throw Error('Automatic registration failed')
  await vi.waitFor(() => expect(runtime.detail(result.ticketId)?.ticket.state).toBe('failed'), { timeout: 5000 })
  const detail = runtime.detail(result.ticketId)!
  expect(detail.report?.summary).toContain('ACP')
  expect(detail.report?.summary).not.toContain('private diagnostic')
  expect(detail.audit.some(row => row.action === 'sandbox_launch')).toBe(false)
  expect(existsSync(join(stateDir, 'unexpected'))).toBe(false)
}, 10000)

it('keeps health and sandbox diagnostics separate from authentication and omits private output', async () => {
  const auto = resolveAgy({}, () => undefined)
  const denied = { available: false, version: null, usernsSeccomp: 'failed', reason: 'cage_probe_failed' } as const
  const settings = { codex: 'workspace-write', sessionController: true, agy: auto } as const
  const report = await sandboxStatus(settings, async () => denied)
  expect(report.executors.agy).toMatchObject({ enabled: true, reason: 'cage_probe_failed', enforcementLayer: 'outer-cage' })
  const run = vi.fn(async (name: string) => ({ stdout: name }))
  const circuit = { agy: { open: false }, ds: { open: false }, codex: { open: false }, grok: { open: false } }
  for (const agy of [auto, resolveAgy({}, () => 'not_found'), resolveAgy({ enabled: true }, () => 'not_found'),
    report.executors.agy]) {
    const executors = await probeExecutors(run, Date.now, async () => agy)(() => true)
    expect(executors.agy).toEqual(agy)
    const health = assessHealth(0, executors, circuit, { queued: 0, oldestQueuedAt: null })
    const warn = agy.activation === 'explicit' || agy.reason === 'cage_probe_failed'
    expect(health.status).toBe(warn ? 'degraded' : 'ok')
    expect(healthIssues({ ...health, status: 'degraded' })).toEqual(warn
      ? [{ type: 'executor', kind: 'agy', reason: agy.reason }] : [])
  }
  expect(run.mock.calls.flat()).not.toContain('agy')
  expect(JSON.stringify(report)).not.toMatch(/\/|stderr|fixture-private/)
})

it('never runs the host catalog or quota CLI when host Agy is disallowed', async () => {
  const run = vi.fn(async () => { throw Error('private diagnostic') })
  const catalog = createModelCatalog({} as Context, 'test', run, false)
  await catalog.refresh('agy')
  expect(catalog.current().agy).toEqual([])
  const quota = await createQuotaService({ hostAgy: false, runAgy: run })(true, 'agy', 'wait')
  expect(quota.agy.status).toBe('unconfigured')
  expect(run).not.toHaveBeenCalled()
})

it.runIf(hasLinuxBwrap()).each([[undefined, true], [true, false]] as const)(
  'blocks pending handoffs on reload with agy=%s fallback=%s', async (enabled, fallback) => {
    const stateDir = await tempDir('auto-handoff')
    const db = new TicketStore(join(stateDir, 'fleet.sqlite'))
    let stop: (() => Promise<void>) | undefined
    onTestFinished(async () => {
      await stop?.()
      db.close()
      await rm(stateDir, { recursive: true, force: true })
    })
    const bin = join(stateDir, '.local/bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'agy'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    vi.stubEnv('HOME', stateDir)
    bridge.path = '/usr/bin/true'
    const original = db.createTicket({ id: 'pending', kind: 'codex', title: 'pending', brief: 'test',
      repo: stateDir, cwd: stateDir, branch: 'main', writeScope: 'workspace-write' })
    db.handoffRun(db.beginRun(original, 'test')!, 'test', { from: 'codex', to: 'agy', code: 'provider_unavailable' })
    const ctx = {
      agents: { list: () => [] }, on() {},
      effect: (setup: () => () => Promise<void>) => { stop = setup() },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Context
    const runtime = new FleetRuntime(ctx, Config({ stateDir, agy: { enabled }, fallback: { enabled: fallback }, deliver: { enabled: false } }))
    runtime.mount()
    expect((await runtime.sandboxPolicy()).executors.agy).toMatchObject({ enabled: true, activation: enabled ? 'explicit' : 'auto' })
    await vi.waitFor(() => expect(db.getTicket('pending')).toMatchObject({ state: 'blocked', attempts: 0 }))
    expect(db.latestReport('pending')?.summary).toContain('fallback.enabled')
  })
