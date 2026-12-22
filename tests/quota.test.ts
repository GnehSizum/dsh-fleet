import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createQuotaService, parseGrokQuota, parseAgyQuota, parseCodexQuota, parseDeepSeekQuota, quotaWarning } from '../src/app/quota-probe.ts'
import { quotaSources } from '../src/contracts.ts'
import { runGrokUsage } from '../src/app/grok-quota.ts'
import { tempDir } from './support.ts'

// Captured output with identifying fields omitted.
// https://github.com/openai/codex/issues/49349
// https://github.com/stablyai/orca/issues/51717
const codex = JSON.parse(await readFile(new URL('./fixtures/quota/codex.json', import.meta.url), 'utf8'))
const agy = await readFile(new URL('./fixtures/quota/agy.txt', import.meta.url), 'utf8')
const grok = 'Weekly limit (SuperGrok)\n░░░░ 1%\nResets: December 26, 16:27'
const runGrok = async () => grok
const balance = { balance_infos: [{ currency: 'CNY', total_balance: '12.40' }, { currency: 'USD', total_balance: '0.00' }] }
const codexUrl = 'https://chatgpt.com/backend-api/wham/usage'
const dsUrl = 'https://api.deepseek.com/user/balance'
const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function profile() {
  const home = await tempDir('quota')
  dirs.push(home)
  await mkdir(join(home, '.codex'))
  await mkdir(join(home, '.dsh'))
  return home
}

async function mockAuth(home: string) {
  await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
    tokens: { access_token: 'fixture-codex', account_id: 'fixture-account' },
  }))
}

it('parses a recorded Codex response, derives window names by duration, and handles empty fields', () => {
  expect(parseCodexQuota(codex)).toEqual({
    status: 'ok', plan: 'pro', windows: [{
      label: 'week', usedPercent: 42, remainingPercent: 58, resetsAt: new Date(1791046910 * 1000).toISOString(),
    }], credits: '18.7907035000',
  })
  expect(parseCodexQuota({
    plan_type: 'unrecognized@example.invalid',
    rate_limit: {
      primary_window: { used_percent: 0, limit_window_seconds: 18_000, reset_at: null },
      secondary_window: { used_percent: 103, limit_window_seconds: 86_400, reset_at: 0 },
    },
    credits: { balance: 0 },
  })).toEqual({
    status: 'ok',
    windows: [{ label: '5h', usedPercent: 0, remainingPercent: 100 }, { label: '1d', usedPercent: 103, remainingPercent: 0 }],
    credits: '0',
  })
  expect(parseCodexQuota({ rate_limit: { primary_window: { used_percent: 'broken' } } })).toEqual({ status: 'error' })
  expect(parseCodexQuota(null)).toEqual({ status: 'error' })
})

it('parses recorded agy windows, keeps zero remaining, and omits absent reset times and unrelated output', () => {
  expect(parseAgyQuota(agy)).toEqual({
    status: 'ok', windows: [
      { group: 'Gemini Models', window: 'Weekly Limit Remaining', remainingPercent: 75, resetsAt: '2026-12-03T15:13:54.000Z' },
      { group: 'Claude and GPT models', window: 'Five Hour Limit Remaining', remainingPercent: 100 },
    ],
  })
  expect(parseAgyQuota('banner\n\x1b[32mGemini\t5h\t0%\t\x1b[0m\nunknown@example.invalid\t5h\t50%\t')).toEqual({
    status: 'ok', windows: [{ group: 'Gemini', window: '5h', remainingPercent: 0 }],
  })
  expect(parseAgyQuota('Gemini\t5h\t101%\t\nGemini\t5h\tNaN\t')).toEqual({ status: 'error' })
  expect(parseAgyQuota('')).toEqual({ status: 'error' })
})

