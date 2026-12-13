import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify, stripVTControlCharacters } from 'node:util'
import type { AgyQuota, AgyWindow, CodexQuota, CodexWindow, DeepSeekQuota, FleetQuota, QuotaState } from '../quota.ts'

const codexUrl = 'https://chatgpt.com/backend-api/wham/usage'
const balanceUrl = 'https://api.deepseek.com/user/balance'
// `agy -p /usage` measures ~7 s on macOS; a cold CLI plus network needs more than 10 s.
const probeTimeoutMs = 20_000
const cacheMs = 5 * 60_000
const errorCacheMs = 60_000
const forceIntervalMs = 15_000
const runFile = promisify(execFile)
const plans = new Set([
  'free', 'go', 'plus', 'pro', 'prolite', 'pro_lite', 'team', 'business', 'enterprise',
  'edu', 'education', 'guest', 'unknown',
])

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function numericText(value: unknown): string | undefined {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text === 'string' && /^-?\d{1,16}(?:\.\d{1,12})?$/.test(text)) return text
}

function resetTime(timestamp: number): string | undefined {
  if (timestamp > 0 && timestamp <= 8.64e15) return new Date(timestamp).toISOString()
}

function codexWindow(value: unknown, fallback: string): CodexWindow | undefined {
  const data = object(value)
  if (!data) return
  const { used_percent: used, limit_window_seconds: seconds, reset_at: reset } = data
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return
  let label = fallback
  if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0) {
    if (seconds === 604_800) label = 'week'
    else if (seconds % 86_400 === 0) label = `${seconds / 86_400}d`
    else if (seconds % 3600 === 0) label = `${seconds / 3600}h`
    else if (seconds % 60 === 0) label = `${seconds / 60}m`
  }
  const resetsAt = typeof reset === 'number' ? resetTime(reset * 1000) : undefined
  return { label, usedPercent: used, remainingPercent: Math.max(0, 100 - used), ...(resetsAt && { resetsAt }) }
}

export function parseCodexQuota(value: unknown): CodexQuota {
  const data = object(value)
  const rate = object(data?.rate_limit)
  const windows = [
    codexWindow(rate?.primary_window, 'primary'), codexWindow(rate?.secondary_window, 'secondary'),
  ].filter((window) => window !== undefined)
  const credits = numericText(object(data?.credits)?.balance)
  const plan = data?.plan_type
  if (!windows.length && credits === undefined) return { status: 'error' }
  return {
    status: 'ok', windows, ...(credits !== undefined && { credits }),
    ...(typeof plan === 'string' && plans.has(plan) && { plan }),
  }
}

export function parseAgyQuota(stdout: string): AgyQuota {
  const windows: AgyWindow[] = []
  for (const line of stripVTControlCharacters(stdout).split(/\r?\n/)) {
    const columns = line.trimEnd().split('\t').map((column) => column.trim())
    const [group, window, percent, reset] = columns
    if (columns.length !== 3 && columns.length !== 4) continue
    // Usage rows can be mixed with CLI messages. Only known usage labels reach the API.
    if (!/^(?:Gemini(?: Models)?|Claude(?: and | *[+/] *)GPT(?: Models)?)$/i.test(group) ||
        !/^(?:Weekly(?: Limit Remaining)?|Five Hour(?: Limit Remaining)?|week|5h)$/i.test(window)) continue
    const match = /^(\d+(?:\.\d+)?)%?$/.exec(percent)
    if (!match || Number(match[1]) > 100) continue
    const resetsAt = reset && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(reset)
      ? resetTime(Date.parse(reset)) : undefined
    windows.push({ group, window, remainingPercent: Number(match[1]), ...(resetsAt && { resetsAt }) })
  }
  return windows.length ? { status: 'ok', windows } : { status: 'error' }
}

export function parseDeepSeekQuota(value: unknown): DeepSeekQuota {
  const entries = object(value)?.balance_infos
  if (!Array.isArray(entries)) return { status: 'error' }
  const balances = entries.flatMap((entry) => {
    const data = object(entry)
    const currency = data?.currency
    const total = numericText(data?.total_balance)
    return typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) && total !== undefined ? [{ currency, total }] : []
  })
  return balances.length ? { status: 'ok', balances } : { status: 'error' }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

async function readDeepSeekKey(env: NodeJS.ProcessEnv, home: string, signal: AbortSignal): Promise<string | undefined> {
  const key = env.DEEPSEEK_API_KEY?.trim()
  if (key) return key

  const input = createReadStream(join(env.DSH_HOME || join(home, '.dsh'), 'fleet-secrets.env'), { encoding: 'utf8', signal })
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      const match = /^\s*DEEPSEEK_API_KEY\s*=\s*(.*?)\s*$/.exec(line)
      if (!match) continue
      const value = match[1]
      const quoted = /^(["'])(.*)\1$/.exec(value)
      return (quoted ? quoted[2].trim() : value) || undefined
    }
  } catch (error) {
    if (!missing(error)) throw error
  } finally {
    lines.close()
    input.destroy()
  }
}

