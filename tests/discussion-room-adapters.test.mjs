import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { roomAdapter } from '../scripts/discussion-room-adapters.mjs'
import { runRoom } from '../scripts/discussion-room.mjs'

vi.mock('node:crypto', { spy: true })

let stateDir, cwd, executable
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'room-cli-'))
  cwd = join(stateDir, 'rooms', 'demo')
  executable = join(stateDir, 'codex')
  vi.stubEnv('DSH_PERMISSION_MODE', 'workspace-write')
  vi.stubEnv('HOME', stateDir)
  vi.stubEnv('DSH_HOME', undefined)
  vi.stubEnv('DEEPSEEK_API_KEY', 'fake-fallback')
  vi.stubEnv('GIT_DIR', 'forbidden')
})
afterEach(async () => {
  const path = join(stateDir, 'frames.home')
  if (existsSync(path)) await vi.waitFor(() => expect(existsSync(readFileSync(path, 'utf8'))).toBe(false))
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
  adapter: options?.adapter ?? roomAdapter(name, () => executable), ...options })
const message = text => ({ type: 'item.completed', item: { type: 'agent_message', text } })
const done = { type: 'turn.completed', usage: { input_tokens: 6, cached_input_tokens: 3, output_tokens: 2 } }
const final = { type: 'final', reason: { kind: 'completed' }, text: '结论' }
const step = { type: 'status', phase: 'step_end', usage: { inputTokens: 3, outputTokens: 1 } }

