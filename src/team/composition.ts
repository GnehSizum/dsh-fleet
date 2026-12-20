import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { redact } from '../app/redact.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import { gitBytes, readGit, type SnapshotFiles } from '../worktree/evidence.ts'
import type { WorktreeManager } from '../worktree/manager.ts'
import { isSharedConfig, pathsConflict } from '../worktree/path-leases.ts'
import { id, oid, text, topology } from './plan.ts'
import { baseEntries, maxSnapshotBytes, recordedTree, SnapshotError, taskTree, treeSchema, type Entries } from './snapshot.ts'
import type { StaticTask, StaticTeam } from './state.ts'

export const conflictSchema = z.strictObject({
  taskKey: id.optional(), reason: text, path: text.optional(), otherTask: id.optional(), otherPath: text.optional(),
})
export const upstreamSchema = z.array(z.strictObject({ taskKey: id, ticketId: id, baseCommit: oid, fingerprint: treeSchema.shape.fingerprint }))
export const compositionFields = {
  baseCommit: oid.nullable(), tasks: z.array(treeSchema.extend({ taskKey: id, ticketId: id })),
  files: z.array(text), conflicts: z.array(conflictSchema),
}
const compositionSchema = z.object(compositionFields)
type Composition = z.output<typeof compositionSchema>

function upstream(tasks: Composition['tasks']) {
  return tasks.map(({ taskKey, ticketId, baseCommit, fingerprint }) => ({ taskKey, ticketId, baseCommit, fingerprint }))
}

// Recheck the recorded files and diffstat as well as HEAD and fingerprint.
async function capturedDelta(manager: WorktreeManager, ticket: Ticket, signal: AbortSignal,
  recorded: () => ReturnType<typeof recordedTree>, source?: { fingerprint: string }) {
  const { tree, files, valid } = await taskTree(manager, ticket, signal)
  if (!valid || (source && tree.fingerprint !== source.fingerprint) || !isDeepStrictEqual(tree, recorded())) {
    throw new SnapshotError('unsafe_or_changed_tree')
  }
  return files
}

// A scheduler slot can open long after reservation. Recheck the captured
// sources immediately before creating a dependent worktree.
export async function recheckUpstream(sources: z.output<typeof upstreamSchema>, store: TicketStore,
  manager: WorktreeManager, signal: AbortSignal) {
  const changes: SnapshotFiles = new Map()
  for (const source of sources) {
    const ticket = store.getTicket(source.ticketId)
    if (!ticket || ticket.baseCommit !== source.baseCommit) throw new SnapshotError('base_mismatch')
    const files = await capturedDelta(manager, ticket, signal, () => recordedTree(store, source.ticketId), source)
    for (const [path, file] of files) changes.set(path, file)
  }
  return changes
}

// Checkout can expand ident or convert line endings even with external filters
// disabled. The executor must see the bytes that were approved for composition.
export async function verifyCheckout(dir: string, changes: SnapshotFiles, signal: AbortSignal) {
  const root = await realpath(dir)
  for (const [path, file] of changes) {
    signal.throwIfAborted()
    const target = join(root, path)
    const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!file && !stat) continue
    if (!file || !stat?.isFile() || stat.nlink !== 1 || stat.size !== file.data.length ||
        fileMode(stat.mode) !== fileMode(file.mode) || await realpath(target) !== target ||
        !file.data.equals(await readFile(target, { signal, flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }))) {
      throw new SnapshotError('checkout_mismatch')
    }
  }
}

function fileMode(mode: number) {
  return mode & 0o100 ? '100755' : '100644'
}

