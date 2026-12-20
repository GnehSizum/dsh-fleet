import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { agyDisabled, builtInModels, type DeploymentConfig } from '../deployment.ts'
import { sumTokens, tokens } from '../store/cost.ts'
import type { TicketStore, ContinuationResult, Ticket } from '../store/db.ts'
import { sameRun } from '../store/identity.ts'
import { teamReviewContext } from '../team/verification.ts'
import { agentIdentity, modelIdentity, checkReviewModels, compareModels, type ModelIdentity, type ReviewPolicy } from './model-identity.ts'
import { checksHash, reviewSchema, type AcceptanceCheck, type ReviewRequest, type VerifyRequest } from './review.ts'
import { isFleetRoot } from './tools.ts'
import { runAgyVerifier } from './verifier-agy.ts'
import { runCodexVerifier } from './verifier-codex.ts'
import { runVerifier, selectVerifier, scopeTier, verifierPayload } from './verifier.ts'
import { evidenceViolations } from './evidence-binding.ts'
import { evidenceFilePage, evidenceFileSummary, splitEvidencePatch } from './evidence-files.ts'
import type { Evidence, EvidenceCollector } from './evidence.ts'
import type { RuntimeOperations } from './runtime-operations.ts'

const truncatedEvidence = { status: 409, code: 'evidence_truncated', error: '补丁截断或含二进制差异，请拆分或补齐完整证据后重审' } as const

interface ActiveVerifier {
  runId: string
  requestId: string
  steps: Map<number, ReturnType<typeof tokens>>
  identity?: ModelIdentity
}

type ScheduleInput = (event: 'input', continuation: ContinuationResult) =>
  Exclude<ContinuationResult, { status: 200 }> | { status: 200; result: Extract<ContinuationResult, { status: 200 }>['result'] }

export class RuntimeReview {
  private readonly seenEvidence = new Map<string, string | null>()
  private readonly pendingReviews = new Map<string, ReturnType<RuntimeReview['verifyOnce']>>()
  private readonly pendingManualReviews = new Map<string, ReturnType<RuntimeReview['recordReview']>>()
  readonly activeVerifiers = new Map<string, ActiveVerifier>()
  verifierHook = false

  constructor(private readonly ctx: Context, private readonly store: TicketStore, private readonly collector: EvidenceCollector,
    private readonly reviewConfig: DeploymentConfig['review'], private readonly agyEnabled: boolean, private readonly cleanup: AbortSignal,
    private readonly scopedTicket: RuntimeOperations['scopedTicket'], private readonly scheduleContinuation: ScheduleInput,
    private readonly codexModel?: string, private readonly agy?: DeploymentConfig['agy']) {}

  async evidence(ticketId: string, session?: string, signal?: AbortSignal, reviewer = session, runTests = true,
    checks: AcceptanceCheck[] = []) {
    const ticket = this.scopedTicket(ticketId, session)
    if (!ticket) return { status: 404 as const, error: '工单不存在' }
    const evidence = await this.collector.readEvidence(ticket, signal, runTests ? checks : undefined)
    if (evidence.status !== 200) return evidence
    const { patchDigest: _, ...result } = evidence
    if (reviewer) {
      // A digest may be omitted only if the caller saw a single unambiguous snapshot.
      const key = JSON.stringify([reviewer, ticketId, result.reportId])
      const previous = this.seenEvidence.get(key)
      this.seenEvidence.set(key, previous === undefined || previous === result.evidenceDigest ? result.evidenceDigest : null)
      if (this.seenEvidence.size > 256) this.seenEvidence.delete(this.seenEvidence.keys().next().value!)
    }
    return result
  }

