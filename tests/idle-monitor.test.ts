import { afterEach, expect, it, vi } from 'vitest'
import { IdleMonitor } from '../src/app/idle-monitor.ts'

afterEach(() => vi.useRealTimers())

it('warns at half the idle timeout and fires idle at the full timeout', async () => {
  vi.useFakeTimers()
  const events: string[] = []
  const monitor = new IdleMonitor({
    idleTimeoutMs: 100,
    onWarning: () => events.push('warn'),
    onIdle: () => events.push('idle'),
  })
  monitor.start()
  await vi.advanceTimersByTimeAsync(49)
  expect(events).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(events).toEqual(['warn'])
  await vi.advanceTimersByTimeAsync(49)
  expect(events).toEqual(['warn'])
  await vi.advanceTimersByTimeAsync(1)
  expect(events).toEqual(['warn', 'idle'])
})

it('resets the deadline on progress and stops after stop()', async () => {
  vi.useFakeTimers()
  const events: string[] = []
  const monitor = new IdleMonitor({
    idleTimeoutMs: 100,
    onWarning: () => events.push('warn'),
    onIdle: () => events.push('idle'),
  })
  monitor.start()
  await vi.advanceTimersByTimeAsync(80)
  monitor.progress()
  await vi.advanceTimersByTimeAsync(80)
  expect(events).not.toContain('idle')
  monitor.stop()
  await vi.advanceTimersByTimeAsync(200)
  expect(events).not.toContain('idle')
})

it('resets on real file fingerprint changes and ignores unchanged fingerprints', async () => {
  vi.useFakeTimers()
  const values = ['a', 'a', 'b', 'b', 'b']
  const fingerprint = vi.fn(async () => values.shift() ?? 'b')
  const events: string[] = []
  const monitor = new IdleMonitor({
    idleTimeoutMs: 100,
    fingerprint,
    onFingerprintProgress: () => events.push('file'),
    onWarning: () => events.push('warn'),
    onIdle: () => events.push('idle'),
  })
  monitor.start()
  await vi.advanceTimersByTimeAsync(0)
  expect(fingerprint).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(25)
  expect(events).not.toContain('file')
  await vi.advanceTimersByTimeAsync(25)
  expect(events).toContain('file')
  await vi.advanceTimersByTimeAsync(40)
  expect(events).not.toContain('idle')
  await vi.advanceTimersByTimeAsync(60)
  expect(events).toContain('idle')
})

it('defers idle while a held command is in progress and fires after release', async () => {
  vi.useFakeTimers()
  const events: string[] = []
  const monitor = new IdleMonitor({ idleTimeoutMs: 100, onIdle: () => events.push('idle') })
  monitor.start()
  await vi.advanceTimersByTimeAsync(40)
  monitor.holdIdle('command-1')
  await vi.advanceTimersByTimeAsync(300)
  expect(events).not.toContain('idle')
  monitor.releaseIdle('command-1')
  await vi.advanceTimersByTimeAsync(59)
  expect(events).not.toContain('idle')
  await vi.advanceTimersByTimeAsync(1)
  expect(events).toContain('idle')
})
