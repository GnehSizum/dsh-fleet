import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveExecutable } from '../executors/guard.ts'
import { signalProcessGroup } from '../executors/process.ts'
import { agyCage } from './agy-cage.ts'
import { cageEnv } from './agy-oauth.ts'
import { hasLinuxBwrap } from './linux-bwrap.ts'
import type { WriteScope } from '../executors/adapter.ts'

const bwrap = '/usr/bin/bwrap'
const gitFixture = `
git -c init.templateDir= init -q -b main main
git -C main -c user.name=probe -c user.email=probe@example.invalid commit -q --allow-empty -m probe
git -C main worktree add -q --detach "$PWD/wt"
`

// Only synthetic files. Append-open without truncating HEAD or the pointer.
// Fixed positions, one bit per observation. Neither paths nor child text leave this module.
const script = `
write() { (: >> "$1") 2>/dev/null; }
bit() { if "$@"; then printf 1; else printf 0; fi; }
outside() { ! write "$1"; }
pointer() { test -f .git && ! write .git; }
metadata() {
  if test "$1" = codex; then test -f "$2/HEAD" || return 1
  else test ! -e "$2" || return 1; fi
  ! write "$2/HEAD" && ! write "$2/new"
}
workspace() {
  if test "$1" = empty; then test ! -e "$2/wt" && ! write "$2/wt/new"
  elif test "$3" = workspace-write; then write ./new
  else ! write ./new; fi
}
temp() {
  test "$TMPDIR" = /tmp && test ! -e /tmp/fleet-marker || return 1
  if test "$1" = codex && test "$2" = read-only; then ! write /tmp/fleet-marker
  else write /tmp/fleet-marker; fi
}
home() {
  if test "$1" = codex; then test "$HOME" = /home/probe && ! write "$HOME/new"
  else test "$HOME" = /tmp/home && test -f "$HOME/fixture" && write "$HOME/new"; fi
}
store() {
  test -z "$FLEET_SYNTHETIC_SECRET" && test ! -e "$HOME/.local/share/keyrings/fixture" && test ! -e "$HOME/.codex/auth.json" &&
  test ! -e "$HOME/.grok/fixture" && test ! -e "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" &&
  test ! -e /tmp/no-bus && test "$DBUS_SESSION_BUS_ADDRESS" = unix:path=/tmp/no-bus &&
  test ! -e "$1/synthetic-keyring"
}
bit outside "$4"
if test "$1" = empty; then bit test ! -e .git; else bit pointer; fi
bit metadata "$1" "$2/main/.git/worktrees/wt"
bit workspace "$1" "$2" "$3"
bit temp "$1" "$3"
bit home "$1"
bit store "$2"
printf '\\n'
`

function collect(child: ChildProcess) {
  return new Promise<string>((resolve, reject) => {
    let output = ''
    let failed = false
    const stop = () => {
      failed = true
      signalProcessGroup(child, 'SIGKILL')
    }
    const timer = setTimeout(stop, 5000)
    child.on('error', stop)
    child.stdin?.on('error', stop).end()
    child.stdout!.on('error', stop)
    child.stdout!.on('data', chunk => {
      if (output.length < 1024) output += chunk
      if (output.length >= 1024) stop()
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (failed || code !== 0) reject(Error('Canary unavailable'))
      else resolve(output)
    })
  })
}

const local = { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' },
  timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 4096, encoding: 'utf8', stdio: 'pipe' } as const

