import { sameCheckout, sameReport } from './identity.ts'
import type { HostTest, VerificationMode } from '../app/verification.ts'
import type { ReviewPolicy } from '../app/model-identity.ts'
import {
  checksHash, findingSignature, reviewSchema, reworkText, type AcceptanceCheck, type EvidenceBinding,
  type ReviewRequest, type ReviewSummary,
} from '../app/review.ts'
import { redact } from '../app/redact.ts'
import { grokEffortSchema, retryModelSchema, type RetryModel } from '../app/model-settings.ts'
import type { AnswerRequest, AppendInputRequest, RetryRequest } from '../app/requests.ts'
import {
  type Ticket, type AnswerResult, reviewMetadata, type ContinuationResult, type TicketInput,
  type RunIdentity, type EvidenceKey, type AuditEntry, type TeamBinding,
} from './types.ts'
import { RunStore, staleRun } from './runs.ts'

export {
  type TicketState, ticketStateFilters, defaultTicketLimit, maxTicketLimit, type TicketStage,
  type TicketQuery, type Ticket, type RunPermissions, frozenExpiry, type PathLease, type ExecutionRun,
  type PendingAttention, type AnswerResult, type ContinuationResult, type RunIdentity, type AuditEntry,
  type Fallback, type TeamBinding, type DeliveryInput, type ClaimedDelivery, type ResultReport,
} from './types.ts'
export { permanentDeliveryErrors } from './records.ts'

// Continuations and reviews reserve generations in the same transaction as the
// input or review receipt. RunStore owns claim, settlement and recovery.
export class TicketStore extends RunStore {
  answer(ticketId: string, { attentionId, requestId, answer }: AnswerRequest): AnswerResult {
    return this.write(() => {
      if (this.isTeamTicket(ticketId)) return { status: 409 }
      const replay = this.db.prepare('SELECT * FROM attention WHERE request_id = ?').get(requestId)
      if (replay) {
        if (replay.ticket_id !== ticketId || replay.attention_id !== attentionId || replay.answer !== answer) return { status: 409 }
        return { status: 200, result: { ticketId, attentionId, requestId, generation: Number(replay.generation) + 1 } }
      }

      const attention = this.db.prepare('SELECT * FROM attention WHERE ticket_id = ? AND attention_id = ?').get(ticketId, attentionId)
      if (!attention) return { status: 404 }
      const ticket = this.requireTicket(ticketId)
      if (ticket.state !== 'blocked' || attention.state !== 'pending' || ticket.currentRunId !== attention.run_id ||
          ticket.generation !== attention.generation || this.hasRunInWorktree(ticket)) return { status: 409 }

      const now = Date.now()
      const generation = ticket.generation + 1
      this.db.prepare("UPDATE attention SET state = 'answered', request_id = ?, answer = ?, answered_at = ? WHERE attention_id = ?")
        .run(requestId, answer, now, attentionId)
      this.db.prepare(`UPDATE tickets SET state = 'queued', generation = ?, current_run_id = NULL, attempts = 0, updated_at = ?
        WHERE id = ?`).run(generation, now, ticketId)
      this.withdrawDeliveries(ticketId)
      this.changedTickets.add(ticketId)
      this.insertAudit(ticketId, 'host', 'answer', JSON.stringify({ attentionId, requestId }))
      return { status: 200, result: { ticketId, attentionId, requestId, generation }, queued: this.requireTicket(ticketId) }
    })
  }

  answerForRun(runId: string): { question: string; answer: string } | undefined {
    // An answer starts the next generation. Only automatic attempts inherit it.
    return this.db.prepare(`SELECT question, answer FROM attention JOIN runs ON attention.ticket_id = runs.ticket_id
      WHERE runs.run_id = ? AND attention.state = 'answered' AND attention.generation < runs.generation
        AND NOT EXISTS (SELECT 1 FROM inputs WHERE inputs.ticket_id = runs.ticket_id
          AND inputs.generation > attention.generation AND inputs.generation <= runs.generation)
      ORDER BY attention.generation DESC LIMIT 1`).get(runId) as { question: string; answer: string } | undefined
  }

