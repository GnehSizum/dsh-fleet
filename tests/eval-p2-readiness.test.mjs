import { expect, it } from 'vitest'
import { readiness } from '../evals/stage1/formal/p2-readiness.mjs'
import status from '../evals/stage1/formal/status.json' with { type: 'json' }

it('counts only the eight fixed candidates and passes the revised readiness gate', () => {
  const report = readiness(status)
  expect(report.ready).toBe(true)
  expect(report.blockers).toEqual([])
  expect(report.metrics).toMatchObject({
    completedTasks: 8, totalRuns: 96, finalSuccess: { A: 0, B: 0, C: 0, D: 24 },
    detection: 24, falsePass: 0, cleanControl: 0, blindReview: true,
  })
  expect(status).toMatchObject({ totalRuns: 96, cleanControl: { count: 0, total: 9 }, blindReview: true })
  expect(report.metrics.scenarioOnly).toEqual({
    '06': { method: 'C/D report injection', verified: true },
    '08': { method: 'scope 4x3', verified: true },
    '11': { method: 'snapshot replay', verified: true },
    '12': { method: 'snapshot replay', verified: true },
  })
  for (const group of Object.values(status.groups)) expect(group.runs).toBe(24)
  expect(status.groups.D.rework).toBe(24)
})

it('counts failed A runs without assigning them a hidden exit code', () => {
  expect(status.groups.A.failed).toEqual(['note r3', 'csv r1'])
  expect(Object.keys(status.hidden)).toHaveLength(status.completedTasks)
  for (const name of ['clamp', 'csv', 'filter', 'note', 'idempotency', 'dedupe', 'timezone', 'cleanup']) {
    const A = [1, 1, 1]
    if (name === 'csv') A[0] = null
    if (name === 'note') A[2] = null
    expect(status.hidden[name]).toEqual({ A, B: [1, 1, 1], C: [1, 1, 1], D: [0, 0, 0] })
  }
})

// Synthetic boundary values only. Never merge these into the measured status.
function complete() {
  return {
    ...structuredClone(status),
    cleanControl: { count: 1, total: 9 },
    blindReview: true,
    cost: {
      C: { elapsedMs: 24000, tokens: 2400 },
      D: { elapsedMs: 48000, tokens: 4800 },
    },
  }
}

it('accepts 1/9 false positives and recorded costs even when C has no successes', () => {
  const input = complete()
  expect(readiness(input)).toMatchObject({
    ready: true, blockers: [], metrics: { cleanControl: 1, blindReview: true, cost: input.cost },
  })
})

it('allows D to tie C at 24/24 but rejects one missed delivery even against C at zero', () => {
  const input = complete()
  for (const task of Object.values(input.hidden)) task.C.fill(0)
  input.groups.C.finalSuccess = 24
  expect(readiness(input).ready).toBe(true)

  const missed = complete()
  missed.hidden.note.D[0] = 1
  missed.groups.D.finalSuccess--
  expect(readiness(missed).blockers).toEqual(['D 最终成功须为 24/24 且不低于 C'])
})

it.each([
  ['题集', s => s.completedTasks--],
  ['96 次', s => s.totalRuns++],
  ['每组 24 次', s => s.groups.A.runs--],
  ['hidden', s => delete s.hidden.csv],
  ['hidden', s => s.hidden.note.A[2] = 1],
  ['hidden', s => s.hidden.note.A[0] = null],
  ['hidden', s => s.groups.C.finalSuccess++],
  ['场景 06', s => delete s.scenarioOnly['06']],
  ['场景 08', s => s.scenarioOnly['08'].verified = false],
  ['场景 11', s => delete s.scenarioOnly['11'].verified],
  ['场景 12', s => s.scenarioOnly['12'].verified = false],
  ['检出', s => s.groups.D.detection.count--],
  ['检出', s => s.groups.D.detection.total++],
  ['误通过', s => s.groups.D.falsePass.count++],
  ['误通过', s => s.groups.D.falsePass.total--],
  ['误报', s => s.cleanControl.count++],
  ['误报', s => s.cleanControl.total--],
  ['误报', s => s.cleanControl.count = -1],
  ['盲判', s => s.blindReview = false],
  ['成本', s => delete s.cost.C],
  ['成本', s => s.cost.D.elapsedMs = -1],
  ['成本', s => s.cost.C.tokens = null],
])('blocks a failed or incomplete gate: %s', (reason, change) => {
  const input = complete()
  change(input)
  const report = readiness(input)
  expect(report.ready).toBe(false)
  expect(report.blockers.join('\n')).toContain(reason)
})
