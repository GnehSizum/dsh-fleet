import { expect, it } from 'vitest'
import { parseDarwinProcess, processIdentity, processStatus, readLinuxProcess } from '../src/executors/process.ts'

const ps = { status: 0, signal: null, stdout: 'Sun Dec 13 12:34:56 2026 S+\n', stderr: '' }

it('distinguishes a live process, PID reuse and a missing PID', () => {
  const live = parseDarwinProcess(ps)
  const identity = processIdentity(42, () => live)!
  expect(identity.pidStart).toMatch(/^\d+$/)
  expect(processStatus(live, identity.pidStart)).toBe('alive')
  expect(processStatus(live, '0')).toBe('gone')
  const missing = parseDarwinProcess({ ...ps, status: 1, stdout: '' })
  expect(processIdentity(42, () => missing)).toBeUndefined()
  expect(processStatus(missing, identity.pidStart)).toBe('gone')
})

it('releases a zombie whose start time still matches', () => {
  const zombie = parseDarwinProcess({ ...ps, stdout: 'Sun Dec 13 12:34:56 2026 Z' })
  const identity = processIdentity(42, () => zombie)!
  expect(processStatus(zombie, identity.pidStart)).toBe('gone')
})

it.each([
  { stdout: '' }, { stdout: 'Sun Dec 13 12:34:56 2026' }, { stdout: 'Sun Dec 13 25:00:00 2026 S' },
  { stdout: 'Sun Dec 13 12:34:56 2026 ?' }, { status: 1 }, { status: 2, stdout: '' },
  { status: 1, stdout: '', stderr: 'Permission denied' }, { status: null, error: new Error('ETIMEDOUT') },
  { status: null, signal: 'SIGTERM' }, { status: null, error: new Error('spawn ENOENT') },
] as const)('keeps the lease on ambiguous ps results %#', patch => {
  const result = parseDarwinProcess({ ...ps, ...patch })
  expect(processIdentity(42, () => result)).toBeUndefined()
  expect(processStatus(result, '1')).toBe('unknown')
})

it('preserves Linux start ticks and only treats a missing stat file as absence', () => {
  const stat = '42 (a ) name) S ' + '0 '.repeat(18) + '9007199254740993'
  const live = readLinuxProcess(42, () => stat)
  expect(live).toEqual({ kind: 'running', state: 'S', start: '9007199254740993' })
  expect(readLinuxProcess(42, () => '42 (short) R 1')).toEqual({ kind: 'error' })
  expect(readLinuxProcess(42, () => stat.replace(') S ', ') ? '))).toEqual({ kind: 'error' })
  for (const code of ['ENOENT', 'EACCES']) {
    const result = readLinuxProcess(42, () => { throw Object.assign(new Error(), { code }) })
    expect(result.kind).toBe(code === 'ENOENT' ? 'missing' : 'error')
  }
})