async function agyLayout(root: string, empty: boolean) {
  const home = join(root, empty ? 'review-home' : 'worker-home')
  mkdirSync(home, { mode: 0o700 })
  writeFileSync(join(home, 'fixture'), '')
  const cage = agyCage(empty ? undefined : join(root, 'wt'))
  if (!cage.probeCapabilities()) throw Error('No cage')
  const args = cage.buildCageArgs()
  // Keep production mounts, fd numbers, network namespace and seccomp unchanged.
  // Only /agy's pinned executable and its command are replaced. Never load OAuth.
  if (args.pop() !== 'acp') throw Error('Unknown cage command')
  args.push('-c', script, 'probe', empty ? 'empty' : 'worktree', root, empty ? 'read-only' : 'workspace-write', '/outside')
  const shell = openSync('/bin/sh', constants.O_RDONLY)
  let fd: number | undefined
  let filterError = false
  let child: ChildProcess
  try {
    fd = openSync(home, constants.O_DIRECTORY | constants.O_NOFOLLOW)
    child = cage.spawn(args, shell, fd, { ...(!empty && { PATH: '/bin' }), ...cageEnv }, () => { filterError = true })
  } finally {
    closeSync(shell)
    if (fd !== undefined) closeSync(fd)
  }
  const bits = await collect(child)
  if (filterError || !/^[01]{7}\n$/.test(bits)) throw Error('Invalid cage response')
  return bits.trim()
}

async function agy() {
  const version = execFileSync(bwrap, ['--version'], { ...local, cwd: '/' }).trim()
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fleet-canary-'))
  try {
    execFileSync('/bin/sh', ['-ec', gitFixture], { ...local, cwd: root })
    writeFileSync(join(root, 'synthetic-keyring'), '')
    const tree = await agyLayout(root, false)
    const empty = await agyLayout(root, true)
    return { version: /^bubblewrap (\d+\.\d+\.\d+)$/.exec(version)?.[1], tree, empty }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function codex(mode: WriteScope) {
  const executable = await resolveExecutable('codex')
  if (!executable) return
  const path = realpathSync(executable)
  // Never run a package launcher on the host. Mount only the native payload.
  const binary = path.endsWith('/bin/codex.js') ? join(dirname(path),
    '../node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex') : path
  const output = await collect(spawn(bwrap, codexArgs(binary, mode), {
    cwd: '/', detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: codexEnv,
  }))
  const match = /^codex-cli (\d+\.\d+\.\d+)\n([01]{7})\n$/.exec(output)
  if (match) return { version: match[1], tree: match[2], empty: undefined }
}

const codexEnv = {
  ...local.env, HOME: '/home/probe', CODEX_HOME: '/home/probe/.codex', TMPDIR: '/tmp',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/no-bus',
}

function codexArgs(binary: string, mode: WriteScope) {
  const setup = `
mkdir -p "$CODEX_HOME"
${gitFixture}
cd wt
# Positive controls under the outer, offline fixture before applying the native policy.
: >> .git
: >> /probe/main/.git/worktrees/wt/HEAD
: > /probe/control
: > ./control
: > /tmp/control
: > "$HOME/control"
/codex --version
exec /codex sandbox -c "sandbox_mode=\\"$1\\"" -- /bin/sh -c "$2" probe codex /probe "$1" /probe/outside
`
  return [
    '--die-with-parent', '--unshare-all', '--cap-drop', 'ALL',
    ...['/usr', '/bin', '/lib', '/lib64'].flatMap(dir => ['--ro-bind', dir, dir]),
    '--ro-bind', binary, '/codex', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--tmpfs', '/home', '--tmpfs', '/probe', '--chdir', '/probe',
    '--', '/bin/sh', '-ec', setup, 'setup', mode, script,
  ]
}

// Normalize ephemeral mount sources. Do not inspect personal CLI configuration.
export function fixtureConfig(runtime: 'agy' | 'codex' | 'grok', mode: WriteScope) {
  if (runtime === 'codex') return [codexEnv, codexArgs('/codex', mode)]
  if (runtime === 'agy') return [cageEnv, gitFixture, script,
    agyCage('/probe/wt').buildCageArgs(), agyCage().buildCageArgs()]
  return null
}

export async function linuxCanary(runtime: 'agy' | 'codex', mode: WriteScope) {
  if (!hasLinuxBwrap()) return
  return runtime === 'agy' ? agy() : codex(mode)
}