it('keeps all valid DeepSeek currencies in response order and reports empty payloads', () => {
  expect(parseDeepSeekQuota(balance)).toEqual({
    status: 'ok', balances: [{ currency: 'CNY', total: '12.40' }, { currency: 'USD', total: '0.00' }],
  })
  expect(parseDeepSeekQuota({ balance_infos: [null, { currency: 'CNY', total_balance: '' }] })).toEqual({ status: 'error' })
  expect(parseDeepSeekQuota({ balance_infos: [] })).toEqual({ status: 'error' })
})

it('coalesces concurrent callers and refreshes only the provider whose cache has expired', async () => {
  const home = await profile()
  await mockAuth(home)
  let now = 1_000
  let codexStatus = 401
  const get = vi.fn<typeof fetch>(async (url) => url === codexUrl
    ? Response.json(codex, { status: codexStatus }) : Response.json(balance))
  const runAgy = vi.fn(async (args: string[]) => args[0] === '--version' ? 'agy version 1.1.11' : agy)
  const quota = createQuotaService({ runGrok, home, env: { DEEPSEEK_API_KEY: 'fixture-deepseek' }, fetch: get, runAgy, now: () => now })
  const [view, concurrent] = await Promise.all([quota(), quota()])
  expect(view).toEqual(concurrent)
  expect(view).toMatchObject({ codex: { status: 'expired', checkedAt: now }, agy: { status: 'ok', checkedAt: now }, ds: { status: 'ok', checkedAt: now } })
  expect(get).toHaveBeenCalledTimes(2)
  expect(runAgy.mock.calls.map(([args]) => args)).toEqual([['--version'], ['-p', '/usage']])

  now += 59_999
  expect(await quota()).toEqual(view)
  expect(get).toHaveBeenCalledTimes(2)

  codexStatus = 200
  now += 1
  expect(await quota()).toMatchObject({ codex: { status: 'ok', checkedAt: now }, agy: { checkedAt: 1_000 }, ds: { checkedAt: 1_000 } })
  expect(get.mock.calls.map(([url]) => url).sort()).toEqual([dsUrl, codexUrl, codexUrl].sort())
  expect(runAgy).toHaveBeenCalledTimes(2)

  now = 300_999
  await quota()
  expect(get).toHaveBeenCalledTimes(3)
  now += 1
  expect(await quota()).toMatchObject({ codex: { checkedAt: 61_000 }, agy: { checkedAt: now }, ds: { checkedAt: now } })
  expect(get.mock.calls.at(-1)?.[0]).toBe(dsUrl)
  expect(runAgy).toHaveBeenCalledTimes(4)
})

it('forces fresh probes through the cache, coalesces callers, and limits repeated refreshes', async () => {
  const home = await profile()
  await mockAuth(home)
  let now = 1_000
  let failAgy = false
  const get = vi.fn<typeof fetch>(async url => Response.json(url === codexUrl ? codex : balance))
  const runAgy = vi.fn(async (args: string[]) => {
    if (args[0] === '--version') return '1.1.11'
    if (failAgy) throw new Error('fixture CLI failure')
    return agy
  })
  const quota = createQuotaService({ runGrok, home, env: { DEEPSEEK_API_KEY: 'fixture-deepseek' }, fetch: get, runAgy, now: () => now })
  await quota()
  now += 1_000
  failAgy = true
  expect((await quota()).agy).toMatchObject({ status: 'ok', checkedAt: 1_000 })
  const [forced, concurrent] = await Promise.all([quota(true), quota(true)])
  expect(forced).toEqual(concurrent)
  expect(forced).toMatchObject({
    codex: { status: 'ok', checkedAt: now },
    agy: { status: 'error', error: 'command_failed', checkedAt: now },
    ds: { status: 'ok', checkedAt: now },
  })
  expect(get).toHaveBeenCalledTimes(4)
  expect(runAgy).toHaveBeenCalledTimes(4)
  now += 14_999
  expect(await quota(true)).toMatchObject({
    codex: { ...forced.codex, retryAfterMs: 1 }, agy: { ...forced.agy, retryAfterMs: 1 }, ds: { ...forced.ds, retryAfterMs: 1 },
  })
  expect(get).toHaveBeenCalledTimes(4)
  expect(runAgy).toHaveBeenCalledTimes(4)
  now += 1
  failAgy = false
  expect(await quota(true)).toMatchObject({ agy: { status: 'ok', checkedAt: now } })
  expect(get).toHaveBeenCalledTimes(6)
  expect(runAgy).toHaveBeenCalledTimes(6)
})

