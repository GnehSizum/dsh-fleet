import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { supportsReadOnly } from '../contracts.ts'
import type { DsTurn, ProbeDetails, RunProbe } from '../executors/adapter.ts'
import { renderContext } from '../app/context.ts'
import { sandboxLaunchSchema, type IsolationReceipt } from '../app/sandbox.ts'
import { redact, redactedJson } from '../app/redact.ts'
import type { ExecutionConfig } from '../app/model-settings.ts'
import type { PromptMetadata } from '../app/prompt.ts'
import type { CancelRequest, ExpectedRun } from '../app/requests.ts'
import { pathLeaseScopes, pathsConflict } from '../worktree/path-leases.ts'
import {
  type Ticket, type RunPermissions, frozenExpiry, type PathLease, type ExecutionRun, type RunIdentity,
  type Fallback, type TicketUpdate, type RunCompletionState, type ResultReport,
} from './types.ts'
import { ticketColumns, pendingAttention, toTicket } from './tickets.ts'
import { TicketRecords } from './records.ts'

export function staleRun(ticket: Ticket, expected: ExpectedRun): boolean {
  return (expected.expectedGeneration !== undefined && expected.expectedGeneration !== ticket.generation) ||
    (expected.expectedRunId !== undefined && expected.expectedRunId !== (ticket.currentRunId ?? null))
}

export abstract class RunStore extends TicketRecords {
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

  recordSandboxReceipt(runId: string, receipt: IsolationReceipt): void {
    this.write(() => {
      if (!this.isRunCurrent(runId)) return
      const run = this.getRun(runId)!
      if (run.kind !== receipt.runtime) throw Error('Sandbox runtime mismatch')
      const detail = sandboxLaunchSchema.parse({ schemaVersion: 1, runId, receipt })
      this.insertAudit(run.ticketId, 'scheduler', 'sandbox_launch', JSON.stringify(detail))
    })
  }

  sandboxReceipt(ticketId: string, runId: string): IsolationReceipt | undefined {
    const row = this.db.prepare(`SELECT a.detail, r.kind FROM audit a JOIN runs r USING (ticket_id, generation)
      WHERE a.ticket_id = ? AND r.run_id = ? AND a.actor = 'scheduler' AND a.action = 'sandbox_launch'
      ORDER BY a.id DESC LIMIT 1`).get(ticketId, runId)
    if (!row) return
    try {
      const detail = sandboxLaunchSchema.safeParse(JSON.parse(String(row.detail))).data
      if (detail?.runId === runId && detail.receipt.runtime === row.kind) return detail.receipt
    } catch {
      // Malformed or legacy audit detail cannot establish a launch.
    }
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
      if (!supportsReadOnly(to) && (mode === 'plan' || writeScope === 'read-only')) throw new Error('降级会放宽写权限')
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
