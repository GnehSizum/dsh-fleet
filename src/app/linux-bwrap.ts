import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import type { OuterCageProvider } from './sandbox.ts'

const bwrap = '/usr/bin/bwrap'

export function hasLinuxBwrap() {
  if (process.platform !== 'linux' || process.arch !== 'x64') return false
  try {
    accessSync(bwrap, constants.X_OK)
    return true
  } catch {
    return false
  }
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

// The caller pins its executable and private HOME. The cage owns the worktree
// descriptors and filter. FD 3 = filter, 4 = binary, 5 = HOME, 6/7 = tree/git.
interface CageLayout {
  binaryPath: string
  command: string[]
  directories: string[]
  emptyCwd: string
  worktree?: string
  probe: boolean
}

export class LinuxBwrapCage implements OuterCageProvider {
  constructor(private readonly layout: CageLayout) {}

  probeCapabilities() {
    if (!hasLinuxBwrap()) return undefined
    if (this.layout.worktree !== undefined) checkWorktree(this.layout.worktree)
    return {
      tier: 'os-enforced-fs', enforcementLayer: 'outer-cage', evidence: 'bwrap-args',
      capabilities: {
        fsMode: this.layout.worktree ? 'workspace-write' : 'read-only',
        gitMetadataPolicy: 'protected', tempDirPolicy: 'private',
      },
    } as const
  }

  buildCageArgs() {
    const { binaryPath, command, directories, emptyCwd, worktree, probe } = this.layout
    const libs = ['libresolv.so.2', 'libpthread.so.0', 'libm.so.6', 'libdl.so.2', 'librt.so.1', 'libc.so.6']
    const runtime = ['/lib64/ld-linux-x86-64.so.2', ...libs.map(name => '/lib/x86_64-linux-gnu/' + name),
      '/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt']
    return ['--die-with-parent', '--new-session', '--unshare-all', ...(probe ? [] : ['--share-net']), '--cap-drop', 'ALL',
      '--proc', '/proc', '--dev', '/dev', '--perms', '0700', '--tmpfs', '/tmp',
      ...directories.flatMap(dir => ['--perms', '0700', '--dir', dir]),
      ...runtime.flatMap(path => ['--ro-bind', path, path]),
      '--ro-bind-fd', '4', binaryPath, ...(probe ? [] : ['--bind-fd', '5', '/tmp/home']),
      ...(worktree || probe ? ['--ro-bind', '/bin/sh', '/bin/sh'] : []),
      ...(worktree ? [
        '--bind-fd', '6', worktree,
        // Protect the linked-worktree pointer. Git's shared directory remains outside.
        '--ro-bind-fd', '7', join(worktree, '.git'),
      ] : []),
      '--remount-ro', '/',
      '--seccomp', '3', '--chdir', worktree ?? emptyCwd, '--', binaryPath, ...command]
  }

  spawn(args: string[], binary: number, home: number | undefined, env: NodeJS.ProcessEnv,
    onError: (cause: Error) => void) {
    const { worktree, probe } = this.layout
    if (probe !== (home === undefined) || (probe && worktree)) throw Error('Invalid cage descriptors')
    const files: number[] = []
    try {
      if (worktree) {
        files.push(openSync(worktree, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW))
        files.push(openSync(join(worktree, '.git'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))
      }
      const pinned = home === undefined ? [binary] : [binary, home, ...files]
      const child = spawn(bwrap, args, {
        cwd: '/', detached: true, stdio: ['pipe', 'pipe', probe ? 'pipe' : 'ignore', 'pipe', ...pinned],
        env,
      })
      const filter = child.stdio[3] as Writable
      filter.on('error', onError)
      filter.end(socketFilter())
      return child
    } finally {
      for (const fd of files) closeSync(fd)
    }
  }
}
