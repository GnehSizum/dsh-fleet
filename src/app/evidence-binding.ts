import { createHash } from 'node:crypto'
import type { RunIdentity, Ticket, TicketStore } from '../store/db.ts'
import { ownsRun, sameReport, sameRun } from '../store/identity.ts'
import type { ReportView } from '../store/types.ts'
import { patchViolations, samePatch, type PatchEvidence } from '../worktree/evidence.ts'
import type { ModelIdentity } from './model-identity.ts'
import type { AcceptanceCheck, EvidenceBinding } from './review.ts'
import { summarizeChecks, summarizeVerification, type HostTest } from './verification.ts'

type ReportIdentity = RunIdentity & { reportId: string }
type Proof = ReportIdentity & EvidenceBinding & { patchDigest: string }

export function readySource(store: TicketStore, ticket: Ticket) {
  const { id: ticketId, generation, currentRunId: runId, baseCommit } = ticket
  const view = store.latestReportView(ticketId)
  const run = runId && store.getRun(runId)
  if (ticket.state !== 'ready' || !runId || !baseCommit || !run || !ownsRun(ticket, run) ||
      run.finishedAt === null || !view || !sameRun(view, { runId, generation }) || view.report.state !== 'ready') return
  return { ticketId, generation, runId, baseCommit, run, view }
}

export function matchesEvidence(proof: Proof & { ticketId: string }, ticket: Ticket, reportId: string, digest?: string) {
  return ownsRun(ticket, proof) && ticket.currentRunId === proof.runId && proof.reportId === reportId &&
    ticket.baseCommit === proof.baseCommit && digest === proof.evidenceDigest
}

export function matchesTree(proof: Pick<Proof, 'baseCommit' | 'head' | 'patchDigest'>,
  tree: { baseCommit: string; head: string; fingerprint: string } | null) {
  return tree?.baseCommit === proof.baseCommit && samePatch({ head: proof.head, fingerprint: proof.patchDigest }, tree)
}

export function matchesReview(review: Proof, proof: Proof) {
  return sameReport(review, proof, proof.reportId) && review.evidenceDigest === proof.evidenceDigest &&
    matchesTree(review, { baseCommit: proof.baseCommit, head: proof.head, fingerprint: proof.patchDigest })
}

type GateEvidence = Pick<PatchEvidence, 'scope' | 'antiCheat'> & {
  checksSummary: ReturnType<typeof summarizeChecks>['checksSummary']
  gate0: ReturnType<typeof summarizeVerification>['gate0']
  integrityMismatch: boolean
}

export function evidenceViolations(evidence: GateEvidence) {
  const { checksSummary, gate0, integrityMismatch } = evidence
  return { ...patchViolations(evidence), checks: !!(checksSummary.failed || checksSummary.rejected),
    gate0: gate0.status === 'failed', integrityMismatch }
}

export function publicCommands(ticket: Pick<Ticket, 'context'>) {
  return [...new Set(ticket.context?.commands?.map(command => command.replace(/ +/g, ' ')))]
}

type Source = NonNullable<ReturnType<typeof readySource>>

// Property order is part of the v1 evidence digest, including in offline M5 audits.
export function evidenceIdentity({ ticketId, generation, runId, baseCommit, view }: Source, head: string) {
  return { ticketId, generation, runId, reportId: view.reportId, baseCommit, head }
}

interface EvidenceInput {
  identity: ReturnType<typeof evidenceIdentity>
  ticket: Ticket
  report: ReportView['report']
  tree: PatchEvidence
  snapshot: ReturnType<TicketStore['evidenceSnapshot']>
  enabled: boolean
  hostTests: HostTest[]
  publicCount: number
  checks: AcceptanceCheck[]
  checksHash: string
  builder: ModelIdentity
}

// Both live collection and cache-only reconstruction use the original inputs
// in this order. Hidden checks are outside the worker's reporting contract.
export function bindEvidence({ identity, ticket, report, tree, snapshot, enabled, hostTests, publicCount,
  checks, checksHash, builder }: EvidenceInput) {
  const { fingerprint, scope, antiCheat } = tree
  const verification = summarizeVerification(enabled, hostTests.slice(0, publicCount), report.tests,
    patchViolations(tree).antiCheat, hostTests[0]?.isolation)
  const acceptance = { checksHash, ...summarizeChecks(checks, hostTests) }
  const evidenceDigest = createHash('sha256').update(JSON.stringify([
    identity, fingerprint, ticket.brief, ticket.context, report, snapshot, scope, verification, acceptance, antiCheat, builder,
  ])).digest('hex')
  return { verification, acceptance, evidenceDigest }
}
