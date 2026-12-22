import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { apply, inject } from '../src/client/index.tsx'
import { agentLogos } from '../src/client/agent-logos.tsx'
import { panelStyles } from '../src/client/panel-styles.ts'
import { breachColumn, createSeaMotion, seaApex, seaLayout, swimBend } from '../src/client/sea-motion.ts'
import { readWhaleFrame, swimmingWhaleFrames, whaleColumns, whaleRows } from '../src/client/whale-frames.ts'
import { statusEn, statusLabel, statusZh } from '../src/client/status.ts'
import { isNarrow } from '../src/client/layout.ts'
import { ticketAction } from '../src/app/control.ts'
import {
  teamListPath, adjacentPanelTab, batchReadBody, clearedTicketFilters, elapsed, filterStates, groupPendingTickets, historicalReport, healthIssues, healthTicketFilters,
  initialTicketFilters, modelEffortLabel, pageBounds, parseLimitDraft, shouldSubmitAnswer, ticketEmptyState, ticketError, ticketFiltersForTab, ticketOutcome, ticketQueryString,
  orderedFindings, pruneSelection, togglePage, toggleTicket,
} from '../src/client/control.ts'
import type { FleetHealth } from '../src/app/health.ts'
import type { TicketStage } from '../src/store/db.ts'

it('shows Grok in the panel and supports filtering by its executor kind', () => {
  expect(agentLogos.grok.name).toBe('Grok')
  const [header, data] = agentLogos.grok.src.split(',')
  expect(header).toBe('data:image/png;base64')
  const png = Buffer.from(data, 'base64')
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([64, 64])
  expect(healthTicketFilters({ type: 'executor', kind: 'grok', reason: 'not_found' })).toMatchObject({ kind: 'grok' })
})

it('decodes complete whale grids and clears the reused buffer between breaches', () => {
  const cells = new Uint8Array(whaleColumns * whaleRows)
  for (let frame = 9; frame <= 109; frame++) {
    expect(readWhaleFrame(frame, cells)).toBe(cells.length)
    expect(cells.some(level => level > 0)).toBe(true)
    expect(cells.every(level => level <= 7)).toBe(true)
  }
  // The rising head, high dorsal tip and last raised fluke occupy different rows.
  const topRow = (frame: number) => {
    readWhaleFrame(frame, cells)
    return Math.floor(cells.findIndex(level => level >= 4) / whaleColumns)
  }
  expect(topRow(25)).toBe(11)
  expect(topRow(51)).toBe(2)
  expect(topRow(81)).toBe(10)
  expect(topRow(90)).toBe(17)
  readWhaleFrame(110, cells)
  expect(cells.some(Boolean)).toBe(false)
})

it('keeps the swimming poses inside the school bounds without carrying the breach spray', () => {
  const poses = swimmingWhaleFrames()
  expect(poses).toHaveLength(7)
  const source = new Uint8Array(whaleColumns * whaleRows)
  for (const [index, cells] of poses.entries()) {
    readWhaleFrame(48 + index, source)
    expect(cells.every((level, k) => !level || level === source[k])).toBe(true)
    const ink = [...cells.keys()].filter(k => cells[k])
    const columns = ink.map(k => k % whaleColumns)
    expect(Math.min(...columns)).toBeGreaterThanOrEqual(24)
    expect(Math.max(...columns)).toBeLessThan(74)
    expect(ink.every(k => k >= 2 * whaleColumns && k < 22 * whaleColumns)).toBe(true)
    expect(ink.every(k => k < 15 * whaleColumns || k % whaleColumns < 45 || k % whaleColumns >= 66)).toBe(true)
    // Both the snout and the moving flukes survive the foam filter.
    expect(ink.some(k => k % whaleColumns < 30 && cells[k] >= 5)).toBe(true)
    expect(ink.some(k => k % whaleColumns >= 68 && cells[k] >= 5)).toBe(true)
  }
})

