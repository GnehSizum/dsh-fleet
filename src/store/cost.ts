import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { DatabaseSync } from 'node:sqlite'
import { redact } from '../app/redact.ts'
import type { ScopeTier } from '../app/verifier.ts'
import type { Usage } from '../reports/schema.ts'
import type { Ticket } from './types.ts'

type WorkerStage = 'builder' | 'retry' | 'fallback'
type Stage = WorkerStage | 'evidence' | 'verifier' | 'review' | 'judge' | 'notification'
export type TokenSummary = { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null }

export interface CostEvent {
  runId: string
  stage: Exclude<Stage, WorkerStage>
  eventId: string
  requestId?: string
  target?: string
  startedAt: number
  durationMs: number
  failed: boolean
  usage?: TokenSummary
  scopeTier?: ScopeTier
  patchBytes?: number
  contextBytes?: number
  verifierInputBytes?: number
  cacheHit?: boolean
  snapshotHit?: boolean
  replay?: boolean
}

export const tokenSums = `sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
  sum(total_tokens) AS totalTokens`

// The ticket cap historically prefers a reported total. Per-run reservations also
// protect against a total smaller than the two counters. Apply this per step,
// before SUM: a complete step must not hide a partial one in the same run.
export function knownTokens(db: DatabaseSync, ticketId: string, source?: UsageSource, runId?: string): number | null {
  return db.prepare(`SELECT sum(CASE WHEN ? IS NULL THEN coalesce(total_tokens, input_tokens, output_tokens)
      WHEN coalesce(total_tokens, input_tokens, output_tokens) IS NULL THEN NULL
      ELSE max(coalesce(total_tokens, 0), coalesce(input_tokens, 0) + coalesce(output_tokens, 0)) END) AS known
    FROM runs JOIN run_usage USING (run_id) WHERE ticket_id = ? AND (? IS NULL OR source = ?)
      AND (? IS NULL OR run_id = ?)`)
    .get(runId ?? null, ticketId, source ?? null, source ?? null, runId ?? null, runId ?? null)!.known as number | null
}

// DSH separates cached and uncached prompt tokens. A provider total already includes both.
export function dshUsage(usage: TokenUsage): Usage {
  const { inputTokens, outputTokens, totalTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage
  return { inputTokens: inputTokens + cacheReadTokens + cacheWriteTokens, outputTokens, totalTokens }
}

export function tokens(usage: Usage): TokenSummary {
  const count = (value?: number) => value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null
  const inputTokens = count(usage.inputTokens)
  const outputTokens = count(usage.outputTokens)
  const totalTokens = count(usage.totalTokens) ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null)
  return { inputTokens, outputTokens, totalTokens }
}

// An absent measurement is different from a measured zero.
function addKnown(sum: number | null, value: number | null) {
  return value === null ? sum : (sum ?? 0) + value
}

export function sumKnown(values: Iterable<number | null>) {
  let sum: number | null = null
  let missing = 0
  for (const value of values) {
    if (value === null) missing++
    else sum = addKnown(sum, value)
  }
  return { sum, missing }
}

export function sumTokens(rows: Iterable<TokenSummary>): TokenSummary {
  const result = tokens({})
  for (const row of rows) {
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
      result[key] = addKnown(result[key], row[key])
    }
  }
  return result
}

export function insertCost(db: DatabaseSync, event: CostEvent) {
  const { runId, stage, eventId, requestId, startedAt, durationMs, failed, usage, scopeTier,
    patchBytes, contextBytes, verifierInputBytes, cacheHit, snapshotHit, replay } = event
  return db.prepare(`INSERT INTO cost_events (run_id, stage, event_id, request_id, started_at, duration_ms, failed,
    input_tokens, output_tokens, total_tokens, scope_tier, patch_bytes, context_bytes, verifier_input_bytes,
    cache_hit, snapshot_hit, replay, target)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE run_id = ?)
    ON CONFLICT(run_id, stage, event_id) DO NOTHING`)
    .run(runId, stage, eventId, requestId ?? null, startedAt, durationMs, Number(failed),
      usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.totalTokens ?? null, scopeTier ?? null,
      patchBytes ?? null, contextBytes ?? null, verifierInputBytes ?? null,
      cacheHit === undefined ? null : Number(cacheHit), snapshotHit === undefined ? null : Number(snapshotHit),
      Number(!!replay), event.target ?? null, runId).changes > 0
}

export type CostRow = TokenSummary & {
  partialUsage?: true
  eventId: string; runId: string; generation: number; stage: Stage; requestId: string | null; target: string
  startedAt: number; durationMs: number; failed: boolean; contextBytes: number | null
  patchBytes?: number | null; verifierInputBytes?: number | null; scopeTier?: string | null
  cacheHit?: boolean | null; snapshotHit?: boolean | null; replay?: boolean
}

