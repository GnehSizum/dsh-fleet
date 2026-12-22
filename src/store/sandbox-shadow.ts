import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Evidence } from '../app/evidence.ts'
import { evidenceViolations, matchesEvidence, matchesTree, publicCommands, readySource } from '../app/evidence-binding.ts'
import { canaryTarget } from '../app/sandbox-canary.ts'
import { summarizeVerification } from '../app/verification.ts'
import { bindingFor } from '../team/coordination.ts'
import { readTeam } from '../team/ledger.ts'
import { teamReport } from '../team/report.ts'
import { recordedTree } from '../team/snapshot.ts'
import { isStatic } from '../team/state.ts'
import { teamGate, type Proofs } from '../team/verification.ts'
import { runFilesystemCheck } from './canary.ts'
import type { TicketStore } from './db.ts'

// Trusted host inputs only. Never take a verdict, a canary payload or a version
// from the worker. The collector and Foreman must already have done their work.
type Input =
  | { stage: 'gate0'; evidence: Evidence }
  | { stage: 'teamGate'; teamId: string; taskKey: string; proofs: Proofs; maxReworks: number }
  | { stage: 'teamReport'; teamId: string }

const extra = z.enum(['worker_launch', 'current_worktree', 'host_commands', 'reviewer', 'network', 'credentials', 'nesting'])
interface Options {
  versions: ReadonlyMap<string, string> // independently pinned backend version per run
  required: z.infer<typeof extra>[]
  signal?: AbortSignal
  timeoutMs?: number
  journal?: DatabaseSync
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

interface Subject {
  ticketId: string | null
  generation: number | null
  runId: string | null
  reportId: string | null
  evidenceDigest: string | null
  runtime?: string
  proof?: Evidence
}

function hostGaps(store: TicketStore, db: DatabaseSync, subject: Subject) {
  const { ticketId, runId, generation, reportId, evidenceDigest, proof } = subject
  if (!ticketId || !runId || !generation || !reportId || !evidenceDigest) return ['host_binding_unproven']
  const host = db.prepare(`SELECT detail FROM audit WHERE ticket_id = ? AND generation = ?
    AND actor = 'host' AND action = 'gate0' ORDER BY id DESC LIMIT 1`).get(ticketId, generation)
  const receipt = host && JSON.parse(String(host.detail))
  const gaps: string[] = []
  if (!receipt || receipt.runId !== runId || receipt.reportId !== reportId || receipt.evidenceDigest !== evidenceDigest ||
      receipt.truncated !== false || receipt.isolation !== 'bwrap' || receipt.verificationLevel !== 'isolated') {
    gaps.push('host_binding_unproven')
  } else if (receipt.status !== 'passed' || !Number.isSafeInteger(receipt.executed) || receipt.executed <= 0) {
    gaps.push('host_checks_not_passed')
  }
  if (!proof) return gaps
  const ticket = store.getTicket(ticketId)!
  const commands = publicCommands(ticket)
  if (!matchesEvidence(proof, ticket, reportId, evidenceDigest) || proof.truncated ||
      !commands.length || commands.length !== proof.hostVerifiedTests.length ||
      proof.hostVerifiedTests.some((test, i) => test.command !== commands[i] || test.status !== 'completed' ||
        test.exitCode !== 0 || !test.outputHash || test.isolation !== 'bwrap' || test.verificationLevel !== 'isolated')) {
    gaps.push('isolated_checks_unproven')
  }
  const violations = evidenceViolations(proof)
  if (violations.scope || violations.checks || violations.antiCheat || violations.integrityMismatch) gaps.push('acceptance_failed')
  return gaps
}

// Read the original decision and the exact subjects for both branches under
// one SQLite snapshot. Never call readEvidence here (it can run commands).
function baseline(store: TicketStore, db: DatabaseSync, input: Input) {
  if (input.stage === 'gate0') {
    const e = input.evidence
    const ticket = store.getTicket(e.ticketId)
    const source = ticket && readySource(store, ticket)
    if (!source || source.runId !== e.runId || source.generation !== e.generation ||
        source.baseCommit !== e.baseCommit || source.view.reportId !== e.reportId) throw Error()
    const violations = evidenceViolations(e)
    const { gate0 } = summarizeVerification(e.gate0.reason !== 'disabled', e.hostVerifiedTests,
      source.view.report.tests, violations.antiCheat, e.hostVerifiedTests[0]?.isolation ?? e.gate0.isolation)
    if (!isDeepStrictEqual(gate0, e.gate0)) throw Error()
    const { ticketId, generation, runId, reportId, evidenceDigest } = e
    return { status: gate0.status, reasons: gate0.reason ? [gate0.reason] : [], gaps: [],
      subjects: [{ ticketId, generation, runId, reportId, evidenceDigest, proof: e }], snapshot: evidenceDigest }
  }

  const saved = readTeam(db, input.teamId)
  if (!saved) throw Error()
  const { team, revision } = saved
  const snapshot = [team.teamId, team.planDigest, revision]
  if (input.stage === 'teamReport') {
    const { production } = teamReport(team, store)
    const subjects = team.tasks.map(task => {
      const last = task.attempts.at(-1)
      return { ticketId: last?.ticketId ?? null, runId: last?.runId ?? null, generation: last?.generation ?? null,
        runtime: task.executor, reportId: last?.reportId ?? null, evidenceDigest: last?.evidenceDigest ?? null }
    })
    return { ...production, subjects, gaps: [], snapshot }
  }

  const task = team.tasks.find(task => task.taskKey === input.taskKey)
  const attempt = task?.attempts.at(-1)
  if (!isStatic(team) || !task || !attempt?.ticketId) throw Error()
  const ticket = store.getTicket(attempt.ticketId)
  if (!ticket) throw Error()
  // teamGate writes report/review fields into its attempt. Only mutate a copy.
  const copy = { ...attempt }
  // Foreman fills a newly claimed reservation just before calling teamGate.
  copy.runId ??= ticket.currentRunId ?? null
  copy.generation ??= ticket.generation
  const gate = teamGate(store, input.maxReworks, team, ticket, copy, input.proofs)
  const status = gate.failure ? 'failed' : gate.wait ? 'waiting' : gate.rework ? 'rework' : 'passed'
  const reason = gate.failure ?? gate.wait ?? (gate.rework ? 'changes_requested' : null)
  // A damaged review row must not turn its free-form verdict into trace text.
  const known = ['missing_evidence', 'verifier_failed', 'stale_report', 'stale_evidence', 'scope_violation',
    'anti_cheat_blocked', 'integrity_mismatch', 'gate0_failed', 'check_failed', 'unbound_review', 'review_identity',
    'review_not_accepted', 'changes_requested', 'insufficient_evidence', 'gate0', 'verifier']
  const gaps = copy.gate0Passed && team.verificationPolicy?.requireGate0 ? [] : ['gate0_unproven']
  const { ticketId, runId, generation, reportId, evidenceDigest } = copy
  const proof = runId ? input.proofs.get(runId) : undefined
  if (ticket.repo !== team.repo || ticket.baseCommit !== attempt.baseCommit ||
      store.teamBinding(ticket.id, ticket.generation) !== JSON.stringify(bindingFor(team, task, attempt))) {
    gaps.push('team_binding_unproven')
  }
  if (!proof || !matchesTree(proof, recordedTree(store, ticket.id))) gaps.push('tree_unproven')
  return { status, reasons: reason ? [known.includes(reason) ? reason : 'unknown_verdict'] : [], gaps,
    snapshot: [...snapshot, task.taskKey, input.maxReworks],
    subjects: [{ ticketId, runId, generation, reportId, evidenceDigest, runtime: task.executor, proof }] }
}

function inspect(store: TicketStore, db: DatabaseSync, subject: Subject, options: Options, now: number) {
  const { ticketId, generation, runId, runtime } = subject
  const binding = hash([ticketId, generation, runId, subject.reportId, subject.evidenceDigest])
  const ticket = ticketId && store.getTicket(ticketId)
  if (!ticket || !runId || !generation || ticket.currentRunId !== runId || ticket.generation !== generation ||
      (runtime && ticket.kind !== runtime) || !ticket.writeScope) return { binding, reason: 'binding_mismatch' }
  if (ticket.kind === 'ds' || ticket.kind === 'grok') return { binding, reason: ticket.kind + '_unsupported' }
  if (ticket.kind !== 'agy' && ticket.kind !== 'codex') return { binding, reason: 'runtime_unsupported' }
  if (process.platform !== 'linux' || process.arch !== 'x64') return { binding, reason: 'platform_unsupported' }
  const permissions = db.prepare('SELECT permissions FROM runs WHERE run_id = ?').get(runId)?.permissions
  const snapshot = permissions && JSON.parse(String(permissions))
  if (!snapshot || snapshot.writeScope !== ticket.writeScope ||
      (ticket.kind === 'codex' && snapshot.sandbox !== ticket.writeScope) ||
      (ticket.kind === 'agy' && (snapshot.sandbox !== 'tool-policy' || ticket.writeScope !== 'workspace-write'))) {
    return { binding, reason: 'permissions_mismatch' }
  }
  const expected = { ticketId: ticket.id, generation, runId, runtime: ticket.kind, fsMode: ticket.writeScope }
  const { policyDigest, configFingerprint } = canaryTarget(expected)
  const version = options.versions.get(runId) ?? null
  const check = runFilesystemCheck(store, expected, version, now)
  return { binding, policyDigest, configFingerprint, versionDigest: hash(version), runtime: expected.runtime,
    fsMode: expected.fsMode, status: check.status, reason: check.reason }
}

function difference(legacy: boolean, candidate: boolean) {
  return legacy === candidate ? 'same' : legacy ? 'legacy_only' : 'candidate_only'
}

// Opt-in, synchronous offline replay. A deadline discards late results, never
// interrupts the scheduler's connection or races a detached write against it.
export function observeSandbox(store: TicketStore, input: Input, options: Options) {
  const start = performance.now()
  const now = Date.now()
  const timeout = options.timeoutMs ?? 1000
  const stopped = () => options.signal?.aborted ? 'cancelled'
    : !Number.isFinite(timeout) || performance.now() - start >= timeout ? 'timeout' : null
  let legacy: ReturnType<typeof baseline> | undefined
  let runs: ReturnType<typeof inspect>[] = []
  let required: string[] = []
  const gaps = new Set<string>()
  let failure: string | null = null
  try {
    store.teamTransaction(db => {
      legacy = baseline(store, db, input)
      for (const gap of legacy.gaps) gaps.add(gap)
      required = [...new Set(z.array(extra).parse(options.required))].sort()
      for (const subject of legacy.subjects) {
        if (stopped()) break
        runs.push(inspect(store, db, subject, options, now))
        for (const gap of hostGaps(store, db, subject)) gaps.add(gap)
      }
    }, 'read')
    failure = stopped()
  } catch {
    failure = stopped() ?? 'unavailable'
  }
  if (failure) runs = []
  const total = legacy?.subjects.length ?? 0
  const verified = runs.filter(run => run.status === 'verified').length
  const legacyPassed = legacy?.status === 'passed' || legacy?.status === 'accepted'
  const reasons = [...new Set([
    ...(failure ? [failure] : []), ...(!total ? ['missing_subjects'] : []),
    ...runs.flatMap(run => run.reason ? [run.reason] : []), ...required.map(name => name + '_unsupported'),
  ])]
  // Compare the independent signal in both directions, then retain every
  // existing obligation for the proposed additive gate. Neither is authority.
  const sandboxPassed = total > 0 && verified === total && !reasons.length
  const candidatePassed = legacyPassed && sandboxPassed && !gaps.size
  const stage = z.enum(['gate0', 'teamGate', 'teamReport']).safeParse(input.stage).data ?? 'unknown'
  const comparison = {
    schemaVersion: 1, stage, snapshot: hash(legacy?.snapshot ?? null),
    legacy: { status: legacy?.status ?? 'unavailable', reasons: legacy?.reasons ?? [] },
    sandbox: { scope: 'synthetic-filesystem', passed: sandboxPassed, difference: difference(legacyPassed, sandboxPassed),
      required, reasons, verified, total, runs },
    candidate: { passed: candidatePassed, difference: difference(legacyPassed, candidatePassed),
      reasons: [...(!legacyPassed ? ['legacy_not_passed'] : []), ...gaps, ...reasons] },
  }
  const id = hash(comparison)
  const record = { id, ...comparison, observedAt: now, durationMs: Math.ceil(performance.now() - start) }
  const journal = options.journal
  if (!journal) return { record, storage: 'memory' as const }
  try {
    // Only a separate, private observation database. Never touch Fleet tables.
    if (journal.isTransaction || journal.prepare(`SELECT 1 FROM sqlite_schema
      WHERE name != 'sandbox_shadow' AND name NOT GLOB 'sqlite_*'`).get()) throw Error()
    journal.exec('CREATE TABLE IF NOT EXISTS sandbox_shadow (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT')
    const result = journal.prepare('INSERT INTO sandbox_shadow VALUES (?, ?) ON CONFLICT(id) DO NOTHING')
      .run(id, JSON.stringify(record))
    return { record, storage: result.changes ? 'saved' as const : 'duplicate' as const }
  } catch {
    return { record, storage: 'unavailable' as const }
  }
}
