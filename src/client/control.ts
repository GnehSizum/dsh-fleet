import type { FleetControlUpdate } from '../app/control.ts'
import type { FleetHealth } from '../app/health.ts'
import type { ReviewRequest } from '../app/review.ts'
import { executorKinds, maxBatchReadSize, queueBacklogMs, type AgentKind } from '../contracts.ts'
import type { TicketStage, TicketState } from '../store/db.ts'

export const panelTabs = ['needs', 'tickets', 'settings'] as const
export type PanelTab = typeof panelTabs[number]
export function teamListPath(tab: PanelTab, team?: { available: boolean }) {
  return tab === 'settings' && team?.available ? '/fleet/api/teams' : undefined
}

export const filterStates = ['open', 'queued', 'running', 'waiting', 'ready', 'blocked', 'failed', 'cancelled', 'done', 'deliveryIssues', 'all'] as const
export type TicketFilterState = typeof filterStates[number]
export const pageSizes = [10, 20, 50] as const
const stages = ['attention', 'failedUnreviewed', 'readyUnreviewed', 'blockedLegacy'] as const satisfies readonly TicketStage[]

export function orderedFindings(findings: ReviewRequest['findings']) {
  const rank = { blocker: 0, major: 1, minor: 2 }
  return findings.toSorted((a, b) => rank[a.severity] - rank[b.severity])
}

export function groupPendingTickets<T extends { stage: TicketStage | null }>(tickets: readonly T[]) {
  // The API orders the page by stage and creation time, including its tie-breaker.
  return stages.map((stage) => ({ stage, tickets: tickets.filter((ticket) => ticket.stage === stage) }))
    .filter((group) => group.tickets.length > 0)
}

export function historicalReport({ generation, state }: { generation: number; state: TicketState },
  report: { generation: number | null } | null) {
  return !!report && (state === 'queued' || state === 'running' || (report.generation ?? 0) !== generation)
}

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function modelEffortLabel({ model, effort }: { model?: string | null; effort?: string | null }): string | undefined {
  const parts = [model, effort].map(value => value?.trim()).filter((value): value is string => Boolean(value))
  return parts.length ? parts.join(' · ') : undefined
}

export interface TicketFilters {
  state: TicketFilterState | 'needs'
  kind: 'all' | AgentKind
  repo?: string
  q: string
  offset: number
  limit: typeof pageSizes[number]
}

export const initialTicketFilters = {
  state: 'open', kind: 'all', repo: '', q: '', offset: 0, limit: 20,
} satisfies TicketFilters

export function clearedTicketFilters({ limit }: TicketFilters): TicketFilters {
  return { ...initialTicketFilters, state: 'all', limit }
}

