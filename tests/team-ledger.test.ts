import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Config } from '../src/deployment.ts'
import { processIdentity } from '../src/executors/process.ts'
import { TeamService } from '../src/team/service.ts'
import { tempDir } from './support.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename) }
})

let stateDir: string
let root: string
let dir: string
let path: string
let lock: string
let service: TeamService
const task = { taskKey: 'a', title: 'A', brief: 'Check', executor: 'ds' as const, ownedPaths: [] }
const reopen = () => new TeamService(Config({ stateDir, team: { enabled: true } }))

beforeEach(async () => {
  stateDir = await tempDir('team-ledger')
  root = join(stateDir, 'teams')
  dir = join(root, 't')
  path = join(dir, 'ledger.json')
  lock = join(root, '.writer.lock')
  service = reopen()
  await service.createTeam({ teamId: 't', repo: stateDir, tasks: [task] })
})
afterEach(async () => {
  vi.resetAllMocks()
  await fs.rm(stateDir, { recursive: true, force: true })
})

it('syncs the private temp file before atomic replacement and the team directory after', async () => {
  const actual = await vi.importActual<typeof fs>('node:fs/promises')
  const events: string[] = []
  vi.mocked(fs.open).mockImplementation(async (name, flags, mode) => {
    const handle = await actual.open(name, flags, mode)
    const sync = handle.sync.bind(handle)
    handle.sync = async () => {
      await sync()
      events.push(`sync ${name}`)
    }
    return handle
  })
  vi.mocked(fs.rename).mockImplementationOnce(async (from, to) => {
    expect(String(from)).toMatch(/\/t\/\.ledger\.[\w-]+\.tmp$/)
    expect(to).toBe(path)
    expect(events).toContain(`sync ${from}`)
    expect((await reopen().getTeam('t'))?.state).toBe('queued')
    expect(JSON.parse(await fs.readFile(from, 'utf8')).state).toBe('running')
    await actual.rename(from, to)
    events.push('rename')
  })
  await service.startAttempt('t', 'a', { requestId: 'r' })
  expect(events.slice(-2)).toEqual(['rename', `sync ${dir}`])
  expect(await fs.readdir(dir)).toEqual(['ledger.json'])
  expect((await fs.stat(path)).mode & 0o777).toBe(0o600)
  expect(await reopen().listTeams()).toEqual([await service.getTeam('t')])
})

it('keeps the published bytes on interruption and ignores abandoned temporary files after reload', async () => {
  const before = await fs.readFile(path)
  vi.mocked(fs.rename).mockRejectedValueOnce(new Error('interrupted'))
  await expect(service.startAttempt('t', 'a', { requestId: 'r' })).rejects.toThrow(/interrupted/)
  expect(await fs.readFile(path)).toEqual(before)
  expect(await fs.readdir(dir)).toEqual(['ledger.json'])
  await fs.writeFile(join(dir, '.ledger.stale.tmp'), '{')
  await fs.mkdir(join(root, 'unpublished'))
  await fs.writeFile(join(root, 'unpublished', '.ledger.stale.tmp'), before)
  const restored = reopen()
  expect(await restored.listTeams()).toEqual([JSON.parse(before.toString())])
  await restored.startAttempt('t', 'a', { requestId: 'r' })
  expect((await reopen().getTeam('t'))?.state).toBe('running')
})

it('records process identity and excludes a second process while publishing', async () => {
  const actual = await vi.importActual<typeof fs>('node:fs/promises')
  vi.mocked(fs.rename).mockImplementationOnce(async (from, to) => {
    expect(JSON.parse(await fs.readFile(lock, 'utf8'))).toMatchObject(processIdentity(process.pid)!)
    const child = await promisify(execFile)(process.execPath, [
      '--import', new URL('./support/register-ts.mjs', import.meta.url).href,
      '--input-type=module', '-e', `
        import { TeamService } from './src/team/service.ts'
        const service = new TeamService({ stateDir: process.argv[1], team: { enabled: true, maxConcurrency: 2 } })
        await service.createTeam({ teamId: 'other', repo: process.argv[1] }).catch(e => console.log(e.message))
      `, stateDir,
    ])
    expect(child.stdout).toMatch(/writer locked/)
    await actual.rename(from, to)
  })
  await service.transitionTask('t', 'a', 'running')
  expect(await fs.readdir(root)).toEqual(['t'])
}, 15_000)

