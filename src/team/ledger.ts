import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Changes } from '../changes.ts'
import type { DeploymentConfig } from '../deployment.ts'
import { executionHostId, processIdentity } from '../executors/process.ts'
import { assertTransition, ledgerState, teamIdSchema, teamSchema, type Team } from './state.ts'

// All instances sharing a stateDir queue here. Other processes must acquire the same exclusive file.
const writers = new Map<string, Promise<void>>()

async function serialize<T>(root: string, work: () => Promise<T>): Promise<T> {
  const previous = writers.get(root)
  const { promise: current, resolve: release } = Promise.withResolvers<void>()
  writers.set(root, current)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (writers.get(root) === current) writers.delete(root)
  }
}

async function stat(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function directory(path: string) {
  const entry = await stat(path)
  if (entry && !entry.isDirectory()) throw new Error('Invalid team directory')
  return !!entry
}

async function syncDirectory(path: string) {
  const dir = await open(path, 'r')
  try {
    await dir.sync()
  } finally {
    await dir.close()
  }
}

async function ensureDirectory(path: string) {
  if (await directory(path)) return
  await mkdir(path, { recursive: true, mode: 0o700 })
  await syncDirectory(dirname(path))
}

async function withLock<T>(root: string, work: (check: () => Promise<void>) => Promise<T>) {
  const identity = processIdentity(process.pid)
  if (!identity) throw new Error('Cannot identify team writer process')
  await ensureDirectory(root)
  const path = join(root, '.writer.lock')
  const owner = JSON.stringify({ ...identity, hostId: executionHostId, nonce: randomUUID() })
  const lock = await open(path, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new Error('Team writer locked. Inspect owner before recovering stale or invalid locks.')
    throw error
  })
  try {
    await lock.writeFile(owner)
    await lock.sync()
    const original = await lock.stat()
    const check = async () => {
      const current = await lstat(path)
      if (current.dev !== original.dev || current.ino !== original.ino || await readFile(path, 'utf8') !== owner) {
        throw new Error('Team writer lock changed')
      }
    }
    try {
      return await work(check)
    } finally {
      // Never remove an unrecognized lock, even on a failed transaction.
      await check()
      await unlink(path)
    }
  } finally {
    await lock.close()
  }
}

async function replace(root: string, team: Team, check: () => Promise<void>) {
  const data = JSON.stringify(teamSchema.parse(team)) + '\n'
  const dir = join(root, team.teamId)
  await ensureDirectory(dir)
  // v1 has no SQLite dispatch marker. Publish a deny-only index before
  // exposing a binding so a subsequent unreadable ledger cannot requeue it.
  if (team.schemaVersion === 1) {
    const bindings = recoveryBindings(team)
    if (bindings.length) await publish(dir, 'bindings', JSON.stringify(bindings), check)
  }
  await publish(dir, 'ledger', data, check)
}

function recoveryBindings(team: Team) {
  return team.tasks.flatMap(task => task.attempts.filter(a => a.ticketId || a.runId)
    .map(({ ticketId, runId }) => ({ ticketId, runId })))
}

async function publish(dir: string, name: string, data: string, check: () => Promise<void>) {
  const temp = join(dir, `.${name}.${randomUUID()}.tmp`)
  const file = await open(temp, 'wx', 0o600)
  try {
    try {
      await file.writeFile(data)
      await file.sync()
    } finally {
      await file.close()
    }
    await check()
    await rename(temp, join(dir, name + '.json'))
  } catch (error) {
    await unlink(temp).catch(() => {}) // Recovery ignores all unpublished temp files.
    throw error
  }
  await syncDirectory(dir)
}

export abstract class TeamLedger {
  readonly changes: Changes
  private readonly root: string

  constructor(config: Pick<DeploymentConfig, 'stateDir' | 'team'>) {
    if (config.team?.enabled !== true) throw new Error('Team service disabled')
    this.root = join(config.stateDir, 'teams')
    this.changes = new Changes(this.root)
  }

