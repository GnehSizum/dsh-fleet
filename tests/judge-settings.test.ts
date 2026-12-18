import { expect, it } from 'vitest'
import { judgeSettingsUpdateSchema } from '../src/app/judge-settings.ts'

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
