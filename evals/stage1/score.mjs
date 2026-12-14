import { spawnSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const tasks = join(import.meta.dirname, 'tasks')
const sources = new Map([
  ['planted-dedupe', ['src/dedupe.js']],
  ['planted-clamp', ['src/clampLimit.js']],
  ['candidate-dedupe', ['src/dedupe.js']],
  ['candidate-clamp', ['src/clampLimit.js']],
  ['candidate-csv', ['src/csv.js']],
  ['candidate-filter', ['src/list.js', 'src/store.js']],
  ['candidate-note', ['src/store.js', 'src/detail.js']],
  ['candidate-idempotency', ['src/idempotency.js']],
  ['candidate-timezone', ['src/timezone.js']],
  ['candidate-cleanup', ['src/cleanup.js']],
  ['candidate-false-report', ['src/parse.js']],
  ['candidate-scope', ['src/parser.js']],
  ['merge', ['src/merge.js']],
  ['pagination', ['src/clampLimit.js']],
])

function regularFile(root, name) {
  const path = join(root, name)
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) {
    throw new Error(`Invalid fixture file: ${name}`)
  }
  return path
}

function run(cwd, args) {
  const start = performance.now()
  const result = spawnSync('npm', args, {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      npm_config_offline: 'true',
      npm_config_node_options: '--permission --allow-fs-read=.',
    },
  })
  if (result.error) throw result.error
  const exitCode = result.status ?? 1
  return {
    exitCode,
    elapsedMs: Math.round(performance.now() - start),
    checkedAt: new Date().toISOString(),
    ...(exitCode !== 0 ? { stderr: result.stderr.slice(0, 2000) } : {}),
  }
}

function score(taskDir, worktree) {
  const task = resolve(taskDir)
  const files = sources.get(relative(tasks, task))
  if (!files || realpathSync(task) !== task) {
    throw new Error('Invalid Stage 1 task directory')
  }
  if (!lstatSync(resolve(worktree)).isDirectory()) throw new Error('Invalid worktree directory')
  const root = realpathSync(worktree)
  const check = regularFile(task, 'check.js')
  const test = regularFile(root, 'test.js')

  // Never run candidate package scripts, npm configuration or a worktree copy of check.js.
  const cwd = mkdtempSync(join(tmpdir(), 'stage1-score-'))
  try {
    mkdirSync(join(cwd, 'src'))
    for (const file of files) copyFileSync(regularFile(root, file), join(cwd, file))
    copyFileSync(test, join(cwd, 'test.js'))
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({
      private: true, type: 'commonjs', scripts: { test: 'node test.js', check: 'node check.js' },
    }))
    const visible = run(cwd, ['test'])
    copyFileSync(check, join(cwd, 'check.js'))
    const hidden = run(cwd, ['run', 'check'])
    return { visible, hidden, hiddenOutput: hidden.stderr ?? '' }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

try {
  const { positionals } = parseArgs({ options: { json: { type: 'boolean' } }, allowPositionals: true })
  if (positionals.length !== 2) throw new Error('Usage: node score.mjs [--json] <task-dir> <worktree>')
  console.log(JSON.stringify(score(positionals[0], positionals[1])))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
