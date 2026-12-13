import { readdir, readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { ProbeSpec, ProcessIdentity } from '../executors/adapter.ts'
import { activeFleetProcesses, isLocalProcessHost, parseProcessStat } from '../executors/process.ts'

export interface ExternalRuns {
  count: number
  byKind: { codex: number; agy: number }
  checkedAt: number
  state: 'ok' | 'unsupported' | 'unavailable'
  error?: string
}

type RecordedProcess = Pick<ProbeSpec, 'hostId' | 'pid' | 'pidStart'>

interface ScanOptions {
  readdir?: (path: string) => Promise<string[]>
  readFile?: (path: string, encoding: 'utf8') => Promise<string>
  pid?: number
  platform?: NodeJS.Platform
  now?: () => number
  ownProcesses?: () => Iterable<ProcessIdentity>
}

const cacheMs = 3_000
const batchSize = 32
const codexValueFlags = new Set([
  '-c', '--config', '--enable', '--disable', '-C', '--cd', '-m', '--model', '-p', '--profile',
  '-s', '--sandbox', '-a', '--ask-for-approval', '-i', '--image', '--add-dir',
])
const cliInfoFlags = new Set(['-h', '--help', '-V', '--version'])
const agyManagementCommands = new Set(['acp', 'models', 'help', 'version'])

function cliKind(cmdline: string): keyof ExternalRuns['byKind'] | undefined {
  const [command, ...args] = cmdline.split('\0')
  switch (basename(command)) {
    case 'codex':
      if (args.some(arg => cliInfoFlags.has(arg))) return
      for (let index = 0; index < args.length; index++) {
        const arg = args[index]
        if (arg === '--' || cliInfoFlags.has(arg)) return
        if (codexValueFlags.has(arg)) index++
        else if (!arg.startsWith('-')) return arg === 'exec' ? 'codex' : undefined
      }
      return
    case 'agy':
      if (agyManagementCommands.has(args[0])) return
      for (let index = 0; index < args.length && args[index] !== '--'; index++) {
        const arg = args[index]
        if (cliInfoFlags.has(arg) ||
          arg === '-p=/usage' || arg === '--prompt=/usage' ||
          ((arg === '-p' || arg === '--prompt') && args[index + 1] === '/usage')) return
      }
      return 'agy'
  }
}

export function createExternalRuns(activeRunProcesses: () => RecordedProcess[], {
  readdir: list = readdir, readFile: read = readFile, pid = process.pid,
  platform = process.platform, now = Date.now, ownProcesses = activeFleetProcesses,
}: ScanOptions = {}): () => Promise<ExternalRuns> {
  let cached: ExternalRuns | undefined
  let pending: Promise<ExternalRuns> | undefined

  async function procFile(pid: number, file: 'stat' | 'cmdline') {
    try {
      return await read(`/proc/${pid}/${file}`, 'utf8')
    } catch (error) {
      // Processes can exit between listing /proc and reading a file.
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }

  async function inBatches(pids: number[], visit: (pid: number) => Promise<void>) {
    for (let index = 0; index < pids.length; index += batchSize) {
      await Promise.all(pids.slice(index, index + batchSize).map(visit))
    }
  }

  async function scan(): Promise<Omit<ExternalRuns, 'count' | 'checkedAt'>> {
    const byKind = { codex: 0, agy: 0 }
    if (platform !== 'linux') return { byKind, state: 'unsupported' }

    const entries = await list('/proc')
    const pids = entries.filter(entry => /^[1-9]\d*$/.test(entry)).map(Number).filter(child => child !== pid)
    const children = new Map<number, number[]>()
    const starts = new Map<number, string>()
    await inBatches(pids, async child => {
      const stat = await procFile(child, 'stat')
      if (!stat) return
      const { state, ppid, start } = parseProcessStat(stat)
      if (!Number.isSafeInteger(ppid) || ppid <= 0 || !/^\d+$/.test(start)) return
      if (state === 'Z' || state === 'X') return
      starts.set(child, start)
      const siblings = children.get(ppid) ?? []
      siblings.push(child)
      children.set(ppid, siblings)
    })

    // Walk from this host through the snapshot, pruning entire Fleet subtrees
    // before reading any command lines.
    const fleetPids = new Set<number>()
    for (const identity of ownProcesses()) {
      if (starts.get(identity.pid) === identity.pidStart) fleetPids.add(identity.pid)
    }
    for (const run of activeRunProcesses()) {
      if (run.pid !== null && isLocalProcessHost(run.hostId) && starts.get(run.pid) === run.pidStart) fleetPids.add(run.pid)
    }
    const descendants: number[] = []
    const stack = [...(children.get(pid) ?? [])]
    while (stack.length) {
      const child = stack.pop()!
      if (fleetPids.has(child)) continue
      descendants.push(child)
      for (const next of children.get(child) ?? []) stack.push(next)
    }
    await inBatches(descendants, async child => {
      const cmdline = await procFile(child, 'cmdline')
      const kind = cmdline && cliKind(cmdline)
      if (!kind) return
      // A PID can be recycled between the tree snapshot and the command-line read.
      const stat = await procFile(child, 'stat')
      if (!stat) return
      const { state, start } = parseProcessStat(stat)
      if (start === starts.get(child) && state !== 'Z' && state !== 'X') byKind[kind]++
    })
    return { byKind, state: 'ok' }
  }

  return async () => {
    if (cached && now() - cached.checkedAt < cacheMs) return cached
    return pending ??= scan().catch(() => ({
      byKind: { codex: 0, agy: 0 }, state: 'unavailable' as const, error: 'Could not scan external processes',
    })).then(result => {
      cached = { ...result, count: result.byKind.codex + result.byKind.agy, checkedAt: now() }
      return cached
    }).finally(() => { pending = undefined })
  }
}
