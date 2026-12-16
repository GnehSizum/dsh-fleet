import { expect, it } from 'vitest'
import { batchId, buildManifest, frozen } from '../evals/stage1/formal/m25-manifest.mjs'

it('freezes the approved M2.5-B batch manifest and deterministic order', () => {
  const manifest = buildManifest()
  expect(batchId).toBe('M25-B-v1')
  expect(manifest.order).toHaveLength(96)
  expect(new Set(manifest.order).size).toBe(96)
  expect(manifest.order.slice(0, 4)).toEqual(['04/r3/D', '04/r3/B', '04/r3/A', '04/r3/C'])
  expect(manifest.sequenceHash).toBe('581981895ea5bf511326961fd402248c555ea4df244a7c95b68b5cbe7bb4c6a9')
  expect(manifest.order.filter(entry => entry.endsWith('/A'))).toHaveLength(24)
  expect(manifest.order.filter(entry => entry.endsWith('/D'))).toHaveLength(24)
  expect(frozen).toMatchObject({ revision: 2, supersedes: 'M25-B-v1', subjectCommit: 'b563aee',
    perRun: { tokens: 600_000 }, batch: { tokens: 30_000_000 },
    agy: false, concurrency: 1, maxReworks: 2, requireCrossFamily: true, degradation: false })
})
