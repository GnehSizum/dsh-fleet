import { accessSync, closeSync, constants, fstatSync, openSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AcpTransport } from '../executors/acp.ts'
import { AgyCapabilityGuard, probeAgyGuard } from '../executors/guard.ts'
import { processIdentity, signalProcessGroup } from '../executors/process.ts'
import { cageEnv, privateHome, secretTool, type TokenProvider } from './agy-oauth.ts'
import { cageRuntime, hasLinuxBwrap, LinuxBwrapCage } from './linux-bwrap.ts'
import { agySandbox, planSandbox } from './sandbox.ts'

export const hasAgyCage = hasLinuxBwrap
export const cageCwd = '/tmp/review'

export function executable(path: string) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function hasCageRuntime(requireLookup = true) {
  try {
    if ((requireLookup && !executable(secretTool)) || !executable('/bin/sh')) return false
    for (const path of cageRuntime) {
      accessSync(path, constants.R_OK)
      if (!statSync(path).isFile()) return false
    }
    accessSync('/tmp', constants.W_OK | constants.X_OK)
    return true
  } catch { return false }
}

// Pin both files through spawn. Never mount the containing directories, settings or keyring.
export function openPrivateFile(path: string, binary = false) {
  if (realpathSync(path) !== path) throw new Error('unsafe path')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && stat.size > 0 &&
        (binary ? (stat.mode & 0o122) === 0o100 : (stat.mode & 0o477) === 0o400)) return fd
    throw new Error('unsafe file')
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function agyCage(worktree?: string, probe?: string[], purpose: 'acp' | 'canary' = 'acp') {
  return new LinuxBwrapCage({
    binaryPath: '/agy', command: probe ?? ['acp'], worktree, probe: !!probe, emptyCwd: cageCwd,
    testTools: !!worktree && !probe && purpose === 'acp',
    directories: ['/tmp/home', '/tmp/home/.gemini', '/tmp/data', cageCwd],
  })
}

export function cageArgs(worktree?: string, probe?: string[]) {
  return agyCage(worktree, probe).buildCageArgs()
}

export function spawnCagedAgy(provider?: TokenProvider): AcpTransport {
  return spawnCage(undefined, undefined, provider)
}

export function spawnWorktreeAgy(cwd: string, provider?: TokenProvider): AcpTransport {
  return spawnCage(cwd, undefined, provider)
}

// Probe the same pinned installation without host HOME, network, credentials or worker files.
export function worktreeGuard() {
  return new AgyCapabilityGuard({ PATH: join(homedir(), '.local/bin') }, env =>
    probeAgyGuard(env, async (_, args, options) => {
      const child = spawnCage(undefined, args)
      const timer = setTimeout(() => child.signal('SIGKILL'), options.timeout)
      let stdout = ''
      child.output.setEncoding('utf8').on('data', chunk => {
        if (stdout.length <= options.maxBuffer) stdout += chunk
        if (stdout.length > options.maxBuffer) child.signal('SIGKILL')
      })
      child.input.end()
      const { code, error, stderr } = await child.closed.finally(() => clearTimeout(timer))
      if (code !== 0 || error || stdout.length > options.maxBuffer) throw new Error('Caged probe failed')
      return { stdout, stderr }
    }))
}

function spawnCage(cwd?: string, probe?: string[], provider?: TokenProvider): AcpTransport {
  const cage = agyCage(cwd, probe)
  const { args, receipt } = planSandbox({
    fsMode: cwd ? 'workspace-write' : 'read-only', requiredTier: 'os-enforced-fs',
    gitMetadataPolicy: 'protected', tempDirPolicy: 'private', pathPolicy: cwd ? 'worktree' : 'empty',
    credentialPolicy: probe ? 'none' : 'oauth-copy', ...(probe && { networkPolicy: 'offline' }),
  }, agySandbox, cage)
  const binary = openPrivateFile(join(homedir(), '.local/bin/agy'), true)
  let auth: ReturnType<typeof privateHome> | undefined
  try {
    // The capability guard can be cached across changes to host dependencies.
    if (!probe && !hasCageRuntime(!provider)) throw Error('Agy 外笼运行依赖不可用')
    auth = probe ? undefined : privateHome(provider)
    let error: Error | undefined
    const onError = (cause: Error) => { error = cause }
    const child = cage.spawn(args, binary, auth?.fd, cageEnv, onError)
    let stderr = ''
    child.stdin?.on('error', onError)
    child.stdout?.on('error', onError)
    child.stderr?.on('error', onError).setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536) })
    const identity = cwd ? processIdentity(child.pid) : undefined
    child.once('exit', () => signalProcessGroup(child, 'SIGKILL'))
    child.once('error', onError)
    const closed = new Promise<Awaited<AcpTransport['closed']>>(resolve => {
      child.once('close', code => {
        const cleanupFailed = auth && !auth.cleanup()
        resolve({ code, stderr, error: cleanupFailed ? Error('Agy 临时 HOME 清理失败') : error, cleanupFailed })
      })
    })
    return { sandboxReceipt: receipt, isolation: cwd ? 'bwrap-worktree' : undefined, identity, input: child.stdin!, output: child.stdout!,
      closed, signal: signal => signalProcessGroup(child, signal) }
  } catch (error) {
    auth?.cleanup()
    throw error
  } finally {
    closeSync(binary)
    if (auth) closeSync(auth.fd)
  }
}
