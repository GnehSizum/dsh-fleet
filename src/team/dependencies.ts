import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, readlink, realpath, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import { redact } from '../app/redact.ts'
import { validatePath } from '../worktree/evidence.ts'
import { pathsConflict } from '../worktree/path-leases.ts'

export const dependencyPaths = z.array(z.string().refine(path => {
  try {
    validatePath(path)
    return path.trim() === path && !/^[a-z]:/i.test(path) && redact(path) === path
  } catch {
    return false
  }
})).refine(paths => !paths.some((path, i) => paths.slice(0, i).some(other => pathsConflict(path, other))))

// Dependencies may contain package-manager links. Only relative links resolving
// within the same layer keep their meaning after the bind mount.
async function validateDirectory(root: string, dir = root) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    validatePath(relative(root, path))
    if (entry.isDirectory()) await validateDirectory(root, path)
    else if (entry.isSymbolicLink()) {
      const target = await readlink(path)
      if (isAbsolute(target) || /[\\\p{Cc}]/u.test(target)) throw new Error('Unsafe dependency link')
      validatePath(relative(root, await realpath(path)))
    } else if (!entry.isFile()) throw new Error('Unsafe dependency entry')
  }
}

export async function validateDependencies(repo: string, paths: string[]) {
  for (const path of dependencyPaths.parse(paths)) {
    const dir = join(repo, path)
    if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) throw new Error('Invalid dependency directory')
    await validateDirectory(dir)
  }
}

export interface DependencyMount { path: string; handle: FileHandle }

export async function openDependencyMounts(repo: string, paths: string[], mounts: DependencyMount[]) {
  if (process.platform !== 'linux') return validateDependencies(repo, paths)
  for (const path of dependencyPaths.parse(paths)) {
    const dir = join(repo, path)
    const handle = await open(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY)
    mounts.push({ path, handle })
    // Pass the checked directory by fd. A later path swap must not redirect bwrap.
    const pinned = '/proc/self/fd/' + handle.fd
    if (await realpath(pinned) !== dir) throw new Error('Dependency changed')
    await validateDirectory(dir)
    if (await realpath(pinned) !== dir) throw new Error('Dependency changed')
  }
}

export async function mountDependencies(repo: string, paths: string[], snapshot: string, mounts: DependencyMount[]) {
  if (process.platform !== 'linux') return validateDependencies(repo, paths)
  await openDependencyMounts(repo, paths, mounts)
  for (const path of dependencyPaths.parse(paths)) await mkdir(join(snapshot, path), { recursive: true, mode: 0o700 })
}