it('enlarges the breach within the measured gap and mirrors only between breaches', () => {
  for (const [width, gap] of [[254, 144], [390, 144], [720, 202], [1180, 244]]) {
    const { cell, row, surface, scene } = seaLayout(width, gap)
    expect(cell).toBeGreaterThan(Math.min(scene / 57, width / whaleColumns))
    expect(43 * cell).toBeLessThan(width / 2)
    expect(surface - 19.5 * row - cell).toBeGreaterThan(0)
    expect(surface + 4.5 * row + cell).toBeLessThan(gap)
  }
  for (const value of [0, 0.999]) {
    const { breach } = createSeaMotion(() => value)
    expect(breach(seaApex).position).toBe(51)
    expect(breach(seaApex).mirror).toBe(value ? 1 : -1)
    for (let t = 9; t <= 108; t += 9) {
      expect(breach(t - 0.1).position).toBeGreaterThan(110)
      expect(breach(t + 0.1).position).toBeLessThan(8)
    }
  }
})

it('holds one random crossing per breach and fits even the outermost foam inside the mask', () => {
  for (const value of [0, 0.5, 0.999]) {
    const random = vi.fn(() => value)
    const { breach } = createSeaMotion(random)
    random.mockClear()
    const initial = breach(seaApex)
    for (let t = 0; t < 108; t += 9) {
      const { offset } = breach(t)
      expect(Math.abs(offset)).toBeLessThanOrEqual(1)
      expect(breach(t + 8.9).offset).toBe(offset)
      expect(Math.abs(breach(t + 9).offset - offset)).toBeGreaterThan(0.3)
    }
    expect(breach(seaApex)).toEqual(initial)
    expect(random).not.toHaveBeenCalled()
  }
  for (const [width, gap] of [[254, 144], [390, 172], [494, 184], [720, 202], [1180, 244]]) {
    const { cell, inset, range, foamScale } = seaLayout(width, gap)
    expect(range).toBeGreaterThanOrEqual(0.02 * width)
    expect(range).toBeLessThanOrEqual(0.22 * width)
    expect(breachColumn(10, foamScale)).toBe(-32)
    expect(breachColumn(74, foamScale)).toBe(32)
    for (const column of [0, 84]) {
      const edge = Math.abs(breachColumn(column, foamScale)) * cell + cell
      expect(range + edge + inset).toBeLessThan(width / 2)
    }
  }
})

it('propagates a smooth stroke through the body and keeps the moving flukes above the tabs', () => {
  const layout = seaLayout(1180, 244)
  for (const value of [0, 0.999]) {
    const { school } = createSeaMotion(() => value)
    const swings: number[] = []
    let maxChange = 0
    let clearance = Infinity
    for (let frame = 0; frame <= 150; frame++) {
      const { stroke, pitch, depth, pose } = school(frame / 30, 0, layout)
      const bend = (column: number) => swimBend(column, stroke, pitch)
      // Subtract pitch and translation by comparing against the chord.
      const swing = bend(22) + bend(-22) - 2 * bend(0)
      if (frame) maxChange = Math.max(maxChange, Math.abs(swing - swings[frame - 1]))
      swings.push(swing)
      // The last fluke row is 21. Allow another 1.5 cells for glyphs.
      for (let column = 18.5; column <= 25.5; column++) {
        const bottom = layout.surface + depth + layout.steps[0] * (9.5 * 1.5 + bend(column) + 1.5)
        clearance = Math.min(clearance, 244 - bottom)
      }
      if (pose > 0.95) expect(bend(22)).toBeLessThan(-12)
      if (pose < 0.05) expect(bend(22)).toBeGreaterThan(-3)
    }
    expect(Math.max(...swings) - Math.min(...swings)).toBeGreaterThan(12)
    expect(maxChange).toBeLessThan(2)
    expect(clearance).toBeGreaterThan(0)
  }
})

