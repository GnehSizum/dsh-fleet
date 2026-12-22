import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { redact } from '../app/redact.ts'

export type GuardProbeResult =
  | { ok: true; version: string; features: string[]; disableArgs: string[] }
  | { ok: false; code: string; message: string }

export interface GuardProbe {
  ensure(): Promise<{ ok: true; version?: string } | { ok: false; code: string; message: string }>
}

export type AgyProbeResult =
  | { ok: true; version: string }
  | { ok: false; code: string; message: string }

type RunCommand = (
  file: string, args: string[], options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; encoding: 'utf8' },
) => Promise<{ stdout: string; stderr?: string }>

const defaultRun: RunCommand = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout, stderr) => {
    if (error) {
      ;(error as Error & { stderr?: string }).stderr ??= String(stderr ?? '')
      reject(error)
      return
    }
    resolve({ stdout: String(stdout), stderr: String(stderr ?? '') })
  })
})

const probeTimeoutMs = 3_000
const probeMaxBuffer = 64 * 1024
const multiAgentPrefix = 'multi_agent'

export async function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const directories = (env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const directory of directories) {
    const candidate = join(directory, command)
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // Keep looking in the remaining PATH entries.
    }
  }
  return undefined
}

async function configDigest(env: NodeJS.ProcessEnv): Promise<string> {
  const directories = [env.CODEX_HOME, env.HOME ? join(env.HOME, '.codex') : undefined].filter((value): value is string => !!value)
  for (const directory of directories) {
    const path = join(directory, 'config.toml')
    try {
      return createHash('sha256').update(path).update('\0').update(await readFile(path)).digest('hex')
    } catch {
      // Try the next conventional config location.
    }
  }
  return 'none'
}

export async function codexFingerprint(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const executable = await resolveExecutable('codex', env)
  if (!executable) return 'missing'
  let binary = executable
  try {
    const info = await stat(executable)
    binary = `${await realpath(executable)}:${info.size}:${info.mtimeMs}:${info.ino}`
  } catch {
    // Keep the resolved path as the key when stat is unavailable.
  }
  const config = await configDigest(env)
  return createHash('sha256').update(binary).update('\0').update(config).digest('hex')
}

export async function probeCodexGuard(env: NodeJS.ProcessEnv = process.env, run: RunCommand = defaultRun): Promise<GuardProbeResult> {
  const executable = await resolveExecutable('codex', env)
  if (!executable) {
    return { ok: false, code: 'nested_guard_unavailable', message: '未找到 Codex CLI，无法确认内部多代理已禁用，拒绝派工' }
  }
  const options = { timeout: probeTimeoutMs, maxBuffer: probeMaxBuffer, env, encoding: 'utf8' as const }
  try {
    const [{ stdout: versionOutput }, { stdout: featuresOutput }] = await Promise.all([
      run(executable, ['--version'], options),
      run(executable, ['features', 'list'], options),
    ])
    const version = versionOutput.trim().split(/\r?\n/, 1)[0].slice(0, 160)
    if (!version) throw new Error('missing version output')
    const features = [...new Set(featuresOutput.split(/\r?\n/)
      .map(line => line.trim().split(/\s+/, 1)[0])
      .filter(name => name && !name.startsWith('#')))]
    const multiAgent = features.filter(name => name.startsWith(multiAgentPrefix))
    if (!multiAgent.includes('multi_agent')) {
      return { ok: false, code: 'nested_guard_unavailable',
        message: 'Codex CLI 未提供可确认的 multi_agent 关闭能力，拒绝派工' }
    }
    return {
      ok: true, version, features: multiAgent,
      disableArgs: multiAgent.flatMap(name => ['--disable', name]),
    }
  } catch (error) {
    const detail = error instanceof Error ? redact(error.message).slice(0, 300) : 'probe failed'
    return { ok: false, code: 'nested_guard_unavailable',
      message: `无法探测 Codex CLI 内部多代理关闸能力：${detail}` }
  }
}

