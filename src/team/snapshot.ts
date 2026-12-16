import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { redact } from '../app/redact.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import { readBlobs, readGit, validatePath, type SnapshotFiles } from '../worktree/evidence.ts'
import type { WorktreeManager } from '../worktree/manager.ts'

const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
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
  const { head, fingerprint, scope } = evidence
  // Git diff intentionally omits some changes for skip-worktree and
  // assume-unchanged entries. They cannot certify a complete snapshot.
  const index = await readGit(ticket.cwd, ['ls-files', '-v', '-z'], signal)
  if (index.split('\0').some(row => row && !row.startsWith('H '))) throw new Error('Incomplete worktree index')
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
  return { tree, files, valid: !scope.violations.length && (ticket.mode !== 'plan' || !files.size) }
}

export class SnapshotError extends Error {
  constructor(reason: string, readonly path?: string) {
    super(reason)
  }
}

// Materialize ordinary blobs directly. Checkout/archive would run filters or
// honor export-ignore/export-subst, and a linked worktree exposes the original Git dir.
export async function materialize(repo: string, base: string, changes: SnapshotFiles, dir: string, signal: AbortSignal) {
  const listing = await readGit(repo, ['ls-tree', '--full-tree', '-rlz', oid.parse(base)], signal)
  const blobs = new Map<string, string>()
  const modes = new Map<string, number>()
  let bytes = 0
  let batch = 0
  async function write(path: string, data: Buffer, mode: number) {
    signal.throwIfAborted()
    const target = join(dir, path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, data, { signal, flag: 'wx', mode: mode & 0o100 ? 0o755 : 0o644 })
  }
  async function flush() {
    for (const [path, data] of await readBlobs(repo, blobs, signal)) await write(path, data, modes.get(path)!)
    batch = 0
    blobs.clear()
    modes.clear()
  }
  for (const entry of listing.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t')
    if (tab < 0) throw new SnapshotError('unsafe_base_path')
    const path = entry.slice(tab + 1)
    try {
      validatePath(path)
    } catch {
      throw new SnapshotError('unsafe_base_path')
    }
    const match = /^(100644|100755) blob ([a-f0-9]+) +(\d+)$/.exec(entry.slice(0, tab))
    if (!match) throw new SnapshotError('unsupported_base_entry', path.trim() ? redact(path) : undefined)
    const [, mode, hash, size] = match
    if (changes.has(path)) continue
    bytes += Number(size)
    if (bytes > maxSnapshotBytes) throw new SnapshotError('base_size_limit')
    if (batch + Number(size) + 100 > 8 * 1024 * 1024) await flush()
    blobs.set(path, hash)
    modes.set(path, parseInt(mode, 8))
    batch += Number(size) + 100
  }
  await flush()
  for (const [path, file] of changes) {
    validatePath(path)
    if (file) await write(path, file.data, file.mode)
  }
}
