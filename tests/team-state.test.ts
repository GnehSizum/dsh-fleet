import { rm } from 'node:fs/promises'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Config } from '../src/deployment.ts'
import { TeamService } from '../src/team/service.ts'
import { assertTransition, deriveTeamState, isTerminal, states, type TaskSpec } from '../src/team/state.ts'
import { tempDir } from './support.ts'

const task = (taskKey: string): TaskSpec => ({
  taskKey, title: 'Task ' + taskKey, brief: 'Update tests', ownedPaths: ['tests/'], executor: 'codex',
})
let repo: string
let service: TeamService
function open(maxConcurrency = 2) {
  return new TeamService(Config({ stateDir: repo, team: { enabled: true, maxConcurrency } }))
}

beforeEach(async () => {
  repo = await tempDir('team-state')
  service = open()
})
afterEach(async () => { await rm(repo, { recursive: true, force: true }) })

it('checks every pair of seven states including self transitions and terminal exits', () => {
  const done = ['succeeded', 'failed', 'cancelled', 'timed_out']
  expect(states).toEqual(['queued', 'running', 'waiting', ...done])
  for (const from of states) {
    expect(isTerminal(from)).toBe(done.includes(from))
    for (const to of states) {
      const allowed = from === 'queued' ? ['running', 'failed', 'cancelled', 'timed_out']
        : from === 'running' ? ['waiting', ...done] : from === 'waiting' ? ['running', ...done] : []
      const transition = () => assertTransition(from, to)
      if (allowed.includes(to)) expect(transition).not.toThrow()
      else expect(transition).toThrow(`${from} -> ${to}`)
    }
  }
})

it('rejects duplicate teams and tasks, freezes the task spec and closes a finished team', async () => {
  const a = task('a')
  await expect(service.createTeam({ teamId: 't', repo, tasks: [a, a] })).rejects.toThrow(/Duplicate taskKey/)
  expect(await service.listTeams()).toEqual([])
  expect(await service.createTeam({ teamId: 't', repo })).toMatchObject({ schemaVersion: 1, state: 'queued' })
  await expect(service.createTeam({ teamId: 't', repo })).rejects.toThrow(/Duplicate teamId/)
  const saved = await service.addTask('t', a)
  a.ownedPaths.push('src/')
  saved.brief = 'edited'
  await expect(service.addTask('t', a)).rejects.toThrow(/Duplicate taskKey/)
  expect((await service.getTeam('t'))?.tasks[0]).toMatchObject(task('a'))
  await expect(service.transitionTask('t', 'a', 'succeeded')).rejects.toThrow(/queued -> succeeded/)
  for (const next of ['running', 'waiting', 'running', 'succeeded'] as const) {
    await service.transitionTask('t', 'a', next)
    expect((await service.getTeam('t'))?.state).toBe(next)
  }
  await expect(service.transitionTask('t', 'a', 'running')).rejects.toThrow(/succeeded -> running/)
  await expect(service.addTask('t', task('b'))).rejects.toThrow(/terminal/)
  await expect(service.startAttempt('t', 'a', { requestId: 'new' })).rejects.toThrow(/terminal/)
})

it('serializes distinct service instances and enforces one active attempt including waiting', async () => {
  await service.createTeam({ teamId: 't', repo, tasks: [task('a'), task('b'), task('c')] })
  const second = open()
  const attempts = await Promise.allSettled([
    service.startAttempt('t', 'a', { requestId: 'r1' }),
    second.startAttempt('t', 'a', { requestId: 'r2' }),
  ])
  expect(attempts.map(item => item.status)).toEqual(['fulfilled', 'rejected'])
  await service.transitionAttempt('t', 'a', 'r1', 'waiting')
  await expect(second.startAttempt('t', 'a', { requestId: 'r2' })).rejects.toThrow(/active/)
  await expect(second.transitionTask('t', 'a', 'cancelled')).rejects.toThrow(/active/)
  await expect(open(1).startAttempt('t', 'b', { requestId: 'b' })).rejects.toThrow(/maxConcurrency/)
  await second.startAttempt('t', 'b', { requestId: 'b' })
  await expect(service.startAttempt('t', 'c', { requestId: 'c' })).rejects.toThrow(/maxConcurrency/)
  await service.transitionAttempt('t', 'a', 'r1', 'running')
  await service.transitionAttempt('t', 'a', 'r1', 'cancelled')
  await expect(service.transitionAttempt('t', 'a', 'r1', 'running')).rejects.toThrow(/cancelled -> running/)
  await second.startAttempt('t', 'c', { requestId: 'c' })
  expect((await service.summary('t')).attempts).toMatchObject({ cancelled: 1, running: 2 })
})

