import { mkdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Config } from '../src/index.ts'
import { evidenceLimits } from '../src/deployment.ts'
import { WorktreeManager, git } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

it('creates, reuses and removes a worktree and captures status and diff stat', async () => {
  const dir = await tempDir('worktree')
  try {
    const repo = await makeRepo(dir)
    const stateDir = join(dir, 'fleet state')
    const manager = new WorktreeManager(stateDir)
    const spec = { repo, ticketId: '12345678-90', slug: 'My Example' }
    const worktree = await manager.create(spec)
    try {
      expect(worktree).toEqual({ dir: join(stateDir, 'work', spec.ticketId), branch: 'fleet/my-example-12345678',
        baseCommit: (await git(repo, ['rev-parse', 'HEAD'])).trim() })
      expect(await git(worktree.dir, ['branch', '--show-current'])).toBe(`${worktree.branch}\n`)
      await writeFile(join(worktree.dir, 'hello.txt'), 'hello\n')
      await writeFile(join(worktree.dir, 'README.md'), 'Changed\n')
      expect(await manager.create({ ...spec, baseCommit: worktree.baseCommit })).toEqual(worktree)
      expect(await manager.diff(worktree)).toMatchObject({
        status: ' M README.md\n?? hello.txt\n', stat: expect.stringContaining('1 file changed'),
      })
      expect(await git(repo, ['status', '--porcelain'])).toBe('')
    } finally {
      await manager.remove({ repo, dir: worktree.dir })
    }
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(worktree.dir)

    const foreign = manager.location({ ticketId: 'unrelated', slug: 'example' })
    await mkdir(foreign.dir)
    await writeFile(join(foreign.dir, 'local.txt'), 'local')
    await expect(manager.create({ repo, ticketId: 'unrelated', slug: 'example' })).rejects.toThrow('未在原仓库注册')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('checks the saved checkpoint and separates committed, staged, unstaged and untracked changes', async () => {
  const dir = await tempDir('checkpoint')
  try {
    const repo = await makeRepo(dir)
    const manager = new WorktreeManager(dir)
    const spec = { repo, ticketId: 'checkpoint', slug: 'verify' }
    const tree = await manager.create(spec)
    const saved = { ...spec, baseCommit: tree.baseCommit }
    await expect(manager.create(spec)).rejects.toThrow('缺失有效基准')
    await git(tree.dir, ['switch', '-c', 'manual'])
    await expect(manager.create(saved)).rejects.toThrow(tree.branch)
    await git(tree.dir, ['switch', '--detach'])
    await expect(manager.create(saved)).rejects.toThrow('detached HEAD')
    await git(tree.dir, ['switch', tree.branch])
    await writeFile(join(tree.dir, 'committed.txt'), 'committed')
    await git(tree.dir, ['add', 'committed.txt'])
    await git(tree.dir, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', 'commit', '-m', 'checkpoint example'])
    await writeFile(join(tree.dir, 'staged.txt'), 'staged')
    await git(tree.dir, ['add', 'staged.txt'])
    await writeFile(join(tree.dir, 'README.md'), 'unstaged')
    await writeFile(join(tree.dir, 'new.txt'), 'untracked')
    await expect(manager.create({ ...saved, baseCommit: 'a'.repeat(40) })).rejects.toThrow('无法追溯')
    expect(await manager.create(saved)).toEqual(tree)
    expect(await manager.diff(tree)).toMatchObject({
      commits: expect.stringContaining('checkpoint example'), staged: expect.stringContaining('staged.txt'),
      unstaged: expect.stringContaining('README.md'), untracked: 'new.txt\n',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('reads committed, staged, unstaged and untracked patches without invoking repository helpers', async () => {
  const dir = await tempDir('worktree-evidence')
  try {
    const repo = await makeRepo(dir)
    const manager = new WorktreeManager(dir)
    const tree = await manager.create({ repo, ticketId: 'proof', slug: 'task' })
    const ticket = { ...tree, id: 'proof', title: 'task', cwd: tree.dir, repo }
    const file = join(tree.dir, 'README.md')
    await writeFile(file, 'committed\n')
    await git(tree.dir, ['add', 'README.md'])
    await git(tree.dir, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', 'commit', '-m', 'test fixture'])
    await writeFile(file, 'staged\n')
    await git(tree.dir, ['add', 'README.md'])
    await writeFile(file, 'unstaged\npassword=fixture-marker\n')
    await writeFile(join(tree.dir, 'new file'), 'untracked\n')
    await git(tree.dir, ['config', 'diff.external', 'false'])
    const evidence = await manager.evidence(ticket)
    expect(evidence.head).not.toBe(tree.baseCommit)
    expect(evidence.files).toEqual(['README.md', 'new file'])
    for (const text of ['+committed', '+staged', '+unstaged', '+untracked', '[REDACTED]']) expect(evidence.patch).toContain(text)
    expect(evidence.patch).not.toContain('fixture-marker')
    expect(evidence.truncated).toBe(false)
    expect(evidence.scope.status).toBe('skipped')
    await rm(file)
    const deleted = await manager.evidence({ ...ticket, context: { ownedPaths: ['new file'] } })
    expect(deleted.scope).toMatchObject({ status: 'failed', unowned: ['README.md'] })
    expect(deleted.patch).toContain('deleted file mode')
    await expect(manager.evidence({ ...ticket, cwd: repo })).rejects.toThrow('绑定')
    await expect(manager.evidence({ ...ticket, branch: 'wrong' })).rejects.toThrow('绑定')
    await git(tree.dir, ['config', 'filter.fixture.clean', 'false'])
    await expect(manager.evidence(ticket)).rejects.toThrow('过滤器')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('omits binary bodies, refuses links, sensitive paths and oversized files, and never recreates a missing tree', async () => {
  const dir = await tempDir('worktree-paths')
  try {
    const repo = await makeRepo(dir)
    const manager = new WorktreeManager(dir)
    const tree = await manager.create({ repo, ticketId: 'safe', slug: 'task' })
    const ticket = { ...tree, id: 'safe', title: 'task', cwd: tree.dir, repo }
    const file = join(tree.dir, 'blob')
    await writeFile(file, 'bin\0private-marker')
    const binary = await manager.evidence(ticket)
    expect(binary.truncated).toBe(true)
    expect(binary.patch).not.toContain('private-marker')
    await truncate(file, 8 * 1024 * 1024 + 1)
    await expect(manager.evidence(ticket)).rejects.toThrow('8 MiB')
    await rm(file)
    await symlink(join(repo, 'README.md'), file)
    await expect(manager.evidence(ticket)).rejects.toThrow('链接')
    await rm(file)
    await writeFile(join(tree.dir, '.env'), 'fixture')
    await expect(manager.evidence(ticket)).rejects.toThrow('敏感文件')
    await manager.remove({ repo, dir: tree.dir })
    await expect(manager.evidence(ticket)).rejects.toThrow('缺失')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('uses configurable evidence limits while defaulting to the existing 64 KiB / 8 MiB caps', async () => {
  const dir = await tempDir('worktree-evidence-limits')
  try {
    expect(Config({ stateDir: dir }).evidence).toBeUndefined()
    expect(evidenceLimits(Config({ stateDir: dir }))).toEqual({ maxPatchBytes: 64 * 1024, maxReadBytes: 8 * 1024 * 1024, maxSnapshotBytes: 128 * 1024 * 1024 })
    const config = Config({ stateDir: dir, evidence: { maxPatchBytes: 1024, maxReadBytes: 64 * 1024 } })
    expect(config.evidence).toEqual({ maxPatchBytes: 1024, maxReadBytes: 64 * 1024 })
    expect(evidenceLimits(config)).toEqual({ maxPatchBytes: 1024, maxReadBytes: 64 * 1024, maxSnapshotBytes: 128 * 1024 * 1024 })
    const repo = await makeRepo(dir)
    const manager = new WorktreeManager(dir, 'HEAD', evidenceLimits(config))
    const tree = await manager.create({ repo, ticketId: 'limits', slug: 'limits' })
    const ticket = { ...tree, id: 'limits', title: 'limits', cwd: tree.dir, repo }
    await writeFile(join(tree.dir, 'big.txt'), 'x'.repeat(10_000))
    const evidence = await manager.evidence(ticket)
    expect(evidence.truncated).toBe(true)
    expect(Buffer.byteLength(evidence.patch)).toBeLessThanOrEqual(1024)
    const smallRead = new WorktreeManager(dir, 'HEAD', { maxPatchBytes: 1024, maxReadBytes: 1024 })
    await expect(smallRead.evidence(ticket)).rejects.toThrow('只读限制')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
