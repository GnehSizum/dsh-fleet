import { expect, it } from 'vitest'
import { clusterConfig, clusterElapsed, clusterHue, clusterStatus, clusterVisibility, historicalReport } from '../src/client/fleet-pulse-state.ts'

it('suppresses unsupported scans and keeps transient failures visible for retry', () => {
  const scan = { state: 'unsupported', count: 0, checkedAt: 0, byKind: { codex: 0, agy: 0 } } as const
  expect(clusterVisibility(0, scan, false)).toEqual({ visible: false, showExternal: false, unavailable: false })
  expect(clusterVisibility(1, scan, false)).toEqual({ visible: true, showExternal: false, unavailable: false })
  expect(clusterVisibility(0, { ...scan, state: 'ok' }, false).visible).toBe(false)
  const live = { ...scan, state: 'ok', count: 1 } as const
  expect(clusterVisibility(0, live, false)).toEqual({ visible: true, showExternal: true, unavailable: false })
  const retry = { visible: true, showExternal: false, unavailable: true }
  expect(clusterVisibility(0, { ...scan, state: 'unavailable' }, false)).toEqual(retry)
  expect(clusterVisibility(0, live, true)).toEqual(retry)
  expect(clusterVisibility(0, undefined, true)).toEqual(retry)
})

it('produces stable ticket hues with at least six distinct shades for six instances', () => {
  const ids = Array.from({ length: 6 }, (_, index) => `ee8f31a3-49c9-9ef0-00000000000${index}`)
  const hues = ids.map(clusterHue)
  expect(new Set(hues).size).toBe(6)
  expect(hues.every(hue => Number.isInteger(hue) && hue >= 0 && hue < 360)).toBe(true)
  expect([...ids].reverse().map(clusterHue)).toEqual([...hues].reverse())
})

it('falls back independently for an absent model or reasoning effort', () => {
  expect(clusterConfig({ model: 'deepseek-flash', effort: 'high' }, '继承')).toBe('deepseek-flash · high')
  expect(clusterConfig({ model: 'gemini', effort: null }, '继承')).toBe('gemini · 继承')
  expect(clusterConfig({ model: ' ', effort: 'low' }, '继承')).toBe('继承 · low')
  expect(clusterConfig(undefined, '继承')).toBe('继承')
})

it.each([
  ['running', null, 'running'], ['queued', null, 'queued'], ['waiting', null, 'waiting'],
  ['blocked', 'attention', 'attention'], ['blocked', 'blockedLegacy', 'blocked'],
  ['failed', 'failedUnreviewed', 'failed'], ['ready', 'readyUnreviewed', 'ready'],
  ['ready', null, 'ready'], ['done', null, 'done'], ['cancelled', null, 'cancelled'],
] as const)('maps status %s with stage %s to %s', (state, stage, expected) => {
  expect(clusterStatus({ state, stage })).toBe(expected)
})

it('separates previous and legacy reports from live progress and current results', () => {
  expect(historicalReport({ state: 'running', generation: 2 }, { generation: 1 })).toBe(true)
  expect(historicalReport({ state: 'queued', generation: 2 }, { generation: null })).toBe(true)
  expect(historicalReport({ state: 'waiting', generation: 2 }, { generation: 2 })).toBe(false)
  expect(historicalReport({ state: 'failed', generation: 2 }, { generation: 1 })).toBe(true)
  expect(historicalReport({ state: 'ready', generation: 0 }, { generation: null })).toBe(false)
})

it('formats compact elapsed time', () => {
  expect([-1, 0, 59_999, 120_000, 3_600_000].map(clusterElapsed)).toEqual(['0s', '0s', '59s', '2m', '1h'])
})
