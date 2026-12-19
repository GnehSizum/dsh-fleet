import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { compareModels, modelIdentity } from '../src/app/model-identity.ts'
import { TicketStore } from '../src/store/db.ts'
import { acceptanceFor, bindingFor } from '../src/team/coordination.ts'
import { planDigest } from '../src/team/plan.ts'
import { teamReport } from '../src/team/report.ts'
import { teamSchema } from '../src/team/state.ts'

let db: TicketStore
afterEach(() => db.close())

function fixture() {
  db = new TicketStore(':memory:')
  const baseCommit = 'a'.repeat(40)
  const tree = { baseCommit, head: baseCommit, fingerprint: 'b'.repeat(64), files: [],
    diffstat: { filesChanged: 0, insertions: 0, deletions: 0, binaryFiles: 0 } }
  const binding = { ticketId: 'ticket', runId: 'run', generation: 1 }
  const attempt = { ...binding, initial: binding, requestId: 'dispatch', reportId: '1', evidenceDigest: 'c'.repeat(64),
    baseCommit, upstream: [], reviewVerdict: 'passed', reviewRequestId: 'verify', productionAccepted: true, gate0Passed: true,
    state: 'succeeded', startedAt: 3, endedAt: 4, tokens: 10, elapsedMs: 1, retry: false, stopReason: null, error: null }
  const approval = { approvedBy: 'host', reason: 'trial', approvalId: randomUUID(), approvedAt: 1, expiresAt: 4, fileHash: 'd'.repeat(64) }
  const check = { id: 'test', command: 'true', expectedExitCode: 0 }
  const id = randomUUID()
  const plan = { teamId: 'team', repo: '/repo', initiatorSession: 'session', baseCommit, approval, totalBudgetTokens: 100,
    maxConcurrency: 1, verificationPolicy: { requireGate0: true, requireVerifier: true }, integration: { checks: [check] },
    tasks: [{ taskKey: 'a', title: 'a', brief: 'a', executor: 'codex', ownedPaths: ['a'], budgetTokens: 50,
      dependsOn: [], context: { ownedPaths: ['a'], commands: ['true'] }, mode: 'implement', model: 'gpt-5', effort: 'medium',
      leasePaths: ['a'], resolvedPaths: ['a'], state: 'succeeded', attempts: [attempt] }] }
  const digest = planDigest(plan)
  const team = teamSchema.parse({ ...plan, schemaVersion: 2, createdAt: 2, updatedAt: 6, state: 'succeeded', planDigest: digest,
    integrationResult: { id, baseCommit, status: 'passed', reason: null, startedAt: 5, endedAt: 6, dependencyPaths: [],
      tasks: [{ taskKey: 'a', ticketId: 'ticket', ...tree }], files: [], conflicts: [],
      checksSummary: { passed: 1, failed: 0, rejected: 0 }, checks: [{ ...check, status: 'passed', exitCode: 0,
        durationMs: 1, output: '', outputHash: 'f'.repeat(64), truncated: false }] },
    audit: [
      { action: 'team_approved', approval, baseCommit, actor: 'host', reason: 'trial', planDigest: digest, tickets: [], at: 2 },
      { action: 'team_dispatch', baseCommit, upstream: [], actor: 'foreman', reason: 'dispatch', planDigest: digest,
        taskKey: 'a', tickets: ['ticket'], at: 3 },
      { action: 'integration_started', actor: 'foreman', reason: id, tickets: [], at: 5 },
      { action: 'integration_finished', actor: 'foreman', reason: 'passed', tickets: [], at: 6 },
    ] })
  const key = 'team.approval.' + approval.approvalId
  const approve = () => db.updateVersionedSetting(key, () => ({ actor: 'host', action: 'team_approved', before: null,
    after: approval, value: JSON.stringify({ teamId: team.teamId, planDigest: digest, approval: team.approval }) }))
  approve()
  const task = team.tasks[0]
  const last = task.attempts[0]
  const audit: Record<string, string> = { team_tree: JSON.stringify(tree), team_evidence: attempt.evidenceDigest,
    team_accepted: acceptanceFor(last) }
  const ticket = { id: 'ticket', currentRunId: 'run', generation: 1, baseCommit, state: 'ready', repo: '/repo', kind: 'codex' }
  const review = { ...binding, baseCommit, head: tree.head, patchDigest: tree.fingerprint, evidenceDigest: attempt.evidenceDigest,
    reportId: '1', requestId: 'verify', reviewer: 'fleet-verifier-test', verdict: 'passed', productionAccepted: true,
    degraded: false, model: 'deepseek-chat', models: compareModels(modelIdentity('codex', 'gpt-5'), modelIdentity('ds', 'deepseek-chat')) }
  const events = ['builder', 'verifier'].map(stage => ({ stage, runId: 'run', generation: 1, durationMs: 1,
    inputTokens: null, outputTokens: null, totalTokens: 5 as number | null }))
  const store = {
    getVersionedSetting: db.getVersionedSetting.bind(db), teamAudit: (_: string, action: string) => audit[action],
    teamBinding: () => JSON.stringify(bindingFor(team, task, last)), getTicket: () => ticket,
    getRun: () => ({ ...binding, startedAt: 3, finishedAt: 4, outcome: 'ready', kind: 'codex', model: 'gpt-5' }),
    latestReportView: () => ({ ...binding, reportId: '1', report: { state: 'ready' } }),
    teamReview: () => review, latestReview: () => review,
    hasTruncatedEvidence: db.hasTruncatedEvidence.bind(db),
    verificationInfo: () => ({ isolation: 'bwrap', verificationLevel: 'isolated' }),
    costSummary: () => ({ events }), knownTokens: (_: string, source: string) => source === 'executor' ? 5 : null,
  }
  return { team, store, audit, ticket, review, events, last, approve, report: () => teamReport(team, store as unknown as TicketStore) }
}

