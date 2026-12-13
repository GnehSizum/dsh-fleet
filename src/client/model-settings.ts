import type { AgentKind } from '../executors/adapter.ts'
import {
  catalogEfforts, executorKinds, maxModelLength, modelEffortConflict, reasoningEfforts,
  type CatalogModel, type ExecutionConfig, type ModelOptions, type ModelSettingsUpdate,
  type ModelSource, type ReasoningEffort,
} from '../model-settings.ts'

export interface ModelDraft { model?: string; effort?: string }
export interface ModelParent { model: string | null; effort?: string | null }

export function retryPreview(inherited: ExecutionConfig, overrides: { model: string | null; effort?: ReasoningEffort | null }): ExecutionConfig {
  return {
    model: overrides.model ?? inherited.model, modelSource: overrides.model ? 'ticket' : inherited.modelSource,
    effort: overrides.effort ?? inherited.effort, effortSource: overrides.effort ? 'ticket' : inherited.effortSource,
  }
}

export function modelEfforts(catalog: readonly CatalogModel[] | undefined, model: string | null): readonly ReasoningEffort[] {
  return catalogEfforts(catalog, model) ?? reasoningEfforts
}

export function modelDraftConflict(catalog: readonly CatalogModel[] | undefined,
  inherited: ModelParent, settings?: ModelOptions, draft?: ModelDraft) {
  const model = (draft?.model ?? settings?.model)?.trim() || inherited.model?.trim()
  const effort = (draft?.effort ?? settings?.effort) || inherited.effort || null
  return modelEffortConflict(catalog, model ?? null, effort)
}

export function parseModelDraft(kind: AgentKind, { model, effort }: ModelDraft) {
  if (model !== undefined && model.length > maxModelLength) return { invalid: 'model' } as const
  if (kind !== 'agy' && effort && !reasoningEfforts.some((choice) => choice === effort)) return { invalid: 'effort' } as const
  return { changes: {
    ...(model !== undefined && { model: model.trim() || null }),
    ...(kind !== 'agy' && effort !== undefined && { effort: (effort || null) as ReasoningEffort | null }),
  } }
}

export type SessionModelDraft = Partial<Record<AgentKind, ModelDraft>>

export function parseSessionModelDraft(draft: SessionModelDraft) {
  const changes: ModelSettingsUpdate = {}
  for (const kind of executorKinds) {
    const fields = draft[kind]
    if (!fields) continue
    const parsed = parseModelDraft(kind, fields)
    if (parsed.invalid) return { kind, invalid: parsed.invalid } as const
    changes[kind] = parsed.changes
  }
  return { changes } as const
}

export function executionConfigFields({ model, effort, modelSource, effortSource }: Partial<ExecutionConfig>) {
  const fields: { key: 'model' | 'effort'; value: string | null; source: ModelSource }[] = []
  if (modelSource) fields.push({ key: 'model', value: model ?? null, source: modelSource })
  if (effort && effortSource) fields.push({ key: 'effort', value: effort, source: effortSource })
  return fields
}