function supportedAgyVersion(stdout: string): boolean | undefined {
  const match = /^(?:(?:agy|antigravity(?: cli)?)(?: version)?\s+)?v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/i
    .exec(stripVTControlCharacters(stdout).trim())
  if (!match) return
  const [, major, minor, patch, prerelease] = match
  const version = [Number(major), Number(minor), Number(patch)]
  const minimum = [1, 1, 11]
  const index = version.findIndex((part, i) => part !== minimum[i])
  return index < 0 ? !prerelease : version[index] > minimum[index]
}

function cached<T extends QuotaState>(probe: (signal: AbortSignal) => Promise<T>, now: () => number, failure: T) {
  let result: { value: T; checkedAt: number; until: number } | undefined
  let pending: Promise<NonNullable<typeof result>> | undefined
  let forceAfter = -Infinity
  return async (force: boolean) => {
    if (pending) return pending
    const at = now()
    if (result && at < result.until && (!force || at < forceAfter)) return result
    if (force) forceAfter = at + forceIntervalMs
    return pending = probe(AbortSignal.timeout(probeTimeoutMs)).catch(() => failure).then((value) => {
      const checkedAt = now()
      const ttl = value.status === 'error' || value.status === 'expired' ? errorCacheMs : cacheMs
      return result = { value, checkedAt, until: checkedAt + ttl }
    }).finally(() => { pending = undefined })
  }
}

type QuotaDependencies = {
  env?: NodeJS.ProcessEnv
  home?: string
  fetch?: typeof fetch
  runAgy?: (args: string[], signal: AbortSignal) => Promise<string>
  now?: () => number
}

export function createQuotaService({
  env = process.env, home = homedir(), fetch: get = fetch, now = Date.now,
  runAgy = async (args, signal) => {
    const childEnv = { ...env }
    delete childEnv.DEEPSEEK_API_KEY
    const { stdout } = await runFile('agy', args, { signal, env: childEnv, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 })
    return stdout
  },
}: QuotaDependencies = {}): (force?: boolean) => Promise<FleetQuota> {
  const codex = cached<CodexQuota>(async (signal) => {
    let auth: unknown
    try {
      auth = JSON.parse(await readFile(join(home, '.codex', 'auth.json'), { encoding: 'utf8', signal }))
    } catch (error) {
      if (missing(error)) return { status: 'unconfigured' }
      throw error
    }
    const tokens = object(object(auth)?.tokens)
    const token = tokens?.access_token
    const accountId = tokens?.account_id
    if (typeof token !== 'string' || !token.trim() || typeof accountId !== 'string' || !accountId.trim()) {
      return { status: 'unconfigured' }
    }
    const response = await get(codexUrl, {
      signal, redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'chatgpt-account-id': accountId, 'User-Agent': 'codex-cli' },
    })
    if (!response.ok) {
      await response.body?.cancel()
      return response.status === 401 || response.status === 403 ? { status: 'expired' }
        : { status: 'error', error: 'request_failed' }
    }
    const quota = parseCodexQuota(await response.json())
    return quota.status === 'ok' ? quota : { status: 'error', error: 'output_invalid' }
  }, now, { status: 'error', error: 'request_failed' })

  const agy = cached<AgyQuota>(async (signal) => {
    try {
      const supported = supportedAgyVersion(await runAgy(['--version'], signal))
      if (supported === undefined) return { status: 'error', error: 'version_unknown' }
      if (!supported) return { status: 'error', error: 'version_old' }
      const quota = parseAgyQuota(await runAgy(['-p', '/usage'], signal))
      return quota.status === 'ok' ? quota : { status: 'error', error: 'output_invalid' }
    } catch (error) {
      if (signal.aborted) return { status: 'error', error: 'timeout' }
      return { status: 'error', error: missing(error) ? 'not_found' : 'command_failed' }
    }
  }, now, { status: 'error', error: 'command_failed' })

  const ds = cached<DeepSeekQuota>(async (signal) => {
    const key = await readDeepSeekKey(env, home, signal)
    if (!key) return { status: 'unconfigured' }
    const response = await get(balanceUrl, { signal, redirect: 'error', headers: { Authorization: `Bearer ${key}` } })
    if (!response.ok) {
      await response.body?.cancel()
      return { status: 'error', error: response.status === 401 || response.status === 403 ? 'invalid_key' : 'request_failed' }
    }
    const quota = parseDeepSeekQuota(await response.json())
    return quota.status === 'ok' ? quota : { status: 'error', error: 'output_invalid' }
  }, now, { status: 'error', error: 'request_failed' })

  return async (force = false) => {
    const [codexResult, agyResult, dsResult] = await Promise.all([codex(force), agy(force), ds(force)])
    return {
      codex: { ...codexResult.value, checkedAt: codexResult.checkedAt },
      agy: { ...agyResult.value, checkedAt: agyResult.checkedAt },
      ds: { ...dsResult.value, checkedAt: dsResult.checkedAt },
    }
  }
}