it.each(['{', '{}', '{"pid":2147483647,"pidStart":"1"}'])('preserves malformed or stale writer locks (%s)', async contents => {
  const before = await fs.readFile(path)
  await fs.writeFile(lock, contents)
  await expect(service.transitionTask('t', 'a', 'failed')).rejects.toThrow(/writer locked/)
  expect(await fs.readFile(lock, 'utf8')).toBe(contents)
  expect(await fs.readFile(path)).toEqual(before)
  expect((await reopen().getTeam('t'))?.state).toBe('queued')
})

it('fails closed on a replaced lock before rename and does not unlink the new owner', async () => {
  const actual = await vi.importActual<typeof fs>('node:fs/promises')
  vi.mocked(fs.open).mockImplementation(async (name, flags, mode) => {
    const file = await actual.open(name, flags, mode)
    if (String(name).endsWith('.tmp')) {
      await fs.unlink(lock)
      await fs.writeFile(lock, 'replacement')
    }
    return file
  })
  await expect(service.transitionTask('t', 'a', 'running')).rejects.toThrow(/lock changed/)
  expect(await fs.readFile(lock, 'utf8')).toBe('replacement')
  expect((await service.getTeam('t'))?.state).toBe('queued')
})

it('rejects malformed, incompatible or internally inconsistent snapshots on reads and writes', async () => {
  const attempt = await service.startAttempt('t', 'a', { requestId: 'r' })
  const team = (await service.getTeam('t'))!
  const current = team.tasks[0]
  for (const bad of [
    '{', { ...team, schemaVersion: 2 }, { ...team, teamId: 'other' }, { ...team, state: 'succeeded' },
    { ...team, tasks: [current, current] }, { ...team, tasks: [{ ...current, state: 'unknown' }] },
    { ...team, tasks: [{ ...current, attempts: [attempt, { ...attempt, requestId: 'r2' }] }] },
    { ...team, tasks: [{ ...current, attempts: [{ ...attempt, endedAt: team.updatedAt }] }] },
    { ...team, tasks: [{ ...current, attempts: [{ ...attempt, tokens: -1 }] }] },
    { ...team, tasks: [current, { ...current, taskKey: 'b' }] },
  ]) {
    const data = typeof bad === 'string' ? bad : JSON.stringify(bad)
    await fs.writeFile(path, data)
    await expect(reopen().getTeam('t')).rejects.toThrow(/Invalid team ledger/)
    await expect(service.addTask('t', { ...task, taskKey: 'next' })).rejects.toThrow(/Invalid team ledger/)
    expect(await fs.readFile(path, 'utf8')).toBe(data)
  }
})

it('rejects directory traversal and symlinks in team storage', async () => {
  for (const teamId of ['.', '..', '../x', '/outside', 'a/b']) {
    await expect(service.createTeam({ teamId, repo: stateDir })).rejects.toThrow()
  }
  await fs.symlink(dir, join(root, 'alias'))
  await expect(service.createTeam({ teamId: 'alias', repo: stateDir })).rejects.toThrow(/directory/)
  await fs.rename(path, join(dir, 'original'))
  await fs.symlink('original', path)
  await expect(service.transitionTask('t', 'a', 'failed')).rejects.toThrow(/ledger file/)
})

it('does not silently repair malformed UTF-8 inside a frozen task field', async () => {
  const data = await fs.readFile(path)
  const offset = data.indexOf('Check')
  expect(offset).toBeGreaterThan(0)
  data[offset] = 0xff
  await fs.writeFile(path, data)
  await expect(service.transitionTask('t', 'a', 'running')).rejects.toThrow(/Invalid team ledger/)
  expect(await fs.readFile(path)).toEqual(data)
})

it('rejects conflicting request ownership across otherwise valid snapshots', async () => {
  await service.startAttempt('t', 'a', { requestId: 'duplicate' })
  const other = { ...await service.getTeam('t'), teamId: 'other' }
  await fs.mkdir(join(root, 'other'))
  await fs.writeFile(join(root, 'other', 'ledger.json'), JSON.stringify(other))
  await expect(reopen().listTeams()).rejects.toThrow(/requestId/)
  await expect(service.startAttempt('t', 'a', { requestId: 'duplicate' })).rejects.toThrow(/requestId/)
})
