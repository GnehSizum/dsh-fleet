import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, openSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import type { AcpTransport } from '../executors/acp.ts'
import { signalProcessGroup } from '../executors/process.ts'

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

export function cageArgs() {
  const libs = ['libresolv.so.2', 'libpthread.so.0', 'libm.so.6', 'libdl.so.2', 'librt.so.1', 'libc.so.6']
  const runtime = ['/lib64/ld-linux-x86-64.so.2', ...libs.map(name => '/lib/x86_64-linux-gnu/' + name),
    '/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt']
  return ['--die-with-parent', '--new-session', '--unshare-all', '--share-net', '--cap-drop', 'ALL',
    '--proc', '/proc', '--dev', '/dev', '--perms', '0700', '--tmpfs', '/tmp',
    ...['/tmp/home', '/tmp/home/.gemini', '/tmp/data', cageCwd].flatMap(dir => ['--perms', '0700', '--dir', dir]),
    ...runtime.flatMap(path => ['--ro-bind', path, path]),
    '--ro-bind-fd', '4', '/agy', '--ro-bind-fd', '5', '/adc.json', '--remount-ro', '/',
    '--seccomp', '3', '--chdir', cageCwd, '--', '/agy', 'acp']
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

export function spawnCagedAgy(): AcpTransport {
  if (!hasAgyCage()) throw new Error('bwrap unavailable')
  const home = homedir()
  const binary = openPrivateFile(join(home, '.local/bin/agy'), true)
  let auth: number | undefined
  try {
    auth = openPrivateFile(join(home, '.config/dsh-fleet/agy-verifier-adc.json'))
    const child = spawn(bwrap, cageArgs(), {
      cwd: '/', detached: true, stdio: ['pipe', 'pipe', 'ignore', 'pipe', binary, auth],
      env: { HOME: '/tmp/home', TMPDIR: '/tmp', ANTIGRAVITY_APP_DATA_DIR: '/tmp/data',
        AGY_CLI_DISABLE_AUTO_UPDATE: '1', AGY_ADC_AUTH: '1', GOOGLE_APPLICATION_CREDENTIALS: '/adc.json' },
    })
    let error: Error | undefined
    child.once('error', cause => { error = cause })
    const filter = child.stdio[3] as Writable
    filter.on('error', cause => { error = cause })
    filter.end(socketFilter())
    const closed = new Promise<Awaited<AcpTransport['closed']>>(resolve => {
      child.once('close', code => resolve({ code, stderr: '', error }))
    })
    return { input: child.stdin!, output: child.stdout!, closed, signal: signal => signalProcessGroup(child, signal) }
  } finally {
    closeSync(binary)
    if (auth !== undefined) closeSync(auth)
  }
}
