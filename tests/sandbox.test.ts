import { resolveAgy } from '../src/app/agy-availability.ts'
import { globSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { agyCage, cageArgs, hasAgyCage, spawnCagedAgy, worktreeGuard } from '../src/app/agy-cage.ts'
import { bwrapPreflight, bwrapProfile, LinuxBwrapCage } from '../src/app/linux-bwrap.ts'
import { agySandbox, cliProfile, planCliSandbox, planSandbox, sandboxLaunchSchema, type RuntimeSandboxAdapter } from '../src/app/sandbox.ts'
import { sandboxStatus } from '../src/app/sandbox-status.ts'
import { tempDir } from './support.ts'

const policy = { fsMode: 'workspace-write', requiredTier: 'os-enforced-fs' } as const
const native: RuntimeSandboxAdapter = {
  runtime: 'grok',
  probeNativeCapabilities: () => ({
    tier: 'os-enforced-fs', enforcementLayer: 'native', evidence: 'cli-args',
    capabilities: { fsMode: 'workspace-write', tempDirPolicy: 'runtime', gitMetadataPolicy: 'unverified' },
  }),
  buildNativeSpawnSpec: () => ['--sandbox', 'workspace'],
}

it('prefers sufficient native isolation without probing or constructing an outer cage', () => {
  const outer = { probeCapabilities: vi.fn(), buildCageArgs: vi.fn() }
  expect(planSandbox(policy, native, outer).args).toEqual(['--sandbox', 'workspace'])
  expect(outer.probeCapabilities).not.toHaveBeenCalled()
  expect(outer.buildCageArgs).not.toHaveBeenCalled()
})

it('refuses insufficient isolation by default and only relaxes tier on explicit opt-in', () => {
  expect(() => planSandbox(policy, agySandbox)).toThrow(/tier/)
  const relaxed = { ...policy, allowDegraded: true }
  expect(planSandbox(relaxed, agySandbox)).toMatchObject({
    args: ['acp'], receipt: { tier: 'tool-policy', degraded: true },
  })
  expect(planSandbox({ ...policy, requiredTier: 'tool-policy' }, agySandbox).receipt.degraded).toBe(false)
  expect(() => planSandbox({ ...relaxed, fsMode: 'read-only' }, agySandbox)).toThrow(/capabilities/)
  expect(() => planSandbox({ ...relaxed, gitMetadataPolicy: 'protected' }, native)).toThrow(/capabilities/)
  expect(() => planSandbox({ ...relaxed, tempDirPolicy: 'private' }, native)).toThrow(/capabilities/)
})

it('chooses an outer cage for a tool-only runtime and rejects an insufficient provider', () => {
  const outer = {
    probeCapabilities: () => ({
      ...native.probeNativeCapabilities(), enforcementLayer: 'outer-cage' as const, evidence: 'bwrap-args' as const,
    }),
    buildCageArgs: () => ['--unshare-all'],
  }
  expect(planSandbox(policy, agySandbox, outer)).toMatchObject({
    args: ['--unshare-all'], receipt: { runtime: 'agy', enforcementLayer: 'outer-cage', degraded: false },
  })
  expect(() => planSandbox({ ...policy, gitMetadataPolicy: 'protected' }, agySandbox, outer)).toThrow(/capabilities/)
})

it.runIf(hasAgyCage())('refuses dispatch if user namespaces fail during the caged probe', async () => {
  const dir = await tempDir('denied-userns')
  const spawn = vi.spyOn(LinuxBwrapCage.prototype, 'spawn').mockImplementation(() => {
    throw Error('unshare: Operation not permitted')
  })
  try {
    await mkdir(join(dir, '.local/bin'), { recursive: true })
    await writeFile(join(dir, '.local/bin/agy'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    vi.stubEnv('HOME', dir)
    expect(await worktreeGuard().ensure()).toMatchObject({ ok: false, code: 'nested_guard_unavailable' })
    expect(spawn).toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
    spawn.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it('fails before preparing OAuth when bwrap is unavailable', () => {
  const probe = vi.spyOn(LinuxBwrapCage.prototype, 'probeCapabilities').mockReturnValue(undefined)
  const provider = vi.fn()
  try {
    expect(() => spawnCagedAgy(provider)).toThrow(/capabilities/)
    expect(provider).not.toHaveBeenCalled()
  } finally {
    probe.mockRestore()
  }
})

it('keeps probe, linked tree and empty review mount layouts separate', () => {
  const probe = cageArgs(undefined, ['--version'])
  expect(probe).not.toContain('--share-net')
  expect(probe).not.toContain('--bind-fd')
  expect(probe.slice(-3)).toEqual(['--', '/agy', '--version'])
  const args = cageArgs('/work/ticket').join(' ')
  expect(args).toContain('--share-net --cap-drop ALL')
  expect(args).toContain('--ro-bind /bin/bash /bin/bash --ro-bind /usr/bin/env /usr/bin/env')
  expect(args).toContain('--ro-bind-fd 8 /tools/node --ro-bind-fd 9 /tools/npm-lib --symlink /tools/npm-lib/bin/npm-cli.js /tools/npm')
  expect(args).toContain('--setenv PATH /tools:/usr/bin:/bin')
  expect(args).not.toContain(process.execPath)
  for (const layout of [probe, cageArgs(), agyCage('/probe/wt', undefined, 'canary').buildCageArgs()]) {
    expect(layout.join(' ')).not.toMatch(/\/tools\/|\/bin\/bash|\/usr\/bin\/env|npm_config/)
    expect(layout.slice(layout.indexOf('--seccomp'), layout.indexOf('--chdir'))).toEqual(['--seccomp', '3'])
  }
  expect(args).toContain('--bind-fd 6 /work/ticket --ro-bind-fd 7 /work/ticket/.git --remount-ro /')
  expect(args).toContain('--seccomp 3 --chdir /work/ticket -- /agy acp')
  expect(cageArgs()).not.toContain('/bin/sh')
})

it('maps native profiles to the exact sandbox flags including resume and auto-review', () => {
  expect(planCliSandbox('workspace-write', { runtime: 'codex', mode: 'auto-review' }).args).toEqual(['--approve-for-me'])
  expect(planCliSandbox('read-only', { runtime: 'codex', mode: 'auto-review' }).args).toEqual(['-s', 'read-only'])
  expect(planCliSandbox('workspace-write', { runtime: 'codex', mode: 'resume' }).args)
    .toEqual(['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"'])
  expect(planCliSandbox('read-only', { runtime: 'grok' }).args).toEqual(['--sandbox', 'read-only'])
})

it('keeps lab modules out of production imports and re-exports, including the planner and plugin entry', () => {
  const lab = /\/(?:linux-egress|egress-policy|egress-dns)\b/
  const sources = globSync('src/**/*.{ts,tsx}').map(path => path.replaceAll('\\', '/'))
  expect(sources).toEqual(expect.arrayContaining(['src/index.ts', 'src/app/sandbox.ts']))
  for (const file of sources) {
    if (!lab.test(file)) expect(readFileSync(file, 'utf8'), file).not.toMatch(lab)
  }
})

it('rejects unsupported network and credential requirements on every production launch profile', () => {
  const build = vi.fn(() => ['unexpected'])
  for (const fsMode of ['workspace-write', 'read-only'] as const) {
    const outer = {
      probeCapabilities: () => bwrapProfile(fsMode === 'read-only' ? 'empty' : 'worktree'),
      buildCageArgs: build,
    }
    for (const extra of [{ networkPolicy: 'restricted' }, { networkPolicy: 'offline' },
      { credentialPolicy: 'proxy' }, { credentialPolicy: 'none' }] as const) {
      for (const allowDegraded of [false, true]) {
        const strict = { ...policy, fsMode, ...extra, allowDegraded }
        expect(() => planSandbox(strict, { ...agySandbox, buildNativeSpawnSpec: build }, outer))
          .toThrow('Sandbox capabilities unavailable')
        for (const runtime of ['codex', 'grok'] as const) {
          const cli = { runtime, probeNativeCapabilities: () => cliProfile(fsMode), buildNativeSpawnSpec: build }
          expect(() => planSandbox(strict, cli)).toThrow('Sandbox capabilities unavailable')
        }
      }
    }
  }
  expect(build).not.toHaveBeenCalled()
})

it('requires explicit network, credential and path matches even when tier relaxation is enabled', () => {
  const outer = { probeCapabilities: () => bwrapProfile('worktree'), buildCageArgs: () => ['caged'] }
  const requirements = {
    ...policy, networkPolicy: 'unrestricted', credentialPolicy: 'oauth-copy', pathPolicy: 'worktree',
  } as const
  expect(planSandbox(requirements, agySandbox, outer)).toMatchObject({
    args: ['caged'], receipt: { enforcementLayer: 'outer-cage', degraded: false,
      capabilities: { networkPolicy: 'unrestricted', credentialPolicy: 'oauth-copy' } },
  })
  for (const extra of [{ networkPolicy: 'restricted' }, { credentialPolicy: 'proxy' }, { pathPolicy: 'empty' }] as const) {
    for (const allowDegraded of [false, true]) {
      const strict = { ...policy, ...extra, allowDegraded }
      expect(() => planSandbox(strict, agySandbox, outer)).toThrow(/capabilities/)
      expect(() => planSandbox(strict, native)).toThrow(/capabilities/)
    }
  }
  expect(planSandbox({ ...policy, credentialPolicy: 'runtime-store', allowDegraded: true }, agySandbox)
    .receipt.degraded).toBe(true)
  expect(bwrapProfile('probe').capabilities).toMatchObject({ networkPolicy: 'offline', credentialPolicy: 'none' })
  expect(bwrapProfile('empty').capabilities).toMatchObject({
    pathPolicy: 'empty', fsMode: 'read-only', networkPolicy: 'unrestricted', credentialPolicy: 'oauth-copy',
  })
})

it('reads original v1 without inventing missing dimensions and filters untrusted additions', () => {
  const receipt = planSandbox(policy, native).receipt
  const legacy = { schemaVersion: 1, runId: 'run', receipt }
  expect(sandboxLaunchSchema.parse(legacy)).toEqual(legacy)
  expect(sandboxLaunchSchema.parse(legacy).receipt.capabilities).not.toHaveProperty('networkPolicy')
  const current = { ...legacy, receipt: {
    ...receipt, ...bwrapProfile('worktree'), runtime: 'agy', version: '/private/banner', env: 'private',
  } }
  const parsed = sandboxLaunchSchema.parse(current)
  expect(parsed.receipt.capabilities).toEqual(bwrapProfile('worktree').capabilities)
  expect(JSON.stringify(parsed)).not.toContain('private/banner')
  expect(parsed.receipt).not.toHaveProperty('env')
  const capabilities = { ...receipt.capabilities, credentialPolicy: '/private/secret' }
  expect(sandboxLaunchSchema.safeParse({ ...legacy, receipt: { ...receipt, capabilities } }).success).toBe(false)
})

it.runIf(process.platform === 'linux')('keeps approval flags independent of sandbox tier and capability claims', () => {
  const explicit = planCliSandbox('workspace-write', { runtime: 'codex', mode: 'explicit' })
  for (const mode of ['auto-review', 'resume'] as const) {
    const plan = planCliSandbox('workspace-write', { runtime: 'codex', mode })
    expect(plan.args).not.toEqual(explicit.args)
    expect(plan.receipt).toEqual(explicit.receipt)
  }
  expect(explicit.receipt).toMatchObject({
    tier: 'os-enforced-fs', degraded: false,
    capabilities: { networkPolicy: 'unverified', credentialPolicy: 'runtime-store', pathPolicy: 'runtime' },
  })
})

it('bounds preflight output to version and diagnostic codes and uses an offline filtered probe', async () => {
  const run = vi.fn(async (_args: string[], _filter?: Buffer) => 'bubblewrap 0.9.0\n')
  for (const reason of ['unsupported_platform', 'bwrap_unavailable'] as const) {
    expect(await bwrapPreflight(() => reason, run)).toMatchObject({ available: false, reason })
  }
  expect(run).not.toHaveBeenCalled()
  const ok = () => undefined
  expect(await bwrapPreflight(ok, run)).toEqual({ available: true, version: '0.9.0', usernsSeccomp: 'passed' })
  expect(run.mock.calls[0][0]).toEqual(['--version'])
  const [args, filter] = run.mock.calls[1]
  expect(args).toEqual(expect.arrayContaining(['--unshare-all', '--unshare-user', '--seccomp', '/true']))
  expect(args).not.toContain('--share-net')
  expect(filter?.length).toBeGreaterThan(0)
  run.mockRejectedValueOnce(Error('/private/path'))
  expect(await bwrapPreflight(ok, run)).toEqual({
    available: false, reason: 'version_probe_failed', version: null, usernsSeccomp: 'not-run',
  })
  run.mockResolvedValueOnce('bubblewrap 0.9.0 /private/path').mockRejectedValueOnce(Error('/private/path'))
  expect(await bwrapPreflight(ok, run)).toEqual({
    available: false, reason: 'cage_probe_failed', version: null, usernsSeccomp: 'failed',
  })
})

it('reports disabled, tool-only and unavailable caged plans without leaking paths or downgrading', async () => {
  const settings = { codex: 'read-only', agy: resolveAgy({ enabled: false }), sessionController: false } as const
  const missing = () => bwrapPreflight(() => 'bwrap_unavailable')
  vi.stubEnv('PATH', '/private/missing')
  vi.stubEnv('HOME', '/private/home')
  try {
    const defaults = await sandboxStatus(settings, missing)
    expect(defaults.executors).toMatchObject({
      codex: { available: false, capabilities: { fsMode: 'read-only', networkPolicy: 'unverified', credentialPolicy: 'runtime-store' } },
      grok: { enforcementLayer: 'native', capabilities: { fsMode: 'workspace-write', networkPolicy: 'unverified', credentialPolicy: 'runtime-store' } },
      agy: { available: false, reason: 'disabled' },
      ds: { tier: 'tool-policy', reason: 'session_controller_missing' },
    })
    const enabled = { ...settings, agy: resolveAgy({ enabled: true, isolation: 'tool-policy' }), sessionController: true }
    const tool = await sandboxStatus(enabled, missing)
    expect(tool.executors.agy).toMatchObject({
      tier: 'tool-policy', reason: 'not_found', degraded: false,
      capabilities: { networkPolicy: 'unverified', credentialPolicy: 'runtime-store' },
    })
    expect(tool.executors.ds.available).toBe(true)
    const caged = await sandboxStatus({ ...enabled, agy: resolveAgy({ enabled: true }, () => undefined) }, missing)
    expect(caged.executors.agy).toMatchObject({
      available: false, reason: 'bwrap_unavailable', enforcementLayer: 'outer-cage', degraded: false,
      capabilities: { ...bwrapProfile('worktree').capabilities, networkPolicy: 'unrestricted', credentialPolicy: 'oauth-copy' },
    })
    expect(JSON.stringify([defaults, tool, caged])).not.toContain('/private/')
  } finally {
    vi.unstubAllEnvs()
  }
})
