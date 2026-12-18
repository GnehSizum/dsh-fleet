import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { Changes } from '../changes.ts'
import { maxBatchReadSize, type AgentKind } from '../contracts.ts'
import type { DsTurn, ProbeDetails, RunProbe, TicketMode, WriteScope } from '../executors/adapter.ts'
import { contextSchema, renderContext, type ContextPack } from '../app/context.ts'
import type { HostTest, VerificationMode } from '../app/verification.ts'
import type { ReviewPolicy, ReviewModels } from '../app/model-identity.ts'
import {
  checksHash, findingSignature, reviewSchema, reworkText, type AcceptanceCheck, type EvidenceBinding, type ReviewRequest, type ReviewSummary,
} from '../app/review.ts'
import { redact, redactDetail, redactedJson } from '../app/redact.ts'
import type { FailureCategory } from '../executors/errors.ts'
import type { DeliveryHealth } from '../app/health.ts'
import type { ExecutionConfig, ModelOptions, RetryModel } from '../app/model-settings.ts'
import type { ApprovalReceipt } from '../team/plan.ts'
import type { PromptMetadata } from '../app/prompt.ts'
import { reportSchema, type Report, type Usage } from '../reports/schema.ts'
import type { AnswerRequest, AppendInputRequest, CancelRequest, ExpectedRun, RetryRequest } from '../app/requests.ts'
import { pathLeaseScopes, pathsConflict } from '../worktree/path-leases.ts'
import { insertCost, summarizeCost, tokens, type CostEvent, type CostFilter, type TokenSummary } from './cost.ts'
import { migrateDatabase } from './schema.ts'

const ticketStates = ['queued', 'running', 'waiting', 'ready', 'blocked', 'failed', 'cancelled', 'done'] as const
export type TicketState = typeof ticketStates[number]

const stateGroups = {
  open: ['queued', 'running', 'waiting'],
  ended: ['ready', 'failed', 'cancelled', 'done'],
} as const satisfies Record<string, readonly TicketState[]>

export const ticketStateFilters = [...ticketStates, 'open', 'ended'] as const
export const defaultTicketLimit = 50
export const maxTicketLimit = 200

const ticketStages = [null, 'attention', 'failedUnreviewed', 'readyUnreviewed', 'blockedLegacy'] as const
export type TicketStage = NonNullable<typeof ticketStages[number]>

export interface TicketQuery {
  repo?: string
  state?: typeof ticketStateFilters[number]
  needs?: true
  deliveryIssues?: true
  kind?: AgentKind
  q?: string
  initiatorSession?: string
  cluster?: true
  offset?: number
  limit?: number
}

export interface Ticket extends ModelOptions {
  id: string
  title: string
  brief: string
  context?: ContextPack
  kind: AgentKind
  mode: TicketMode
  repo: string
  cwd: string
  branch: string
  baseCommit?: string | null
  state: TicketState
  attempts: number
  generation: number
  acknowledged: boolean
  currentRunId?: string
  externalId?: string
  fallbackFrom?: AgentKind
  writeScope?: WriteScope
  initiatorSession?: string
  policyRevision?: number
  modelKind?: AgentKind
  createdAt: number
  updatedAt: number
}

const tokenSums = `sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
  sum(total_tokens) AS totalTokens`

export interface RunPermissions {
  writeScope?: WriteScope
  sandbox: WriteScope | 'tool-policy'
  codexMode?: 'auto-review' | 'explicit' | 'resume'
  temporaryRoots: readonly string[] | null
  judgeRevision: number
}

// Frozen rows survive TTL cleanup and stale scheduler tokens. Only explicit
// host repair after inspection can restore an ordinary expiry.
export const frozenExpiry = Number.MAX_SAFE_INTEGER

export interface PathLease {
  token: string
  repo: string
  ticketId: string
  runId: string | null
  path: string
  acquiredAt: number
  renewedAt: number
  expiresAt: number
}

export interface ExecutionRun extends ExecutionConfig {
  runId: string
  ticketId: string
  generation: number
  kind: AgentKind
  externalId: string | null
  hostId: string
  pid: number | null
  pidStart: string | null
  startedAt: number | null
  finishedAt: number | null
  outcome: string | null
  reason: string | null
  promptVersion: string | null
  promptFragments: string[] | null
  packageVersion: string | null
  promptRevision: number | null
  overrides: PromptMetadata['overrides'] | null
  progressSummary: string | null
  dsTurn: DsTurn | null
}

export interface PendingAttention {
  attentionId: string
  question: string
  options?: string[]
}

export type AnswerResult =
  | { status: 200; result: { ticketId: string; attentionId: string; requestId: string; generation: number }; queued?: Ticket }
  | { status: 404 | 409 }

function reviewMetadata(row: { verdict: unknown; degraded: unknown; models: unknown }) {
  const models: ReviewModels | null = row.models ? JSON.parse(String(row.models)) : null
  const degraded = !!row.degraded
  // Pre-v13 records have no attested pair. A historical verdict alone is never production acceptance.
  return { degraded, models, productionAccepted: row.verdict === 'passed' && !degraded && models?.crossFamily === true }
}

export type ContinuationResult =
  | { status: 200; result: { ticketId: string; requestId: string; generation: number } & Partial<ReturnType<typeof reviewMetadata>>; queued?: Ticket }
  | { status: 404 | 409; currentGeneration?: number; code?: string; error?: string }

function staleRun(ticket: Ticket, expected: ExpectedRun): boolean {
  return (expected.expectedGeneration !== undefined && expected.expectedGeneration !== ticket.generation) ||
    (expected.expectedRunId !== undefined && expected.expectedRunId !== (ticket.currentRunId ?? null))
}

interface TicketInput {
  kind: 'retry' | 'input'
  text: string
  executor: AgentKind
  attemptsBefore: number
}

type StoredReport = Report & { legacy?: true }
export type RunIdentity = Pick<ExecutionRun, 'runId' | 'generation'>
type EvidenceKey = RunIdentity & { ticketId: string; head: string }
type ReportView = { reportId: string; report: StoredReport; runId: string | null; generation: number | null }

export interface AuditEntry {
  actor: string
  action: string
  revision?: number | 'unknown'
  detail: string
  createdAt: number
}

export interface Fallback {
  from: AgentKind
  to: AgentKind
  code: string
  category?: FailureCategory
}

export interface TeamBinding {
  teamId: string
  taskKey: string
  requestId: string
  planDigest: string
  approval?: ApprovalReceipt
  gated?: true
  retryAllowed?: true
  previous?: { ticketId: string; runId: string; generation: number; reportId: string; reason: 'transient' | 'rework';
    reviewRequestId?: string; evidenceDigest?: string | null }
  baseCommit?: string
  upstream?: { taskKey: string; ticketId: string; baseCommit: string; fingerprint: string }[]
}

type NewTicket = Pick<Ticket, 'id' | 'title' | 'brief' | 'context' | 'kind' | 'repo' | 'cwd' | 'branch' |
  'writeScope' | 'initiatorSession' | 'policyRevision' | keyof ModelOptions> & { mode?: TicketMode }
type TicketUpdate = Partial<Pick<Ticket, 'cwd' | 'branch' | 'state' | 'attempts' | 'externalId'>>
type TicketFilter = Partial<Pick<Ticket, 'state' | 'kind' | 'repo'>>
type RunCompletionState = Exclude<TicketState, 'queued' | 'running'>

export interface DeliveryInput {
  runKey: string
  ticketId: string
  sessionId: string
  text: string
  messageId: string
}

export interface ClaimedDelivery extends DeliveryInput {
  generation: number
  attempts: number
  lockedAt: number
}

interface DeliveryStatus {
  runKey: string
  generation: number | null
  canRetry: boolean
  state: 'pending' | 'sending' | 'delivered' | 'dropped'
  attempts: number
  lastError: string | null
  nextAt: number
  createdAt: number
  deliveredAt: number | null
}

export type ResultReport = Report & { configurationBlocked?: boolean }
type ResultDelivery = (ticket: Ticket, runKey: string, report: ResultReport) => DeliveryInput | undefined

export const permanentDeliveryErrors = new Set(['session/not-found', 'session/deleted', 'session/worker'])
const stuckDelivery = "state IN ('pending', 'sending') AND attempts >= 3"
const droppedDelivery = `state = 'dropped' AND last_error IS NOT 'withdrawn' AND rowid = (
  SELECT MAX(latest.rowid) FROM deliveries latest WHERE latest.ticket_id = deliveries.ticket_id
)`
const deliveryLeaseMs = 60_000

const ticketColumns = `id, title, brief, context, kind, mode, repo, cwd, branch, base_commit AS baseCommit, state, attempts,
  model, effort, model_kind AS modelKind, acknowledged_generation IS generation AS acknowledged,
  generation, current_run_id AS currentRunId, external_id AS externalId, fallback_from AS fallbackFrom, write_scope AS writeScope,
  initiator_session AS initiatorSession, policy_revision AS policyRevision, created_at AS createdAt, updated_at AS updatedAt`

const pendingAttention = `attention.ticket_id = tickets.id AND attention.state = 'pending'
  AND attention.run_id = tickets.current_run_id AND attention.generation = tickets.generation`