  async evidenceFile(input: { ticketId: string; path?: string; offset?: number; limit?: number; expectedEvidenceDigest?: string },
    session?: string, signal?: AbortSignal) {
    const ticket = this.scopedTicket(input.ticketId, session)
    if (!ticket) return { status: 404 as const, error: '工单不存在' }
    const fullPatch: { value?: string } = {}
    const evidence = await this.collector.collectEvidence(ticket, signal, undefined, undefined, fullPatch)
    if (evidence.status !== 200) return evidence
    if (input.expectedEvidenceDigest !== undefined && evidence.evidenceDigest !== input.expectedEvidenceDigest) {
      return { status: 409 as const, code: 'evidence_stale' as const, error: '证据已变化，请重新取证后再读取文件' }
    }
    const files = splitEvidencePatch(fullPatch.value ?? '', evidence.files)
    const base = { status: 200 as const, ticketId: evidence.ticketId, generation: evidence.generation, runId: evidence.runId,
      reportId: evidence.reportId, baseCommit: evidence.baseCommit, head: evidence.head, evidenceDigest: evidence.evidenceDigest }
    if (input.path === undefined) {
      return { ...base, files: files.map(evidenceFileSummary), hint: '传入 path 与 offset/limit 读取单文件补丁的逐行分页；只读，不执行宿主命令。' }
    }
    const file = files.find(item => item.path === input.path)
    if (!file) return { ...base, status: 404 as const, code: 'evidence_file_not_found' as const, error: '证据中没有该文件' }
    const offset = input.offset ?? 0
    const limit = input.limit ?? 400
    if (offset > file.content.split('\n').length) return { status: 416 as const, code: 'evidence_offset_out_of_range' as const, error: 'offset 超出文件补丁行数' }
    return { ...base, ...evidenceFileSummary(file), ...evidenceFilePage(file.content, offset, limit) }
  }

  private markReplay(runId: string, requestId: string, stage: 'verifier' | 'review') {
    this.store.recordCost({ runId, requestId, stage, eventId: 'replay:' + requestId,
      startedAt: Date.now(), durationMs: 0, failed: false, replay: true })
  }

  private async reuseReview(ticket: Ticket, requestId: string, stage: 'verifier' | 'review', passed: boolean, signal?: AbortSignal) {
    const stale = { status: 409, error: '证据已变化，请重新取证并独立审查' } as const
    const binding = this.store.reviewBinding(ticket.id, requestId)
    if (!binding) return stale
    // A queued rework receipt acknowledges a past side effect. It cannot approve the successor generation.
    if (!(binding.rework && ticket.generation > binding.generation)) {
      if (!sameRun({ generation: ticket.generation, runId: ticket.currentRunId ?? null }, binding)) return stale
      // Recompute the digest from fresh HEAD/fingerprint and cached tests only. Never bill a replay again.
      const current = await this.collector.collectEvidence(ticket, signal)
      if (current.status !== 200 || current.evidenceDigest !== binding.evidenceDigest) return stale
      if (passed && current.truncated) return truncatedEvidence
    }
    this.markReplay(binding.runId, requestId, stage)
  }

  async verify(input: VerifyRequest, parent: Agent, signal: AbortSignal) {
    const { ticketId, requestId = randomUUID(), rework, timeoutMs } = input
    if (!isFleetRoot(parent)) return { status: 403, error: '仅根会话可验收' }
    if (!this.reviewConfig.enabled) return { status: 403, code: 'disabled', error: '独立验收已禁用' }
    if (timeoutMs !== undefined && timeoutMs > this.reviewConfig.timeoutMs) {
      return { status: 400, error: 'timeoutMs 超过 review.timeoutMs' }
    }
    const ticket = this.scopedTicket(ticketId, parent.id)
    if (!ticket) return { status: 404, error: '工单不存在' }
    // Look up the original request before checking ready: its rework may already be running.
    const options = JSON.stringify(input.checks?.length ? [rework, timeoutMs, checksHash(input.checks)] : [rework, timeoutMs])
    const replay = this.store.replayVerify(ticketId, requestId, options)
    if (replay) {
      if (replay.status === 200) {
        const failure = await this.reuseReview(ticket, requestId, 'verifier', replay.review.verdict === 'passed', signal)
        if (failure) return failure
      }
      return replay
    }
    if (rework && ticket.kind === 'agy' && !this.agyEnabled) return agyDisabled
    const key = JSON.stringify([ticketId, requestId, options])
    const pending = this.pendingReviews.get(key)
    if (pending) {
      const result = await pending
      if (result.status === 200 && ticket.currentRunId) this.markReplay(ticket.currentRunId, requestId, 'verifier')
      return result
    }
    const active = AbortSignal.any([signal, this.cleanup])
    const task = this.verifyOnce(ticket, parent, input, requestId, options, active)
      .finally(() => this.pendingReviews.delete(key))
    this.pendingReviews.set(key, task)
    return task
  }

