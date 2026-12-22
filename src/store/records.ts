import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Changes } from '../changes.ts'
import { maxBatchReadSize, supportsReadOnly, type AgentKind } from '../contracts.ts'
import type { WriteScope } from '../executors/adapter.ts'
import { contextSchema } from '../app/context.ts'
import { redact, redactDetail, redactedJson } from '../app/redact.ts'
import type { DeliveryHealth } from '../app/health.ts'
import { reportSchema, type Report, type Usage } from '../reports/schema.ts'
import {
  insertCost, tokenSums, knownTokens, summarizeCost, tokens, type CostEvent, type CostFilter,
  type TokenSummary,
} from './cost.ts'
import { migrateDatabase } from './schema.ts'
import type {
  TicketQuery, Ticket, RunPermissions, PendingAttention, StoredReport, RunIdentity, ReportView, AuditEntry,
  TeamBinding, NewTicket, TicketUpdate, TicketFilter, DeliveryInput, ClaimedDelivery, DeliveryStatus,
  ResultReport, ResultDelivery,
} from './types.ts'
import {
  stuckDelivery, droppedDelivery, ticketColumns, pendingAttention, latestReportId, markLatestRead, toTicket,
  queryPending, queryTickets, ticketSummary,
} from './tickets.ts'

export const permanentDeliveryErrors = new Set(['session/not-found', 'session/deleted', 'session/worker'])
const deliveryLeaseMs = 60_000

// All record, run and review operations use this instance and its outermost transaction.
export abstract class TicketRecords {
  readonly changes: Changes
  readonly teamChanges: Changes
  protected changedTickets = new Set<string>()
  protected readonly db: DatabaseSync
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