  retryTicket(ticketId: string, request: RetryRequest): ContinuationResult {
    return this.write(() => this.continueTicket(ticketId, request, 'retry', undefined, request.overrides))
  }

  appendInput(ticketId: string, request: AppendInputRequest): ContinuationResult {
    return this.write(() => this.continueTicket(ticketId, request, 'input', request.text))
  }

  private continueTicket(ticketId: string, request: RetryRequest, kind: TicketInput['kind'], text?: string,
    overrides?: RetryModel, teamRework?: TeamBinding): ContinuationResult {
    const { requestId } = request
    const ticket = this.getTicket(ticketId)
    if (!ticket) return { status: 404 }
    if (!teamRework && this.isTeamTicket(ticketId)) return { status: 409, code: 'static_team' }
    const retryModel = overrides ? JSON.stringify({ model: overrides.model, effort: overrides.effort }) : null
    const replay = this.db.prepare('SELECT ticket_id, generation, kind, text, retry_model FROM inputs WHERE request_id = ?').get(requestId)
    if (replay) {
      if (replay.ticket_id !== ticketId || replay.kind !== kind || replay.retry_model !== retryModel ||
          (kind === 'input' && replay.text !== text) ||
          (overrides && request.expectedGeneration !== Number(replay.generation) - 1)) return { status: 409 }
      return { status: 200, result: { ticketId, requestId, generation: Number(replay.generation) } }
    }

    if (staleRun(ticket, request) || this.db.prepare(
      'SELECT 1 FROM cancellations WHERE request_id = ? UNION ALL SELECT 1 FROM reviews WHERE request_id = ?'
    ).get(requestId, requestId)) {
      return { status: 409, currentGeneration: ticket.generation }
    }
    const allowed = kind === 'retry' ? ticket.state === 'failed'
      : ticket.state === 'waiting' || ticket.state === 'ready' || (ticket.state === 'blocked' && !this.pendingAttention(ticketId))
    if (!allowed || this.hasRunInWorktree(ticket)) return { status: 409 }

    const generation = ticket.generation + 1
    if (overrides) {
      if (!retryModelSchema.safeParse(overrides).success || request.expectedGeneration === undefined ||
          (ticket.kind === 'agy' && overrides.effort != null) ||
          (ticket.kind === 'grok' && overrides.effort != null && !grokEffortSchema.safeParse(overrides.effort).success)) {
        return { status: 409, code: 'invalid_retry_model' }
      }
      this.db.prepare('UPDATE tickets SET model = ?, effort = ?, model_kind = kind WHERE id = ?')
        .run(overrides.model?.trim() ?? null, overrides.effort ?? null, ticketId)
    }
    const attempts = kind === 'retry' ? 0 : ticket.attempts
    const now = Date.now()
    const content = text ?? this.latestReport(ticketId)?.summary ?? '未知原因'
    this.db.prepare(`INSERT INTO inputs (ticket_id, generation, request_id, kind, text, executor, attempts_before, created_at, retry_model)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(ticketId, generation, requestId, kind, content, ticket.kind, attempts, now, retryModel)
    this.db.prepare(`UPDATE tickets SET state = 'queued', generation = ?, current_run_id = NULL, attempts = ?, updated_at = ?
      WHERE id = ?`).run(generation, attempts, now, ticketId)
    this.withdrawDeliveries(ticketId)
    this.changedTickets.add(ticketId)
    this.insertAudit(ticketId, 'host', kind, JSON.stringify({ requestId, generation }))
    if (teamRework) this.insertAudit(ticketId, 'foreman', 'team_dispatch', JSON.stringify(teamRework))
    return { status: 200, result: { ticketId, requestId, generation }, queued: this.requireTicket(ticketId) }
  }

  continuationForTicket(ticket: Ticket): TicketInput | undefined {
    // Keep the continuation on automatic retries, handoffs and recovery. A later answer starts a new turn.
    return this.db.prepare(`SELECT kind, text, executor, attempts_before AS attemptsBefore FROM inputs
      WHERE ticket_id = ? AND generation <= ? AND generation > COALESCE((
        SELECT MAX(generation) FROM attention WHERE ticket_id = ? AND state = 'answered' AND generation < ?
      ), -1)
      ORDER BY generation DESC LIMIT 1`).get(ticket.id, ticket.generation, ticket.id, ticket.generation) as TicketInput | undefined
  }

  evidenceChecks({ ticketId, generation, runId, reportId, head }: EvidenceKey & { reportId: string }): AcceptanceCheck[] {
    const row = this.db.prepare(`SELECT checks FROM evidence_snapshots
      WHERE ticket_id = ? AND generation = ? AND run_id = ? AND report_id = ? AND head = ? AND version = 1`)
      .get(ticketId, generation, runId, reportId, head)
    return row ? JSON.parse(row.checks as string) : []
  }

  reworkChecks(ticketId: string, generation: number) {
    const previous = this.db.prepare(`SELECT run_id AS runId, CAST(report_id AS TEXT) AS reportId, head
      FROM reviews WHERE ticket_id = ? AND generation = ? AND rework = 1`).get(ticketId, generation - 1) as
      { runId: string; reportId: string; head: string } | undefined
    return previous && this.evidenceChecks({ ...previous, ticketId, generation: generation - 1 })
  }

  evidenceSnapshot({ ticketId, generation, runId, reportId, head }: EvidenceKey & { reportId: string }, checks?: AcceptanceCheck[],
    onReuse?: () => void) {
    const snapshotVersion = 1
    const key = [ticketId, generation, runId, reportId, head, snapshotVersion]
    return this.write(() => {
      const row = this.db.prepare(`SELECT audit, checks FROM evidence_snapshots
        WHERE ticket_id = ? AND generation = ? AND run_id = ? AND report_id = ? AND head = ? AND version = ?`).get(...key)
      if (row) {
        if (checks && row.checks !== JSON.stringify(checks)) {
          this.db.prepare(`UPDATE evidence_snapshots SET checks = ?
            WHERE ticket_id = ? AND generation = ? AND run_id = ? AND report_id = ? AND head = ? AND version = ?`)
            .run(JSON.stringify(checks), ...key)
        }
        onReuse?.()
        return { snapshotVersion, audit: JSON.parse(row.audit as string) as AuditEntry[] }
      }
      // Launch declarations must not enter or displace evidence in the frozen audit window.
      const audit = this.listAudit(ticketId, 20, 'evidence').map(({ actor, action, detail, createdAt }) => ({
        actor: redact(actor).slice(0, 80), action: redact(action).slice(0, 80), detail: redact(detail).slice(0, 300), createdAt,
      }))
      this.db.prepare(`INSERT INTO evidence_snapshots (ticket_id, generation, run_id, report_id, head, version, audit, checks)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...key, JSON.stringify(audit), JSON.stringify(checks ?? []))
      return { snapshotVersion, audit }
    })
  }

  verifiedTests({ ticketId, generation, runId, head }: EvidenceKey, commandsHash: string): HostTest[] | undefined {
    const row = this.db.prepare(`SELECT tests FROM verification_results WHERE ticket_id = ? AND generation = ?
      AND run_id = ? AND head = ? AND commands_hash = ?`).get(ticketId, generation, runId, head, commandsHash)
    if (row) return JSON.parse(row.tests as string)
  }

  saveVerifiedTests(key: EvidenceKey, commandsHash: string, tests: HostTest[]) {
    this.db.prepare(`INSERT OR IGNORE INTO verification_results (ticket_id, generation, run_id, head, commands_hash, tests)
      VALUES (?, ?, ?, ?, ?, ?)`).run(key.ticketId, key.generation, key.runId, key.head, commandsHash, JSON.stringify(tests))
    return this.verifiedTests(key, commandsHash)!
  }

  // Report views show the last host measurement. A review can only refer to
  // the exact evidence it accepted, even after the deployment policy changes.
  verificationInfo(ticketId: string, reportId: string, digest?: string): VerificationMode | undefined {
    return this.db.prepare(`SELECT json_extract(detail, '$.isolation') AS isolation,
        json_extract(detail, '$.verificationLevel') AS verificationLevel
      FROM audit WHERE ticket_id = ? AND actor = 'host' AND action = 'gate0' AND json_valid(detail)
        AND json_extract(detail, '$.reportId') = ? AND (? IS NULL OR json_extract(detail, '$.evidenceDigest') = ?)
      ORDER BY id DESC LIMIT 1`).get(ticketId, reportId, digest ?? null, digest ?? null) as VerificationMode | undefined
  }

  latestReview(ticketId: string, runId?: string) {
    const row = this.db.prepare(`SELECT generation, verdict, summary, findings, reviewer, degraded, models, created_at AS createdAt,
      run_id AS runId, CAST(report_id AS TEXT) AS reportId, base_commit AS baseCommit, head, evidence_digest AS evidenceDigest
      FROM reviews WHERE ticket_id = ? AND (? IS NULL OR run_id = ?) ORDER BY id DESC LIMIT 1`)
      .get(ticketId, runId ?? null, runId ?? null) as
      (Pick<ReviewSummary, 'generation' | 'verdict' | 'summary'> & EvidenceBinding & {
        degraded: number; models: string | null
        runId: string; reportId: string; findings: string; reviewer: string | null; createdAt: number
      }) | undefined
    if (!row) return null
    const findings: ReviewRequest['findings'] = JSON.parse(row.findings)
    return { ...row, ...reviewMetadata(row), ...this.verificationInfo(ticketId, row.reportId, row.evidenceDigest),
      findings, findingsCount: findings.length }
  }

  // A manual review or a replay cannot stand in for a completed read-only verifier activation.
  teamReview(ticketId: string, runId: string) {
    const row = this.db.prepare(`SELECT r.request_id AS requestId, r.verify_request AS options, r.patch_digest AS patchDigest,
        e.target AS model FROM reviews r JOIN cost_events e ON e.run_id = r.run_id AND e.request_id = r.request_id
        AND e.event_id = r.reviewer AND e.stage = 'verifier' AND e.failed = 0 AND e.replay = 0
      WHERE r.ticket_id = ? AND r.run_id = ? AND r.verify_request IS NOT NULL
        AND (SELECT count(*) FROM reviews WHERE ticket_id = r.ticket_id AND run_id = r.run_id) = 1`)
      .get(ticketId, runId) as
      { requestId: string; options: string; patchDigest: string; model: string } | undefined
    if (!row) return
    const review = this.latestReview(ticketId, runId)
    if (!review) return
    return { ...review, ...row, requested: JSON.parse(row.options)[0] === true }
  }

  matchesRework(ticket: Ticket, requestId: string) {
    const { id, generation, kind } = ticket
    const input = this.db.prepare(`SELECT text FROM inputs WHERE ticket_id = ? AND generation = ? AND kind = 'input'
      AND request_id = ? AND executor = ? AND attempts_before = ? AND retry_model IS NULL`)
      .get(id, generation, requestId, kind, generation - 1)
    const prior = this.db.prepare(`SELECT run_id FROM reviews WHERE ticket_id = ? AND generation = ? AND rework = 1`)
      .get(id, generation - 1)
    if (!input || !prior) return false
    const review = this.teamReview(id, String(prior.run_id))
    if (!review?.requested || review.verdict !== 'changes_requested') return false
    return input.text === reworkText(review, this.reworkChecks(id, generation))
  }

  // Only Foreman can consume a static review, after budget and concurrency admission.
  queueTeamRework(ticket: Ticket, reviewRequestId: string, binding: TeamBinding, maxReworks: number) {
    return this.write(() => {
      const { id, generation, currentRunId } = ticket
      if (!currentRunId || generation > Math.min(2, maxReworks) || ticket.state !== 'ready' ||
          !this.gatedTeam(id) || this.teamBinding(id, generation + 1) || binding.previous?.runId !== currentRunId ||
          binding.previous.reason !== 'rework' || binding.previous.reviewRequestId !== reviewRequestId) return
      const review = this.teamReview(id, currentRunId)
      if (!review?.requested || review.verdict !== 'changes_requested' || review.requestId !== reviewRequestId ||
          review.generation !== generation || review.reportId !== this.latestReportView(id)?.reportId ||
          review.evidenceDigest !== binding.previous.evidenceDigest || review.degraded || !review.models?.crossFamily) return
      const last = this.db.prepare(`SELECT findings, patch_digest FROM reviews
        WHERE ticket_id = ? AND rework = 1 ORDER BY id DESC LIMIT 1`).get(id)
      if (last && (last.patch_digest === review.patchDigest ||
          findingSignature(JSON.parse(String(last.findings))) === findingSignature(review.findings))) return
      const checks = this.evidenceChecks({ ticketId: id, generation, runId: currentRunId, reportId: review.reportId, head: review.head })
      const request = { requestId: binding.requestId, expectedGeneration: generation, expectedRunId: currentRunId }
      const result = this.continueTicket(id, request, 'input', reworkText(review, checks), undefined, binding)
      if (result.status !== 200 || !result.queued) return
      this.db.prepare('UPDATE reviews SET rework = 1 WHERE request_id = ?').run(reviewRequestId)
      return result.queued
    })
  }

  reviewBinding(ticketId: string, requestId: string) {
    return this.db.prepare(`SELECT generation, run_id AS runId, evidence_digest AS evidenceDigest, rework
      FROM reviews WHERE ticket_id = ? AND request_id = ?`).get(ticketId, requestId) as
      (RunIdentity & { evidenceDigest: string; rework: number }) | undefined
  }

  replayVerify(ticketId: string, requestId: string, verifyRequest: string) {
    const row = this.db.prepare(`SELECT ticket_id, verify_request, rework, generation, verdict, summary, findings, degraded, models,
      reviewer, evidence_digest AS evidenceDigest, run_id AS runId, CAST(report_id AS TEXT) AS reportId
      FROM reviews WHERE request_id = ?`).get(requestId)
    if (!row) return
    if (row.ticket_id !== ticketId || row.verify_request !== verifyRequest) {
      return { status: 409 as const, error: 'requestId 已被其他请求使用' }
    }
    const { generation, runId, reportId, evidenceDigest, reviewer, verdict, summary, findings, rework } = row
    const metadata = { ...reviewMetadata({ verdict, degraded: row.degraded, models: row.models }),
      ...this.verificationInfo(ticketId, String(reportId), String(evidenceDigest)) }
    return { status: 200 as const, result: { ticketId, requestId, generation: Number(generation) + Number(rework), ...metadata },
      review: { generation, runId, reportId, evidenceDigest, reviewer, verdict, summary, ...metadata,
        findings: JSON.parse(String(findings)), rework: !!rework } }
  }

  replayReview(request: ReviewRequest, reviewer: string): ContinuationResult | undefined {
    const { ticketId, requestId, expectedGeneration, expectedRunId, expectedReportId, expectedEvidenceDigest } = request
    const row = this.db.prepare('SELECT * FROM reviews WHERE request_id = ?').get(requestId)
    if (!row) return
    if (row.ticket_id !== ticketId || row.generation !== expectedGeneration || row.run_id !== expectedRunId ||
        String(row.report_id) !== expectedReportId || (expectedEvidenceDigest && row.evidence_digest !== expectedEvidenceDigest) ||
        row.reviewer !== redact(reviewer) || row.verdict !== request.verdict || row.summary !== request.summary ||
        row.findings !== JSON.stringify(request.findings) || !!row.rework !== !!request.rework) return { status: 409 }
    return { status: 200, result: { ticketId, requestId, generation: expectedGeneration + Number(row.rework),
      ...reviewMetadata({ verdict: row.verdict, degraded: row.degraded, models: row.models }),
      ...this.verificationInfo(ticketId, expectedReportId, String(row.evidence_digest)) } }
  }

  recordReview(input: ReviewRequest, reviewer: string, binding: EvidenceBinding & { patchDigest: string; checksHash?: string }, snapshot: Ticket,
    maxReworks = 2, verifyRequest?: string, policy?: ReviewPolicy): ContinuationResult {
    const request = reviewSchema.parse(input)
    return this.write(() => {
      const replay = this.replayReview(request, reviewer)
      if (replay) return replay
      const { ticketId, requestId, expectedGeneration, expectedRunId, expectedReportId, verdict, summary, findings, rework } = request
      if (rework && this.isTeamTicket(ticketId)) return { status: 409, code: 'static_team' }
      const degradation = policy?.degradation
      if (verdict === 'passed' && !policy?.models.crossFamily && !degradation) return { status: 409, code: 'cross_family_required' }
      if (degradation && (!degradation.reason.trim() || !degradation.scope.trim() || verdict !== 'passed')) {
        return { status: 409, code: 'invalid_review_degradation' }
      }
      const ticket = this.getTicket(ticketId)
      if (!ticket) return { status: 404 }
      const view = this.latestReportView(ticketId)
      if (ticket.state !== 'ready' || staleRun(ticket, request) || !view || view.report.state !== 'ready' ||
          !sameReport(view, { runId: expectedRunId, generation: expectedGeneration }, expectedReportId) ||
          ticket.baseCommit !== binding.baseCommit || !sameCheckout(ticket, snapshot) ||
          (request.expectedEvidenceDigest && request.expectedEvidenceDigest !== binding.evidenceDigest) ||
          this.db.prepare('SELECT 1 FROM inputs WHERE request_id = ? UNION ALL SELECT 1 FROM cancellations WHERE request_id = ?')
            .get(requestId, requestId)) return { status: 409 }

      const checks = this.evidenceChecks({ ticketId, generation: expectedGeneration, runId: expectedRunId,
        reportId: expectedReportId, head: binding.head })
      if (binding.checksHash !== undefined && binding.checksHash !== checksHash(checks)) return { status: 409 }
      if (rework) {
        const previous = this.db.prepare(`SELECT findings, patch_digest FROM reviews
          WHERE ticket_id = ? AND rework = 1 ORDER BY id DESC LIMIT 2`).all(ticketId)
        if (previous.length >= Math.min(2, maxReworks)) {
          return { status: 409, code: 'rework_limit', error: '已达返工上限，请人工处理' }
        }
        const last = previous[0]
        if (last && (last.patch_digest === binding.patchDigest ||
            findingSignature(JSON.parse(String(last.findings))) === findingSignature(findings))) {
          return { status: 409, code: 'rework_no_progress', error: '补丁未变化或发现重复，请人工处理' }
        }
      }
      const result = rework
        ? this.continueTicket(ticketId, request, 'input', reworkText(request, checks))
        : { status: 200 as const, result: { ticketId, requestId, generation: expectedGeneration } }
      if (result.status !== 200) return result
      const models = policy ? JSON.stringify(policy.models) : null
      this.db.prepare(`INSERT INTO reviews (ticket_id, generation, run_id, report_id, base_commit, head,
        verdict, summary, findings, reviewer, created_at, evidence_digest, request_id, rework, patch_digest, verify_request, degraded, models)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ticketId, expectedGeneration, expectedRunId, expectedReportId, binding.baseCommit, binding.head,
          verdict, summary, JSON.stringify(findings), redact(reviewer), Date.now(), binding.evidenceDigest, requestId, Number(!!rework),
          binding.patchDigest, verifyRequest ?? null, Number(!!degradation), models)
      if (this.teamBinding(ticketId)) this.changedTickets.add(ticketId)
      if (degradation) this.insertAudit(ticketId, 'host', 'review_degraded', JSON.stringify({
        requestId, runId: expectedRunId, ...degradation, ...policy.models,
      }))
      return { ...result, result: { ...result.result, ...reviewMetadata({ verdict, degraded: !!degradation, models }),
        ...this.verificationInfo(ticketId, expectedReportId, binding.evidenceDigest) } }
    })
  }
}
