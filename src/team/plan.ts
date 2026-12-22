import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { executorKinds, supportsReadOnly } from '../contracts.ts'
import { contextSchema } from '../app/context.ts'
import { effortSchema, grokEffortSchema, modelNameSchema } from '../app/model-settings.ts'
import { redact } from '../app/redact.ts'
import { checksSchema } from '../app/review.ts'
import { allowedCommand, totalTimeoutMs } from '../app/verification.ts'
import type { DeploymentConfig } from '../deployment.ts'
import { normalizeOwnedPath, ownedPathSchema, pathLeaseDetails, pathsConflict, repositoryRoot } from '../worktree/path-leases.ts'
import { dependencyPaths, validateDependencies } from './dependencies.ts'

export const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
export const text = z.string().refine(value => !!value.trim() && redact(value) === value)
export const id = text.max(128).refine(value => value.trim() === value)
export const teamIdSchema = id.regex(/^[a-zA-Z0-9_-]+$/)
export const taskSpecSchema = z.strictObject({
  taskKey: id, title: text, brief: text, ownedPaths: z.array(ownedPathSchema.pipe(text)), executor: z.enum(executorKinds),
})
export const createTeamSchema = z.strictObject({
  teamId: teamIdSchema, initiatorSession: id.optional(), repo: text.refine(isAbsolute), tasks: z.array(taskSpecSchema).optional(),
})

const model = modelNameSchema.regex(/^[^\s\p{Cc}]+$/u).pipe(text)
const executor = taskSpecSchema.shape.executor
const legacyApproval = z.strictObject({ approvedBy: text, reason: text })
export const approvalMetadata = legacyApproval.extend({
  approvalId: z.uuidv4(), approvedAt: z.int().positive(), expiresAt: z.int().positive(),
})
export const receiptSchema = approvalMetadata.extend({ fileHash: z.string().regex(/^[a-f0-9]{64}$/) })
export type ApprovalReceipt = z.output<typeof receiptSchema>
export const planFields = z.strictObject({
  // Keep the legacy projection (including key order) for existing v2 digests.
  approval: z.union([receiptSchema, legacyApproval]),
  maxConcurrency: z.int().min(1).max(2),
  totalBudgetTokens: z.int().positive().nullable(),
  verificationPolicy: z.strictObject({
    requireGate0: z.boolean().default(false),
    requireVerifier: z.boolean().default(false),
    maxReworks: z.int().min(0).max(2).default(0),
    maxRetries: z.int().min(0).max(1).default(0),
  }).refine(p => !p.maxReworks || p.requireVerifier, 'Rework requires independent verification').optional(),
  integration: z.strictObject({
    checks: checksSchema.refine(checks => checks.every(c => c.expectedExitCode >= 0 && c.expectedExitCode <= 255)),
    dependencyPaths: dependencyPaths.optional(),
    timeoutMs: z.int().positive().max(totalTimeoutMs).optional(),
  }).optional(),
})
const taskFields = z.strictObject({
  dependsOn: z.array(id), budgetTokens: z.int().positive().nullable(), context: contextSchema,
  mode: z.enum(['plan', 'implement']), model: model.nullable(), effort: effortSchema,
})
export const frozenFields = taskFields.extend({
  leasePaths: z.array(z.string()).nonempty(), resolvedPaths: z.array(z.string()),
})

const requested = taskSpecSchema.extend({
  ...taskFields.shape, executor, context: contextSchema.optional(),
  mode: taskFields.shape.mode.default('implement'), model,
})
export const templateSchema = createTeamSchema.omit({ initiatorSession: true }).extend({
  ...planFields.omit({ approval: true }).shape, tasks: z.array(requested).nonempty(),
})
export const planSchema = templateSchema.extend({ approval: z.strictObject({ approvalId: approvalMetadata.shape.approvalId }) })
export const startSchema = z.union([
  z.strictObject({ approvalId: approvalMetadata.shape.approvalId, expectedPlanDigest: z.string().regex(/^[a-fA-F0-9]{64}$/) }),
  planSchema,
])
export type PlanInput = z.input<typeof startSchema>
export type RequestedTask = z.output<typeof requested>

// Project only approved fields, in schema order. Mutable attempt data never enters the hash.
const frozenTask = z.object({ ...taskSpecSchema.shape, ...frozenFields.shape, executor })
const frozenPlan = z.object({
  ...createTeamSchema.shape, ...planFields.shape, baseCommit: oid.optional(), initiatorSession: id, tasks: z.array(frozenTask).nonempty(),
})
export type Plan = z.output<typeof frozenPlan>
export type PlannedTask = Plan['tasks'][number]

