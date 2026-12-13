import { lstat, mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { runProcess } from '../executors/process.ts'

export async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await runProcess('git', args, { cwd, signal, timeoutMs: 30_000 }).done
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || result.code}`)
  return result.stdout
}

interface WorktreeInput { repo: string; ticketId: string; slug: string }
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

  async create(input: WorktreeInput, signal?: AbortSignal): Promise<Worktree> {
    const { repo } = input
    if (!isAbsolute(repo)) throw new Error('repo must be absolute')
    const location = this.location(input)
    await mkdir(join(this.stateDir, 'work'), { recursive: true })
    const existing = await this.existing(repo, location.dir, signal)
    if (existing) return existing
    try {
      await git(repo, ['worktree', 'add', '-b', location.branch, '--', location.dir, this.baseRef], signal)
      return location
    } catch (error) {
      signal?.throwIfAborted()
      const reused = await this.existing(repo, location.dir, signal)
      if (reused) return reused
      throw error
    }
  }

  private async existing(repo: string, dir: string, signal?: AbortSignal): Promise<Worktree | undefined> {
    const entry = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!entry?.isDirectory()) return
    // A directory inside a repo is also a valid Git cwd. Reuse only an
    // exact worktree registered to this repository.
    const path = await realpath(dir)
    const listing = await git(repo, ['worktree', 'list', '--porcelain', '-z'], signal)
    for (const record of listing.split('\0\0')) {
      const [worktree, ...fields] = record.split('\0')
      if (worktree === `worktree ${path}` && !fields.some((field) => /^prunable(?: |$)/.test(field))) {
        const branch = fields.find((field) => field.startsWith('branch refs/heads/'))
        return { dir, branch: branch?.slice('branch refs/heads/'.length) ?? '' }
      }
    }
  }

  async remove({ repo, dir }: { repo: string; dir: string }): Promise<void> {
    await git(repo, ['worktree', 'remove', '--force', '--', dir])
  }

  async diff({ dir }: { dir: string }, signal?: AbortSignal): Promise<{ status: string; stat: string }> {
    const status = await git(dir, ['status', '--porcelain'], signal)
    const stat = await git(dir, ['diff', '--stat'], signal)
    return { status, stat }
  }
}
