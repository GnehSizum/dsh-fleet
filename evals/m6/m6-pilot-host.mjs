import assert from 'node:assert/strict'
import { copyFileSync, existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parse, stringify } from 'yaml'
import { approve } from '../../scripts/approve-team.ts'
import { approvedPlan } from '../../src/team/approval.ts'
import { WorktreeManager } from '../../src/worktree/manager.ts'
import { command, directory, environment, git, readJson, repo, selection, sha } from '../stage1/formal/m25-environment.mjs'
import { deployment, materialize, pilot, plan, protocolHash } from './m6-pilot.mjs'
import { singleWait } from './m6-pilot-protocol.mjs'

const bin = dirname(process.execPath)
const profile = 'm6-pilot'
const ro = path => ['--ro-bind', path, path]
const rw = path => ['--bind', path, path]
const system = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/sys', '/run/systemd/resolve', dirname(bin)]
const sandbox = ['--die-with-parent', '--unshare-pid', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
  ...[...new Set(system.filter(existsSync))].flatMap(ro)]
const bundle = ['package.json', 'cordis.patch.yml', 'lib', 'node_modules', 'locale', 'icon.svg'].flatMap(file => ro(join(repo, file)))
const quote = x => "'" + x.replaceAll("'", "'\\''") + "'"
const args = list => list.map(quote).join(' ')

export async function bindApproval(host, expiresAt) {
  const { group, project, stateDir, sessionId: initiatorSession } = host
  const { path, lightweight: input, fileHash } = await approve(stateDir, { initiatorSession, expiresAt,
    approvedBy: 'M6-host', reason: pilot.batchId + '/' + group, template: plan(group, project) })
  const config = deployment(stateDir, group, [fileHash])
  const verify = () => approvedPlan(input, initiatorSession, config, repo => new WorktreeManager(stateDir).resolveBase(repo))
  const frozen = await verify()
  assert.equal(frozen.baseCommit, host.baseCommit)
  return { input, config, frozen, verify, path }
}

function wrappers(host) {
  const { dir, env, stateDir, project } = host
  const local = directory(join(dir, 'bin'))
  const worker = directory(join(dir, 'workers'))
  const work = directory(join(stateDir, 'work'))
  const temp = directory(join(stateDir, 'tmp'))
  const script = (name, text) => writeFileSync(join(local, name), '#!/bin/sh\nset -eu\n' + text + '\n', { mode: 0o700, flag: 'wx' })
  script('agy', 'exit 126')
  // Fleet executes Gate 0 via PATH, with an otherwise empty environment.
  // Give submitted JS only its read-only worktree, without either account.
  script('node', `case "$1" in
  clamp/test.js|dedupe/test.js|combined.js)
    [ "$(dirname "$PWD")" = ${quote(work)} ] || exit 126
    exec /usr/bin/bwrap ${args(sandbox)} --unshare-net --clearenv --ro-bind "$PWD" /work --chdir /work \\
      --setenv PATH ${quote(env.PATH)} --setenv HOME /tmp -- ${quote(process.execPath)} "$@" ;;
  *) exec ${quote(process.execPath)} "$@" ;;
esac`)
  // Each ticket gets its own Codex home, including exec resume. Only the
  // current worktree, adapter output directory and worker home are writable.
  const codex = executable => `case "$*" in
  '--version'|'features list')
    exec /usr/bin/bwrap ${args(sandbox)} --unshare-net --clearenv --setenv HOME /tmp --setenv PATH ${quote(env.PATH)} --chdir /tmp -- ${quote(join(bin, 'codex'))} "$@" ;;
esac
[ "$1" = exec ] && [ "$(dirname "$PWD")" = ${quote(work)} ] || exit 126
model= effort= last=
prev=
for arg do
  case "$prev" in --model) model=$arg ;; -o) last=$arg ;; esac
  case "$arg" in model_reasoning_effort=*) effort=\${arg#*=} ;; esac
  prev=$arg
done
[ "$model" = ${quote(pilot.worker.model)} ] && [ "$effort" = ${quote(pilot.worker.effort)} ] || exit 126
output=$(dirname "$last")
[ "$(dirname "$output")" = ${quote(temp)} ] || exit 126
home=${quote(worker)}/$(basename "$PWD")
mkdir -p "$home/.codex"
exec /usr/bin/bwrap ${args([...sandbox, ...ro(join(project, '.git'))])} --clearenv \\
  --bind "$PWD" "$PWD" --ro-bind "$PWD/.git" "$PWD/.git" --bind "$output" "$output" \\
  --bind "$home" "$home" --ro-bind /m6-auth "$home/.codex/auth.json" --setenv HOME "$home" \\
  --setenv PATH ${quote(env.PATH)} --setenv LANG C.UTF-8 --setenv TMPDIR /tmp --chdir "$PWD" -- ${executable} "$@"`
  script('codex', codex(quote(join(bin, 'codex'))))
  script('probe-worker', codex(args(['sh', '-ec', [
    'test -w . && test ! -w .git && test -r "$HOME/.codex/auth.json" && test ! -w "$HOME/.codex/auth.json"',
    ...[stateDir + '/fleet.sqlite', join(stateDir, 'team-approvals'), env.DSH_HOME, repo + '/lib', '/m6-permits']
      .map(path => 'test ! -e ' + quote(path)),
  ].join(' && ') + ' || exit 1', 'probe'])))
  env.PATH = local + ':' + env.PATH
  return [...ro(local), ...rw(worker)]
}

