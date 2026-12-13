import { lstat, mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { runProcess } from '../executors/process.ts'

export async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await runProcess('git', args, { cwd, signal, timeoutMs: 30_000 }).done
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || result.code}`)
  return result.stdout
}

interface WorktreeInput { repo: string; ticketId: string; slug: string; baseCommit?: string | null }
interface Worktree { dir: string; branch: string }

export function ticketSlug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-|-$/g, '') || 'task'
}

export class WorktreeManager {
  constructor(private readonly stateDir: string, private readonly baseRef = 'HEAD') {
    if (!isAbsolute(stateDir)) throw new Error('stateDir must be absolute')
  }

  location({ ticketId, slug }: Omit<WorktreeInput, 'repo'>): Worktree {
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(ticketId)) throw new Error('Invalid ticket ID')
    return { dir: join(this.stateDir, 'work', ticketId), branch: `fleet/${ticketSlug(slug)}-${ticketId.slice(0, 8)}` }
  }

  async create(input: WorktreeInput, signal?: AbortSignal): Promise<Worktree & { baseCommit: string }> {
    const { repo, baseCommit } = input
    if (!isAbsolute(repo)) throw new Error('repo must be absolute')
    const location = this.location(input)
    const entry = await lstat(location.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (entry || baseCommit) {
      if (!entry?.isDirectory()) throw new Error('工作树目录缺失或异常，请恢复原工作树后重试')
      return this.existing(repo, location, baseCommit, signal)
    }
    await mkdir(join(this.stateDir, 'work'), { recursive: true })
    const base = (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${this.baseRef}^{commit}`], signal)).trim()
    await git(repo, ['worktree', 'add', '-b', location.branch, '--', location.dir, base], signal)
    return { ...location, baseCommit: base }
  }

  private async existing(repo: string, location: Worktree, baseCommit?: string | null, signal?: AbortSignal) {
    const { dir, branch } = location
    const path = await realpath(dir)
    const listing = await git(repo, ['worktree', 'list', '--porcelain', '-z'], signal)
    const record = listing.split('\0\0').find(record => record.startsWith(`worktree ${path}\0`))
    if (!record || record.split('\0').some(field => /^prunable(?: |$)/.test(field))) {
      throw new Error('工作树未在原仓库注册，请恢复原工作树后重试')
    }
    const info = async (cwd: string) => (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal)).trim()
    if (await info(repo) !== await info(dir)) throw new Error('工作树仓库不匹配，请恢复原工作树后重试')
    const current = (await git(dir, ['branch', '--show-current'], signal)).trim()
    if (current !== branch) {
      throw new Error(`工作树分支异常（${current || 'detached HEAD'}），请切回 ${branch} 后重试`)
    }
    if (!baseCommit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) {
      throw new Error('工作树缺失有效基准提交，请恢复原工单记录或重新派工')
    }
    try {
      await git(dir, ['--no-replace-objects', 'merge-base', '--is-ancestor', baseCommit, 'HEAD'], signal)
    } catch {
      signal?.throwIfAborted()
      throw new Error(`HEAD 无法追溯到基准提交 ${baseCommit}，请恢复原分支历史后重试`)
    }
    return { ...location, baseCommit }
  }

  async remove({ repo, dir }: { repo: string; dir: string }): Promise<void> {
    await git(repo, ['worktree', 'remove', '--force', '--', dir])
  }

  async diff({ dir, baseCommit }: { dir: string; baseCommit?: string | null }, signal?: AbortSignal) {
    const [status, commits, staged, unstaged, untracked] = await Promise.all([
      git(dir, ['status', '--porcelain'], signal),
      baseCommit ? git(dir, ['log', '--oneline', '--stat', `${baseCommit}..HEAD`], signal) : null,
      git(dir, ['diff', '--cached', '--stat'], signal),
      git(dir, ['diff', '--stat'], signal),
      git(dir, ['ls-files', '--others', '--exclude-standard'], signal),
    ])
    return { status, stat: unstaged, commits, staged, unstaged, untracked }
  }
}
