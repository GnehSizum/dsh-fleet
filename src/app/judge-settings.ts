import { z } from 'zod'
import { judgeRouteNameMaxLength, judgeTimeLimits, unavailablePolicies } from '../contracts.ts'

const routeName = z.string().max(judgeRouteNameMaxLength).trim().min(1)
function timeField(field: keyof typeof judgeTimeLimits) {
  const { min, max } = judgeTimeLimits[field]
  return z.int().min(min).max(max)
}

const judgeSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  provider: routeName,
  model: routeName,
  timeoutMs: timeField('timeoutMs'),
  cacheTtlMs: timeField('cacheTtlMs'),
  onUnavailable: z.enum(unavailablePolicies),
  l3Enabled: z.boolean(),
  l3TimeoutMs: timeField('l3TimeoutMs'),
})

export const judgeSettingsUpdateSchema = judgeSettingsSchema.partial()
export type JudgeSettings = z.output<typeof judgeSettingsSchema>
export type JudgeSettingsUpdate = z.output<typeof judgeSettingsUpdateSchema>

export interface JudgeSettingsView {
  settings: JudgeSettings
  defaults: JudgeSettings
  from: 'settings' | 'defaults'
}
