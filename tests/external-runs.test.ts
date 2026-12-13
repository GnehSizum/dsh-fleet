import { expect, it, vi } from 'vitest'
import { createExternalRuns } from '../src/app/external-runs.ts'
import { executionHostId } from '../src/executors/process.ts'

function stat(pid: number, ppid: number, start = pid * 10) {
  return `${pid} (name with ) parens) S ${ppid} ${Array(17).fill(0).join(' ')} ${start}`
}

function fixture() {
  const files = new Map<string, string>()
  const pids = ['self', 'meminfo']
  const readdir = vi.fn(async () => pids)
  const readFile = vi.fn(async (path: string) => {
    const content = files.get(path)
    if (content === undefined) throw Object.assign(new Error('Process gone'), { code: 'ENOENT' })
    return content
  })
  function add(pid: number, ppid: number, ...argv: string[]) {
    pids.push(String(pid))
    files.set(`/proc/${pid}/stat`, stat(pid, ppid))
    files.set(`/proc/${pid}/cmdline`, argv.join('\0') + '\0')
  }
  return { add, files, pids, readdir, readFile, pid: 10, platform: 'linux' as const }
}

it('counts direct CLI runs in the host tree and excludes management commands', async () => {
  const proc = fixture()
  proc.add(10, 1, 'codex', 'exec')
  proc.add(20, 10, 'bash')
  proc.add(21, 20, '/usr/bin/codex', 'exec', 'resume', 'private-argument')
  proc.add(22, 20, 'codex', '-c', 'model="example"', 'exec')
  proc.add(23, 10, 'agy', '-p', 'task')
  proc.add(24, 10, 'codex', '--model', 'exec', 'review')
  proc.add(25, 10, 'codex', 'resume', 'exec')
  proc.add(26, 10, 'agy', '-p', '/usage')
  proc.add(27, 10, 'agy', 'acp')
  proc.add(28, 10, 'agy', '--version')
  proc.add(29, 10, 'agy', 'models')
  proc.add(30, 10, 'codex', 'debug', 'models')
  proc.add(31, 10, 'agy', '--prompt=/usage')
  proc.add(32, 10, 'agy', '-p', 'models')
  proc.add(33, 10, 'codex', '--help', 'exec')
  proc.add(40, 1, 'codex', 'exec')
  proc.add(41, 40, 'agy')
  proc.add(50, 10, 'agy')
  proc.files.delete('/proc/50/cmdline')
  const external = createExternalRuns(() => [], { ...proc, now: () => 500 })

  expect(await external()).toEqual({ count: 4, byKind: { codex: 2, agy: 2 }, checkedAt: 500, state: 'ok' })
  for (const pid of [10, 40, 41]) {
    expect(proc.readFile).not.toHaveBeenCalledWith(`/proc/${pid}/cmdline`, 'utf8')
  }
})

it('prunes Fleet subtrees only when the recorded or tracked process identity still matches', async () => {
  const proc = fixture()
  proc.add(20, 10, 'shell')
  proc.add(21, 20, 'agy')
  proc.add(22, 10, 'codex', 'exec')
  proc.add(23, 22, 'agy')
  proc.add(24, 10, 'codex', 'exec')
  proc.add(25, 10, 'agy')
  proc.add(26, 10, 'agy')
  proc.add(27, 10, 'codex', 'exec')
  const active = vi.fn(() => [
    { pid: 22, pidStart: '220', hostId: executionHostId },
    { pid: 24, pidStart: '100', hostId: executionHostId },
    { pid: 25, pidStart: '250', hostId: 'other-host' },
    { pid: 26, pidStart: null, hostId: executionHostId },
  ])
  const ownProcesses = () => [{ pid: 20, pidStart: '200' }, { pid: 27, pidStart: '100' }]
  const external = createExternalRuns(active, { ...proc, ownProcesses, now: () => 500 })
  expect(await external()).toEqual({ count: 4, byKind: { codex: 2, agy: 2 }, checkedAt: 500, state: 'ok' })
  expect(active).toHaveBeenCalledOnce()
  for (const pid of [20, 21, 22, 23]) {
    expect(proc.readFile).not.toHaveBeenCalledWith(`/proc/${pid}/cmdline`, 'utf8')
  }
})

it('skips a process that is replaced after taking the tree snapshot', async () => {
  const proc = fixture()
  proc.add(11, 10, 'agy')
  const readFile = async (path: string) => {
    if (path === '/proc/11/cmdline') proc.files.set('/proc/11/stat', stat(11, 1, 999))
    return proc.readFile(path)
  }
  const external = createExternalRuns(() => [], { ...proc, readFile })
  expect(await external()).toMatchObject({ count: 0, state: 'ok' })
})

it('shares an in-flight scan and expires the snapshot after three seconds', async () => {
  const proc = fixture()
  proc.add(11, 10, 'codex', 'exec')
  let time = 100
  const external = createExternalRuns(() => [], { ...proc, now: () => time })
  const snapshot = { count: 1, byKind: { codex: 1, agy: 0 }, checkedAt: 100, state: 'ok' }
  expect(await Promise.all([external(), external()])).toEqual([snapshot, snapshot])
  proc.pids.pop()
  time = 3_099
  expect(await external()).toEqual(snapshot)
  expect(proc.readdir).toHaveBeenCalledOnce()
  time = 3_100
  expect(await external()).toEqual({ count: 0, byKind: { codex: 0, agy: 0 }, checkedAt: 3_100, state: 'ok' })
  expect(proc.readdir).toHaveBeenCalledTimes(2)
})

it('distinguishes failed scans from unsupported platforms and retries failed scans', async () => {
  const proc = fixture()
  proc.readdir.mockRejectedValueOnce(new Error('Unavailable'))
  const empty = { count: 0, byKind: { codex: 0, agy: 0 }, checkedAt: 500 }
  let time = 500
  const external = createExternalRuns(() => [], { ...proc, now: () => time })
  expect(await external()).toEqual({ ...empty, state: 'unavailable', error: 'Could not scan external processes' })
  expect(await createExternalRuns(() => [], { ...proc, platform: 'darwin', now: () => 500 })()).toEqual({
    ...empty, state: 'unsupported',
  })
  expect(proc.readdir).toHaveBeenCalledOnce()
  expect(proc.readFile).not.toHaveBeenCalled()
  time += 3_000
  proc.add(11, 10, 'agy')
  expect(await external()).toMatchObject({ count: 1, state: 'ok', checkedAt: time })
  time += 3_000
  proc.readFile.mockRejectedValueOnce(Object.assign(new Error('I/O error'), { code: 'EIO' }))
  expect(await external()).toMatchObject({ count: 0, state: 'unavailable', checkedAt: time })
  time += 3_000
  proc.readFile.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
  expect(await external()).toMatchObject({ count: 0, state: 'ok', checkedAt: time })
})
