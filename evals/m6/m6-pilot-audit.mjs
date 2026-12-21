import assert from 'node:assert/strict'
import { builderIdentity, compareModels, modelIdentity } from '../../src/app/model-identity.ts'
import { checksHash, findingSignature } from '../../src/app/review.ts'
import { summarizeChecks, summarizeVerification } from '../../src/app/verification.ts'
import { TicketStore } from '../../src/store/db.ts'
import { acceptanceFor, bindingFor } from '../../src/team/coordination.ts'
import { teamReport } from '../../src/team/report.ts'
import { readTeam } from '../../src/team/ledger.ts'
import { WorktreeManager } from '../../src/worktree/manager.ts'
import { openFleet } from '../stage1/formal/m25-wait.mjs'
import { selection, sha } from '../stage1/formal/m25-environment.mjs'
import { pilot } from './m6-pilot.mjs'

export function receipt(db, frozen) {
  const { teamId, planDigest, approval } = frozen
  const key = 'team.approval.' + approval.approvalId
  const rows = db.prepare('SELECT key, value, revision FROM settings WHERE key = ? OR key GLOB ?').all(key, key + '.audit.*')
  const row = rows.find(r => r.key === key)
  const expected = { teamId, planDigest, approval }
  assert.equal(rows.length, 2)
  assert.equal(row.revision, 1)
  assert.deepEqual(JSON.parse(row.value), expected)
  const audit = JSON.parse(rows.find(r => r !== row).value)
  assert.equal(audit.action, 'team_approved')
  assert.equal(audit.revision, 1)
  assert.deepEqual(audit.after, expected)
  return expected
}

function ledger(db, host) {
  const { frozen } = host
  if (!frozen) return
  const team = readTeam(db, frozen.teamId)?.team
  if (!team) return
  assert.equal(team.planDigest, frozen.planDigest)
  assert.equal(team.initiatorSession, host.sessionId)
  assert.deepEqual(team.approval, frozen.approval)
  return team
}

function checkDispatch(host, store, tickets) {
  const { frozen, sessionId, project, baseCommit } = host
  assert.ok(tickets.length <= (frozen ? 4 : 1))
  const counts = new Map()
  for (const t of tickets) {
    const binding = JSON.parse(store.teamBinding(t.id) ?? 'null')
    let expected = host.input
    if (frozen) {
      assert.equal(binding.planDigest, frozen.planDigest)
      assert.equal(binding.teamId, frozen.teamId)
      assert.deepEqual(binding.approval, frozen.approval)
      expected = frozen.tasks.find(task => task.taskKey === binding.taskKey)
      const count = (counts.get(binding.taskKey) ?? 0) + 1
      counts.set(binding.taskKey, count)
      assert.ok(count === 1 || count === 2 && binding.previous?.reason === 'transient' &&
        store.teamAudit(binding.previous.ticketId, 'team_transient', binding.previous.generation))
    } else assert.equal(binding, null)
    assert.ok(t.initiatorSession === sessionId && t.repo === project && t.kind === 'codex' && !t.fallbackFrom &&
      t.mode === 'implement' && t.brief === expected.brief && (!t.baseCommit || t.baseCommit === baseCommit))
    assert.equal(t.model, pilot.worker.model)
    assert.equal(t.effort, pilot.worker.effort)
    assert.deepEqual(t.context, expected.context)
  }
}

