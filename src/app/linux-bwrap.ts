import { execFile, spawn, spawnSync } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Writable } from 'node:stream'
import type { OuterCageProvider } from './sandbox.ts'

const bwrap = '/usr/bin/bwrap'

export function bwrapIssue(platform = process.platform, arch: string = process.arch) {
  if (platform !== 'linux' || arch !== 'x64') return 'unsupported_platform'
  try {
    accessSync(bwrap, constants.X_OK)
  } catch {
    return 'bwrap_unavailable'
  }
}

export function hasLinuxBwrap() {
  return !bwrapIssue()
}

// Exercise user namespaces and the same seccomp program with no agent, HOME,
// worktree, inherited environment or network. Never return stderr or raw banners.
function runProbe(args: string[], filter?: Buffer) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(bwrap, args, {
      cwd: '/', env: {}, timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 4096,
    }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin?.on('error', reject).end(filter)
  })
}

function probeArgs() {
  const libs = ['/lib64/ld-linux-x86-64.so.2', '/lib/x86_64-linux-gnu/libc.so.6']
  return ['--die-with-parent', '--unshare-all', '--unshare-user', '--cap-drop', 'ALL',
    ...libs.flatMap(path => ['--ro-bind', path, path]), '--ro-bind', '/usr/bin/true', '/true',
    '--remount-ro', '/', '--seccomp', '0', '--', '/true']
}

// The scheduler and recovery need a decision before registering any adapters.
// Only run these bounded system commands after finding a viable installation.
export function startupBwrapIssue() {
  function passed(args: string[], input?: Buffer) {
    const result = spawnSync(bwrap, args, {
      cwd: '/', env: {}, input, timeout: 2000, killSignal: 'SIGKILL', stdio: ['pipe', 'ignore', 'ignore'],
    })
    return !result.error && result.status === 0
  }
  if (!passed(['--version'])) return 'version_probe_failed'
  if (!passed(probeArgs(), socketFilter())) return 'cage_probe_failed'
}

