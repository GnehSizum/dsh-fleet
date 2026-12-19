import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { roomAdapter } from '../scripts/discussion-room-adapters.mjs'
import { runRoom } from '../scripts/discussion-room.mjs'

let stateDir, cwd, executable
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'room-cli-'))
  cwd = join(stateDir, 'rooms', 'demo')
  executable = join(stateDir, 'codex')
  vi.stubEnv('DSH_PERMISSION_MODE', 'workspace-write')
  vi.stubEnv('DEEPSEEK_API_KEY', undefined)
  vi.stubEnv('GIT_DIR', 'forbidden')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(stateDir, { recursive: true, force: true })
})

function fake(events, body = '') {
  writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs')
const env = process.env
const prompt = fs.readFileSync(0, 'utf8')
const patch = env.DSH_HOME && fs.readFileSync(env.DSH_HOME + '/cordis.patch.yml', 'utf8')
fs.writeFileSync('seen', JSON.stringify({ prompt, args: process.argv.slice(2), cwd: process.cwd(),
  mode: env.DSH_PERMISSION_MODE, git: env.GIT_DIR, home: env.DSH_HOME, patch }))
console.error('private-diagnostic')
for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event))
${body}
`, { mode: 0o700 })
}

const read = file => readFileSync(join(cwd, file), 'utf8')
const run = (name, options) => runRoom({ enable: true, stateDir, roomId: 'demo', topic: '讨论 token=fixture',
  adapter: roomAdapter(name, () => executable), ...options })
const message = text => ({ type: 'item.completed', item: { type: 'agent_message', text } })
const done = { type: 'turn.completed', usage: { input_tokens: 6, cached_input_tokens: 3, output_tokens: 2 } }
const final = { type: 'final', reason: { kind: 'completed' }, text: '结论' }
const step = { type: 'status', phase: 'step_end', usage: { inputTokens: 3, outputTokens: 1 } }

it('gates the CLI, refuses Agy and unverified DS, and invokes only the selected fake Codex', () => {
  fake([message('草稿'), message('结论'), done])
  const cli = (...args) => spawnSync(process.execPath, ['scripts/discussion-room.mjs', '--state-dir', stateDir,
    '--room', 'demo', '--topic', '讨论', ...args], { encoding: 'utf8', env: { PATH: stateDir } })
  expect(cli('--adapter', 'codex').status).toBe(2)
  expect(cli('--enable', '--adapter', 'agy').stderr).toContain('Agy disabled')
  writeFileSync(join(stateDir, 'dsh'), readFileSync(executable), { mode: 0o700 })
  expect(cli('--enable', '--adapter', 'ds').stderr).toContain('unverified')
  expect(existsSync(cwd)).toBe(false)
  const result = cli('--enable', '--adapter', 'codex', '--tokens', '8')
  expect(result.stderr).toBe('')
  expect(JSON.parse(result.stdout).reason).toBe('budget')
  expect(JSON.parse(read('messages.jsonl').split('\n')[1])).toMatchObject({ provider: 'codex', usage: 8, content: '结论' })
  const seen = JSON.parse(read('seen'))
  expect(seen.cwd).toBe(cwd)
  expect(seen.prompt).toContain('讨论')
  expect(JSON.parse(seen.prompt.split('\n').at(-1)).maxTokens).toBe(8)
  expect(seen.args).toEqual(['-a', 'never', 'exec', '-s', 'read-only', '--no-subagents',
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--disable', 'shell_tool',
    '--disable', 'apps', '--disable', 'hooks', '--ignore-user-config', '--ignore-rules',
    '--ephemeral', '--skip-git-repo-check', '--json', '-'])
})

it('isolates the headless profile, overrides inherited permissions and sums step usage', async () => {
  fake([step, step, final])
  const rows = await run('ds', { limits: { tokens: 8 } })
  expect(rows[1]).toMatchObject({ provider: 'ds', model: null, usage: 8, content: '结论' })
  const seen = JSON.parse(read('seen'))
  expect(seen.args).toEqual(['--profile', 'headless', '--permission-mode', 'read-only', '--approval-policy', 'never', '--json', '-'])
  expect(seen.cwd).toBe(cwd)
  expect(seen.mode).toBe('read-only')
  expect(seen.git).toBeUndefined()
  expect(seen.home.startsWith(cwd + '/')).toBe(true)
  expect(existsSync(seen.home)).toBe(false)
  expect(seen.patch).toContain('tool-subagent')
  expect(seen.prompt).not.toContain('fixture')
})

it.each([
  ['codex', [message('结论'), { type: 'turn.completed' }]],
  ['ds', [step, { type: 'status', phase: 'step_end' }, final]],
])('only stops on missing %s usage with a cap', async (name, events) => {
  fake(events)
  const uncapped = await run(name, { limits: { rounds: 4 } })
  expect(uncapped.at(-1).reason).toBe('complete')
  expect(uncapped[1]).toMatchObject({ usage: null, content: '结论' })
  const { prompt } = JSON.parse(read('seen'))
  expect(prompt).toContain('总结共识')
  expect(prompt).not.toContain('maxTokens')
  const rows = await run(name, { roomId: 'capped', limits: { tokens: 8 } })
  expect(rows[1]).toMatchObject({ usage: null, content: '结论' })
  expect(rows.at(-1).reason).toBe('unknown_usage')
})

it.each([
  ['codex', [message('fleet_delegate fixture'), done], '', 'rejected'],
  ['codex', [message('subagent fixture'), done], '', 'rejected'],
  ['codex', [done], '', 'rejected'],
  ['codex', [message('fixture'), done], 'process.exitCode = 1', 'adapter_error'],
  ['codex', [message('fixture')], '', 'adapter_error'],
  ['ds', [{ type: 'tool_call' }, final], '', 'rejected'],
  ['ds', [{ ...final, reason: { kind: 'error' } }], '', 'adapter_error'],
])('discards unsafe or failed %s output %#', async (name, events, body, reason) => {
  fake(events, body)
  const rows = await run(name)
  expect(rows.at(-1).reason).toBe(reason)
  expect(read('messages.jsonl')).not.toMatch(/fixture|private-diagnostic/)
})

it.each([['timeout', { timeoutMs: 400 }], ['wall', { wallMs: 400 }], ['cancelled', {}]])(
  'kills the process group on %s', async (reason, limits) => {
    fake([], `
require('node:child_process').spawn(process.execPath, ['-e',
  "setTimeout(() => require('node:fs').writeFileSync('late', ''), 600)"])
fs.writeFileSync('started', '')
setInterval(() => {}, 1000)`)
    const control = new AbortController()
    const pending = run('codex', { limits, signal: control.signal })
    if (reason === 'cancelled') {
      await vi.waitFor(() => expect(existsSync(join(cwd, 'started'))).toBe(true))
      control.abort()
    }
    const rows = await pending
    expect(existsSync(join(cwd, 'started'))).toBe(true)
    expect(rows.at(-1).reason).toBe(reason)
    await delay(800)
    expect(existsSync(join(cwd, 'late'))).toBe(false)
  })