it('binds the original request to one task across teams, restarts and concurrent replays', async () => {
  for (const teamId of ['t', 'another']) await service.createTeam({ teamId, repo, tasks: [task('a'), task('b')] })
  const input = { requestId: 'one', ticketId: 'ticket', generation: 0 }
  const [first, replay] = await Promise.all([
    service.startAttempt('t', 'a', input), open().startAttempt('t', 'a', input),
  ])
  expect(replay).toEqual(first)
  await expect(service.startAttempt('t', 'b', input)).rejects.toThrow(/requestId/)
  await expect(open().startAttempt('another', 'a', input)).rejects.toThrow(/requestId/)
  await expect(service.startAttempt('t', 'a', { ...input, generation: 1 })).rejects.toThrow(/requestId/)
  await service.recordAttemptResult('t', 'a', 'one', { runId: 'run' })
  const finished = await service.finalizeAttempt('t', 'a', 'one', 'succeeded', {
    reportId: '54', evidenceDigest: 'a'.repeat(64), reviewVerdict: 'passed', productionAccepted: true,
  })
  expect(finished).toMatchObject({ ...input, runId: 'run', endedAt: expect.any(Number), tokens: null, elapsedMs: null })
  await expect(open().startAttempt('t', 'a', { ...input, runId: 'run' })).rejects.toThrow(/requestId/)
  expect(await open().startAttempt('t', 'a', input)).toEqual(finished)
  expect((await service.getTeam('t'))?.tasks[0].attempts).toEqual([finished])
})

it('preserves failed attempts, partial costs, results and idempotent finalization across retries', async () => {
  await service.createTeam({ teamId: 't', repo, tasks: [task('a')] })
  await service.startAttempt('t', 'a', { requestId: '1' })
  expect((await service.summary('t')).total.tokens).toEqual({ sum: null, missing: 1 })
  await service.recordAttemptResult('t', 'a', '1', { ticketId: 'x', tokens: 10 })
  await expect(service.recordAttemptResult('t', 'a', '1', { ticketId: 'y' })).rejects.toThrow(/overwrite/)
  const failed = await service.finalizeAttempt('t', 'a', '1', 'failed', { retry: true, error: 'bad result', elapsedMs: 200 })
  expect((await service.getTeam('t'))?.state).toBe('waiting')
  await expect(service.transitionTask('t', 'a', 'succeeded')).rejects.toThrow(/successful attempt/)
  await service.startAttempt('t', 'a', { requestId: '2' })
  expect(await service.finalizeAttempt('t', 'a', '1', 'failed', { retry: true, elapsedMs: 200 })).toEqual(failed)
  await expect(service.finalizeAttempt('t', 'a', '1', 'failed', { retry: true, error: 'rewrite' })).rejects.toThrow(/overwrite/)
  await expect(service.recordAttemptResult('t', 'a', '1', { reportId: '1' })).rejects.toThrow(/overwrite/)
  const timeout = await service.finalizeAttempt('t', 'a', '2', 'timed_out', { retry: true, stopReason: 'deadline' })
  await service.startAttempt('t', 'a', { requestId: '3' })
  await expect(service.finalizeAttempt('t', 'a', '3', 'succeeded', { retry: true })).rejects.toThrow(/retry/)
  const success = await service.finalizeAttempt('t', 'a', '3', 'succeeded', { tokens: 5, elapsedMs: 0 })
  expect(await open().startAttempt('t', 'a', { requestId: '1' })).toEqual(failed)
  expect((await open().getTeam('t'))?.tasks[0].attempts).toEqual([failed, timeout, success])
  expect(await open().summary('t')).toMatchObject({
    state: 'succeeded', partialFailure: false, attempts: { failed: 1, timed_out: 1, succeeded: 1 },
    total: { count: 3, tokens: { sum: 15, missing: 1 }, elapsedMs: { sum: 200, missing: 1 } },
    unsuccessful: { count: 2, tokens: { sum: 10, missing: 1 }, elapsedMs: { sum: 200, missing: 1 } },
  })
})

it('reports partial failure only at task level and keeps serial work live until all tasks finish', async () => {
  await service.createTeam({ teamId: 't', repo, tasks: [task('a'), task('b')] })
  await service.startAttempt('t', 'a', { requestId: 'a' })
  await service.finalizeAttempt('t', 'a', 'a', 'failed')
  expect((await service.summary('t')).state).toBe('running')
  await service.startAttempt('t', 'b', { requestId: 'b' })
  await service.finalizeAttempt('t', 'b', 'b', 'succeeded')
  expect(await service.summary('t')).toMatchObject({
    state: 'failed', partialFailure: true, tasks: { failed: 1, succeeded: 1 },
  })
  expect(deriveTeamState([{ state: 'timed_out' }, { state: 'cancelled' }])).toBe('timed_out')
  expect(deriveTeamState([{ state: 'cancelled' }])).toBe('cancelled')
})
