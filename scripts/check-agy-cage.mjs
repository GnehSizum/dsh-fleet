#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

const bwrap = '/usr/bin/bwrap'
export const cageCwd = '/tmp/review'
const adc = '.config/dsh-fleet/agy-verifier-adc.json'
const guidance = {
  platform: '需要 Linux x86_64。',
  bwrap: '请安装支持 --ro-bind-fd 和 seccomp 的 /usr/bin/bwrap。',
  binary: '请检查 ~/.local/bin/agy 为本人所有、可执行、无链接且仅本人可写的非空文件。',
  adc: '请管理员提供专用 ~/' + adc + '，本人所有、无链接、0400 或 0600、1 字节至 1 MiB。',
  probe: '空笼帮助命令失败，请检查用户命名空间、bwrap、系统库和 Agy ACP 支持。',
}

function validate(path, stat, binary) {
  if (realpathSync(path) !== path || !stat.isFile() || stat.uid !== process.getuid() ||
      stat.nlink !== 1 || !stat.size || (binary ? (stat.mode & 0o7122) !== 0o100 :
        ![0o400, 0o600].includes(stat.mode & 0o7777) || stat.size > 1024 * 1024)) throw Error()
}

// Only tests inject paths. Probes inspect ADC metadata without opening the file.
function inspect({ home = userInfo().homedir, wrapper = bwrap } = {}) {
  const paths = { binary: join(home, '.local/bin/agy'), adc: join(home, adc) }
  const issues = []
  if (process.platform !== 'linux' || process.arch !== 'x64') issues.push('platform')
  try {
    if (!lstatSync(wrapper).isFile()) throw Error()
    accessSync(wrapper, constants.X_OK)
  } catch { issues.push('bwrap') }
  for (const [key, path] of Object.entries(paths)) {
    try {
      validate(path, lstatSync(path), key === 'binary')
      accessSync(path, key === 'binary' ? constants.R_OK | constants.X_OK : constants.R_OK)
    } catch { issues.push(key) }
  }
  return { paths, issues, wrapper }
}

export function requireCage(options) {
  const status = inspect(options)
  if (status.issues.length) throw Error('Agy unavailable: ' + status.issues.map(key => guidance[key]).join(' '))
  return status
}

function cageArgs(probe) {
  const libs = ['libresolv.so.2', 'libpthread.so.0', 'libm.so.6', 'libdl.so.2', 'librt.so.1', 'libc.so.6']
  const runtime = ['/lib64/ld-linux-x86-64.so.2', ...libs.map(name => '/lib/x86_64-linux-gnu/' + name),
    '/etc/resolv.conf', '/etc/ssl/certs/ca-certificates.crt']
  return ['--die-with-parent', '--new-session', '--unshare-all', ...(probe ? [] : ['--share-net']), '--cap-drop', 'ALL',
    '--proc', '/proc', '--dev', '/dev', '--perms', '0700', '--tmpfs', '/tmp',
    ...['/tmp/home', '/tmp/home/.gemini', '/tmp/data', cageCwd].flatMap(dir => ['--perms', '0700', '--dir', dir]),
    ...runtime.flatMap(path => ['--ro-bind', path, path]),
    '--ro-bind-fd', '4', '/agy', ...(probe ? [] : ['--ro-bind-fd', '5', '/adc.json']),
    '--remount-ro', '/', '--seccomp', '3', '--chdir', cageCwd, '--', '/agy', ...(probe ?? ['acp'])]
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

function launch({ paths, wrapper }, probe) {
  const files = []
  try {
    for (const path of probe ? [paths.binary] : [paths.binary, paths.adc]) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      files.push(fd)
      validate(path, fstatSync(fd), path === paths.binary)
    }
    const child = spawn(wrapper, cageArgs(probe), {
      cwd: '/', detached: true, stdio: ['pipe', 'pipe', probe ? 'pipe' : 'ignore', 'pipe', ...files],
      env: { HOME: '/tmp/home', TMPDIR: '/tmp', ANTIGRAVITY_APP_DATA_DIR: '/tmp/data',
        AGY_CLI_DISABLE_AUTO_UPDATE: '1',
        ...(!probe && { AGY_ADC_AUTH: '1', GOOGLE_APPLICATION_CREDENTIALS: '/adc.json' }) },
    })
    const kill = () => {
      if (!child.pid) return
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
    const closed = new Promise(resolve => {
      let failed = false
      const fail = () => { failed = true; kill() }
      for (const stream of [child, child.stdin, child.stdout, child.stdio[3]]) stream.on('error', fail)
      child.stderr?.on('error', fail)
      child.once('exit', kill)
      child.once('close', code => resolve(!failed && code === 0))
    })
    child.stdio[3].end(socketFilter())
    return { stderr: child.stderr, input: child.stdin, output: child.stdout, kill, closed }
  } finally {
    for (const fd of files) closeSync(fd)
  }
}

export function spawnRoomAgy(options) {
  return launch(requireCage(options))
}

async function help(status, args) {
  const child = launch(status, args)
  const timer = setTimeout(child.kill, 10000)
  let size = 0
  for (const stream of [child.output, child.stderr]) stream.on('data', chunk => {
    size += chunk.length
    if (size > 1024 * 1024) child.kill()
  })
  child.input.end()
  return await child.closed.finally(() => clearTimeout(timer)) && size > 0 && size <= 1024 * 1024
}

export async function checkCage(options) {
  const status = inspect(options)
  const { issues } = status
  const probes = []
  if (issues.every(issue => issue === 'adc')) {
    for (const args of [['--help'], ['acp', '--help']]) {
      let ok = false
      try { ok = await help(status, args) } catch { /* Never print spawn diagnostics. */ }
      probes.push({ command: 'agy ' + args.join(' '), ok })
    }
    if (probes.some(p => !p.ok)) issues.push('probe')
  }
  return { ready: !issues.length, issues, guidance: issues.map(key => guidance[key]), probes }
}

if (import.meta.main) {
  if (process.argv.slice(2).some(arg => arg !== '--json')) {
    console.log(JSON.stringify({ ready: false, usage: 'node scripts/check-agy-cage.mjs [--json]' }))
    process.exitCode = 2
  } else {
    const report = await checkCage()
    console.log(JSON.stringify(report))
    if (!report.ready) process.exitCode = 1
  }
}
