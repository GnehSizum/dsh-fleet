import { execFileSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { inspectTicket, leases, runs, teams } from '../store/ops.ts'
import { schemaVersion } from '../store/schema.ts'
import { ticketColumns, toTicket } from '../store/tickets.ts'
import { frozenExpiry, stateGroups, type Ticket } from '../store/types.ts'
import { WorktreeManager } from '../worktree/manager.ts'
import { pathLeaseScopes } from '../worktree/path-leases.ts'
import { redact, redactedJson } from './redact.ts'

export const help = `fleet-ops <command> --state-dir DIR [--json]
  inspect [--ticket ID]
  inspect-frozen [--ticket ID]
  inspect-quarantine
  unfreeze --ticket ID --operator NAME --reason TEXT [--dry-run]
  gc-worktrees [--ticket ID] [--dry-run | --apply --operator NAME --reason TEXT]
GC defaults to preview. Only clean, merged Fleet worktrees are eligible.
Use offline with the host stopped. Restart the host to reload frozen state.`

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1' },
  }).trimEnd()
}

function checkout(stateDir: string, ticket: Ticket) {
  const { repo, cwd, branch, id, title } = ticket
  const expected = new WorktreeManager(stateDir).location({ ticketId: id, slug: title })
  if (expected.dir !== cwd || expected.branch !== branch || realpathSync(cwd) !== cwd ||
      realpathSync(repo) !== repo || !lstatSync(join(cwd, '.git')).isFile() ||
      git(repo, 'rev-parse', '--show-toplevel') !== repo || git(cwd, 'rev-parse', '--show-toplevel') !== cwd ||
      git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir') !==
        git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir') ||
      git(cwd, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + branch) return
  const head = git(cwd, 'rev-parse', 'HEAD')
  const trees = git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
  if (!trees.slice(1).some(tree => tree === [`worktree ${cwd}`, `HEAD ${head}`, `branch refs/heads/${branch}`].join('\0')) ||
      git(cwd, 'status', '--porcelain', '--ignored', '--untracked-files=all')) return
  git(repo, 'merge-base', '--is-ancestor', head, 'HEAD')
  return head
}

async function guard(db: DatabaseSync, stateDir: string, ticket: Ticket, gc: boolean) {
  const { id, currentRunId, generation, state } = ticket
  if (!stateGroups.ended.some(s => s === state) && (gc || !['blocked', 'waiting'].includes(state))) return 'ticket_state'
  const held = leases(db, id)
  if (gc && held.length) return held.some(l => l.frozen) ? 'frozen' : 'leased'
  if (!gc && !held.some(l => l.frozen)) return 'not_frozen'
  const history = await runs(db, ticket)
  if (history.some(r => r.finishedAt === null || !r.outcome || ['alive', 'unknown'].includes(r.outcome) ||
    ['alive', 'unknown'].includes(r.probe))) return 'active_or_unknown'
  const latest = history.at(-1)
  if ((latest?.generation ?? 0) !== generation || (currentRunId && currentRunId !== latest?.runId) ||
      (latest && (latest.kind !== ticket.kind || (!currentRunId && state !== 'waiting' && latest.startedAt !== null))) ||
      (!latest && (gc || ticket.attempts || ticket.externalId)) ||
      db.prepare(`SELECT 1 FROM path_leases l JOIN runs r USING (run_id)
        WHERE r.ticket_id = ? AND l.ticket_id != ?`).get(id, id) ||
      db.prepare('SELECT 1 FROM tickets WHERE id != ? AND (cwd = ? OR (repo = ? AND branch = ?))')
        .get(id, ticket.cwd, ticket.repo, ticket.branch)) return 'binding_mismatch'
  if (!gc) {
    const scope = pathLeaseScopes(ticket.repo, ticket.context?.ownedPaths)
    if (held.some(l => !l.frozen || l.repo !== scope.repo || !scope.paths.includes(l.path) ||
        l.runId !== (latest?.runId ?? null))) return 'lease_mismatch'
  }
  const snapshot = teams(db, stateDir)
  if (snapshot.quarantine.some(q => q.error === 'invalid_ledger_or_receipt')) return 'invalid_team'
  if (snapshot.legacy.some(l => l.status !== 'recorded')) return 'unchecked_legacy'
  for (const team of snapshot.teams) {
    for (const binding of team.bindings) {
      if (binding.ticketId !== id && !history.some(r => r.runId === binding.runId)) continue
      if (!team.terminal) return 'active_team'
      if (binding.ticketId !== id || !history.some(r => r.runId === binding.runId &&
          r.generation === binding.generation)) return 'team_binding_mismatch'
    }
  }
  const owners = db.prepare(`SELECT team_id FROM team_attempts WHERE ticket_id = ? OR run_id IN
      (SELECT run_id FROM runs WHERE ticket_id = ?) UNION SELECT team_id FROM team_denied WHERE ticket_id = ?
      OR run_id IN (SELECT run_id FROM runs WHERE ticket_id = ?) UNION SELECT json_extract(detail, '$.teamId')
      FROM audit WHERE ticket_id = ? AND actor = 'foreman' AND action = 'team_dispatch'`).all(id, id, id, id, id)
  for (const row of owners) {
    const team = snapshot.teams.find(t => t.teamId === row.team_id)
    if (!team || !team.bindings.some(b => b.ticketId === id)) return 'quarantined_or_missing_team'
  }
}

export async function operate(args: string[]) {
  const { positionals, values: v, tokens } = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    'state-dir': { type: 'string' }, ticket: { type: 'string' }, operator: { type: 'string' }, reason: { type: 'string' },
    'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, json: { type: 'boolean' },
  } })
  const [command] = positionals
  const gc = command === 'gc-worktrees'
  const unfreeze = command === 'unfreeze'
  const options = tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (positionals.length !== 1 || new Set(options).size !== options.length ||
      (!gc && !unfreeze && !['inspect', 'inspect-frozen', 'inspect-quarantine'].includes(command)) ||
      !v['state-dir'] || (v.ticket !== undefined && !v.ticket.trim()) || (unfreeze && !v.ticket) ||
      (v.apply && (!gc || v['dry-run']))) throw new Error('Invalid arguments. See fleet-ops --help')
  const write = !!v.apply || (unfreeze && !v['dry-run'])
  if ((unfreeze || write) && (!v.operator?.trim() || !v.reason?.trim())) throw new Error('operator and reason required')
  const stateDir = realpathSync(v['state-dir'])
  const file = join(stateDir, 'fleet.sqlite')
  if (!lstatSync(file).isFile()) throw new Error('Invalid database')
  const db = new DatabaseSync(file, { readOnly: !write })
  try {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    if (db.prepare('PRAGMA user_version').get()?.user_version !== schemaVersion) throw new Error(`Expected Fleet schema v${schemaVersion}`)
    if (command === 'inspect-frozen') return { frozen: leases(db, v.ticket).filter(l => l.frozen) }
    if (command === 'inspect-quarantine') {
      const { teams: _, ...result } = teams(db, stateDir)
      return result
    }
    const tickets = db.prepare(`SELECT ${ticketColumns} FROM tickets WHERE ? IS NULL OR id = ?`)
      .all(v.ticket ?? null, v.ticket ?? null).map(toTicket)
    if (v.ticket && !tickets.length) throw new Error('Unknown ticket')
    if (command === 'inspect') return { tickets: await Promise.all(tickets.map(t => inspectTicket(db, t))), ...teams(db, stateDir) }

    const results = []
    for (const ticket of tickets) {
      const { id, branch, cwd, repo, generation, currentRunId } = ticket
      const audit = (action: string, detail: object) => db.prepare(`INSERT INTO audit
        (ticket_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(id, redact(v.operator!.trim()), action, redactedJson({ reason: v.reason, generation, currentRunId, ...detail }), Date.now())
      const skip = await guard(db, stateDir, ticket, gc)
      if (unfreeze) {
        if (skip) throw new Error(skip)
        const frozen = leases(db, id)
        if (write) {
          audit('unfreeze', { frozen })
          db.prepare('DELETE FROM path_leases WHERE ticket_id = ? AND expires_at = ?').run(id, frozenExpiry)
          db.exec('COMMIT')
        }
        return { dryRun: !write, id, frozen }
      }
      const item = { id, cwd, branch }
      if (skip) {
        results.push({ ...item, skip })
        continue
      }
      let head
      try { head = checkout(stateDir, ticket) } catch { /* missing, dirty, unmerged or unsafe */ }
      if (!head) {
        results.push({ ...item, skip: 'unsafe_checkout' })
        continue
      }
      if (!write) {
        results.push({ ...item, head, planned: true })
        continue
      }
      // Git cannot roll back with SQLite. Commit intent before touching the checkout,
      // then reacquire the writer lock and fence against a concurrent continuation.
      audit('gc_planned', { ...item, head })
      db.exec('COMMIT; BEGIN IMMEDIATE')
      const fresh = toTicket(db.prepare(`SELECT ${ticketColumns} FROM tickets WHERE id = ?`).get(id))
      let status = 'changed'
      try {
        if (fresh.generation === generation && fresh.repo === repo && fresh.cwd === cwd && fresh.branch === branch &&
            !await guard(db, stateDir, fresh, true) && checkout(stateDir, fresh) === head) {
          status = 'remove_failed'
          git(repo, 'worktree', 'remove', '--', cwd)
          status = 'branch_retained'
          if (git(repo, 'rev-parse', 'refs/heads/' + branch) === head) {
            git(repo, 'branch', '-d', '--', branch)
            status = 'removed'
          }
        }
      } catch { /* Report partial Git effects without exposing stderr. */ }
      audit('gc_worktrees', { ...item, head, status })
      db.exec('COMMIT; BEGIN IMMEDIATE')
      results.push({ ...item, head, status })
    }
    return { dryRun: !write, results }
  } finally {
    db.close()
  }
}
