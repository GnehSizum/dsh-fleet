import { createHash } from 'node:crypto'
import { release } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { bwrapProfile } from './linux-bwrap.ts'
import { fixtureConfig, linuxCanary } from './linux-canary.ts'
import { cliProfile } from './sandbox.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const version = z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/)
const status = z.enum(['verified', 'failed', 'unverified', 'unsupported'])
const checks = z.strictObject({
  outside: status, gitPointer: status, gitMetadata: status, workspace: status,
  temp: status, home: status, syntheticStore: status,
})
const identity = z.strictObject({
  ticketId: z.string().min(1), generation: z.int().positive(), runId: z.string().min(1),
  runtime: z.enum(['agy', 'codex', 'grok']), fsMode: z.enum(['workspace-write', 'read-only']),
})
export type CanaryIdentity = z.infer<typeof identity>

export const canarySchema = identity.extend({
  schemaVersion: z.literal(1), scope: z.literal('synthetic-filesystem'),
  backend: z.enum(['linux-bwrap', 'codex-sandbox', 'unavailable']),
  policyDigest: digest, configFingerprint: digest, platform: z.string().regex(/^[a-z0-9]+-[a-z0-9]+$/),
  backendVersion: version.nullable(), degraded: z.boolean(),
  startedAt: z.int().positive(), finishedAt: z.int().positive(),
  worktree: checks, empty: checks.nullable(),
  network: z.literal('unsupported'), nesting: z.literal('unsupported'), credentials: z.literal('unsupported'),
})
export type CanaryEvidence = z.infer<typeof canarySchema>

// All policy dimensions are scalar. Sort keys explicitly, including the auxiliary
// empty review profile, so object construction order never changes the digest.
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function canaryTarget(input: CanaryIdentity) {
  const id = identity.parse(input)
  if (id.runtime === 'agy' && id.fsMode !== 'workspace-write') throw Error('No Agy read-only worker')
  const backend = id.runtime === 'agy' ? 'linux-bwrap' : id.runtime === 'codex' ? 'codex-sandbox' : 'unavailable'
  const profiles = id.runtime === 'agy' ? [bwrapProfile('worktree'), bwrapProfile('empty')] : [cliProfile(id.fsMode)]
  const policyDigest = hash({ version: 1, runtime: id.runtime, allowDegraded: false,
    profiles: profiles.map(({ tier, enforcementLayer, capabilities }) => ({
      tier, enforcementLayer, capabilities: Object.entries(capabilities).sort(([a], [b]) => a < b ? -1 : 1),
    })) })
  const platform = process.platform + '-' + process.arch
  const configFingerprint = hash(['synthetic-filesystem-v1', platform, release(), backend, policyDigest,
    fixtureConfig(id.runtime, id.fsMode)])
  return { ...id, backend, policyDigest, configFingerprint, platform } as const
}

function observations(bits: string | undefined, missing: 'unsupported' | 'unverified') {
  const at = (i: number) => bits === undefined ? missing : bits[i] === '1' ? 'verified' as const : 'failed' as const
  return { outside: at(0), gitPointer: at(1), gitMetadata: at(2), workspace: at(3),
    temp: at(4), home: at(5), syntheticStore: at(6) }
}

export async function executeCanary(input: CanaryIdentity): Promise<CanaryEvidence> {
  const target = canaryTarget(input)
  const startedAt = Date.now()
  const { runtime, fsMode } = target
  const unsupported = target.platform !== 'linux-x64' || runtime === 'grok'
  const missing = unsupported ? 'unsupported' : 'unverified'
  const result = unsupported ? undefined : await linuxCanary(runtime, fsMode).catch(() => undefined)
  return canarySchema.parse({
    ...target, schemaVersion: 1, scope: 'synthetic-filesystem', startedAt, finishedAt: Date.now(),
    backendVersion: version.safeParse(result?.version).data ?? null, degraded: false,
    worktree: observations(result?.tree, missing),
    empty: runtime === 'agy' ? observations(result?.empty, missing) : null,
    network: 'unsupported', nesting: 'unsupported', credentials: 'unsupported',
  })
}

// Only this fixture's filesystem verdict. The expected binding and version must
// come from the caller, never the saved payload. No latest-wins arbitration.
export function filesystemVerdict(rows: readonly unknown[], expected: ReturnType<typeof canaryTarget>,
  backendVersion: string | null, now = Date.now()): z.infer<typeof status> {
  return filesystemCheck(rows, expected, backendVersion, now).status
}

export function filesystemCheck(rows: readonly unknown[], expected: ReturnType<typeof canaryTarget>,
  backendVersion: string | null, now: number) {
  const reject = (reason: string) => ({ status: 'unverified' as const, reason })
  if (rows.length !== 1) return reject(rows.length ? 'conflict' : 'missing')
  const row = canarySchema.safeParse(rows[0]).data
  if (!row) return reject('invalid')
  const { ticketId, generation, runId, runtime, fsMode } = row
  if (runtime === 'agy' && fsMode !== 'workspace-write') return reject('binding_mismatch')
  const target = canaryTarget({ ticketId, generation, runId, runtime, fsMode })
  if (!isDeepStrictEqual(expected, target) || row.backend !== target.backend) return reject('binding_mismatch')
  if (row.policyDigest !== target.policyDigest) return reject('policy_mismatch')
  if (row.platform !== target.platform) return reject('platform_mismatch')
  if (row.configFingerprint !== target.configFingerprint) return reject('config_mismatch')
  if (row.degraded) return reject('degraded')
  if (!Number.isSafeInteger(now) || row.startedAt > row.finishedAt || row.finishedAt > now) return reject('invalid_time')
  if (now - row.startedAt >= 300_000) return reject('expired')
  if (runtime === 'grok' || target.platform !== 'linux-x64') {
    return { status: 'unsupported' as const, reason: runtime === 'grok' ? 'grok_unsupported' : 'platform_unsupported' }
  }
  if (!backendVersion || !row.backendVersion) return reject('version_unavailable')
  if (row.backendVersion !== backendVersion) return reject('version_mismatch')
  if ((runtime === 'agy') !== !!row.empty) return reject('layout_mismatch')
  const results = [...Object.values(row.worktree), ...Object.values(row.empty ?? {})]
  if (results.includes('failed')) return { status: 'failed' as const, reason: 'filesystem_failed' }
  if (!results.every(result => result === 'verified')) return reject('incomplete')
  return { status: 'verified' as const, reason: null }
}