export function toggleTicket(checked: ReadonlySet<string>, id: string) {
  const next = new Set(checked)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

export function togglePage(checked: ReadonlySet<string>, page: readonly string[]) {
  return page.every(id => checked.has(id)) ? new Set<string>() : new Set(page)
}

export function pruneSelection(checked: ReadonlySet<string>, page: readonly string[]) {
  const remaining = new Set(page.filter(id => checked.has(id)))
  return remaining.size === checked.size ? checked : remaining
}

export function batchReadBody(checked: ReadonlySet<string>, page: readonly string[]) {
  const ticketIds = [...pruneSelection(checked, page)]
  if (ticketIds.length > 0 && ticketIds.length <= maxBatchReadSize) return { ticketIds }
}

export function ticketEmptyState({ state, kind, repo, q }: TicketFilters, repos?: readonly string[], afterBatchRead = false) {
  if (state === 'needs' && afterBatchRead) return 'empty'
  if (repos?.length === 0) return 'noTickets'
  return state === 'needs' && kind === 'all' && !repo && !q ? 'empty' : 'emptyAll'
}

export function ticketFiltersForTab(tab: 'needs' | 'tickets', filters: TicketFilters, needsOffset: number): TicketFilters {
  return tab === 'needs' ? { ...filters, state: 'needs', offset: needsOffset } : filters
}

export function isComposing(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) {
  return event.isComposing || event.keyCode === 229
}

export function shouldSubmitAnswer(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'isComposing' | 'keyCode'>) {
  return event.key === 'Enter' && !event.shiftKey && !isComposing(event)
}

export function adjacentPanelTab(tab: PanelTab, key: string, rtl = false): PanelTab | undefined {
  if (key === 'Home') return panelTabs[0]
  if (key === 'End') return panelTabs[panelTabs.length - 1]
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return
  const step = (key === 'ArrowRight') !== rtl ? 1 : -1
  return panelTabs[(panelTabs.indexOf(tab) + step + panelTabs.length) % panelTabs.length]
}

export function healthIssues(health: FleetHealth) {
  if (health.status !== 'degraded') return []
  const { executors, circuit, queue: { oldestWaitMs }, lastFailure,
    pendingDeliveries = 0, stuckDeliveries = 0, droppedDeliveries = 0 } = health
  const issues: (
    | { type: 'executor'; kind: AgentKind; reason: Exclude<FleetHealth['executors']['codex']['reason'], 'disabled'> }
    | { type: 'circuit'; kind: AgentKind; until?: number }
    | { type: 'queue'; wait: number }
    | { type: 'failure'; failure: NonNullable<FleetHealth['lastFailure']> }
    | { type: 'delivery'; pending: number; stuck: number; dropped: number }
  )[] = []
  if (droppedDeliveries > 0 || stuckDeliveries > 0) {
    issues.push({ type: 'delivery', pending: pendingDeliveries, stuck: stuckDeliveries, dropped: droppedDeliveries })
  }
  for (const kind of executorKinds) {
    const { available, reason } = executors[kind]
    if (!available && reason !== 'disabled') issues.push({ type: 'executor', kind, reason })
    if (circuit[kind].open) issues.push({ type: 'circuit', kind, until: circuit[kind].until })
  }
  if (oldestWaitMs !== null && oldestWaitMs > queueBacklogMs) issues.push({ type: 'queue', wait: oldestWaitMs })
  if (lastFailure) issues.push({ type: 'failure', failure: lastFailure })
  return issues.slice(0, 3)
}

export function healthTicketFilters(issue: ReturnType<typeof healthIssues>[number]) {
  return {
    tab: 'tickets',
    state: issue.type === 'delivery' ? 'deliveryIssues' : issue.type === 'failure' ? 'failed' : issue.type === 'queue' ? 'open' : 'all',
    kind: 'kind' in issue ? issue.kind : 'all', q: '', offset: 0,
  } as const
}

export function ticketQueryString({ state, kind, repo, q, offset, limit }: TicketFilters, sessionId?: string): string {
  const params = new URLSearchParams({ offset: String(offset), limit: String(limit) })
  if (sessionId) params.set('session', sessionId)
  if (state === 'needs') params.set('needs', 'true')
  else if (state === 'deliveryIssues') params.set('deliveryIssues', 'true')
  else if (state !== 'all') params.set('state', state)
  if (kind !== 'all') params.set('kind', kind)
  if (repo) params.set('repo', repo)
  if (q) params.set('q', q)
  return params.toString()
}

export function pageBounds(offset: number, limit: number, total: number) {
  const pages = Math.max(1, Math.ceil(total / limit))
  const page = Math.max(1, Math.min(pages, Math.floor(offset / limit) + 1))
  return { page, pages, offset: (page - 1) * limit }
}

export const limitFields = ['maxConcurrent', ...executorKinds] as const
export type LimitDraft = Partial<Record<typeof limitFields[number], string>>

export function parseLimitDraft(draft: LimitDraft): FleetControlUpdate | undefined {
  const update: FleetControlUpdate = {}
  for (const field of limitFields) {
    if (draft[field] === undefined) continue
    const limit = Number(draft[field])
    if (!Number.isSafeInteger(limit) || limit < 1) return
    if (field === 'maxConcurrent') update.maxConcurrent = limit
    else (update.pools ??= {})[field] = limit
  }
  return update
}

export type TicketAction = 'cancel' | 'answer' | 'read' | 'acknowledge' | 'retry' | 'input' | 'recheck' | 'redeliver'

export function ticketError(action: TicketAction, status?: number, code?: string) {
  switch (code) {
    case 'cancel_conflict': return 'cancelConflict'
    case 'attention_conflict': return 'answerConflict'
    case 'model_effort_unsupported': return 'modelRetryConflict'
    case 'invalid_continuation': return 'invalid_continuation'
    case 'continuation_conflict': return 'continuationConflict'
    case 'stale_report': return 'readConflict'
    case 'acknowledge_conflict': return 'acknowledgeConflict'
    case 'recheck_conflict': return 'recheckConflict'
    case 'recheck_enqueue_failed': return 'recheckEnqueueFailed'
    case 'delivery_conflict': return 'deliveryConflict'
    case 'internal_error': return 'operationError'
  }
  if (status === 403) return 'accessError'
  if (status === 404) return action === 'answer' ? 'answerConflict' : 'ticketMissing'
  const conflict = status === 409
  switch (action) {
    case 'answer': return conflict ? 'answerConflict' : 'answerError'
    case 'cancel': return conflict ? 'cancelConflict' : 'cancelError'
    case 'read': return conflict ? 'readConflict' : 'readError'
    case 'acknowledge': return conflict ? 'acknowledgeConflict' : 'acknowledgeError'
    case 'recheck': return conflict ? 'recheckConflict' : 'recheckError'
    case 'redeliver': return conflict ? 'deliveryConflict' : 'deliveryError'
    default: return conflict ? 'continuationConflict' : 'continuationError'
  }
}

export function ticketOutcome(action: TicketAction, result: { cancelled?: boolean; state?: string; acknowledged?: boolean }) {
  if (action === 'cancel') return result.cancelled ? 'cancelled' : 'cancelRejected'
  if (action === 'acknowledge') return result.acknowledged ? 'failureIgnored' : 'failureRestored'
  if (action === 'recheck') return result.state === 'queued' ? 'recheckQueued' : 'recheckBlocked'
  if (action === 'redeliver') return 'deliveryQueued'
}
