import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { tempDir } from './support.ts'
import { compareCost } from '../evals/stage1/formal/m25-cost.mjs'
import { buildManifest } from '../evals/stage1/formal/m25-manifest.mjs'
import { metrics, readMetrics, summary } from '../evals/stage1/formal/m5-metrics.mjs'

const formal = join(import.meta.dirname, '../evals/stage1/formal')
function cli(...args) {
  return spawnSync(process.execPath, [join(formal, 'm5-metrics.mjs'), ...args], { encoding: 'utf8', env: {} })
}
const event = (stage, totalTokens, runId = 'a', extra = {}) =>
  ({ stage, runId, eventId: stage, failed: false, durationMs: 3, totalTokens, ...extra })
const row = (seq, extra = {}) => ({
  seq, group: 'single', state: 'finished', hidden: 0, elapsedMs: 10, root: { totalTokens: 10 },
  costs: [{ events: [event('builder', 90)] }], ...extra,
})
const single = (...rows) => metrics(rows).groups.single

it('exposes the exact legacy result only for status, independent of No-Go', () => {
  const file = join(formal, 'status.json')
  const before = readFileSync(file)
  const output = cli()
  expect(output.status).toBe(0)
  expect(JSON.parse(output.stdout)).toEqual({ legacy: compareCost(JSON.parse(before)), groups: null,
    serialVsDual: null, unavailable: 'needs per-run results' })
  expect(cli('--summary', file).stdout).toMatch(/unavailable.*per-run/)
  expect(readFileSync(file)).toEqual(before)
})

it('includes failures and unscored costs in units, never reuses an earlier successful score', () => {
  const ok = row(1)
  const bad = row(2, { hidden: 1 })
  const absent = row(3, { hidden: null, success: false, tickets: [{ runs: [{ score: { hidden: { exitCode: 0 } } }] }] })
  const undo = row(4, { rolledBack: true })
  expect(single(ok, bad, absent, undo)).toMatchObject({ runs: 4, success: 1, failure: 2, missing: 1, successRate: .25,
    perSuccess: { tokens: 400, elapsedMs: 40 }, failedRuns: { tokens: 200 }, unscoredRuns: { elapsedMs: 10 } })
  expect(single(bad, absent)).toMatchObject({ success: 0, perSuccess: { tokens: null, knownTokens: null, elapsedMs: null } })
  const score = row(5, { score: { hidden: { exitCode: 0 } } })
  delete score.hidden
  expect(single(score).success).toBe(1)
})

it('keeps zero, absent, interrupted and partial observations distinct', () => {
  const zero = row(1, { tokens: 0, elapsedMs: 0, root: { totalTokens: 0 }, costs: [{ events: [event('builder', 0)] }] })
  expect(single(zero)).toMatchObject({ perSuccess: { tokens: 0, elapsedMs: 0 }, overhead: { share: null } })
  const partial = row(2, { tokens: 20, knownTokens: 20, costs: [{ events: [event('builder', 10, 'b',
    { partialUsage: true, inputTokens: 15, failed: true })] }] })
  const interrupted = row(3, { state: 'interrupted', tokens: null, knownTokens: 4, root: { knownTokens: 4, final: false },
    elapsedMs: null, costs: [] })
  expect(single(partial, interrupted)).toMatchObject({ missing: 1, missingElapsedMs: 1, missingTokens: 2,
    perSuccess: { tokens: null, knownTokens: 29, elapsedMs: null, knownElapsedMs: 10 },
    failedEvents: { tokens: null, knownTokens: 15 }, stages: { builder: { tokens: null, unknownUsage: 1 } } })
  expect(single(row(4, { root: null, costs: [] }))).toMatchObject({ tokens: null, knownTokens: null,
    overhead: { share: null }, builder: { tokens: null } })
  expect(single(row(5, { tokens: null, knownTokens: 108 }))).toMatchObject({ tokens: null, knownTokens: 108, mismatches: 1 })
})

it('separates overhead, failed attempts, retry/fallback and bound rework, ignoring notices and replay in totals', () => {
  const original = event('builder', 20, 'a', { failed: true })
  const events = [original, original, event('retry', 7, 'b'), event('fallback', 8, 'c'),
    event('builder', 25, 'd'), event('evidence', null), event('review', 2), event('notification', 9),
    event('verifier', 12), event('verifier', 80, 'a', { replay: true }),
    event('verifier', 16, 'a', { eventId: 'retry', failed: true })]
  const sample = row(1, { costs: [{ events }], tickets: [{ runs: [{ runId: 'c', review: { rework: 1 } }, { runId: 'd' }] }] })
  const result = single(sample, structuredClone(sample))
  expect(result).toMatchObject({ runs: 1, tokens: 100, elapsedMs: 10, reworks: 1, reworkedRuns: 1,
    failedEvents: { count: 2, tokens: 36, durationMs: 6 }, builder: { count: 4, tokens: 60, share: .6 },
    overhead: { tokens: 40, share: .4 }, retry: { tokens: 7 }, rework: { tokens: 25 }, retryOrRework: { share: .32 },
    stages: { verifier: { count: 2, tokens: 28 }, evidence: { durationMs: 3 }, notification: { tokens: 9 } } })
  expect(() => single(sample, row(1))).toThrow(/duplicate/)
  events.push({ ...original, totalTokens: 30 })
  expect(() => single(sample)).toThrow(/duplicate/)
})

