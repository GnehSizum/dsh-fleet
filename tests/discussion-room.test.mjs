import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mockAdapter, runRoom } from '../scripts/discussion-room.mjs'

let stateDir, file
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'discussion-'))
  file = join(stateDir, 'rooms', 'demo', 'messages.jsonl')
})
afterEach(() => rmSync(stateDir, { recursive: true, force: true }))
const run = options => runRoom({ enable: true, stateDir, roomId: 'demo', topic: '范围', ...options })
const read = () => readFileSync(file, 'utf8')
const cli = (...args) => spawnSync(process.execPath, ['scripts/discussion-room.mjs',
  '--state-dir', stateDir, '--room', 'demo', '--topic', '范围', ...args], { encoding: 'utf8' })

it('requires explicit enable and supports help and offline CLI', async () => {
  expect(cli('--help').stdout).toContain('--enable')
  expect(cli().status).toBe(2)
  await expect(run({ enable: 'true' })).rejects.toThrow('disabled')
  expect(existsSync(join(stateDir, 'rooms'))).toBe(false)
  const result = cli('--enable', '--parallel', '--interject', '补充')
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout).reason).toBe('complete')
  expect(read()).toContain('补充')
})

it.each([false, true])('uses independent snapshots and ordered replies (parallel=%s)', async parallel => {
  const finished = []
  const inputs = []
  const rows = await run({ parallel, interject: round => '补充' + round, adapter: async request => {
    inputs.push(request)
    if (request.author === 'alpha') await delay(5)
    finished.push(request.author)
    return mockAdapter(request)
  } })
  expect(finished[0]).toBe(parallel ? 'beta' : 'alpha')
  expect(inputs.map(r => r.history.length)).toEqual([1, 1, 4, 4, 7, 7])
  expect(inputs[2].history.at(-1).content).toBe('补充1')
  const speeches = rows.filter(r => r.kind === 'speech')
  expect(speeches.map(r => r.author)).toEqual(['alpha', 'beta', 'alpha', 'beta', 'alpha', 'beta'])
  expect(speeches.map(r => r.replyTo)).toEqual([null, null, 'm2', 'm1', 'm5', 'm4'])
  expect(rows.at(-1)).toMatchObject({ advisoryOnly: true, reason: 'complete' })
  expect(rows.at(-1).content).toMatch(/共识：先做离线对照\n分歧：.*小样本.*全量样本\n建议：.*\n未决项：/)
  expect(read().trim().split('\n').map(line => JSON.parse(line))).toEqual(rows)
})

it('does not invent consensus when positions differ', async () => {
  const rows = await run({ adapter: ({ author }) => ({ content: author, usage: 0 }) })
  expect(rows.at(-1).content).toContain('未形成一致表述\n分歧：alpha、beta')
  expect(rows[1].usage).toBe(0)
})

it('redacts before sharing, preserves immutable history and replays without new calls', async () => {
  const options = { topic: '范围 token=fixture1', interject: 'Bearer fixture2',
    adapter: () => ({ content: 'password=fixture3', usage: 2 }) }
  const rows = await run(options)
  const saved = read()
  expect(saved).not.toContain('fixture')
  expect(saved).toContain('[REDACTED]')
  const adapter = vi.fn()
  expect(await run({ ...options, adapter })).toEqual(rows.map(row => ({ ...row, replay: true })))
  expect(adapter).not.toHaveBeenCalled()
  await expect(run()).rejects.toThrow('conflicting')
  expect(read()).toBe(saved)
})

it('rejects concurrent writers', async () => {
  const active = run({ adapter: async request => { await delay(2); return mockAdapter(request) } })
  await expect(run()).rejects.toThrow('busy')
  expect((await active).at(-1).reason).toBe('complete')
})

