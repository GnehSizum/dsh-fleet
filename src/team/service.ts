import { TeamLedger } from './ledger.ts'
import { assertTransition, isTerminal, summarizeTeam, type Attempt, type StaticTask, type StaticTeam, type Task } from './state.ts'

function active(task: Task) {
  const last = task.attempts.at(-1)
  return last && !isTerminal(last.state)
}

export class TeamService extends TeamLedger {
  async summary(teamId: string) {
    const team = await this.getTeam(teamId)
    if (!team) throw new Error('Team not found')
    return summarizeTeam(team)
  }

  protected beginAttempt(team: StaticTeam, task: StaticTask, requestId: string, initial: Attempt['initial']) {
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
}
