import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readdir, readlink, realpath } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { DeploymentConfig } from '../deployment.ts'
import { signalProcessGroup } from '../executors/process.ts'
import type { Report } from '../reports/schema.ts'
import type { DependencyMount } from '../team/dependencies.ts'
import { redact } from './redact.ts'
import type { AcceptanceCheck } from './review.ts'

type Settings = DeploymentConfig['verification']

export interface VerificationMode {
  isolation: NonNullable<Settings['isolation']>
  verificationLevel: 'isolated' | 'unisolated'
}

export function verificationMode(isolation?: Settings['isolation']): VerificationMode {
  return isolation === 'host'
    ? { isolation, verificationLevel: 'unisolated' }
    : { isolation: 'bwrap', verificationLevel: 'isolated' }
}

// Historical results lack an isolation attestation. Never infer one from current settings.
export interface HostTest extends Partial<VerificationMode> {
  command: string
  status: 'completed' | 'timeout' | 'error' | 'rejected' | 'limit'
  exitCode: number | null
  durationMs: number
  output: string
  outputHash: string | null
  truncated: boolean
}

export const totalTimeoutMs = 600_000

export function summarizeChecks(checks: AcceptanceCheck[], results: HostTest[]) {
  const acceptanceChecks = checks.map(({ id, command, expectedExitCode }) => {
    const test = results.find(test => test.command === command)
    const status = !test || test.status === 'limit' ? 'rejected'
      : test.status === 'completed' ? (test.exitCode === expectedExitCode ? 'passed' : 'failed') : test.status
    return {
      id, command, status, exitCode: test?.exitCode ?? null, expectedExitCode, duration: test?.durationMs ?? 0,
      output: test?.output ?? '', outputHash: test?.outputHash ?? null, truncated: test?.truncated ?? false,
      ...(test?.isolation && verificationMode(test.isolation)),
    }
  })
  const rejected = acceptanceChecks.filter(check => check.status === 'rejected').length
  const passed = acceptanceChecks.filter(check => check.status === 'passed').length
  return { acceptanceChecks, checksSummary: { passed, failed: checks.length - passed - rejected, rejected } }
}

// Match whole argv lists. An allowed executable alone must never authorize arbitrary flags.
export function allowedCommand(command: string, allowed: string[]) {
  return /^[a-zA-Z0-9][\w.-]*(?: +[\w./@:+-]+)*$/.test(command) &&
    allowed.some(entry => entry.trim().replace(/ +/g, ' ') === command.replace(/ +/g, ' '))
}

