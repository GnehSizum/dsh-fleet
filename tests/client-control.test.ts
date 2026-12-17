import { expect, it } from 'vitest'
import { panelStyles } from '../src/client/panel-styles.ts'
import { statusEn, statusLabel, statusZh } from '../src/client/status.ts'
import { isNarrow } from '../src/client/layout.ts'
import { ticketAction } from '../src/app/control.ts'
import {
  adjacentPanelTab, batchReadBody, clearedTicketFilters, elapsed, filterStates, groupPendingTickets, groupSessionTickets, healthIssues, healthTicketFilters,
  initialTicketFilters, pageBounds, parseLimitDraft, shouldSubmitAnswer, ticketEmptyState, ticketError, ticketFiltersForTab, ticketOutcome, ticketQueryString,
  orderedFindings, pruneSelection, togglePage, toggleTicket,
} from '../src/client/control.ts'
import type { FleetHealth } from '../src/app/health.ts'
import type { TicketStage } from '../src/store/db.ts'

it('localizes known service errors and statuses while preserving unknown values', () => {
  const translate = (dict: typeof statusEn) => (key: string) => dict[key as keyof typeof dict]
  expect(statusLabel('Model catalog probe timed out', translate(statusZh))).toBe('模型目录探测超时')
  expect(statusLabel('agy_error', translate(statusEn))).toBe('Antigravity execution failed')
  expect(statusLabel('ds_error', translate(statusZh))).toBe('DeepSeek 执行失败')
  expect(statusLabel('completed', translate(statusZh))).toBe('已完成')
  expect(statusLabel('custom ds / agy', translate(statusEn))).toBe('custom ds / agy')
})

it.each([0, 1])('keeps small text and focus contrast on theme %i', theme => {
  function luminance(name: string) {
    const pair = panelStyles.split('--fleet-' + name + ': light-dark(')[1].split(')')[0]
    const hex = pair.split(', ')[theme].slice(1)
    const rgb = hex.length === 3 ? [...hex].map(digit => digit + digit) : hex.match(/../g)!
    return rgb.reduce((sum, channel, i) => {
      const value = parseInt(channel, 16) / 255
      const linear = value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4
      return sum + linear * [.2126, .7152, .0722][i]
    }, 0)
  }
  function contrast(foreground: string, background: string) {
    const a = luminance(foreground)
    const b = luminance(background)
    return (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
  }
  for (const background of ['canvas', 'surface', 'fill']) {
    for (const text of ['text', 'muted', 'accent-text', 'positive', 'warning', 'danger', 'cluster-accent', 'cluster-muted']) {
      expect(contrast(text, background), text + ' on ' + background).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast('accent', background)).toBeGreaterThanOrEqual(3)
  }
  expect(contrast('primary-ink', 'primary-fill')).toBeGreaterThanOrEqual(4.5)
})

it('uses the available panel width in rem and the cluster width in pixels', () => {
  expect(isNarrow('panel', 700, 16)).toBe(true)
  expect(isNarrow('panel', 752, 16)).toBe(false)
  expect(isNarrow('panel', 752, 18)).toBe(true)
  expect(isNarrow('cluster', 719, 16)).toBe(true)
  expect(isNarrow('cluster', 720, 16)).toBe(false)
})

it('submits only Enter outside composition and leaves Shift+Enter for the textarea', () => {
  const enter = { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 }
  expect(shouldSubmitAnswer(enter)).toBe(true)
  for (const change of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }, { key: ' ' }]) {
    expect(shouldSubmitAnswer({ ...enter, ...change })).toBe(false)
  }
})

it('keeps healthy status quiet and routes at most three issues to the Tickets tab with filters', () => {
  const health: FleetHealth = {
    status: 'ok', checkedAt: 1_000_000,
    executors: { codex: { available: true }, agy: { available: true }, ds: { available: true } },
    circuit: { codex: { open: false }, agy: { open: false }, ds: { open: false } },
    queue: { queued: 0, oldestWaitMs: null },
    lastFailure: { ticketId: 'a', title: 'Example', summary: 'Failed', at: 999_900 },
  }
  expect(healthIssues(health)).toEqual([])
  health.status = 'degraded'
  health.executors.agy = { available: false, reason: 'not_found' }
  health.queue = { queued: 1, oldestWaitMs: 300_001 }
  const issues = healthIssues(health)
  expect(issues.map(({ type }) => type)).toEqual(['executor', 'queue', 'failure'])
  expect(issues.map(healthTicketFilters)).toEqual([
    { tab: 'tickets', state: 'all', kind: 'agy', q: '', offset: 0 },
    { tab: 'tickets', state: 'open', kind: 'all', q: '', offset: 0 },
    { tab: 'tickets', state: 'failed', kind: 'all', q: '', offset: 0 },
  ])
  health.circuit.codex = { open: true, until: 1_500_000 }
  expect(healthIssues(health).map(({ type }) => type)).toEqual(['circuit', 'executor', 'queue'])
})