function patch(host) {
  const fromCli = createRequire(realpathSync(join(bin, 'dsh')))
  const app = dirname(fromCli.resolve('@deepseek-ai/dsh-web-app/package.json'))
  const minimal = readFileSync(join(app, 'presets/minimal.patch.yml'), 'utf8')
  const overlays = [
    ...['authorization', 'credentials', 'deepseek-account'].map(id => ({ id, disabled: false })),
    ...['headless-runner', 'session-title-llm', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-agent-team']
      .map(id => ({ id, disabled: true })),
    { id: 'agent-default-model', config: selection },
    { id: 'session-persistence-jsonl', config: { root: join(host.env.DSH_HOME, 'sessions'), compression: 'none' } },
    { id: 'dsh-fleet', config: host.config },
    { insert: [{ id: 'm6-supervised', name: 'm6-supervised' }] },
  ]
  const body = stringify(overlays, { aliasDuplicateObjects: false }) + minimal
  writeFileSync(join(host.profileDir, 'cordis.patch.yml'), body)
  return sha(body)
}

function validate(host, dump) {
  const rows = parse(dump, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: x => x }] })
  const active = id => rows.filter(row => row.id === id && !row.disabled)
  const config = id => {
    const items = active(id)
    assert.equal(items.length, 1, id)
    return items[0].config
  }
  assert.equal(active('headless-runner').length, 0)
  for (const id of ['m6-supervised', 'credentials', 'authorization', 'deepseek-account', 'llm-deepseek-account']) config(id)
  assert.deepEqual(config('agent-default-model'), selection)
  assert.equal(config('preset-minimal').id, pilot.verifier.preset)
  assert.deepEqual(config('dsh-fleet'), host.config)
}

function checkBuild(dir, env) {
  const files = ['src', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'tsdown.config.ts', 'cordis.patch.yml']
  git(repo, 'diff', '--exit-code', pilot.subject, '--', ...files)
  assert.equal(git(repo, 'ls-files', '--others', '--exclude-standard', 'src'), '')
  // Never trust a stale lib/ just because src/ still matches the pinned tree.
  const build = directory(join(dir, 'build'))
  command('bwrap', ['--unshare-net', ...sandbox, ...[...files, 'node_modules', 'locale'].flatMap(f => ro(join(repo, f))),
    '--bind', build, join(repo, 'lib'), '--chdir', repo, '--', './node_modules/.bin/tsdown'], dir,
  { ...env, TMPDIR: '/tmp', HOME: '/tmp', XDG_CACHE_HOME: '/tmp' })
  assert.equal(sha(readFileSync(join(build, 'index.js'))), sha(readFileSync(join(repo, 'lib/index.js'))))
}

