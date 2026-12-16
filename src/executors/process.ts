import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, readlinkSync } from 'node:fs'
import { redact } from '../app/redact.ts'
import type { ProbeSpec, ProcessIdentity, RunProbe } from './adapter.ts'

function linuxProcessNamespace(): string | undefined {
  try {
    return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}/${readlinkSync('/proc/self/ns/pid')}/`
  } catch {
    return undefined
  }
}

// macOS has no /proc; the kernel boot time plays the role of boot_id so a run
// recorded before a DSH restart is still recognized as this host's process.
function darwinBootPrefix(): string | undefined {
  try {
    const output = execFileSync('sysctl', ['-n', 'kern.boottime'], {
      encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    const seconds = /sec\s*=\s*(\d+)/.exec(output)?.[1]
    return seconds ? `darwin/${seconds}/` : undefined
  } catch {
    return undefined
  }
}

const processNamespace = linuxProcessNamespace()
  ?? (process.platform === 'darwin' ? darwinBootPrefix() : undefined)
export const executionHostId = `${processNamespace ?? ''}${randomUUID()}`

export function isLocalProcessHost(hostId: string): boolean {
  return hostId === executionHostId || !!processNamespace && hostId.startsWith(processNamespace)
}

export function parseProcessStat(stat: string) {
  // The parenthesized command can contain spaces and closing parentheses.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)
  return { state: fields[0], ppid: Number(fields[1]), start: fields[19] }
}

function startToken(start: string): string {
  // FNV-1a keeps lstart a stable decimal token without locale or zone parsing.
  let hash = 0xcbf29ce484222325n
  for (const byte of Buffer.from(start, 'utf8')) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(10)
}

type ProcessRead = { kind: 'running'; state: string; start: string } | { kind: 'missing' } | { kind: 'error' }

export function parseDarwinProcess({ status, stdout, stderr, error, signal }: {
  status: number | null; stdout: string; stderr: string; error?: Error; signal: NodeJS.Signals | null
}): ProcessRead {
  if (error || signal || status === null || stderr.trim()) return { kind: 'error' }
  const output = stdout.trim()
  if (status !== 0) return { kind: status === 1 && !output ? 'missing' : 'error' }
  const fields = output.split(/ +/)
  if (fields.length !== 6) return { kind: 'error' }
  const [weekday, month, day, time, year, state] = fields
  if (!/^[DIRSTUWXZ][+<NLsElVw-]*$/.test(state)) return { kind: 'error' }
  // Round-trip the C locale date to reject truncated or normalized invalid dates.
  const utc = `${weekday}, ${day.padStart(2, '0')} ${month} ${year} ${time} GMT`
  if (new Date(utc).toUTCString() !== utc) return { kind: 'error' }
  return { kind: 'running', state, start: startToken(fields.slice(0, 5).join(' ')) }
}

function readProcess(pid: number): ProcessRead {
  if (process.platform === 'darwin') {
    return parseDarwinProcess(spawnSync('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8', timeout: 2_000, env: { LC_ALL: 'C', TZ: 'UTC' },
    }))
  }
  return process.platform === 'linux' ? readLinuxProcess(pid) : { kind: 'error' }
}

export function readLinuxProcess(pid: number, read = (path: string) => readFileSync(path, 'utf8')): ProcessRead {
  try {
    const stat = read(`/proc/${pid}/stat`)
    const { state, start, ppid } = parseProcessStat(stat)
    if (!stat.startsWith(`${pid} (`) || !stat.includes(') ') || !Number.isSafeInteger(ppid) ||
        !/^[RSDZTWtXxKPI]$/.test(state) || !/^\d+$/.test(start)) return { kind: 'error' }
    return { kind: 'running', state, start }
  } catch (error) {
    return { kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error' }
  }
}

export function processIdentity(pid: number | undefined, read = readProcess): ProcessIdentity | undefined {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return
  const result = read(pid)
  if (result.kind === 'running') return { pid, pidStart: result.start }
}

const fleetProcesses = new Set<ProcessIdentity>()

export function trackFleetProcess(child: ChildProcess): ProcessIdentity | undefined {
  const identity = processIdentity(child.pid)
  if (!identity) return
  fleetProcesses.add(identity)
  child.once('close', () => { fleetProcesses.delete(identity) })
  return identity
}

export function activeFleetProcesses(): Iterable<ProcessIdentity> {
  return fleetProcesses
}

export async function probeProcess({ hostId, pid, pidStart }: ProbeSpec): Promise<RunProbe> {
  if (!processNamespace || !isLocalProcessHost(hostId) || pid === null ||
      !Number.isSafeInteger(pid) || pid <= 0 || !pidStart || !/^\d+$/.test(pidStart)) return 'unknown'
  return processStatus(readProcess(pid), pidStart)
}

export function processStatus(result: ProcessRead, pidStart: string): RunProbe {
  if (result.kind === 'error') return 'unknown'
  if (result.kind === 'missing' || result.start !== pidStart) return 'gone'
  // A zombie already exited; keep the previous Linux/macOS behavior of releasing its lease.
  return result.state === 'Z' || result.state === 'X' || result.state === 'x' ? 'gone' : 'alive'
}

export type ProcessStopCode = 'cancelled' | 'timeout' | 'idle_timeout' | 'policy_violation'

export class ProcessStop extends Error {
  evidence?: string

  constructor(readonly code: ProcessStopCode, message: string) {
    super(message)
  }
}

export function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    // Linux process group. Include subprocesses started by the CLI or Git.
    process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal)
  }
}

interface Options {
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
  input?: string
  env?: NodeJS.ProcessEnv
  onStdout?: (chunk: string) => void
}

export function runProcess(command: string, args: string[], options: Options) {
  const { cwd, timeoutMs, signal, input, env, onStdout } = options
  signal?.throwIfAborted()
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const identity = trackFleetProcess(child)
  let stopError: Error | undefined
  let killTimer: NodeJS.Timeout | undefined
  let stdout = ''
  let stderr = ''

  function stop(error: Error): void {
    if (stopError) return
    stopError = error
    signalProcessGroup(child, 'SIGTERM')
    killTimer = setTimeout(() => signalProcessGroup(child, 'SIGKILL'), 5_000)
  }

  const onAbort = () => stop(signal?.reason instanceof ProcessStop
    ? signal.reason
    : new ProcessStop('cancelled', 'Cancelled'))
  const timer = setTimeout(() => stop(new ProcessStop('timeout', `Timed out after ${timeoutMs} ms`)), timeoutMs)
  signal?.addEventListener('abort', onAbort, { once: true })

  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on('error', (error) => { stopError ??= error })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      try {
        if (onStdout) onStdout(chunk)
        else stdout += chunk
      } catch (error) {
        stop(error instanceof Error ? error : new Error(String(error)))
      }
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4_000)
    })
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') stop(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      signalProcessGroup(child, 'SIGKILL')
      if (stopError instanceof ProcessStop && !stopError.evidence && stderr.trim()) {
        stopError.evidence = redact(stderr).trim().slice(-1_000)
      }
      if (stopError) reject(stopError)
      else resolve({ code, stdout, stderr })
    })
  })
  child.stdin.end(input)
  return { done, stop, identity }
}
