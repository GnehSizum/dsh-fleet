import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { parseDocument, stringify } from 'yaml'
import { Config } from '../../../src/deployment.ts'
import { frozen, tasks } from './m25-manifest.mjs'

export const stage = dirname(import.meta.dirname)
export const repo = resolve(stage, '../..')
export const names = Object.fromEntries(tasks.map((id, i) =>
  [id, ['clamp', 'csv', 'filter', 'note', 'idempotency', 'dedupe', 'timezone', 'cleanup'][i]]))
export const sha = data => createHash('sha256').update(data).digest('hex')
export const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

export function atomicJson(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  renameSync(temp, path)
}

export function directory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync(path), path, 'Directory must not be a symlink')
  return path
}

const bin = dirname(process.execPath)
const path = bin + ':/usr/local/bin:/usr/bin:/bin'
export function environment(dir) {
  const home = directory(join(dir, 'home'))
  return {
    PATH: path, HOME: home, LANG: 'C.UTF-8', CI: '1',
    TMPDIR: directory(join(dir, 'tmp')), XDG_CACHE_HOME: directory(join(dir, 'cache')),
    DSH_HOME: directory(join(dir, 'dsh-home')), DSH_FLEET_STATE_DIR: directory(join(dir, 'fleet')),
    PNPM_CONFIG_OFFLINE: 'true', npm_config_offline: 'true', npm_config_userconfig: '/dev/null',
  }
}

export function command(file, args, cwd, env, expected = 0) {
  const r = spawnSync(file, args, { cwd, env, timeout: 120_000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  // Never relay raw CLI diagnostics (even startup failures may contain account data).
  if (r.error || r.status !== expected) throw new Error(`${file} ${args[0]}: ${r.error?.code ?? r.status ?? r.signal}, expected ${expected}`)
  return r
}

export function git(cwd, ...args) {
  return command('git', ['-c', 'core.hooksPath=/dev/null', ...args], cwd, { PATH: path, GIT_CONFIG_NOSYSTEM: '1' }).stdout.trim()
}

export function versions(dir) {
  const env = environment(dir)
  const subject = git(repo, 'rev-parse', frozen.subjectCommit)
  const taskCommit = git(repo, 'rev-parse', '66be23b')
  git(repo, 'diff', '--exit-code', subject, '--', 'src', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
    'tsdown.config.ts', 'cordis.patch.yml', 'evals/stage1/score.mjs', 'evals/stage1/materialize.mjs')
  git(repo, 'diff', '--exit-code', taskCommit, '--', 'evals/stage1/tasks')
  assert.equal(git(repo, 'ls-files', '--others', '--exclude-standard', 'src', 'evals/stage1/tasks'), '')
  const tools = Object.fromEntries(['dsh', 'npm', 'pnpm', 'git', 'bwrap'].map(name =>
    [name, command(name, ['--version'], dir, env).stdout.trim()]))
  assert.match(tools.dsh, /^0\.3\.(0-rc\.[1-9]\d*|\d+)$/)
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24)
  return { repo, subject, taskCommit, node: process.version, ...tools, profileHash: sha(evaluatorPatch()),
    hashes: Object.fromEntries(['lib/index.js', 'pnpm-lock.yaml', 'evals/stage1/materialize.mjs', 'evals/stage1/score.mjs']
      .map(file => [file, sha(readFileSync(join(repo, file)))])) }
}

const profile = 'm25-eval'
const stateExpression = 'process.env.DSH_FLEET_STATE_DIR'
const { worker, reviewer, perRun } = frozen
export const selection = { provider: reviewer.provider, model: reviewer.model, reasoningEffort: reviewer.effort }
const fleet = {
  stateDir: stateExpression, fallback: { enabled: false },
  codex: { model: worker.model, effort: worker.effort }, ds: selection,
  review: { enabled: true, requireCrossFamily: true, agentPreset: reviewer.preset, maxReworks: frozen.maxReworks },
  verification: { enabled: true }, maxConcurrent: 1, pools: { codex: 1, agy: 1, ds: 1 },
  timeoutMs: perRun.elapsedMs, idleTimeoutMs: 900_000, budget: { maxTicketTokens: perRun.tokens },
}
// The stock headless overlay disables account-backed credentials. Re-enable only in this profile.
const account = ['authorization', 'credentials', 'deepseek-account']
const overlays = [
  ...account.map(id => ({ id, disabled: false })),
  ...['session-title-llm', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-agent-team']
    .map(id => ({ id, disabled: true })),
  { id: 'agent-default-model', config: selection },
  { id: 'session-persistence-jsonl', config: { root: "dshHomePath('sessions')", compression: 'none' } },
  { id: 'bash-sandbox', config: { timeoutMs: 270_000 } },
  { id: 'dsh-fleet', config: fleet },
]

function evaluatorPatch() {
  // Headless ships the registry without preset declarations. Load only the installed
  // minimal declaration, not the web bundle, web server or any user profile.
  const fromCli = createRequire(realpathSync(join(bin, 'dsh')))
  const app = dirname(fromCli.resolve('@deepseek-ai/dsh-web-app/package.json'))
  const minimal = readFileSync(join(app, 'presets/minimal.patch.yml'), 'utf8')
  return stringify(overlays, { aliasDuplicateObjects: false })
    .replace('stateDir: ', 'stateDir: !!js ').replace('root: ', 'root: !!js ') + minimal
}

export function prepareProfile(shared) {
  const patch = evaluatorPatch()
  const env = environment(shared)
  const profiles = join(env.DSH_HOME, 'profiles')
  const dir = join(profiles, profile)
  const cli = (...args) => command('dsh', args, shared, env).stdout
  if (!existsSync(dir)) {
    cli('--profile', profile, '--from-default-profile', 'headless', '--dump-config')
    cli('plugin', '--profile', profile, 'add', 'link:' + repo)
    writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  }
  assert.equal(realpathSync(dir), dir)
  assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), patch)
  assert.equal(realpathSync(join(dir, 'node_modules/dsh-fleet')), repo)
  assert.deepEqual(readJson(join(dir, 'package.json')).dsh.profile.bundles,
    ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-fleet'])
  return profiles
}

function validateDump(dump, env) {
  const doc = parseDocument(dump, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] })
  assert.equal(doc.errors.length, 0)
  const rows = doc.toJS()
  const row = id => {
    const matches = rows.filter(item => item.id === id)
    assert.equal(matches.length, 1, id)
    assert.ok(!matches[0].disabled, id)
    return matches[0].config
  }
  for (const id of [...account, 'headless-runner', 'llm-deepseek-account']) row(id)
  assert.equal(row('preset-minimal').id, reviewer.preset)
  assert.deepEqual(row('agent-default-model'), selection)
  assert.deepEqual(row('dsh-fleet'), fleet)
  const index = rows.findIndex(item => item.id === 'dsh-fleet')
  assert.equal(doc.getIn([index, 'config', 'stateDir'], true).tag, 'tag:yaml.org,2002:js')
  const config = Config({ ...row('dsh-fleet'), stateDir: env.DSH_FLEET_STATE_DIR })
  assert.ok(config.verification.allowedCommands.includes('npm run check'))
  assert.ok(!existsSync(join(env.DSH_FLEET_STATE_DIR, 'fleet.sqlite')))
}