it('keeps all six fish swimming head first through fades, turns and loop boundaries', () => {
  let seed = 17
  const { school } = createSeaMotion(() => ((seed = Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32)
  for (const [width, gap] of [[254, 144], [390, 144], [720, 202], [1180, 244]]) {
    const layout = seaLayout(width, gap)
    for (const side of [0, 1]) {
      const left = side * width / 2
      const right = left + width / 2
      const step = layout.steps[side]
      const headings = new Set<string>()
      let last = school(0, side, layout)
      const initial = last
      let minForward = Infinity
      let clearance = Infinity
      let maxFade = 0
      for (let frame = 1; frame <= 150 * 30; frame++) {
        const current = school(frame / 30, side, layout)
        const { x, depth, direction, alpha, fish } = current
        if (alpha && last.alpha) minForward = Math.min(minForward, direction * (x - last.x))
        clearance = Math.min(clearance, x - left - 26 * step, right - x - 26 * step,
          gap - layout.surface - depth - 18.5 * step)
        maxFade = Math.max(maxFade, Math.abs(alpha - last.alpha))
        for (const [j, small] of fish.entries()) {
          const before = last.fish[j]
          maxFade = Math.max(maxFade, Math.abs(small.alpha - before.alpha))
          if (!small.alpha) continue
          headings.add(small.glyph)
          const facing = small.glyph === '><>' ? 1 : -1
          clearance = Math.min(clearance, small.x - left - 16, right - small.x - 16,
            facing * (x - small.x) - 26 * step, gap - layout.surface - small.depth - 8)
          if (before.alpha) minForward = Math.min(minForward, facing * (small.x - before.x))
        }
        last = current
      }
      expect(school(0, side, layout)).toEqual(initial)
      expect(headings).toEqual(new Set(['><>', '<><']))
      expect(minForward).toBeGreaterThan(0)
      expect(clearance).toBeGreaterThan(0)
      expect(maxFade).toBeLessThan(0.06)
    }
  }
})

it('registers one panel, its sidebar entry and a right-sidebar dispatch tab', () => {
  type Slot = { name: string; key?: string; inject?: (session: string) => { sessionId: string; openPanel: () => void } }
  type Tab = { id: string; kind: string; title: () => string; guide?: { id: string; order: number; title: () => string; description?: () => string; icon?: unknown }[] }
  const slots = new Map<string, Slot>()
  const tabs: Tab[] = []
  const selectPanel = vi.fn()
  const style = { textContent: '', remove: vi.fn() }
  const cleanup: (() => void)[] = []
  vi.stubGlobal('document', { createElement: () => style, head: { append: vi.fn() } })
  try {
    apply({
      slots: {
        inject: (_name: string, setup: () => void) => setup(),
        register: (slot: Slot) => slots.set(slot.name, slot),
      },
      locale: { register: () => () => {}, bind: () => (key: string) => key },
      effect: (setup: () => () => void) => cleanup.push(setup()),
      layout: { selectPanel },
      sidebarRightTabs: { register: (tab: Tab) => { tabs.push(tab); return () => {} } },
    } as unknown as Context)
    expect(inject).toEqual(['slots', 'locale', 'layout', 'sidebarRightTabs'])
    expect([...slots.keys()].sort()).toEqual(['main', 'sidebar.footer.action', 'sidebar.panellist', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'])
    expect(slots.has('conversation.session.header.utilities')).toBe(false)
    const dispatch = slots.get('sidebar.right.pane.tab')!
    expect(dispatch.key).toBe('dsh-fleet:dispatch')
    expect(slots.get('sidebar.right.pane.tab.title')?.key).toBe('dsh-fleet:dispatch')
    const injected = dispatch.inject!('one')
    expect(injected.sessionId).toBe('one')
    injected.openPanel()
    expect(selectPanel).toHaveBeenCalledWith('dsh-fleet')
    expect(tabs).toHaveLength(1)
    expect(tabs[0]).toMatchObject({ id: 'dsh-fleet:dispatch', kind: 'fleetDispatch' })
    expect(tabs[0].guide?.[0]).toMatchObject({ id: 'dsh-fleet:dispatch', order: 35 })
    expect(tabs[0].guide?.[0].description?.()).toBe('dispatchTabDescription')
    expect(typeof tabs[0].guide?.[0].icon).toBe('function')
    expect(style.textContent).toBe(panelStyles)
    expect(panelStyles).not.toMatch(/data-conversation|fleet-(cluster|combo|session-models)/)
  } finally {
    cleanup.forEach(dispose => dispose())
    vi.unstubAllGlobals()
  }
  expect(style.remove).toHaveBeenCalledOnce()
})

it('formats ticket model and reasoning effort as a compact label', () => {
  expect(modelEffortLabel({ model: 'gpt-6.3-astra', effort: 'high' })).toBe('gpt-6.3-astra · high')
  expect(modelEffortLabel({ model: ' gemini-4-neon-high ', effort: null })).toBe('gemini-4-neon-high')
  expect(modelEffortLabel({ model: null, effort: 'medium' })).toBe('medium')
  expect(modelEffortLabel({ model: '  ', effort: undefined })).toBeUndefined()
})

it('localizes known service errors and statuses while preserving unknown values', () => {
  const translate = (dict: typeof statusEn) => (key: string) => dict[key as keyof typeof dict]
  expect(statusLabel('model dropped on fallback', translate(statusZh))).toBe('降级时已清除模型指定')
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
    for (const text of ['text', 'muted', 'accent-text', 'positive', 'warning', 'danger']) {
      expect(contrast(text, background), text + ' on ' + background).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast('accent', background)).toBeGreaterThanOrEqual(3)
  }
  expect(contrast('primary-ink', 'primary-fill')).toBeGreaterThanOrEqual(4.5)
  expect(contrast('tabs-ink', 'tabs-selected')).toBeGreaterThanOrEqual(4.5)
  expect(contrast('tabs-ink', 'fill')).toBeGreaterThanOrEqual(4.5)
})

it('uses the available panel width in rem', () => {
  expect(isNarrow(700, 16)).toBe(true)
  expect(isNarrow(752, 16)).toBe(false)
  expect(isNarrow(752, 18)).toBe(true)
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
    executors: { codex: { available: true }, agy: { available: true }, ds: { available: true }, grok: { available: true } },
    circuit: { codex: { open: false }, agy: { open: false }, ds: { open: false }, grok: { open: false } },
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

it('separates previous and legacy reports from live progress and current results', () => {
  expect(historicalReport({ state: 'running', generation: 2 }, { generation: 1 })).toBe(true)
  expect(historicalReport({ state: 'queued', generation: 2 }, { generation: null })).toBe(true)
  expect(historicalReport({ state: 'waiting', generation: 2 }, { generation: 2 })).toBe(false)
  expect(historicalReport({ state: 'failed', generation: 2 }, { generation: 1 })).toBe(true)
  expect(historicalReport({ state: 'ready', generation: 0 }, { generation: null })).toBe(false)
})

it('keeps the session scope on both lists, through filtering and pagination', () => {
  const session = 'one+二&needs=true'
  const filters = { ...clearedTicketFilters(initialTicketFilters), offset: 40, q: 'query' }
  const query = (tab: 'needs' | 'tickets') =>
    Object.fromEntries(new URLSearchParams(ticketQueryString(ticketFiltersForTab(tab, filters, 20), session)))
  expect(query('needs')).toEqual({ session, q: 'query', offset: '20', limit: '20', needs: 'true' })
  expect(query('tickets')).toEqual({ session, q: 'query', offset: '40', limit: '20' })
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
  expect(parseLimitDraft({ grok: '3' })).toEqual({ pools: { grok: 3 } })
  expect(parseLimitDraft({ agy: '4' })).toEqual({ pools: { agy: 4 } })
})

it.each(['', '0', '-1', '1.5', 'Infinity', '9007199254740992'])('rejects invalid limit %j', (limit) => {
  expect(parseLimitDraft({ maxConcurrent: limit, codex: '2' })).toBeUndefined()
})

it('surfaces stuck deliveries as one non-filterable issue', () => {
  const health: FleetHealth = {
    status: 'degraded', checkedAt: 1_000_000,
    executors: { codex: { available: true }, agy: { available: true }, ds: { available: true }, grok: { available: true } },
    circuit: { codex: { open: false }, agy: { open: false }, ds: { open: false }, grok: { open: false } },
    queue: { queued: 0, oldestWaitMs: null },
    pendingDeliveries: 3, stuckDeliveries: 1,
  }
  expect(healthIssues(health)).toEqual([{ type: 'delivery', pending: 3, stuck: 1, dropped: 0 }])

  const executors = { codex: { available: false }, agy: { available: false }, ds: { available: false }, grok: { available: false } }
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

it('only polls teams in settings with an available foreman', () => {
  expect(teamListPath('settings')).toBeUndefined()
  expect(teamListPath('settings', { available: false })).toBeUndefined()
  expect(teamListPath('tickets', { available: true })).toBeUndefined()
  expect(teamListPath('settings', { available: true })).toBe('/fleet/api/teams')
})