// A linked worktree contains a .git file. Bind its siblings by fd so a path
// swap cannot redirect bwrap to an unrelated host file. Recreate links inside
// the namespace instead of following them on the host.
async function worktreeMounts(cwd: string, mounts: DependencyMount[]) {
  const root = await open(cwd, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const pinned = '/proc/self/fd/' + root.fd
  const links: string[] = []
  try {
    if (await realpath(pinned) !== await realpath(cwd)) throw new Error('Worktree changed')
    for (const entry of await readdir(pinned, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const path = join(pinned, entry.name)
      if (entry.isSymbolicLink()) {
        links.push('--symlink', await readlink(path), '/work/' + entry.name)
        continue
      }
      if (!entry.isDirectory() && !entry.isFile()) throw new Error('Unsupported worktree entry')
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      mounts.push({ path: entry.name, handle })
      const stat = await handle.stat()
      if (!stat.isDirectory() && !stat.isFile()) throw new Error('Worktree entry changed')
    }
    return links
  } finally {
    await root.close()
  }
}

function sandbox(cwd: string, argv: string[], mounts: DependencyMount[], links?: string[]) {
  const caches = ['TMPDIR', 'XDG_CACHE_HOME', 'npm_config_cache', 'YARN_CACHE_FOLDER', 'PIP_CACHE_DIR']
  const modules = join(dirname(process.execPath), '../lib/node_modules')
  return [
    '--unshare-all', '--die-with-parent', '--new-session', '--json-status-fd', '3',
    ...['/usr', '/bin', '/lib', '/lib64'].flatMap(path => ['--ro-bind-try', path, path]),
    '--ro-bind', process.execPath, '/tools/node',
    '--ro-bind-try', join(modules, 'npm'), '/tools/npm-lib',
    '--symlink', '/tools/npm-lib/bin/npm-cli.js', '/tools/npm',
    '--ro-bind-try', join(modules, 'pnpm'), '/tools/pnpm-lib',
    '--symlink', '/tools/pnpm-lib/bin/pnpm.mjs', '/tools/pnpm',
    '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    ...caches.flatMap(key => ['--dir', '/tmp/' + key, '--setenv', key, '/tmp/' + key]),
    '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/tools:/usr/local/bin:/usr/bin:/bin',
    ...(links ? ['--tmpfs', '/work'] : ['--ro-bind', cwd, '/work']),
    ...mounts.flatMap(({ path }, i) => ['--ro-bind-fd', String(4 + i), '/work/' + path]),
    ...(links ? [...links, '--remount-ro', '/work'] : []),
    '--chdir', '/work', '--', ...argv,
  ]
}

function execute(cwd: string, command: string, timeoutMs: number, limit: number, signal: AbortSignal,
  isolated: boolean, mounts: DependencyMount[], links?: string[]): Promise<HostTest> {
  const [file, ...args] = command.split(/ +/)
  const start = performance.now()
  const child = spawn(isolated ? '/usr/bin/bwrap' : file, isolated ? sandbox(cwd, [file, ...args], mounts, links) : args, {
    cwd, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe', isolated ? 'pipe' : 'ignore', ...mounts.map(m => m.handle.fd)],
    env: {
      PATH: process.env.PATH?.split(delimiter).filter(path =>
        isAbsolute(path) && path !== cwd && !path.startsWith(cwd + '/')).join(delimiter) || '/usr/bin:/bin',
      CI: '1', npm_config_offline: 'true', npm_config_userconfig: '/dev/null', YARN_ENABLE_NETWORK: '0',
      COREPACK_ENABLE_NETWORK: '0', PIP_NO_INDEX: '1', GOPROXY: 'off', CARGO_NET_OFFLINE: 'true',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '',
    },
  })
  const hash = createHash('sha256')
  let bytes = 0
  const chunks: Buffer[] = []
  function collect(chunk: Buffer) {
    hash.update(chunk)
    if (bytes < limit) chunks.push(chunk.subarray(0, limit - bytes))
    bytes += chunk.length
  }
  child.stdout!.on('data', collect)
  child.stderr!.on('data', collect)
  let lifecycle = ''
  child.stdio[3]?.on('data', chunk => { lifecycle += chunk })
  return new Promise(resolve => {
    let status: HostTest['status'] = 'completed'
    function stop() {
      signalProcessGroup(child, 'SIGKILL')
      child.stdout!.destroy()
      child.stderr!.destroy()
    }
    const timer = setTimeout(() => {
      status = 'timeout'
      stop()
    }, timeoutMs)
    signal.addEventListener('abort', stop, { once: true })
    child.once('error', () => { status = 'error' })
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      signalProcessGroup(child, 'SIGKILL')
      // A sandbox setup/exec failure can itself return the expected nonzero code.
      if (isolated && status === 'completed' && (code === null || !lifecycle.includes('"exit-code"'))) status = 'error'
      const safe = Buffer.from(isolated && status === 'error' ? 'Linux /usr/bin/bwrap isolation or command startup failed'
        : redact(Buffer.concat(chunks).toString()))
      resolve({
        command, status, exitCode: status === 'error' ? null : code,
        durationMs: Math.round(performance.now() - start),
        output: safe.subarray(0, limit).toString().replace(/\uFFFD$/, ''),
        outputHash: hash.digest('hex'), truncated: bytes > limit || safe.length > limit,
      })
    })
  })
}

