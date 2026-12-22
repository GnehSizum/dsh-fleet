import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { cageArgs, hasAgyCage, spawnCagedAgy, worktreeGuard } from '../src/app/agy-cage.ts'
import { LinuxBwrapCage } from '../src/app/linux-bwrap.ts'
import { agySandbox, planCliSandbox, planSandbox, type RuntimeSandboxAdapter } from '../src/app/sandbox.ts'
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
