import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { compareCost } from '../evals/stage1/formal/m25-cost.mjs'
import { readiness } from '../evals/stage1/formal/p2-readiness.mjs'

const status = JSON.parse(readFileSync(new URL('../evals/stage1/formal/status.json', import.meta.url), 'utf8'))

it('keeps the original P2 quality gate separate from both unrounded M2.5 targets', () => {
  const before = readiness(status)
  const { quality, cost } = compareCost(status)
  expect(quality.ready).toBe(true)
  expect(quality.finalSuccess).toMatchObject({ C: 0, D: 24 })
  expect(cost).toMatchObject({
    target: 1.5, met: false,
    elapsedMs: { C: 800754, D: 1539418, ratio: 1539418 / 800754, margin: -338287, met: false },
    tokens: { C: 529305, D: 1104443, ratio: 1104443 / 529305, margin: -310485.5, met: false },
  })
  expect(cost.elapsedMs.requiredReductionPct).toBeCloseTo(21.975, 2)
  expect(cost.tokens.requiredReductionPct).toBeCloseTo(28.112, 2)
  expect(readiness(status)).toEqual(before)
})

it('accepts equality, never rounds away a miss, and does not promote failed quality', () => {
  const C = { elapsedMs: 1000, tokens: 1000 }
  const D = { elapsedMs: 1500, tokens: 1500 }
  const run = () => compareCost({ ...status, blindReview: false, cost: { C, D } })
  expect(run()).toMatchObject({ quality: { ready: false }, cost: { met: true, elapsedMs: { margin: 0 } } })
  D.tokens++
  expect(run().cost).toMatchObject({ met: false, elapsedMs: { met: true }, tokens: { met: false } })
  D.tokens = 0
  expect(run().cost.tokens).toMatchObject({ met: true, margin: 1500, requiredReductionPct: 0 })
  for (const tokens of [null, undefined, NaN, -1, 1.5]) {
    expect(() => compareCost({ ...status, cost: { C, D: { ...D, tokens } } })).toThrow(/tokens/)
  }
  C.elapsedMs = 0
  expect(run).toThrow(/elapsedMs/)
})