type UsageSource = 'executor' | 'notification'
interface UsageReader {
  knownTokens(ticketId: string, source: UsageSource, runId: string): number | null
  costSummary(ticketId: string, filter: CostFilter): { events: CostRow[] } | undefined
}

// Executor steps are already charged by run_usage. A delivery event can also
// have separate step rows. Only fall back to its event when these are absent.
export function knownUsage(store: UsageReader, ticketId: string, runId: string,
  events = store.costSummary(ticketId, { runId })?.events ?? []) {
  const executor = store.knownTokens(ticketId, 'executor', runId)
  const notices = store.knownTokens(ticketId, 'notification', runId)
  const amounts = [executor, notices]
  for (const event of events) {
    if (event.replay || ['builder', 'retry', 'fallback'].includes(event.stage) ||
        (event.stage === 'notification' && notices !== null)) continue
    const { inputTokens, outputTokens, totalTokens } = event
    if (totalTokens !== null || inputTokens !== null || outputTokens !== null) {
      amounts.push(Math.max(totalTokens ?? 0, (inputTokens ?? 0) + (outputTokens ?? 0)))
    }
  }
  return sumKnown(amounts).sum
}

export function usageSince(known: number | null, settled: number | null) {
  return known === null ? 0 : Math.max(0, known - (settled ?? 0))
}

export type CostFilter = Partial<Pick<CostRow, 'generation' | 'runId' | 'stage' | 'requestId'>>

function workerCosts(db: DatabaseSync, ticketId: string, now: number) {
  // Group first so multiple DSH steps never multiply run wall time or prompt bytes.
  type Run = TokenSummary & {
    missingTotals: number
    runId: string; generation: number; target: string; outcome: string | null; requestId: string | null
    startedAt: number | null; finishedAt: number | null; contextBytes: number | null; inputKind: string | null
  }
  const runs = db.prepare(`SELECT r.run_id AS runId, r.generation, r.kind AS target, r.outcome,
      r.started_at AS startedAt, r.finished_at AS finishedAt, r.context_bytes AS contextBytes,
      i.kind AS inputKind, coalesce(i.request_id, a.request_id) AS requestId,
      sum(u.input_tokens) AS inputTokens, sum(u.output_tokens) AS outputTokens, sum(u.total_tokens) AS totalTokens,
      count(u.run_id) - count(u.total_tokens) AS missingTotals
    FROM runs r LEFT JOIN run_usage u ON u.run_id = r.run_id AND u.source = 'executor'
    LEFT JOIN inputs i ON i.ticket_id = r.ticket_id AND i.generation = r.generation
    LEFT JOIN attention a ON a.ticket_id = r.ticket_id AND a.generation = r.generation - 1 AND a.state = 'answered'
    WHERE r.ticket_id = ? GROUP BY r.run_id ORDER BY r.generation`).all(ticketId) as Run[]
  let requestId: string | null = null
  return runs.map(({ outcome, inputKind, finishedAt, missingTotals, ...run }, index): CostRow => {
    const previous = runs[index - 1]?.outcome
    const stage = previous === 'fallback' ? 'fallback'
      : previous === 'retry' || previous === 'recovered' || inputKind === 'retry' ? 'retry' : 'builder'
    requestId = run.requestId ?? (stage === 'builder' ? null : requestId)
    return { ...run, eventId: run.runId, stage, requestId: requestId && redact(requestId), startedAt: run.startedAt ?? finishedAt ?? now,
      ...(missingTotals && run.totalTokens !== null ? { partialUsage: true } : {}),
      durationMs: run.startedAt === null ? 0 : Math.max(0, (finishedAt ?? now) - run.startedAt),
      failed: outcome !== null && ['failed', 'retry', 'fallback', 'cancelled', 'dropped', 'recovered'].includes(outcome) }
  })
}

function summarize(rows: CostRow[]) {
  const failed = rows.filter(row => row.failed)
  const duration = (events: CostRow[]) => events.reduce((ms, row) => ms + row.durationMs, 0)
  return {
    count: rows.length, durationMs: duration(rows), ...sumTokens(rows),
    unknownUsage: rows.filter(row => row.partialUsage ||
      (row.totalTokens === null && row.stage !== 'evidence' && row.stage !== 'review')).length,
    failed: { count: failed.length, durationMs: duration(failed), ...sumTokens(failed) },
    cacheHit: rows.filter(row => row.cacheHit).length,
    snapshotHit: rows.filter(row => row.snapshotHit).length,
    bytes: {
      context: rows.reduce((sum, row) => sum + (row.contextBytes ?? 0), 0),
      patch: rows.reduce((sum, row) => sum + (row.patchBytes ?? 0), 0),
      verifierInput: rows.reduce((sum, row) => sum + (row.verifierInputBytes ?? 0), 0),
    },
  }
}