  private async verifyOnce(ticket: Ticket, parent: Agent, input: VerifyRequest, requestId: string, options: string, signal: AbortSignal) {
    const evidence = await this.collector.readEvidence(ticket, signal, input.checks ?? [], requestId)
    if (evidence.status !== 200) return evidence
    const team = teamReviewContext(this.store, ticket.id, evidence.runId, this.cleanup)
    const route = selectVerifier(this.reviewConfig.backend, evidence.builder, this.agyEnabled)
    const agyModel = this.agy?.model ?? builtInModels.agy
    const audit = { requestedModel: modelIdentity('agy', agyModel).model, observedModel: null as string | null,
      isolation: 'agy-bwrap-empty-ro', verifierBackend: 'agy' }
    if (route.status !== 200) {
      if (route.code === 'verifier_unavailable' && !this.cleanup.aborted) {
        this.store.appendAudit(ticket.id, 'host', 'verifier_backend', JSON.stringify({
          requestId, runId: evidence.runId, ...audit, status: route.status, code: route.code,
        }))
      }
      team?.reject()
      return route
    }
    const codex = route.backend === 'codex'
    const agy = route.backend === 'agy'
    if (route.backend === 'dsh' && !this.verifierHook) {
      team?.reject()
      return { status: 503, code: 'verifier_unavailable', error: '无法安装只读验收保护' }
    }
    const { agentPreset, timeoutMs, codex: settings } = this.reviewConfig
    const model = settings?.model ?? this.codexModel
    const payload = verifierPayload(evidence)
    const active: ActiveVerifier = { runId: evidence.runId, requestId, steps: new Map() }
    const startedAt = Date.now()
    let outcome: Awaited<ReturnType<typeof runVerifier | typeof runCodexVerifier | typeof runAgyVerifier>> | undefined
    let childId: string | undefined
    let verifierInputBytes: number | undefined
    const observe = (id: string, bytes: number, usage?: ReturnType<typeof tokens>) => {
      childId = id
      verifierInputBytes = bytes
      if (usage) active.steps.set(0, usage)
      // DSH startup itself can synchronously publish session events.
      if (route.backend === 'dsh') this.activeVerifiers.set(id, active)
      return active
    }
    const limit = input.timeoutMs ?? timeoutMs
    try {
      if (agy) {
        outcome = await runAgyVerifier(payload, agyModel, Math.min(limit, this.agy?.timeoutMs ?? limit), signal, observe, audit)
      } else outcome = codex
        ? await runCodexVerifier(payload, model, settings?.effort, limit, signal, observe)
        : await runVerifier(this.ctx, parent, ticket.cwd, payload, agentPreset, limit, signal, observe)
    } finally {
      if (agy && !this.cleanup.aborted) {
        this.store.appendAudit(ticket.id, 'host', 'verifier_backend', JSON.stringify({
          requestId, runId: evidence.runId, reviewer: childId, ...audit,
          status: outcome?.status, code: outcome?.status === 200 ? null : outcome?.code,
        }))
      }
      if (codex && childId && !this.cleanup.aborted) {
        this.store.appendAudit(ticket.id, 'host', 'verifier_backend', JSON.stringify({
          requestId, runId: evidence.runId, reviewer: childId, verifierBackend: 'codex',
          isolation: 'ephemeral-read-only', requestedModel: model?.trim(), modelSource: 'cli -m',
          reportedModel: outcome?.status === 200 && 'reportedModel' in outcome ? outcome.reportedModel : undefined,
          status: outcome?.status,
        }))
      }
      if (childId) this.activeVerifiers.delete(childId)
      if ((!codex || childId) && !this.cleanup.aborted) this.store.recordCost({
        runId: active.runId, requestId: active.requestId, stage: 'verifier', eventId: childId ?? randomUUID(),
        startedAt, durationMs: Math.max(0, Date.now() - startedAt), failed: outcome?.status !== 200,
        target: outcome?.status === 200 ? outcome.verifier.model : undefined,
        scopeTier: payload.scopeTier, verifierInputBytes, usage: sumTokens(active.steps.values()),
      })
    }
    if (outcome.status !== 200) {
      team?.reject()
      return outcome
    }
    signal.throwIfAborted()
    const { ticketId, generation, runId, reportId, evidenceDigest } = evidence
    const result = await this.recordReview({
      ...outcome.review, ticketId, requestId, expectedGeneration: generation, expectedRunId: runId,
      expectedReportId: reportId, expectedEvidenceDigest: evidenceDigest,
      // The static Foreman consumes the verify options after its own admission checks.
      rework: !team && input.rework && outcome.review.verdict === 'changes_requested',
    }, outcome.reviewer, outcome.verifier, parent.id, signal, options)
    if (result.status !== 200) {
      team?.reject()
      return result
    }
    return this.store.replayVerify(ticketId, requestId, options) ?? result
  }

