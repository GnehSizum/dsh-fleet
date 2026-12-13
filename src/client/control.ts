import type { FleetControlUpdate } from '../app/control.ts'
import { queueBacklogMs, type FleetHealth } from '../health.ts'
import type { TicketStage } from '../store/db.ts'

export const kinds = ['codex', 'agy', 'ds'] as const
export const panelTabs = ['needs', 'tickets', 'settings'] as const
export type PanelTab = typeof panelTabs[number]
export const filterStates = ['open', 'queued', 'running', 'waiting', 'ready', 'blocked', 'failed', 'cancelled', 'done', 'all'] as const
export type TicketFilterState = typeof filterStates[number]
export const pageSizes = [10, 20, 50] as const
const stages = ['attention', 'failedUnreviewed', 'readyUnreviewed', 'blockedLegacy'] as const satisfies readonly TicketStage[]

export function groupPendingTickets<T extends { stage: TicketStage | null }>(tickets: readonly T[]) {
  // The API orders the page by stage and creation time, including its tie-breaker.
  return stages.map((stage) => ({ stage, tickets: tickets.filter((ticket) => ticket.stage === stage) }))
    .filter((group) => group.tickets.length > 0)
}

export function groupSessionTickets<T extends { initiatorSession?: string; stage: TicketStage | null }>(
  tickets: readonly T[], sessionId: string,
) {
  const scoped = tickets.filter((ticket) => ticket.initiatorSession === sessionId)
  const other = scoped.filter((ticket) => ticket.stage === null)
  return [...groupPendingTickets(scoped), ...(other.length ? [{ stage: null, tickets: other }] : [])]
}

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export interface TicketFilters {
  state: TicketFilterState | 'needs'
  kind: 'all' | typeof kinds[number]
  q: string
  offset: number
  limit: typeof pageSizes[number]
}

export const initialTicketFilters = {
  state: 'open', kind: 'all', q: '', offset: 0, limit: 20,
} satisfies TicketFilters

export function ticketFiltersForTab(tab: 'needs' | 'tickets', filters: TicketFilters, needsOffset: number): TicketFilters {
  return tab === 'needs' ? { ...filters, state: 'needs', offset: needsOffset } : filters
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
    | { type: 'executor'; kind: typeof kinds[number]; reason: FleetHealth['executors']['codex']['reason'] }
    | { type: 'circuit'; kind: typeof kinds[number]; until?: number }
    | { type: 'queue'; wait: number }
    | { type: 'failure'; failure: NonNullable<FleetHealth['lastFailure']> }
    | { type: 'delivery'; pending: number; stuck: number; dropped: number }
  )[] = []
  if (droppedDeliveries > 0 || stuckDeliveries > 0) {
    issues.push({ type: 'delivery', pending: pendingDeliveries, stuck: stuckDeliveries, dropped: droppedDeliveries })
  }
  for (const kind of kinds) {
    if (!executors[kind].available) issues.push({ type: 'executor', kind, reason: executors[kind].reason })
    if (circuit[kind].open) issues.push({ type: 'circuit', kind, until: circuit[kind].until })
  }
  if (oldestWaitMs !== null && oldestWaitMs > queueBacklogMs) issues.push({ type: 'queue', wait: oldestWaitMs })
  if (lastFailure) issues.push({ type: 'failure', failure: lastFailure })
  return issues.slice(0, 3)
}

export function healthTicketFilters(issue: ReturnType<typeof healthIssues>[number]) {
  return {
    tab: 'tickets',
    state: issue.type === 'failure' ? 'failed' : issue.type === 'queue' ? 'open' : 'all',
    kind: 'kind' in issue ? issue.kind : 'all', q: '', offset: 0,
  } as const
}

export function ticketQueryString({ state, kind, q, offset, limit }: TicketFilters): string {
  const params = new URLSearchParams({ offset: String(offset), limit: String(limit) })
  if (state === 'needs') params.set('needs', 'true')
  else if (state !== 'all') params.set('state', state)
  if (kind !== 'all') params.set('kind', kind)
  if (q) params.set('q', q)
  return params.toString()
}

export function pageBounds(offset: number, limit: number, total: number) {
  const pages = Math.max(1, Math.ceil(total / limit))
  const page = Math.max(1, Math.min(pages, Math.floor(offset / limit) + 1))
  return { page, pages, offset: (page - 1) * limit }
}

export const limitFields = ['maxConcurrent', ...kinds] as const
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