const latestReportId = '(SELECT id FROM reports WHERE ticket_id = tickets.id ORDER BY id DESC LIMIT 1)'
const markLatestRead = `UPDATE tickets SET last_read_report_id = CAST(${latestReportId} AS TEXT) WHERE id = ?`
const searchableSummary = `COALESCE(
  CASE WHEN tickets.state = 'running' THEN (SELECT progress_summary FROM runs WHERE run_id = tickets.current_run_id) END,
  (SELECT json_extract(payload, '$.summary') FROM reports WHERE id = ${latestReportId})
)`
const ticketSummary = `CASE
  WHEN tickets.state = 'running' THEN (SELECT progress_summary FROM runs WHERE run_id = tickets.current_run_id)
  WHEN tickets.state != 'queued' THEN (SELECT json_extract(payload, '$.summary') FROM reports
    WHERE id = ${latestReportId} AND (generation = tickets.generation OR (generation IS NULL AND tickets.generation = 0)))
END`
const stagePriority = `CASE
  WHEN state = 'blocked' AND EXISTS (SELECT 1 FROM attention WHERE ${pendingAttention}) THEN 1
  WHEN state = 'failed' AND acknowledged_generation IS NOT generation THEN 2
  WHEN state = 'ready' AND (
    SELECT CAST(id AS TEXT) IS NOT tickets.last_read_report_id FROM reports
    WHERE ticket_id = tickets.id ORDER BY id DESC LIMIT 1
  ) THEN 3
  WHEN state = 'blocked' THEN 4
  ELSE 0
END`

function toTicket(row: unknown): Ticket {
  const ticket = row as Omit<Ticket, 'context' | 'externalId' | 'fallbackFrom' | 'writeScope' | 'initiatorSession' | 'policyRevision' | 'currentRunId' | 'acknowledged'> & {
    context: string | null
    acknowledged: number
    externalId: string | null; fallbackFrom: AgentKind | null; writeScope: WriteScope | null
    initiatorSession: string | null; policyRevision: number | null; currentRunId: string | null
  }
  return {
    ...ticket, context: ticket.context ? JSON.parse(ticket.context) : undefined,
    acknowledged: !!ticket.acknowledged, externalId: ticket.externalId ?? undefined, fallbackFrom: ticket.fallbackFrom ?? undefined,
    writeScope: ticket.writeScope ?? undefined, initiatorSession: ticket.initiatorSession ?? undefined,
    policyRevision: ticket.policyRevision ?? undefined, currentRunId: ticket.currentRunId ?? undefined,
    model: ticket.model ?? undefined, effort: ticket.effort ?? undefined, modelKind: ticket.modelKind ?? undefined,
  }
}

export class TicketStore {
  readonly changes: Changes
  readonly teamChanges: Changes
  private changedTickets = new Set<string>()
  private readonly db: DatabaseSync
  private readonly deliveryForResult?: ResultDelivery

