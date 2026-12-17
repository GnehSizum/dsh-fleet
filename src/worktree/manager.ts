import { lstat, mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { readGit, readPatch, type SnapshotFiles } from './evidence.ts'
import { runProcess } from '../executors/process.ts'

export async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await runProcess('git', args, { cwd, signal, timeoutMs: 30_000 }).done
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || result.code}`)
  return result.stdout
}

interface WorktreeInput { repo: string; ticketId: string; slug: string; baseCommit?: string | null; startCommit?: string }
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

  async resolveBase(repo: string, signal?: AbortSignal) {
    if ((await readGit(repo, ['rev-parse', '--show-toplevel'], signal)).trim() !== repo) {
      throw new Error('Team repo must be the Git worktree root')
    }
    const base = await readGit(repo, ['rev-parse', '--verify', '--end-of-options', `${this.baseRef}^{commit}`], signal)
    return base.trim()
  }

  async create(input: WorktreeInput, signal?: AbortSignal): Promise<Worktree & { baseCommit: string }> {
    const { repo, baseCommit, startCommit } = input
    if (!isAbsolute(repo)) throw new Error('repo must be absolute')
    const location = this.location(input)
    const entry = await lstat(location.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    // startCommit is a new reservation. A saved checkpoint must never recreate a missing worktree.
    if (startCommit !== undefined && (entry || baseCommit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(startCommit))) {
      throw new Error('Invalid initial worktree binding')
    }
    if (entry || baseCommit) {
      if (!entry?.isDirectory()) throw new Error('工作树目录缺失或异常，请恢复原工作树后重试')
      return this.existing(repo, location, baseCommit, signal)
    }
    await mkdir(join(this.stateDir, 'work'), { recursive: true })
    const base = startCommit ?? (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${this.baseRef}^{commit}`], signal)).trim()
    const args = ['worktree', 'add', '-b', location.branch, '--', location.dir, base]
    if (startCommit) {
      if (await readGit(repo, ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'], signal)) {
        throw new Error('Cannot safely check out filtered team worktree')
      }
      await readGit(repo, ['-c', 'submodule.recurse=false', '-c', 'core.sparseCheckout=false', ...args], signal)
      if ((await readGit(location.dir, ['rev-parse', 'HEAD'], signal)).trim() !== base) throw new Error('Wrong team base')
    } else await git(repo, args, signal)
    return { ...location, baseCommit: base }
  }

  async evidence(ticket: {
    id: string; title: string; repo: string; cwd: string; branch: string; baseCommit?: string | null
    context?: { ownedPaths?: string[] }
  }, signal?: AbortSignal, capture?: SnapshotFiles) {
    const expected = this.location({ ticketId: ticket.id, slug: ticket.title })
    if (ticket.cwd !== expected.dir || ticket.branch !== expected.branch || !ticket.baseCommit) {
      throw new Error('工作树路径、分支或基准提交与工单绑定不符')
    }
    const verify = async () => {
      const path = await realpath(ticket.cwd).catch(() => undefined)
      if (!path || path !== join(await realpath(this.stateDir), 'work', ticket.id) ||
          !(await lstat(join(path, '.git')).catch(() => undefined))?.isFile()) throw new Error('工作树缺失或路径绑定异常')
      await this.existing(ticket.repo, expected, ticket.baseCommit, signal, readGit)
      if ((await readGit(path, ['rev-parse', '--show-toplevel'], signal)).trim() !== path) {
        throw new Error('工作树根目录不匹配')
      }
    }
    await verify()
    const before = await readPatch(ticket.cwd, ticket.baseCommit, signal)
    const { scan, ...after } = await readPatch(ticket.cwd, ticket.baseCommit, signal, ticket.context?.ownedPaths, capture)
    await verify()
    if (before.head !== after.head || before.fingerprint !== after.fingerprint) throw new Error('取证期间工作树内容变化，请重新取证')
    return { ...after, antiCheat: await scan() }
  }

  private async existing(repo: string, location: Worktree, baseCommit?: string | null, signal?: AbortSignal, run = git) {
    const { dir, branch } = location
    const path = await realpath(dir)
    const listing = await run(repo, ['worktree', 'list', '--porcelain', '-z'], signal)
    const record = listing.split('\0\0').find(record => record.startsWith(`worktree ${path}\0`))
    if (!record || record.split('\0').some(field => /^prunable(?: |$)/.test(field))) {
      throw new Error('工作树未在原仓库注册，请恢复原工作树后重试')
    }
    const info = async (cwd: string) => (await run(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal)).trim()
    if (await info(repo) !== await info(dir)) throw new Error('工作树仓库不匹配，请恢复原工作树后重试')
    const current = (await run(dir, ['branch', '--show-current'], signal)).trim()
    if (current !== branch) {
      throw new Error(`工作树分支异常（${current || 'detached HEAD'}），请切回 ${branch} 后重试`)
    }
    if (!baseCommit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) {
      throw new Error('工作树缺失有效基准提交，请恢复原工单记录或重新派工')
    }
    try {
      await run(dir, ['--no-replace-objects', 'merge-base', '--is-ancestor', baseCommit, 'HEAD'], signal)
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