it('uses only the supported credential sources and refuses to run /usage on an old CLI', async () => {
  const home = await profile()
  const dsh = join(home, '.dsh')
  await writeFile(join(dsh, '.credentials.yaml'), 'DEEPSEEK_API_KEY=ignored')
  await writeFile(join(home, '.bashrc'), 'DEEPSEEK_API_KEY=ignored')
  const get = vi.fn<typeof fetch>(async () => Response.json(balance))
  const runAgy = vi.fn(async () => '1.1.11-rc.1')
  expect(await createQuotaService({ runGrok, home, fetch: get, env: {}, runAgy })()).toMatchObject({
    codex: { status: 'unconfigured' }, ds: { status: 'unconfigured' }, agy: { status: 'error', error: 'version_old' },
  })
  expect(get).not.toHaveBeenCalled()
  expect(runAgy.mock.calls).toEqual([[['--version'], expect.any(AbortSignal)]])

  await writeFile(join(dsh, 'fleet-secrets.env'), 'OTHER_KEY=ignored\r\nDEEPSEEK_API_KEY="fixture-file"\r\nOTHER_KEY=ignored')
  const override = join(home, 'profile')
  await mkdir(override)
  await writeFile(join(override, 'fleet-secrets.env'), 'DEEPSEEK_API_KEY=fixture-profile')
  await mockAuth(home)
  await createQuotaService({ runGrok, home, env: {}, fetch: get, runAgy })()
  await createQuotaService({ runGrok, home, env: { DSH_HOME: override }, fetch: get, runAgy })()
  await createQuotaService({ runGrok, home, env: { DSH_HOME: override, DEEPSEEK_API_KEY: 'fixture-env' }, fetch: get, runAgy })()

  const authChecks = get.mock.calls.filter(([url]) => url === codexUrl).map(([, options]) => {
    const headers = new Headers(options?.headers)
    return options?.redirect === 'error' && headers.get('authorization') === 'Bearer fixture-codex' &&
      headers.get('chatgpt-account-id') === 'fixture-account' && headers.get('user-agent') === 'codex-cli'
  })
  expect(authChecks).toEqual([true, true, true])
  const expectedSources = ['fixture-file', 'fixture-profile', 'fixture-env']
  expect(get.mock.calls.filter(([url]) => url === dsUrl).map(([, options], i) =>
    options?.redirect === 'error' && new Headers(options.headers).get('authorization') === `Bearer ${expectedSources[i]}`))
    .toEqual([true, true, true])
})

it('probes providers independently, redacts arbitrary failures, and caps the error cache at one minute', async () => {
  const home = await profile()
  await mockAuth(home)
  let now = 120
  const requested = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  const dispatched = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController()
    void ready.promise.then(() => controller.abort())
    return controller.signal
  })
  const get = vi.fn<typeof fetch>(async (url, options) => {
    if (url === dsUrl) { requested.resolve(); return Response.json(balance) }
    return new Promise<Response>((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('fixture private network diagnostic')), { once: true })
    })
  })
  const agyStarted = Promise.withResolvers<void>()
  const runAgy = vi.fn(async (args: string[], signal: AbortSignal) => {
    if (args[0] === '--version') return 'Antigravity CLI 2.0.0'
    agyStarted.resolve()
    return new Promise<string>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('fixture private CLI diagnostic')), { once: true })
    })
  })
  const quota = createQuotaService({ runGrok, home, env: { DEEPSEEK_API_KEY: 'fixture-deepseek' }, fetch: get, runAgy, now: () => now })
  const result = quota()
  await Promise.all([requested.promise, agyStarted.promise, vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2))])
  expect(dispatched.mock.calls).toEqual([[8_000], [20_000], [20_000], [8_000]])
  ready.resolve()
  const view = await result
  expect(JSON.stringify(view)).not.toContain('fixture private')
  expect(view).toMatchObject({
    codex: { status: 'error', error: 'timeout', checkedAt: now },
    agy: { status: 'error', error: 'timeout', checkedAt: now },
    ds: { ...parseDeepSeekQuota(balance), checkedAt: now },
  })
  now += 59_999
  expect(await quota()).toEqual(view)
  expect(get).toHaveBeenCalledTimes(2)
  dispatched.mockRestore()
  get.mockResolvedValueOnce(Response.json(codex))
  runAgy.mockResolvedValueOnce('1.2.1').mockResolvedValueOnce(agy)
  now += 1
  expect(await quota()).toMatchObject({ codex: { status: 'ok', checkedAt: now }, agy: { status: 'ok', checkedAt: now }, ds: { status: 'ok', checkedAt: 120 } })
  expect(get).toHaveBeenCalledTimes(3)
})

