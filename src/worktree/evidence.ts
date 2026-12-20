import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { scanAntiCheat, scanSource, type FileChange } from '../app/anti-cheat.ts'
import { redact } from '../app/redact.ts'
import { coversPath, isSharedConfig, normalizeOwnedPath } from './path-leases.ts'

const exec = promisify(execFile)
export interface EvidenceLimits { maxPatchBytes: number; maxReadBytes: number }
export const defaultEvidenceLimits: EvidenceLimits = { maxPatchBytes: 64 * 1024, maxReadBytes: 8 * 1024 * 1024 }
const maxRead = defaultEvidenceLimits.maxReadBytes
const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=dirty']
const sensitive = /(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.ssh|\.aws|\.gnupg|\.kube|\.git(?:-credentials)?|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]*\.(?:pem|key|p12|pfx))(?:\/|$)/i

// No inherited Git overrides, optional index writes, lazy fetches, hooks or external diff helpers.
export async function gitBytes(cwd: string, args: string[], signal?: AbortSignal, input?: string | Buffer, index?: string, maxBuffer = maxRead) {
  try {
    const command = exec('git', [
      '--no-pager', '--no-replace-objects', '--literal-pathspecs',
      // Repository settings must not hide mode changes or disguise a replaced link.
      '-c', 'core.fileMode=true', '-c', 'core.symlinks=true',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'diff.autoRefreshIndex=false', ...args,
    ], {
      cwd, signal, timeout: 15_000, maxBuffer, encoding: 'buffer',
      env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_INDEX_FILE: index },
    })
    if (input !== undefined) command.child.stdin!.on('error', () => command.child.kill()).end(input)
    return (await command).stdout
  } catch (error) {
    signal?.throwIfAborted()
    if (args[0] === 'config' && (error as { code?: number }).code === 1) return Buffer.alloc(0)
    throw new Error('无法安全读取 Git 证据，请检查工作树绑定、编码及大小限制')
  }
}

export async function readGit(cwd: string, args: string[], signal?: AbortSignal, maxBuffer = maxRead) {
  const data = await gitBytes(cwd, args, signal, undefined, undefined, maxBuffer)
  if (!isUtf8(data)) throw new Error('无法安全读取 Git 证据，请检查编码')
  return data.toString()
}

export async function readBlobs(dir: string, blobs: Map<string, string>, signal?: AbortSignal, maxBuffer = maxRead) {
  const result = new Map<string, Buffer>()
  if (!blobs.size) return result
  const data = await gitBytes(dir, ['cat-file', '--batch'], signal, [...blobs.values()].join('\n') + '\n', undefined, maxBuffer)
  let offset = 0
  for (const [file, id] of blobs) {
    const end = data.indexOf(10, offset)
    const [oid, type, size] = data.toString('ascii', offset, end).split(' ')
    const next = end + 1 + Number(size)
    if (end < 0 || oid !== id || type !== 'blob' || data[next] !== 10) throw new Error('无法确认基准文件内容')
    result.set(file, data.subarray(end + 1, next))
    offset = next + 1
  }
  return result
}

async function scanChanges(dir: string, changes: Map<string, FileChange>, blobs: Map<string, string>, signal?: AbortSignal, maxBuffer = maxRead) {
  for (const [file, data] of await readBlobs(dir, blobs, signal, maxBuffer)) {
    changes.get(file)!.before = data.toString()
  }
  return scanAntiCheat([...changes.values()])
}

export function validatePath(path: string) {
  if (path.length > 512 || /[\\\p{Cc}]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..') ||
      sensitive.test(path)) throw new Error('证据包含敏感文件或不安全路径，拒绝读取')
}

function newFilePatch(path: string, mode: number, data: Buffer) {
  const header = `diff --git a/${path} b/${path}\nnew file mode ${mode & 0o100 ? '100755' : '100644'}\n`
  if (!data.length) return header
  if (data.includes(0) || !isUtf8(data)) return header + 'Binary files differ\n'
  const text = data.toString()
  const body = text.replace(/\n$/, '')
  let lines = 1
  for (const byte of data.subarray(0, -1)) if (byte === 10) lines++
  return header + `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines} @@\n+${body.replaceAll('\n', '\n+')}\n` +
    (text.endsWith('\n') ? '' : '\\ No newline at end of file\n')
}

export function checkScope(files: string[], ownedPaths: string[] = [], added?: ReadonlySet<string>) {
  const prefixes = ownedPaths.map(normalizeOwnedPath)
  const unowned = files.filter(file => {
    // A new manifest wasn't visible to the pre-dispatch directory scan.
    if (isSharedConfig(file) && added?.has(file)) return !prefixes.includes(file)
    return prefixes.length ? !prefixes.some(prefix => coversPath(prefix, file)) : isSharedConfig(file)
  }).map(redact)
  return {
    status: unowned.length ? 'failed' : prefixes.length ? 'passed' : 'skipped',
    unowned, violations: unowned.map(path => ({ path, code: 'unowned_path' })),
  }
}

export type SnapshotFiles = Map<string, { data: Buffer; mode: number; untracked: boolean } | null>

