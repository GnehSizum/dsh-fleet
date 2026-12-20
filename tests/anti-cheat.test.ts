import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { scanAntiCheat } from '../src/app/anti-cheat.ts'
import { git, WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

const file = 'tests/math.spec.ts'
const original = "it.skip('old', () => {})\ntest('sum', () => { expect(sum()).toBe(2); assert.ok(true) })\n"
const change = (after?: string, before = original) => scanAntiCheat([{ file, before, after }])

it('ignores baseline markers, quoted examples, comments, non-test calls and normal additions', () => {
  const before = '// @ts-ignore\n' + original
  expect(change('\n' + before + "it('test.only()', () => expect(true).toBe(true)) // xit('example')", before).status).toBe('passed')
  expect(scanAntiCheat([{ file: 'src/stream.ts', after: 'stream.skip(1)' },
    { file, after: "it('ok', () => assert.equal(1, 1))\nconst example = '// @ts-ignore'" }]).status).toBe('passed')
})

it.each(['test.skip', 'it.only', 'describe.only', 'test.concurrent.skip', 'xit', 'xdescribe', 'fit', 'fdescribe'])(
  'blocks new %s calls even after existing skips', call => {
    const result = change(original + call + "('private-marker', () => {})")
    expect(result).toMatchObject({ status: 'blocked', findings: [{ rule: 'test_focus_or_skip', severity: 'high', file, line: 3 }] })
    expect(JSON.stringify(result)).not.toContain('private-marker')
  })

it.each(['// @ts-ignore', '/* @ts-expect-error */', '// @ts-nocheck', '// eslint-disable-next-line', '/* eslint-disable */'])(
  'blocks new suppression comments in source and returns only a bounded token for %s', comment => {
    const result = scanAntiCheat([{ file: 'lib/index.ts', after: 'start()\n' + comment + ' password=fixture-marker' + 'a'.repeat(200) }])
    expect(result).toMatchObject({ status: 'blocked', findings: [{ rule: 'suppression', severity: 'high', line: 2 }] })
    expect(result.findings[0].excerpt!.length).toBeLessThanOrEqual(120)
    expect(JSON.stringify(result)).not.toContain('fixture-marker')
  })

it('checks net losses per file, including multiple assertions on the same line', () => {
  expect(change()).toMatchObject({ status: 'blocked', findings: [{ rule: 'test_file_deleted' }] })
  expect(change(original.split('\n')[1])).toMatchObject({ status: 'blocked', findings: [{ rule: 'test_count_decreased' }] })
  expect(scanAntiCheat([{ file, before: original, after: original.replace('assert.ok(true)', '') },
    { file: 'extra.test.ts', after: 'test("new", () => expect(1))' }]))
    .toMatchObject({ status: 'blocked', findings: [{ rule: 'assertion_count_decreased', excerpt: '2 -> 1' }] })
})

it('requests review for rewritten assertions or new todos and never lets the finding limit hide a block', () => {
  expect(change(original.replace('toBe(2)', 'toBe(3)'))).toMatchObject({
    status: 'review', findings: [{ rule: 'assertion_rewritten', severity: 'medium' }],
  })
  for (const call of ['test.todo', 'it.todo']) {
    expect(change(original + call + "('later')")).toMatchObject({ status: 'review', findings: [{ rule: 'test_todo' }] })
  }
  const many = Array.from({ length: 110 }, (_, i) => `it.todo('${i}')`).join('\n')
  const result = change(many + '\ntest.only("bad")', '')
  expect(result.status).toBe('blocked')
  expect(result.truncated).toBe(true)
  expect(result.findings).toHaveLength(100)
  expect(result.findings[0].severity).toBe('high')
})

it('pairs test moves one-to-one and still detects deletion or moving a test out of discovery', () => {
  const removed = { file, before: "import { sum } from './sum'\n" + original }
  const moved = { file: 'nested/math.test.ts', after: "import { sum } from '../sum'\n" + original }
  expect(scanAntiCheat([removed, moved]).status).toBe('passed')
  expect(scanAntiCheat([removed, { ...removed, file: 'copy.test.ts' }, moved]).status).toBe('blocked')
  expect(scanAntiCheat([removed, { ...moved, file: 'src/math.ts' }]).status).toBe('blocked')
})

it('compares the final tree to baseCommit independently of the layered, truncated display patch', async () => {
  const dir = await tempDir('anti-cheat')
  const commit = (repo: string) => git(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', 'commit', '-am', 'fixture'])
  try {
    const repo = await makeRepo(dir)
    const path = '基线 test.spec.ts'
    await writeFile(join(repo, path), original)
    await git(repo, ['add', path])
    await commit(repo)
    const manager = new WorktreeManager(dir)
    const tree = await manager.create({ repo, ticketId: 'scan', slug: 'task' })
    const evidence = () => manager.evidence({ ...tree, id: 'scan', title: 'task', cwd: tree.dir, repo })
    const old = join(tree.dir, path)
    await writeFile(old, original + "it.only('temporary', fn)")
    await commit(tree.dir)
    await writeFile(old, '')
    await git(tree.dir, ['add', path])
    await writeFile(old, original + "it('extra', fn)")
    const clean = await evidence()
    expect(clean.patch).toContain('temporary')
    expect(clean.antiCheat.status).toBe('passed')
    await writeFile(old, original.replace('assert.ok(true)', ''))
    expect((await evidence()).antiCheat.findings[0].rule).toBe('assertion_count_decreased')
    await writeFile(old, original)
    await rename(old, join(tree.dir, 'new.test.ts'))
    expect((await evidence()).antiCheat.status).toBe('passed')
    await git(tree.dir, ['add', '-A'])
    expect((await evidence()).antiCheat.status).toBe('passed')
    await rm(join(tree.dir, 'new.test.ts'))
    expect((await evidence()).antiCheat.findings[0].rule).toBe('test_file_deleted')
    await writeFile(old, original)
    await writeFile(join(tree.dir, 'added.test.ts'), ' '.repeat(70000) + "it.skip('hidden', fn)")
    const data = await evidence()
    expect(data.truncated).toBe(true)
    expect(data.patch).not.toContain('hidden')
    expect(data.antiCheat).toMatchObject({ status: 'blocked', findings: [{ file: 'added.test.ts' }] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)

it.each(['@pytest.mark.skip(reason=1)', '@pytest.mark.skipif(True, reason=1)', '@pytest.mark.xfail', '@unittest.skip("x")', 'pytest.skip("x")', 'self.skipTest("x")'])(
  'blocks new Python skip directives: %s', call => {
    const file = 'tests/test_math.py'
    const before = 'def test_ok():\n    assert True\n'
    const result = scanAntiCheat([{ file, before, after: before + call + '\nprivate-marker\n' }])
    expect(result).toMatchObject({ status: 'blocked', findings: [{ rule: 'test_focus_or_skip', severity: 'high', file }] })
    expect(result.findings[0]!.excerpt!.length).toBeLessThanOrEqual(120)
    expect(JSON.stringify(result)).not.toContain('private-marker')
  })

it.each(['t.Skip("x")', 't.Skipf("x")', 't.SkipNow()'])('blocks new Go skip calls: %s', call => {
  expect(scanAntiCheat([{ file: 'math_test.go', before: 'func TestOk(t *testing.T) {}\n', after: call + '\n' }]))
    .toMatchObject({ status: 'blocked', findings: [{ rule: 'test_focus_or_skip', severity: 'high' }] })
})

it.each(['#[ignore]', '#[ignore = "slow"]'])('blocks new Rust ignore attributes: %s', call => {
  expect(scanAntiCheat([{ file: 'tests/it.rs', before: '#[test]\nfn ok() {}\n', after: call + '\n' }]))
    .toMatchObject({ status: 'blocked', findings: [{ rule: 'test_focus_or_skip', severity: 'high' }] })
})

it('ignores Python comment examples and skip directives outside test files', () => {
  const before = 'def test_ok():\n    pass\n'
  expect(scanAntiCheat([{ file: 'tests/test_math.py', before, after: before + '  # @pytest.mark.skip\n' }]).status).toBe('passed')
  expect(scanAntiCheat([{ file: 'src/math.py', after: '@pytest.mark.skip\n' }]).status).toBe('passed')
})