export function candidate(task) {
  return join(stage, 'tasks', 'candidate-' + names[task])
}

export function baseline(work, task, env) {
  const dest = join(directory(join(work, 'tasks')), task)
  const record = dest + '.json'
  const hidden = dest + '.hidden/check.cjs'
  const name = 'candidate-' + names[task]
  if (!existsSync(record)) {
    assert.ok(!existsSync(dest) && !existsSync(dest + '.hidden'), 'Untracked baseline, refusing to overwrite')
    command('node', [join(stage, 'materialize.mjs'), name, dest], work, env)
  }
  assert.equal(realpathSync(dest), dest)
  assert.equal(realpathSync(hidden), hidden)
  assert.equal(git(dest, 'status', '--porcelain', '--untracked-files=all'), '')
  const files = git(dest, 'ls-files').split('\n')
  const hashes = Object.fromEntries(files.map(file => [file, sha(readFileSync(join(dest, file)))]))
  const facts = { task, name, dest, commit: git(dest, 'rev-parse', 'HEAD'), hashes, hidden, hiddenHash: sha(readFileSync(hidden)),
    contextHash: sha(readFileSync(join(candidate(task), 'CONTEXT-PREAUTHORIZED.json'))) }
  if (existsSync(record)) assert.deepEqual(facts, readJson(record).facts)
  const copy = mkdtempSync(join(env.TMPDIR, 'baseline-'))
  try {
    cpSync(dest, copy, { recursive: true, filter: file => file !== join(dest, '.git') })
    const visible = command('npm', ['test'], copy, env)
    const check = command('npm', ['run', 'check'], copy, env, 1)
    assert.match(check.stderr, /AssertionError/)
    if (!existsSync(record)) atomicJson(record, { facts, visible: visible.status, hidden: check.status })
    return facts
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

// Build both mount namespaces from an empty view. No home, other samples, or user Fleet DB.
function sandbox() {
  const system = new Set(['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/sys', '/run/systemd/resolve', dirname(bin)])
  return ['--die-with-parent', '--unshare-pid', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ...[...system].filter(existsSync).flatMap(dir => ['--ro-bind', dir, dir])]
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

export function isolatedRun(dir, profiles, facts, preflight = false) {
  const env = environment(dir)
  const cwd = directory(join(dir, 'root'))
  const state = env.DSH_FLEET_STATE_DIR
  const work = directory(join(state, 'work'))
  const temp = directory(join(state, 'tmp'))
  const workerHome = directory(join(dir, 'worker-home'))
  const localBin = directory(join(dir, 'bin'))
  const project = join(dir, 'repo')
  const hidden = dirname(facts.hidden)
  const credentials = preflight ? join(dir, 'read-only-probe') : join(homedir(), '.dsh/.credentials.yaml')
  if (preflight) writeFileSync(credentials, '', { flag: 'wx', mode: 0o600 })
  accessSync(credentials, constants.R_OK)
  directory(join(env.DSH_HOME, 'sessions'))
  directory(join(env.DSH_HOME, 'cache'))
  symlinkSync(profiles, join(env.DSH_HOME, 'profiles'))
  symlinkSync(credentials, join(env.DSH_HOME, '.credentials.yaml'))
  copyFileSync(join(import.meta.dirname, 'm25-wait.mjs'), join(cwd, 'm25-wait.mjs'))
  // A per-run clone prevents Git history/refs from revealing preceding samples.
  git(dir, 'clone', '--no-local', '--single-branch', facts.dest, project)
  assert.equal(git(project, 'rev-parse', 'HEAD'), facts.commit)
  git(project, 'remote', 'remove', 'origin')
  git(project, 'config', 'user.name', 'Fleet Eval')
  git(project, 'config', 'user.email', 'fleet-eval@example.invalid')

  const auth = join(workerHome, '.codex/auth.json')
  directory(dirname(auth))
  const gitDir = join(project, '.git')
  const inner = [...sandbox(), '--bind', work, work, '--bind', temp, temp, '--ro-bind', gitDir, gitDir,
    '--bind', workerHome, workerHome, '--setenv', 'HOME', workerHome, '--setenv', 'PATH', path,
    '--dir', cwd, '--setenv', 'TMPDIR', '/tmp']
  // The adapter forwards PATH, but drops CODEX_HOME. The wrapper also covers exec resume.
  writeFileSync(join(localBin, 'codex'), '#!/bin/sh\nexec bwrap ' + inner.map(quote).join(' ') +
    ' --chdir "$PWD" -- ' + quote(join(bin, 'codex')) + ' "$@"\n', { flag: 'wx', mode: 0o700 })
  writeFileSync(join(localBin, 'agy'), '#!/bin/sh\nexit 126\n', { flag: 'wx', mode: 0o700 })
  env.PATH = localBin + ':' + path
  const outer = [...sandbox(), '--ro-bind', repo, repo, '--bind', dir, dir,
    '--bind', profiles, profiles, '--ro-bind', hidden, hidden, '--ro-bind', credentials, credentials,
    ...preflight ? [] : ['--ro-bind', join(homedir(), '.codex/auth.json'), auth],
    '--chdir', cwd, '--']
  const execute = args => command('bwrap', [...outer, ...args], cwd, env).stdout
  const dump = execute(['dsh', '--profile', profile, '--dump-config'])
  validateDump(dump, env)
  if (preflight) {
    execute(['sh', '-ec', 'test -r "$DSH_HOME/.credentials.yaml" && test ! -w "$DSH_HOME/.credentials.yaml"'])
    const probe = join(work, 'probe')
    execute(['git', '-C', project, 'worktree', 'add', '--detach', probe, facts.commit])
    execute(['bwrap', ...inner, '--chdir', probe, '--', 'sh', '-ec',
      'for file do test ! -e "$file" || exit 1; done', 'probe', facts.hidden, join(stage, 'score.mjs'), env.DSH_HOME, join(dir, 'home')])
    execute(['bwrap', ...inner, '--chdir', probe, '--', 'npm', 'test'])
    const score = scoreSnapshot(facts.task, probe, facts.dest)
    assert.equal(score.visible.exitCode, 0)
    assert.equal(score.hidden.exitCode, 1)
    const codex = execute(['codex', '--version']).trim()
    assert.match(execute(['codex', 'features', 'list']), /^multi_agent\s/m)
    return { codex, profile, credentials: 'placeholder', isolation: true }
  }
  return { cwd, env, project, args: [...outer, 'dsh', '--profile', profile, '--json',
    '--permission-mode', 'read-only', '--approval-policy', 'never'] }
}

export function scoreSnapshot(task, worktree, snapshot) {
  // Present the frozen (including uncommitted) generation at its original worktree path.
  const result = command('bwrap', [...sandbox(), '--ro-bind', stage, stage, '--ro-bind', snapshot, worktree,
    '--chdir', worktree, '--', 'node', join(stage, 'score.mjs'), '--json', candidate(task), worktree],
  snapshot, { PATH: path, HOME: '/tmp', TMPDIR: '/tmp' })
  const { visible, hidden } = JSON.parse(result.stdout)
  const digest = ({ stderr, ...rest }) => ({ ...rest, stderrHash: stderr ? sha(stderr) : null,
    summary: stderr?.split('\n').find(line => line.includes('AssertionError'))?.slice(0, 200) ?? null })
  return { visible: digest(visible), hidden: digest(hidden) }
}