export class CodexCapabilityGuard {
  private cached?: { key: string; result: Promise<GuardProbeResult> }

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly probe: (env: NodeJS.ProcessEnv) => Promise<GuardProbeResult> = probeCodexGuard,
    private readonly fingerprint: (env: NodeJS.ProcessEnv) => Promise<string> = codexFingerprint,
  ) {}

  async ensure(): Promise<GuardProbeResult> {
    const key = await this.fingerprint(this.env).catch(() => 'unknown')
    if (this.cached?.key === key) return this.cached.result
    const pending = this.probe(this.env)
    this.cached = { key, result: pending }
    const result = await pending
    // Keep successful probes cached; let a failed probe be retried on the next dispatch.
    if (!result.ok && this.cached?.key === key && this.cached.result === pending) this.cached = undefined
    return result
  }
}

async function agyConfigDigest(env: NodeJS.ProcessEnv): Promise<string> {
  const files = [
    env.HOME ? join(env.HOME, '.gemini', 'antigravity-cli', 'settings.json') : undefined,
    env.HOME ? join(env.HOME, '.gemini', 'config', 'config.json') : undefined,
  ].filter((path): path is string => !!path)
  const digest = createHash('sha256')
  for (const path of files) {
    try {
      digest.update(path).update('\0').update(await readFile(path)).update('\0')
    } catch {
      digest.update(path).update('\0absent\0')
    }
  }
  return digest.digest('hex')
}

export async function agyFingerprint(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const executable = await resolveExecutable('agy', env)
  if (!executable) return 'missing'
  let binary = executable
  try {
    const info = await stat(executable)
    binary = `${await realpath(executable)}:${info.size}:${info.mtimeMs}:${info.ino}`
  } catch {
    // Keep the resolved path as the key when stat is unavailable.
  }
  return createHash('sha256').update(binary).update('\0').update(await agyConfigDigest(env)).digest('hex')
}

export async function probeAgyGuard(env: NodeJS.ProcessEnv = process.env, run: RunCommand = defaultRun): Promise<AgyProbeResult> {
  const executable = await resolveExecutable('agy', env)
  if (!executable) {
    return { ok: false, code: 'nested_guard_unavailable', message: '未找到 Antigravity CLI，无法确认 ACP 工具边界，拒绝派工' }
  }
  const options = { timeout: probeTimeoutMs, maxBuffer: probeMaxBuffer, env, encoding: 'utf8' as const }
  try {
    const [{ stdout: versionOutput }, { stdout: helpOutput, stderr: helpError }] = await Promise.all([
      run(executable, ['--version'], options),
      run(executable, ['acp', '--help'], options),
    ])
    const version = versionOutput.trim().split(/\r?\n/, 1)[0].slice(0, 160)
    // Go flag usage is printed to stderr; accept either stream from the CLI.
    const help = `${helpOutput}\n${helpError ?? ''}`
    if (!version || !help.includes('--stdio')) throw new Error('ACP capability missing')
    return { ok: true, version }
  } catch (error) {
    const detail = error instanceof Error ? redact(error.message).slice(0, 300) : 'probe failed'
    return { ok: false, code: 'nested_guard_unavailable',
      message: `无法确认 Antigravity ACP 能力：${detail}` }
  }
}

export class AgyCapabilityGuard {
  private cached?: { key: string; result: Promise<AgyProbeResult> }

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly probe: (env: NodeJS.ProcessEnv) => Promise<AgyProbeResult> = probeAgyGuard,
    private readonly fingerprint: (env: NodeJS.ProcessEnv) => Promise<string> = agyFingerprint,
  ) {}

  async ensure(): Promise<AgyProbeResult> {
    const key = await this.fingerprint(this.env).catch(() => 'unknown')
    if (this.cached?.key === key) return this.cached.result
    const pending = this.probe(this.env)
    this.cached = { key, result: pending }
    const result = await pending
    if (!result.ok && this.cached?.key === key && this.cached.result === pending) this.cached = undefined
    return result
  }
}
