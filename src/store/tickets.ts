import type { DatabaseSync } from 'node:sqlite'
import type { AgentKind } from '../contracts.ts'
import type { WriteScope } from '../executors/adapter.ts'
import type { ReviewSummary } from '../app/review.ts'
import { redact } from '../app/redact.ts'
import { tokenSums, type TokenSummary } from './cost.ts'
import {
  stateGroups, defaultTicketLimit, maxTicketLimit, ticketStages, type TicketStage, type TicketQuery,
  type Ticket, reviewMetadata,
} from './types.ts'

function teamIdQuery(id: '$id' | 'tickets.id') {
  return `SELECT team_id FROM team_attempts WHERE ticket_id = ${id}
    UNION ALL SELECT d.team_id FROM team_denied d LEFT JOIN runs r ON r.run_id = d.run_id
      WHERE d.ticket_id = ${id} OR r.ticket_id = ${id}
    UNION ALL SELECT json_extract(detail, '$.teamId') FROM audit
      WHERE ticket_id = ${id} AND actor = 'foreman' AND action = 'team_dispatch' AND json_valid(detail)
    LIMIT 1`
}

export function ticketTeamId(db: DatabaseSync, ticketId: string): string | null {
  const row = db.prepare(teamIdQuery('$id')).get({ $id: ticketId })
  return typeof row?.team_id === 'string' ? row.team_id : null
}

export const stuckDelivery = "state IN ('pending', 'sending') AND attempts >= 3"
export const droppedDelivery = `state = 'dropped' AND last_error IS NOT 'withdrawn' AND rowid = (
  SELECT MAX(latest.rowid) FROM deliveries latest WHERE latest.ticket_id = deliveries.ticket_id
)`
export const ticketColumns = `id, title, brief, context, kind, mode, repo, cwd, branch, base_commit AS baseCommit, state, attempts,
  model, effort, model_kind AS modelKind, acknowledged_generation IS generation AS acknowledged,
  generation, current_run_id AS currentRunId, external_id AS externalId, fallback_from AS fallbackFrom, write_scope AS writeScope,
  initiator_session AS initiatorSession, policy_revision AS policyRevision, created_at AS createdAt, updated_at AS updatedAt`

export const pendingAttention = `attention.ticket_id = tickets.id AND attention.state = 'pending'
  AND attention.run_id = tickets.current_run_id AND attention.generation = tickets.generation`
export const latestReportId = '(SELECT id FROM reports WHERE ticket_id = tickets.id ORDER BY id DESC LIMIT 1)'
export const markLatestRead = `UPDATE tickets SET last_read_report_id = CAST(${latestReportId} AS TEXT) WHERE id = ?`
const searchableSummary = `COALESCE(
  CASE WHEN tickets.state = 'running' THEN (SELECT progress_summary FROM runs WHERE run_id = tickets.current_run_id) END,
  (SELECT json_extract(payload, '$.summary') FROM reports WHERE id = ${latestReportId})
)`
export const ticketSummary = `CASE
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

const pendingActions = {
  attention: 'askUser', failedUnreviewed: 'reviewFailure', readyUnreviewed: 'readReport', blockedLegacy: 'inspectBlock',
} as const

export function queryPending(db: DatabaseSync, session: string) {
  // One snapshot, one row per ticket. The pending attention index is unique per ticket.
  const rows = db.prepare(`
    WITH staged AS (
      SELECT id, title, state, generation, current_run_id, updated_at, ${stagePriority} AS priority
      FROM tickets WHERE initiator_session = ?
    )
    SELECT tickets.id AS ticketId, tickets.title, tickets.generation, priority,
      COALESCE(tickets.current_run_id, reports.run_id) AS runId, (${teamIdQuery('tickets.id')}) AS teamId,
      CAST(reports.id AS TEXT) AS reportId, json_extract(reports.payload, '$.summary') AS summary,
      attention.attention_id AS attentionId, attention.question, attention.options,
      COALESCE(attention.created_at, reports.created_at, tickets.updated_at) AS createdAt
    FROM staged AS tickets
    LEFT JOIN attention ON tickets.state = 'blocked' AND ${pendingAttention}
    LEFT JOIN reports ON reports.id = ${latestReportId}
      AND (reports.generation = tickets.generation OR (reports.generation IS NULL AND tickets.generation = 0))
      AND (tickets.current_run_id IS NULL OR reports.run_id = tickets.current_run_id)
    WHERE priority > 0 ORDER BY createdAt, tickets.id
  `).all(session) as {
    ticketId: string; title: string; generation: number; priority: number; runId: string | null; teamId: string | null
    reportId: string | null; summary: string | null; attentionId: string | null; question: string | null; options: string | null; createdAt: number
  }[]
  const items = rows.map(row => {
    const kind = ticketStages[row.priority]!
    const { ticketId, generation, runId, createdAt, attentionId } = row
    const teamId = typeof row.teamId === 'string' ? redact(row.teamId) : null
    return {
      kind, id: attentionId ?? `${kind}:${ticketId}:${generation}:${row.reportId ?? ''}`, attentionId, ticketId, teamId,
      title: redact(row.title), summary: row.summary === null ? null : redact(row.summary),
      question: row.question === null ? null : redact(row.question),
      options: row.options === null ? [] : (JSON.parse(row.options) as string[]).map(redact),
      createdAt, generation, runId, action: teamId === null ? pendingActions[kind] : 'viewTeam' as const,
    }
  })
  return { total: items.length, items }
}

export function toTicket(row: unknown): Ticket {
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

function reviewSummary(json: string): ReviewSummary {
  const row = JSON.parse(json)
  return { ...row, ...reviewMetadata(row) }
}

export function queryTickets(db: DatabaseSync, { state, kind, repo, q, needs, deliveryIssues, initiatorSession, cluster, offset = 0, limit = defaultTicketLimit }: TicketQuery = {}, ticketId?: string): {
  items: (Ticket & {
    review: ReviewSummary | null; usage: TokenSummary; stage: TicketStage | null; summary: string | null; runModel: string | null; runEffort: string | null
    startedAt: number | null; finishedAt: number | null
  })[]
  total: number
  running: number
} {
  const states = state === 'open' || state === 'ended' ? stateGroups[state] : state && [state]
  // The count and page share one snapshot, including when the offset yields no items.
  /** @deprecated Preserve the legacy session preview order before pagination. */
  const clusterPriority = `CASE
    WHEN state = 'running' THEN 1
    WHEN state IN ('waiting', 'blocked') THEN 2
    WHEN state = 'queued' THEN 3
    WHEN priority > 0 THEN 4
    ELSE 5
  END`
  const rows = db.prepare(`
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
        review: review ? reviewSummary(String(review)) : null,
        ...toTicket(ticket), stage: ticketStages[Number(priority)], summary: summary as string | null,
        usage: { inputTokens, outputTokens, totalTokens } as TokenSummary,
        runModel: runModel as string | null, runEffort: runEffort as string | null,
        startedAt: startedAt as number | null, finishedAt: finishedAt as number | null,
      })),
    total: Number(rows[0].total),
    running: Number(rows[0].running),
  }
}