  constructor(path: string, deliveryForResult?: ResultDelivery) {
    const source = path === ':memory:' || !path ? randomUUID() : path
    this.changes = new Changes(source)
    this.teamChanges = new Changes(source + '\0teams')
    this.db = new DatabaseSync(path)
    this.deliveryForResult = deliveryForResult
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON')
      migrateDatabase(this.db, path)
      this.db.exec('PRAGMA journal_mode=WAL')
      this.db.function('fleet_lower', { deterministic: true }, (value) =>
        typeof value === 'string' ? value.toLowerCase() : null)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  // Foreman composes synchronous ticket/receipt writes with the team update.
  // Never suspend this connection across Git, process probes or cancellation.
  teamTransaction<T>(operation: (db: DatabaseSync) => T, mode: 'read' | 'write' = 'write'): T {
    return this.write(() => operation(this.db), mode)
  }

  private write<T>(operation: () => T, mode: 'read' | 'write' = 'write'): T {
    if (this.db.isTransaction) return operation()
    this.db.exec(mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE')
    let result: T
    const tickets = this.changedTickets = new Set<string>()
    try {
      result = operation()
      if (result instanceof Promise) throw new Error('Expected synchronous SQLite transaction')
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
    for (const id of tickets) this.changes.publish(id)
    return result
  }

  getSetting(key: string): string | undefined {
    return this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value as string | undefined
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value)
  }

  enqueueDelivery({ runKey, ticketId, sessionId, text, messageId }: DeliveryInput): boolean {
    const now = Date.now()
    // A legacy claim may already have reached the host. Preserve it as a deduplication marker.
    return this.db.prepare(`INSERT OR IGNORE INTO deliveries
      (run_key, ticket_id, session_id, text, message_id, state, next_at, created_at, report_id, generation, attention_id)
      SELECT ?, tickets.id, ?, ?, ?, 'pending', ?, ?, reports.id, reports.generation, attention.attention_id
      FROM tickets JOIN reports ON reports.id = ${latestReportId} LEFT JOIN attention ON ${pendingAttention}
      WHERE tickets.id = ? AND reports.generation = tickets.generation AND NOT EXISTS (SELECT 1 FROM settings WHERE key = ?)`)
      .run(runKey, sessionId, redact(text), messageId, now, now, ticketId, `fleet.delivered.${runKey}`).changes > 0
  }

  claimDueDeliveries(now: number, limit: number): ClaimedDelivery[] {
    return this.write(() => {
      const rows = this.db.prepare(`SELECT run_key AS runKey, ticket_id AS ticketId, generation,
        session_id AS sessionId, text, message_id AS messageId, attempts, ? AS lockedAt FROM deliveries
        WHERE (state = 'pending' AND next_at <= ?) OR (state = 'sending' AND locked_at < ?)
        ORDER BY next_at, created_at, run_key LIMIT ?`).all(now, now, now - deliveryLeaseMs, limit)
      const lock = this.db.prepare("UPDATE deliveries SET state = 'sending', locked_at = ? WHERE run_key = ?")
      return (rows as unknown as ClaimedDelivery[]).filter(({ ticketId, runKey }) => {
        // Legacy rows may already be stale, including when the recipient cannot be resolved.
        if (!this.deliveryTarget(runKey)) {
          this.withdrawDeliveries(ticketId, runKey)
          return false
        }
        lock.run(now, runKey)
        return true
      })
    })
  }

  private withdrawDeliveries(ticketId: string, runKey?: string): void {
    const rows = this.db.prepare(`UPDATE deliveries SET state = 'dropped', locked_at = NULL, last_error = 'withdrawn'
      WHERE ticket_id = ? AND state IN ('pending', 'sending') AND run_key = COALESCE(?, run_key)
      RETURNING report_id AS reportId, generation, attention_id AS attentionId`).all(ticketId, runKey ?? null)
    if (rows.length && this.getTicket(ticketId)) {
      for (const row of rows) this.insertAudit(ticketId, 'host', 'delivery_withdrawn', JSON.stringify(row))
    }
  }

  private deliveryTarget(runKey: string) {
    return this.db.prepare(`SELECT tickets.title, tickets.state, d.attention_id IS NOT NULL AS pending,
        json_extract(r.payload, '$.configurationBlocked') AS configurationBlocked,
        d.session_id = tickets.initiator_session AS sameSession
      FROM deliveries d JOIN tickets ON tickets.id = d.ticket_id JOIN reports r ON r.id = d.report_id
      LEFT JOIN attention ON ${pendingAttention}
      WHERE d.run_key = ? AND d.report_id = ${latestReportId} AND d.generation = tickets.generation
        AND r.generation = d.generation AND tickets.state = json_extract(r.payload, '$.state')
        AND tickets.state IN ('ready', 'blocked', 'failed') AND d.attention_id IS attention.attention_id
        AND (tickets.current_run_id IS NULL OR tickets.current_run_id = r.run_id)`)
      .get(runKey) as {
        title: string; state: Report['state']; pending: number; configurationBlocked: number | null; sameSession: number | null
      } | undefined
  }

  deliveryStatus({ ticketId, runKey, lockedAt }: ClaimedDelivery) {
    return this.write(() => {
      if (Date.now() - lockedAt > deliveryLeaseMs || !this.db.prepare(`SELECT 1 FROM deliveries
        WHERE run_key = ? AND state = 'sending' AND locked_at = ?`).get(runKey, lockedAt)) return
      const target = this.deliveryTarget(runKey)
      if (!target) this.withdrawDeliveries(ticketId, runKey)
      return target
    })
  }

  retryDelivery(ticketId: string, runKey: string): boolean {
    return this.write(() => {
      const delivery = this.latestDelivery(ticketId)
      if (!delivery?.canRetry || delivery.runKey !== runKey) return false
      return this.db.prepare(`UPDATE deliveries SET state = 'pending', next_at = ?, attempts = 0, last_error = NULL
        WHERE run_key = ? AND ticket_id = ? AND state IN ('pending', 'dropped')`)
        .run(Date.now(), runKey, ticketId).changes > 0
    })
  }

  markDelivered(runKey: string, lockedAt?: number): void {
    this.db.prepare(`UPDATE deliveries SET state = 'delivered', locked_at = NULL, last_error = NULL, delivered_at = ?
      WHERE run_key = ? AND state = 'sending' AND locked_at = COALESCE(?, locked_at)`)
      .run(Date.now(), runKey, lockedAt ?? null)
  }

  markRetry(runKey: string, error: string, nextAt: number, lockedAt?: number): void {
    this.db.prepare(`UPDATE deliveries SET state = 'pending', locked_at = NULL, attempts = attempts + 1,
      last_error = ?, next_at = ? WHERE run_key = ? AND state = 'sending' AND locked_at = COALESCE(?, locked_at)`)
      .run(redact(error), nextAt, runKey, lockedAt ?? null)
  }

  markDropped(runKey: string, reason: string, lockedAt?: number, failedAttempt = false): void {
    this.db.prepare(`UPDATE deliveries SET state = 'dropped', locked_at = NULL, last_error = ?, attempts = attempts + ?
      WHERE run_key = ? AND state = 'sending' AND locked_at = COALESCE(?, locked_at)`)
      .run(redact(reason), Number(failedAttempt), runKey, lockedAt ?? null)
  }

  deliveryHealth(): DeliveryHealth {
    return this.db.prepare(`SELECT
      COUNT(*) FILTER (WHERE state IN ('pending', 'sending')) AS pendingDeliveries,
      COUNT(*) FILTER (WHERE ${stuckDelivery}) AS stuckDeliveries,
      COUNT(*) FILTER (WHERE ${droppedDelivery}) AS droppedDeliveries
      FROM deliveries`).get() as unknown as DeliveryHealth
  }

  latestDelivery(ticketId: string): DeliveryStatus | null {
    const row = this.db.prepare(`SELECT run_key AS runKey, generation, state, attempts, last_error AS lastError, next_at AS nextAt,
      created_at AS createdAt, delivered_at AS deliveredAt FROM deliveries
      WHERE ticket_id = ? ORDER BY rowid DESC LIMIT 1`).get(ticketId) as Omit<DeliveryStatus, 'canRetry'> | undefined
    if (!row) return null
    const canRetry = (row.state === 'pending' || row.state === 'dropped') && !!row.lastError &&
      row.lastError !== 'withdrawn' && !permanentDeliveryErrors.has(row.lastError) &&
      !!this.deliveryTarget(row.runKey)?.sameSession
    return { ...row, canRetry }
  }

  private enqueueResult(ticket: Ticket, runKey: string, report: ResultReport): void {
    const delivery = this.deliveryForResult?.(ticket, runKey, report)
    if (delivery) this.enqueueDelivery(delivery)
  }

  getVersionedSetting(key: string): { value?: string; revision: number } {
    const row = this.db.prepare('SELECT value, revision FROM settings WHERE key = ?').get(key)
    return row ? { value: String(row.value), revision: Number(row.revision) } : { revision: 0 }
  }

  updateVersionedSetting(key: string, update: (value: string | undefined, revision: number) => {
    value: string; actor: string; action: string; before: unknown; after: unknown
  } | undefined): { value: string; revision: number } | undefined {
    return this.write(() => {
      const current = this.getVersionedSetting(key)
      const changed = update(current.value, current.revision)
      if (!changed) return
      const { value, ...audit } = changed
      const revision = current.revision + 1
      this.db.prepare(`INSERT INTO settings (key, value, revision) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, revision = excluded.revision`)
        .run(key, value, revision)
      const createdAt = Date.now()
      this.setSetting(`${key}.audit.${createdAt}.${randomUUID()}`, redactedJson({ ...audit, revision, createdAt }))
      return { value, revision }
    })
  }

  getSessionModels(sessionId: string): { value?: string; revision: number } {
    const row = this.db.prepare('SELECT settings, revision FROM session_models WHERE session_id = ?').get(sessionId)
    return row ? { value: String(row.settings), revision: Number(row.revision) } : { revision: 0 }
  }

  *listSessionModelSettings(): Iterable<string> {
    for (const row of this.db.prepare('SELECT settings FROM session_models ORDER BY updated_at DESC, rowid DESC').iterate()) {
      yield String(row.settings)
    }
  }

  updateSessionModels(sessionId: string, update: (value: string | undefined, revision: number) => string | undefined) {
    return this.write(() => {
      const current = this.getSessionModels(sessionId)
      const value = update(current.value, current.revision)
      if (value === undefined) return { revision: current.revision }
      const revision = current.revision + 1
      this.db.prepare(`INSERT INTO session_models (session_id, settings, revision, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET settings = excluded.settings, revision = excluded.revision, updated_at = excluded.updated_at`)
        .run(sessionId, value, revision, Date.now())
      return { value, revision }
    })
  }

  createTicket(input: NewTicket, note?: string, team?: TeamBinding): Ticket {
    const mode = input.mode ?? 'implement'
    if (mode === 'plan' && input.kind !== 'codex') throw new Error('mode="plan" requires kind="codex"')
    return this.write(() => {
      const now = Date.now()
      this.db.prepare(`INSERT INTO tickets
        (id, title, brief, kind, mode, repo, cwd, branch, state, attempts, write_scope, initiator_session, policy_revision,
          model, effort, created_at, updated_at, context)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.id, input.title, input.brief, input.kind, mode, input.repo, input.cwd, input.branch,
          mode === 'plan' ? 'read-only' : input.writeScope ?? null, input.initiatorSession ?? null, input.policyRevision ?? null,
          input.model ?? null, input.effort ?? null, now, now,
          input.context === undefined ? null : JSON.stringify(contextSchema.parse(input.context)))
      this.changedTickets.add(input.id)
      this.insertAudit(input.id, 'main', 'delegate', mode === 'plan' ? JSON.stringify({ mode, note }) : note ?? '')
      // Publish the immutable team marker in the same transaction as the ticket.
      if (team) this.insertAudit(input.id, 'foreman', 'team_dispatch', JSON.stringify(team))
      return this.requireTicket(input.id)
    })
  }

  // An imported v1 binding or a damaged legacy file may lack a dispatch audit.
  // Deny ordinary recovery even if team tools are disabled on the next boot.
  isTeamTicket(id: string) {
    return this.teamBinding(id) !== undefined || !!this.db.prepare(`SELECT 1 FROM team_attempts WHERE ticket_id = ?
      UNION ALL SELECT 1 FROM team_denied d LEFT JOIN runs r ON r.run_id = d.run_id
        WHERE d.ticket_id = ? OR r.ticket_id = ? LIMIT 1`).get(id, id, id)
  }

  teamDispatches() {
    return this.db.prepare(`SELECT ticket_id AS ticketId, detail FROM audit
      WHERE actor = 'foreman' AND action = 'team_dispatch'`).all() as { ticketId: string; detail: string }[]
  }

  teamBinding(id: string, generation = 1): string | undefined {
    // The first reservation precedes beginRun. Reworks reserve their generation in inputs.
    if (generation > 1) return this.teamAudit(id, 'team_dispatch', generation)
    // Any historical dispatch marker fences the ticket out of ordinary scheduling.
    return this.db.prepare(`SELECT detail FROM audit WHERE ticket_id = ? AND action = 'team_dispatch'
      AND actor = 'foreman' ORDER BY id LIMIT 1`).get(id)?.detail as string | undefined
  }

  gatedTeam(id: string) {
    const marker = this.teamBinding(id)
    return !!marker && JSON.parse(marker).gated === true
  }

  teamAudit(id: string, action: 'team_dispatch' | 'team_tree' | 'integration_started' | 'team_transient' |
    'team_evidence' | 'team_accepted' | 'team_verifier_failed', generation?: number): string | undefined {
    return this.db.prepare(`SELECT detail FROM audit WHERE ticket_id = ? AND action = ?
      AND actor = 'foreman' AND (? IS NULL OR generation = ?) ORDER BY id DESC LIMIT 1`)
      .get(id, action, generation ?? null, generation ?? null)?.detail as string | undefined
  }

  getTicket(id: string): Ticket | undefined {
    const row = this.db.prepare(`SELECT ${ticketColumns} FROM tickets WHERE id = ?`).get(id)
    return row && toTicket(row)
  }

  private requireTicket(id: string): Ticket {
    const ticket = this.getTicket(id)
    if (!ticket) throw new Error(`Ticket not found: ${id}`)
    return ticket
  }

  listTickets(filter: TicketFilter = {}): Ticket[] {
    return this.db.prepare(`SELECT ${ticketColumns} FROM tickets
      WHERE (? IS NULL OR state = ?) AND (? IS NULL OR kind = ?) AND (? IS NULL OR repo = ?)
      ORDER BY created_at, rowid`)
      .all(filter.state ?? null, filter.state ?? null, filter.kind ?? null, filter.kind ?? null,
        filter.repo ?? null, filter.repo ?? null)
      .map(toTicket)
  }

  queuedHealth(): { queued: number; oldestQueuedAt: number | null } {
    // Requeue updates this timestamp so an old ticket can start a fresh wait.
    return this.db.prepare(`SELECT count(*) AS queued, min(updated_at) AS oldestQueuedAt
      FROM tickets WHERE state = 'queued'`).get() as { queued: number; oldestQueuedAt: number | null }
  }

  lastFailure(): { ticketId: string; title: string; summary: string; at: number } | undefined {
    return this.db.prepare(`SELECT id AS ticketId, title, coalesce(${ticketSummary}, '') AS summary, updated_at AS at
      FROM tickets WHERE state = 'failed' ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get() as
      { ticketId: string; title: string; summary: string; at: number } | undefined
  }

  listRepos(initiatorSession?: string): string[] {
    return this.db.prepare(`SELECT DISTINCT repo FROM tickets
      WHERE (? IS NULL OR initiator_session = ?) ORDER BY repo`)
      .all(initiatorSession ?? null, initiatorSession ?? null).map(({ repo }) => String(repo))
  }

  queryTickets({ state, kind, repo, q, needs, deliveryIssues, initiatorSession, cluster, offset = 0, limit = defaultTicketLimit }: TicketQuery = {}, ticketId?: string): {
    items: (Ticket & {
      review: ReviewSummary | null; usage: TokenSummary; stage: TicketStage | null; summary: string | null; runModel: string | null; runEffort: string | null
      startedAt: number | null; finishedAt: number | null
    })[]
    total: number
    running: number
  } {
    const states = state === 'open' || state === 'ended' ? stateGroups[state] : state && [state]
    // The count and page share one snapshot, including when the offset yields no items.
    const clusterPriority = `CASE
      WHEN state = 'running' THEN 1
      WHEN state IN ('waiting', 'blocked') THEN 2
      WHEN state = 'queued' THEN 3
      WHEN priority > 0 THEN 4
      ELSE 5
    END`
    const rows = this.db.prepare(`
      WITH staged AS (
        SELECT rowid, id AS pageId, created_at, updated_at, state, ${stagePriority} AS priority FROM tickets
        WHERE ${ticketId === undefined ? 'true' : 'id = $id'}
          ${deliveryIssues ? `AND id IN (SELECT ticket_id FROM deliveries WHERE (${stuckDelivery}) OR (${droppedDelivery}))` : ''}
          AND ($states IS NULL OR state IN (SELECT value FROM json_each($states)))
          AND ($kind IS NULL OR kind = $kind)
          AND ($repo IS NULL OR repo = $repo)
          AND ($session IS NULL OR tickets.initiator_session = $session)
          AND ($q IS NULL OR '#' || substr(id, 1, 8) = $q OR instr(fleet_lower(title), $q) > 0 OR instr(fleet_lower(${searchableSummary}), $q) > 0)
      ), matching AS (
        SELECT * FROM staged WHERE $needs = 0 OR priority > 0
      ), page AS (
        SELECT rowid, pageId, priority, ${clusterPriority} AS cluster_priority FROM matching
        ORDER BY CASE WHEN $cluster = 1 THEN cluster_priority END,
          CASE WHEN $needs = 1 THEN priority END,
          CASE WHEN $session IS NOT NULL AND $needs = 0 THEN updated_at END DESC,
          created_at DESC, rowid DESC LIMIT $limit OFFSET $offset
      )
      SELECT ${ticketColumns}, ${ticketSummary} AS summary,
        (SELECT json_object('generation', generation, 'verdict', verdict, 'summary', summary,
          'degraded', degraded, 'models', models,
          'findingsCount', json_array_length(findings)) FROM reviews WHERE ticket_id = tickets.id ORDER BY id DESC LIMIT 1) AS review,
        runModel, runEffort, startedAt, finishedAt, priority, total, running,
        inputTokens, outputTokens, totalTokens
      FROM (SELECT count(*) AS total, count(*) FILTER (WHERE state = 'running') AS running FROM matching)
      LEFT JOIN page ON true
      LEFT JOIN tickets ON tickets.rowid = page.rowid
      LEFT JOIN (SELECT ticket_id, ${tokenSums} FROM runs JOIN run_usage USING (run_id)
        WHERE ticket_id IN (SELECT pageId FROM page) GROUP BY ticket_id) ON ticket_id = pageId
      LEFT JOIN (SELECT ticket_id AS runTicket, generation AS runGeneration, model AS runModel, effort AS runEffort,
        started_at AS startedAt, finished_at AS finishedAt FROM runs)
        ON runTicket = tickets.id AND runGeneration = tickets.generation AND tickets.state != 'queued'
      ORDER BY CASE WHEN $cluster = 1 THEN cluster_priority END,
        CASE WHEN $needs = 1 THEN priority END,
        CASE WHEN $session IS NOT NULL AND $needs = 0 THEN tickets.updated_at END DESC,
        tickets.created_at DESC, tickets.rowid DESC
    `).all({
      ...(ticketId === undefined ? {} : { $id: ticketId }),
      $needs: needs ? 1 : 0,
      $cluster: cluster ? 1 : 0,
      $states: states ? JSON.stringify(states) : null,
      $kind: kind ?? null,
      $repo: repo ?? null,
      $session: initiatorSession ?? null,
      $q: q?.toLowerCase() || null,
      $limit: Math.min(maxTicketLimit, Math.max(1, limit)),
      $offset: Math.max(0, offset),
    })
    return {
      items: rows.filter(({ id }) => id !== null)
        .map(({ total: _total, running: _running, priority, review, summary, runModel, runEffort, startedAt, finishedAt, inputTokens, outputTokens, totalTokens, ...ticket }) => ({
          review: review ? this.reviewSummary(String(review)) : null,
          ...toTicket(ticket), stage: ticketStages[Number(priority)], summary: summary as string | null,
          usage: { inputTokens, outputTokens, totalTokens } as TokenSummary,
          runModel: runModel as string | null, runEffort: runEffort as string | null,
          startedAt: startedAt as number | null, finishedAt: finishedAt as number | null,
        })),
      total: Number(rows[0].total),
      running: Number(rows[0].running),
    }
  }

  private saveTicket(id: string, patch: TicketUpdate): Ticket {
    const previous = this.requireTicket(id)
    const ticket = { ...previous, ...patch, updatedAt: Date.now() }
    if (previous.state !== ticket.state) {
      this.changedTickets.add(id)
      this.withdrawDeliveries(id)
    }
    this.db.prepare(`UPDATE tickets SET cwd = ?, branch = ?, state = ?, attempts = ?,
      external_id = ?, updated_at = ? WHERE id = ?`)
      .run(ticket.cwd, ticket.branch, ticket.state, ticket.attempts, ticket.externalId ?? null, ticket.updatedAt, id)
    return ticket
  }

  updateTicket(id: string, patch: TicketUpdate): Ticket {
    return this.write(() => {
      if (this.teamBinding(id) !== undefined) this.changedTickets.add(id)
      return this.saveTicket(id, patch)
    })
  }

  private queuedTicket(expected: Ticket): Ticket | undefined {
    const ticket = this.getTicket(expected.id)
    if (ticket?.state === 'queued' && ticket.generation === expected.generation && ticket.attempts === expected.attempts &&
        ticket.kind === expected.kind && ticket.mode === expected.mode && ticket.currentRunId === expected.currentRunId) return ticket
  }

  recordWriteScope(expected: Ticket, scope: WriteScope, reason: string): Ticket | undefined {
    return this.write(() => {
      const ticket = this.queuedTicket(expected)
      if (!ticket) return
      const update = this.db.prepare(`UPDATE tickets SET write_scope = ?, updated_at = ? WHERE id = ?
        AND (write_scope IS NULL OR (write_scope = 'workspace-write' AND ? = 'read-only'))`)
        .run(scope, Date.now(), ticket.id, scope)
      if (update.changes) this.insertAudit(ticket.id, 'scheduler', 'write_scope', reason)
      return this.requireTicket(ticket.id)
    })
  }

  recentRunModels(limit: number): Pick<ExecutionRun, 'kind' | 'model'>[] {
    return this.db.prepare(`SELECT kind, model FROM runs WHERE started_at IS NOT NULL
      ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(limit) as Pick<ExecutionRun, 'kind' | 'model'>[]
  }

  activeRunProcesses(): Pick<ExecutionRun, 'hostId' | 'pid' | 'pidStart'>[] {
    return this.db.prepare(`SELECT host_id AS hostId, pid, pid_start AS pidStart FROM runs
      WHERE finished_at IS NULL AND pid IS NOT NULL`).all() as Pick<ExecutionRun, 'hostId' | 'pid' | 'pidStart'>[]
  }

  getRun(runId: string): ExecutionRun | undefined {
    const row = this.db.prepare(`SELECT run_id AS runId, ticket_id AS ticketId, generation, kind,
      external_id AS externalId, host_id AS hostId, pid, pid_start AS pidStart,
      started_at AS startedAt, finished_at AS finishedAt, outcome, reason,
      model, effort, model_source AS modelSource, effort_source AS effortSource,
      prompt_version AS promptVersion, prompt_fragments AS promptFragments, package_version AS packageVersion,
      prompt_revision AS promptRevision, prompt_overrides AS overrides, progress_summary AS progressSummary, ds_turn AS dsTurn
      FROM runs WHERE run_id = ?`)
      .get(runId) as (Omit<ExecutionRun, 'promptFragments' | 'overrides' | 'dsTurn'> & {
        promptFragments: string | null; overrides: string | null; dsTurn: string | null
      }) | undefined
    if (!row) return
    return {
      ...row,
      dsTurn: row.dsTurn === null ? null : JSON.parse(row.dsTurn) as DsTurn,
      promptFragments: row.promptFragments === null ? null : JSON.parse(row.promptFragments) as string[],
      overrides: row.overrides === null ? null : JSON.parse(row.overrides) as PromptMetadata['overrides'],
    }
  }

  isRunCurrent(runId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM tickets WHERE current_run_id = ? AND state = 'running'").get(runId)
  }

  runForTicket(ticket: Ticket): ExecutionRun | undefined {
    if (ticket.state === 'queued') return
    if (ticket.currentRunId) return this.getRun(ticket.currentRunId)
    const run = this.db.prepare('SELECT run_id FROM runs WHERE ticket_id = ? AND generation = ?').get(ticket.id, ticket.generation)
    if (run) return this.getRun(String(run.run_id))
  }

  ticketUsage(ticketId: string) {
    return this.db.prepare(`SELECT ${tokenSums} FROM runs LEFT JOIN run_usage USING (run_id)
      WHERE ticket_id = ?`).get(ticketId) as TokenSummary
  }

  codexThreadUsage(ticketId: string, externalId: string) {
    // A partial SUM cannot serve as the baseline for a later cumulative counter.
    return this.db.prepare(`SELECT
        CASE WHEN count(input_tokens) = count(*) THEN sum(input_tokens) END AS inputTokens,
        CASE WHEN count(output_tokens) = count(*) THEN sum(output_tokens) END AS outputTokens,
        CASE WHEN count(total_tokens) = count(*) THEN sum(total_tokens) END AS totalTokens
      FROM runs JOIN run_usage USING (run_id)
      WHERE ticket_id = ? AND kind = 'codex' AND external_id = ? AND finished_at IS NOT NULL
        AND source = 'executor' AND seq = -1`).get(ticketId, externalId) as TokenSummary
  }

  // A partial counter is a lower bound, even when the exact total is unknown.
  knownTokens(ticketId: string, source?: 'executor' | 'notification', runId?: string): number | null {
    return this.db.prepare(`SELECT sum(CASE WHEN ? IS NULL THEN coalesce(total_tokens, input_tokens, output_tokens)
        ELSE max(coalesce(total_tokens, 0), coalesce(input_tokens, 0) + coalesce(output_tokens, 0)) END) AS known
      FROM runs JOIN run_usage USING (run_id) WHERE ticket_id = ? AND (? IS NULL OR source = ?)
        AND (? IS NULL OR run_id = ?)`)
      .get(runId ?? null, ticketId, source ?? null, source ?? null, runId ?? null, runId ?? null)!.known as number | null
  }

  usageByRun(ticketId: string) {
    return this.db.prepare(`SELECT run_id AS runId, generation, kind, coalesce(source, 'executor') AS source,
      ${tokenSums} FROM runs LEFT JOIN run_usage USING (run_id) WHERE ticket_id = ?
      GROUP BY generation, source ORDER BY generation, source`).all(ticketId) as
      (RunIdentity & TokenSummary & { kind: AgentKind; source: 'executor' | 'notification' })[]
  }

  recordCost(event: CostEvent) {
    const inserted = insertCost(this.db, event)
    if (inserted) this.costChanged(event.runId)
    return inserted
  }

  costSummary(ticketId: string, filter?: CostFilter) {
    const ticket = this.getTicket(ticketId)
    if (ticket) return summarizeCost(this.db, ticket, filter)
  }

  private costChanged(runId: string) {
    const id = this.db.prepare('SELECT ticket_id FROM runs WHERE run_id = ?').get(runId)?.ticket_id
    if (typeof id !== 'string') return
    if (this.db.isTransaction) this.changedTickets.add(id)
    else this.changes.publish(id)
  }

  recordUsage(runId: string, usage: Usage, source: 'executor' | 'notification' = 'executor', seq = -1) {
    const { inputTokens: input, outputTokens: output, totalTokens: total } = tokens(usage)
    if (input === null && output === null && total === null) return
    // CLI events and final results repeat the same snapshot. DSH steps have distinct sequence numbers.
    this.db.prepare(`INSERT INTO run_usage VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, source, seq) DO UPDATE SET
        input_tokens = coalesce(excluded.input_tokens, input_tokens),
        output_tokens = coalesce(excluded.output_tokens, output_tokens),
        total_tokens = coalesce(excluded.total_tokens, total_tokens,
          coalesce(excluded.input_tokens, input_tokens) + coalesce(excluded.output_tokens, output_tokens))`)
      .run(runId, source, seq, input, output, total)
    this.costChanged(runId)
  }

  notificationRun(session: string, message: string, ticketId: string, generation: number) {
    const row = this.db.prepare(`SELECT r.run_id FROM deliveries d JOIN reports r ON r.id = d.report_id
      WHERE d.ticket_id = ? AND d.generation = ? AND d.session_id = ? AND d.message_id = ?
        AND d.state IN ('sending', 'delivered')`).get(ticketId, generation, session, message)
    return row?.run_id as string | undefined
  }

  recordProgress(runId: string, summary: string): boolean {
    return this.write(() => {
      const ticket = this.db.prepare("SELECT id FROM tickets WHERE current_run_id = ? AND state = 'running'").get(runId)
      if (!ticket) return false
      this.db.prepare('UPDATE runs SET progress_summary = ? WHERE run_id = ?').run(redact(summary).slice(0, 400), runId)
      this.insertAudit(String(ticket.id), 'scheduler', 'progress', JSON.stringify({ runId, summary }))
      return true
    })
  }

  listPathLeases(repo?: string): PathLease[] {
    const query = `SELECT token, repo, ticket_id AS ticketId, run_id AS runId, path,
      acquired_at AS acquiredAt, renewed_at AS renewedAt, expires_at AS expiresAt FROM path_leases`
    return (repo === undefined ? this.db.prepare(query).all() :
      this.db.prepare(query + ' WHERE repo = ?').all(repo)) as unknown as PathLease[]
  }

  // Pin even expired reservations and cover missing scopes. A frozen lease
  // cannot age into a pending fallback's automatic takeover.
  freezePathLeases(ticketId: string, scopes: { repo: string; paths: string[] }[]) {
    this.write(() => {
      if (!this.getTicket(ticketId)) return
      this.db.prepare('UPDATE path_leases SET expires_at = ? WHERE ticket_id = ?').run(frozenExpiry, ticketId)
      this.changedTickets.add(ticketId)
      const now = Date.now()
      const insert = this.db.prepare(`INSERT INTO path_leases
        (token, repo, ticket_id, path, acquired_at, renewed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo, path) DO UPDATE SET expires_at = excluded.expires_at`)
      for (const { repo, paths } of scopes) {
        for (const path of paths) insert.run(randomUUID(), repo, ticketId, path, now, now, frozenExpiry)
      }
    })
  }

  purgeExpiredPathLeases(now = Date.now()): number {
    // A stopped heartbeat is not proof of process exit, even for a blocked ticket.
    return Number(this.db.prepare(`DELETE FROM path_leases WHERE expires_at <> ${frozenExpiry} AND expires_at <= ? AND NOT EXISTS (
      SELECT 1 FROM runs WHERE ticket_id = path_leases.ticket_id AND finished_at IS NULL
    ) AND NOT EXISTS (
      SELECT 1 FROM audit WHERE ticket_id = path_leases.ticket_id AND actor = 'foreman' AND action = 'team_dispatch'
    ) AND NOT EXISTS (
      SELECT 1 FROM team_attempts WHERE ticket_id = path_leases.ticket_id
    ) AND NOT EXISTS (
      SELECT 1 FROM team_denied d LEFT JOIN runs r ON r.run_id = d.run_id
        WHERE d.ticket_id = path_leases.ticket_id OR r.ticket_id = path_leases.ticket_id
    )`).run(now).changes)
  }

  acquirePathLeases(ticketId: string, ttlMs: number): string[] | undefined {
    // Resolve the immutable ticket context before taking the SQLite write lock.
    const ticket = this.requireTicket(ticketId)
    const { repo, paths } = pathLeaseScopes(ticket.repo, ticket.context?.ownedPaths)
    return this.write(() => {
      const now = Date.now()
      this.purgeExpiredPathLeases(now)
      const held = this.listPathLeases(repo)
      const conflicts = held.filter(lease => paths.some(path => pathsConflict(lease.path, path)))
      if (conflicts.length) {
        // A crash after handoff leaves a reserved generation with no executor. Only that
        // generation may take over its expired reservation, fencing out the old scheduler.
        const pending = this.pendingRun(ticket)
        if (!pending || conflicts.length !== paths.length || this.hasRunInWorktree(ticket) ||
            conflicts.some(lease => lease.runId !== pending.runId || lease.expiresAt > now || !paths.includes(lease.path))) return
        const rotate = this.db.prepare(`UPDATE path_leases SET token = ?, renewed_at = ?, expires_at = ? WHERE token = ?`)
        return conflicts.map(lease => {
          const token = randomUUID()
          rotate.run(token, now, now + ttlMs, lease.token)
          return token
        })
      }
      const insert = this.db.prepare(`INSERT INTO path_leases
        (token, repo, ticket_id, run_id, path, acquired_at, renewed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      return paths.map(path => {
        const token = randomUUID()
        insert.run(token, repo, ticketId, ticket.currentRunId ?? null, path, now, now, now + ttlMs)
        return token
      })
    })
  }

  renewPathLease(tokens: string | string[], ttlMs: number): boolean {
    const now = Date.now()
    const result = this.db.prepare(`UPDATE path_leases SET renewed_at = ?, expires_at = ?
      WHERE expires_at <> ${frozenExpiry} AND token IN (SELECT value FROM json_each(?))`).run(now, now + ttlMs, JSON.stringify(tokens))
    return result.changes === (typeof tokens === 'string' ? 1 : tokens.length)
  }

  releasePathLease(tokens: string | string[]): boolean {
    return !!this.db.prepare(`DELETE FROM path_leases WHERE expires_at <> ${frozenExpiry} AND token IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(tokens)).changes
  }

  hasRunInWorktree(ticket: Ticket, cwd = ticket.cwd, exceptRunId = ''): boolean {
    // Keep the lease for alive and unverified runs, even when their ticket is blocked.
    return !!this.db.prepare(`SELECT 1 FROM runs JOIN tickets ON tickets.id = runs.ticket_id
      WHERE (tickets.id = ? OR tickets.cwd = ?) AND runs.started_at IS NOT NULL AND runs.finished_at IS NULL
        AND runs.run_id <> ?`)
      .get(ticket.id, cwd, exceptRunId)
  }

  private insertRun(ticket: Ticket, hostId: string, startedAt: number | null, generation: number): string {
    const runId = randomUUID()
    this.db.prepare(`INSERT INTO runs (run_id, ticket_id, generation, kind, host_id, started_at, external_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(runId, ticket.id, generation, ticket.kind, hostId, startedAt, ticket.externalId ?? null)
    return runId
  }

  private bindRun(ticket: Ticket, hostId: string, startedAt: number | null, generation = ticket.generation + 1): string {
    this.withdrawDeliveries(ticket.id)
    this.changedTickets.add(ticket.id)
    const runId = this.insertRun(ticket, hostId, startedAt, generation)
    this.db.prepare('UPDATE tickets SET current_run_id = ?, generation = ? WHERE id = ?')
      .run(runId, generation, ticket.id)
    if (ticket.currentRunId) {
      this.db.prepare('UPDATE path_leases SET run_id = ? WHERE ticket_id = ? AND run_id = ?')
        .run(runId, ticket.id, ticket.currentRunId)
    }
    return runId
  }

  private pendingRun(ticket: Ticket): ExecutionRun | undefined {
    const run = ticket.currentRunId ? this.getRun(ticket.currentRunId) : undefined
    if (run && run.startedAt === null && run.finishedAt === null) return run
  }

  private queuedGeneration(ticket: Ticket): number {
    // An accepted answer, retry or follow-up reserves its generation before a run can claim it.
    return !ticket.currentRunId && ticket.generation > 0 ? ticket.generation : ticket.generation + 1
  }

  beginRun(expected: Ticket, hostId: string, leaseTokens?: string[]): string | 'busy' | undefined {
    return this.write(() => {
      const ticket = this.queuedTicket(expected)
      if (!ticket || ticket.writeScope !== expected.writeScope) return
      if (this.hasRunInWorktree(ticket)) return 'busy'
      const now = Date.now()
      const runId = this.pendingRun(ticket)?.runId ?? this.bindRun(ticket, hostId, now, this.queuedGeneration(ticket))
      if (leaseTokens) {
        const bound = this.db.prepare(`UPDATE path_leases SET run_id = ? WHERE ticket_id = ?
          AND expires_at <> ${frozenExpiry} AND token IN (SELECT value FROM json_each(?))`).run(runId, ticket.id, JSON.stringify(leaseTokens))
        if (!leaseTokens.length || bound.changes !== leaseTokens.length) throw new Error('派工前路径租约已失效')
      }
      this.db.prepare('UPDATE runs SET host_id = ?, started_at = ? WHERE run_id = ?').run(hostId, now, runId)
      this.saveTicket(ticket.id, { state: 'running', attempts: ticket.attempts + 1 })
      return runId
    })
  }

  updateRun(runId: string, patch: Pick<TicketUpdate, 'cwd' | 'branch' | 'externalId'> & Pick<Ticket, 'baseCommit'> &
    Partial<Pick<ExecutionRun, 'pid' | 'pidStart' | 'dsTurn' | keyof PromptMetadata | keyof ExecutionConfig>>,
    permissions?: RunPermissions): boolean {
    return this.write(() => {
      if (!this.isRunCurrent(runId)) return false
      const run = this.getRun(runId)!
      const ticket = this.requireTicket(run.ticketId)
      const {
        pid = run.pid, pidStart = run.pidStart, promptVersion = run.promptVersion,
        promptFragments = run.promptFragments, packageVersion = run.packageVersion,
        model = run.model, effort = run.effort, modelSource = run.modelSource, effortSource = run.effortSource,
        promptRevision = run.promptRevision, overrides = run.overrides, dsTurn = run.dsTurn, baseCommit, ...ticketPatch
      } = patch
      if (patch.cwd !== undefined && patch.cwd !== ticket.cwd && this.hasRunInWorktree(ticket, patch.cwd, runId)) {
        throw new Error('无法安全绑定工作树：该路径已有未确认结束的执行')
      }
      if (baseCommit && !ticket.baseCommit) {
        this.db.prepare('UPDATE tickets SET base_commit = ? WHERE id = ?').run(baseCommit, ticket.id)
      }
      if (this.teamBinding(ticket.id) !== undefined) this.changedTickets.add(ticket.id)
      const updated = this.saveTicket(ticket.id, ticketPatch)
      this.db.prepare(`UPDATE runs SET external_id = ?, pid = ?, pid_start = ?,
        prompt_version = ?, prompt_fragments = ?, package_version = ?, prompt_revision = ?, prompt_overrides = ?,
        model = ?, effort = ?, model_source = ?, effort_source = ?, ds_turn = ?, permissions = coalesce(?, permissions),
        context_bytes = coalesce(?, context_bytes) WHERE run_id = ?`)
        .run(updated.externalId ?? null, pid, pidStart, promptVersion,
          promptFragments === null ? null : JSON.stringify(promptFragments), packageVersion, promptRevision,
          overrides === null ? null : JSON.stringify(overrides), model, effort, modelSource, effortSource,
          dsTurn === null ? null : JSON.stringify(dsTurn), permissions ? redactedJson(permissions) : null,
          patch.promptFragments?.includes('context') && ticket.context ? Buffer.byteLength(renderContext(ticket.context)) : null, runId)
      return true
    })
  }

  private endRun(runId: string, outcome: string, reason: string): void {
    this.db.prepare('UPDATE runs SET finished_at = ?, outcome = ?, reason = ? WHERE run_id = ?')
      .run(Date.now(), outcome, redact(reason), runId)
  }

  nextAttempt(runId: string, hostId: string, reason: string, increment: boolean): string | undefined {
    return this.write(() => {
      if (!this.isRunCurrent(runId)) return
      const { ticketId } = this.getRun(runId)!
      const ticket = this.requireTicket(ticketId)
      if (this.teamBinding(ticketId) !== undefined) return
      this.endRun(runId, 'retry', reason)
      const next = this.saveTicket(ticketId, { externalId: undefined, attempts: ticket.attempts + Number(increment) })
      return this.bindRun(next, hostId, Date.now())
    })
  }

  handoffRun(runId: string, hostId: string, fallback: Fallback): Ticket | undefined {
    return this.write(() => {
      if (!this.isRunCurrent(runId)) return
      const { ticketId } = this.getRun(runId)!
      if (this.teamBinding(ticketId) !== undefined) return
      const { from, to, code } = fallback
      const { mode, writeScope } = this.requireTicket(ticketId)
      if (to !== 'codex' && (mode === 'plan' || writeScope === 'read-only')) throw new Error('降级会放宽写权限')
      const updated = this.db.prepare(`UPDATE tickets SET kind = ?, fallback_from = ?, state = 'queued',
        attempts = 0, external_id = NULL, updated_at = ?
        WHERE current_run_id = ? AND kind = ? AND state = 'running' AND fallback_from IS NULL`)
        .run(to, from, Date.now(), runId, from)
      if (!updated.changes) return
      this.endRun(runId, 'fallback', code)
      this.bindRun(this.requireTicket(ticketId), hostId, null)
      this.insertAudit(ticketId, 'scheduler', 'fallback', JSON.stringify(fallback))
      return this.requireTicket(ticketId)
    })
  }

  fallbackCode(id: string): string | undefined {
    return this.db.prepare(`SELECT json_extract(detail, '$.code') AS code FROM audit
      WHERE ticket_id = ? AND action = 'fallback' LIMIT 1`).get(id)?.code as string | undefined
  }

  deleteTicket(id: string): boolean {
    return this.write(() => {
      this.withdrawDeliveries(id)
      this.changedTickets.add(id)
      return this.db.prepare('DELETE FROM tickets WHERE id = ?').run(id).changes > 0
    })
  }

  private insertReport(ticketId: string, report: ResultReport, run?: RunIdentity): void {
    this.withdrawDeliveries(ticketId)
    if (run && report.usage) {
      const existing = this.db.prepare(`SELECT seq, input_tokens, output_tokens, total_tokens FROM run_usage
        WHERE run_id = ? AND source = 'executor' ORDER BY seq DESC LIMIT 1`).get(run.runId)
      if (!existing) this.recordUsage(run.runId, report.usage)
      else if (existing.seq === -1 && this.teamBinding(ticketId)) {
        // A worker report may complete a partial CLI snapshot, never lower a host counter.
        // DSH step rows are already charged separately.
        const { inputTokens, outputTokens, totalTokens } = tokens(report.usage)
        const higher = (value: number | null, previous: unknown) =>
          value !== null && (previous === null || value > Number(previous)) ? value : undefined
        this.recordUsage(run.runId, {
          inputTokens: higher(inputTokens, existing.input_tokens), outputTokens: higher(outputTokens, existing.output_tokens),
          totalTokens: higher(totalTokens, existing.total_tokens),
        })
      }
    }
    const payload = redactedJson({ ...reportSchema.parse(report), configurationBlocked: report.configurationBlocked })
    this.db.prepare('INSERT INTO reports (ticket_id, payload, created_at, run_id, generation) VALUES (?, ?, ?, ?, ?)')
      .run(ticketId, payload, Date.now(), run?.runId ?? null, run?.generation ?? null)
  }

  appendReport(ticketId: string, report: Report): void {
    this.write(() => this.insertReport(ticketId, report))
  }

  latestReport(ticketId: string): StoredReport | undefined {
    return this.latestReportView(ticketId)?.report
  }

  listReports(ticketId: string, limit: number): StoredReport[] {
    return this.reportViews(ticketId, limit).map(({ report }) => report)
  }

  latestReportView(ticketId: string): ReportView | undefined {
    return this.reportViews(ticketId, 1)[0]
  }

  private reportViews(ticketId: string, limit: number): ReportView[] {
    const rows = this.db.prepare(`SELECT CAST(id AS TEXT) AS reportId, payload, run_id AS runId, generation
      FROM reports WHERE ticket_id = ? ORDER BY id DESC LIMIT ?`).all(ticketId, limit) as
      (Omit<ReportView, 'report'> & { payload: string })[]
    return rows.map(({ payload, ...identity }) => {
      const report = reportSchema.parse(JSON.parse(payload))
      const legacy = report.state === 'blocked' && !report.question?.text.trim()
      return { ...identity, report: legacy ? { ...report, legacy: true } : report }
    })
  }

  markRead(ticketId: string, reportId?: string): 200 | 404 | 409 {
    return this.write(() => {
      const { changes } = reportId === undefined
        ? this.db.prepare(markLatestRead).run(ticketId)
        : this.db.prepare(`UPDATE tickets SET last_read_report_id = ?
          WHERE id = ? AND CAST(${latestReportId} AS TEXT) = ?`).run(reportId, ticketId, reportId)
      if (changes) return 200
      return this.getTicket(ticketId) ? 409 : 404
    })
  }

  acknowledge(ticketId: string, acknowledged: boolean): 200 | 404 | 409 {
    return this.write(() => {
      const { changes } = this.db.prepare(`UPDATE tickets SET acknowledged_generation = CASE WHEN ? THEN generation END
        WHERE id = ? AND state = 'failed'`).run(Number(acknowledged), ticketId)
      if (changes) return 200
      return this.getTicket(ticketId) ? 409 : 404
    })
  }

  markBatchRead(ticketIds: readonly string[]) {
    if (!ticketIds.length || ticketIds.length > maxBatchReadSize) throw new RangeError('Invalid batch read size')
    const ids = new Set(ticketIds)
    return this.write(() => {
      const update = this.db.prepare(markLatestRead)
      const missing: string[] = []
      for (const id of ids) {
        if (!update.run(id).changes) missing.push(id)
      }
      return { read: ids.size - missing.length, missing }
    })
  }

  pendingAttention(ticketId: string): PendingAttention | undefined {
    const row = this.db.prepare(`SELECT attention_id AS attentionId, question, options FROM attention
      JOIN tickets ON ${pendingAttention} WHERE tickets.id = ? AND tickets.state = 'blocked'`).get(ticketId)
    if (!row) return
    return {
      attentionId: String(row.attentionId), question: String(row.question),
      ...(row.options !== null && { options: JSON.parse(String(row.options)) as string[] }),
    }
  }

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

  retryTicket(ticketId: string, request: RetryRequest,
    validate?: (ticket: Ticket, overrides: RetryModel) => string | undefined): ContinuationResult {
    return this.write(() => this.continueTicket(ticketId, request, 'retry', undefined, request.overrides, validate))
  }

  appendInput(ticketId: string, request: AppendInputRequest): ContinuationResult {
    return this.write(() => this.continueTicket(ticketId, request, 'input', request.text))
  }

  private continueTicket(ticketId: string, request: RetryRequest, kind: TicketInput['kind'], text?: string,
    overrides?: RetryModel, validate?: (ticket: Ticket, overrides: RetryModel) => string | undefined,
    teamRework?: TeamBinding): ContinuationResult {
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
      if (request.expectedGeneration === undefined || (ticket.kind === 'agy' && overrides.effort != null)) {
        return { status: 409, code: 'invalid_retry_model' }
      }
      const code = validate?.(ticket, overrides)
      if (code) return { status: 409, code }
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
      const audit = this.listAudit(ticketId, 20).map(({ actor, action, detail, createdAt }) => ({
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

  private reviewSummary(json: string): ReviewSummary {
    const row = JSON.parse(json)
    return { ...row, ...reviewMetadata(row) }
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
      const result = this.continueTicket(id, request, 'input', reworkText(review, checks), undefined, undefined, binding)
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
      if (ticket.state !== 'ready' || staleRun(ticket, request) || view?.reportId !== expectedReportId ||
          view.generation !== expectedGeneration || view.runId !== expectedRunId || view.report.state !== 'ready' ||
          ticket.baseCommit !== binding.baseCommit || ticket.cwd !== snapshot.cwd || ticket.repo !== snapshot.repo ||
          ticket.branch !== snapshot.branch || ticket.initiatorSession !== snapshot.initiatorSession ||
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

  continuationForTicket(ticket: Ticket): TicketInput | undefined {
    // Keep the continuation on automatic retries, handoffs and recovery. A later answer starts a new turn.
    return this.db.prepare(`SELECT kind, text, executor, attempts_before AS attemptsBefore FROM inputs
      WHERE ticket_id = ? AND generation <= ? AND generation > COALESCE((
        SELECT MAX(generation) FROM attention WHERE ticket_id = ? AND state = 'answered' AND generation < ?
      ), -1)
      ORDER BY generation DESC LIMIT 1`).get(ticket.id, ticket.generation, ticket.id, ticket.generation) as TicketInput | undefined
  }

  permissionHistory(ticketId: string) {
    // The raw audit window is capped. Find the last conclusive tool decision for each run independently.
    const rows = this.db.prepare(`
      WITH decisions AS (
        SELECT generation, actor, detail, row_number() OVER (PARTITION BY generation ORDER BY id DESC) AS rank
        FROM audit JOIN runs USING (ticket_id, generation)
        WHERE ticket_id = ? AND actor IN ('policy', 'judge', 'l3')
          AND json_valid(detail) AND json_extract(detail, '$.decision') IN ('allow', 'deny')
          -- Agy notifications are advisory except when a write outside the worktree stops execution.
          AND (kind != 'agy' OR actor != 'policy' OR action != 'tool_call' OR json_extract(detail, '$.rule') = 'write_outside_worktree')
      )
      SELECT runs.generation, kind, permissions, actor, detail FROM runs
      LEFT JOIN decisions ON decisions.generation = runs.generation AND rank = 1
      WHERE ticket_id = ? ORDER BY runs.generation DESC
    `).all(ticketId, ticketId)
    return rows.map(({ generation, kind, permissions, actor, detail }) => {
      const snapshot: RunPermissions | null = permissions ? JSON.parse(String(permissions)) : null
      const verdict = detail ? JSON.parse(String(detail)) as {
        tool: string; decision: 'allow' | 'deny'; revision?: number | 'unknown'; reason?: string; reasonCode?: string; rule?: string
      } : null
      return {
        generation: Number(generation), kind: kind as AgentKind, snapshot,
        verdict: verdict && {
          tier: actor === 'policy' ? 'L0' : actor === 'l3' ? 'L3' : 'L2',
          tool: verdict.tool, decision: verdict.decision,
          revision: typeof verdict.revision === 'number' ? verdict.revision : null,
          reason: verdict.reason ?? verdict.reasonCode ?? verdict.rule,
        },
      }
    })
  }

  listAudit(ticketId: string, limit: number): AuditEntry[] {
    const rows = this.db.prepare(`SELECT actor, action, detail, created_at AS createdAt,
      CASE WHEN actor IN ('judge', 'l3') AND json_valid(detail) THEN json_extract(detail, '$.revision') END AS revision
      FROM audit WHERE ticket_id = ? ORDER BY id DESC LIMIT ?`).all(ticketId, limit) as unknown as AuditEntry[]
    return rows.map(({ revision, ...entry }) => ({
      ...entry, ...(['judge', 'l3'].includes(entry.actor) && { revision: typeof revision === 'number' ? revision : 'unknown' }),
    }))
  }

  private insertAudit(ticketId: string, actor: string, action: string, detail: string): void {
    this.db.prepare(`INSERT INTO audit (ticket_id, actor, action, detail, created_at, generation)
      SELECT id, ?, ?, ?, ?, generation FROM tickets WHERE id = ?`)
      .run(redact(actor), redact(action), redactDetail(detail), Date.now(), ticketId)
  }

  appendAudit(ticketId: string, actor: string, action: string, detail: string): void {
    this.write(() => this.insertAudit(ticketId, actor, action, detail))
  }

  private saveResult(id: string, state: RunCompletionState, report: ResultReport, detail: string, run: RunIdentity,
    queuedGeneration?: number): void {
    const ticket = this.saveTicket(id, { state })
    this.insertReport(id, report, run)
    const withdrawn = this.db.prepare("UPDATE attention SET state = 'withdrawn' WHERE ticket_id = ? AND state = 'pending' RETURNING attention_id")
      .get(id)
    if (withdrawn) this.insertAudit(id, 'host', 'withdrawn', JSON.stringify({ attentionId: withdrawn.attention_id }))
    const question = report.question
    if (state === 'blocked' && queuedGeneration === undefined && question?.text.trim()) {
      this.db.prepare(`INSERT INTO attention (attention_id, ticket_id, run_id, generation, question, options, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`)
        .run(randomUUID(), id, run.runId, run.generation, redact(question.text), question.options ? redactedJson(question.options) : null, Date.now())
    }
    this.insertAudit(id, 'scheduler', state, ticket.mode === 'plan'
      ? JSON.stringify({ mode: ticket.mode, summary: detail, plan: report.plan })
      : detail)
    this.enqueueResult(ticket, queuedGeneration === undefined ? run.runId : `queued.${id}.${queuedGeneration}`, report)
  }

  finishRun(runId: string, state: RunCompletionState, report: ResultReport, detail: string, cancelId?: string, transient?: string): boolean {
    return this.write(() => {
      if (!this.isRunCurrent(runId)) return false
      if (cancelId) this.finishCancellation(cancelId, true)
      this.endRun(runId, state, detail)
      const run = this.getRun(runId)!
      const { ticketId } = run
      if (transient && state === 'failed') this.insertAudit(ticketId, 'foreman', 'team_transient', transient)
      this.saveResult(ticketId, state, report, detail, run)
      if (state === 'waiting') this.db.prepare('UPDATE tickets SET current_run_id = NULL WHERE id = ?').run(ticketId)
      return true
    })
  }

  finishQueued(expected: Ticket, hostId: string, state: RunCompletionState, report: ResultReport, detail: string, cancelId?: string): RunIdentity | undefined {
    return this.write(() => {
      const ticket = this.queuedTicket(expected)
      if (!ticket) return
      if (cancelId) this.finishCancellation(cancelId, true)
      return this.saveQueuedResult(ticket, hostId, state, report, detail)
    })
  }

  private saveQueuedResult(ticket: Ticket, hostId: string, state: RunCompletionState, report: ResultReport, detail: string): RunIdentity {
    const pending = this.pendingRun(ticket)
    const generation = pending?.generation ?? this.queuedGeneration(ticket)
    const runId = pending?.runId ?? this.insertRun(ticket, hostId, null, generation)
    if (!pending) {
      this.db.prepare('UPDATE tickets SET current_run_id = NULL, generation = ? WHERE id = ?').run(generation, ticket.id)
    }
    this.endRun(runId, state, detail)
    const run = { runId, generation }
    this.saveResult(ticket.id, state, report, detail, run, ticket.generation)
    return run
  }

  // The team owner has probed the old process (or found an unlaunched reservation).
  // Fence the observation against another writer before ending a run or reclaiming tokens.
  settleTeamTicket(expected: Ticket, observed: ExecutionRun | undefined, leases: PathLease[],
    state?: 'failed' | 'cancelled', reason = '') {
    return this.write(() => {
      const ticket = this.getTicket(expected.id)
      if (!ticket || ticket.state !== expected.state || ticket.currentRunId !== expected.currentRunId ||
          ticket.generation !== expected.generation) return false
      const run = ticket.currentRunId ? this.getRun(ticket.currentRunId) : this.runForTicket(ticket)
      if (!isDeepStrictEqual(run, observed) || this.hasRunInWorktree(ticket, ticket.cwd, run?.runId)) return false
      const held = this.listPathLeases().filter(row => row.ticketId === ticket.id)
      if (held.length !== leases.length || held.some(row =>
        row.expiresAt === frozenExpiry || !leases.some(old => isDeepStrictEqual(old, row)))) return false
      if (state) {
        const report: ResultReport = { state: state === 'failed' ? 'failed' : 'dropped', summary: redact(reason).slice(0, 400) }
        if (run) {
          if (run.ticketId !== ticket.id || run.generation !== ticket.generation) return false
          if (run.finishedAt === null) this.endRun(run.runId, state, reason)
          this.saveResult(ticket.id, state, report, reason, run)
        } else {
          if (ticket.currentRunId) return false
          this.saveTicket(ticket.id, { state })
          this.insertReport(ticket.id, report)
          this.insertAudit(ticket.id, 'host', state, reason)
        }
      }
      if (held.length) this.releasePathLease(held.map(row => row.token))
      return true
    })
  }

  requestCancellation(ticketId: string, hostId: string, reason: string, request: CancelRequest,
    job?: { ticket: Ticket; runId?: string; stopping: boolean }): boolean | 'abort' | 'stale' | { currentGeneration: number } {
    return this.write(() => {
      const ticket = this.getTicket(ticketId)
      if (!ticket) return false
      const { requestId } = request
      const conflict = { currentGeneration: ticket.generation }
      if (requestId) {
        const replay = this.db.prepare('SELECT ticket_id, cancelled FROM cancellations WHERE request_id = ?').get(requestId)
        if (replay) return replay.ticket_id === ticketId && replay.cancelled !== null ? !!replay.cancelled : conflict
        if (this.db.prepare('SELECT 1 FROM inputs WHERE request_id = ? UNION ALL SELECT 1 FROM reviews WHERE request_id = ?')
          .get(requestId, requestId)) return conflict
      }
      if (staleRun(ticket, request)) return conflict
      if (job && (job.runId ? ticket.state !== 'running' || ticket.currentRunId !== job.runId
        : !this.queuedTicket(job.ticket))) return 'stale'
      // Reserve the ID before signalling the process. Settlement commits the result with the report.
      if (requestId) this.db.prepare('INSERT INTO cancellations (ticket_id, request_id) VALUES (?, ?)').run(ticketId, requestId)
      if (job && !job.stopping) return 'abort'
      const cancelled = !job && ticket.state === 'queued' && !ticket.currentRunId
      if (cancelled) {
        this.saveQueuedResult(ticket, hostId, 'cancelled', { state: 'dropped', summary: redact(reason).slice(0, 400) }, `cancelled: ${reason}`)
      }
      if (requestId) this.finishCancellation(requestId, cancelled)
      return cancelled
    })
  }

  finishCancellation(requestId: string, cancelled: boolean): void {
    this.db.prepare('UPDATE cancellations SET cancelled = ? WHERE request_id = ? AND cancelled IS NULL').run(Number(cancelled), requestId)
  }

  hasLaunched(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM runs WHERE ticket_id = ? AND prompt_version IS NOT NULL LIMIT 1').get(id)
  }

  wasRecovered(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM audit WHERE ticket_id = ? AND action = 'recovered' LIMIT 1").get(id)
  }

  recoverRun(runId: string, result: RunProbe | ProbeDetails): boolean {
    return this.write(() => {
      if (!this.isRunCurrent(runId)) return false
      const run = this.getRun(runId)!
      this.applyProbe(this.requireTicket(run.ticketId), run, result)
      return true
    })
  }

  listBlockedForRecheck(): Ticket[] {
    return this.db.prepare(`SELECT ${ticketColumns} FROM tickets WHERE state = 'blocked'
      AND EXISTS (SELECT 1 FROM runs WHERE run_id = tickets.current_run_id AND finished_at IS NULL AND outcome IN ('alive', 'unknown'))
      AND NOT EXISTS (SELECT 1 FROM attention WHERE ${pendingAttention})
      ORDER BY created_at, rowid`).all().map(toTicket)
  }

  recheckRun(ticketId: string, runId: string, result: RunProbe | ProbeDetails): { reason: string; queued?: Ticket } | undefined {
    return this.write(() => {
      const ticket = this.getTicket(ticketId)
      if (ticket?.state !== 'blocked' || ticket.currentRunId !== runId || this.pendingAttention(ticketId)) return
      const run = this.getRun(runId)
      if (!run || run.ticketId !== ticketId || run.generation !== ticket.generation ||
          run.finishedAt !== null || (run.outcome !== 'alive' && run.outcome !== 'unknown')) return
      return this.applyProbe(ticket, run, result)
    })
  }

  private applyProbe(ticket: Ticket, run: ExecutionRun, observation: RunProbe | ProbeDetails): { reason: string; queued?: Ticket } {
    const { id: ticketId } = ticket
    const { runId, pid } = run
    const rechecking = ticket.state === 'blocked'
    const details = typeof observation === 'string' ? { probe: observation } : observation
    const result = details.probe
    if (result === 'gone' && this.teamBinding(ticketId) !== undefined) throw new Error('Static ticket cannot be requeued')
    if (result === 'gone' && this.db.prepare('SELECT 1 FROM path_leases WHERE ticket_id = ? AND expires_at = ?')
      .get(ticketId, frozenExpiry)) throw new Error('Frozen paths require host inspection')
    if (result === 'gone') {
      if (run.dsTurn && details.endSeq !== undefined) {
        this.db.prepare('UPDATE runs SET ds_turn = ? WHERE run_id = ?')
          .run(JSON.stringify({ ...run.dsTurn, endSeq: details.endSeq }), runId)
      }
      const reason = '已确认上一轮执行结束，安全重排'
      this.endRun(runId, 'recovered', reason)
      this.db.prepare('DELETE FROM path_leases WHERE ticket_id = ? AND run_id = ?').run(ticketId, runId)
      if (rechecking) {
        this.withdrawDeliveries(ticketId)
        this.changedTickets.add(ticketId)
        // With no current binding, beginRun uses the reserved generation.
        this.db.prepare(`UPDATE tickets SET state = 'queued', generation = ?, current_run_id = NULL, updated_at = ?
          WHERE id = ?`).run(ticket.generation + 1, Date.now(), ticketId)
      } else {
        this.saveTicket(ticketId, { state: 'queued' })
      }
      this.insertAudit(ticketId, 'host', 'recovered', JSON.stringify({ runId, result, reason }))
      return { reason, queued: this.requireTicket(ticketId) }
    }
    const reason = details.reason ?? (result === 'alive'
      ? `上一轮执行进程仍存活${pid === null ? '' : `（pid ${pid}）`}，请核查后再恢复`
      : '无法确认上一轮是否结束，待核查')
    this.db.prepare('UPDATE runs SET outcome = ?, reason = ? WHERE run_id = ?').run(result, reason, runId)
    const blocked = this.saveTicket(ticketId, { state: 'blocked' })
    const report = { state: 'blocked', summary: reason } as const
    if (!rechecking || run.reason !== reason) this.insertReport(ticketId, report, run)
    this.insertAudit(ticketId, 'host', rechecking ? 'recheck_blocked' : 'recovery_blocked',
      JSON.stringify({ runId, result, reason }))
    if (!rechecking) this.enqueueResult(blocked, runId, report)
    return { reason }
  }

  recoverLegacyRun(ticketId: string): Ticket | undefined {
    return this.write(() => {
      const ticket = this.getTicket(ticketId)
      if (ticket?.state !== 'running' || ticket.currentRunId || ticket.generation !== 0) return
      const queued = this.saveTicket(ticketId, { state: 'queued' })
      this.insertAudit(ticketId, 'host', 'recovered', 'legacy: host restarted while running')
      return queued
    })
  }
}
