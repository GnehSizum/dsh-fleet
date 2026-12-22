import { spawnSync } from 'node:child_process'
import { privateHome, readOAuth } from '../src/app/agy-oauth.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { checkCage, spawnRoomAgy } from '../scripts/check-agy-cage.mjs'
import { roomAdapter } from '../scripts/discussion-room-adapters.mjs'

vi.mock('node:child_process', async original => ({ ...await original(), spawnSync: vi.fn() }))

vi.mock('node:fs', async original => {
  const fs = await original()
  return { ...fs, mkdtempSync: vi.fn(fs.mkdtempSync) }
})

let home, binary, wrapper
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agy-probe-'))
  mkdirSync(join(home, '.local/bin'), { recursive: true })
  binary = join(home, '.local/bin/agy')
  wrapper = join(home, 'bwrap')
  writeFileSync(binary, 'fake', { mode: 0o700 })
  writeFileSync(wrapper, `#!${process.execPath}
const args = process.argv.slice(2)
require("node:net").Socket({ fd: 3, readable: true, writable: false }).resume()
if (args.includes('--bind-fd') || args.includes('--share-net') || args.includes('/adc.json') || process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    !args.includes('--unshare-all') || !args.includes('--seccomp') || !args.includes('--ro-bind-fd') ||
    args.at(-1) !== '--help' || !['acp', '/agy'].includes(args.at(-2))) process.exit(1)
console.error('help fixture')
`, { mode: 0o700 })
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

it('probes both commands offline without mounting ADC or forwarding diagnostics', async () => {
  const report = await checkCage({ home, wrapper, provider: () => Buffer.from('fixture') })
  expect(report).toMatchObject({ ready: true, present: true })
  expect(report.probes.map(p => p.command)).toEqual(['agy --help', 'agy acp --help'])
  expect(JSON.stringify(report)).not.toContain('fixture')
})

it.each(['missing', 'empty', 'large', 'failure', 'timeout'])('rejects %s OAuth without diagnostics', async kind => {
  const provider = () => {
    if (kind === 'missing') return undefined
    if (kind === 'empty') return Buffer.from('  \n')
    if (kind === 'large') return Buffer.alloc(65537, 65)
    throw Error(kind + ' fixture')
  }
  const cage = { home, wrapper, provider }
  const report = await checkCage(cage)
  expect(report).toMatchObject({ ready: false, present: false, issues: ['oauth'] })
  expect(report.probes.map(p => p.ok)).toEqual([true, true])
  expect(JSON.stringify(report)).not.toContain('fixture')
  expect(() => spawnRoomAgy(cage)).toThrow(/^Agy 个人 OAuth 不可用，请先 agy login$/)
})

it.each(['binary', 'bwrap'])('refuses missing %s before ACP', async kind => {
  if (kind === 'binary') rmSync(binary)
  if (kind === 'bwrap') rmSync(wrapper)
  const cage = { home, wrapper, provider: () => Buffer.from('fixture') }
  expect(await checkCage(cage)).toMatchObject({ ready: false, issues: [kind] })
  expect(() => roomAdapter('agy', undefined, { cage })).toThrow('Agy unavailable')
})

it('limits the fixed host lookup and discards partial output on timeout', () => {
  const stdout = Buffer.from('fixture')
  spawnSync.mockReturnValueOnce({ error: Error('fixture'), status: null, stdout })
  expect(() => readOAuth()).toThrow(/^Agy 个人 OAuth 不可用，请先 agy login$/)
  expect(stdout.every(byte => byte === 0)).toBe(true)
  const [file, args, options] = spawnSync.mock.calls[0]
  expect(file).toBe('/usr/bin/secret-tool')
  expect(args).toEqual(['lookup', 'service', 'gemini', 'username', 'antigravity'])
  expect(Object.keys(options.env).sort()).toEqual(['DBUS_SESSION_BUS_ADDRESS', 'HOME', 'PATH', 'XDG_RUNTIME_DIR'])
  expect(options.shell).toBeFalsy()
  expect(options).toMatchObject({ timeout: 3000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'ignore'] })
})

it('clears the provider buffer and hides paths even if the host cannot create HOME', () => {
  const bytes = Buffer.from('synthetic')
  mkdtempSync.mockImplementationOnce(() => { throw Error('/private/diagnostic') })
  expect(() => privateHome(() => bytes)).toThrow(/^Agy 临时 HOME 创建失败$/)
  expect(bytes.every(byte => byte === 0)).toBe(true)
})
