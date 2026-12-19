import { constants, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { probeProcess } from '../executors/process.ts'
import { fileHash } from '../team/approval.ts'
import { readTeam } from '../team/ledger.ts'
import { isTerminal, summarizeTeam } from '../team/state.ts'
import { knownTokens, knownUsage, summarizeCost, sumKnown } from './cost.ts'
import { frozenExpiry, reviewMetadata, type ExecutionRun, type Ticket, type PathLease } from './types.ts'

export function leases(db: DatabaseSync, ticketId?: string) {
  return (db.prepare(`SELECT repo, ticket_id AS ticketId, run_id AS runId, path, acquired_at AS acquiredAt,
    renewed_at AS renewedAt, expires_at AS expiresAt FROM path_leases WHERE ? IS NULL OR ticket_id = ?`)
    .all(ticketId ?? null, ticketId ?? null) as Omit<PathLease, 'token'>[]).map(row => ({ ...row, frozen: row.expiresAt === frozenExpiry }))
}

type Run = Pick<ExecutionRun, 'runId' | 'generation' | 'hostId' | 'pid' | 'pidStart' | 'startedAt' | 'finishedAt' |
  'outcome' | 'kind'> & { endSeq: number | null }

async function probe(run: Run, cwd: string) {
  if (run.pid === null && run.pidStart === null) {
    if (run.startedAt === null && run.finishedAt !== null) return 'unlaunched'
    return run.kind === 'ds' && Number.isSafeInteger(run.endSeq) && run.finishedAt !== null ? 'completed' : 'unknown'
  }
  if (!run.pid || run.pid <= 1 || run.pid > 0x7fffffff) return 'unknown'
  const status = await probeProcess({ ...run, cwd, signal: new AbortController().signal })
  if (status !== 'gone') return status
  // As in scheduler recovery, an exited leader can leave a detached group behind.
  try {
    process.kill(-run.pid, 0)
    return 'alive'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown'
  }
}

export async function runs(db: DatabaseSync, ticket: Ticket) {
  const rows = db.prepare(`SELECT run_id AS runId, generation, kind, host_id AS hostId, pid, pid_start AS pidStart,
    started_at AS startedAt, finished_at AS finishedAt, outcome, json_extract(ds_turn, '$.endSeq') AS endSeq
    FROM runs WHERE ticket_id = ? ORDER BY generation`).all(ticket.id) as Run[]
  return Promise.all(rows.map(async row => ({ ...row, probe: await probe(row, ticket.cwd) })))
}

export async function inspectTicket(db: DatabaseSync, ticket: Ticket) {
  const { id, repo, cwd, branch, state, generation, currentRunId } = ticket
  const usage = {
    knownTokens: knownTokens.bind(null, db),
    costSummary: (_: string, filter: { runId?: string }) => summarizeCost(db, ticket, filter),
  }
  const history = (await runs(db, ticket)).map(run => ({ ...run, knownTokens: knownUsage(usage, id, run.runId) }))
  const verification = db.prepare(`SELECT generation, run_id AS runId, head, tests FROM verification_results
    WHERE ticket_id = ?`).all(id).map(({ tests, ...key }) => ({ ...key,
      tests: JSON.parse(String(tests)).map(({ status, exitCode }: { status: string; exitCode: number | null }) =>
        ({ status, exitCode })) }))
  const reviews = db.prepare(`SELECT generation, run_id AS runId, head, verdict, degraded, models FROM reviews
    WHERE ticket_id = ? ORDER BY id DESC`).all(id).map(({ models, degraded, verdict, ...key }) => ({
      ...key, verdict, degraded: !!degraded, productionAccepted: reviewMetadata({ models, degraded, verdict }).productionAccepted,
    }))
  const deliveryFailures = db.prepare(`SELECT run_key AS runKey, state, attempts, last_error AS lastError FROM deliveries
    WHERE ticket_id = ? AND (state = 'dropped' OR last_error IS NOT NULL OR (state != 'delivered' AND attempts >= 3))
    AND last_error IS NOT 'withdrawn'`).all(id)
  return { id, repo, cwd, branch, state, generation, currentRunId: currentRunId ?? null, runs: history,
    leases: leases(db, id), verification, reviews, deliveryFailures, knownTokens: sumKnown(history.map(r => r.knownTokens)) }
}

export function teams(db: DatabaseSync, stateDir: string) {
  const imports = db.prepare(`SELECT team_id AS teamId, digest, recorded_at AS recordedAt, error FROM team_imports`).all()
  const quarantine = imports.filter(row => row.error !== null).map(row => ({ teamId: String(row.teamId), error: String(row.error) }))
  const denied = db.prepare('SELECT team_id AS teamId, ticket_id AS ticketId, run_id AS runId FROM team_denied').all()
  const root = join(stateDir, 'teams')
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
  const dir = stat(root)
  const legacy = dir?.isDirectory() ? readdirSync(root).flatMap(teamId => {
    const path = join(root, teamId)
    if (!stat(path)?.isDirectory()) return [{ teamId, status: 'unsafe' }]
    const file = join(path, 'ledger.json')
    const ledger = stat(file)
    const bindings = stat(join(path, 'bindings.json'))
    const locked = stat(join(path, '.writer.lock'))
    if (!ledger && !bindings && !locked) return []
    if (!ledger?.isFile() || locked || (bindings && !bindings.isFile())) return [{ teamId, status: 'unsafe' }]
    const prior = imports.find(row => row.teamId === teamId)
    if (!prior) return [{ teamId, status: 'unimported' }]
    const digest = fileHash(readFileSync(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK }))
    return [{ teamId, status: digest === prior.digest ? 'recorded' : 'changed' }]
  }) : dir ? [{ teamId: null, status: 'unsafe' }] : []
  const summaries = db.prepare('SELECT team_id FROM teams UNION SELECT team_id FROM team_imports').all().flatMap(row => {
    const teamId = String(row.team_id)
    if (quarantine.some(q => q.teamId === teamId)) return []
    try {
      const { team, revision } = readTeam(db, teamId)!
      const summary = summarizeTeam(team)
      return [{ ...summary, revision, schemaVersion: team.schemaVersion, terminal: isTerminal(team.state),
        approval: team.approval ?? null, integration: summary.integration?.status,
        bindings: team.tasks.flatMap(t => t.attempts.map(a => ({ taskKey: t.taskKey, ticketId: a.ticketId,
          runId: a.runId, generation: a.generation, state: a.state, productionAccepted: a.productionAccepted }))) }]
    } catch {
      quarantine.push({ teamId, error: 'invalid_ledger_or_receipt' })
      return []
    }
  })
  return { imports, quarantine, denied, legacy, teams: summaries }
}