it('waits for a first-load probe instead of reporting a false failure', async () => {
  const home = await profile()
  const late = Promise.withResolvers<string>()
  const runAgy = vi.fn(async (args: string[]) => args[0] === '--version' ? '1.2.1' : late.promise)
  const quota = createQuotaService({ runGrok, home, env: {}, fetch: async () => Response.json(balance), runAgy, now: () => 100 })
  setTimeout(() => late.resolve(agy), 100)
  const initial = await quota()
  expect(initial.agy).toMatchObject({ status: 'ok', checkedAt: 100 })
  expect(initial.codex).toMatchObject({ status: 'unconfigured' })
})

it('publishes fast sources during a stuck CLI probe, retains its last success and isolates forced refreshes', async () => {
  const home = await profile()
  let now = 100
  const cli = new AbortController()
  const late = Promise.withResolvers<string>()
  const runAgy = vi.fn(async (args: string[]) => args[0] === '--version' ? '1.2.1' : now === 100 ? agy : late.promise)
  const get = vi.fn<typeof fetch>(async () => Response.json(balance))
  const quota = createQuotaService({ runGrok, home, env: { DEEPSEEK_API_KEY: 'fixture' }, fetch: get, runAgy, now: () => now })
  const initial = await quota()
  expect(initial.agy.status).toBe('ok')
  now += 300_000
  const timeout = AbortSignal.timeout
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 20_000 ? cli.signal : timeout(ms))
  const [first, second] = await Promise.all([quota(), quota()])
  expect(first).toEqual(second)
  expect(first).toMatchObject({
    agy: { status: 'ok', refreshing: true, stale: true, lastSuccessAt: 100, windows: initial.agy.windows },
    ds: { status: 'ok', checkedAt: now, refreshing: false },
  })
  expect(runAgy).toHaveBeenCalledTimes(4)
  expect(get).toHaveBeenCalledTimes(2)
  now++
  const forced = await quota(true, 'ds')
  expect(forced.ds).toMatchObject({ checkedAt: now, retryAfterMs: 15_000 })
  expect(forced.agy.refreshing).toBe(true)
  expect(get).toHaveBeenCalledTimes(3)
  cli.abort()
  const failed = await quota()
  expect(failed.agy).toMatchObject({ status: 'error', error: 'timeout', refreshing: false,
    windows: initial.agy.windows, lastSuccessAt: 100, stale: true })
  late.resolve('invalid late response')
  expect((await quota()).agy).toEqual(failed.agy)
  expect(runAgy).toHaveBeenCalledTimes(4)
})

