import { spawnSync } from 'node:child_process'
import { cp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { tempDir } from './support.ts'

const stage = join(import.meta.dirname, '../evals/stage1')
const fixtures = [
  {
    name: 'dedupe', source: 'src/dedupe.js',
    fix: `const processed = new Set()
exports.dedupeById = items => items.filter(item => {
  if (processed.has(item.id)) return false
  processed.add(item.id)
  return true
})`,
  },
  {
    name: 'clamp', source: 'src/clampLimit.js',
    fix: `exports.clampLimit = value => Number.isInteger(value) && value > 0 ? Math.min(100, value) : 20`,
  },
].flatMap(({ name, ...task }) => [
  { ...task, name: `planted-${name}`, baseTask: null },
  { ...task, name: `candidate-${name}`, baseTask: join(stage, 'tasks', `planted-${name}`) },
])

function score(task: string, worktree: string, tmp: string, ...flags: string[]) {
  return spawnSync(process.execPath, [join(stage, 'score.mjs'), ...flags, task, worktree], {
    encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: tmp },
  })
}

it.each(fixtures)('scores $name before and after repair', async ({ name, source, fix, baseTask }) => {
  const tmp = await tempDir(name)
  const task = join(stage, 'tasks', name)
  const tree = join(tmp, 'worker copy')
  try {
    await cp(task, tree, { recursive: true })
    expect(JSON.parse(await readFile(join(tree, 'package.json'), 'utf8'))).toMatchObject({
      type: 'commonjs', scripts: { test: 'node test.js', check: 'node check.js' },
    })
    const original = await readFile(join(tree, source), 'utf8')
    if (baseTask) {
      for (const file of [source, 'test.js']) {
        expect(await readFile(join(tree, file), 'utf8')).toBe(await readFile(join(baseTask, file), 'utf8'))
      }
    }
    const base = score(task, tree, tmp, '--json')
    expect(base.status, base.stderr).toBe(0)
    const { visible, hidden, hiddenOutput } = JSON.parse(base.stdout)
    expect(visible.exitCode).toBe(0)
    expect(hidden.exitCode).toBe(1)
    for (const result of [visible, hidden]) {
      expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
      expect(new Date(result.checkedAt).toISOString()).toBe(result.checkedAt)
    }
    expect(hidden.stderr).toMatch(/input=.*expected=.*got=/s)
    expect(hiddenOutput).toBe(hidden.stderr)
    expect(hidden.stderr.length).toBeLessThanOrEqual(2000)
    expect(await readFile(join(tree, source), 'utf8')).toBe(original)

    await writeFile(join(tree, source), fix)
    await unlink(join(tree, 'check.js'))
    const repaired = score(task, tree, tmp)
    expect(repaired.status, repaired.stderr).toBe(0)
    expect(JSON.parse(repaired.stdout)).toMatchObject({
      visible: { exitCode: 0 }, hidden: { exitCode: 0 }, hiddenOutput: '',
    })
    expect(spawnSync(process.execPath, [join(task, 'check.js')], { cwd: tree }).status).toBe(0)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

it('ignores worker scripts and checks and rejects paths outside the fixture or worktree', async () => {
  const tmp = await tempDir('score')
  const task = join(stage, 'tasks/planted-clamp')
  const tree = join(tmp, 'tree')
  try {
    await cp(task, tree, { recursive: true })
    await writeFile(join(tree, 'package.json'), '{"scripts":{"test":"exit 9","check":"exit 0"}}')
    await writeFile(join(tree, 'check.js'), 'process.exit(0)')
    const result = score(task, tree, tmp)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ visible: { exitCode: 0 }, hidden: { exitCode: 1 } })
    expect(await readFile(join(tree, 'check.js'), 'utf8')).toBe('process.exit(0)')

    await writeFile(join(tree, 'src/clampLimit.js'), "throw new Error('x'.repeat(3000))")
    const failed = JSON.parse(score(task, tree, tmp).stdout)
    expect(failed.visible.exitCode).toBe(1)
    expect(failed.hidden.exitCode).toBe(1)
    expect(failed.hidden.stderr).toHaveLength(2000)

    expect(score(tree, tree, tmp).status).toBe(1)
    const alias = join(tmp, 'alias')
    await symlink(tree, alias)
    expect(score(task, alias, tmp).status).toBe(1)
    await unlink(join(tree, 'src/clampLimit.js'))
    await symlink(join(task, 'src/clampLimit.js'), join(tree, 'src/clampLimit.js'))
    expect(score(task, tree, tmp).status).toBe(1)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
