import type { JudgeSettingsUpdate } from '../app/judge-settings.ts'
import { judgeRouteNameMaxLength, judgeTimeLimits, unavailablePolicies } from '../contracts.ts'

export const judgeNameFields = ['provider', 'model'] as const
export const judgeTimeFields = ['timeoutMs', 'cacheTtlMs', 'l3TimeoutMs'] as const

export type JudgeDraft = Partial<Record<typeof judgeNameFields[number] | typeof judgeTimeFields[number] | 'onUnavailable', string>
  & Pick<JudgeSettingsUpdate, 'enabled' | 'l3Enabled'>>

export function parseJudgeDraft(draft: JudgeDraft) {
  const { enabled, l3Enabled, onUnavailable } = draft
  const update: JudgeSettingsUpdate = {}
  const invalidFields: (keyof JudgeDraft)[] = []
  if (enabled !== undefined) update.enabled = enabled
  if (l3Enabled !== undefined) update.l3Enabled = l3Enabled

  for (const field of judgeNameFields) {
    const raw = draft[field]
    if (raw === undefined) continue
    const name = raw.trim()
    if (!name || raw.length > judgeRouteNameMaxLength) invalidFields.push(field)
    else update[field] = name
  }
  for (const field of judgeTimeFields) {
    const raw = draft[field]
    if (raw === undefined) continue
    const value = Number(raw)
    const { min, max } = judgeTimeLimits[field]
    if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < min || value > max) invalidFields.push(field)
    else update[field] = value
  }
  if (onUnavailable !== undefined) {
    const policy = unavailablePolicies.find((value) => value === onUnavailable)
    if (policy === undefined) invalidFields.push('onUnavailable')
    else update.onUnavailable = policy
  }
  return invalidFields.length ? { invalidFields } : { update }
}