// Rebuild collectEvidence's hash from the captured generation, original report,
// audit cut and cached test bytes. Never invoke a second Gate 0 or score an old HEAD.
function evidence(db, store, host, capture, review) {
  const { ticket, view, tree, call } = capture
  const { generation, runId, reportId, report } = view
  const { head, fingerprint, scope, antiCheat } = tree
  const ticketId = ticket.id
  const identity = { ticketId, generation, runId, reportId, baseCommit: ticket.baseCommit, head }
  const row = db.prepare(`SELECT audit, checks FROM evidence_snapshots WHERE ticket_id=? AND generation=?
    AND run_id=? AND report_id=? AND head=? AND version=1`).get(ticketId, generation, runId, reportId, head)
  if (!row) return {}
  const checks = JSON.parse(row.checks)
  assert.deepEqual(checks, call.input.checks)
  const hash = checksHash(checks)
  const snapshot = { snapshotVersion: 1, audit: JSON.parse(row.audit) }
  const commands = ticket.context.commands
  const key = sha(JSON.stringify([commands, host.config.verification, fingerprint, hash]))
  const tests = store.verifiedTests(identity, key)
  assert.deepEqual(tests.map(t => t.command), commands)
  const verification = summarizeVerification(true, tests, report.tests, antiCheat.status === 'blocked')
  const acceptance = { checksHash: hash, ...summarizeChecks(checks, tests) }
  const builder = builderIdentity(ticket, store.getRun(runId), null, pilot.root.provider)
  const evidenceDigest = sha(JSON.stringify([identity, fingerprint, ticket.brief, ticket.context, report, snapshot,
    scope, verification, acceptance, antiCheat, builder]))
  const gate0Passed = verification.gate0.status === 'passed' && !scope.violations.length &&
    acceptance.checksSummary.passed === commands.length && tests.every(t => t.status === 'completed' &&
      t.exitCode === 0 && /^[a-f0-9]{64}$/.test(t.outputHash))
  if (review) {
    for (const field of ['generation', 'runId', 'reportId', 'baseCommit', 'head']) assert.equal(review[field], identity[field])
    assert.equal(review.requestId, call.input.requestId)
    assert.equal(review.patchDigest, fingerprint)
    assert.equal(review.evidenceDigest, evidenceDigest)
    assert.deepEqual(JSON.parse(review.options), [call.input.rework, null, hash])
    assert.deepEqual(review.models, compareModels(builder, modelIdentity(selection.provider, selection.model)))
    assert.ok(review.models.crossFamily && !review.degraded && review.model === selection.model)
  }
  return { ...identity, gate0Passed, scope, antiCheat, evidenceDigest, patchDigest: fingerprint,
    gate0: verification.gate0, integrityMismatch: verification.integrityMismatch, unverifiedCommands: verification.unverifiedCommands,
    requestId: call.input.requestId, checksHash: hash, checks: tests.map(({ output, ...test }) => test),
    acceptance: acceptance.acceptanceChecks.map(({ output, ...check }) => check), audit: snapshot.audit }
}

export class Audit {
  captures = new Map()
  tickets = []
  costs = []
  constructor(host, meter) {
    this.host = host
    this.meter = meter
    this.db = openFleet(host.stateDir)
    this.db.exec('PRAGMA busy_timeout=50')
    const schema = this.db.prepare('PRAGMA user_version').get().user_version
    assert.ok(schema >= 15 && schema <= 17, `Unexpected Fleet schema ${schema}`)
    // Reuse Fleet's readers on a readOnly handle. TicketStore's constructor
    // would migrate, change journal mode and compete with the actual owner.
    this.store = Object.create(TicketStore.prototype, { db: { value: this.db } })
    this.manager = new WorktreeManager(host.stateDir)
  }