it('blocks traversal, repository state, symlinks and increased limits', async () => {
  await expect(run({ roomId: '../x' })).rejects.toThrow('invalid room')
  await expect(run({ stateDir: process.cwd() })).rejects.toThrow('repository')
  await expect(run({ limits: { rounds: 4 } })).rejects.toThrow('limit')
  symlinkSync(stateDir, join(stateDir, 'rooms'))
  await expect(run()).rejects.toThrow('unsafe')
})

it.each([{ content: 'fleet_delegate fixture' }, { content: 'fixture', tool: 'approve' },
  { content: 'fixture', author: 'moderator' }, { content: 'git push fixture' }])('rejects unauthorized output %j', async raw => {
  const rows = await run({ adapter: () => ({ ...raw, usage: 7 }) })
  expect(rows.at(-1).reason).toBe('rejected')
  expect(rows[1]).toMatchObject({ usage: 7, content: null })
  expect(read()).not.toContain('fixture')
})

it.each([
  [{ rounds: 1 }, 'rounds', 2],
  [{ tokens: 8 }, 'budget', 1],
  [{ roundBytes: 3 }, 'output', 1],
])('enforces %j and records usage', async (limits, reason, calls) => {
  const adapter = vi.fn(mockAdapter)
  const rows = await run({ limits, adapter })
  expect(adapter).toHaveBeenCalledTimes(calls)
  expect(rows.at(-1).reason).toBe(reason)
  expect(rows[1].usage).toBe(8)
})

it('reserves the aggregate allowance before parallel calls', async () => {
  const adapter = vi.fn(mockAdapter)
  const rows = await run({ parallel: true, limits: { tokens: 16 }, adapter })
  expect(adapter.mock.calls.map(([r]) => r.maxTokens)).toEqual([8, 8])
  expect(rows.at(-1).reason).toBe('budget')
  expect(rows.slice(1, 3).map(r => r.usage)).toEqual([8, 8])
})

it('keeps overreported usage and stops', async () => {
  const rows = await run({ limits: { tokens: 10 }, adapter: () => ({ content: 'x', usage: 11 }) })
  expect(rows[1].usage).toBe(11)
  expect(rows.at(-1).reason).toBe('budget')
})

it('fails closed on missing usage without fabricating zero', async () => {
  const rows = await run({ adapter: () => ({ content: '观点' }) })
  expect(rows[1]).toMatchObject({ content: '观点', usage: null })
  expect(rows.at(-1).reason).toBe('unknown_usage')
})

it.each([[{ timeoutMs: 25 }, 'timeout'], [{ wallMs: 40 }, 'wall']])('stops pending peers on %j', async (limits, reason) => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const rows = await run({ limits, parallel: true, adapter: r => r.author === 'alpha' ? pending : mockAdapter(r) })
  expect(rows.at(-1).reason).toBe(reason)
  expect(rows[1].usage).toBeNull()
  expect(rows[2].usage).toBe(8)
  const saved = read()
  finish({ content: 'late', usage: 9 })
  await delay(1)
  expect(read()).toBe(saved)
})

it('cancels in flight and retains previous speech', async () => {
  const control = new AbortController()
  const rows = await run({ signal: control.signal, adapter: r => {
    if (r.author === 'alpha') return mockAdapter(r)
    control.abort()
    return new Promise(() => {})
  } })
  expect(rows.at(-1).reason).toBe('cancelled')
  expect(rows[1].usage).toBe(8)
  expect(rows[2].usage).toBeNull()
})

it('rejects a repository nested in the state directory', async () => {
  mkdirSync(join(stateDir, 'rooms', 'demo', '.git'), { recursive: true })
  await expect(run()).rejects.toThrow('repository')
  expect(existsSync(file)).toBe(false)
})

it('bounds original bytes even when redaction shortens the message', async () => {
  const rows = await run({ limits: { roundBytes: 32 },
    adapter: () => ({ content: 'token=' + 'x'.repeat(64), usage: 4 }) })
  expect(rows.at(-1).reason).toBe('output')
  expect(rows[1].usage).toBe(4)
})
