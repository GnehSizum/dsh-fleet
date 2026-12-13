import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { git } from '../src/worktree/manager.ts'

export async function tempDir(prefix: string): Promise<string> {
  const root = fileURLToPath(new URL('../.local-check/test/', import.meta.url))
  await mkdir(root, { recursive: true })
  return mkdtemp(join(root, `${prefix}-`))
}

export async function makeRepo(root: string): Promise<string> {
  const repo = join(root, 'repo')
  await mkdir(repo)
  await git(repo, ['-c', 'init.templateDir=', 'init', '-b', 'main'])
  await writeFile(join(repo, 'README.md'), 'Original\n')
  await git(repo, ['add', 'README.md'])
  await git(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@example.invalid', 'commit', '-m', 'initial'])
  return repo
}