it('accepts a fully proven delivery, with approval valid at creation', () => {
  expect(fixture().report()).toMatchObject({ state: 'succeeded', status: 200, knownTokens: 10,
    integration: { status: 'passed' }, metering: { status: 'complete', reasons: [] },
    tasks: [{ productionAccepted: true, productionReasons: [] }], production: { status: 'accepted', reasons: [] } })
})

it('withholds a legacy pass only for matching truncated evidence or a recorded binary diff', () => {
  const { report, audit, team, last } = fixture()
  db.createTicket({ id: 'ticket', title: 'a', brief: 'a', repo: '/repo', cwd: '/work', branch: 'a', kind: 'codex' })
  const gate = (reportId: string, evidenceDigest: string, truncated?: boolean) =>
    db.appendAudit('ticket', 'host', 'gate0', JSON.stringify({ reportId, evidenceDigest, truncated }))
  const digest = last.evidenceDigest!
  gate('1', digest)
  gate('2', digest, true)
  gate('1', 'other', true)
  expect(report().production.status).toBe('accepted')
  const tree = JSON.parse(audit.team_tree)
  const binary = { ...tree.diffstat, binaryFiles: 1 }
  audit.team_tree = JSON.stringify({ ...tree, diffstat: binary })
  const integrated = team.integrationResult!.tasks[0]
  integrated.diffstat = binary
  const withheld = { status: 'unproven', reasons: ['truncated_evidence'] }
  expect(report().production).toEqual(withheld)
  audit.team_tree = JSON.stringify(tree)
  integrated.diffstat = tree.diffstat
  gate('1', digest, true)
  expect(report().production).toEqual(withheld)
})

it.each([
  ['approval_mismatch', ({ approve }) => approve()],
  ['binding_mismatch', ({ ticket }) => ticket.generation++],
  ['binding_mismatch', ({ store }) => store.teamBinding = () => '{}'],
  ['stale_evidence', ({ audit }) => audit.team_evidence = 'other'],
  ['review_mismatch', ({ review }) => review.requestId = 'other'],
  ['missing_verifier', ({ review }) => review.reviewer = 'manual'],
  ['cross_family_unproven', ({ review }) => review.model = 'gpt-5'],
  ['isolation_unproven', ({ store }) => store.verificationInfo = () => ({ isolation: 'host', verificationLevel: 'unisolated' })],
  ['integration_tree_mismatch', ({ team }) => team.integrationResult!.tasks[0].head = 'e'.repeat(40)],
  ['integration_not_configured', ({ team }) => { delete team.integration; delete team.integrationResult }],
  ['gate0_unproven', ({ last }) => last.gate0Passed = false],
] satisfies [string, (data: ReturnType<typeof fixture>) => void][])('withholds acceptance for %s', (reason, change) => {
  const data = fixture()
  change(data)
  const report = data.report()
  expect(report).toMatchObject({ state: 'succeeded', tasks: [{ productionAccepted: true }],
    production: { status: 'unproven', reasons: expect.arrayContaining([reason]) } })
  expect(report.metering.status).toBe('complete')
})

it.each([
  ['missing_usage', ({ last }) => last.tokens = null],
  ['unknown_usage', ({ events }) => events[1].totalTokens = null],
  ['late_usage', ({ last }) => last.tokens = 9],
  ['usage_mismatch', ({ last }) => last.tokens = 11],
] satisfies [string, (data: ReturnType<typeof fixture>) => void][])('keeps acceptance independent of %s', (reason, change) => {
  const data = fixture()
  change(data)
  expect(data.report()).toMatchObject({ production: { status: 'accepted', reasons: [] },
    metering: { status: 'unknown', reasons: expect.arrayContaining([reason]) } })
})

it('rejects failed integration with complete metering', () => {
  const data = fixture()
  data.team.integrationResult!.status = 'failed'
  expect(data.report()).toMatchObject({ production: { status: 'rejected', reasons: ['integration_failed'] },
    metering: { status: 'complete' } })
})