  poll() {
    const { db, store, host } = this
    db.exec('BEGIN')
    try {
      this.tickets = db.prepare('SELECT id FROM tickets ORDER BY rowid').all().map(row => store.getTicket(row.id))
      this.costs = this.tickets.map(t => store.costSummary(t.id))
      checkDispatch(host, store, this.tickets)
      if (this.tickets.length && host.frozen) receipt(db, host.frozen)
      const bad = db.prepare(`SELECT 1 FROM runs WHERE kind!='codex' OR model!=? OR effort!=? OR reason LIKE 'policy_violation:%' OR
        outcome IN ('fallback','recovered') OR (finished_at IS NOT NULL AND started_at IS NOT NULL AND
        (model IS NULL OR effort IS NULL))`).get(pilot.worker.model, pilot.worker.effort)
      assert.ok(!bad)
      assert.ok(!db.prepare("SELECT 1 FROM audit WHERE action='guard_violation'").get())
      if (!host.frozen) {
        const retries = db.prepare("SELECT detail FROM audit WHERE actor='scheduler' AND action='retry' ORDER BY id").all()
        assert.ok(retries.length <= 2 && retries.every(({ detail }, i) => {
          const { delay, category } = JSON.parse(detail)
          return category === 'transient' && delay === [15000, 60000][i]
        }))
      }
      for (const { run_id, request_id } of db.prepare('SELECT run_id, request_id FROM reviews').all()) {
        assert.equal(this.captures.get(run_id)?.call.input.requestId, request_id)
      }
    } finally { db.exec('COMMIT') }
  }

  async before(call) {
    const { store, host } = this
    if (call.tool === 'fleet_team_start') {
      assert.deepEqual(await host.verify(), host.frozen)
      assert.equal(store.getSetting('team.approval.' + host.frozen.approval.approvalId), undefined)
    }
    if (call.tool !== 'fleet_verify') return
    const { runId, generation, ticketId, key } = call
    const ticket = store.getTicket(ticketId)
    const run = store.getRun(runId)
    const view = store.latestReportView(ticketId)
    assert.ok(ticket.state === 'ready' && ticket.currentRunId === runId && ticket.generation === generation &&
      ticket.baseCommit === host.baseCommit && run.finishedAt && run.outcome === 'ready' && run.ticketId === ticketId &&
      run.generation === generation && view.runId === runId && view.generation === generation && view.report.state === 'ready')
    assert.ok(!this.captures.has(runId) && !store.latestReview(ticketId, runId))
    if (host.frozen) {
      const team = ledger(this.db, host)
      const task = team.tasks.find(t => t.taskKey === key)
      const attempt = task.attempts.at(-1)
      assert.ok(task.state === 'waiting' && task.waitReason && attempt.runId === runId &&
        attempt.ticketId === ticketId && attempt.generation === generation && attempt.reportId === view.reportId)
      assert.deepEqual(JSON.parse(store.teamBinding(ticketId, generation)), JSON.parse(JSON.stringify(bindingFor(team, task, attempt))))
      if (!call.input.rework) assert.equal(task.attempts.at(-2)?.retryKind, 'rework')
    }
    const tree = await this.manager.evidence(ticket)
    assert.ok(!tree.scope.violations.length && tree.antiCheat.status !== 'blocked')
    const prior = [...this.captures.values()].find(c => c.ticket.id === ticketId)
    if (prior) {
      assert.ok(!call.input.rework && store.reviewBinding(ticketId, prior.call.input.requestId).rework)
      assert.notEqual(prior.tree.fingerprint, tree.fingerprint)
    }
    assert.equal(store.getTicket(ticketId).currentRunId, runId)
    this.captures.set(runId, { ticket, view, tree, call })
  }

  after(call, value) {
    // The helper may have seen pending just before the worker finished. Bind
    // verification to a fresh read on the supervisor's isolated read-only DB.
    if (call.tool === 'bash') return this.store.getTicket(call.ticketId)
    if (call.tool === 'fleet_team_start') receipt(this.db, this.host.frozen)
    if (call.tool !== 'fleet_verify') return
    const { runId, ticketId } = call
    const review = this.store.teamReview(ticketId, runId)
    assert.ok(review && this.meter.verifiers.has(review.reviewer))
    assert.deepEqual(this.meter.verifiers.get(review.reviewer).model, selection)
    assert.equal(value.review.reviewer, review.reviewer)
    assert.equal(value.review.verdict, review.verdict)
    assert.equal(value.review.productionAccepted, review.productionAccepted)
    assert.equal(value.review.evidenceDigest, review.evidenceDigest)
    assert.equal(value.review.reportId, review.reportId)
    const bound = evidence(this.db, this.store, this.host, this.captures.get(runId), review)
    assert.ok(bound.evidenceDigest)
    if (review.productionAccepted) assert.ok(bound.gate0Passed)
    if (review.verdict === 'changes_requested') {
      assert.ok(review.findings.length)
      for (const other of this.captures.values()) {
        if (other.ticket.id !== ticketId || other.call.runId === runId) continue
        const prior = this.store.teamReview(ticketId, other.call.runId)
        assert.notEqual(findingSignature(review.findings), findingSignature(prior.findings))
      }
    }
  }

