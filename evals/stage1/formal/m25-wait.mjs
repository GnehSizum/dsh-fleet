import { lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

// The runner places this standalone helper in <run>/root. Never fall back to the user's Fleet.
export function openFleet(stateDir) {
  const file = join(stateDir, 'fleet.sqlite')
  if (!lstatSync(file, { throwIfNoEntry: false })) return null
  if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error('Invalid isolated Fleet database')
  return new DatabaseSync(file, { readOnly: true, timeout: 500 })
}

export async function waitForTicket(stateDir, ticketId, minimum = 1, timeoutMs = 240_000) {
  if (!/^[a-z0-9-]+$/i.test(ticketId) || !Number.isSafeInteger(minimum) || minimum < 1) throw new Error('Invalid wait arguments')
  const db = openFleet(stateDir)
  if (!db) throw new Error('Missing isolated Fleet database')
  try {
    const query = db.prepare('SELECT id AS ticketId, state, generation FROM tickets WHERE id = ?')
    const until = Date.now() + timeoutMs
    for (;;) {
      const ticket = query.get(ticketId)
      if (!ticket) throw new Error('Unknown ticket')
      const pending = ['queued', 'running'].includes(ticket.state) || (ticket.state === 'ready' && ticket.generation < minimum)
      if (!pending) return ticket
      if (Date.now() >= until) return { ...ticket, pending: true }
      await delay(Math.min(2000, until - Date.now()))
    }
  } finally {
    db.close()
  }
}

if (import.meta.main) {
  try {
    const dir = resolve(import.meta.dirname, '../fleet')
    if (process.env.DSH_FLEET_STATE_DIR && process.env.DSH_FLEET_STATE_DIR !== dir) throw new Error()
    console.log(JSON.stringify(await waitForTicket(dir, process.argv[2], Number(process.argv[3] ?? 1))))
  } catch {
    console.error('Wait unavailable. Use fleet_status for this ticket.')
    process.exitCode = 1
  }
}
