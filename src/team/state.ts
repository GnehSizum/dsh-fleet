import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { verdictSchema } from '../app/review.ts'
import { conflictSchema, upstreamSchema } from './composition.ts'
import { integrationSchema, type Integration } from './integration.ts'
import {
  createTeamSchema, frozenFields, id, oid, topology, planDigest, planFields, serialReason, taskSpecSchema, text, type Plan, type PlannedTask,
} from './plan.ts'
export { createTeamSchema, taskSpecSchema, teamIdSchema } from './plan.ts'

const terminal = ['succeeded', 'failed', 'cancelled', 'timed_out'] as const
export const states = ['queued', 'running', 'waiting', ...terminal] as const
export type TeamState = typeof states[number]
export type TerminalState = typeof terminal[number]

export const transitions: Readonly<Record<TeamState, readonly TeamState[]>> = {
  queued: ['running', 'failed', 'cancelled', 'timed_out'],
  running: ['waiting', ...terminal],
  waiting: ['running', ...terminal],
  succeeded: [], failed: [], cancelled: [], timed_out: [],
}

export function isTerminal(state: TeamState): state is TerminalState {
  return terminal.some(value => value === state)
}

export function assertTransition(from: TeamState, to: TeamState) {
  if (!transitions[from]?.includes(to)) throw new Error(`Illegal transition: ${from} -> ${to}`)
}

export function deriveTeamState(tasks: readonly { state: TeamState }[], cancelledByHost = false): TeamState {
  if (cancelledByHost) return 'cancelled'
  const present = new Set(tasks.map(task => task.state))
  if (tasks.every(task => task.state === 'queued')) return 'queued'
  if (present.has('running')) return 'running'
  if (present.has('waiting')) return 'waiting'
  // Serial work remains in progress between one task finishing and the next starting.
  if (present.has('queued')) return 'running'
  if (present.has('failed')) return 'failed'
  if (present.has('timed_out')) return 'timed_out'
  if (present.has('cancelled')) return 'cancelled'
  return 'succeeded'
}

export function ledgerState(team: {
  tasks: { state: TeamState }[]; cancelledByHost?: boolean; integration?: { checks: unknown[] }
  integrationResult?: Integration; stopReason?: string
}): TeamState {
  const state = deriveTeamState(team.tasks, team.cancelledByHost)
  if (state !== 'succeeded' || !team.integration?.checks.length) return state
  if (team.stopReason || team.integrationResult?.status === 'failed') return 'failed'
  return team.integrationResult?.status === 'passed' ? 'succeeded' : 'running'
}

const count = z.int().nonnegative()
export type TaskSpec = z.input<typeof taskSpecSchema>

const binding = z.strictObject({ ticketId: id.nullable(), runId: id.nullable(), generation: count.nullable() })
export const startSchema = binding.partial().extend({ requestId: id })
const result = binding.extend({
  reportId: id.nullable(), evidenceDigest: text.nullable(), reviewVerdict: verdictSchema.shape.verdict.nullable(),
  productionAccepted: z.boolean().nullable(), error: text.nullable(), stopReason: text.nullable(),
  tokens: count.nullable(), elapsedMs: count.nullable(),
})
export const resultSchema = result.partial()
export type AttemptResult = z.input<typeof resultSchema>

const attemptSchema = result.extend({
  baseCommit: oid.optional(), upstream: upstreamSchema.optional(),
  requestId: id, initial: binding, state: z.enum(['running', 'waiting', ...terminal]),
  startedAt: count, endedAt: count.nullable(), retry: z.boolean(),
})
export type Attempt = z.output<typeof attemptSchema>
const taskSchema = taskSpecSchema.extend({
  ...frozenFields.partial().shape, baselineConflicts: z.array(conflictSchema).optional(),
  state: z.enum(states), attempts: z.array(attemptSchema), frozenReason: text.optional(),
})
export type Task = z.output<typeof taskSchema>

