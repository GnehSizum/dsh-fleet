import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { DeploymentConfig } from '../deployment.ts'
import { TeamLedger } from './ledger.ts'
import {
  assertTransition, createTeamSchema, isTerminal, resultSchema, schemaVersion, startSchema, summarizeTeam, taskSpecSchema,
  type Attempt, type AttemptResult, type Task, type TaskSpec, type Team, type TeamState, type TerminalState,
} from './state.ts'

function queued(spec: TaskSpec): Task {
  return { ...spec, state: 'queued', attempts: [] }
}

function findTask(team: Team, taskKey: string) {
  const task = team.tasks.find(task => task.taskKey === taskKey)
  if (!task) throw new Error('Task not found')
  if (task.frozenReason) throw new Error('Task frozen pending host inspection')
  return task
}

function active(task: Task) {
  const last = task.attempts.at(-1)
  return last && !isTerminal(last.state)
}

function findAttempt(task: Task, requestId: string) {
  const attempt = task.attempts.find(attempt => attempt.requestId === requestId)
  if (!attempt) throw new Error('Attempt not found for task')
  return attempt
}

function record(attempt: Attempt, result: AttemptResult) {
  for (const key of Object.keys(result) as (keyof AttemptResult)[]) {
    const value = result[key]
    if (value === undefined || value === attempt[key]) continue
    if (isTerminal(attempt.state) || attempt[key] !== null) throw new Error(`Cannot overwrite attempt result: ${key}`)
    Object.assign(attempt, { [key]: value })
  }
  return attempt
}

const finalResultSchema = resultSchema.extend({ retry: z.boolean().default(false) })

export class TeamService extends TeamLedger {
  protected readonly maxConcurrency: number

  constructor(config: Pick<DeploymentConfig, 'stateDir' | 'team'>) {
    super(config)
    this.maxConcurrency = config.team.maxConcurrency
  }

  async createTeam(input: z.input<typeof createTeamSchema>) {
    const { teamId, repo, initiatorSession, tasks = [] } = createTeamSchema.parse(input)
    const now = Date.now()
    return this.create({
      schemaVersion, teamId, repo, ...(initiatorSession && { initiatorSession }),
      createdAt: now, updatedAt: now, state: 'queued', tasks: tasks.map(queued),
    })
  }

  async summary(teamId: string) {
    const team = await this.getTeam(teamId)
    if (!team) throw new Error('Team not found')
    return summarizeTeam(team)
  }

  private updateLegacy<T>(teamId: string, change: (team: Team) => T, requestId?: string) {
    return this.update(teamId, team => {
      if (team.planDigest) throw new Error('Immutable static team')
      return change(team)
    }, requestId)
  }

  async addTask(teamId: string, input: TaskSpec) {
    const spec = taskSpecSchema.parse(input)
    return this.updateLegacy(teamId, team => {
      if (isTerminal(team.state)) throw new Error('Team is terminal')
      if (team.tasks.some(task => task.taskKey === spec.taskKey)) throw new Error('Duplicate taskKey')
      const task = queued(spec)
      team.tasks.push(task)
      return task
    })
  }

  transitionTask(teamId: string, taskKey: string, next: TeamState) {
    return this.updateLegacy(teamId, team => {
      const task = findTask(team, taskKey)
      assertTransition(task.state, next)
      if (active(task)) throw new Error('Transition the active attempt first')
      if (task.attempts.length && next === 'succeeded') throw new Error('A successful attempt is required')
      task.state = next
      return task
    })
  }

  async startAttempt(teamId: string, taskKey: string, input: z.input<typeof startSchema>) {
    const { requestId, ticketId = null, runId = null, generation = null } = startSchema.parse(input)
    // Subsequent result updates may fill bindings unknown to the original caller.
    const initial = { ticketId, runId, generation }
    return this.updateLegacy(teamId, team => {
      const task = findTask(team, taskKey)
      for (const other of team.tasks) {
        const previous = other.attempts.find(a => a.requestId === requestId)
        if (!previous) continue
        if (task !== other || !isDeepStrictEqual(initial, previous.initial)) throw new Error('Conflicting requestId')
        return previous
      }
      return this.beginAttempt(team, task, requestId, initial)
    }, requestId)
  }

  protected beginAttempt(team: Team, task: Task, requestId: string, initial: Attempt['initial']) {
    if (isTerminal(team.state) || isTerminal(task.state)) throw new Error('Task is terminal')
    if (active(task)) throw new Error('Task already has an active attempt')
    if (team.tasks.filter(t => active(t) && !t.waitReason).length >= this.maxConcurrency) throw new Error('Team maxConcurrency exceeded')
    if (task.state !== 'running') assertTransition(task.state, 'running')
    delete task.waitReason
    task.state = 'running'
    const attempt: Attempt = {
      requestId, initial, ...initial, state: 'running', startedAt: Math.max(Date.now(), team.updatedAt), endedAt: null,
      reportId: null, evidenceDigest: null, reviewVerdict: null, productionAccepted: null, error: null, stopReason: null,
      tokens: null, elapsedMs: null, retry: false,
    }
    task.attempts.push(attempt)
    return attempt
  }

  transitionAttempt(teamId: string, taskKey: string, requestId: string, next: TeamState) {
    if (isTerminal(next)) return this.finalizeAttempt(teamId, taskKey, requestId, next)
    return this.updateLegacy(teamId, team => {
      const task = findTask(team, taskKey)
      const attempt = findAttempt(task, requestId)
      assertTransition(attempt.state, next)
      if (next === 'queued') throw new Error('Cannot requeue an attempt')
      task.state = attempt.state = next
      return attempt
    })
  }

  async recordAttemptResult(teamId: string, taskKey: string, requestId: string, input: AttemptResult) {
    const result = resultSchema.parse(input)
    return this.updateLegacy(teamId, team => record(findAttempt(findTask(team, taskKey), requestId), result))
  }

  async finalizeAttempt(teamId: string, taskKey: string, requestId: string, next: TerminalState,
    input: z.input<typeof finalResultSchema> = {}) {
    const { retry, ...result } = finalResultSchema.parse(input)
    if (!isTerminal(next)) throw new Error('Expected terminal attempt state')
    if (retry && next !== 'failed' && next !== 'timed_out') throw new Error('Only failure or timeout may request retry')
    return this.updateLegacy(teamId, team => {
      const task = findTask(team, taskKey)
      const attempt = findAttempt(task, requestId)
      if (attempt.state === next && attempt.retry === retry) return record(attempt, result)
      assertTransition(attempt.state, next)
      record(attempt, result)
      attempt.state = next
      attempt.endedAt = Math.max(Date.now(), team.updatedAt)
      attempt.retry = retry
      const target = retry ? 'waiting' : next
      if (task.state !== target) assertTransition(task.state, target)
      task.state = target
      return attempt
    })
  }
}