export async function readPatch(dir: string, baseCommit: string, signal?: AbortSignal, ownedPaths?: string[],
  capture?: SnapshotFiles, fullPatch?: { value?: string }, limits: EvidenceLimits = defaultEvidenceLimits) {
  const run = (...args: string[]) => readGit(dir, args, signal, limits.maxReadBytes)
  const maxBytes = limits.maxReadBytes
  const maxPatchBytes = Math.min(limits.maxPatchBytes, limits.maxReadBytes)
  // --no-textconv does not disable clean/process filters on unstaged files.
  if (await run('config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$')) {
    throw new Error('仓库配置了外部 Git 过滤器，无法只读取证')
  }
  const head = (await run('rev-parse', '--verify', 'HEAD')).trim()
  const ranges = [[baseCommit, head], ['--cached', head], []]
  const hash = createHash('sha256').update(head)
  const files = new Set<string>()
  const added = new Set<string>()
  const blobs = new Map<string, string>()
  for (const range of ranges) {
    const raw = await run(...diff, '--raw', '--no-abbrev', '-z', ...range, '--')
    hash.update(JSON.stringify(raw))
    const parts = raw.split('\0')
    for (let i = 0; i < parts.length - 1; i += 2) {
      if (!/^:(?:100[0-7]{3}|000000) (?:100[0-7]{3}|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(parts[i])) {
        throw new Error('证据包含符号链接、子模块或未合并文件，拒绝读取')
      }
      if (parts[i].endsWith(' A')) added.add(parts[i + 1])
      else if (!files.has(parts[i + 1]) && scanSource.test(parts[i + 1])) blobs.set(parts[i + 1], parts[i].split(' ')[2])
      files.add(parts[i + 1])
    }
  }
  const others = new Set((await run('ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean))
  for (const path of others) {
    added.add(path)
    files.add(path)
  }
  if (files.size > 500) throw new Error('证据超过 500 个变更文件，请缩小变更范围')
  const root = await realpath(dir)
  const changes = new Map<string, FileChange>()
  let size = 0
  let additions = ''
  for (const path of files) {
    validatePath(path)
    if (scanSource.test(path)) changes.set(path, { file: path })
    const full = join(root, path)
    const stat = await lstat(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    hash.update(JSON.stringify([path, others.has(path), stat?.mode, stat?.size]))
    if (!stat && !others.has(path)) {
      capture?.set(path, null)
      continue
    }
    if (!stat?.isFile() || stat.nlink !== 1 || await realpath(full) !== full) {
      throw new Error('证据路径异常或包含链接，拒绝读取')
    }
    size += stat.size
    if (size > maxBytes) throw new Error(`变更文件超过 ${maxBytes / 1024 / 1024} MiB 只读限制，请缩小变更范围`)
    const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const current = await file.stat()
      if (current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size) throw new Error('取证期间文件变化')
      const data = Buffer.alloc(stat.size)
      if ((await file.read(data)).bytesRead !== stat.size) throw new Error('取证期间文件变化')
      hash.update(data)
      capture?.set(path, { data, mode: stat.mode, untracked: others.has(path) })
      const change = changes.get(path)
      if (change) change.after = data.toString()
      if (others.has(path)) additions += newFilePatch(path, stat.mode, data)
    } finally {
      await file.close()
    }
  }

  let patch = ''
  for (const range of ranges) {
    const part = await run(...diff, '--patch', '--full-index', ...range, '--')
    if (part.includes('\0')) throw new Error('拒绝读取二进制补丁')
    if (Buffer.byteLength(patch) + Buffer.byteLength(part) > maxBytes) throw new Error(`补丁超过 ${maxBytes / 1024 / 1024} MiB 只读限制`)
    patch += part
  }
  patch += additions
  hash.update(patch)
  if ((await run('rev-parse', '--verify', 'HEAD')).trim() !== head) throw new Error('取证期间 HEAD 变化')
  const safe = Buffer.from(redact(patch))
  if (fullPatch) fullPatch.value = safe.toString()
  const truncated = safe.length > maxPatchBytes || /^Binary files .*differ$/m.test(patch)
  return { head, files: [...files].map(redact), scope: checkScope([...files], ownedPaths, added), fingerprint: hash.digest('hex'), truncated,
    scan: () => scanChanges(dir, changes, blobs, signal, limits.maxReadBytes),
    patch: safe.subarray(0, maxPatchBytes).toString().replace(/\uFFFD$/, '') }
}

type Patch = { head: string; fingerprint: string }

export function samePatch(a: Patch, b: Patch | null) {
  return b !== null && a.head === b.head && a.fingerprint === b.fingerprint
}

// Check the worktree registration on both sides. Only the second pass can
// supply captured bytes, ownership and the incremental scan for this fingerprint.
export async function readStablePatch(dir: string, base: string, verify: () => Promise<void>,
  signal?: AbortSignal, ownedPaths?: string[], capture?: SnapshotFiles, fullPatch?: { value?: string }, limits: EvidenceLimits = defaultEvidenceLimits) {
  await verify()
  const before = await readPatch(dir, base, signal, undefined, undefined, undefined, limits)
  const { scan, ...after } = await readPatch(dir, base, signal, ownedPaths, capture, fullPatch, limits)
  await verify()
  if (!samePatch(before, after)) throw new Error('取证期间工作树内容变化，请重新取证')
  return { ...after, antiCheat: await scan() }
}

export type PatchEvidence = Awaited<ReturnType<typeof readStablePatch>>

// Keep independent signals. A scope-only snapshot and a pass verdict have
// different requirements, and existing callers report failures in different orders.
export function patchViolations({ scope, antiCheat }: Pick<PatchEvidence, 'scope' | 'antiCheat'>) {
  return { scope: scope.violations.length > 0, antiCheat: antiCheat.status === 'blocked' }
}