// Reconstruct the exact preimage of each dependent delta. Comparing the full
// Git tree also rules out unrelated paths smuggled into a synthetic commit.
async function verifyBase(repo: string, root: string, entries: Entries, changes: SnapshotFiles, commit: string, signal: AbortSignal, limit = maxSnapshotBytes) {
  const parents = await readGit(repo, ['rev-list', '-1', '--parents', commit], signal)
  if (parents.trim() !== commit + ' ' + root) throw new SnapshotError('base_mismatch')
  const expected = new Map(entries)
  for (const [path, file] of changes) {
    if (!file) expected.delete(path)
    else {
      const size = file.data.length
      const hash = createHash(root.length === 40 ? 'sha1' : 'sha256').update(`blob ${size}\0`).update(file.data).digest('hex')
      expected.set(path, { mode: fileMode(file.mode), hash, size })
    }
  }
  const actual = await baseEntries(repo, commit, signal, limit)
  if (!isDeepStrictEqual(actual.entries, expected)) throw new SnapshotError('base_mismatch')
}

// The database no longer creates filesystem parents for transient Git data.
export async function scratchDirectory(stateDir: string, teamId: string) {
  const root = join(stateDir, 'teams')
  const dir = join(root, teamId)
  for (const path of [root, dir]) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    if (!(await lstat(path)).isDirectory()) throw new SnapshotError('unsafe_snapshot')
  }
  return dir
}

