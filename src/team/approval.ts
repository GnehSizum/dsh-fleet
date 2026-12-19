import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { DeploymentConfig } from '../deployment.ts'
import type { Team } from './state.ts'
import { approvalMetadata, checkPolicy, freezeTemplate, frozenFields, id, oid, planDigest, startSchema, templateSchema,
  type PlanInput } from './plan.ts'

export const approvalFile = approvalMetadata.extend({
  initiatorSession: id, template: templateSchema, baseCommit: oid,
  paths: z.array(frozenFields.pick({ leasePaths: true, resolvedPaths: true })),
})
export const maxApprovalBytes = 1024 * 1024
export const fileHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export const frozenPaths = ({ leasePaths, resolvedPaths }: z.output<typeof frozenFields>) => ({ leasePaths, resolvedPaths })

export async function approvalDirectory(stateDir: string) {
  const parent = await lstat(stateDir)
  if (!parent.isDirectory() || parent.uid !== process.geteuid?.() || (parent.mode & 0o022) ||
      await realpath(stateDir) !== resolve(stateDir)) throw new Error('Unsafe state directory')
  return join(stateDir, 'team-approvals')
}

export async function checkedDirectory(stateDir: string) {
  const dir = await approvalDirectory(stateDir)
  const stat = await lstat(dir)
  if (!stat.isDirectory() || stat.uid !== process.geteuid?.() ||
      (stat.mode & 0o7777) !== 0o700) throw new Error('Unsafe approval directory')
  return dir
}

async function readApproval(config: DeploymentConfig, approvalId: string) {
  const dir = await checkedDirectory(config.stateDir)
  const path = join(dir, approvalId + '.json')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() ||
        (stat.mode & 0o7777) !== 0o600 || stat.size > maxApprovalBytes) throw new Error('Unsafe approval file')
    const bytes = Buffer.alloc(stat.size)
    const { bytesRead } = await file.read(bytes)
    const current = await lstat(path)
    if (bytesRead !== stat.size || current.ino !== stat.ino || current.dev !== stat.dev ||
        current.ctimeMs !== stat.ctimeMs || await realpath(path) !== path) throw new Error('Approval changed')
    // The trust anchor is outside both the tool arguments and writable state.
    const hash = fileHash(bytes)
    if (!config.team.approvalHashes?.includes(hash)) throw new Error('Unapproved file')
    const data = approvalFile.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)))
    if (data.approvalId !== approvalId || !bytes.equals(Buffer.from(JSON.stringify(data) + '\n'))) {
      throw new Error('Invalid approval')
    }
    return { data, hash }
  } finally {
    await file.close()
  }
}

export function checkReceipt(db: DatabaseSync, { teamId, planDigest, approval }: Team) {
  if (!approval || !('approvalId' in approval)) return
  const row = db.prepare('SELECT value, revision FROM settings WHERE key = ?').get('team.approval.' + approval.approvalId)
  if (row?.revision !== 1 || row.value !== JSON.stringify({ teamId, planDigest, approval })) {
    throw new Error('Missing team approval receipt')
  }
}

export async function approvedPlan(input: PlanInput, session: string, config: DeploymentConfig,
  resolveBase: (repo: string) => Promise<string>) {
  const args = startSchema.parse(input)
  const approvalId = 'approval' in args ? args.approval.approvalId : args.approvalId
  const { data, hash } = await readApproval(config, approvalId)
  const { initiatorSession, template, baseCommit, paths, ...metadata } = data
  const now = Date.now()
  if (initiatorSession !== session || metadata.approvedAt > now || metadata.expiresAt <= now) throw new Error('Approval mismatch')
  if ('approval' in args) {
    const { approval, ...requested } = args
    if (!isDeepStrictEqual(template, requested)) throw new Error('Approval mismatch')
  }
  checkPolicy(template, config.team.maxConcurrency, config.verification, config.agy)
  const frozen = await freezeTemplate(template, resolveBase)
  if (frozen.baseCommit !== baseCommit || !isDeepStrictEqual(frozen.tasks.map(frozenPaths), paths)) {
    throw new Error('Approved baseline changed')
  }
  const plan = { ...frozen, initiatorSession, approval: { ...metadata, fileHash: hash } }
  const digest = planDigest(plan)
  if ('expectedPlanDigest' in args && args.expectedPlanDigest.toLowerCase() !== digest) throw new Error('Approval mismatch')
  return { ...plan, planDigest: digest }
}
