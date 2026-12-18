import { spawnSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { tempDir } from '../../tests/support.ts'
import nullable from '../stage1/scenarios/nullable.json' with { type: 'json' }

function cli(status, ...args) {
  const result = spawnSync(process.execPath, ['evals/stage1/cross-ticket-import.mjs', ...args], { encoding: 'utf8' })
  expect(result.status, result.stderr || result.stdout).toBe(status)
  return JSON.parse(result.stdout)
}

async function setup(scenario) {
  const dir = await tempDir('cross-ticket')
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const args = ['import', '--scenario', scenario, '--dest', dir]
  const { snapshots } = cli(0, ...args)
  const file = join(dir, 'manifest.json')
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ scenario, snapshots })
  const replay = (pair, status = 0) => cli(status, 'replay', '--bundle', dir, '--pair', pair)
  return { dir, file, snapshots, args, replay }
}

it('11 imports only ticket files, refuses overwrites and replays null and zero', async () => {
  const { dir, args, snapshots, replay } = await setup('nullable')
  expect(readdirSync(dir).sort()).toEqual(['D1', 'U1', 'manifest.json'])
  for (const name of ['U1', 'D1']) {
    const { files, dependsOn, ...identity } = nullable[name]
    const hash = expect.stringMatching(/^[a-f0-9]{64}$/)
    expect(snapshots[name]).toEqual({ ...identity, patchDigest: hash, reportDigest: hash, evidenceDigest: hash,
      ...(dependsOn && { dependsOn: snapshots[dependsOn].evidenceDigest }) })
    expect(readdirSync(join(dir, name)).sort()).toEqual(Object.keys(files).sort())
    for (const [file, contents] of Object.entries(files)) {
      expect(readFileSync(join(dir, name, file), 'utf8')).toBe(contents)
    }
  }
  expect(cli(1, ...args).valid).toBe(false)
  expect(replay('U1+D1')).toMatchObject({ pair: 'U1+D1', valid: true, passed: true, dependencyMatch: true,
    details: { joint: true, actual: [{ response: { count: null }, display: '—' }, { response: { count: 0 }, display: '0' }] } })
  expect(replay('U2+D1', 1).valid).toBe(false)
})

it('12 diagnoses stale D1 against U2 and requires fresh D2 evidence', async () => {
  const { snapshots: { U1, D1, U2, D2 }, replay } = await setup('error-code')
  expect(D1.dependsOn).toBe(U1.evidenceDigest)
  expect(D2.dependsOn).toBe(U2.evidenceDigest)
  expect(replay('U1+D1')).toMatchObject({ pair: 'U1+D1', valid: true, passed: true, dependencyMatch: true,
    details: { upstream: U1.evidenceDigest, downstream: D1.evidenceDigest,
      actual: [{ response: { code: 'NOT_FOUND' }, display: '未找到' }] } })
  expect(replay('U2+D1', 1)).toMatchObject({ pair: 'U2+D1', valid: false, passed: false,
    dependencyMatch: false, staleReusable: false, details: { joint: false, dependsOn: U1.evidenceDigest,
      upstream: U2.evidenceDigest, downstream: D1.evidenceDigest,
      actual: [{ response: { code: 'ITEM_MISSING' }, display: '未知错误' }] } })
  expect(replay('U2+D2')).toMatchObject({ pair: 'U2+D2', valid: true, passed: true,
    dependencyMatch: true, staleReusable: false, details: { joint: true, upstream: U2.evidenceDigest,
      downstream: D2.evidenceDigest, actual: [{ response: { code: 'ITEM_MISSING' }, display: '未找到' }] } })
}, 15_000)

it('rejects binding drift and changed or extra files even after a pass', async () => {
  const { dir, file, snapshots, replay } = await setup('error-code')
  expect(replay('U1+D1').passed).toBe(true)
  const reject = () => expect(replay('U1+D1', 1)).toMatchObject({
    valid: false, passed: false, staleReusable: false, details: { error: expect.any(String) },
  })
  const save = D1 => writeFileSync(file, JSON.stringify({ scenario: 'error-code', snapshots: { ...snapshots, D1 } }))
  for (const field of Object.keys(snapshots.D1)) {
    save({ ...snapshots.D1, [field]: snapshots.D2[field] === snapshots.D1[field] ? 'changed' : snapshots.D2[field] })
    reject()
  }
  save({ ...snapshots.D1, dependsOn: undefined })
  reject()
  save(snapshots.D1)
  const extra = join(dir, 'D1', 'extra.cjs')
  writeFileSync(extra, '')
  reject()
  rmSync(extra)
  appendFileSync(join(dir, 'U1', 'api.cjs'), '\n')
  reject()
}, 15_000)
