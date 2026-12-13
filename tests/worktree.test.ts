import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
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
      expect(worktree).toEqual({ dir: join(stateDir, 'work', spec.ticketId), branch: 'fleet/my-example-12345678' })
      expect(await git(worktree.dir, ['branch', '--show-current'])).toBe(`${worktree.branch}\n`)
      await writeFile(join(worktree.dir, 'hello.txt'), 'hello\n')
      await writeFile(join(worktree.dir, 'README.md'), 'Changed\n')
      expect(await manager.create(spec)).toEqual(worktree)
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
    await expect(manager.create({ repo, ticketId: 'unrelated', slug: 'example' })).rejects.toThrow('git worktree failed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
