import { expect, it, vi } from 'vitest'
import { assessHealth, probeExecutors, type FleetHealth } from '../src/app/health.ts'

const executors: FleetHealth['executors'] = { codex: { available: true }, agy: { available: true }, ds: { available: true }, grok: { available: true } }
const closed: FleetHealth['circuit'] = { codex: { open: false }, agy: { open: false }, ds: { open: false }, grok: { open: false } }

it('skips disabled Agy without degrading healthy deployments', async () => {
  const run = vi.fn(async (command: string) => ({ stdout: command }))
  const result = await probeExecutors(run)(() => true)
  expect(run.mock.calls.map(([command]) => command)).toEqual(['codex', 'dsh', 'grok'])
  expect(result.agy).toEqual({ available: false, reason: 'disabled' })
  expect(assessHealth(0, result, closed, { queued: 0, oldestQueuedAt: null }).status).toBe('ok')
})

it('probes versions in parallel, classifies missing and timed out commands, and shares the 60-second cache', async () => {
  let now = 0
  const run = vi.fn(async (command: string) => {
    if (command === 'codex') return { stdout: '\x1b[32mcodex-cli 1.2.3\x1b[0m\nextra data' }
    if (command === 'dsh') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    throw Object.assign(new Error('terminated'), { killed: true, signal: 'SIGKILL' })
  })
  const agy = vi.fn(async () => ({ available: false, reason: 'auth_probe_unavailable' as const }))
  const health = probeExecutors(run, () => now, agy)
  const [withService, withoutService] = await Promise.all([health(() => true), health(() => false)])
  expect(withService).toEqual({
    codex: { available: true, version: 'codex-cli 1.2.3' }, agy: { available: false, reason: 'auth_probe_unavailable' }, ds: { available: true },
    grok: { available: false, reason: 'timeout' },
  })
  expect(withoutService.ds).toEqual({ available: false, reason: 'session_controller_missing' })
  const options = { timeout: 2_000, killSignal: 'SIGKILL', maxBuffer: expect.any(Number) }
  expect(run.mock.calls).toEqual(['codex', 'dsh', 'grok'].map((command) => [command, ['--version'], options]))

  now = 59_999
  expect(await health(() => true)).toEqual(withService)
  expect(run).toHaveBeenCalledTimes(3)
  expect(agy).toHaveBeenCalledOnce()
  now++
  run.mockResolvedValueOnce({ stdout: 'codex-cli 1.2.4' })
    .mockResolvedValueOnce({ stdout: '0.2.2-rc.5\n' })
    .mockResolvedValueOnce({ stdout: 'Grok 1.0.116' })
  expect(await health(() => false)).toEqual({
    codex: { available: true, version: 'codex-cli 1.2.4' }, agy: { available: false, reason: 'auth_probe_unavailable' },
    grok: { available: true, version: 'Grok 1.0.116' },
    ds: { available: false, version: '0.2.2-rc.5', reason: 'session_controller_missing' },
  })
  expect(run).toHaveBeenCalledTimes(6)
  expect(agy).toHaveBeenCalledTimes(2)
})

it('handles other version probe failures without exposing raw diagnostics', async () => {
  const health = probeExecutors(async () => { throw new Error('raw CLI output') })
  expect(await health(() => true)).toEqual({
    codex: { available: false, reason: 'probe_failed' }, agy: { available: false, reason: 'disabled' }, ds: { available: true },
    grok: { available: false, reason: 'probe_failed' },
  })
})

it('classifies unavailability, open circuits, and waits greater than five minutes independently', () => {
  const at = 1_000_000
  const empty = { queued: 0, oldestQueuedAt: null }
  expect(assessHealth(at, executors, closed, empty)).toMatchObject({
    status: 'ok', checkedAt: at, queue: { queued: 0, oldestWaitMs: null },
  })
  expect(assessHealth(at, { ...executors, agy: { available: false } }, closed, empty).status).toBe('degraded')
  expect(assessHealth(at, executors, { ...closed, codex: { open: true, until: at + 10 } }, empty).status).toBe('degraded')
  expect(assessHealth(at, executors, closed, { queued: 1, oldestQueuedAt: at - 300_000 }).status).toBe('ok')
  expect(assessHealth(at, executors, closed, { queued: 2, oldestQueuedAt: at - 300_001 })).toMatchObject({
    status: 'degraded', queue: { queued: 2, oldestWaitMs: 300_001 },
  })
})

it('keeps recent failures informational and omits them after ten minutes', () => {
  const failure = { ticketId: 'a', title: 'Example', summary: 'Failed', at: 100 }
  const queue = { queued: 0, oldestQueuedAt: null }
  expect(assessHealth(600_100, executors, closed, queue, failure)).toMatchObject({ status: 'ok', lastFailure: failure })
  expect(assessHealth(600_101, executors, closed, queue, failure)).not.toHaveProperty('lastFailure')
})

it('treats stuck or dropped deliveries as degraded and reports all delivery counts', () => {
  const at = 1_000_000
  const empty = { queued: 0, oldestQueuedAt: null }
  expect(assessHealth(at, executors, closed, empty, undefined,
    { pendingDeliveries: 2, stuckDeliveries: 0, droppedDeliveries: 0 })).toMatchObject({
    status: 'ok', pendingDeliveries: 2, stuckDeliveries: 0, droppedDeliveries: 0,
  })
  expect(assessHealth(at, executors, closed, empty, undefined,
    { pendingDeliveries: 2, stuckDeliveries: 1, droppedDeliveries: 0 })).toMatchObject({
    status: 'degraded', pendingDeliveries: 2, stuckDeliveries: 1,
  })
  expect(assessHealth(at, executors, closed, empty, undefined,
    { pendingDeliveries: 0, stuckDeliveries: 0, droppedDeliveries: 1 })).toMatchObject({
    status: 'degraded', pendingDeliveries: 0, stuckDeliveries: 0, droppedDeliveries: 1,
  })
})

it('omits unknown version banners even on a successful probe', async () => {
  const probe = probeExecutors(async () => ({ stdout: 'codex-cli 1.2.3 user@example.invalid /home/private ya29.synthetic' }))
  const result = await probe(() => true)
  for (const key of ['codex', 'grok', 'ds'] as const) expect(result[key]).toEqual({ available: true })
})

it('masks sensitive details in recent failures stored before the ACP changes', () => {
  const failure = { ticketId: 'old', title: 'person@example.invalid', summary: 'secret-tool raw /home/private', at: 1 }
  const health = assessHealth(2, executors, closed, { queued: 0, oldestQueuedAt: null }, failure)
  expect(health.lastFailure).toEqual({ ...failure, title: '[REDACTED]', summary: '[REDACTED]' })
})