  details(ticket) {
    const { db, store, host } = this
    const runs = db.prepare('SELECT run_id FROM runs WHERE ticket_id=? ORDER BY generation').all(ticket.id).map(({ run_id: runId }) => {
      const { generation, kind, model, effort, modelSource, effortSource, startedAt, finishedAt, outcome, reason } = store.getRun(runId)
      const reports = db.prepare('SELECT id,payload FROM reports WHERE run_id=? ORDER BY id').all(runId)
        .map(({ id, payload }) => ({ reportId: String(id), report: JSON.parse(payload) }))
      const review = store.teamReview(ticket.id, runId)
      const capture = this.captures.get(runId)
      const binding = review && store.reviewBinding(ticket.id, review.requestId)
      const retryKind = binding?.rework ? 'rework' : outcome === 'retry' ? 'transient' : undefined
      const verifier = this.meter.verifiers.get(review?.reviewer)?.model
      return { runId, generation, kind, model, effort, modelSource, effortSource, startedAt, finishedAt, outcome, reason,
        reports, review: review ? { ...review, rework: !!binding.rework, verifier: verifier ?? null } : null, retryKind,
        gate0Passed: null, evidenceDigest: null, reviewVerdict: review?.verdict ?? null,
        crossFamily: review?.models.crossFamily ?? null, productionAccepted: review?.productionAccepted ?? null,
        ...capture && { headBefore: capture.tree.head, patchBefore: capture.tree.fingerprint,
          ...evidence(db, store, host, capture, review) } }
    })
    const { id, state, currentRunId, generation, baseCommit } = ticket
    return { id, state, currentRunId, generation, baseCommit, runs }
  }

  export() {
    const { host, store, db } = this
    const tickets = this.tickets.map(t => this.details(t))
    const runs = tickets.flatMap(t => t.runs)
    const data = ledger(this.db, host)
    for (const task of data?.tasks ?? []) {
      for (const attempt of task.attempts) {
        if (attempt.retryKind !== 'transient') continue
        const prior = runs.find(r => r.runId === attempt.runId)
        assert.ok(prior?.outcome === 'failed' && store.teamAudit(attempt.ticketId, 'team_transient', prior.generation))
        prior.retryKind = 'transient'
      }
    }
    const raw = data && teamReport(data, store)
    const team = normalizeTeam(host, raw, runs)
    return { tickets, team, raw, costs: this.costs, receipt: data ? receipt(db, host.frozen) : null,
      retry: runs.filter(r => r.retryKind === 'transient').length, reworks: runs.filter(r => r.retryKind === 'rework').length }
  }

