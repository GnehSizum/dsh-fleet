import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { tempDir } from '../../tests/support.ts'
import { approve, main as sign } from '../../scripts/approve-m6-pilot.mjs'
import { command, git, readJson, repo, sha } from '../stage1/formal/m25-environment.mjs'
import { validateApproval } from '../m6/m6-pilot-approval.mjs'
import { contractProbe } from '../m6/m6-pilot.mjs'
import { main, publish, reserve } from '../m6/m6-pilot-runner.mjs'
import { prepare } from '../m6/m6-pilot-host.mjs'

// Keep the simulated checkout and external output inside disposable test storage.
vi.mock('../stage1/formal/m25-environment.mjs', async original => ({
  ...await original(), repo: import.meta.dirname, command: vi.fn(assertOffline), git: vi.fn(assertOffline),
}))
function assertOffline() { throw new Error('Unexpected host process') }

let root, out, request
beforeEach(async () => {
  root = await tempDir('m6-approval')
  out = join(root, 'pilot')
  request = { out, approvedBy: 'tester', reason: 'offline' }
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  expect(command).not.toHaveBeenCalled()
  expect(git).not.toHaveBeenCalled()
})

it('issues one private approval without creating output or overwriting a previous approval', () => {
  const args = ['--out', out, '--approved-by', 'tester', '--reason', 'offline', '--ttl-ms', '60000']
  for (const extra of [['--out', out], ['--slot', 'single']]) expect(() => sign([...args, ...extra])).toThrow()
  for (const ttl of ['0', '-1', '1.5', '1e5']) expect(() => sign([...args.slice(0, -1), ttl])).toThrow()
  const { path, ...metadata } = sign(args)
  expect(lstatSync(path).mode & 0o777).toBe(0o600)
  expect(metadata.fileHash).toBe(sha(readFileSync(path)))
  expect(metadata.expiresAt - metadata.approvedAt).toBe(60000)
  expect(() => approve(request)).toThrow()
  expect(validateApproval(path, out)).toEqual(metadata)
  expect(existsSync(out)).toBe(false)
})

it('rejects unsafe output, aliases, historical files and nonprivate directories', () => {
  for (const path of ['relative', repo, join(repo, 'out'), root + '/./pilot']) {
    expect(() => approve({ ...request, out: path })).toThrow()
  }
  const alias = join(root, 'alias')
  symlinkSync(root, alias)
  for (const path of [alias, join(alias, 'pilot')]) expect(() => approve({ ...request, out: path })).toThrow()
  mkdirSync(out, { mode: 0o700 })
  chmodSync(out, 0o755)
  expect(() => approve(request)).toThrow()
  chmodSync(out, 0o700)
  writeFileSync(join(out, 'batch.json'), '{"batchId":"M5"}')
  expect(() => approve(request)).toThrow()
})

it('rejects noncanonical bytes and schema changes even with a recomputed digest', () => {
  const { path } = approve(request)
  const original = readJson(path)
  const reject = bytes => {
    const changed = join(dirname(path), sha(bytes) + '.json')
    writeFileSync(changed, bytes, { mode: 0o600 })
    expect(() => validateApproval(changed, out)).toThrow()
  }
  for (const mutate of [
    x => x.version++, x => x.batchId = 'M5', x => x.protocolHash = '0'.repeat(64), x => x.subject = 'a'.repeat(40),
    x => x.order.reverse(), x => x.batch.tokens++, x => x.perRun.elapsedMs++, x => x.worker.model = 'other',
    x => x.verifier.preset = 'other', x => x.root.effort = 'low', x => x.extra = true, x => x.outputDir += 'x',
    x => x.reason = ' ', x => delete x.approvedBy, x => x.approvedAt = Date.now() + 30000,
    x => x.approvedAt -= 0.5, x => x.expiresAt = x.approvedAt, x => x.expiresAt = Date.now() - 1,
  ]) {
    const data = structuredClone(original)
    mutate(data)
    reject(JSON.stringify(data) + '\n')
  }
  reject(JSON.stringify(original))
  reject(' '.repeat(65537))
  writeFileSync(path, JSON.stringify({ ...original, reason: 'changed' }) + '\n')
  expect(() => validateApproval(path, out)).toThrow()
})

it('rejects missing, relative, linked and permissive approval files', () => {
  const { path } = approve(request)
  const check = () => validateApproval(path, out)
  expect(() => validateApproval('relative', out)).toThrow()
  chmodSync(path, 0o640)
  expect(check).toThrow()
  chmodSync(path, 0o600)
  const copy = join(root, 'copy')
  linkSync(path, copy)
  expect(check).toThrow()
  rmSync(path)
  expect(check).toThrow()
  symlinkSync(copy, path)
  expect(check).toThrow()
})

it('refuses invalid runner and host calls before any reservation or process', async () => {
  const { path } = approve(request)
  const approval = ['--approval', path]
  const output = ['--out', out]
  const slot = ['--slot', 'single']
  for (const args of [
    [...slot, ...output], ['--preflight', ...approval], ['--report', ...output, ...approval],
    [...slot, ...output, ...approval, ...approval], ['--slot', 'dual', ...output, ...approval],
    ['--slot', 'unknown', ...output, ...approval], [...slot, '--out', out + '2', ...approval],
    [...slot, ...output, '--approval', path + 'x'],
  ]) await expect(main(args)).rejects.toThrow()
  await expect(prepare(out, 'single')).rejects.toThrow()
  expect(existsSync(out)).toBe(false)
})

it('binds subsequent slots to the first approval and prevents replay after moving output', () => {
  mkdirSync(out, { mode: 0o700 })
  const { path, ...metadata } = approve(request)
  const { slot } = reserve(out, 'single', path)
  expect(readJson(join(out, 'batch.json')).approval).toEqual(metadata)
  expect(() => reserve(out, 'single', path)).toThrow()
  publish(out, { ...contractProbe('single'), ...slot, deviations: [], budgetDebited: 3 })
  const bytes = JSON.stringify({ ...readJson(path), approvedBy: 'replacement' }) + '\n'
  const other = join(dirname(path), sha(bytes) + '.json')
  writeFileSync(other, bytes, { mode: 0o600 })
  expect(() => reserve(out, 'serial', other)).toThrow()
  expect(reserve(out, 'serial', path).slot.seq).toBe(2)
  renameSync(out, out + '-old')
  expect(() => reserve(out, 'single', path)).toThrow()
})

it('exits with a CLI refusal for a missing approval file', () => {
  const runner = join(import.meta.dirname, '../m6/m6-pilot-runner.mjs')
  const result = spawnSync(process.execPath, ['--import', './tests/support/register-ts.mjs', runner,
    '--slot', 'single', '--out', out, '--approval', join(root, 'missing')], { env: {}, encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('M6 runner refused')
  expect(existsSync(out)).toBe(false)
})
