import { constants, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { TicketStore } from '../store/db.ts'
import { checkReceipt, fileHash } from './approval.ts'
import { id, teamIdSchema } from './plan.ts'
import { teamSchema, type Team } from './state.ts'

const binding = z.strictObject({ ticketId: id.nullable(), runId: id.nullable() }).refine(b => b.ticketId || b.runId)
type Binding = z.output<typeof binding>
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function read(path: string) {
  const info = stat(path)
  if (!info) return
  if (!info.isFile()) throw new Error('Unsafe legacy file')
  return readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })
}

function decode(bytes: Buffer) {
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes))
}

function bindings(team: Team) {
  return team.tasks.flatMap(t => t.attempts.filter(a => a.ticketId || a.runId)
    .map(({ ticketId, runId }) => ({ ticketId, runId })))
}

// Even an invalid file can identify tickets that must never enter the ordinary
// queue. These hints confer no permission to execute, settle or release a lease.
function collect(rows: unknown, denied: Binding[]) {
  if (!Array.isArray(rows)) return
  for (const row of rows) {
    const ticketId = typeof row?.ticketId === 'string' ? row.ticketId : null
    const runId = typeof row?.runId === 'string' ? row.runId : null
    if (ticketId || runId) denied.push({ ticketId, runId })
  }
}

function inspect(dir: string, teamId: string, locked: boolean) {
  const denied: Binding[] = []
  let digest: string | undefined
  let team: Team | undefined
  let sidecar: Binding[] | undefined
  let error: string | undefined
  try {
    if (!stat(dir)?.isDirectory()) throw new Error()
    if (locked || stat(join(dir, '.writer.lock'))) error = 'writer_locked'
    try {
      const bytes = read(join(dir, 'bindings.json'))
      if (bytes) {
        const rows = decode(bytes)
        collect(rows, denied)
        sidecar = z.array(binding).nonempty().parse(rows)
      }
    } catch { error = 'invalid_bindings' }
    const bytes = read(join(dir, 'ledger.json'))
    if (!bytes && !sidecar && !error) return // unpublished temp files or a scratch directory
    if (!bytes) throw new Error()
    digest = fileHash(bytes)
    const data = decode(bytes)
    if (Array.isArray(data?.tasks)) for (const task of data.tasks) collect(task?.attempts, denied)
    team = teamSchema.parse(data)
    if (team.teamId !== teamId) throw new Error()
    if (sidecar && (team.schemaVersion !== 1 || !isDeepStrictEqual(sidecar, bindings(team)))) error = 'invalid_bindings'
  } catch { error ??= 'invalid_ledger' }
  return { team, digest, denied, error }
}

// One discovery pass at enabled startup only. Never replace a database snapshot,
// even when the surviving file is valid but older than the current revision.
export function importLegacy(store: TicketStore, stateDir: string) {
  const root = join(stateDir, 'teams')
  const info = stat(root)
  if (!info) return
  if (!info.isDirectory()) throw new Error('Invalid team directory')
  const locked = !!stat(join(root, '.writer.lock'))
  for (const teamId of readdirSync(root).sort()) {
    if (!teamIdSchema.safeParse(teamId).success) continue
    const source = inspect(join(root, teamId), teamId, locked)
    if (!source) continue
    const { digest, team, denied } = source
    const imported = store.teamTransaction(db => {
      const prior = db.prepare('SELECT digest, error FROM team_imports WHERE team_id = ?').get(teamId)
      const exists = db.prepare('SELECT payload FROM teams WHERE team_id = ?').get(teamId)
      if (prior?.error) return false
      let error = source.error
      if (!error && exists && prior?.digest === digest) return false
      if (!error && (prior || (exists && !isDeepStrictEqual(JSON.parse(String(exists.payload)), team)))) {
        error = 'source_conflict'
      }
      if (!error && team && !exists) {
        try {
          checkReceipt(db, team)
          db.prepare('INSERT INTO teams(team_id, payload) VALUES (?, ?)').run(teamId, JSON.stringify(team))
        } catch {
          // SQLite ABORT rolls back the entire INSERT including its index triggers.
          error = 'import_conflict'
        }
      }
      db.prepare(`INSERT INTO team_imports(team_id, digest, recorded_at, error, denied) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(team_id) DO UPDATE SET error = excluded.error, denied = excluded.denied`)
        .run(teamId, digest ?? null, Date.now(), error ?? null, JSON.stringify(error ? denied : []))
      return !error && !exists
    })
    if (imported) store.teamChanges.publish(teamId)
  }
  // An ambiguous ticket cannot be settled by whichever legacy file sorted
  // first. Quarantine every imported claimant before any reconciliation.
  store.teamTransaction(db => db.exec(`UPDATE team_imports SET error = 'binding_conflict'
    WHERE error IS NULL AND team_id IN (
      SELECT a.team_id FROM team_denied d JOIN team_attempts a ON a.ticket_id = d.ticket_id
      UNION SELECT a.team_id FROM team_denied d JOIN team_attempts a ON a.run_id = d.run_id
      UNION SELECT a.team_id FROM team_denied d JOIN runs r ON r.run_id = d.run_id
        JOIN team_attempts a ON a.ticket_id = r.ticket_id
    )`))
  if (locked || stat(join(root, '.writer.lock'))) throw new Error('Legacy team writer locked')
}
