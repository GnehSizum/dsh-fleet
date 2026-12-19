import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { approvalDirectory, approvalFile, checkedDirectory, fileHash, frozenPaths, maxApprovalBytes } from '../src/team/approval.ts'
import { freezeTemplate, planDigest } from '../src/team/plan.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'

const request = approvalFile.omit({ approvalId: true, approvedAt: true, baseCommit: true, paths: true })

// Host-only source checkout utility. The deployment pin is a separate operator action.
export async function approve(stateDir: string, input: unknown, baseRef = 'HEAD') {
  const data = request.parse(input)
  const manager = new WorktreeManager(stateDir, baseRef)
  const plan = await freezeTemplate(data.template, repo => manager.resolveBase(repo))
  const approvedAt = Date.now()
  if (approvedAt >= data.expiresAt) throw new Error('Expired approval')
  const approvalId = randomUUID()
  const record = approvalFile.parse({ ...data, approvalId, approvedAt,
    baseCommit: plan.baseCommit, paths: plan.tasks.map(frozenPaths) })
  const bytes = Buffer.from(JSON.stringify(record) + '\n')
  if (bytes.length > maxApprovalBytes) throw new Error('Oversized approval')
  const hash = fileHash(bytes)
  const { initiatorSession, approvedBy, reason, expiresAt } = record
  const expectedPlanDigest = planDigest({ ...plan, initiatorSession,
    approval: { approvalId, approvedBy, reason, approvedAt, expiresAt, fileHash: hash } })
  await mkdir(await approvalDirectory(stateDir), { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  const path = join(await checkedDirectory(stateDir), approvalId + '.json')
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx', flush: true })
  return { path, fileHash: hash, lightweight: { approvalId, expectedPlanDigest }, input: { ...record.template, approval: { approvalId } } }
}

if (import.meta.main) {
  const [dir, file, base] = process.argv.slice(2)
  try {
    console.log(JSON.stringify(await approve(dir, JSON.parse(await readFile(file, 'utf8')), base), null, 2))
  } catch {
    console.error('Approval rejected. Check template, expiry, Git base and directory permissions.')
    process.exitCode = 1
  }
}
