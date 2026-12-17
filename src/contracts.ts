// Shared runtime values for the plugin and browser. Keep this module free of Node and schema dependencies.
export const executorKinds = ['codex', 'agy', 'ds'] as const
export type AgentKind = typeof executorKinds[number]

export const maxInputLength = 4_000
export const maxBatchReadSize = 100
export const queueBacklogMs = 5 * 60_000

export const judgeRouteNameMaxLength = 128
export const judgeTimeLimits = {
  timeoutMs: { min: 200, max: 60_000 },
  cacheTtlMs: { min: 0, max: 3_600_000 },
  l3TimeoutMs: { min: 1_000, max: 120_000 },
} as const
export const unavailablePolicies = ['deny', 'escalate'] as const

export const promptSections = ['boundary', 'verification'] as const
export const maxPromptSectionLength = 4_000

export type PromptSection = typeof promptSections[number]

export const reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export const maxModelLength = 120
export type ReasoningEffort = typeof reasoningEfforts[number]

export interface CatalogModel {
  id: string
  name: string
  efforts?: ReasoningEffort[]
}

export function catalogEfforts(catalog: readonly CatalogModel[] | undefined, model: string | null) {
  const efforts = catalog?.find(({ id }) => id === model)?.efforts
  return efforts?.length ? efforts : undefined
}

export function modelEffortConflict(catalog: readonly CatalogModel[] | undefined, model: string | null, effort: string | null) {
  const choices = catalogEfforts(catalog, model)
  if (model && effort && choices && !choices.some(choice => choice === effort)) return { model, effort, choices }
}

export type ModelCatalog = Record<AgentKind, CatalogModel[]>
export interface CatalogSourceStatus {
  state: 'ok' | 'stale' | 'error'
  updatedAt: number | null
  error?: string
}
export type ModelCatalogStatus = Record<keyof ModelCatalog, CatalogSourceStatus>
