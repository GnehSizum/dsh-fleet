export const executorKinds = ['codex', 'agy', 'ds'] as const
export const reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export const maxModelLength = 120
export type ReasoningEffort = typeof reasoningEfforts[number]

export interface ModelOptions {
  model?: string
  effort?: ReasoningEffort
}

type ModelGroups<T> = {
  codex: T
  agy: Omit<T, 'effort'>
  ds: T
}

export type ModelDefaults = ModelGroups<{ model: string | null; effort: ReasoningEffort }>
export type ModelOverrides = Partial<ModelGroups<ModelOptions>>
export type ModelSuggestions = Record<keyof ModelDefaults, string[]>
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

export type ModelCatalog = Record<keyof ModelDefaults, CatalogModel[]>
export interface CatalogSourceStatus {
  state: 'ok' | 'stale' | 'error'
  updatedAt: number | null
  error?: string
}
export type ModelCatalogStatus = Record<keyof ModelCatalog, CatalogSourceStatus>
export type ModelSettings = ModelOverrides & { revision: number }
type ModelChanges = { model?: string | null; effort?: ReasoningEffort | '' | null }
export type ModelSettingsUpdate = {
  [Kind in keyof ModelDefaults]?: ModelGroups<ModelChanges>[Kind] | null
} & { expectedRevision?: number }

export type ModelSource = 'ticket' | 'session' | 'panel' | 'config'
export interface ExecutionConfig {
  model: string | null
  effort: ReasoningEffort | null
  modelSource: ModelSource | null
  effortSource: ModelSource | null
}

export interface ModelSettingsView {
  settings: ModelSettings
  defaults: ModelDefaults
  effective: Record<keyof ModelDefaults, ExecutionConfig>
  suggestions: ModelSuggestions
  catalog: ModelCatalog
  catalogStatus: ModelCatalogStatus
  revision: number
}

export type SessionModelSettingsUpdate = ModelSettingsUpdate & { session: string }

export interface SessionModelSettingsView extends Omit<ModelSettingsView, 'settings'> {
  settings: ModelOverrides
  panel: ModelOverrides
}