  protected write<T>(operation: () => T, mode: 'read' | 'write' = 'write'): T {
    if (this.db.isTransaction) return operation()
    this.db.exec(mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE')
    let result: T
    const tickets = this.changedTickets = new Set<string>()
    try {
      result = operation()
      if (result instanceof Promise) throw new Error('Expected synchronous SQLite transaction')
      if (mode === 'write' && tickets.size) this.recordChangeEvents(tickets)
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
    for (const id of tickets) this.changes.publish(id)
    return result
  }

  private recordChangeEvents(ids: Set<string>): void {
    const select = this.db.prepare('SELECT id, state, generation FROM tickets WHERE id = ?')
    const insert = this.db.prepare('INSERT INTO change_events (ticket_id, state, generation, created_at) VALUES (?, ?, ?, ?)')
    const now = Date.now()
    for (const id of ids) {
      const row = select.get(id) as { id: string; state: string; generation: number } | undefined
      if (row) insert.run(row.id, row.state, row.generation, now)
    }
    this.db.prepare(`DELETE FROM change_events WHERE seq <= (
      SELECT seq FROM change_events ORDER BY seq DESC LIMIT 1 OFFSET 500)`).run()
  }

  changeEvents(after: number, limit = 100, session?: string) {
    const range = this.db.prepare('SELECT COALESCE(MIN(seq), 0) AS oldest, COALESCE(MAX(seq), 0) AS latest FROM change_events')
      .get() as { oldest: number; latest: number }
    const resetRequired = after < 0 || after > range.latest || (range.oldest > 0 && after < range.oldest - 1)
    if (resetRequired) return { cursor: range.latest, latest: range.latest, oldest: range.oldest, resetRequired: true, events: [] }
    const rows = this.db.prepare(`SELECT e.seq, e.ticket_id AS ticketId, e.state, e.generation, e.created_at AS at,
        t.initiator_session AS initiatorSession FROM change_events e LEFT JOIN tickets t ON t.id = e.ticket_id
        WHERE e.seq > ? ORDER BY e.seq LIMIT ?`).all(after, Math.max(1, Math.min(200, Math.trunc(limit)))) as
      { seq: number; ticketId: string; state: string; generation: number; at: number; initiatorSession: string | null }[]
    return { cursor: rows.at(-1)?.seq ?? after, latest: range.latest, oldest: range.oldest, resetRequired: false,
      events: rows.filter(row => session === undefined || row.initiatorSession === session)
        .map(({ initiatorSession: _, ...event }) => event) }
  }

  getSetting(key: string): string | undefined {
    return this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value as string | undefined
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value)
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

  hasLegacyOverrides(): boolean {
    if (this.db.prepare("SELECT 1 FROM settings WHERE key IN ('fleet.models', 'fleet.prompt', 'fleet.judge')").get()) return true
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_models'").get()) return false
    return !!this.db.prepare('SELECT 1 FROM session_models LIMIT 1').get()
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

  listAudit(ticketId: string, limit: number, scope: 'all' | 'evidence' = 'all'): AuditEntry[] {
    const rows = this.db.prepare(`SELECT actor, action, detail, created_at AS createdAt,
      CASE WHEN actor IN ('judge', 'l3') AND json_valid(detail) THEN json_extract(detail, '$.revision') END AS revision
      FROM audit WHERE ticket_id = ? AND (? = 'all' OR actor != 'scheduler' OR action != 'sandbox_launch')
      ORDER BY id DESC LIMIT ?`).all(ticketId, scope, limit) as unknown as AuditEntry[]
    return rows.map(({ revision, ...entry }) => ({
      ...entry, ...(['judge', 'l3'].includes(entry.actor) && { revision: typeof revision === 'number' ? revision : 'unknown' }),
    }))
  }

  hasAgyIsolationReceipt(ticketId: string, runId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM audit WHERE ticket_id = ? AND actor = 'agy' AND action = 'bwrap-worktree' AND detail = ? LIMIT 1`)
      .get(ticketId, runId)
  }

  protected insertAudit(ticketId: string, actor: string, action: string, detail: string): void {
    this.db.prepare(`INSERT INTO audit (ticket_id, actor, action, detail, created_at, generation)
      SELECT id, ?, ?, ?, ?, generation FROM tickets WHERE id = ?`)
      .run(redact(actor), redact(action), redactDetail(detail), Date.now(), ticketId)
  }

  appendAudit(ticketId: string, actor: string, action: string, detail: string): void {
    this.write(() => this.insertAudit(ticketId, actor, action, detail))
  }

  delegationRequest(initiatorSession: string, requestId: string) {
    return this.db.prepare('SELECT fingerprint, ticket_id AS ticketId FROM delegation_requests WHERE initiator_session = ? AND request_id = ?')
      .get(initiatorSession, requestId) as { fingerprint: string; ticketId: string } | undefined
  }

  createTicket(input: NewTicket, note?: string, team?: TeamBinding, request?: { initiatorSession: string; requestId: string; fingerprint: string }): Ticket {
    const mode = input.mode ?? 'implement'
    if (mode === 'plan' && !supportsReadOnly(input.kind)) throw new Error('mode="plan" requires kind="codex" or "grok"')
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
      if (request) this.db.prepare('INSERT INTO delegation_requests (initiator_session, request_id, fingerprint, ticket_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(request.initiatorSession, request.requestId, request.fingerprint, input.id, now)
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

  hasTruncatedEvidence(ticketId: string, reportId: string, digest: string) {
    return !!this.db.prepare(`SELECT 1 FROM audit WHERE ticket_id = ? AND actor = 'host' AND action = 'gate0'
      AND json_valid(detail) AND json_extract(detail, '$.reportId') = ?
      AND json_extract(detail, '$.evidenceDigest') = ? AND json_type(detail, '$.truncated') = 'true' LIMIT 1`)
      .get(ticketId, reportId, digest)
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

  protected requireTicket(id: string): Ticket {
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

  queryTickets(query: TicketQuery = {}, ticketId?: string) {
    return queryTickets(this.db, query, ticketId)
  }

  pending(session: string) {
    return queryPending(this.db, session)
  }

  protected saveTicket(id: string, patch: TicketUpdate): Ticket {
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

  protected queuedTicket(expected: Ticket): Ticket | undefined {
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

  deleteTicket(id: string): boolean {
    return this.write(() => {
      this.withdrawDeliveries(id)
      this.changedTickets.add(id)
      return this.db.prepare('DELETE FROM tickets WHERE id = ?').run(id).changes > 0
    })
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

  protected withdrawDeliveries(ticketId: string, runKey?: string): void {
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

  protected enqueueResult(ticket: Ticket, runKey: string, report: ResultReport): void {
    const delivery = this.deliveryForResult?.(ticket, runKey, report)
    if (delivery) this.enqueueDelivery(delivery)
  }

  notificationRun(session: string, message: string, ticketId: string, generation: number) {
    const row = this.db.prepare(`SELECT r.run_id FROM deliveries d JOIN reports r ON r.id = d.report_id
      WHERE d.ticket_id = ? AND d.generation = ? AND d.session_id = ? AND d.message_id = ?
        AND d.state IN ('sending', 'delivered')`).get(ticketId, generation, session, message)
    return row?.run_id as string | undefined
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
    return knownTokens(this.db, ticketId, source, runId)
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
    // A sequenced DSH attempt with no counters is an observed gap, recoverable by a late snapshot.
    if (seq === -1 && input === null && output === null && total === null) return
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

  protected insertReport(ticketId: string, report: ResultReport, run?: RunIdentity): void {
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

}
