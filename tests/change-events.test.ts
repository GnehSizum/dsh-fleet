import { expect, it } from 'vitest'
import { TicketStore } from '../src/store/db.ts'

function ticket(id: string, initiatorSession = 's1') {
  return { id, kind: 'codex' as const, title: id, brief: id, repo: '/repo', cwd: '/repo', branch: 'b', initiatorSession }
}

it('records a resumable, bounded ticket change log and supports session filtering', () => {
  const store = new TicketStore(':memory:')
  try {
    store.createTicket(ticket('a'))
    const first = store.changeEvents(0)
    expect(first).toMatchObject({ cursor: 1, latest: 1, oldest: 1, resetRequired: false,
      events: [{ seq: 1, ticketId: 'a', state: 'queued', generation: 0 }] })
    expect(first.events[0]).not.toHaveProperty('initiatorSession')
    store.createTicket(ticket('b', 's2'))
    const filtered = store.changeEvents(1, 100, 's2')
    expect(filtered.events).toMatchObject([{ seq: 2, ticketId: 'b' }])
    expect(store.changeEvents(1, 100, 's1').events).toEqual([])
    expect(store.changeEvents(999)).toMatchObject({ resetRequired: true, latest: 2, events: [] })
    expect(store.changeEvents(2)).toMatchObject({ resetRequired: false, events: [], cursor: 2 })
    for (let i = 0; i < 600; i++) store.createTicket(ticket('bulk-' + i))
    const afterPrune = store.changeEvents(0)
    expect(afterPrune.resetRequired).toBe(true)
    expect(afterPrune.latest).toBe(602)
    expect(afterPrune.oldest).toBeGreaterThan(1)
    expect(store.changeEvents(afterPrune.cursor).resetRequired).toBe(false)
  } finally { store.close() }
})