  async passed({ tickets, team }, protocol) {
    const { host, store } = this
    const all = tickets.flatMap(t => t.runs)
    assert.ok(all.every(r => r.model === pilot.worker.model && r.effort === pilot.worker.effort && r.modelSource &&
      r.effortSource && r.kind === pilot.worker.executor && r.finishedAt))
    const data = ledger(this.db, host)
    if (team) {
      assert.equal(protocol.report.state, data.state)
      if (team.state !== 'succeeded') return false
      const { integration } = team
      assert.ok(!team.stopReason && integration.status === 'passed' && integration.conflicts?.length === 0 &&
        integration.checks.length === 1 && integration.tasks.length === 2 && team.integrationMs !== null &&
        team.peakConcurrency >= 1 && team.peakConcurrency <= team.maxConcurrency)
      assert.deepEqual(integration.dependencyPaths, pilot.integration.dependencyPaths)
      const [check] = integration.checks
      assert.ok(check.command === pilot.integration.checks[0].command && check.id === 'combined' && check.status === 'passed' &&
        check.expectedExitCode === 0 && check.exitCode === 0 && check.outputHash)
      const attempts = data.tasks.flatMap(t => t.attempts)
      assert.equal(attempts.length, all.length)
      for (const task of data.tasks) {
        assert.equal(task.state, 'succeeded')
        for (const a of task.attempts) {
          const r = all.find(r => r.runId === a.runId && r.generation === a.generation)
          assert.equal(store.teamBinding(a.ticketId, a.generation), JSON.stringify(bindingFor(data, task, a)))
          assert.equal(a.reportId, r.reports.at(-1).reportId)
          assert.equal(a.retryKind, r.retryKind)
          if (a.retryKind !== 'transient') {
            assert.equal(a.evidenceDigest, r.evidenceDigest)
            assert.equal(a.gate0Passed, r.gate0Passed)
            assert.equal(a.productionAccepted, r.productionAccepted)
            assert.equal(a.reviewVerdict, r.reviewVerdict)
          }
        }
        const a = task.attempts.at(-1)
        assert.equal(store.teamAudit(a.ticketId, 'team_accepted', a.generation), acceptanceFor(a))
      }
    }
    const finals = team ? team.tasks.map(t => t.attempts.at(-1)) : [tickets[0].runs.at(-1)]
    for (const run of finals) {
      if (run.productionAccepted === false || run.gate0Passed === false || run.outcome === 'failed') return false
      assert.ok(run.gate0Passed && run.productionAccepted && run.reviewVerdict === 'passed' && run.crossFamily &&
        run.evidenceDigest && run.review.verifier && run.outcome === 'ready')
      const t = store.getTicket(run.ticketId)
      assert.ok(t.state === 'ready' && t.currentRunId === run.runId && t.generation === run.generation)
      assert.equal(store.latestReportView(t.id).reportId, run.reportId)
      const tree = await this.manager.evidence(t)
      const original = all.find(r => r.runId === run.runId)
      original.headAfter = run.headAfter = tree.head
      original.patchAfter = run.patchAfter = tree.fingerprint
      assert.equal(tree.head, run.head)
      assert.equal(tree.fingerprint, run.patchDigest)
      assert.ok(!tree.scope.violations.length && tree.antiCheat.status !== 'blocked')
      assert.deepEqual(tree.files.toSorted(), t.context.ownedPaths.toSorted())
      if (team) {
        const composed = team.integration.tasks.find(c => c.ticketId === t.id)
        assert.equal(composed.fingerprint, tree.fingerprint)
        assert.equal(composed.head, run.head)
      }
    }
    return true
  }
}

export function normalizeTeam(host, raw, runs = []) {
  const { frozen } = host
  if (!frozen) return null
  // Zero executions observed before a start is distinct from an unmeasured
  // integration. Keep unbound reservations in the original ledger/report.
  if (!raw) return { state: 'not_started', approval: frozen.approval, planDigest: frozen.planDigest, maxConcurrency: frozen.maxConcurrency,
    peakConcurrency: 0, serialFallbacks: 0, integrationMs: null, knownTokens: null, lateUsage: 0,
    integration: { status: 'unknown', conflicts: null }, tasks: frozen.tasks.map(({ taskKey }) =>
      ({ taskKey, state: 'not_started', attempts: [] })) }
  return { ...raw, integration: { ...raw.integration, conflicts: raw.integrationMs == null ? null : raw.integration.conflicts },
    tasks: raw.tasks.map(task => ({ ...task, attempts: task.attempts.flatMap(a => {
      const r = runs.find(r => r.runId === a.runId)
      return r ? [{ ...a, ...r, state: a.state }] : []
    }) })) }
}
