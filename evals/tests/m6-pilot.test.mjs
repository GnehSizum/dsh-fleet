import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { protocolHash as m5Hash } from '../stage1/formal/m5-pilot.mjs'
import { metrics } from '../m6/m6-metrics.mjs'
import { main } from '../m6/m6-pilot-runner.mjs'
import { contractProbe, deployment, pilot, plan, protocolHash, recordSchema } from '../m6/m6-pilot.mjs'

it('pins an unapproved three-slot protocol with a common DAG, independent files and no Agy fallback', () => {
  expect(m5Hash()).toBe('48ebb050e9031e5a352b9aa823a3fc1e13106a04ec6930016a97f7d5b2533629')
  expect(pilot.subject).toBe('bc1240ff82333319fbaa46603630aaee3a3948bc')
  expect(pilot.batch).toEqual({ tokens: 4_800_000, elapsedMs: 10_800_000 })
  expect(protocolHash()).toBe('28c7c66d74d26ad497ff0365b4f8ca31446b98a83ff34575b2bc07b732e69d9e')
  expect(pilot).toMatchObject({ approval: 'pending', order: ['single', 'serial', 'dual'],
    agy: false, fallback: false, requireCrossFamily: true, degradation: false })
  const single = plan('single', '/fixture')
  const serial = plan('serial', '/fixture')
  const dual = plan('dual', '/fixture')
  expect(dual).toEqual({ ...serial, teamId: 'm6-dual', maxConcurrency: 2 })
  expect(serial.maxConcurrency).toBe(1)
  expect(dual.tasks.flatMap(t => t.ownedPaths)).toEqual(single.context.ownedPaths)
  expect(dual.tasks.reduce((n, t) => n + t.budgetTokens, 0)).toBe(dual.totalBudgetTokens)
  expect(dual.totalBudgetTokens).toBeLessThan(pilot.perRun.tokens)
  for (const group of pilot.order) {
    const cfg = deployment('/state', group)
    expect(cfg).toMatchObject({ team: { enabled: group !== 'single', approvalHashes: [] },
      maxConcurrent: group === 'dual' ? 2 : 1, fallback: { enabled: false },
      review: { requireCrossFamily: true, maxReworks: 1 } })
  }
  expect(() => deployment('/state', 'other')).toThrow()
})

it('requires runner, team and metering fields, and cannot promote missing or denied gates', () => {
  const source = contractProbe('dual')
  expect(recordSchema.safeParse(source).success).toBe(true)
  for (const change of [
    r => delete r.calls, r => r.calls.push(r.calls[0]), r => r.calls[0].input.tasks = [],
    r => r.calls[0].input.expectedPlanDigest = 'b'.repeat(64), r => delete r.team.integration.dependencyPaths,
    r => delete r.unmeteredAttempts, r => delete r.root.meteringComplete,
    r => delete r.root.totalTokens, r => delete r.team.peakConcurrency, r => delete r.team.integrationMs,
    r => delete r.team.integration.conflicts, r => delete r.team.planDigest, r => delete r.costs[0].events[0].eventId,
    r => delete r.costs[0].stages.builder.unknownUsage, r => r.team.maxConcurrency = 1, r => r.seq = 2,
    r => delete r.team.tasks[0].attempts[0].gate0Passed,
  ]) {
    const probe = structuredClone(source)
    change(probe)
    expect(recordSchema.safeParse(probe).success).toBe(false)
  }
  const report = metrics([source])
  expect(report.groups.dual.success).toBe(1)
  expect(report.groups.single).toMatchObject({ missing: 1, tokens: null, elapsedMs: null })
  expect(report.serialVsDual.speedup).toBeNull()
  source.team.tasks[0].attempts[0].crossFamily = null
  expect(metrics([source]).groups.dual.missing).toBe(1)
  source.team.tasks[0].attempts[0].crossFamily = false
  expect(metrics([source]).groups.dual.failure).toBe(1)
})

it.skipIf(!existsSync('/usr/bin/bwrap'))('uses ephemeral pinned approvals and checks the broken and fixed fixture offline', async () => {
  expect(await main(['--preflight'])).toMatchObject({ preflight: 'passed', modelCalls: 0, hostApproval: 'pending',
    slots: pilot.order, negativeChecks: 3, positiveChecks: 3, syntheticApprovals: 2 })
}, 30_000)

it('rejects real execution options even with an empty environment', () => {
  const main = join(import.meta.dirname, '../m6/m6-pilot.mjs')
  const result = spawnSync(process.execPath, ['--import', './tests/support/register-ts.mjs', main, '--resume'],
    { env: {}, encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(/offline preflight failed/)
})
