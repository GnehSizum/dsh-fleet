import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { TicketStore, TeamBinding } from '../store/db.ts'
import { recheckUpstream, verifyCheckout } from '../team/composition.ts'
import { recordedTree, taskTree } from '../team/snapshot.ts'
import { readPatch, samePatch } from '../worktree/evidence.ts'
import { ticketSlug, type WorktreeManager } from '../worktree/manager.ts'
import { redact } from './redact.ts'
import type { SchedulerOptions } from './scheduler.ts'

export function worktreeHooks(ctx: Context, stateDir: string, store: TicketStore, worktrees: WorktreeManager):
  Pick<SchedulerOptions, 'prepare' | 'checkTeamScope' | 'artifacts' | 'progressFingerprint'> {
  return {
    prepare: async (ticket, signal) => {
      const { repo, id: ticketId, title, baseCommit } = ticket
      const marker = store.teamBinding(ticketId, ticket.generation)
      const binding: TeamBinding | undefined = marker === undefined ? undefined : JSON.parse(marker)
      const startCommit = baseCommit ? undefined : binding?.baseCommit
      if (marker !== undefined && (!binding?.baseCommit || !binding.upstream || (baseCommit && baseCommit !== binding.baseCommit))) {
        throw new Error('Invalid static task base')
      }
      const spec = { repo, ticketId, slug: ticketSlug(title), baseCommit, startCommit }
      if (!baseCommit && (ticket.externalId || ticket.fallbackFrom || store.wasRecovered(ticketId) ||
          store.hasLaunched(ticketId))) {
        throw new Error('工作树缺失基准提交，请恢复原工单记录或重新派工')
      }
      if (baseCommit) {
        const expected = worktrees.location(spec)
        if (ticket.branch !== expected.branch || ticket.cwd !== expected.dir) {
          throw new Error('工作树路径或分支记录不匹配，请恢复原工单记录后重试')
        }
      }
      const rejectBaseline = (reason: string): never => {
        signal.throwIfAborted()
        store.appendAudit(ticketId, 'foreman', 'baseline_failed', reason)
        throw new Error('Static task baseline rejected: ' + reason)
      }
      const changes = binding?.upstream?.length
        ? await recheckUpstream(binding.upstream, store, worktrees, signal)
          .catch(() => rejectBaseline('unsafe_or_changed_tree')) : undefined
      const { dir, branch, baseCommit: base } = await worktrees.create(spec, signal)
      if (binding?.previous?.reason === 'rework') {
        // This worktree already contains the worker's own delta, possibly over upstream files.
        const prior = recordedTree(store, ticketId)
        const { tree, valid } = await taskTree(worktrees, ticket, signal)
        if (!valid || !samePatch(tree, prior)) rejectBaseline('rework_drift')
      } else if (changes) await verifyCheckout(dir, changes, signal).catch(() => rejectBaseline('checkout_mismatch'))
      return { cwd: dir, branch, baseCommit: base }
    },
    checkTeamScope: async (ticket, signal) => {
      const { valid, tree } = await taskTree(worktrees, ticket, signal)
      store.appendAudit(ticket.id, 'foreman', 'team_tree', JSON.stringify(tree))
      return valid
    },
    artifacts: async ({ id, cwd, baseCommit }, signal, runId) => {
      try {
        const diff = await worktrees.diff({ dir: cwd, baseCommit }, signal)
        const dir = join(stateDir, 'reports')
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const path = join(dir, `${id}.${runId}.diff.txt`)
        const sections = [
          'git status --porcelain', diff.status, `git log --oneline --stat ${baseCommit}..HEAD`, diff.commits,
          'git diff --cached --stat', diff.staged, 'git diff --stat', diff.unstaged,
          'git ls-files --others --exclude-standard', diff.untracked,
        ]
        await writeFile(path, redact(sections.join('\n')), { signal, mode: 0o600 })
        return [{ path, kind: 'diff', diff: {
          commits: diff.commits?.slice(0, 4_000) ?? null, staged: diff.staged.slice(0, 4_000),
          unstaged: diff.unstaged.slice(0, 4_000), untracked: diff.untracked.slice(0, 4_000),
        } }]
      } catch (error) {
        signal.throwIfAborted()
        ctx.logger.warn('Failed to collect Git diff for ticket %s: %s', id, redact(String(error)))
      }
    },
    progressFingerprint: async (ticket, signal) => {
      if (!ticket.baseCommit) return null
      try {
        return (await readPatch(ticket.cwd, ticket.baseCommit, signal)).fingerprint
      } catch {
        return null
      }
    },
  }
}
