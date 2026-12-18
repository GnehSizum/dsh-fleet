import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { redact } from '../app/redact.ts'
import { runVerification } from '../app/verification.ts'
import type { DeploymentConfig } from '../deployment.ts'
import type { TicketStore } from '../store/db.ts'
import type { WorktreeManager } from '../worktree/manager.ts'
import { pathsConflict } from '../worktree/path-leases.ts'
import { compose, compositionFields, scratchDirectory } from './composition.ts'
import { dependencyPaths, mountDependencies, type DependencyMount } from './dependencies.ts'
import { id, text } from './plan.ts'
import { materialize, SnapshotError } from './snapshot.ts'
import type { StaticTeam } from './state.ts'

const count = z.int().nonnegative()
const exit = z.int().min(0).max(255)
export const integrationSchema = z.strictObject({
  id: z.uuid(), status: z.enum(['running', 'passed', 'failed']), reason: text.nullable(),
  startedAt: count, endedAt: count.nullable(), ...compositionFields, dependencyPaths: dependencyPaths.optional(),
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
    baseCommit: team.baseCommit ?? null, dependencyPaths: team.integration?.dependencyPaths ?? [],
    tasks: [], files: [], conflicts: [], checks: [], checksSummary: { passed: 0, failed: 0, rejected: 0 },
  }
}

export function snapshotPath(stateDir: string, teamId: string, result: Integration) {
  return join(stateDir, 'teams', teamId, 'integration-' + result.id)
}

export async function removeSnapshot(dir: string) {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
}

export async function integrate(team: StaticTeam, store: TicketStore, manager: WorktreeManager, config: DeploymentConfig,
  signal: AbortSignal) {
  const result = structuredClone(team.integrationResult!)
  const dir = snapshotPath(config.stateDir, team.teamId, result)
  const mounts: DependencyMount[] = []
  const { checks, timeoutMs, dependencyPaths: paths = [] } = team.integration!
  const policy = config.verification
  let created = false
  try {
    const combined = await compose(team, result, store, manager, signal)
    if (!combined) {
      const conflict = result.conflicts[0]
      result.reason = conflict.taskKey ? conflict.reason : 'unsafe_snapshot'
    } else {
      const { base, changes } = combined
      for (const path of paths) {
        if ([...base.entries.keys(), ...changes.keys()].some(other => pathsConflict(path, other))) {
          throw new SnapshotError('dependency_conflict', path)
        }
      }
      signal.throwIfAborted()
      await scratchDirectory(config.stateDir, team.teamId)
      await mkdir(dir, { mode: 0o700 })
      created = true
      await materialize(team.repo, base, changes, dir, signal)
      await mountDependencies(team.repo, paths, dir, mounts).catch(() => { throw new SnapshotError('unsafe_dependency') })
      const tests = await runVerification(dir, checks.map(c => c.command), {
        ...policy, timeoutMs: Math.min(timeoutMs ?? policy.timeoutMs, policy.timeoutMs),
      }, signal, 'isolated', mounts)
      for (const [index, check] of checks.entries()) {
        const test = tests[index]
        if (!test && signal.aborted) break
        const status = !test ? 'rejected' : test.status !== 'completed' ? test.status
          : test.exitCode === check.expectedExitCode ? 'passed' : 'failed'
        result.checks.push({ ...check, status, exitCode: test?.exitCode ?? null, durationMs: test?.durationMs ?? 0,
          output: redact((test?.output ?? '').replaceAll(team.repo + '/', '/work/')),
          outputHash: test?.outputHash ?? null, truncated: test?.truncated ?? false })
        result.checksSummary[status === 'passed' || status === 'rejected' ? status : 'failed']++
        if (status !== 'passed') result.reason ??= 'check_' + status
      }
      if (signal.aborted) result.reason = 'interrupted'
    }
  } catch (error) {
    if (error instanceof SnapshotError) result.conflicts.push({ reason: error.message, path: error.path })
    result.reason = signal.aborted ? 'interrupted' : 'unsafe_snapshot'
  } finally {
    for (const { handle } of mounts) await handle.close().catch(() => { result.reason = 'cleanup_failed' })
    if (created) await removeSnapshot(dir).catch(() => { result.reason = 'cleanup_failed' })
  }
  return result
}