it('groups a pending page by priority, preserving server order within each stage', () => {
  const tickets: { id: string; stage: TicketStage | null }[] = [
    { id: 'read', stage: 'readyUnreviewed' },
    { id: 'review', stage: 'failedUnreviewed' },
    { id: 'new-question', stage: 'attention' },
    { id: 'legacy', stage: 'blockedLegacy' },
    { id: 'old-question', stage: 'attention' },
  ]
  expect(groupPendingTickets(tickets)).toEqual([
    { stage: 'attention', tickets: [tickets[2], tickets[4]] },
    { stage: 'failedUnreviewed', tickets: [tickets[1]] },
    { stage: 'readyUnreviewed', tickets: [tickets[0]] },
    { stage: 'blockedLegacy', tickets: [tickets[3]] },
  ])
  expect(groupPendingTickets([{ id: 'other', stage: null }, tickets[1]])).toEqual([
    { stage: 'failedUnreviewed', tickets: [tickets[1]] },
  ])
  expect(groupPendingTickets([])).toEqual([])
})

it('groups only the current session and keeps server order within each stage', () => {
  const tickets: { id: string; initiatorSession?: string; stage: TicketStage | null }[] = [
    { id: 'queued', initiatorSession: 'a', stage: null },
    { id: 'other-answer', initiatorSession: 'b', stage: 'attention' },
    { id: 'unread', initiatorSession: 'a', stage: 'readyUnreviewed' },
    { id: 'new-answer', initiatorSession: 'a', stage: 'attention' },
    { id: 'legacy', stage: 'blockedLegacy' },
    { id: 'old-answer', initiatorSession: 'a', stage: 'attention' },
    { id: 'old-done', initiatorSession: 'a', stage: null },
  ]
  expect(groupSessionTickets(tickets, 'a')).toEqual([
    { stage: 'attention', tickets: [tickets[3], tickets[5]] },
    { stage: 'readyUnreviewed', tickets: [tickets[2]] },
    { stage: null, tickets: [tickets[0], tickets[6]] },
  ])
  expect(groupSessionTickets(tickets, 'missing')).toEqual([])
})

it.each([[-1, '0:00'], [999, '0:00'], [61_999, '1:01'], [3_601_000, '60:01']])(
  'formats an elapsed time of %i ms as %s',
  (ms, formatted) => expect(elapsed(ms)).toBe(formatted),
)

it('navigates between panel tabs with arrow keys, wrapping at either end', () => {
  expect(adjacentPanelTab('needs', 'ArrowRight')).toBe('tickets')
  expect(adjacentPanelTab('tickets', 'ArrowRight')).toBe('settings')
  expect(adjacentPanelTab('settings', 'ArrowRight')).toBe('needs')
  expect(adjacentPanelTab('needs', 'ArrowLeft')).toBe('settings')
  expect(adjacentPanelTab('settings', 'ArrowLeft')).toBe('tickets')
  expect(adjacentPanelTab('tickets', 'ArrowLeft')).toBe('needs')
  expect(adjacentPanelTab('needs', 'ArrowRight', true)).toBe('settings')
  expect(adjacentPanelTab('tickets', 'Home')).toBe('needs')
  expect(adjacentPanelTab('tickets', 'End')).toBe('settings')
  expect(adjacentPanelTab('tickets', 'Tab')).toBeUndefined()
})

it('defaults Tickets to open and offers every ticket state and All', () => {
  expect(ticketQueryString(ticketFiltersForTab('tickets', initialTicketFilters, 0)))
    .toBe('offset=0&limit=20&state=open')
  expect(filterStates).toEqual(['open', 'queued', 'running', 'waiting', 'ready', 'blocked', 'failed', 'cancelled', 'done', 'deliveryIssues', 'all'])
})

it('shares search and executor filters while keeping each list state and page', () => {
  const filters = { ...initialTicketFilters, state: 'done', kind: 'ds', repo: '/repo', q: '报告', limit: 10, offset: 20 } as const
  expect(ticketFiltersForTab('needs', filters, 10)).toEqual({ ...filters, state: 'needs', offset: 10 })
  expect(ticketFiltersForTab('tickets', filters, 10)).toEqual(filters)
})