  async review(input: ReviewRequest, reviewer: Agent | string, session?: string, signal?: AbortSignal) {
    const id = typeof reviewer === 'string' ? reviewer : reviewer.id
    const verifier = agentIdentity(this.ctx, reviewer)
    // Identical concurrent reviews share one fresh binding check, even before the receipt exists.
    const key = JSON.stringify([session, id, verifier, input])
    const pending = this.pendingManualReviews.get(key)
    if (pending) {
      const result = await pending
      if (result.status === 200) this.markReplay(input.expectedRunId, input.requestId, 'review')
      return result
    }
    const task = this.recordReview(input, id, verifier, session, signal)
      .finally(() => this.pendingManualReviews.delete(key))
    this.pendingManualReviews.set(key, task)
    return task
  }

  private async recordReview(input: ReviewRequest, reviewer: string, verifier: ModelIdentity,
    session?: string, signal?: AbortSignal, verifyRequest?: string) {
    const request = reviewSchema.parse(input)
    const { ticketId, expectedGeneration, expectedRunId, expectedReportId, expectedEvidenceDigest } = request
    const ticket = this.scopedTicket(ticketId, session)
    if (!ticket) return { status: 404, error: '工单不存在' }
    const replay = this.store.replayReview(request, reviewer)
    if (replay) {
      if (replay.status === 200) {
        const failure = await this.reuseReview(ticket, request.requestId, 'review', request.verdict === 'passed', signal)
        if (failure) return failure
      }
      return this.scheduleContinuation('input', replay)
    }
    if (request.rework && ticket.kind === 'agy' && !this.agyEnabled) return agyDisabled
    const digest = expectedEvidenceDigest ?? this.seenEvidence.get(JSON.stringify([reviewer, ticketId, expectedReportId]))
    if (!digest || ticket.generation !== expectedGeneration || ticket.currentRunId !== expectedRunId ||
        this.store.latestReportView(ticketId)?.reportId !== expectedReportId) {
      return { status: 409, error: '缺少明确证据或工单已变化，请重新取证并传入 expectedEvidenceDigest' }
    }
    const evidence = await this.collector.readEvidence(ticket, signal, undefined, request.requestId)
    if (evidence.status !== 200) {
      // A duplicate request may have queued its rework while Git was being read.
      return this.store.replayReview(request, reviewer) ?? evidence
    }
    const startedAt = Date.now()
    let failed = true
    try {
      const result = this.decideReview(ticket, evidence, digest, request, reviewer, verifier, verifyRequest)
      failed = result.status !== 200
      return result
    } finally {
      this.store.recordCost({
        runId: evidence.runId, requestId: request.requestId, stage: 'review',
        eventId: failed ? randomUUID() : 'record:' + request.requestId,
        startedAt, durationMs: Math.max(0, Date.now() - startedAt), failed, scopeTier: scopeTier(evidence.files),
      })
    }
  }

  private decideReview(ticket: Ticket, evidence: Evidence,
    digest: string, request: ReviewRequest, reviewer: string, verifier: ModelIdentity, verifyRequest?: string) {
    if (digest !== evidence.evidenceDigest) return { status: 409, error: '证据已变化，请重新取证并独立审查' }
    const policy: ReviewPolicy = { models: compareModels(evidence.builder, verifier) }
    if (request.verdict === 'passed') {
      if (evidence.truncated) return truncatedEvidence
      const violations = evidenceViolations(evidence)
      if (violations.antiCheat) {
        return { status: 409, code: 'anti_cheat_blocked', error: '增量反作弊检查未通过', antiCheat: evidence.antiCheat }
      }
      if (violations.checks) {
        return { status: 409, code: 'check_failed', error: '验收检查失败或未执行，不能通过' }
      }
      if (violations.scope) return { status: 409, code: 'scope_violation', error: '变更超出 ownedPaths 范围' }
      if (violations.gate0) return { status: 409,
        code: violations.integrityMismatch ? 'integrity_mismatch' : 'gate0_failed', error: '宿主验证失败或与工单测试报告不一致' }
      const decision = checkReviewModels(policy.models, this.reviewConfig)
      if (decision.code) return { status: 409, ...decision, models: policy.models }
      policy.degradation = decision.degradation
    }
    return this.scheduleContinuation('input', this.store.recordReview(request, reviewer, evidence, ticket,
      this.reviewConfig.maxReworks, verifyRequest, policy))
  }
}
