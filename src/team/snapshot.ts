import { isUtf8 } from 'node:buffer'
import { lstat, mkdir, readdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { redact } from '../app/redact.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import { patchViolations, readBlobs, readGit, validatePath, type SnapshotFiles } from '../worktree/evidence.ts'
import type { WorktreeManager } from '../worktree/manager.ts'
import { oid } from './plan.ts'

const count = z.int().nonnegative()
export const maxSnapshotBytes = 128 * 1024 * 1024
export const treeSchema = z.strictObject({
  baseCommit: oid, head: oid, fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.array(z.string().refine(path => !!path.trim() && redact(path) === path)).max(500),
  diffstat: z.strictObject({ filesChanged: count, insertions: count, deletions: count, binaryFiles: count }),
})

export function recordedTree(store: TicketStore, ticketId: string) {
  const entry = store.teamAudit(ticketId, 'team_tree')
  return entry ? treeSchema.parse(JSON.parse(entry)) : null
}

// Capture exactly the bytes hashed by the second, binding-checked evidence pass.
// Never reopen a worker path to copy it after validation.
export async function taskTree(manager: WorktreeManager, ticket: Ticket, signal: AbortSignal) {
  const files: SnapshotFiles = new Map()
  const evidence = await manager.evidence(ticket, signal, files)
  const { head, fingerprint } = evidence
  // Git diff intentionally omits some changes for skip-worktree and
  // assume-unchanged entries. They cannot certify a complete snapshot.
  const index = await readGit(ticket.cwd, ['ls-files', '-v', '--stage', '-z'], signal)
  for (const row of index.split('\0').filter(Boolean)) {
    if (!row.startsWith('H ')) throw new Error('Incomplete worktree index')
    // Git omits dirty submodule contents from the evidence diff. An untouched
    // gitlink checked out without recursion must still be an empty placeholder.
    if (row.startsWith('H 160000 ')) {
      const path = row.slice(row.indexOf('\t') + 1)
      validatePath(path)
      const dir = join(ticket.cwd, path)
      if (!(await lstat(dir)).isDirectory() || (await readdir(dir)).length) throw new Error('Touched submodule')
    }
  }
  const diffstat = { filesChanged: files.size, insertions: 0, deletions: 0, binaryFiles: 0 }
  const raw = await readGit(ticket.cwd, ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames',
    ticket.baseCommit!, '--'], signal)
  for (const line of raw.split('\0').filter(Boolean)) {
    const [added, removed] = line.split('\t')
    if (added === '-') diffstat.binaryFiles++
    else {
      diffstat.insertions += Number(added)
      diffstat.deletions += Number(removed)
    }
  }
  for (const file of files.values()) {
    if (!file?.untracked) continue
    if (file.data.includes(0)) diffstat.binaryFiles++
    else {
      for (const byte of file.data) if (byte === 10) diffstat.insertions++
      if (file.data.length && file.data.at(-1) !== 10) diffstat.insertions++
    }
  }
  const tree = treeSchema.parse({ baseCommit: ticket.baseCommit, head, fingerprint, files: evidence.files, diffstat })
  return { tree, files, valid: !patchViolations(evidence).scope && (ticket.mode !== 'plan' || !files.size) }
}

export class SnapshotError extends Error {
  constructor(reason: string, readonly path?: string) {
    super(reason)
  }
}

export type Entry = { mode: string; hash: string; size: number }
export type Entries = Map<string, Entry>

// Resolve in the Git tree, never through the host checkout. Expand links before
// processing ".." so a chain cannot escape even when lexical normalization looks safe.
function checkLink(path: string, links: Map<string, string>) {
  const stack: string[] = []
  const pending = path.split('/')
  let hops = 0
  const unsafe = () => new SnapshotError('unsupported_base_entry', redact(path))
  while (pending.length) {
    const part = pending.shift()!
    if (!part || part === '.') continue
    if (part === '..') {
      if (!stack.pop()) throw unsafe()
      continue
    }
    try { validatePath(part) } catch { throw unsafe() }
    const target = links.get([...stack, part].join('/'))
    if (target === undefined) stack.push(part)
    else {
      if (++hops > 40 || !target || /^(?:\/|[a-z]:)/i.test(target)) throw unsafe()
      pending.unshift(...target.split('/'))
    }
  }
}

export async function baseEntries(repo: string, base: string, signal: AbortSignal, limit = maxSnapshotBytes) {
  const listing = await readGit(repo, ['ls-tree', '--full-tree', '-rlz', oid.parse(base)], signal)
  const entries: Entries = new Map()
  const targets = new Map<string, string>()
  let bytes = 0
  for (const entry of listing.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    const path = entry.slice(tab + 1)
    try {
      validatePath(path)
      if (!path.trim() || redact(path) !== path || tab < 0) throw new Error()
    } catch {
      throw new SnapshotError('unsafe_base_path')
    }
    const match = /^(100644|100755|120000|160000) (blob|commit) ([a-f0-9]+) +(\d+|-)$/.exec(entry.slice(0, tab))
    if (!match || (match[1] === '160000') !== (match[2] === 'commit')) throw new SnapshotError('unsupported_base_entry', path)
    const [, mode, , hash, length] = match
    const size = mode === '160000' ? 0 : Number(length)
    if (!Number.isSafeInteger(size) || (bytes += size) > limit) throw new SnapshotError('base_size_limit')
    if (mode === '120000') targets.set(path, hash)
    entries.set(path, { mode, hash, size })
  }
  const links = new Map<string, string>()
  for (const [path, data] of await readBlobs(repo, targets, signal)) {
    if (data.length > 4095 || !isUtf8(data)) throw new SnapshotError('unsupported_base_entry', path)
    links.set(path, data.toString())
  }
  for (const path of links.keys()) checkLink(path, links)
  return { entries, links }
}

// Materialize only validated blobs, without Git metadata, filters or archive
// attributes. Create links last so no filesystem write traverses a link.
export async function materialize(repo: string, base: Awaited<ReturnType<typeof baseEntries>>, changes: SnapshotFiles,
  dir: string, signal: AbortSignal) {
  const blobs = new Map<string, string>()
  let batch = 0
  async function destination(path: string) {
    signal.throwIfAborted()
    const target = join(dir, path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    return target
  }
  async function write(path: string, data: Buffer, executable: boolean) {
    await writeFile(await destination(path), data, { signal, flag: 'wx', mode: executable ? 0o755 : 0o644 })
  }
  async function flush() {
    for (const [path, data] of await readBlobs(repo, blobs, signal)) {
      await write(path, data, base.entries.get(path)!.mode === '100755')
    }
    batch = 0
    blobs.clear()
  }
  for (const [path, { mode, hash, size }] of base.entries) {
    if (changes.has(path) || mode === '120000' || mode === '160000') continue
    if (batch + size + 100 > 8 * 1024 * 1024) await flush()
    blobs.set(path, hash)
    batch += size + 100
  }
  await flush()
  for (const [path, file] of changes) {
    if (file) await write(path, file.data, !!(file.mode & 0o100))
  }
  for (const [path, target] of base.links) await symlink(target, await destination(path))
}
