import { z } from 'zod'
import { fallbackModels } from '../deployment.ts'
import {
  executorKinds, maxModelLength, reasoningEfforts, type AgentKind, type ModelCatalog, type ModelCatalogStatus, type ReasoningEffort,
} from '../contracts.ts'

export const modelNameSchema = z.string().min(1).max(maxModelLength).regex(/\S/, 'Model must contain nonblank text')
export const effortSchema = z.enum(reasoningEfforts)
export const retryModelSchema = z.strictObject({
  model: modelNameSchema.nullable(), effort: effortSchema.nullable().optional(),
})
export type RetryModel = z.output<typeof retryModelSchema>

export function ticketOverrides(ticket: ModelOptions & { kind: AgentKind; modelKind?: AgentKind; fallbackFrom?: AgentKind }): ModelOptions {
  return (ticket.modelKind ?? ticket.fallbackFrom ?? ticket.kind) === ticket.kind
    ? { model: ticket.model, effort: ticket.effort } : {}
}

const revision = z.int().nonnegative()
const model = z.strictObject({ model: modelNameSchema.optional() })
const reasoning = model.extend({ effort: effortSchema.optional() })
const modelChange = z.strictObject({ model: z.string().max(maxModelLength).nullish() })
const reasoningChange = modelChange.extend({ effort: z.union([effortSchema, z.literal('')]).nullish() })

export const savedModelOverridesSchema = z.strictObject({ codex: reasoning.optional(), agy: model.optional(), ds: reasoning.optional() })
export const savedModelsSchema = savedModelOverridesSchema.extend({ revision })
export const modelRevisionSchema = z.strictObject({ expectedRevision: revision.optional() })
export const modelSettingsUpdateSchema = z.strictObject({
  codex: reasoningChange.nullish(), agy: modelChange.nullish(), ds: reasoningChange.nullish(),
  ...modelRevisionSchema.shape,
})
export const sessionIdSchema = z.string().min(1).max(128).regex(/^[\p{L}\p{N}._-]+$/u).refine((id) => id !== '.' && id !== '..')
export const sessionModelSettingsUpdateSchema = modelSettingsUpdateSchema.extend({ session: sessionIdSchema })

export type ModelOptions = z.output<typeof reasoning>
export type ModelOverrides = z.output<typeof savedModelOverridesSchema>
export type ModelSettings = z.output<typeof savedModelsSchema>
export type ModelSettingsUpdate = z.output<typeof modelSettingsUpdateSchema>
export type SessionModelSettingsUpdate = z.output<typeof sessionModelSettingsUpdateSchema>
type ReasoningDefaults = { model: string | null; effort: ReasoningEffort }
export type ModelDefaults = { codex: ReasoningDefaults; agy: { model: string | null }; ds: ReasoningDefaults }
export type ModelSuggestions = Record<AgentKind, string[]>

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
  effective: Record<AgentKind, ExecutionConfig>
  suggestions: ModelSuggestions
  catalog: ModelCatalog
  catalogStatus: ModelCatalogStatus
  revision: number
}

export interface SessionModelSettingsView extends Omit<ModelSettingsView, 'settings'> {
  settings: ModelOverrides
  panel: ModelOverrides
}

export function updateModelGroups(before: ModelOverrides, changes: ModelSettingsUpdate): ModelOverrides {
  const after = { ...before }
  for (const kind of executorKinds) {
    const change = changes[kind]
    if (change === undefined) continue
    if (change === null) {
      delete after[kind]
      continue
    }
    const previous: ModelOptions | undefined = before[kind]
    const model = change.model === undefined ? previous?.model : change.model?.trim()
    const effort = 'effort' in change && change.effort !== undefined ? change.effort : previous?.effort
    if (model || effort) after[kind] = { ...(model && { model }), ...(effort && { effort }) }
    else delete after[kind]
  }
  return after
}

const maxSuggestions = 8

export function collectModelSuggestions(
  config: ModelOverrides, panel: ModelOverrides, sessions: Iterable<ModelOverrides>,
  runs: readonly { kind: AgentKind; model: string | null }[],
): ModelSuggestions {
  const suggestions: ModelSuggestions = { codex: [], agy: [], ds: [] }

  function add(kind: AgentKind, model?: string | null) {
    const entries = suggestions[kind]
    const name = model?.trim()
    if (name && entries.length < maxSuggestions && !entries.includes(name)) entries.push(name)
  }

  function addGroups(groups: ModelOverrides) {
    for (const kind of executorKinds) add(kind, groups[kind]?.model)
  }

  addGroups(config)
  addGroups(panel)
  for (const session of sessions) addGroups(session)
  for (const run of runs) {
    if (executorKinds.includes(run.kind)) add(run.kind, run.model)
  }
  for (const kind of executorKinds) {
    if (suggestions[kind].length === 0) {
      for (const model of fallbackModels[kind]) add(kind, model)
    }
  }
  return suggestions
}

export function resolveExecutionConfig(
  kind: AgentKind, defaults: { model?: string | null; effort?: ReasoningEffort },
  panel?: ModelOptions, session?: ModelOptions, ticket?: ModelOptions,
): ExecutionConfig {
  const ticketModel = ticket?.model?.trim()
  const sessionModel = session?.model?.trim()
  const panelModel = panel?.model?.trim()
  const model = ticketModel || sessionModel || panelModel || defaults.model?.trim() || null
  const effort = kind === 'agy' ? null : ticket?.effort ?? session?.effort ?? panel?.effort ?? defaults.effort ?? null
  return {
    model, effort,
    modelSource: ticketModel ? 'ticket' : sessionModel ? 'session' : panelModel ? 'panel' : 'config',
    effortSource: effort === null ? null : ticket?.effort ? 'ticket' : session?.effort ? 'session' : panel?.effort ? 'panel' : 'config',
  }
}
