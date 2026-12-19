import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { checkCage } from '../scripts/check-agy-cage.mjs'
import { roomAdapter } from '../scripts/discussion-room-adapters.mjs'

let home, binary, adc, wrapper
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agy-probe-'))
  mkdirSync(join(home, '.local/bin'), { recursive: true })
  mkdirSync(join(home, '.config/dsh-fleet'), { recursive: true })
  binary = join(home, '.local/bin/agy')
  adc = join(home, '.config/dsh-fleet/agy-verifier-adc.json')
  wrapper = join(home, 'bwrap')
  writeFileSync(binary, 'fake', { mode: 0o700 })
  writeFileSync(adc, 'fixture', { mode: 0o400 })
  writeFileSync(wrapper, `#!${process.execPath}
const args = process.argv.slice(2)
require("node:net").Socket({ fd: 3, readable: true, writable: false }).resume()
if (args.includes('--share-net') || args.includes('/adc.json') || process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    !args.includes('--unshare-all') || !args.includes('--seccomp') || !args.includes('--ro-bind-fd') ||
    args.at(-1) !== '--help' || !['acp', '/agy'].includes(args.at(-2))) process.exit(1)
console.error('help fixture')
`, { mode: 0o700 })
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

it('probes both commands offline without mounting ADC or forwarding diagnostics', async () => {
  const report = await checkCage({ home, wrapper })
  expect(report.ready).toBe(true)
  expect(report.probes.map(p => p.command)).toEqual(['agy --help', 'agy acp --help'])
  expect(JSON.stringify(report)).not.toContain('fixture')
})

it.each(['missing', 'mode', 'linked', 'empty', 'large', 'binary', 'bwrap'])('refuses %s before ACP', async kind => {
  if (kind === 'missing') rmSync(adc)
  if (kind === 'mode') chmodSync(adc, 0o644)
  if (kind === 'linked') linkSync(adc, join(home, 'alias'))
  if (kind === 'empty' || kind === 'large') {
    chmodSync(adc, 0o600)
    truncateSync(adc, kind === 'empty' ? 0 : 1048577)
  }
  if (kind === 'binary') rmSync(binary)
  if (kind === 'bwrap') rmSync(wrapper)
  const cage = { home, wrapper }
  expect(await checkCage(cage)).toMatchObject({ ready: false, issues: [['binary', 'bwrap'].includes(kind) ? kind : 'adc'] })
  expect(() => roomAdapter('agy', undefined, { cage })).toThrow('Agy unavailable')
})
