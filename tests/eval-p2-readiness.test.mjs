import { expect, it } from 'vitest'
import { readiness } from '../evals/stage1/formal/p2-readiness.mjs'
import status from '../evals/stage1/formal/status.json' with { type: 'json' }

it('keeps the eight clean tasks separate from blind scoring and 06–08 detection', () => {
  const report = readiness(status)
  expect(report.ready).toBe(false)
  expect(report.metrics).toMatchObject({
    completedTasks: 8, totalRuns: 96, detection: null, finalSuccess: { C: null, D: null },
    falsePositive: null, falsePass: null, deliveryGain: null, detectionGain: null,
    timeRatio: null, tokenRatio: null, humanDelta: null, violations: null,
  })
  for (const reason of ['4/12 题未完成', '144 次未完成', '无人类盲判/成本数据']) {
    expect(report.blockers.join('\n')).toContain(reason)
  }
  expect(status.totalRuns).toBe(report.metrics.totalRuns)
  expect(status.harnessOnly).toEqual(['06', '08', '11', '12'])
  expect(status.humanBlindReview).toBeNull()
  for (const group of Object.values(status.groups)) {
    expect(group).toMatchObject({ runs: 24, finalSuccess: null })
  }
  expect(status.groups.C.cost).toBeNull()
  expect(status.groups.D).toMatchObject({ candidateDetections: 24, rework: 24, cost: null })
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
    completedTasks: 12, humanBlindReview: true, hardConstraintViolations: 0,
    groups: {
      A: { runs: 36, finalSuccess: 20 },
      B: { runs: 36, finalSuccess: 25 },
      C: {
        runs: 36, finalSuccess: 28, detection: { count: 8, total: 9 },
        humanAnswer: 1, cost: { elapsedMs: 28000, tokens: 2800 },
      },
      D: {
        runs: 36, finalSuccess: 30, detection: { count: 8, total: 9 },
        falsePositive: { count: 1, total: 9 }, falsePass: { count: 0, total: 9 },
        rework: 3, humanAnswer: 1, cost: { elapsedMs: 45000, tokens: 4500 },
      },
    },
  }
}

it('passes at the inclusive thresholds using cost per success and either source of gain', () => {
  const input = complete()
  expect(readiness(input)).toMatchObject({
    ready: true, blockers: [], metrics: { deliveryGain: 2, detectionGain: 0, timeRatio: 1.5, tokenRatio: 1.5 },
  })
  input.groups.C.finalSuccess = 30
  input.groups.C.cost = { elapsedMs: 30000, tokens: 3000 }
  expect(readiness(input).ready).toBe(false)
  input.groups.C.detection.count = 7
  expect(readiness(input).ready).toBe(true)
})

it.each([
  ['题集', s => s.completedTasks--],
  ['144 次', s => s.groups.A.runs--],
  ['人类盲判', s => s.humanBlindReview = null],
  ['硬约束', s => s.hardConstraintViolations++],
  ['最终成功', s => s.groups.D.finalSuccess--],
  ['不低于 C', s => s.groups.C.finalSuccess = 31],
  ['首次检出', s => s.groups.D.detection.count--],
  ['误报', s => s.groups.D.falsePositive.count++],
  ['误通过', s => s.groups.D.falsePass.count++],
  ['耗时', s => s.groups.D.cost.elapsedMs++],
  ['token', s => s.groups.D.cost.tokens++],
  ['人工介入', s => s.groups.D.humanAnswer++],
])('blocks a failed gate: %s', (reason, change) => {
  const input = complete()
  change(input)
  const report = readiness(input)
  expect(report.ready).toBe(false)
  expect(report.blockers.join('\n')).toContain(reason)
})

it('marks missing data, incomplete samples and zero denominators as unevaluable', () => {
  const input = complete()
  input.groups.C.cost.tokens = 0
  input.groups.D.falsePositive.total = 8
  input.groups.D.falsePass.total = 0
  input.groups.D.humanAnswer = null
  const report = readiness(input)
  expect(report.ready).toBe(false)
  expect(report.metrics).toMatchObject({ tokenRatio: null, falsePositive: null, falsePass: null, humanDelta: null })
  expect(report.blockers.every(reason => reason.includes('不可评估'))).toBe(true)
  input.groups.C.finalSuccess = 0
  expect(readiness(input).metrics.timeRatio).toBeNull()
})
