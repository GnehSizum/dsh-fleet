import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { contextSchema } from '../app/context.ts'
import { effortSchema, modelNameSchema } from '../app/model-settings.ts'
import { redact } from '../app/redact.ts'
import { checksSchema } from '../app/review.ts'
import { allowedCommand, totalTimeoutMs } from '../app/verification.ts'
import type { DeploymentConfig } from '../deployment.ts'
import { normalizeOwnedPath, ownedPathSchema, pathLeaseDetails, pathsConflict, repositoryRoot } from '../worktree/path-leases.ts'

export const text = z.string().refine(value => !!value.trim() && redact(value) === value)
export const id = text.max(128).refine(value => value.trim() === value)
export const teamIdSchema = id.regex(/^[a-zA-Z0-9_-]+$/)
export const taskSpecSchema = z.strictObject({
  taskKey: id, title: text, brief: text, ownedPaths: z.array(ownedPathSchema.pipe(text)), executor: z.enum(['codex', 'agy', 'ds']),
})
export const createTeamSchema = z.strictObject({
  teamId: teamIdSchema, initiatorSession: id.optional(), repo: text.refine(isAbsolute), tasks: z.array(taskSpecSchema).optional(),
})

const model = modelNameSchema.regex(/^[^\s\p{Cc}]+$/u).pipe(text)
const executor = z.enum(['codex', 'ds'])
export const planFields = z.strictObject({
  approval: z.strictObject({ approvedBy: text, reason: text }),
  maxConcurrency: z.int().min(1).max(2),
  totalBudgetTokens: z.int().positive(),
  integration: z.strictObject({
    checks: checksSchema.refine(checks => checks.every(c => c.expectedExitCode >= 0 && c.expectedExitCode <= 255)),
    timeoutMs: z.int().positive().max(totalTimeoutMs).optional(),
  }).optional(),
})
const taskFields = z.strictObject({
  dependsOn: z.array(id), budgetTokens: z.int().positive(), context: contextSchema,
  mode: z.enum(['plan', 'implement']), model: model.nullable(), effort: effortSchema,
})
export const frozenFields = taskFields.extend({
  leasePaths: z.array(z.string()).nonempty(), resolvedPaths: z.array(z.string()),
})

const requested = taskSpecSchema.extend({
  ...taskFields.shape, executor, context: contextSchema.optional(),
  mode: taskFields.shape.mode.default('implement'), model: model.optional(), effort: effortSchema.optional(),
})
export const planSchema = createTeamSchema.omit({ initiatorSession: true }).extend({
  ...planFields.shape, tasks: z.array(requested).nonempty(),
})
export type PlanInput = z.input<typeof planSchema>
export type RequestedTask = z.output<typeof requested>

// Project only approved fields, in schema order. Mutable attempt data never enters the hash.
const frozenTask = z.object({ ...taskSpecSchema.shape, ...frozenFields.shape, executor })
const frozenPlan = z.object({
  ...createTeamSchema.shape, ...planFields.shape, initiatorSession: id, tasks: z.array(frozenTask).nonempty(),
})
export type Plan = z.output<typeof frozenPlan>
export type PlannedTask = Plan['tasks'][number]

function validateDag(tasks: PlannedTask[]) {
  const remaining = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const task of tasks) {
    if (remaining.has(task.taskKey)) throw new Error('Duplicate taskKey')
    if (task.mode === 'plan' && task.executor !== 'codex') throw new Error('Plan mode requires Codex')
    if (!isDeepStrictEqual(task.context.ownedPaths, task.ownedPaths) ||
        task.ownedPaths.some(path => normalizeOwnedPath(path) !== path)) throw new Error('Invalid frozen ownedPaths')
    remaining.set(task.taskKey, task.dependsOn.length)
    children.set(task.taskKey, [])
  }
  for (const { taskKey, dependsOn } of tasks) {
    if (new Set(dependsOn).size !== dependsOn.length) throw new Error('Duplicate dependency')
    for (const key of dependsOn) {
      if (key === taskKey || !children.has(key)) throw new Error('Invalid dependency')
      children.get(key)!.push(taskKey)
    }
  }
  const ready = tasks.filter(task => !task.dependsOn.length).map(task => task.taskKey)
  for (const key of ready) {
    for (const child of children.get(key)!) {
      const count = remaining.get(child)! - 1
      remaining.set(child, count)
      if (!count) ready.push(child)
    }
  }
  if (ready.length !== tasks.length) throw new Error('Cyclic dependencies')
}

export function planDigest(value: unknown) {
  const plan = frozenPlan.parse(value)
  validateDag(plan.tasks)
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex')
}

export function freezePlan(input: PlanInput, initiatorSession: string, limit: number,
  resolve: (task: RequestedTask) => Pick<PlannedTask, 'model' | 'effort'>, verification: DeploymentConfig['verification']) {
  const parsed = planSchema.parse(input)
  if (parsed.maxConcurrency > limit) throw new Error('Team maxConcurrency exceeded')
  const { integration } = parsed
  if (integration && (integration.checks.length > verification.maxCommands ||
      (integration.timeoutMs ?? 0) > verification.timeoutMs ||
      integration.checks.some(c => !verification.enabled || !allowedCommand(c.command, verification.allowedCommands)))) {
    throw new Error('Integration exceeds host verification policy')
  }
  const repo = repositoryRoot(parsed.repo)
  const tasks = parsed.tasks.map(task => {
    const ownedPaths = task.ownedPaths.map(normalizeOwnedPath)
    if (task.context?.ownedPaths && !isDeepStrictEqual(task.context.ownedPaths.map(normalizeOwnedPath), ownedPaths)) {
      throw new Error('Conflicting ownedPaths')
    }
    const context = contextSchema.parse({ ...task.context, ownedPaths })
    const { paths: leasePaths, resolvedPaths } = pathLeaseDetails(repo, ownedPaths)
    return { ...task, ...resolve(task), ownedPaths, context, leasePaths, resolvedPaths }
  })
  const plan = frozenPlan.parse({ ...parsed, repo, tasks, initiatorSession })
  return { ...plan, planDigest: planDigest(plan) }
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
