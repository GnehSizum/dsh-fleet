import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import type { AcpTransport } from '../executors/acp.ts'
import { AgyCapabilityGuard, probeAgyGuard } from '../executors/guard.ts'
import { processIdentity, signalProcessGroup } from '../executors/process.ts'
import { cageEnv, privateHome, type TokenProvider } from './agy-oauth.ts'

const bwrap = '/usr/bin/bwrap'
export const cageCwd = '/tmp/review'

export function hasAgyCage() {
  if (process.platform !== 'linux' || process.arch !== 'x64') return false
  try {
    accessSync(bwrap, constants.X_OK)
    return true
  } catch {
    return false
  }
}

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

// Bind mounts include nested mounts and preserve hard links. Refuse aliases
// to host files before handing the exclusive ticket directory to the worker.
function checkWorktree(cwd: string) {
  if (realpathSync(cwd) !== cwd || cwd === '/' || !lstatSync(join(cwd, '.git')).isFile()) {
    throw new Error('Expected canonical linked worktree')
  }
  for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')) {
    const path = line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
    if (path.startsWith(cwd + '/')) throw new Error('Nested worktree mount')
  }
  function visit(dir: string) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) visit(path)
      else if (!stat.isSymbolicLink() && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe worktree entry')
    }
  }
  visit(cwd)
}

export function cageArgs(worktree?: string, probe?: string[]) {
  const libs = ['libresolv.so.2', 'libpthread.so.0', 'libm.so.6', 'libdl.so.2', 'librt.so.1', 'libc.so.6']
  const runtime = ['/lib64/ld-linux-x86-64.so.2', ...libs.map(name => '/lib/x86_64-linux-gnu/' + name),
    '/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt']
  return ['--die-with-parent', '--new-session', '--unshare-all', ...(probe ? [] : ['--share-net']), '--cap-drop', 'ALL',
    '--proc', '/proc', '--dev', '/dev', '--perms', '0700', '--tmpfs', '/tmp',
    ...['/tmp/home', '/tmp/home/.gemini', '/tmp/data', cageCwd].flatMap(dir => ['--perms', '0700', '--dir', dir]),
    ...runtime.flatMap(path => ['--ro-bind', path, path]),
    '--ro-bind-fd', '4', '/agy', ...(probe ? [] : ['--bind-fd', '5', '/tmp/home']),
    ...(worktree || probe ? ['--ro-bind', '/bin/sh', '/bin/sh'] : []),
    ...(worktree ? [
      '--bind-fd', '6', worktree,
      // Protect the linked-worktree pointer. Git's shared directory remains outside.
      '--ro-bind-fd', '7', join(worktree, '.git'),
    ] : []),
    '--remount-ro', '/',
    '--seccomp', '3', '--chdir', worktree ?? cageCwd, '--', '/agy', ...(probe ?? ['acp'])]
}

// Sharing the network namespace also shares abstract Unix sockets. Restrict
// socket(2) to IPv4/IPv6, reject compat ABIs and alternate io_uring creation.
function socketFilter() {
  // Linux x86_64 classic BPF: opcode, true jump, false jump, operand.
  const rules = [
    [0x20, 0, 0, 4], // seccomp_data.arch
    [0x15, 0, 7, 0xc000003e], // AUDIT_ARCH_X86_64
    [0x20, 0, 0, 0], // syscall number
    [0x35, 5, 0, 0x40000000], // x32
    [0x15, 4, 0, 425], // io_uring_setup
    [0x15, 0, 4, 41], // socket
    [0x20, 0, 0, 16], // args[0]
    [0x15, 2, 0, 2], // AF_INET
    [0x15, 1, 0, 10], // AF_INET6
    [0x06, 0, 0, 0x00050001], // EPERM
    [0x06, 0, 0, 0x7fff0000], // ALLOW
  ]
  const filter = Buffer.alloc(rules.length * 8)
  rules.forEach(([op, yes, no, value], i) => {
    filter.writeUInt16LE(op, i * 8)
    filter[i * 8 + 2] = yes
    filter[i * 8 + 3] = no
    filter.writeUInt32LE(value, i * 8 + 4)
  })
  return filter
}

export function spawnCagedAgy(provider?: TokenProvider): AcpTransport {
  return spawnCage(undefined, undefined, provider)
}

export function spawnWorktreeAgy(cwd: string, provider?: TokenProvider): AcpTransport {
  checkWorktree(cwd)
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
  if (!hasAgyCage()) throw new Error('bwrap unavailable')
  const home = homedir()
  const binary = openPrivateFile(join(home, '.local/bin/agy'), true)
  const files = [binary]
  let auth: ReturnType<typeof privateHome> | undefined
  try {
    auth = probe ? undefined : privateHome(provider)
    if (auth) files.push(auth.fd)
    if (cwd) {
      files.push(openSync(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW))
      files.push(openSync(join(cwd, '.git'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))
    }
    const child = spawn(bwrap, cageArgs(cwd, probe), {
      cwd: '/', detached: true, stdio: ['pipe', 'pipe', probe ? 'pipe' : 'ignore', 'pipe', ...files],
      env: { ...(cwd && { PATH: '/bin' }), ...cageEnv },
    })
    let stderr = ''
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536) })
    const identity = cwd ? processIdentity(child.pid) : undefined
    child.once('exit', () => signalProcessGroup(child, 'SIGKILL'))
    let error: Error | undefined
    child.once('error', cause => { error = cause })
    const filter = child.stdio[3] as Writable
    filter.on('error', cause => { error = cause })
    filter.end(socketFilter())
    const closed = new Promise<Awaited<AcpTransport['closed']>>(resolve => {
      child.once('close', code => {
        if (auth && !auth.cleanup()) error = Error('Agy 临时 HOME 清理失败')
        resolve({ code, stderr, error })
      })
    })
    return { isolation: cwd ? 'bwrap-worktree' : undefined, identity, input: child.stdin!, output: child.stdout!,
      closed, signal: signal => signalProcessGroup(child, signal) }
  } catch (error) {
    auth?.cleanup()
    throw error
  } finally {
    for (const fd of files) closeSync(fd)
  }
}