export async function bwrapPreflight(check = bwrapIssue, run = runProbe) {
  const issue = check()
  if (issue) return { available: false, reason: issue, version: null, usernsSeccomp: 'not-run' } as const
  let version: string | null = null
  try {
    const banner = await run(['--version'])
    version = /^bubblewrap (\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(banner.trim())?.[1] ?? null
  } catch {
    return { available: false, reason: 'version_probe_failed', version, usernsSeccomp: 'not-run' } as const
  }
  try {
    await run(probeArgs(), socketFilter())
    return { available: true, version, usernsSeccomp: 'passed' } as const
  } catch {
    return { available: false, reason: 'cage_probe_failed', version, usernsSeccomp: 'failed' } as const
  }
}

// Bind mounts include nested mounts and preserve hard links. Refuse aliases
// to host files before handing the exclusive ticket directory to the worker.
function checkWorktree(cwd: string, tools: ToolMount[]) {
  if (realpathSync(cwd) !== cwd || cwd === '/' || !lstatSync(join(cwd, '.git')).isFile()) {
    throw new Error('Expected canonical linked worktree')
  }
  for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')) {
    const path = line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
    if (path.startsWith(cwd + '/')) throw new Error('Nested worktree mount')
    if (tools.some(({ source }) => path === source || path.startsWith(source + '/'))) throw Error('Nested test tool mount')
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
  testTools?: boolean
}

export function bwrapProfile(layout: 'worktree' | 'empty' | 'probe') {
  return {
    tier: 'os-enforced-fs', enforcementLayer: 'outer-cage', evidence: 'bwrap-args',
    capabilities: {
      fsMode: layout === 'worktree' ? 'workspace-write' : 'read-only',
      gitMetadataPolicy: 'protected', tempDirPolicy: 'private',
      pathPolicy: layout === 'worktree' ? 'worktree' : 'empty',
      networkPolicy: layout === 'probe' ? 'offline' : 'unrestricted',
      credentialPolicy: layout === 'probe' ? 'none' : 'oauth-copy',
    },
  } as const
}

const libs = ['libresolv.so.2', 'libpthread.so.0', 'libm.so.6', 'libdl.so.2', 'librt.so.1', 'libc.so.6']
export const cageRuntime = ['/lib64/ld-linux-x86-64.so.2', ...libs.map(name => '/lib/x86_64-linux-gnu/' + name),
  '/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt']

const testCommands = ['/bin/bash', '/usr/bin/env']
const testLibraries = ['libtinfo.so.6', 'libstdc++.so.6', 'libgcc_s.so.1', 'libatomic.so.1']
  .map(name => '/lib/x86_64-linux-gnu/' + name)

interface ToolMount {
  source: string
  target: string
  cli?: string
}

// Match Gate 0's Node prefix and CLI entry points. Never search PATH or invoke a package manager on the host.
function nodeTools(): ToolMount[] {
  const modules = join(dirname(process.execPath), '../lib/node_modules')
  const tools: ToolMount[] = [
    { source: process.execPath, target: '/tools/node' },
    { source: join(modules, 'npm'), target: '/tools/npm', cli: 'bin/npm-cli.js' },
  ]
  const pnpm = join(modules, 'pnpm')
  if (existsSync(join(pnpm, 'bin/pnpm.mjs'))) tools.push({ source: pnpm, target: '/tools/pnpm', cli: 'bin/pnpm.mjs' })
  return tools
}

function checkTestTools(cwd: string, tools: ToolMount[]) {
  try {
    for (const path of [...testCommands, ...testLibraries]) {
      if (!statSync(path).isFile()) throw Error()
      accessSync(path, constants.R_OK | (testCommands.includes(path) ? constants.X_OK : 0))
    }
    for (const { source, cli } of tools) {
      if (realpathSync(source) !== source || source === cwd || source.startsWith(cwd + '/') ||
          cwd.startsWith(source + '/')) throw Error()
      const entry = cli ? join(source, cli) : source
      if (realpathSync(entry) !== entry || !lstatSync(entry).isFile()) throw Error()
      accessSync(entry, constants.R_OK | constants.X_OK)
    }
  } catch { throw Error('Agy 工作树 Bash 或 Node/npm 测试工具链不可用') }
}

function testToolArgs(tools: ToolMount[]) {
  if (!tools.length) return []
  return [
    ...[...testCommands, ...testLibraries].flatMap(path => ['--ro-bind', path, path]),
    ...tools.flatMap(({ target, cli }, i) => {
      const dest = cli ? target + '-lib' : target
      return ['--ro-bind-fd', String(8 + i), dest, ...(cli ? ['--symlink', join(dest, cli), target] : [])]
    }),
    '--setenv', 'PATH', '/tools:/usr/bin:/bin', '--setenv', 'npm_config_userconfig', '/dev/null',
    '--setenv', 'npm_config_cache', '/tmp/npm-cache', '--setenv', 'npm_config_offline', 'true',
  ]
}

export class LinuxBwrapCage implements OuterCageProvider {
  private readonly tools: ToolMount[]

  constructor(private readonly layout: CageLayout) {
    this.tools = layout.testTools && layout.worktree && !layout.probe ? nodeTools() : []
  }

  probeCapabilities() {
    if (!hasLinuxBwrap()) return undefined
    if (this.layout.worktree !== undefined) {
      checkWorktree(this.layout.worktree, this.tools)
      if (this.tools.length) checkTestTools(this.layout.worktree, this.tools)
    }
    return bwrapProfile(this.layout.worktree ? 'worktree' : this.layout.probe ? 'probe' : 'empty')
  }

  buildCageArgs() {
    const { binaryPath, command, directories, emptyCwd, worktree, probe } = this.layout
    return ['--die-with-parent', '--new-session', '--unshare-all', ...(probe ? [] : ['--share-net']), '--cap-drop', 'ALL',
      '--proc', '/proc', '--dev', '/dev', '--perms', '0700', '--tmpfs', '/tmp',
      ...directories.flatMap(dir => ['--perms', '0700', '--dir', dir]),
      ...cageRuntime.flatMap(path => ['--ro-bind', path, path]),
      '--ro-bind-fd', '4', binaryPath, ...(probe ? [] : ['--bind-fd', '5', '/tmp/home']),
      ...(worktree || probe ? ['--ro-bind', '/bin/sh', '/bin/sh'] : []),
      ...testToolArgs(this.tools),
      ...(worktree ? [
        '--bind-fd', '6', worktree,
        // Protect the linked-worktree pointer. Git's shared directory remains outside.
        '--ro-bind-fd', '7', join(worktree, '.git'),
      ] : []),
      '--remount-ro', '/',
      '--seccomp', '3', '--chdir', worktree ?? emptyCwd, '--', binaryPath, ...command]
  }

  spawn(args: string[], binary: number, home: number | undefined, env: NodeJS.ProcessEnv,
    onError: (cause: Error) => void, probeChannel?: 'pipe') {
    const { worktree, probe } = this.layout
    if (probe !== (home === undefined) || (probe && worktree && !probeChannel) || (probeChannel && !probe)) {
      throw Error('Invalid cage descriptors')
    }
    const files: number[] = []
    try {
      if (worktree) {
        files.push(openSync(worktree, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW))
        files.push(openSync(join(worktree, '.git'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))
        // Pin Node and only the selected global package roots through spawn (FDs 8–10).
        for (const { source, cli } of this.tools) {
          const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
            (cli ? constants.O_DIRECTORY : 0))
          files.push(fd)
          if (realpathSync('/proc/self/fd/' + fd) !== source || (!cli && !fstatSync(fd).isFile())) {
            throw Error('Test tool changed')
          }
        }
      }
      // Only the isolated experiment uses fd 5 as a connected pipe. Keep
      // worktree and Git on 6/7 in both layouts, never replace a real HOME.
      const pinned: (number | 'pipe')[] = home !== undefined ? [binary, home, ...files]
        : probeChannel ? [binary, probeChannel, ...files] : [binary]
      const child = spawn(bwrap, args, {
        cwd: '/', detached: true,
        stdio: ['pipe', 'pipe', probe ? 'pipe' : 'ignore', 'pipe', ...pinned],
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
