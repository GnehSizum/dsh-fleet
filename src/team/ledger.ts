import type { DatabaseSync } from 'node:sqlite'
import type { Changes } from '../changes.ts'
import type { DeploymentConfig } from '../deployment.ts'
import type { TicketStore } from '../store/db.ts'
import { checkReceipt } from './approval.ts'
import { teamIdSchema } from './plan.ts'
import { assertTransition, ledgerState, teamSchema, type Team } from './state.ts'

export function readTeam(db: DatabaseSync, teamId: string) {
  teamIdSchema.parse(teamId)
  const legacy = db.prepare('SELECT error FROM team_imports WHERE team_id = ?').get(teamId)
  if (legacy?.error) throw new Error('Team quarantined')
  const row = db.prepare('SELECT payload, revision FROM teams WHERE team_id = ?').get(teamId)
  if (!row && legacy) throw new Error('Missing imported team')
  if (!row) return
  const parsed = teamSchema.safeParse(JSON.parse(String(row.payload)))
  if (!parsed.success || parsed.data.teamId !== teamId) throw new Error('Invalid team ledger')
  checkReceipt(db, parsed.data)
  return { team: parsed.data, revision: Number(row.revision) }
}

export abstract class TeamLedger {
  readonly changes: Changes
  protected readonly stateDir: string
  protected readonly maxConcurrency: number
  private readonly audits = new WeakMap<Team, Parameters<TicketStore['appendAudit']>[]>()
  private readonly pending = new Map<string, Promise<void>>()

  constructor(config: Pick<DeploymentConfig, 'stateDir' | 'team'>, protected readonly store: TicketStore) {
    if (config.team?.enabled !== true) throw new Error('Team service disabled')
    this.stateDir = config.stateDir
    this.maxConcurrency = config.team.maxConcurrency
    this.changes = store.teamChanges
  }

  async getTeam(teamId: string): Promise<Team | undefined> {
    return this.store.teamTransaction(db => readTeam(db, teamId)?.team, 'read')
  }

  async listTeams() {
    return this.store.teamTransaction(db => db.prepare(`SELECT team_id FROM teams
      LEFT JOIN team_imports USING (team_id) WHERE error IS NULL ORDER BY team_id`).all()
      .map(row => readTeam(db, String(row.team_id))!.team), 'read')
  }

  protected create(team: Team) {
    const validated = teamSchema.parse(team)
    const { teamId, planDigest, approval } = validated
    if (team.schemaVersion !== 2 || !approval || !('approvalId' in approval)) throw new Error('Missing host approval')
    this.store.teamTransaction(db => {
      if (readTeam(db, teamId)) throw new Error('Duplicate teamId')
      if (approval.expiresAt <= Date.now()) throw new Error('Expired approval')
      const receipt = { teamId, planDigest, approval }
      const key = 'team.approval.' + approval.approvalId
      if (db.prepare('SELECT 1 FROM settings WHERE key GLOB ?').get(key + '.audit.*')) throw new Error('Replayed approval')
      const claim = this.store.updateVersionedSetting(key, before => before === undefined
        ? { value: JSON.stringify(receipt), actor: approval.approvedBy, action: 'team_approved', before: null, after: receipt }
        : undefined)
      if (!claim) throw new Error('Replayed approval')
      db.prepare('INSERT INTO teams(team_id, payload) VALUES (?, ?)').run(teamId, JSON.stringify(validated))
    })
    this.changes.publish(teamId)
    return team
  }

  // Queue local stops/probes against Foreman. BEGIN IMMEDIATE and the revision
  // check arbitrate writers on different connections.
  private async ordered<T>(teamId: string, operation: () => T | Promise<T>) {
    const previous = this.pending.get(teamId)
    const { promise, resolve } = Promise.withResolvers<void>()
    this.pending.set(teamId, promise)
    await previous
    try {
      return await operation()
    } finally {
      resolve()
      if (this.pending.get(teamId) === promise) this.pending.delete(teamId)
    }
  }

  private snapshot(db: DatabaseSync, teamId: string) {
    const row = readTeam(db, teamId)
    if (!row) throw new Error('Team not found')
    const { team, revision } = row
    return { team, revision, teamId, planDigest: team.planDigest, schemaVersion: team.schemaVersion,
      before: JSON.stringify(team) }
  }

  protected ticketAudit(team: Team, ...entry: Parameters<TicketStore['appendAudit']>) {
    const staged = this.audits.get(team)
    if (staged) staged.push(entry)
    else this.store.appendAudit(...entry)
  }

  private save(db: DatabaseSync, snapshot: ReturnType<TeamLedger['snapshot']>) {
    const { team, teamId, revision, before, planDigest, schemaVersion } = snapshot
    if (team.teamId !== teamId || team.planDigest !== planDigest || team.schemaVersion !== schemaVersion) {
      throw new Error('Immutable team plan')
    }
    if (before === JSON.stringify(team)) return false
    const next = ledgerState(team)
    if (team.state !== next) assertTransition(team.state, next)
    team.state = next
    team.updatedAt = Math.max(Date.now(), team.updatedAt)
    const payload = JSON.stringify(teamSchema.parse(team))
    checkReceipt(db, team)
    const result = db.prepare(`UPDATE teams SET payload = ?, revision = revision + 1 WHERE team_id = ? AND revision = ?
      AND NOT EXISTS (SELECT 1 FROM team_imports WHERE team_id = ? AND error IS NOT NULL)`)
      .run(payload, teamId, revision, teamId)
    if (!result.changes) throw new Error('Team changed during reconciliation')
    for (const entry of this.audits.get(team) ?? []) this.store.appendAudit(...entry)
    return true
  }

  protected update<T>(teamId: string, change: (team: Team) => T) {
    return this.ordered(teamId, () => {
      let changed = false
      const result = this.store.teamTransaction(db => {
        const snapshot = this.snapshot(db, teamId)
        if (snapshot.schemaVersion !== 2) throw new Error('Legacy team is read-only')
        const result = change(snapshot.team)
        changed = this.save(db, snapshot)
        return result
      })
      if (changed) this.changes.publish(teamId)
      return result
    })
  }

  // External stops and probes must complete without holding a SQLite transaction.
  // Commit only against the exact snapshot inspected before awaiting them.
  protected coordinate<T>(teamId: string, operation: (team: Team) => Promise<T>) {
    return this.ordered(teamId, async () => {
      const snapshot = this.store.teamTransaction(db => this.snapshot(db, teamId), 'read')
      this.audits.set(snapshot.team, [])
      const result = await operation(snapshot.team)
      if (this.store.teamTransaction(db => this.save(db, snapshot))) this.changes.publish(teamId)
      return result
    })
  }
}
