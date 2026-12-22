// Shared runtime values for the plugin and browser. Keep this module free of Node and schema dependencies.
export const executorKinds = ['codex', 'agy', 'ds', 'grok'] as const
export const quotaSources = ['codex', 'agy', 'grok', 'ds'] as const
export type AgentKind = typeof executorKinds[number]

export const maxInputLength = 4_000
export const maxBatchReadSize = 100
export const queueBacklogMs = 5 * 60_000

export const reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export const grokEfforts = ['low', 'medium', 'high', 'xhigh'] as const
export function supportsReadOnly(kind: AgentKind) {
  return kind === 'codex' || kind === 'grok'
}

export const maxModelLength = 120
export type ReasoningEffort = typeof reasoningEfforts[number]

export interface CatalogModel {
  id: string
  name: string
  efforts?: ReasoningEffort[]
}

export type ModelCatalog = Record<AgentKind, CatalogModel[]>
export interface CatalogSourceStatus {
  state: 'ok' | 'stale' | 'error'
  updatedAt: number | null
  error?: string
}
export type ModelCatalogStatus = Record<keyof ModelCatalog, CatalogSourceStatus>