const stage = (totalTokens, unknownUsage = 0) => ({
  count: 1, totalTokens, unknownUsage, durationMs: 10, failed: { count: 0 },
})
it('reads stages without events, reporting unbound rework and unknown usage without inference', () => {
  const cost = { ticketId: 'one', stages: { builder: stage(40), verifier: stage(7, 1), notification: null } }
  const r = row(1, { costs: [cost, cost], reworks: 1 })
  expect(single(r)).toMatchObject({ tokens: null, knownTokens: 57, builder: { tokens: 40 }, reworks: 1,
    overhead: { tokens: null, knownTokens: 17, knownShare: 17 / 57 }, rework: { tokens: null, share: null } })
})

it('does not certify incomplete events, missing attempts or an unknown duration as zero', () => {
  const truncated = { stages: { builder: stage(90), verifier: stage(6) }, events: [event('builder', 90)] }
  expect(single(row(1, { costs: [truncated], knownTokens: 106 }))).toMatchObject({
    missingStages: 1, tokens: null, knownTokens: 106, stages: { verifier: { tokens: null } },
  })
  const ticket = { runs: [{ runId: 'a' }, { runId: 'b', score: null }] }
  const r = row(2, { tickets: [ticket], retry: 1, success: true })
  delete r.hidden
  expect(single(r)).toMatchObject({ missing: 1, tokens: null, retry: { tokens: null } })
  const incomplete = event('builder', 90, 'a', { durationMs: null })
  expect(single(row(3, { costs: [{ events: [incomplete] }] }))).toMatchObject({
    tokens: 100, elapsedMs: 10, builder: { durationMs: null },
  })
})

it('counts absent frozen slots, rejects mismatched identities and does not substitute budget reservations', () => {
  const { order, sequenceHash, batchId } = buildManifest()
  const slot = row(1, { batchId, sequenceHash, group: 'D', entry: order[0], budgetDebited: 600000 })
  expect(metrics([slot])).toMatchObject({ slots: 96, records: 1, groups: { D: { missing: 23, knownTokens: 100, tokens: null },
    C: { success: 0, missing: 24, knownTokens: null } }, legacy: { cost: { tokens: { met: null } } } })
  expect(() => metrics([{ ...slot, group: 'C' }])).toThrow()
  expect(() => metrics([slot, row(2)])).toThrow()
})

const attempt = (runId, n, retryKind) => ({ runId, retryKind, cost: { stages: { builder: stage(n) } } })
function team(group, failed = false) {
  const dual = group === 'dual'
  const sample = row(dual ? 2 : 1, { task: 'pair', rep: 'r1', group, elapsedMs: dual ? 15 : 30,
    team: { state: failed ? 'failed' : 'succeeded', maxConcurrency: dual ? 2 : 1, knownTokens: 999, lateUsage: 3,
      peakConcurrency: dual ? 2 : 1, serialFallbacks: 0, integrationMs: 4,
      integration: { status: failed ? 'failed' : 'passed', conflicts: failed ? [{ path: 'private' }] : [] },
      tasks: [{ attempts: [attempt('a', 10, 'transient'), attempt('b', 20, 'rework'), attempt('c', 25)] },
        { attempts: [attempt('d', 35)] }] } })
  delete sample.costs
  delete sample.hidden
  return sample
}

it('compares serial vs dual execution wall, not summed durations, and charges team attempts only once', () => {
  const serial = team('serial')
  const dual = team('dual', true)
  const report = metrics([serial, dual])
  expect(report.groups.serial).toMatchObject({ tokens: 100, retry: { share: .2 }, rework: { share: .25 } })
  expect(report.serialVsDual).toMatchObject({ paired: true, speedup: 2, tokenRatioDualSerial: 1,
    serial: { peakConcurrency: 1, conflicts: 0, successRate: 1, integration: { passed: 1 } },
    dual: { tokens: 100, successRate: 0, elapsedMs: 15, integration: { failed: 1 }, integrationMs: 4,
      peakConcurrency: 2, serialFallbacks: 0, conflicts: 1 } })
  expect(summary(report)).not.toContain('private')
  delete dual.team.integration.conflicts
  dual.rep = 'r2'
  expect(metrics([serial, dual]).serialVsDual).toMatchObject({ speedup: null, paired: false, dual: { conflicts: null } })
})

it('reads directories without writing or exposing source data and rejects malformed CLI input', async () => {
  const dir = await tempDir('m5-metrics')
  try {
    const results = join(dir, 'results')
    mkdirSync(results)
    const file = join(results, '1.json')
    const status = join(dir, 'status.json')
    writeFileSync(status, JSON.stringify({ cost: { C: { tokens: null, elapsedMs: 10 }, D: { tokens: 20, elapsedMs: 16 } } }))
    expect(readMetrics(status)).toMatchObject({ legacy: { cost: {
      tokens: { ratio: null, met: null }, elapsedMs: { ratio: 1.6 }, met: false,
    } }, groups: null })
    expect(cli(status).status).toBe(0)
    const body = JSON.stringify({ ...row(1), prompt: 'sensitive-test-value' })
    writeFileSync(file, body)
    const result = cli(dir)
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(readMetrics(results))
    expect(result.stdout).not.toContain('sensitive-test-value')
    expect(readFileSync(file, 'utf8')).toBe(body)
    writeFileSync(file, 'sensitive-test-value')
    const error = cli(dir)
    expect(error.status).toBe(1)
    expect(error.stderr).not.toContain('sensitive-test-value')
    expect(cli('--run').status).toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
