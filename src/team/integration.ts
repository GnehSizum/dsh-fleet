import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { redact } from '../app/redact.ts'
import { runVerification } from '../app/verification.ts'
import type { DeploymentConfig } from '../deployment.ts'
import type { TicketStore } from '../store/db.ts'
import type { SnapshotFiles } from '../worktree/evidence.ts'
import type { WorktreeManager } from '../worktree/manager.ts'
import { isSharedConfig, pathsConflict } from '../worktree/path-leases.ts'
import { id, text } from './plan.ts'
import { materialize, maxSnapshotBytes, recordedTree, SnapshotError, taskTree, treeSchema } from './snapshot.ts'
import type { StaticTeam } from './state.ts'

const count = z.int().nonnegative()
const exit = z.int().min(0).max(255)
export const integrationSchema = z.strictObject({
  id: z.uuid(), status: z.enum(['running', 'passed', 'failed']), reason: text.nullable(),
  startedAt: count, endedAt: count.nullable(), baseCommit: treeSchema.shape.baseCommit.nullable(),
  tasks: z.array(treeSchema.extend({ taskKey: id, ticketId: id })),
  files: z.array(text), conflicts: z.array(z.strictObject({
    taskKey: id.optional(), reason: text, path: text.optional(), otherTask: id.optional(), otherPath: text.optional(),
  })),
  checksSummary: z.strictObject({ passed: count, failed: count, rejected: count }),
  checks: z.array(z.strictObject({
    id, command: text, expectedExitCode: exit, exitCode: exit.nullable(), durationMs: count,
    status: z.enum(['passed', 'failed', 'rejected', 'timeout', 'error', 'limit']),
    output: z.string().refine(value => redact(value) === value),
    outputHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(), truncated: z.boolean(),
  })).max(5),
}).refine(({ checks, checksSummary }) => {
  const passed = checks.filter(c => c.status === 'passed').length
  const rejected = checks.filter(c => c.status === 'rejected').length
  return checksSummary.passed === passed && checksSummary.rejected === rejected &&
    checksSummary.failed === checks.length - passed - rejected &&
    checks.every(c => c.status !== 'passed' || (c.exitCode === c.expectedExitCode && !!c.outputHash))
}, 'Invalid integration check results')
export type Integration = z.output<typeof integrationSchema>

export function beginIntegration(team: StaticTeam): Integration {
  return {
    id: randomUUID(), status: 'running', startedAt: Math.max(Date.now(), team.updatedAt), endedAt: null, reason: null,
    baseCommit: null, tasks: [], files: [], conflicts: [], checks: [], checksSummary: { passed: 0, failed: 0, rejected: 0 },
  }
}

export function snapshotPath(stateDir: string, teamId: string, result: Integration) {
  return join(stateDir, 'teams', teamId, 'integration-' + result.id)
}

export async function removeSnapshot(dir: string) {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
}

async function collect(team: StaticTeam, result: Integration, store: TicketStore, manager: WorktreeManager, signal: AbortSignal) {
  const changes: SnapshotFiles = new Map()
  const owners = new Map<string, string>()
  let shared: { path: string; taskKey: string } | undefined
  for (const { taskKey, attempts } of team.tasks) {
    const ticketId = attempts[0].ticketId!
    const tree = recordedTree(store, ticketId)
    if (!tree) {
      result.conflicts.push({ taskKey, reason: 'missing_evidence' })
      continue
    }
    result.tasks.push({ taskKey, ticketId, ...tree })
    result.baseCommit ??= tree.baseCommit
    if (tree.baseCommit !== result.baseCommit) result.conflicts.push({ taskKey, reason: 'base_mismatch' })
    for (const path of tree.files) {
      const overlap = [...owners].find(([other, key]) => key !== taskKey && pathsConflict(path, other))
      if (overlap) {
        result.conflicts.push({ taskKey, path, otherTask: overlap[1], otherPath: overlap[0],
          reason: isSharedConfig(path) ? 'shared_config_conflict' : 'path_conflict' })
      } else if (isSharedConfig(path)) {
        if (shared && shared.taskKey !== taskKey) {
          result.conflicts.push({ taskKey, path, otherTask: shared.taskKey, otherPath: shared.path, reason: 'shared_config_conflict' })
        }
        shared ??= { path, taskKey }
      }
      owners.set(path, taskKey)
    }
  }
  result.files = [...owners.keys()].sort()
  if (result.conflicts.length) return changes
  let bytes = 0
  for (const { taskKey, ticketId, ...recorded } of result.tasks) {
    signal.throwIfAborted()
    const ticket = store.getTicket(ticketId)!
    try {
      if (ticket.baseCommit !== recorded.baseCommit) {
        result.conflicts.push({ taskKey, reason: 'base_mismatch' })
        break
      }
      const { tree, files, valid } = await taskTree(manager, ticket, signal)
      if (!valid || !isDeepStrictEqual(tree, recorded)) throw new Error('Changed tree')
      for (const [path, file] of files) {
        bytes += file?.data.length ?? 0
        if (bytes > maxSnapshotBytes || redact(path) !== path) throw new Error('Unsafe change')
        changes.set(path, file)
      }
    } catch {
      signal.throwIfAborted()
      result.conflicts.push({ taskKey, reason: 'unsafe_or_changed_tree' })
      break
    }
  }
  return changes
}

export async function integrate(team: StaticTeam, store: TicketStore, manager: WorktreeManager, config: DeploymentConfig,
  signal: AbortSignal) {
  const result = structuredClone(team.integrationResult!)
  const dir = snapshotPath(config.stateDir, team.teamId, result)
  const { checks, timeoutMs } = team.integration!
  const policy = config.verification
  let created = false
  try {
    const changes = await collect(team, result, store, manager, signal)
    if (result.conflicts.length) {
      result.reason = result.conflicts[0].reason
    } else {
      signal.throwIfAborted()
      await mkdir(dir, { mode: 0o700 })
      created = true
      await materialize(team.repo, result.baseCommit!, changes, dir, signal)
      const tests = await runVerification(dir, checks.map(c => c.command), {
        ...policy, timeoutMs: Math.min(timeoutMs ?? policy.timeoutMs, policy.timeoutMs),
      }, signal, 'isolated')
      for (const [index, check] of checks.entries()) {
        const test = tests[index]
        if (!test && signal.aborted) break
        const status = !test ? 'rejected' : test.status !== 'completed' ? test.status
          : test.exitCode === check.expectedExitCode ? 'passed' : 'failed'
        result.checks.push({ ...check, status, exitCode: test?.exitCode ?? null, durationMs: test?.durationMs ?? 0,
          output: redact(test?.output ?? ''), outputHash: test?.outputHash ?? null, truncated: test?.truncated ?? false })
        result.checksSummary[status === 'passed' || status === 'rejected' ? status : 'failed']++
        if (status !== 'passed') result.reason ??= 'check_' + status
      }
      if (signal.aborted) result.reason = 'interrupted'
    }
  } catch (error) {
    if (error instanceof SnapshotError) result.conflicts.push({ reason: error.message, path: error.path })
    result.reason = signal.aborted ? 'interrupted' : 'unsafe_snapshot'
  } finally {
    if (created) await removeSnapshot(dir).catch(() => { result.reason = 'cleanup_failed' })
  }
  return result
}