export const schemaVersion = 1
export const teamSchema = createTeamSchema.extend({
  ...planFields.partial().shape, baseCommit: oid.optional(), planDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(), stopReason: text.optional(),
  schemaVersion: z.union([z.literal(schemaVersion), z.literal(2)]), createdAt: count, updatedAt: count, state: z.enum(states),
  tasks: z.array(taskSchema),
  integrationResult: integrationSchema.optional(),
  cancelledByHost: z.literal(true).optional(),
  audit: z.array(z.strictObject({
    actor: text, action: z.enum(['team_cancel', 'ticket_cancel', 'team_reconcile', 'team_freeze',
      'team_approved', 'team_dispatch', 'baseline_failed', 'team_serial', 'team_stop', 'team_budget', 'integration_started', 'integration_finished']),
    baseCommit: oid.optional(), upstream: upstreamSchema.optional(), conflicts: z.array(conflictSchema).optional(),
    planDigest: text.optional(), tickets: z.array(id), reason: text, at: count, taskKey: id.optional(),
  })).optional(),
}).superRefine((team, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (team.cancelledByHost && (!team.tasks.every(task => isTerminal(task.state)) ||
      team.tasks.length && !team.tasks.some(task => task.state === 'cancelled') &&
      !(team.integration?.checks.length && team.stopReason === 'host_cancel'))) invalid('Invalid team cancellation')
  if (team.createdAt > team.updatedAt || team.state !== ledgerState(team)) invalid('Invalid team state or time')
  const keys = new Set<string>()
  const requests = new Set<string>()
  let active = 0
  for (const task of team.tasks) {
    if (task.frozenReason && !isTerminal(task.state) && task.state !== 'waiting') invalid('Frozen task must wait')
    if (keys.has(task.taskKey)) invalid('Duplicate taskKey')
    keys.add(task.taskKey)
    let earliest = team.createdAt
    for (const attempt of task.attempts) {
      if (requests.has(attempt.requestId)) invalid('Duplicate requestId')
      requests.add(attempt.requestId)
      const { initial, startedAt, endedAt, state, retry } = attempt
      if (startedAt < earliest || (endedAt ?? startedAt) > team.updatedAt || (endedAt ?? startedAt) < startedAt ||
          isTerminal(state) !== (endedAt !== null)) invalid('Invalid attempt time or state')
      earliest = endedAt ?? startedAt
      for (const key of ['ticketId', 'runId', 'generation'] as const) {
        if (initial[key] !== null && initial[key] !== attempt[key]) invalid('Changed attempt binding')
      }
      if (attempt.productionAccepted && attempt.reviewVerdict !== 'passed') invalid('Missing passing review')
      if (!isTerminal(state)) active++
      if (retry && state !== 'failed' && state !== 'timed_out') invalid('Invalid retry')
      if (attempt !== task.attempts.at(-1)) {
        if (!retry) invalid('Unfinished or final attempt before retry')
      } else if (retry ? ['queued', 'succeeded'].includes(task.state) : task.state !== state) {
        invalid('Inconsistent task and attempt state')
      }
    }
  }
  if (active > (team.maxConcurrency ?? 2)) invalid('Too many active attempts')
  if (team.schemaVersion === 1) {
    if (team.baseCommit || team.planDigest || team.stopReason || team.approval || team.maxConcurrency || team.totalBudgetTokens ||
        team.integration || team.integrationResult || team.tasks.some(t => t.baselineConflicts ||
          t.attempts.some(a => a.baseCommit || a.upstream) || Object.keys(frozenFields.shape).some(key => key in t))) {
      invalid('Unexpected plan fields')
    }
    return
  }
  try {
    if (planDigest(team) !== team.planDigest) return invalid('Invalid planDigest')
  } catch {
    return invalid('Invalid frozen plan')
  }
  const approved = team.audit?.[0]
  if (approved?.action !== 'team_approved' || approved.baseCommit !== team.baseCommit || approved.actor !== team.approval!.approvedBy ||
      approved.reason !== team.approval!.reason || approved.planDigest !== team.planDigest) invalid('Missing approval')
  const { ordered, ancestors } = topology(team.tasks as PlannedTask[])
  const attempts = new Map(team.tasks.map(t => [t.taskKey, t.attempts[0]]))
  const tickets = new Set<string>()
  const running: PlannedTask[] = []
  for (const task of team.tasks) {
    const [attempt] = task.attempts
    if (!attempt) {
      if (!['queued', 'cancelled', 'failed'].includes(task.state)) invalid('Missing attempt')
      continue
    }
    if (task.attempts.length !== 1 || attempt.retry || !attempt.ticketId || !attempt.initial.ticketId ||
        tickets.has(attempt.ticketId) || (attempt.generation !== null && attempt.generation !== 1) ||
        task.dependsOn!.some(key => team.tasks.find(t => t.taskKey === key)?.state !== 'succeeded')) {
      invalid('Invalid static attempt')
    }
    if (team.baseCommit || attempt.baseCommit || attempt.upstream) {
      const parents = ancestors.get(task.taskKey)!
      const keys = ordered.filter(t => parents.has(t.taskKey)).map(t => t.taskKey)
      if (!attempt.baseCommit || !isDeepStrictEqual(keys, attempt.upstream?.map(t => t.taskKey)) ||
          (team.baseCommit && (parents.size ? attempt.baseCommit === team.baseCommit : attempt.baseCommit !== team.baseCommit)) ||
          attempt.upstream?.some(t => {
            const source = attempts.get(t.taskKey)
            return t.ticketId !== source?.ticketId || (source.baseCommit && t.baseCommit !== source.baseCommit)
          })) invalid('Invalid task baseline')
    }
    tickets.add(attempt.ticketId!)
    if (!isTerminal(attempt.state)) running.push(task as PlannedTask)
  }
  if (running.length === 2 && serialReason(running[0], running[1])) invalid('Unsafe concurrency')
  const result = team.integrationResult
  const starts = team.audit?.filter(row => row.action === 'integration_started') ?? []
  const finishes = team.audit?.filter(row => row.action === 'integration_finished') ?? []
  if (!result && (starts.length || finishes.length)) invalid('Missing integration result')
  if (result) {
    const checks = team.integration?.checks
    const { status, startedAt, endedAt, reason } = result
    if (!checks?.length || active || team.tasks.some(t => t.state !== 'succeeded' ||
        (t.attempts[0]?.endedAt ?? Infinity) > startedAt)) invalid('Integration before task completion')
    if (startedAt > team.updatedAt || starts.length !== 1 || starts[0].reason !== result.id ||
        starts[0].actor !== 'foreman') invalid('Invalid integration claim')
    if (status === 'running') {
      if (endedAt !== null || reason || finishes.length || team.stopReason) invalid('Invalid running integration')
    } else if (endedAt === null || endedAt < startedAt || endedAt > team.updatedAt || finishes.length !== 1 ||
        finishes[0].actor !== 'foreman' || finishes[0].reason !== (reason ?? 'passed')) invalid('Invalid integration completion')
    if (status === 'failed' && (!reason || !team.stopReason)) invalid('Missing integration failure reason')
    if (result.checks.some((c, i) => c.id !== checks?.[i]?.id || c.command !== checks[i].command ||
        c.expectedExitCode !== checks[i].expectedExitCode)) invalid('Integration checks changed')
    // Old v2 results used plan order and a single common base.
    const sequence = team.baseCommit || result.dependencyPaths ? ordered : team.tasks
    if ((team.baseCommit || result.dependencyPaths) &&
        !isDeepStrictEqual(result.dependencyPaths, team.integration?.dependencyPaths ?? [])) {
      invalid('Integration dependencies changed')
    }
    if (status === 'passed' && (team.stopReason || reason || result.checksSummary.passed !== checks?.length ||
        !result.baseCommit || result.conflicts.length || result.tasks.length !== team.tasks.length ||
        (team.baseCommit && result.baseCommit !== team.baseCommit) ||
        result.tasks.some((t, i) => {
          const attempt = attempts.get(t.taskKey)
          return t.taskKey !== sequence[i].taskKey || t.ticketId !== attempt?.ticketId ||
            t.baseCommit !== (attempt.baseCommit ?? result.baseCommit)
        }))) invalid('Invalid integration pass')
  }
  const dispatched = team.audit?.filter(entry => entry.action === 'team_dispatch') ?? []
  if (tickets.size !== dispatched.length || dispatched.some(entry => {
    const attempt = entry.taskKey && attempts.get(entry.taskKey)
    return !attempt || entry.baseCommit !== attempt.baseCommit || !isDeepStrictEqual(entry.upstream, attempt.upstream) ||
      entry.planDigest !== team.planDigest || entry.reason !== attempt.requestId ||
      entry.tickets.length !== 1 || attempt.ticketId !== entry.tickets[0] || !tickets.delete(entry.tickets[0])
  })) invalid('Invalid dispatch history')
})
export type Team = z.output<typeof teamSchema>