// Plumbing only. No user index, checkout, branch update, merge or hooks.
async function writeBaseline(team: StaticTeam, root: string, changes: SnapshotFiles, stateDir: string, signal: AbortSignal) {
  const temp = await mkdtemp(join(await scratchDirectory(stateDir, team.teamId), 'baseline-'))
  const run = async (args: string[], input?: string | Buffer) =>
    (await gitBytes(team.repo, args, signal, input, join(temp, 'index'))).toString().trim()
  try {
    await run(['read-tree', '--no-sparse-checkout', root])
    const records = []
    for (const [path, file] of changes) {
      const hash = file ? oid.parse(await run(['hash-object', '-w', '--no-filters', '--stdin'], file.data)) : '0'.repeat(root.length)
      records.push(`${file ? fileMode(file.mode) : '0'} ${hash}\t${path}\0`)
    }
    if (records.length) await run(['update-index', '-z', '--index-info'], records.join(''))
    const tree = oid.parse(await run(['write-tree']))
    return oid.parse(await run(['-c', 'user.name=Fleet', '-c', 'user.email=fleet@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', root, '-m', 'Fleet dependency baseline']))
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

function overlay(deltas: Map<string, SnapshotFiles>, keys?: Set<string>) {
  const changes: SnapshotFiles = new Map()
  for (const [key, files] of deltas) {
    if (!keys || keys.has(key)) for (const [path, file] of files) changes.set(path, file)
  }
  return changes
}

// Disjoint changes commute. An overlapping file may only be replaced by a
// descendant whose own base contains exactly the preceding ancestor results.
export async function compose(team: StaticTeam, result: Composition, store: TicketStore, manager: WorktreeManager,
  signal: AbortSignal, target?: StaticTask, limit = maxSnapshotBytes) {
  const { ordered, ancestors } = topology(team.tasks)
  const selected = target ? ordered.filter(t => ancestors.get(target.taskKey)!.has(t.taskKey)) : ordered
  const owners = new Map<string, string>()
  const deltas = new Map<string, SnapshotFiles>()
  let taskKey: string | undefined
  try {
    for (const task of selected) {
      taskKey = task.taskKey
      const ticketId = task.attempts.at(-1)?.ticketId
      const tree = ticketId && recordedTree(store, ticketId)
      if (task.state !== 'succeeded' || !ticketId || !tree) {
        result.conflicts.push({ taskKey, reason: 'missing_evidence' })
        continue
      }
      result.tasks.push({ taskKey, ticketId, ...tree })
      result.baseCommit ??= tree.baseCommit
      const parents = ancestors.get(taskKey)!
      if ((task.attempts.at(-1)!.baseCommit ?? result.baseCommit) !== tree.baseCommit ||
          (!parents.size && tree.baseCommit !== result.baseCommit)) {
        result.conflicts.push({ taskKey, reason: 'base_mismatch' })
      }
      for (const path of tree.files) {
        for (const [otherPath, otherTask] of owners) {
          if (taskKey === otherTask || parents.has(otherTask)) continue
          const shared = isSharedConfig(path) && isSharedConfig(otherPath)
          if (shared || pathsConflict(path, otherPath)) {
            result.conflicts.push({ taskKey, path, otherTask, otherPath,
              reason: shared ? 'shared_config_conflict' : 'path_conflict' })
            break
          }
        }
        owners.set(path, taskKey)
      }
    }
    result.files = [...owners.keys()].sort()
    if (result.conflicts.length) return
    taskKey = undefined
    const root = result.baseCommit!
    const base = await baseEntries(team.repo, root, signal, limit)
    const protectedPaths = [...base.entries].filter(([, entry]) => ['120000', '160000'].includes(entry.mode))
    let bytes = 0
    for (const [index, task] of selected.entries()) {
      signal.throwIfAborted()
      const { taskKey: key, ticketId, ...recorded } = result.tasks[index]
      taskKey = key
      const ticket = store.getTicket(ticketId)
      if (!ticket || ticket.baseCommit !== recorded.baseCommit) throw new SnapshotError('base_mismatch')
      const parents = ancestors.get(key)!
      if (parents.size) {
        const sources = upstream(result.tasks.filter(t => parents.has(t.taskKey)))
        if (!isDeepStrictEqual(task.attempts.at(-1)!.upstream, sources)) throw new SnapshotError('base_mismatch')
        await verifyBase(team.repo, root, base.entries, overlay(deltas, parents), recorded.baseCommit, signal, limit)
      }
      const files = await capturedDelta(manager, ticket, signal, () => recorded)
      for (const [path, file] of files) {
        bytes += file?.data.length ?? 0
        if (bytes > limit || redact(path) !== path ||
            protectedPaths.some(([other]) => pathsConflict(path, other))) throw new SnapshotError('unsafe_or_changed_tree')
      }
      deltas.set(key, files)
    }
    return { base, changes: overlay(deltas) }
  } catch (error) {
    signal.throwIfAborted()
    result.conflicts.push(error instanceof SnapshotError
      ? { taskKey, reason: error.message, path: error.path }
      : { taskKey, reason: 'unsafe_or_changed_tree' })
  }
}

export async function prepareBaseline(team: StaticTeam, task: StaticTask, store: TicketStore, manager: WorktreeManager,
  stateDir: string, signal: AbortSignal, limit = maxSnapshotBytes) {
  const result: Composition = { baseCommit: team.baseCommit ?? null, tasks: [], files: [], conflicts: [] }
  try {
    if (!task.dependsOn.length) {
      // A pre-M5 ledger has no pinned team base. Prefer a previously bound root.
      const first = team.tasks.find(t => !t.dependsOn.length && t.attempts.length)?.attempts.at(-1)
      const baseCommit = team.baseCommit ?? (first ? first.baseCommit ?? store.getTicket(first.ticketId!)?.baseCommit
        : await manager.resolveBase(team.repo, signal))
      if (!baseCommit) throw new SnapshotError('missing_base')
      return { baseCommit, upstream: [] }
    }
    const combined = await compose(team, result, store, manager, signal, task, limit)
    if (combined) {
      const { base, changes } = combined
      const baseCommit = await writeBaseline(team, result.baseCommit!, changes, stateDir, signal)
      await verifyBase(team.repo, result.baseCommit!, base.entries, changes, baseCommit, signal, limit)
      return { baseCommit, upstream: upstream(result.tasks) }
    }
  } catch (error) {
    signal.throwIfAborted()
    result.conflicts.push({ reason: error instanceof SnapshotError ? error.message : 'synthesis_failed' })
  }
  return { conflicts: result.conflicts, upstream: upstream(result.tasks) }
}
