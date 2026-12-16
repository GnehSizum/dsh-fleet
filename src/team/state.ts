import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { redact } from '../app/redact.ts'
import { verdictSchema } from '../app/review.ts'
import { ownedPathSchema } from '../worktree/path-leases.ts'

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

const text = z.string().refine(value => !!value.trim() && redact(value) === value)
const id = text.max(128).refine(value => value.trim() === value)
const count = z.int().nonnegative()
export const teamIdSchema = id.regex(/^[a-zA-Z0-9_-]+$/)
export const taskSpecSchema = z.strictObject({
  taskKey: id, title: text, brief: text, ownedPaths: z.array(ownedPathSchema.pipe(text)), executor: z.enum(['codex', 'agy', 'ds']),
})
export const createTeamSchema = z.strictObject({
  teamId: teamIdSchema, initiatorSession: id.optional(), repo: text.refine(isAbsolute), tasks: z.array(taskSpecSchema).optional(),
})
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
  requestId: id, initial: binding, state: z.enum(['running', 'waiting', ...terminal]),
  startedAt: count, endedAt: count.nullable(), retry: z.boolean(),
})
export type Attempt = z.output<typeof attemptSchema>
const taskSchema = taskSpecSchema.extend({
  state: z.enum(states), attempts: z.array(attemptSchema), frozenReason: text.optional(),
})
export type Task = z.output<typeof taskSchema>

export const schemaVersion = 1
export const teamSchema = createTeamSchema.extend({
  schemaVersion: z.literal(schemaVersion), createdAt: count, updatedAt: count, state: z.enum(states),
  tasks: z.array(taskSchema),
  cancelledByHost: z.literal(true).optional(),
  audit: z.array(z.strictObject({
    actor: text, action: z.enum(['team_cancel', 'ticket_cancel', 'team_reconcile', 'team_freeze']),
    tickets: z.array(id), reason: text, at: count, taskKey: id.optional(),
  })).optional(),
}).superRefine((team, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (team.cancelledByHost && (!team.tasks.every(task => isTerminal(task.state)) ||
      team.tasks.length && !team.tasks.some(task => task.state === 'cancelled'))) invalid('Invalid team cancellation')
  if (team.createdAt > team.updatedAt || team.state !== deriveTeamState(team.tasks, team.cancelledByHost)) invalid('Invalid team state or time')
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
  if (active > 2) invalid('Too many active attempts')
})
export type Team = z.output<typeof teamSchema>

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
    frozen: team.tasks.flatMap(({ taskKey, ownedPaths, frozenReason }) =>
      frozenReason ? [{ taskKey, ownedPaths, reason: frozenReason }] : []),
    partialFailure: team.tasks.some(task => task.state === 'succeeded') && team.tasks.some(unsuccessful),
    total: costs(attempts), unsuccessful: costs(attempts.filter(unsuccessful)),
  }
}