export type StaticTask = Task & PlannedTask
export type StaticTeam = Omit<Team, 'tasks'> & Omit<Plan, 'tasks'> & { planDigest: string; tasks: StaticTask[] }

export function isStatic(team: Team): team is StaticTeam {
  return team.schemaVersion === 2
}

function costs(attempts: Attempt[]) {
  const metric = (key: 'tokens' | 'elapsedMs') => {
    const known = attempts.flatMap(attempt => attempt[key] ?? [])
    return { sum: known.length ? known.reduce((a, b) => a + b) : null, missing: attempts.length - known.length }
  }
  return { count: attempts.length, tokens: metric('tokens'), elapsedMs: metric('elapsedMs') }
}

export function summarizeTeam(team: Team) {
  const attempts = team.tasks.flatMap(task => task.attempts)
  const unsuccessful = ({ state }: { state: TeamState }) => isTerminal(state) && state !== 'succeeded'
  const counts = (rows: { state: TeamState }[]) =>
    Object.fromEntries(states.map(state => [state, rows.filter(row => row.state === state).length]))
  return {
    teamId: team.teamId, state: team.state, tasks: counts(team.tasks), attempts: counts(attempts),
    ...(isStatic(team) && {
      planDigest: team.planDigest, stopReason: team.stopReason, totalBudgetTokens: team.totalBudgetTokens,
      foreman: { halted: !!team.stopReason, stopReason: team.stopReason ?? null, state: team.state },
      integration: team.integrationResult ?? (!team.integration?.checks.length ? { status: 'skipped', reason: 'not_configured' }
        : team.stopReason ? { status: 'skipped', reason: team.stopReason } : { status: 'pending', reason: null }),
      serialFallbacks: team.audit!.filter(entry => entry.action === 'team_serial').length,
      budgets: team.tasks.map(task => ({ taskKey: task.taskKey, budgetTokens: task.budgetTokens, ...costs(task.attempts) })),
    }),
    frozen: team.tasks.flatMap(({ taskKey, ownedPaths, frozenReason }) =>
      frozenReason ? [{ taskKey, ownedPaths, reason: frozenReason }] : []),
    partialFailure: team.tasks.some(task => task.state === 'succeeded') && team.tasks.some(unsuccessful),
    total: costs(attempts), unsuccessful: costs(attempts.filter(unsuccessful)),
  }
}
