import { expect, it } from 'vitest'
import { TicketStore } from '../src/store/db.ts'
import { teamReport } from '../src/team/report.ts'
import { teamSchema } from '../src/team/state.ts'

it.each(['succeeded', 'failed', 'waiting'] as const)('keeps legacy %s distinct from production acceptance', state => {
  const team = teamSchema.parse({ teamId: 'old', repo: '/repo', schemaVersion: 1, state, createdAt: 1, updatedAt: 2,
    tasks: [{ taskKey: 'a', title: 'a', brief: 'a', executor: 'codex', ownedPaths: ['a'], state, attempts: [] }] })
  const store = new TicketStore(':memory:')
  try {
    expect(teamReport(team, store)).toMatchObject({
      status: 200, state, verificationPolicy: null, knownTokens: null, lateUsage: 0,
      integration: { status: 'skipped', reason: 'not_configured' },
      tasks: [{ productionAccepted: null, review: null, attempts: [] }],
      metering: { status: 'unknown', reasons: ['missing_usage'] },
      production: { status: state === 'failed' ? 'rejected' : 'unproven', reasons: expect.arrayContaining([
        'missing_approval', 'missing_verification_policy', 'verifier_not_required', 'integration_not_configured',
      ]) },
    })
  } finally { store.close() }
})
