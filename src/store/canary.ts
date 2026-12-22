import { isDeepStrictEqual } from 'node:util'
import { canarySchema, canaryTarget, executeCanary, filesystemCheck, type CanaryIdentity } from '../app/sandbox-canary.ts'
import { bwrapProfile } from '../app/linux-bwrap.ts'
import { cliProfile } from '../app/sandbox.ts'
import type { TicketStore } from './db.ts'

function current(store: TicketStore, runId: string) {
  const run = store.getRun(runId)
  if (!run?.startedAt || run.kind === 'ds') return
  const { ticketId, generation, kind: runtime } = run
  const ticket = store.getTicket(ticketId)
  if (ticket?.currentRunId !== runId || ticket.generation !== generation || ticket.kind !== runtime ||
      !ticket.writeScope || (runtime === 'agy' && ticket.writeScope !== 'workspace-write')) return
  return { ticketId, generation, runId, runtime, fsMode: ticket.writeScope } satisfies CanaryIdentity
}

// Explicit host-only diagnostic after claim. Never hold a SQLite transaction
// across a subprocess. A crash, duplicate attempt or stale completion fails closed.
export async function probeRun(store: TicketStore, runId: string) {
  const { identity, id } = store.teamTransaction(db => {
    const identity = current(store, runId)
    if (!identity || !store.isRunCurrent(runId)) throw Error('Expected active sandbox run')
    // Frozen M5/M6 readers accept at most v17. This optional extension has its
    // own format version and is absent on unprobed databases.
    db.exec(`CREATE TABLE IF NOT EXISTS sandbox_canaries (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
      payload TEXT CHECK (payload IS NULL OR json_valid(payload))
    );
    CREATE INDEX IF NOT EXISTS sandbox_canaries_run ON sandbox_canaries(run_id)`)
    const id = db.prepare('INSERT INTO sandbox_canaries(run_id) VALUES (?)').run(runId).lastInsertRowid
    return { identity, id }
  })
  const evidence = await executeCanary(identity)
  store.teamTransaction(db => {
    if (!store.isRunCurrent(runId) || !isDeepStrictEqual(current(store, runId), identity) ||
        db.prepare('UPDATE sandbox_canaries SET payload = ? WHERE id = ? AND run_id = ? AND payload IS NULL')
          .run(JSON.stringify(evidence), id, runId).changes !== 1) throw Error('Stale sandbox probe')
  })
  return evidence
}

function readProbe(store: TicketStore, runId: string) {
  return store.teamTransaction(db => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sandbox_canaries'").get()) {
      return { reason: 'missing' }
    }
    const rows = db.prepare('SELECT payload FROM sandbox_canaries WHERE run_id = ? LIMIT 2').all(runId)
    if (rows.length !== 1) return { reason: rows.length ? 'conflict' : 'missing' }
    if (rows[0].payload === null) return { reason: 'interrupted' }
    try {
      const evidence = canarySchema.safeParse(JSON.parse(String(rows[0].payload))).data
      if (evidence) return { evidence }
    } catch {
      // Corrupt data supplies no evidence.
    }
    return { reason: 'invalid' }
  }, 'read')
}

export function readRunCanary(store: TicketStore, runId: string) {
  const { evidence } = readProbe(store, runId)
  if (evidence?.runId === runId) return evidence
}

export function runFilesystemVerdict(store: TicketStore, expected: CanaryIdentity, backendVersion: string | null) {
  return runFilesystemCheck(store, expected, backendVersion, Date.now()).status
}

export function runFilesystemCheck(store: TicketStore, expected: CanaryIdentity, backendVersion: string | null, now: number) {
  return store.teamTransaction(db => {
    const reject = (reason: string) => ({ status: 'unverified' as const, reason })
    const { ticketId, generation, runtime, runId, fsMode } = expected
    const { evidence: row, reason } = readProbe(store, runId)
    if (!row) return reject(reason)
    const run = store.getRun(runId)
    if (!run?.startedAt || !isDeepStrictEqual(current(store, runId), expected)) return reject('binding_mismatch')
    if (row.startedAt < run.startedAt || (run.finishedAt !== null && row.finishedAt > run.finishedAt)) {
      return reject('outside_run')
    }
    // Launch declarations can contradict the probe, never supply missing observations.
    const launches = db.prepare(`SELECT 1 FROM audit WHERE ticket_id = ? AND generation = ?
      AND actor = 'scheduler' AND action = 'sandbox_launch' LIMIT 2`).all(ticketId, generation)
    if (launches.length) {
      const receipt = store.sandboxReceipt(ticketId, runId)
      const profile = runtime === 'agy' ? bwrapProfile('worktree') : cliProfile(fsMode)
      if (receipt?.degraded) return reject('launch_degraded')
      if (launches.length !== 1 || !receipt || receipt.tier !== profile.tier ||
          receipt.enforcementLayer !== profile.enforcementLayer || receipt.evidence !== profile.evidence ||
          !isDeepStrictEqual(receipt.capabilities, profile.capabilities) ||
          (runtime === 'codex' && receipt.version && receipt.version.replace(/^(codex-cli )?v?/, '') !== backendVersion)) {
        return reject('launch_conflict')
      }
    }
    return filesystemCheck([row], canaryTarget(expected), backendVersion, now)
  }, 'read')
}