// Each wave is sorted by the frozen plan, independent of completion order.
export function topology<T extends { taskKey: string; dependsOn: string[] }>(tasks: T[]) {
  const ancestors = new Map<string, Set<string>>()
  const ordered: T[] = []
  while (ordered.length < tasks.length) {
    const wave = tasks.filter(t => !ancestors.has(t.taskKey) && t.dependsOn.every(key => ancestors.has(key)))
    if (!wave.length) throw new Error('Cyclic dependencies')
    for (const task of wave) {
      const keys = new Set(task.dependsOn)
      for (const key of task.dependsOn) for (const parent of ancestors.get(key)!) keys.add(parent)
      ancestors.set(task.taskKey, keys)
      ordered.push(task)
    }
  }
  return { ordered, ancestors }
}

function validateDag(tasks: PlannedTask[]) {
  const keys = new Set<string>()
  for (const task of tasks) {
    if (keys.has(task.taskKey)) throw new Error('Duplicate taskKey')
    if (task.mode === 'plan' && !supportsReadOnly(task.executor)) throw new Error('Plan mode requires Codex or Grok')
    if (task.executor === 'grok') grokEffortSchema.parse(task.effort)
    if (!isDeepStrictEqual(task.context.ownedPaths, task.ownedPaths) ||
        task.ownedPaths.some(path => normalizeOwnedPath(path) !== path)) throw new Error('Invalid frozen ownedPaths')
    keys.add(task.taskKey)
  }
  for (const { taskKey, dependsOn } of tasks) {
    if (new Set(dependsOn).size !== dependsOn.length) throw new Error('Duplicate dependency')
    for (const key of dependsOn) {
      if (key === taskKey || !keys.has(key)) throw new Error('Invalid dependency')
    }
  }
  topology(tasks)
}

export function planDigest(value: unknown) {
  const plan = frozenPlan.parse(value)
  validateDag(plan.tasks)
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex')
}

export function teamAgyEnabled(agy?: DeploymentConfig['agy']) {
  return agy?.enabled === true && agy.isolation === 'bwrap'
}

export function checkPolicy(parsed: z.output<typeof templateSchema>, limit: number, verification: DeploymentConfig['verification'],
  agy?: DeploymentConfig['agy']) {
  if (parsed.tasks.some(t => t.executor === 'agy') && !teamAgyEnabled(agy)) {
    throw new Error('Agy team tasks require agy.enabled=true and agy.isolation=bwrap')
  }
  if (parsed.maxConcurrency > limit) throw new Error('Team maxConcurrency exceeded')
  const { integration } = parsed
  if (integration && (integration.checks.length > verification.maxCommands ||
      (integration.timeoutMs ?? 0) > verification.timeoutMs ||
      integration.checks.some(c => !verification.enabled || !allowedCommand(c.command, verification.allowedCommands)))) {
    throw new Error('Integration exceeds host verification policy')
  }
}

export async function freezeTemplate(parsed: z.output<typeof templateSchema>, resolveBase: (repo: string) => Promise<string>) {
  const repo = repositoryRoot(parsed.repo)
  if (repo !== parsed.repo) throw new Error('Expected canonical repository root')
  const tasks = parsed.tasks.map(task => {
    const ownedPaths = task.ownedPaths.map(normalizeOwnedPath)
    if (task.context?.ownedPaths && !isDeepStrictEqual(task.context.ownedPaths.map(normalizeOwnedPath), ownedPaths)) {
      throw new Error('Conflicting ownedPaths')
    }
    const context = contextSchema.parse({ ...task.context, ownedPaths })
    const { paths: leasePaths, resolvedPaths } = pathLeaseDetails(repo, ownedPaths)
    return { ...task, ownedPaths, context, leasePaths, resolvedPaths }
  })
  validateDag(tasks)
  await validateDependencies(repo, parsed.integration?.dependencyPaths ?? [])
  const baseCommit = oid.parse(await resolveBase(repo))
  return { ...parsed, repo, baseCommit, tasks }
}

export function pathsUnchanged(repo: string, task: PlannedTask) {
  try {
    const actual = pathLeaseDetails(repo, task.ownedPaths)
    return actual.repo === repo && isDeepStrictEqual(actual.paths, task.leasePaths) &&
      isDeepStrictEqual(actual.resolvedPaths, task.resolvedPaths)
  } catch {
    return false
  }
}

export function serialReason(a: PlannedTask, b: PlannedTask) {
  if (!a.ownedPaths.length || !b.ownedPaths.length) return 'repository_exclusive'
  if (a.leasePaths.includes('') || b.leasePaths.includes('')) return 'shared_config_or_repository'
  if (a.ownedPaths.some(x => b.ownedPaths.some(y => pathsConflict(x, y)))) return 'path_overlap'
  if (a.leasePaths.some(x => b.leasePaths.some(y => pathsConflict(x, y)))) return 'path_alias'
}