function versions(execute) {
  const hash = file => sha(readFileSync(join(repo, file)))
  assert.equal(hash('pnpm-lock.yaml'), hash('node_modules/.pnpm/lock.yaml'))
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24)
  const tools = Object.fromEntries(['git', 'bwrap', 'pnpm', 'dsh', 'codex'].map(tool => [tool, execute([tool, '--version']).trim()]))
  assert.match(tools.dsh, /^0\.3\.(0-rc\.[1-9]\d*|\d+)$/)
  assert.match(execute(['codex', 'features', 'list']), /^multi_agent\s/m)
  return { ...tools, node: process.version, subject: pilot.subject, protocolHash: protocolHash(),
    buildHash: hash('lib/index.js'), lockHash: hash('pnpm-lock.yaml'), hookHash: hash('evals/m6/m6-pilot-hook.mjs'),
    machine: sha(readFileSync('/etc/machine-id')), cpus: readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:.+$/m)[0] }
}

export async function prepare(dir, group, deadline = Date.now() + pilot.batch.elapsedMs, preflight = false) {
  assert.equal(pilot.approval, 'approved', 'M6 host approval pending')
  for (const root of system) {
    assert.ok(root !== '/' && ![homedir(), repo, dir].some(path => path === root || path.startsWith(root + '/')))
  }
  const env = { ...environment(dir), M6_GROUP: group }
  checkBuild(dir, env)
  const project = join(dir, 'project')
  const baseCommit = materialize(project)
  git(project, 'config', 'user.name', 'Fleet Pilot')
  git(project, 'config', 'user.email', 'pilot@example.invalid')
  const cwd = directory(join(dir, 'root'))
  if (group === 'single') copyFileSync(join(import.meta.dirname, '../stage1/formal/m25-wait.mjs'), join(cwd, 'm25-wait.mjs'))
  const stateDir = env.DSH_FLEET_STATE_DIR
  const profileDir = join(env.DSH_HOME, 'profiles', profile)
  const host = { group, dir, cwd, stateDir, env, project, profileDir, baseCommit, config: deployment(stateDir, group) }
  const setup = ['--unshare-net', ...sandbox, ...bundle, ...rw(dir), '--chdir', cwd, '--', 'dsh']
  command('bwrap', [...setup, '--profile', profile, '--from-default-profile', 'headless', '--dump-config'], cwd, env)
  command('bwrap', [...setup, 'plugin', '--profile', profile, 'add', 'link:' + repo], cwd, env)
  assert.equal(realpathSync(join(profileDir, 'node_modules/dsh-fleet')), repo)
  assert.deepEqual(readJson(join(profileDir, 'package.json')).dsh.profile.bundles,
    ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-fleet'])
  const plugin = directory(join(profileDir, 'node_modules/m6-supervised'))
  copyFileSync(join(import.meta.dirname, 'm6-pilot-hook.mjs'), join(plugin, 'index.mjs'))
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ name: 'm6-supervised', type: 'module', main: 'index.mjs' }))
  const fromCli = createRequire(realpathSync(join(bin, 'dsh')))
  symlinkSync(dirname(fromCli.resolve('@deepseek-ai/dsh-headless/package.json')),
    join(directory(join(plugin, 'node_modules/@deepseek-ai')), 'dsh-headless'))
  const placeholder = join(dir, 'empty')
  writeFileSync(placeholder, '', { flag: 'wx', mode: 0o600 })
  host.permits = directory(join(dir, 'permits'))
  const approvals = directory(join(stateDir, 'team-approvals'))
  const outer = [...sandbox, ...bundle, ...rw(project), ...ro(join(project, 'node_modules')), ...rw(stateDir), ...ro(approvals), ...ro(cwd),
    ...rw(env.HOME), ...rw(env.TMPDIR), ...rw(env.XDG_CACHE_HOME), ...rw(env.DSH_HOME), ...ro(profileDir), ...rw(join(profileDir, 'cordis.yml')),
    ...wrappers(host), '--ro-bind', host.permits, '/m6-permits', '--chdir', cwd]
  const mounts = (ds, codex) => ['--ro-bind', ds, join(env.DSH_HOME, '.credentials.yaml'), '--ro-bind', codex, '/m6-auth', '--']
  const dsh = ['dsh', '--profile', profile]
  const offline = (args, phase = 'probe') => command('bwrap',
    ['--unshare-net', ...outer, ...mounts(placeholder, placeholder), ...args], cwd, { ...env, M6_PHASE: phase }).stdout
  host.versions = versions(offline)
  const probe = (phase, ...args) => {
    host.profileHash = patch(host)
    validate(host, offline([...dsh, '--dump-config']))
    const task = phase === 'wait' ? JSON.stringify(singleWait('m6-offline')) : 'offline'
    const result = JSON.parse(offline([...dsh, '--json', ...args, task], phase))
    assert.match(result.sessionId, /^session-[\da-f-]{36}$/)
    assert.deepEqual(result, { phase, sessionId: result.sessionId, guard: true, modelCalls: 0 })
    return result.sessionId
  }
  host.sessionId = probe('create')
  if (group !== 'single') Object.assign(host, await bindApproval(host, deadline))
  else host.input = plan(group, project)
  const resume = ['--session-id', host.sessionId, '--permission-mode', 'read-only', '--approval-policy', 'never']
  const probeWait = preflight && group === 'single'
  if (probeWait) {
    // Only seed the disposable preflight DB, never a slot or a runnable task.
    const db = new DatabaseSync(join(stateDir, 'fleet.sqlite'))
    try {
      db.exec(`INSERT INTO tickets(id,title,brief,kind,repo,cwd,branch,state,attempts,created_at,updated_at,generation)
        VALUES ('m6-offline','','','codex','','','','cancelled',1,1,2,1)`)
    } finally { db.close() }
  }
  assert.equal(probe(probeWait ? 'wait' : 'resume', ...resume), host.sessionId)
  offline(['sh', '-ec', 'for file do test -e "$file" && test ! -w "$file" || exit 1; done; test -w "$DSH_FLEET_STATE_DIR"', 'probe',
    '/m6-auth', join(env.DSH_HOME, '.credentials.yaml'), profileDir, approvals, repo + '/lib', '/m6-permits'])
  // Probe both nested views with inert files and no provider process.
  const probeDir = directory(join(stateDir, 'work/probe'))
  writeFileSync(join(probeDir, '.git'), '', { flag: 'wx' })
  writeFileSync(join(probeDir, 'combined.js'), `
    const fs = require('node:fs')
    if (process.cwd() !== '/work' || fs.existsSync('/m6-auth') || fs.existsSync('/m6-permits')) process.exit(1)
    try { fs.writeFileSync('write', ''); process.exit(1) } catch (e) { if (e.code !== 'EROFS') throw e }
  `, { flag: 'wx' })
  const last = join(directory(join(stateDir, 'tmp/probe')), 'last.json')
  offline(['sh', '-ec', 'cd "$1"; node combined.js; shift; probe-worker "$@"', 'probe', probeDir,
    'exec', '--model', pilot.worker.model, '-c', 'model_reasoning_effort=' + pilot.worker.effort, '-o', last])
  host.launch = prompt => ({ file: 'bwrap', cwd, env: { ...env, M6_PHASE: 'run' }, args: [...outer,
    ...mounts(join(homedir(), '.dsh/.credentials.yaml'), join(homedir(), '.codex/auth.json')),
    ...dsh, '--json', ...resume, prompt] })
  return host
}