export async function runVerification(cwd: string, commands: string[], config: Settings, signal: AbortSignal,
  checkTree: (() => Promise<void>) | 'isolated', mounts: DependencyMount[] = []) {
  const results: HostTest[] = []
  if (!config.enabled) return results
  // Team integration always receives a private snapshot and stays isolated
  // even when a host explicitly opts ordinary ticket checks out.
  const mode = verificationMode(checkTree === 'isolated' ? 'bwrap' : config.isolation)
  const isolated = mode.isolation === 'bwrap'
  const deadline = performance.now() + totalTimeoutMs
  for (const command of commands) {
    signal.throwIfAborted()
    const remaining = Math.floor(deadline - performance.now())
    const limited = results.length >= Math.min(5, config.maxCommands) || remaining <= 0
    if (limited || !allowedCommand(command, config.allowedCommands)) {
      results.push({ ...mode, command: redact(command), status: limited ? 'limit' : 'rejected', exitCode: null,
        durationMs: 0, output: '', outputHash: null, truncated: false })
      continue
    }
    const entries: DependencyMount[] = []
    try {
      if (isolated && process.platform !== 'linux') throw new Error('Unsupported platform')
      const links = isolated && checkTree !== 'isolated' ? await worktreeMounts(cwd, entries) : undefined
      if (links && mounts.some(mount => entries.some(entry => entry.path === mount.path))) {
        throw new Error('Dependency path overlaps a worktree entry')
      }
      signal.throwIfAborted()
      const test = await execute(cwd, command, Math.min(config.timeoutMs, remaining), config.maxOutputBytes, signal,
        isolated, links ? [...entries, ...mounts] : mounts, links)
      results.push({ ...test, ...mode })
    } catch (error) {
      if (!isolated || signal.aborted) throw error
      results.push({ ...mode, command, status: 'error', exitCode: null, durationMs: 0, outputHash: null, truncated: false,
        output: 'Linux /usr/bin/bwrap isolation or command startup failed' })
    } finally {
      await Promise.all(entries.map(({ handle }) => handle.close()))
    }
    // Keep completed evidence on cancellation. The private read-only mount
    // cannot change between checks, unlike an ordinary ticket worktree.
    if (checkTree === 'isolated') {
      if (signal.aborted) break
      continue
    }
    signal.throwIfAborted()
    // Tests are repository code and may have changed the patch or the worktree binding.
    await checkTree()
  }
  return results
}

export function summarizeVerification(enabled: boolean, hostVerifiedTests: HostTest[], worker: Report['tests'] = [],
  antiCheatBlocked = false, isolation = hostVerifiedTests[0]?.isolation) {
  const executed = hostVerifiedTests.filter(test => test.status === 'completed' || test.status === 'timeout' || test.status === 'error')
  const skipped = !enabled ? 'disabled' : !executed.length ? 'no_commands' : null
  const normalize = (command: string) => command.trim().replace(/ +/g, ' ')
  const pairs = (tests: { command: string; exitCode: number | null }[]) =>
    new Set(tests.map(({ command, exitCode }) => JSON.stringify([normalize(command), exitCode])))
  const actual = pairs(executed)
  const reported = pairs(worker)
  // Only a host-run command missing from the worker report is contradictory. Extra worker commands are
  // unverified, not false, and must not turn a passing host test into a failed Gate 0.
  const missing = [...actual].filter(pair => !reported.has(pair))
  const unverifiedCommands = [...reported].filter(pair => !actual.has(pair)).map(pair => JSON.parse(pair)[0] as string)
  const integrityMismatch = !skipped && missing.length > 0
  const failed = hostVerifiedTests.some(test => test.status === 'timeout' || test.status === 'error' ||
    (test.status === 'completed' && test.exitCode !== 0))
  const mode = isolation && verificationMode(isolation)
  return {
    ...mode, hostVerifiedTests, integrityMismatch, unverifiedCommands,
    gate0: {
      ...mode,
      status: antiCheatBlocked ? 'failed' : skipped ? 'skipped' : failed || integrityMismatch ? 'failed' : 'passed',
      reason: antiCheatBlocked ? 'anti_cheat_blocked' : skipped ?? (failed ? 'verification_failed' : integrityMismatch ? 'integrity_mismatch' : null),
      executed: executed.length, workerReported: worker.length,
    },
  }
}
