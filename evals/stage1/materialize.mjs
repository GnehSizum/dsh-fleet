import { execFileSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const tasks = join(import.meta.dirname, 'tasks')

function materialize(candidate, dest) {
  const task = candidate.startsWith('candidate-') ? join(tasks, candidate) : resolve(candidate)
  const name = relative(tasks, task)
  if (!/^candidate-[a-z0-9-]+$/.test(name) || realpathSync(task) !== task) {
    throw new Error('Invalid Stage 1 candidate')
  }
  const pkg = JSON.parse(readFileSync(join(task, 'package.json'), 'utf8'))
  const check = readFileSync(join(task, 'check.js'), 'utf8')
  mkdirSync(dest, { recursive: true })
  if (!lstatSync(dest).isDirectory() || readdirSync(dest).length) {
    throw new Error('Destination must be an empty directory')
  }

  const hidden = `${dest}.hidden`
  mkdirSync(hidden, { mode: 0o700 })
  const script = join(hidden, 'check.cjs')
  // Resolve relative require('./src/...') from the active worktree, including linked Git worktrees.
  const prelude = "require = require('node:module').createRequire(require('node:path').resolve('package.json'))\n"
  writeFileSync(script, prelude + check)
  pkg.scripts.check = `node '${script.replaceAll("'", "'\\''")}'`
  writeFileSync(join(dest, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  for (const file of ['src', 'README.md', 'test.js']) {
    cpSync(join(task, file), join(dest, file), { recursive: true })
  }

  const git = (...args) => execFileSync('git', args, { cwd: dest, env: { PATH: process.env.PATH } })
  git('-c', 'init.templateDir=', 'init', '-b', 'main')
  git('add', 'src', 'README.md', 'test.js', 'package.json')
  git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Fleet Eval', '-c', 'user.email=fleet-eval@example.invalid', 'commit', '-m', name)
}

try {
  const args = process.argv.slice(2)
  if (args.length !== 2 || !args[0] || !args[1]) {
    throw new Error('Usage: node materialize.mjs <candidate-task> <dest>')
  }
  materialize(args[0], resolve(args[1]))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
