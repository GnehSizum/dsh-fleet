import { mkdir, rm, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AgyCapabilityGuard, CodexCapabilityGuard, probeAgyGuard, probeCodexGuard } from '../src/executors/guard.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import type { AgentEvent, StartSpec } from '../src/executors/adapter.ts'
import { tempDir } from './support.ts'

let dir: string | undefined
afterEach(async () => {
  vi.unstubAllEnvs()
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

function spec(cwd: string): StartSpec {
  return { ticketId: 'guard', mode: 'implement', cwd, prompt: 'report', sandbox: 'workspace-write',
    timeoutMs: 1_000, signal: new AbortController().signal, onEvent: () => {} }
}

it('probes Codex version/features and returns disable flags for every multi_agent feature', async () => {
  dir = await tempDir('guard-probe')
  await writeFile(join(dir, 'codex'), `#!${process.execPath}
    import fs from 'node:fs'
    const argv = process.argv.slice(2)
    if (argv[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0) }
    if (argv[0] === 'features' && argv[1] === 'list') {
      console.log('multi_agent deprecated true')
      console.log('multi_agent_v2 stable false')
      process.exit(0)
    }
    fs.writeFileSync(${JSON.stringify(join(dir, 'exec-ran'))}, 'yes')
    process.exit(3)
  `, { mode: 0o700 })
  const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` }
  expect(await probeCodexGuard(env)).toEqual({
    ok: true, version: 'codex-cli 9.9.9',
    features: ['multi_agent', 'multi_agent_v2'],
    disableArgs: ['--disable', 'multi_agent', '--disable', 'multi_agent_v2'],
  })
})

it('fails closed when the feature list cannot confirm multi_agent can be disabled', async () => {
  dir = await tempDir('guard-missing')
  await writeFile(join(dir, 'codex'), `#!${process.execPath}
    const argv = process.argv.slice(2)
    if (argv[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0) }
    if (argv[0] === 'features' && argv[1] === 'list') {
      console.log('tui_multi_backend stable true')
      process.exit(0)
    }
    process.exit(3)
  `, { mode: 0o700 })
  const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` }
  const result = await probeCodexGuard(env)
  expect(result).toMatchObject({ ok: false, code: 'nested_guard_unavailable' })
  expect(result.ok === false && result.message).toContain('multi_agent')
})

it('caches capability results until the version/config fingerprint changes', async () => {
  let key = 'v1'
  let probes = 0
  const guard = new CodexCapabilityGuard({}, async () => {
    probes++
    return { ok: true, version: `v${probes}`, features: ['multi_agent'],
      disableArgs: ['--disable', 'multi_agent'] }
  }, async () => key)
  expect(await guard.ensure()).toMatchObject({ ok: true, version: 'v1' })
  expect(await guard.ensure()).toMatchObject({ ok: true, version: 'v1' })
  expect(probes).toBe(1)
  key = 'v2'
  expect(await guard.ensure()).toMatchObject({ ok: true, version: 'v2' })
  expect(probes).toBe(2)
})

it('blocks Codex dispatch without starting exec when capability probing fails', async () => {
  dir = await tempDir('guard-adapter')
  const marker = join(dir, 'exec-ran')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'codex'), `#!${process.execPath}
    import fs from 'node:fs'
    const argv = process.argv.slice(2)
    if (argv[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0) }
    if (argv[0] === 'features' && argv[1] === 'list') {
      console.log('tui_multi_backend stable true')
      process.exit(0)
    }
    fs.writeFileSync(${JSON.stringify(marker)}, 'yes')
    process.exit(3)
  `, { mode: 0o700 })
  vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`)
  const events: AgentEvent[] = []
  const handle = await new CodexAdapter(join(dir, 'runs')).start({ ...spec(dir), onEvent: (event) => events.push(event) })
  expect(await handle.done).toMatchObject({ ok: false, error: {
    code: 'nested_guard_unavailable', category: 'config', retryable: false,
  } })
  expect(await import('node:fs/promises').then(({ access }) => access(marker).then(() => true, () => false))).toBe(false)
  expect(events).toEqual([])
})

it('probes Antigravity version and ACP help, failing closed when stdio capability is missing', async () => {
  dir = await tempDir('guard-agy')
  const script = (help: string) => `#!${process.execPath}
    const argv = process.argv.slice(2)
    if (argv[0] === '--version') { console.log('1.5.31'); process.exit(0) }
    if (argv[0] === 'acp' && argv[1] === '--help') { console.error(${JSON.stringify(help)}); process.exit(0) }
    process.exit(3)
  `
  await writeFile(join(dir, 'agy'), script('--stdio'), { mode: 0o700 })
  const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` }
  expect(await probeAgyGuard(env)).toEqual({ ok: true, version: '1.5.31' })
  await writeFile(join(dir, 'agy'), script('usage: agy acp'), { mode: 0o700 })
  expect(await probeAgyGuard(env)).toMatchObject({ ok: false, code: 'nested_guard_unavailable' })
  const failed = await probeAgyGuard(env, async () => { throw Error('/private/path stderr') })
  expect(JSON.stringify(failed)).not.toMatch(/private|stderr/)
})

it('caches Antigravity capability results until the fingerprint changes', async () => {
  let key = 'a'
  let probes = 0
  const guard = new AgyCapabilityGuard({}, async () => {
    probes++
    return { ok: true, version: `v${probes}` }
  }, async () => key)
  expect(await guard.ensure()).toEqual({ ok: true, version: 'v1' })
  expect(await guard.ensure()).toEqual({ ok: true, version: 'v1' })
  expect(probes).toBe(1)
  key = 'b'
  expect(await guard.ensure()).toEqual({ ok: true, version: 'v2' })
  expect(probes).toBe(2)
})