it('toggles individual tickets and selects only the current page from a mixed selection', () => {
  const first = new Set(['a'])
  expect(toggleTicket(first, 'b')).toEqual(new Set(['a', 'b']))
  expect(toggleTicket(first, 'a').size).toBe(0)
  expect(first).toEqual(new Set(['a']))
  const page = ['a', 'b']
  const all = togglePage(new Set(['a', 'off-page']), page)
  expect(all).toEqual(new Set(page))
  expect(togglePage(all, page).size).toBe(0)
  expect(togglePage(first, []).size).toBe(0)
})

it('prunes vanished tickets and submits only unique visible IDs without a report ID', () => {
  const checked = new Set(['a', 'b', 'c'])
  expect(pruneSelection(checked, ['b', 'd'])).toEqual(new Set(['b']))
  expect(batchReadBody(checked, ['a', 'a', 'c', 'd'])).toEqual({ ticketIds: ['a', 'c'] })
  expect(batchReadBody(checked, ['d'])).toBeUndefined()
  expect(batchReadBody(new Set(), ['a'])).toBeUndefined()
  const ids = Array.from({ length: 101 }, (_, i) => String(i))
  expect(batchReadBody(new Set(ids), ids)).toBeUndefined()
})

it('distinguishes first use, no pending work and no matches, then clears to all with the same page size', () => {
  const needs = ticketFiltersForTab('needs', initialTicketFilters, 0)
  const filtered = { ...needs, repo: '/b', offset: 50, limit: 50 } as const
  expect(ticketEmptyState(needs, [])).toBe('noTickets')
  expect(ticketEmptyState(initialTicketFilters, [])).toBe('noTickets')
  expect(ticketEmptyState(needs, ['/a'])).toBe('empty')
  expect(ticketEmptyState(initialTicketFilters, ['/a'])).toBe('emptyAll')
  expect(ticketEmptyState(filtered, ['/a', '/b'])).toBe('emptyAll')
  expect(ticketEmptyState(filtered, ['/a', '/b'], true)).toBe('empty')
  expect(ticketEmptyState(needs, [], true)).toBe('empty')
  expect(ticketEmptyState(initialTicketFilters, ['/a'], true)).toBe('emptyAll')
  const cleared = clearedTicketFilters({ ...filtered, kind: 'ds', q: 'test' })
  expect(cleared).toEqual({ state: 'all', repo: '', kind: 'all', q: '', offset: 0, limit: 50 })
  expect(ticketQueryString(cleared)).toBe('offset=0&limit=50')
})

it('builds ticket queries with only active filters and the current page', () => {
  expect(ticketQueryString({ state: 'needs', kind: 'all', q: '', offset: 0, limit: 20 }))
    .toBe('offset=0&limit=20&needs=true')
  expect(ticketQueryString({ state: 'all', kind: 'all', q: '', offset: 0, limit: 20 }))
    .toBe('offset=0&limit=20')
  expect(ticketQueryString({ state: 'open', kind: 'all', q: '', offset: 0, limit: 20 }))
    .toBe('offset=0&limit=20&state=open')
  expect(ticketQueryString({ state: 'waiting', kind: 'all', q: '', offset: 0, limit: 20 }))
    .toBe('offset=0&limit=20&state=waiting')
  const repo = '/tmp/仓库 + % #&'
  const query = ticketQueryString({ state: 'blocked', kind: 'ds', repo, q: '报告 + 100%', offset: 10, limit: 10 })
  expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
    state: 'blocked', kind: 'ds', repo, q: '报告 + 100%', offset: '10', limit: '10',
  })
})

it.each([
  [0, 0, { page: 1, pages: 1, offset: 0 }],
  [-10, 21, { page: 1, pages: 3, offset: 0 }],
  [10, 21, { page: 2, pages: 3, offset: 10 }],
  [20, 20, { page: 2, pages: 2, offset: 10 }],
  [30, 21, { page: 3, pages: 3, offset: 20 }],
])('bounds offset %i for %i tickets', (offset, total, expected) => {
  expect(pageBounds(offset, 10, total)).toEqual(expected)
})

it('sends only the edited limits so polling and other clients can update the rest', () => {
  expect(parseLimitDraft({ maxConcurrent: '1', codex: '3', ds: '2' }))
    .toEqual({ maxConcurrent: 1, pools: { codex: 3, ds: 2 } })
  expect(parseLimitDraft({ agy: '4' })).toEqual({ pools: { agy: 4 } })
})

it.each(['', '0', '-1', '1.5', 'Infinity', '9007199254740992'])('rejects invalid limit %j', (limit) => {
  expect(parseLimitDraft({ maxConcurrent: limit, codex: '2' })).toBeUndefined()
})

