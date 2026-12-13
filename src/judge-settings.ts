export const judgeRouteNameMaxLength = 128
export const judgeTimeLimits = {
  timeoutMs: { min: 200, max: 60_000 },
  cacheTtlMs: { min: 0, max: 3_600_000 },
  l3TimeoutMs: { min: 1_000, max: 120_000 },
} as const
export const unavailablePolicies = ['deny', 'escalate'] as const

export interface JudgeSettings {
  enabled: boolean
  provider: string
  model: string
  timeoutMs: number
  cacheTtlMs: number
  onUnavailable: typeof unavailablePolicies[number]
  l3Enabled: boolean
  l3TimeoutMs: number
}

export type JudgeSettingsUpdate = Partial<JudgeSettings>

export interface JudgeSettingsView {
  settings: JudgeSettings
  defaults: JudgeSettings
  from: 'settings' | 'defaults'
}
