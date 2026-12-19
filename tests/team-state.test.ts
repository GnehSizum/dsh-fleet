import { expect, it } from 'vitest'
import { assertTransition, deriveTeamState, isTerminal, states, summarizeTeam, teamSchema } from '../src/team/state.ts'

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

const initial = { ticketId: null, runId: null, generation: null }
const failed = {
  ...initial, initial, requestId: '1', ticketId: 'x', state: 'failed', retry: true, startedAt: 1, endedAt: 2,
  tokens: 10, elapsedMs: 200, reportId: null, evidenceDigest: null, reviewVerdict: null, productionAccepted: null,
  error: 'bad result', stopReason: null,
}
const timeout = { ...failed, requestId: '2', ticketId: null, state: 'timed_out', startedAt: 3, endedAt: 4,
  tokens: null, elapsedMs: null, error: null, stopReason: 'deadline' }
const success = { ...timeout, startedAt: 4, requestId: '3', state: 'succeeded', retry: false, tokens: 5, elapsedMs: 0, stopReason: null }
const task = { taskKey: 'a', title: 'A', brief: 'Check', executor: 'ds', ownedPaths: [], state: 'succeeded',
  attempts: [failed, timeout, success] }
const legacy = { schemaVersion: 1, teamId: 'old', repo: '/repo', createdAt: 1, updatedAt: 4, state: 'succeeded', tasks: [task] }

it('retains ordered v1 retries, partial costs and missing measurements', () => {
  const parsed = teamSchema.parse(legacy)
  expect(parsed.tasks[0].attempts).toEqual([failed, timeout, success])
  expect(summarizeTeam(parsed)).toMatchObject({
    state: 'succeeded', partialFailure: false, attempts: { failed: 1, timed_out: 1, succeeded: 1 },
    total: { count: 3, tokens: { sum: 15, missing: 1 }, elapsedMs: { sum: 200, missing: 1 } },
    unsuccessful: { count: 2, tokens: { sum: 10, missing: 1 }, elapsedMs: { sum: 200, missing: 1 } },
  })
  const waiting = teamSchema.parse({ ...legacy, state: 'waiting', tasks: [{ ...task, state: 'waiting', attempts: [timeout] }] })
  expect(summarizeTeam(waiting).total.tokens).toEqual({ sum: null, missing: 1 })
})

it('rejects duplicate keys and invalid retry, result, time and initial binding histories', () => {
  expect(() => teamSchema.parse({ ...legacy, tasks: [task, task] })).toThrow(/Duplicate taskKey/)
  for (const patch of [{ requestId: '3' }, { retry: false }, { state: 'succeeded' }, { tokens: -1 },
    { productionAccepted: true }, { startedAt: 0 }, { endedAt: 5 }, { endedAt: null }, { initial: { ...initial, ticketId: 'y' } }]) {
    expect(() => teamSchema.parse({ ...legacy, tasks: [{ ...task, attempts: [{ ...failed, ...patch }, success] }] })).toThrow()
  }
})

it('reports partial failure at task level and keeps serial work live until all tasks finish', () => {
  const other = { ...task, taskKey: 'b', state: 'failed', attempts: [] }
  const partial = teamSchema.parse({ ...legacy, tasks: [task, other], state: 'failed' })
  expect(summarizeTeam(partial)).toMatchObject({ partialFailure: true, tasks: { failed: 1, succeeded: 1 } })
  expect(deriveTeamState([{ state: 'failed' }, { state: 'queued' }])).toBe('running')
  expect(deriveTeamState([{ state: 'timed_out' }, { state: 'cancelled' }])).toBe('timed_out')
  expect(deriveTeamState([{ state: 'cancelled' }])).toBe('cancelled')
})

it('rejects explicit null plan fields on v1 ledgers', () => {
  expect(() => teamSchema.parse({ ...legacy, totalBudgetTokens: null })).toThrow(/Unexpected plan fields/)
  expect(() => teamSchema.parse({ ...legacy, tasks: [{ ...task, budgetTokens: null }] })).toThrow(/Unexpected plan fields/)
})