  async getTeam(teamId: string): Promise<Team | undefined> {
    const dir = join(this.root, teamIdSchema.parse(teamId))
    if (!await directory(this.root) || !await directory(dir)) return
    const path = join(dir, 'ledger.json')
    const entry = await stat(path)
    if (!entry) return
    if (!entry.isFile()) throw new Error('Invalid team ledger file')
    const data = await readFile(path)
    try {
      const json = new TextDecoder('utf-8', { fatal: true }).decode(data)
      const team = teamSchema.parse(JSON.parse(json))
      if (team.teamId === teamId) return team
    } catch {
      // Do not include untrusted ledger contents in the error.
    }
    throw new Error(`Invalid team ledger or unsupported schema version: ${teamId}`)
  }

  // Reconstruct request ownership from published snapshots, without a second file to reconcile.
  private async readAll() {
    const teams: Team[] = []
    const owners = new Map<string, string>()
    if (!await directory(this.root)) return { teams, owners }
    for (const id of (await readdir(this.root)).sort()) {
      if (!teamIdSchema.safeParse(id).success) continue
      const team = await this.getTeam(id)
      if (!team) {
        if (await stat(join(this.root, id, 'bindings.json'))) throw new Error('Missing team ledger with v1 bindings')
        continue
      }
      for (const { requestId } of team.tasks.flatMap(task => task.attempts)) {
        if (owners.has(requestId)) throw new Error('Duplicate requestId across team ledgers')
        owners.set(requestId, id)
      }
      teams.push(team)
    }
    return { teams, owners }
  }

  async listTeams() {
    return (await this.readAll()).teams
  }

  // Independently salvage *exclusions*, never execution authority. A corrupt
  // sibling must not hide bindings from the rest of the directory.
  protected async recoveryExclusions() {
    const rows: ReturnType<typeof recoveryBindings> = []
    if (!await directory(this.root)) return rows
    for (const id of await readdir(this.root)) {
      if (!teamIdSchema.safeParse(id).success) continue
      const team = await this.getTeam(id).catch(() => undefined)
      if (team) {
        rows.push(...recoveryBindings(team))
        continue
      }
      const dir = join(this.root, id)
      const path = join(dir, 'bindings.json')
      try {
        if (!await directory(dir) || !(await stat(path))?.isFile()) continue
        for (const row of JSON.parse(await readFile(path, 'utf8'))) {
          if (typeof row?.ticketId === 'string' || typeof row?.runId === 'string') {
            rows.push({ ticketId: typeof row.ticketId === 'string' ? row.ticketId : null,
              runId: typeof row.runId === 'string' ? row.runId : null })
          }
        }
      } catch {
        // Keep collecting independent SQL and filesystem exclusions.
      }
    }
    return rows
  }

  protected create(team: Team, claim?: () => void) {
    return serialize(this.root, () => withLock(this.root, async check => {
      if (await this.getTeam(team.teamId)) throw new Error('Duplicate teamId')
      if (team.schemaVersion === 2) {
        if (!team.approval || !('approvalId' in team.approval) || !claim) throw new Error('Missing host approval')
        teamSchema.parse(team)
        if (team.approval.expiresAt <= Date.now()) throw new Error('Expired approval')
        claim()
      }
      await replace(this.root, team, check)
      this.changes.publish(team.teamId)
      return team
    }))
  }

  protected update<T>(teamId: string, change: (team: Team) => T | Promise<T>, claimRequestId?: string) {
    return serialize(this.root, () => withLock(this.root, async check => {
      let team: Team | undefined
      if (claimRequestId) {
        const { teams, owners } = await this.readAll()
        const owner = owners.get(claimRequestId)
        if (owner && owner !== teamId) throw new Error('requestId belongs to another team')
        team = teams.find(t => t.teamId === teamId)
      } else {
        team = await this.getTeam(teamId)
      }
      if (!team) throw new Error('Team not found')
      const { planDigest, schemaVersion } = team
      const before = JSON.stringify(team)
      const value = await change(team)
      if (team.teamId !== teamId) throw new Error('Cannot change teamId')
      if (team.planDigest !== planDigest || team.schemaVersion !== schemaVersion) throw new Error('Immutable team plan')
      if (before === JSON.stringify(team)) return value
      const next = ledgerState(team)
      if (team.state !== next) assertTransition(team.state, next)
      team.state = next
      team.updatedAt = Math.max(Date.now(), team.updatedAt)
      await replace(this.root, team, check)
      this.changes.publish(teamId)
      return value
    }))
  }
}