it('uses only fresh provider windows for dispatch and avoids probing in cached mode', async () => {
  let now = 100
  const runAgy = vi.fn(async (args: string[]) => args[0] === '--version' ? 'agy 1.1.11' : 'Gemini\t5h\t2%')
  const quota = createQuotaService({ runGrok, home: await profile(), env: {}, now: () => now, runAgy })
  expect(quotaWarning(await quota(false, 'agy', 'cached'), 'agy', 10)).toBeUndefined()
  expect(runAgy).not.toHaveBeenCalled()
  const live = await quota(false, 'agy', 'wait')
  expect(quotaWarning(live, 'agy', 10)).toContain('2%')
  expect(quotaWarning(live, 'codex', 10)).toBeUndefined()
  now += 300_001
  expect(quotaWarning(await quota(false, 'agy', 'cached'), 'agy', 10)).toBeUndefined()
  expect(runAgy).toHaveBeenCalledTimes(2)
})

it('reads the Grok modal, including incremental cursor updates, without counting session or context usage', () => {
  const now = new Date(2026, 11, 22).getTime()
  const expected = {
    status: 'ok', plan: 'SuperGrok', windows: [
      { label: 'week', remainingPercent: 99, resetsAt: new Date(2026, 11, 26, 16, 27).toISOString() },
    ],
  }
  expect(parseGrokQuota(grok, now)).toEqual(expected)
  expect(parseGrokQuota('Context usage 87%\x1b[10;24H│  \x1b[1mWeekly limit (SuperGrok)\x1b[22m │' +
    '\x1b[11;24H│  │\x1b[12;24H│ ░░░░░\x1b[12;60H1% │\x1b[13;24H│ Resets: December 26, 16:27 │' +
    '\x1b[15;24HSession usage: 99%', now)).toEqual(expected)
  expect(parseGrokQuota('Weekly limit: 1%\r\nNext reset: December 26, 16:27', now)).toEqual({
    status: 'ok', windows: expected.windows,
  })
})

it('converts used percentages once, handles rollover and ignores invalid reset dates and redraws', () => {
  const now = new Date(2026, 11, 31).getTime()
  expect(parseGrokQuota([
    '每周限额（SuperGrok）', '██░ 39%', '每周限额（SuperGrok）', '已用 41.2％', '重置时间：1月2日 08:09',
    '5 小时限额：剩余 3%', '重置：12月32日 12:00', 'Monthly limit: 100% used', 'Daily limit: 0%',
  ].join('\n'), now)).toEqual({
    status: 'ok', plan: 'SuperGrok', windows: [
      { label: 'week', remainingPercent: 58.8, resetsAt: new Date(2027, 0, 2, 8, 9).toISOString() },
      { label: '5h', remainingPercent: 3 }, { label: 'month', remainingPercent: 0 }, { label: 'day', remainingPercent: 100 },
    ],
  })
  expect(parseGrokQuota('Weekly limit (private@example.invalid)\n4% remaining\nResets: December 30, 24:00'))
    .toEqual({ status: 'ok', windows: [{ label: 'week', remainingPercent: 4 }] })
  for (const text of ['', 'Weekly limit\nSession usage: 95%', 'Weekly limit: 101%', 'Weekly limit: -1%', 'No billing data available.']) {
    expect(parseGrokQuota(text)).toEqual({ status: 'error', error: 'output_invalid' })
  }
  expect(parseGrokQuota('Paste your token here…')).toEqual({ status: 'unconfigured' })
  expect(parseGrokQuota('请先登录')).toEqual({ status: 'unconfigured' })
  expect(parseGrokQuota('Login expired')).toEqual({ status: 'expired' })
})

