import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'

export const ownedPathSchema = z.string().max(300).refine(path => !/[\\\p{Cc}]/u.test(path), '路径不得包含控制字符或反斜杠')
  .transform(path => path.trim().replace(/^\.\//, '').trimStart())
  .refine(path => !!path && !/^(?:\/|[a-z]:)/i.test(path) && !path.includes('//') &&
    !path.split('/').some(part => part === '..' || part === '.'), '请使用仓库相对路径或目录前缀，不得含 . 或 .. 路径段')

const sharedNames = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'pnpm-workspace.yaml',
])

export function isSharedConfig(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return sharedNames.has(name) || /^tsconfig(?:\..*)?\.json$/.test(name)
}

export function coversPath(prefix: string, path: string): boolean {
  return prefix === '' || path === prefix || path.startsWith(prefix + '/')
}

export function pathsConflict(a: string, b: string): boolean {
  return coversPath(a, b) || coversPath(b, a)
}

export function normalizeOwnedPath(path: string): string {
  return ownedPathSchema.parse(path).replace(/\/$/, '')
}

// Resolve each existing prefix, including aliases above files that have yet to be created.
// A dangling link is not a missing tail: its eventual destination cannot be trusted.
function resolvePrefix(root: string, path: string): string {
  let current = root
  for (const segment of path.split('/')) {
    current = join(current, segment)
    if (!lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) continue
    current = realpathSync.native(current)
    const target = relative(root, current)
    if (isAbsolute(target) || target === '..' || target.startsWith('..' + sep)) {
      throw new Error('ownedPaths 符号链接越出仓库')
    }
  }
  return relative(root, current).split(sep).join('/')
}

function containsSharedConfig(dir: string): boolean {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false
  const pending = [dir]
  while (pending.length) {
    const parent = pending.pop()!
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (isSharedConfig(entry.name)) return true
      if (entry.isDirectory()) pending.push(join(parent, entry.name))
    }
  }
  return false
}

export function repositoryRoot(repo: string): string {
  if (!isAbsolute(repo)) throw new Error('repo must be an absolute path')
  const root = realpathSync.native(repo)
  if (!statSync(root).isDirectory()) throw new Error('repo must be a directory')
  return root
}

export function pathLeaseScopes(repo: string, ownedPaths: string[] = []) {
  const { repo: root, paths } = pathLeaseDetails(repo, ownedPaths)
  return { repo: root, paths }
}

export function pathLeaseDetails(repo: string, ownedPaths: string[]) {
  const root = repositoryRoot(repo)
  const declared = ownedPaths.map(normalizeOwnedPath)
  // Validate every alias before collapsing a shared configuration to a repository lease.
  const resolvedPaths = declared.map(path => resolvePrefix(root, path))
  const paths = [...new Set(resolvedPaths)]
  const exclusive = !paths.length || declared.some(isSharedConfig) ||
    paths.some(path => !path || isSharedConfig(path) || containsSharedConfig(join(root, path)))
  return { repo: root, resolvedPaths, paths: exclusive ? [''] : paths }
}
