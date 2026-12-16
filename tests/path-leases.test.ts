import { once } from 'node:events'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TicketStore } from '../src/store/db.ts'
import { checkScope, readPatch } from '../src/worktree/evidence.ts'
import { isSharedConfig, normalizeOwnedPath, pathLeaseScopes, pathsConflict } from '../src/worktree/path-leases.ts'
import { git } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

let dir: string
let repo: string
let db: string
let store: TicketStore

beforeEach(async () => {
  dir = await tempDir('path-leases')
  repo = join(dir, 'repo')
  await mkdir(repo)
  db = join(dir, 'fleet.sqlite')
  store = new TicketStore(db)
})

afterEach(async () => {
  vi.useRealTimers()
  store.close()
  await rm(dir, { recursive: true, force: true })
})

function create(id: string, paths: string[], root = repo) {
  return store.createTicket({ id, kind: 'codex', title: id, brief: id, repo: root, cwd: join(dir, id), branch: id,
    context: { ownedPaths: paths } })
}

it('normalizes relative scopes and compares whole segments in both directions', () => {
  expect(normalizeOwnedPath('./src/a/')).toBe('src/a')
  for (const path of ['', '.', './', '/abs', '../src', 'a/../b', 'a/./b', 'a//b', 'a\\b', 'C:/a', './D:foo', 'a\0']) {
    expect(() => normalizeOwnedPath(path), path).toThrow()
  }
  expect(pathLeaseScopes(repo, [])).toEqual({ repo, paths: [''] })
  expect(pathsConflict('', 'other')).toBe(true)
  expect(pathsConflict('src', 'src')).toBe(true)
  expect(pathsConflict('src/a/b', 'src')).toBe(true)
  expect(pathsConflict('src/a', 'src/a/b')).toBe(true)
  expect(pathsConflict('src/a', 'src/ab')).toBe(false)
  expect(pathsConflict('src', 'src-old')).toBe(false)
})

it('resolves repository and path aliases before missing tails and rejects unsafe links even with a global scope', async () => {
  const alias = join(dir, 'alias')
  await symlink(repo, alias)
  await mkdir(join(repo, 'src/a'), { recursive: true })
  await symlink('a', join(repo, 'src/link-a'))
  await symlink('src/link-a', join(repo, 'chain'))
  expect(pathLeaseScopes(alias, ['./src/link-a/new/', 'chain/new', 'src/a/new'])).toEqual({ repo, paths: ['src/a/new'] })
  await symlink(dir, join(repo, 'out'))
  await symlink('missing', join(repo, 'broken'))
  await symlink('loop', join(repo, 'loop'))
  for (const path of ['out', 'out/new/file', 'broken/new', 'loop']) {
    expect(() => pathLeaseScopes(alias, ['package.json', path]), path).toThrow()
  }
})

it('protects shared configs at any depth, including directories and aliases, without granting writes for empty scopes', async () => {
  for (const name of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
    'pnpm-workspace.yaml', 'tsconfig.json', 'tsconfig.build.esm.json']) {
    const file = 'packages/lib/' + name
    expect(isSharedConfig(name)).toBe(true)
    expect(pathLeaseScopes(repo, [file]).paths).toEqual([''])
    expect(checkScope([file, 'README'], [])).toMatchObject({
      status: 'failed', unowned: [file], violations: [{ path: file, code: 'unowned_path' }],
    })
    expect(checkScope([file], ['src']).status).toBe('failed')
    expect(checkScope([file], ['./' + file]).status).toBe('passed')
  }
  expect(isSharedConfig('package.json.bak')).toBe(false)
  expect(isSharedConfig('tsconfig.json.txt')).toBe(false)
  await mkdir(join(repo, 'packages/lib'), { recursive: true })
  await writeFile(join(repo, 'packages/lib/package.json'), '{}')
  await symlink('packages/lib/package.json', join(repo, 'manifest'))
  expect(pathLeaseScopes(repo, ['packages/']).paths).toEqual([''])
  expect(pathLeaseScopes(repo, ['manifest']).paths).toEqual([''])
  expect(pathLeaseScopes(repo, ['packages/lib/src']).paths).toEqual(['packages/lib/src'])
  expect(checkScope(['packages/lib/package.json'], ['packages/']).status).toBe('passed')
})

it('requires an explicit path to create a shared config unseen by a directory lease', async () => {
  const tree = await makeRepo(repo)
  await mkdir(join(tree, 'src'))
  const path = 'src/tsconfig.json'
  expect(pathLeaseScopes(tree, ['src']).paths).toEqual(['src'])
  await writeFile(join(tree, path), '{}')
  expect((await readPatch(tree, 'HEAD', undefined, ['src'])).scope.unowned).toEqual([path])
  await git(tree, ['add', path])
  expect((await readPatch(tree, 'HEAD', undefined, ['src'])).scope.unowned).toEqual([path])
  expect((await readPatch(tree, 'HEAD', undefined, [path])).scope.status).toBe('passed')
})