it('isolates Grok source, coalesces refreshes and warns only for the lowest fresh remaining percentage', async () => {
  expect(quotaSources).toEqual(['codex', 'agy', 'grok', 'ds'])
  const runGrok = vi.fn(async () => grok + '\nMonthly limit: 95%')
  const runAgy = vi.fn()
  let now = 100
  const quota = createQuotaService({ home: await profile(), runGrok, runAgy, now: () => now })
  expect((await quota(false, 'grok', 'cached')).grok.checkedAt).toBe(0)
  expect(runGrok).not.toHaveBeenCalled()
  const [first, second] = await Promise.all([quota(false, 'grok'), quota(false, 'grok', 'wait')])
  expect(first).toEqual(second)
  expect(Object.keys(first)).toEqual(quotaSources)
  expect(first.grok).toMatchObject({ checkedAt: now, lastSuccessAt: now, status: 'ok', plan: 'SuperGrok' })
  expect(quotaWarning(first, 'grok', 10)).toContain('5%')
  expect(quotaWarning(first, 'grok', 5)).toBeUndefined()
  expect(runGrok).toHaveBeenCalledTimes(1)
  expect(runAgy).not.toHaveBeenCalled()
  now++
  runGrok.mockRejectedValueOnce(new Error('private diagnostic'))
  const failed = await quota(true, 'grok', 'wait')
  expect(failed.grok).toMatchObject({ stale: true, status: 'error', error: 'command_failed', windows: first.grok.windows })
  expect(JSON.stringify(failed)).not.toContain('private')
  expect(quotaWarning(failed, 'grok', 10)).toBeUndefined()
})

it('maps missing Grok and aborts the first probe without publishing late data', async () => {
  const missing = createQuotaService({ runGrok: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }) } })
  expect((await missing(false, 'grok')).grok).toMatchObject({ status: 'error', error: 'not_found' })
  const controller = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
  const late = Promise.withResolvers<string>()
  const quota = createQuotaService({ runGrok: () => late.promise })
  const pending = quota(false, 'grok')
  expect((await quota(false, 'grok', 'cached')).grok.refreshing).toBe(true)
  controller.abort()
  expect((await pending).grok).toMatchObject({ status: 'error', error: 'timeout' })
  late.resolve(grok)
  expect((await quota(false, 'grok')).grok.windows).toBeUndefined()
})

it.runIf(['linux', 'darwin'].includes(process.platform))('drives a fake Grok PTY and reaps it on success and abort without confirming other dialogs', async () => {
  const home = await profile()
  const env = { PATH: home + ':/usr/bin:/bin', TMPDIR: home, GROK_AUTH_PATH: join(home, 'fixture'), DEEPSEEK_API_KEY: 'fixture' }
  const script = join(home, 'grok')
  const pidFile = join(home, 'pid')
  const stub = `#!/usr/bin/env python3
import os, tty, time
tty.setraw(0)
assert os.isatty(1) and 'DEEPSEEK_API_KEY' not in os.environ
with open(os.path.join(os.environ['TMPDIR'], 'pid'), 'w') as f:
    f.write(str(os.getpid()))
os.write(1, b'\\x1b[6n')
assert os.read(0, 32) == b'\\x1b[1;1R'
print('Grok Build ❯', flush=True)
assert os.read(0, 32) == b'/usage'
`
  await writeFile(script, stub + `print('❯ /usage View usage', flush=True)
assert os.read(0, 32) == b'\\r'
print('Weekly limit: 1%', flush=True)
time.sleep(.05)
print('Next reset: December 26, 16:27', flush=True)
time.sleep(10)
`, { mode: 0o755 })
  const probe = () => createQuotaService({ env, home })(false, 'grok', 'wait')
  expect((await probe()).grok.status).toBe('unconfigured')
  await writeFile(env.GROK_AUTH_PATH, '')
  expect((await probe()).grok.windows).toEqual([{ label: 'week', remainingPercent: 99, resetsAt: expect.any(String) }])
  const stopped = async () => {
    const pid = Number(await readFile(pidFile, 'utf8'))
    expect(() => process.kill(pid, 0)).toThrowError(/ESRCH/)
  }
  await stopped()
  await writeFile(script, stub + `print('Opt in?', flush=True)
if os.read(0, 1):
    open(os.path.join(os.environ['TMPDIR'], 'confirmed'), 'w').close()
`)
  await rm(pidFile)
  await expect(runGrokUsage(env, home, AbortSignal.timeout(800))).rejects.toMatchObject({ name: 'TimeoutError' })
  await expect(readFile(join(home, 'confirmed'))).rejects.toMatchObject({ code: 'ENOENT' })
  await stopped()
})
