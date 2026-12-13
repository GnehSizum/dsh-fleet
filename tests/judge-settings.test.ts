import { expect, it } from 'vitest'
import { judgeSettingsUpdateSchema } from '../src/app/judge-settings.ts'
import { parseJudgeDraft } from '../src/client/judge-settings.ts'

it.each([
  { enabled: false, l3Enabled: false },
  { provider: 'a', model: 'x'.repeat(128) },
  { timeoutMs: 200, cacheTtlMs: 0, l3TimeoutMs: 1_000, onUnavailable: 'deny' },
  { timeoutMs: 60_000, cacheTtlMs: 3_600_000, l3TimeoutMs: 120_000, onUnavailable: 'escalate' },
  {},
])('accepts valid partial settings %j', (update) => {
  expect(judgeSettingsUpdateSchema.parse(update)).toEqual(update)
})

it.each([
  { enabled: 0 }, { l3Enabled: 'true' },
  { provider: '' }, { provider: ' \t' }, { provider: 'p'.repeat(129) },
  { model: '' }, { model: 'm'.repeat(129) }, { model: 42 }, { model: null },
  { timeoutMs: 199 }, { timeoutMs: 60_001 }, { timeoutMs: 200.5 }, { timeoutMs: '200' },
  { cacheTtlMs: -1 }, { cacheTtlMs: 3_600_001 }, { cacheTtlMs: Infinity },
  { l3TimeoutMs: 999 }, { l3TimeoutMs: 120_001 },
  { onUnavailable: 'retry' }, { onUnavailable: 'allow' }, { unexpected: true },
])('rejects invalid settings %j', (update) => {
  expect(judgeSettingsUpdateSchema.safeParse(update).success).toBe(false)
})

it('converts edited form fields to a partial settings patch, including false and zero', () => {
  const update = {
    enabled: false, provider: 'judge-provider', model: 'reviewer', timeoutMs: 200,
    cacheTtlMs: 0, onUnavailable: 'escalate', l3Enabled: true, l3TimeoutMs: 120_000,
  }
  expect(parseJudgeDraft({
    ...update, provider: ' judge-provider ', timeoutMs: '200', cacheTtlMs: '0', l3TimeoutMs: '120000',
  })).toEqual({ update })
  expect(parseJudgeDraft({ l3Enabled: false })).toEqual({ update: { l3Enabled: false } })
})

it('identifies invalid draft fields and keeps empty durations distinct from zero', () => {
  expect(parseJudgeDraft({
    provider: ' ', model: 'x'.repeat(129), timeoutMs: '200.5', cacheTtlMs: '', l3TimeoutMs: '999', onUnavailable: 'retry',
  })).toEqual({ invalidFields: ['provider', 'model', 'timeoutMs', 'cacheTtlMs', 'l3TimeoutMs', 'onUnavailable'] })
  expect(parseJudgeDraft({ timeoutMs: '2e3', cacheTtlMs: '3600001', l3TimeoutMs: '120001' }))
    .toEqual({ invalidFields: ['timeoutMs', 'cacheTtlMs', 'l3TimeoutMs'] })
  expect(parseJudgeDraft({ onUnavailable: 'allow' })).toEqual({ invalidFields: ['onUnavailable'] })
})