it('surfaces stuck deliveries as one non-filterable issue', () => {
  const health: FleetHealth = {
    status: 'degraded', checkedAt: 1_000_000,
    executors: { codex: { available: true }, agy: { available: true }, ds: { available: true } },
    circuit: { codex: { open: false }, agy: { open: false }, ds: { open: false } },
    queue: { queued: 0, oldestWaitMs: null },
    pendingDeliveries: 3, stuckDeliveries: 1,
  }
  expect(healthIssues(health)).toEqual([{ type: 'delivery', pending: 3, stuck: 1, dropped: 0 }])

  const executors = { codex: { available: false }, agy: { available: false }, ds: { available: false } }
  const withDropped = { ...health, executors, pendingDeliveries: 0, stuckDeliveries: 0, droppedDeliveries: 2 }
  expect(healthIssues(withDropped)).toHaveLength(3)
  expect(healthIssues(withDropped)[0]).toEqual({ type: 'delivery', pending: 0, stuck: 0, dropped: 2 })
  expect(healthIssues({ ...withDropped, pendingDeliveries: 1, droppedDeliveries: 0 })
    .every((issue) => issue.type === 'executor')).toBe(true)
})

it('offers only the action for the current run and explains disabled actions', () => {
  const idle = { pending: false, canRecheck: false, busy: false, canCancel: false }
  expect(ticketAction('blocked', { ...idle, pending: true })).toEqual({ kind: 'answer', disabledReason: null })
  expect(ticketAction('blocked', idle)).toEqual({ kind: 'recheck', disabledReason: 'noRecoveryRun' })
  expect(ticketAction('blocked', { ...idle, busy: true, canRecheck: true })).toEqual({ kind: 'recheck', disabledReason: null })
  for (const state of ['ready', 'waiting', 'failed'] as const) {
    expect(ticketAction(state, idle)).toEqual({ kind: state === 'failed' ? 'retry' : 'input', disabledReason: null })
    expect(ticketAction(state, { ...idle, busy: true })?.disabledReason).toBe('worktreeBusy')
  }
  for (const state of ['running', 'queued'] as const) {
    expect(ticketAction(state, idle)?.disabledReason).toBe('cancelUnavailable')
    expect(ticketAction(state, { ...idle, canCancel: true })).toEqual({ kind: 'cancel', disabledReason: null })
  }
  expect(ticketAction('done', idle)).toBeNull()
  expect(ticketAction('cancelled', idle)).toBeNull()
})

it('distinguishes action outcomes and gives recovery advice by code', () => {
  expect(ticketOutcome('cancel', { cancelled: false })).toBe('cancelRejected')
  expect(ticketOutcome('recheck', { state: 'blocked' })).toBe('recheckBlocked')
  expect(ticketOutcome('recheck', { state: 'queued' })).toBe('recheckQueued')
  expect(ticketError('recheck', 409)).toBe('recheckConflict')
  expect(ticketError('recheck', 500, 'recheck_enqueue_failed')).toBe('recheckEnqueueFailed')
  expect(ticketError('cancel', 409, 'cancel_conflict')).toBe('cancelConflict')
  expect(ticketError('redeliver', 409, 'delivery_conflict')).toBe('deliveryConflict')
})

it('reports both failure acknowledgement outcomes and rejects stale or missing tickets', () => {
  expect(ticketOutcome('acknowledge', { acknowledged: true })).toBe('failureIgnored')
  expect(ticketOutcome('acknowledge', { acknowledged: false })).toBe('failureRestored')
  expect(ticketError('acknowledge', 409, 'acknowledge_conflict')).toBe('acknowledgeConflict')
  expect(ticketError('acknowledge', 409)).toBe('acknowledgeConflict')
  expect(ticketError('acknowledge', 404)).toBe('ticketMissing')
  expect(ticketError('acknowledge', 400)).toBe('acknowledgeError')
})

it('routes delivery warnings to a dedicated filter across ticket states', () => {
  const filters = healthTicketFilters({ type: 'delivery', pending: 3, stuck: 1, dropped: 2 })
  expect(filters).toEqual({ tab: 'tickets', state: 'deliveryIssues', kind: 'all', offset: 0, q: '' })
  expect(ticketQueryString({ ...filters, limit: 20 })).toBe('offset=0&limit=20&deliveryIssues=true')
})

it('orders findings by severity without reordering the stored review', () => {
  const findings = (['minor', 'blocker', 'major', 'blocker'] as const).map((severity, i) => ({ severity, message: String(i) }))
  expect(orderedFindings(findings).map(item => item.message)).toEqual(['1', '3', '2', '0'])
  expect(findings[0].severity).toBe('minor')
})
