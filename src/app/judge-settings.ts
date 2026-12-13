import { z } from 'zod'
import { judgeRouteNameMaxLength, judgeTimeLimits, unavailablePolicies, type JudgeSettings } from '../judge-settings.ts'

const routeName = z.string().max(judgeRouteNameMaxLength).trim().min(1)
function timeField(field: keyof typeof judgeTimeLimits) {
  const { min, max } = judgeTimeLimits[field]
  return z.int().min(min).max(max)
}

const fields = {
  enabled: z.boolean(),
  provider: routeName,
  model: routeName,
  timeoutMs: timeField('timeoutMs'),
  cacheTtlMs: timeField('cacheTtlMs'),
  onUnavailable: z.enum(unavailablePolicies),
  l3Enabled: z.boolean(),
  l3TimeoutMs: timeField('l3TimeoutMs'),
} satisfies Record<keyof JudgeSettings, z.ZodType>

export const judgeSettingsUpdateSchema = z.strictObject(fields).partial()