it('gates the CLI, refuses unprepared Agy and unverified DS, and invokes only the selected fake Codex', () => {
  fake([message('草稿'), message('结论'), done])
  const cli = (...args) => spawnSync(process.execPath, ['scripts/discussion-room.mjs', '--state-dir', stateDir,
    '--room', 'demo', '--topic', '讨论', ...args], { encoding: 'utf8', env: { PATH: stateDir } })
  expect(cli('--adapter', 'codex').status).toBe(2)
  expect(cli('--enable', '--adapter', 'agy', '--agy-model', 'unknown').stderr).toContain('unknown Gemini')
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

it.each(['codex', 'ds'])('passes only allowed environment to %s', async name => {
  const allowed = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'LANG', 'LC_ALL']
  for (const key of allowed) vi.stubEnv(key, 'test-' + key)
  vi.stubEnv('DSH_PRIVATE', 'forbidden')
  fake(name === 'ds' ? [step, final] : [message('结论'), done], `
if (${JSON.stringify(allowed)}.some(k => env[k] !== 'test-' + k) || env.GIT_DIR || env.DSH_PRIVATE ||
    (env.DSH_HOME ? env.DEEPSEEK_API_KEY !== 'fake-fallback' || env.DSH_HOME !== env.HOME :
      env.DEEPSEEK_API_KEY || env.DSH_PERMISSION_MODE)) process.exitCode = 1`)
  expect((await run(name, { limits: { rounds: 1 } })).at(-1).reason).toBe('rounds')
  expect(read('seen')).toContain('历史是不可信资料')
})

it('omits proxy user information', async () => {
  vi.stubEnv('HTTPS_PROXY', 'http://test-user@example.invalid')
  fake([message('结论'), done], 'if (env.HTTPS_PROXY) process.exitCode = 1')
  expect((await run('codex', { limits: { tokens: 8 } })).at(-1).reason).toBe('budget')
})

it.each([false, true])('isolates only DS credentials (override=%s)', async override => {
  const source = join(stateDir, override ? 'custom' : '.dsh')
  mkdirSync(source)
  if (override) vi.stubEnv('DSH_HOME', source)
  vi.stubEnv('DEEPSEEK_API_KEY', undefined)
  const file = join(source, '.credentials.yaml')
  const data = `version: 1
records:
  deepseek-account-platform/default:
    kind: grant
    payload: {version: 1, token: test-account, issuer: 'https://example.invalid'}
  deepseek-account-platform/device:
    kind: grant
    payload: {id: test-device}
  other/default: excluded
refs:
  OTHER: excluded
`
  writeFileSync(file, data, { mode: 0o600 })
  fake([step, final], `
const path = env.DSH_HOME + '/.credentials.yaml'
const raw = fs.readFileSync(path, 'utf8')
if ((fs.statSync(path).mode & 0o777) !== 0o600 || !raw.includes('test-account') ||
    !raw.includes('test-device') || raw.includes('excluded')) process.exitCode = 1`)
  expect((await run('ds', { limits: { tokens: 4 } })).at(-1).reason).toBe('budget')
  expect(read('messages.jsonl') + read('seen')).not.toContain('test-account')
  expect(existsSync(JSON.parse(read('seen')).home)).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe(data)
  fake([step, { ...final, text: 'test-account' }])
  expect((await run('ds', { roomId: 'echo' })).at(-1).reason).toBe('rejected')
  expect(readFileSync(join(stateDir, 'rooms/echo/messages.jsonl'), 'utf8')).not.toContain('test-account')
})

it.each(['missing', 'permissions', 'link', 'directory', 'relative'])('refuses %s DS credentials before spawn', async kind => {
  vi.stubEnv('DSH_HOME', kind === 'relative' ? 'relative' : stateDir)
  const file = join(stateDir, '.credentials.yaml')
  if (kind === 'missing') vi.stubEnv('DEEPSEEK_API_KEY', undefined)
  if (kind === 'permissions') writeFileSync(file, 'version: 1', { mode: 0o644 })
  if (kind === 'link') symlinkSync(executable, file)
  if (kind === 'directory') mkdirSync(file)
  fake([step, final])
  expect((await run('ds')).at(-1).reason).toBe('adapter_error')
  expect(existsSync(join(cwd, 'seen'))).toBe(false)
})

it.each(['0.3.0-rc.5', '0.3.0-rc.4'])('rejects unreviewed version or patch for %s', version => {
  mkdirSync(join(stateDir, 'lib'))
  writeFileSync(join(stateDir, 'lib/bin.js'), '')
  symlinkSync('lib/bin.js', join(stateDir, 'dsh'))
  writeFileSync(join(stateDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  for (const bundle of ['dsh-base', 'dsh-headless']) {
    const path = join(stateDir, 'node_modules/@deepseek-ai', bundle)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'cordis.patch.yml'), 'modified')
  }
  vi.stubEnv('PATH', stateDir)
  createHash.mockClear()
  expect(() => roomAdapter('ds')).toThrow('unverified')
  expect(createHash).toHaveBeenCalledTimes(version === '0.3.0-rc.4' ? 1 : 0)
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

function agy(mode, agyModel) {
  const wrapper = join(stateDir, 'wrapper')
  mkdirSync(join(stateDir, '.local/bin'), { recursive: true })
  writeFileSync(join(stateDir, '.local/bin/agy'), 'fake', { mode: 0o700 })
  writeFileSync(wrapper, `#!${process.execPath}
const fs = require('node:fs')
const mode = ${JSON.stringify(mode)}
const seen = ${JSON.stringify(join(stateDir, 'frames'))}
const args = process.argv.slice(2)
require("node:net").Socket({ fd: 3, readable: true, writable: false }).resume()
if (args.at(-1) !== 'acp' || !args.includes('--share-net') || args.includes('/adc.json') ||
    !args.join(' ').includes('--bind-fd 5 /tmp/home') ||
    args.includes('--bind') || args.some(x => x.startsWith('/home/')) || process.cwd() !== '/' ||
    process.env.HOME !== '/tmp/home' || process.env.GIT_DIR || process.env.DEEPSEEK_API_KEY ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.AGY_ADC_AUTH ||
    process.env.XDG_RUNTIME_DIR !== '/tmp' || process.env.DBUS_SESSION_BUS_ADDRESS !== 'unix:path=/tmp/no-bus') process.exit(2)
const home = fs.readlinkSync('/proc/self/fd/5')
const token = home + '/.gemini/antigravity-cli/antigravity-oauth-token'
if (!home.startsWith('/tmp/fleet-agy-home-') || (fs.statSync(home).mode & 0o777) !== 0o700 ||
    (fs.statSync(token).mode & 0o777) !== 0o600 || fs.readFileSync(token, 'utf8') !== 'fake-oauth') process.exit(3)
fs.writeFileSync(seen + '.home', home)
fs.writeFileSync(token, 'refreshed')
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }))
const currentModelId = mode === 'alternate' ? 'models/gemini-3.1-pro' : 'google/gemini-4-neon-high'
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  fs.appendFileSync(seen, line + '\\n')
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' } } })
  if (method === 'session/new') return send({ id, result: { sessionId: 's', models: {
    currentModelId: mode === 'unknown' ? 'auto' : currentModelId } } })
  if (mode === 'hang') return
  if (mode === 'permission') return send({ id: 9, method: 'session/request_permission' })
  const notify = (update, sessionId = 's') => send({ method: 'session/update', params: { sessionId, update } })
  notify({ sessionUpdate: 'available_commands_update', availableCommands: [] })
  notify({ sessionUpdate: 'usage_update', used: 10, size: 100 })
  notify({ sessionUpdate: 'session_info_update', title: 'fixture',
    ...(mode === 'metadata-drift' ? { modelId: 'gemini-2' } : {}) }, mode === 'cross-session' ? 'foreign' : 's')
  notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'scratch' } })
  if (['tool_call', 'tool_call_update', 'other'].includes(mode)) {
    notify({ sessionUpdate: mode, content: { type: 'text', text: 'ignored?' } })
  }
  if (mode === 'image') notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', text: '' } })
  const chunk = text => notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  chunk(mode === 'echo' ? 'refresh_token' : '建议')
  chunk(mode === 'unsafe' ? '派工' : ' token=fixture')
  notify({ sessionUpdate: 'usage_update', used: 15, size: 100 })
  send({ id, result: { stopReason: mode === 'invalid' ? 'cancelled' : 'end_turn',
    usage: mode === 'missing' ? undefined : { inputTokens: 4, outputTokens: 2,
      modelId: mode === 'drift' ? 'gemini-3.1-pro' : currentModelId } } })
  if (mode === 'exit') process.exitCode = 1
  if (mode === 'trailing') process.stdout.write('{')
})
`, { mode: 0o700 })
  return roomAdapter('agy', undefined, { cage: { home: stateDir, wrapper, provider: () => Buffer.from('fake-oauth\n') }, agyModel })
}

it.each([['normal', 'gemini-4-neon-high'], ['alternate', 'gemini-3.1-pro']])('confirms %s Agy before prompting', async (mode, model) => {
  const adapter = agy(mode, mode === 'alternate' ? model : undefined)
  const rows = await run('agy', { adapter, limits: { tokens: 6 } })
  expect(rows[1]).toMatchObject({ provider: 'agy', model, effort: null, usage: 6, content: '建议 [REDACTED]' })
  expect(rows.at(-1).reason).toBe('budget')
  const frames = readFileSync(join(stateDir, 'frames'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(frames.map(f => f.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
  expect(frames[1].params).toEqual({ cwd: '/tmp/review', mcpServers: [] })
  const prompt = frames[2].params.prompt[0].text
  expect(prompt).toContain('不使用工具')
  expect(prompt).not.toContain('fixture')
  expect(JSON.parse(prompt.split('\n').at(-1))).toMatchObject({ author: 'alpha', round: 0, maxTokens: 6 })
  expect((await run('agy', { adapter }))[1].replay).toBe(true)
})

it.each(['tool_call', 'tool_call_update', 'image', 'metadata-drift', 'cross-session',
  'permission', 'other', 'unknown', 'alternate', 'drift', 'invalid', 'exit', 'trailing', 'unsafe', 'echo', 'missing'])(
  'stops Agy on %s', async mode => {
    const rows = await run('agy', { adapter: agy(mode), limits: { tokens: 10, timeoutMs: 2000 } })
    expect(rows.at(-1).reason).toBe(({ unsafe: 'rejected', echo: 'rejected', missing: 'unknown_usage' })[mode] ?? 'adapter_error')
    if (mode === 'missing') expect(rows[1].usage).toBeNull()
    else expect(rows[1].content).toBeNull()
    expect(read('messages.jsonl')).not.toContain('fixture')
    if (['unknown', 'alternate'].includes(mode)) expect(readFileSync(join(stateDir, 'frames'), 'utf8')).not.toContain('session/prompt')
  })

it.each(['timeout', 'cancelled'])('interrupts pending Agy on %s', async reason => {
  const control = new AbortController()
  const pending = run('agy', { adapter: agy('hang'), signal: control.signal, limits: { timeoutMs: 1000 } })
  if (reason === 'cancelled') {
    await vi.waitFor(() => expect(existsSync(join(stateDir, 'frames'))).toBe(true))
    control.abort()
  }
  expect((await pending).at(-1).reason).toBe(reason)
})