export function summarizeEvents(events: CostRow[]) {
  const byStage = (stage: Stage) => summarize(events.filter(row => row.stage === stage))
  return {
    total: summarize(events),
    stages: {
      builder: byStage('builder'), retry: byStage('retry'), fallback: byStage('fallback'),
      evidence: byStage('evidence'), verifier: byStage('verifier'), review: byStage('review'), judge: byStage('judge'),
      notification: byStage('notification'),
    },
  }
}

export function summarizeCost(db: DatabaseSync, ticket: Ticket, filter?: CostFilter) {
  const now = Date.now()
  const rows = workerCosts(db, ticket.id, now)
  type Stored = Omit<CostRow, 'partialUsage' | 'failed' | 'cacheHit' | 'snapshotHit' | 'replay'> & {
    missingAttempt: number; failed: number; cacheHit: number | null; snapshotHit: number | null; replay: number
  }
  const recorded = db.prepare(`SELECT e.event_id AS eventId, e.run_id AS runId, r.generation, e.stage, e.request_id AS requestId,
      coalesce(e.target, CASE e.stage WHEN 'verifier' THEN 'unknown' WHEN 'notification' THEN 'session' ELSE 'host' END)
        AS target, e.started_at AS startedAt, e.duration_ms AS durationMs, e.failed,
      e.input_tokens AS inputTokens, e.output_tokens AS outputTokens, e.total_tokens AS totalTokens,
      CASE WHEN e.stage = 'verifier' AND e.total_tokens IS NOT NULL THEN EXISTS (
        SELECT 1 FROM audit a WHERE a.ticket_id = r.ticket_id AND a.action = 'usage_missing' AND a.actor = 'verifier'
          AND CASE WHEN json_valid(a.detail) THEN json_extract(a.detail, '$.eventId') = e.event_id END
      ) END AS missingAttempt,
      e.scope_tier AS scopeTier, e.patch_bytes AS patchBytes, e.context_bytes AS contextBytes,
      e.verifier_input_bytes AS verifierInputBytes, e.cache_hit AS cacheHit, e.snapshot_hit AS snapshotHit, e.replay
    FROM runs r JOIN cost_events e USING (run_id) WHERE r.ticket_id = ? ORDER BY e.rowid`).all(ticket.id) as Stored[]
  for (const { missingAttempt, ...row } of recorded) {
    rows.push({ ...row, ...(missingAttempt && { partialUsage: true as const }), failed: !!row.failed, replay: !!row.replay,
      cacheHit: row.cacheHit === null ? null : !!row.cacheHit,
      snapshotHit: row.snapshotHit === null ? null : !!row.snapshotHit })
  }
  const deliveries = new Map(rows.filter(row => row.stage === 'notification' && !row.failed).map(row => [row.runId, row]))
  const notices = db.prepare(`SELECT r.run_id AS runId, r.generation, r.finished_at AS startedAt,
      sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens, sum(total_tokens) AS totalTokens,
      count(*) - count(total_tokens) AS missingTotals
    FROM runs r JOIN run_usage USING (run_id) WHERE ticket_id = ? AND source = 'notification'
    GROUP BY r.run_id`).all(ticket.id) as
    (TokenSummary & { runId: string; generation: number; startedAt: number | null; missingTotals: number })[]
  for (const { missingTotals, ...notice } of notices) {
    const partial = missingTotals && notice.totalTokens !== null ? { partialUsage: true as const } : {}
    const delivery = deliveries.get(notice.runId)
    if (delivery) {
      const { inputTokens, outputTokens, totalTokens } = notice
      Object.assign(delivery, { inputTokens, outputTokens, totalTokens, ...partial })
    } else rows.push({ ...notice, ...partial, eventId: notice.runId, stage: 'notification', target: 'session',
      startedAt: notice.startedAt ?? now, durationMs: 0,
      requestId: null, failed: false, contextBytes: null })
  }
  const keys = Object.keys(filter ?? {}) as (keyof CostFilter)[]
  const selected = rows.filter(row => keys.every(key => row[key] === filter?.[key]))
  const events = selected.filter(row => !row.replay)
  const { total, stages } = summarizeEvents(events)
  // Ticket wall time includes queues and gaps, once. A filtered view spans only its matching work.
  let start = keys.length ? Infinity : ticket.createdAt
  let end = keys.length ? 0 : ['running', 'queued'].includes(ticket.state) ? now : ticket.updatedAt
  for (const event of events) {
    start = Math.min(start, event.startedAt)
    end = Math.max(end, event.startedAt + event.durationMs)
  }
  return {
    ticketId: ticket.id, target: ticket.kind, generation: filter?.generation ?? ticket.generation,
    total: { ...total, durationMs: Math.max(0, end - start) }, stages,
    replay: { verify: selected.filter(row => row.replay && row.stage === 'verifier').length,
      review: selected.filter(row => row.replay && row.stage === 'review').length },
    events,
  }
}
