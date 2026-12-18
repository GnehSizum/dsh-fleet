import { isDeepStrictEqual } from 'node:util'
import type { Evidence } from '../app/evidence.ts'
import { evidenceViolations, matchesEvidence, matchesReview, publicCommands } from '../app/evidence-binding.ts'
import { compareModels, modelIdentity } from '../app/model-identity.ts'
import { checksHash, type AcceptanceCheck } from '../app/review.ts'
import { verifierPrefix } from '../app/verifier.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import type { Attempt, StaticTeam } from './state.ts'

export type Proofs = Map<string, Evidence | undefined>

// A gated rework inherits hidden checks without putting them in the worker prompt.
export function boundChecks(store: TicketStore, ticketId: string, generation: number,
  saved: AcceptanceCheck[], requested?: AcceptanceCheck[]) {
  if (!store.gatedTeam(ticketId)) return requested ?? saved
  if (generation > 1 && !saved.length) saved = store.reworkChecks(ticketId, generation) ?? []
  if (!saved.length) return requested ?? saved
  if (requested?.length && checksHash(requested) !== checksHash(saved)) throw new Error('团队验收检查已绑定')
  return saved
}

export function recordTeamEvidence(store: TicketStore, ticket: Ticket, digest?: string) {
  if (ticket.state === 'ready' && store.gatedTeam(ticket.id) &&
      store.getTicket(ticket.id)?.currentRunId === ticket.currentRunId) {
    store.appendAudit(ticket.id, 'foreman', 'team_evidence', digest ?? 'unavailable')
  }
}

export function teamReviewContext(store: TicketStore, ticketId: string, runId: string, cleanup: AbortSignal) {
  if (!store.gatedTeam(ticketId)) return
  return {
    reject() {
      if (cleanup.aborted || store.getTicket(ticketId)?.currentRunId !== runId) return
      store.appendAudit(ticketId, 'foreman', 'team_verifier_failed', runId)
      store.changes.publish(ticketId)
    },
  }
}

// Foreman calls this inside its team transaction, after the asynchronous
// cache-only evidence read. Recheck all receipts against that same transaction.
export function teamGate(store: TicketStore, maxReworks: number, team: StaticTeam,
  ticket: Ticket, attempt: Attempt, proofs: Proofs) {
  const policy = team.verificationPolicy
  if (!policy?.requireGate0 && !policy?.requireVerifier) return {}
  const { id, generation, currentRunId: runId } = ticket
  if (!runId || ticket.state !== 'ready') return { failure: 'missing_evidence' }
  if (policy.requireVerifier && store.teamAudit(id, 'team_verifier_failed', generation)) {
    return { failure: 'verifier_failed' }
  }
  const view = store.latestReportView(id)!
  if (attempt.reportId && attempt.reportId !== view.reportId) return { failure: 'stale_report' }
  attempt.reportId = view.reportId
  if (!proofs.has(runId)) {
    const verifier = policy.requireVerifier && (!policy.requireGate0 || attempt.gate0Passed)
    return { wait: verifier ? 'verifier' as const : 'gate0' as const }
  }
  const evidence = proofs.get(runId)
  if (!evidence || !matchesEvidence(evidence, ticket, view.reportId, store.teamAudit(id, 'team_evidence', generation))) {
    return { failure: 'stale_evidence' }
  }
  attempt.evidenceDigest = evidence.evidenceDigest
  const violations = evidenceViolations(evidence)
  if (violations.scope) return { failure: 'scope_violation' }
  if (violations.antiCheat) return { failure: 'anti_cheat_blocked' }
  if (violations.integrityMismatch) return { failure: 'integrity_mismatch' }
  const { gate0, hostVerifiedTests, checksSummary, acceptanceChecks } = evidence
  const commands = publicCommands(ticket)
  attempt.gate0Passed = gate0.status === 'passed' && gate0.executed > 0 && gate0.executed === commands.length &&
    hostVerifiedTests.length === commands.length && hostVerifiedTests.every((t, i) =>
      t.command === commands[i] && t.status === 'completed' && t.exitCode === 0 && !!t.outputHash)
  if ((policy.requireGate0 || ticket.context?.commands?.length) && !attempt.gate0Passed) return { failure: 'gate0_failed' }
  if (violations.checks || checksSummary.passed !== acceptanceChecks.length ||
      acceptanceChecks.some(c => c.status !== 'passed' || !c.outputHash)) return { failure: 'check_failed' }
  if (!policy.requireVerifier) return {}
  if (!store.latestReview(id, runId)) return { wait: 'verifier' as const }
  const review = store.teamReview(id, runId)
  if (!review?.reviewer?.startsWith(verifierPrefix) || !matchesReview(review, evidence)) return { failure: 'unbound_review' }
  attempt.reviewRequestId = review.requestId
  attempt.reviewVerdict = review.verdict
  attempt.productionAccepted = false
  const verifier = modelIdentity(review.models?.verifier?.provider, review.model)
  const models = compareModels(evidence.builder, verifier)
  if (!models.crossFamily || !isDeepStrictEqual(models, review.models) || review.degraded) return { failure: 'review_identity' }
  if (review.verdict === 'passed' && review.productionAccepted) {
    attempt.productionAccepted = true
    return {}
  }
  if (review.verdict === 'changes_requested' && review.requested &&
      generation <= Math.min(policy.maxReworks, maxReworks)) return { rework: true }
  return { failure: review.verdict === 'passed' ? 'review_not_accepted' : review.verdict }
}