it('reserves every scope or none across independent connections and fences stale tokens', async () => {
  vi.useFakeTimers()
  const alias = join(dir, 'alias')
  await symlink(repo, alias)
  create('a', ['src', 'tests'])
  create('b', ['free', 'tests/nested'], alias)
  create('c', ['free'])
  create('d', ['src'], dir)
  const other = new TicketStore(db)
  try {
    const first = store.acquirePathLeases('a', 100)!
    expect(first).toHaveLength(2)
    expect(other.acquirePathLeases('b', 100)).toBeUndefined()
    expect(other.listPathLeases(repo).map(row => row.path).sort()).toEqual(['src', 'tests'])
    const next = other.acquirePathLeases('c', 100)!
    expect(next).toHaveLength(1)
    expect(store.acquirePathLeases('d', 100)).toHaveLength(1)
    expect(store.releasePathLease(first)).toBe(true)
    expect(store.releasePathLease(next[0])).toBe(true)
    expect(other.acquirePathLeases('b', 100)).toHaveLength(2)
    expect(store.releasePathLease(first)).toBe(false)
    expect(store.renewPathLease(first, 100)).toBe(false)
    expect(other.listPathLeases(repo).map(row => row.ticketId)).toEqual(['b', 'b'])
  } finally {
    other.close()
  }
})

it('admits exactly one of two simultaneous multi-path reservations on different connections', async () => {
  create('parent', ['one', 'src'])
  create('child', ['two', 'src/nested'])
  const url = new URL('../src/store/db.ts', import.meta.url).href
  const writers = ['parent', 'child'].map(id => new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    import(workerData.url).then(({ TicketStore }) => {
      const store = new TicketStore(workerData.db)
      parentPort.once('message', () => {
        const tokens = store.acquirePathLeases(workerData.id, 60_000)
        store.close()
        parentPort.postMessage(tokens?.length ?? 0)
      })
      parentPort.postMessage('ready')
    })
  `, { eval: true, workerData: { url, db, id } }))
  try {
    await Promise.all(writers.map(writer => once(writer, 'message')))
    const results = writers.map(writer => once(writer, 'message'))
    for (const writer of writers) writer.postMessage('acquire')
    expect((await Promise.all(results)).flat().sort()).toEqual([0, 2])
    const rows = store.listPathLeases()
    expect(rows).toHaveLength(2)
    expect(rows[0].ticketId).toBe(rows[1].ticketId)
  } finally {
    await Promise.all(writers.map(writer => writer.terminate()))
  }
})

it('rolls back all paths when writing the last row fails', () => {
  create('a', ['first', 'last'])
  using connection = new DatabaseSync(db)
  connection.exec(`CREATE TRIGGER interrupt_lease BEFORE INSERT ON path_leases WHEN NEW.path = 'last'
    BEGIN SELECT RAISE(ABORT, 'interrupted lease'); END;`)
  expect(() => store.acquirePathLeases('a', 100)).toThrow('interrupted lease')
  expect(store.listPathLeases()).toEqual([])
})

it('renews all rows and refuses a run claim after another owner reclaims expired paths', () => {
  vi.useFakeTimers({ now: 1_000 })
  const a = create('a', ['one', 'two'])
  create('b', [])
  const tokens = store.acquirePathLeases('a', 90)!
  vi.advanceTimersByTime(30)
  expect(store.renewPathLease(tokens, 90)).toBe(true)
  expect(store.listPathLeases()).toMatchObject(Array(2).fill({ acquiredAt: 1_000, renewedAt: 1_030, expiresAt: 1_120 }))
  vi.advanceTimersByTime(89)
  expect(store.acquirePathLeases('b', 90)).toBeUndefined()
  vi.advanceTimersByTime(1)
  expect(store.acquirePathLeases('b', 90)).toHaveLength(1)
  expect(() => store.beginRun(a, 'old', tokens)).toThrow('租约已失效')
  expect(store.getTicket(a.id)).toMatchObject({ state: 'queued', generation: 0 })
  expect(store.listPathLeases()).toMatchObject([{ ticketId: 'b', path: '' }])
})

it('retains expired paths for any unfinished run, even without a lease run binding', () => {
  vi.useFakeTimers()
  const a = create('a', ['src'])
  create('b', ['src/file'])
  store.acquirePathLeases(a.id, 30)
  const run = store.beginRun(a, 'host')!
  vi.advanceTimersByTime(31)
  expect(store.purgeExpiredPathLeases()).toBe(0)
  expect(store.acquirePathLeases('b', 30)).toBeUndefined()
  expect(store.finishRun(run, 'ready', { state: 'ready', summary: 'ok' }, 'done')).toBe(true)
  expect(store.purgeExpiredPathLeases()).toBe(1)
  expect(store.acquirePathLeases('b', 30)).toHaveLength(1)
})

it('only lets the same pending fallback take over an expired reservation after a crash', () => {
  vi.useFakeTimers()
  const a = create('a', ['src'])
  create('b', ['src'])
  const tokens = store.acquirePathLeases(a.id, 30)!
  const run = store.beginRun(a, 'host', tokens)!
  const pending = store.handoffRun(run, 'host', { from: 'codex', to: 'agy', code: 'provider_unavailable' })!
  expect(store.acquirePathLeases(a.id, 30)).toBeUndefined()
  vi.advanceTimersByTime(30)
  expect(store.purgeExpiredPathLeases()).toBe(0)
  expect(store.acquirePathLeases('b', 30)).toBeUndefined()
  const replacement = store.acquirePathLeases(a.id, 30)!
  expect(replacement).toHaveLength(1)
  expect(store.releasePathLease(tokens)).toBe(false)
  expect(store.beginRun(pending, 'replacement', replacement)).toBe(pending.currentRunId)
})
