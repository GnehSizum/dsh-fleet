import { closeSync, constants, fstatSync, openSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AcpTransport } from '../executors/acp.ts'
import { AgyCapabilityGuard, probeAgyGuard } from '../executors/guard.ts'
import { processIdentity, signalProcessGroup } from '../executors/process.ts'
import { cageEnv, privateHome, type TokenProvider } from './agy-oauth.ts'
import { hasLinuxBwrap, LinuxBwrapCage } from './linux-bwrap.ts'
import { agySandbox, planSandbox } from './sandbox.ts'

export const hasAgyCage = hasLinuxBwrap
export const cageCwd = '/tmp/review'

// Pin both files through spawn. Never mount the containing directories, settings or keyring.
export function openPrivateFile(path: string, binary = false) {
  if (realpathSync(path) !== path) throw new Error('unsafe path')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const stat = fstatSync(fd)
  if (stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && stat.size > 0 &&
      (binary ? (stat.mode & 0o122) === 0o100 : (stat.mode & 0o477) === 0o400)) return fd
  closeSync(fd)
  throw new Error('unsafe file')
}

export function agyCage(worktree?: string, probe?: string[]) {
  return new LinuxBwrapCage({
    binaryPath: '/agy', command: probe ?? ['acp'], worktree, probe: !!probe, emptyCwd: cageCwd,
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
    auth = probe ? undefined : privateHome(provider)
    let error: Error | undefined
    const onError = (cause: Error) => { error = cause }
    const child = cage.spawn(args, binary, auth?.fd, { ...(cwd && { PATH: '/bin' }), ...cageEnv }, onError)
    let stderr = ''
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536) })
    const identity = cwd ? processIdentity(child.pid) : undefined
    child.once('exit', () => signalProcessGroup(child, 'SIGKILL'))
    child.once('error', onError)
    const closed = new Promise<Awaited<AcpTransport['closed']>>(resolve => {
      child.once('close', code => {
        if (auth && !auth.cleanup()) error = Error('Agy 临时 HOME 清理失败')
        resolve({ code, stderr, error })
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
