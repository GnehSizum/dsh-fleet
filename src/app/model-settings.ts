import { z } from 'zod'
import { executorKinds, grokEfforts, maxModelLength, reasoningEfforts, type AgentKind, type ReasoningEffort } from '../contracts.ts'

export const modelNameSchema = z.string().min(1).max(maxModelLength).regex(/\S/, 'Model must contain nonblank text')
export const effortSchema = z.enum(reasoningEfforts)
export const grokEffortSchema = z.enum(grokEfforts)
export const retryModelSchema = z.strictObject({
  model: modelNameSchema.nullable(), effort: effortSchema.nullable().optional(),
})
export type RetryModel = z.output<typeof retryModelSchema>

export function ticketOverrides(ticket: ModelOptions & { kind: AgentKind; modelKind?: AgentKind; fallbackFrom?: AgentKind }): ModelOptions {
  return (ticket.modelKind ?? ticket.fallbackFrom ?? ticket.kind) === ticket.kind
    ? { model: ticket.model, effort: ticket.effort } : {}
}

export interface ModelOptions { model?: string; effort?: ReasoningEffort }
type ReasoningDefaults = { model: string | null; effort: ReasoningEffort }
export type ModelDefaults = { codex: ReasoningDefaults; agy: { model: string | null }; ds: ReasoningDefaults; grok: ReasoningDefaults }
// Completed runs can still reference the former session and panel overrides.
export type ModelSource = 'ticket' | 'session' | 'panel' | 'config'
export interface ExecutionConfig {
  model: string | null
  effort: ReasoningEffort | null
  modelSource: ModelSource | null
  effortSource: ModelSource | null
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

export const modelOverridesSchema = z.strictObject({
  codex: z.strictObject({ model: modelNameSchema.optional(), effort: effortSchema.optional(), recommended: z.boolean().optional() }).optional(),
  grok: z.strictObject({ model: modelNameSchema.optional(), effort: grokEffortSchema.optional(), recommended: z.boolean().optional() }).optional(),
  agy: z.strictObject({ model: modelNameSchema.optional(), recommended: z.boolean().optional() }).optional(),
  ds: z.strictObject({ model: modelNameSchema.optional(), effort: effortSchema.optional(), recommended: z.boolean().optional() }).optional(),
})
export type ModelOverrides = z.output<typeof modelOverridesSchema>
export interface ModelDefaultsView {
  defaults: ModelDefaults
  global: ModelOverrides
  session?: ModelOverrides
  effective: Record<AgentKind, ExecutionConfig>
  recommended: Record<AgentKind, boolean>
}

export const modelDefaultsKey = 'fleet.model.defaults'
export function sessionModelDefaultsKey(sessionId: string) { return `${modelDefaultsKey}.session.${sessionId}` }

export function parseModelOverrides(raw: string | undefined): ModelOverrides {
  if (!raw) return {}
  try {
    const parsed = modelOverridesSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

export function recommendedMode(kind: AgentKind, global?: ModelOverrides, session?: ModelOverrides): boolean {
  const own = session?.[kind] as { model?: string; effort?: string; recommended?: boolean } | undefined
  if (own?.recommended === true) return true
  if (own?.model?.trim() || own?.effort) return false
  return global?.[kind]?.recommended === true
}

export function modelDefaultsView(defaults: ModelDefaults, global: ModelOverrides, session?: ModelOverrides): ModelDefaultsView {
  const effective = Object.fromEntries(executorKinds.map(kind => [
    kind, resolveExecutionConfig(kind, defaults[kind], global[kind], session?.[kind]),
  ])) as Record<AgentKind, ExecutionConfig>
  const recommended = Object.fromEntries(executorKinds.map(kind => [kind, recommendedMode(kind, global, session)])) as Record<AgentKind, boolean>
  return { defaults, global, ...(session === undefined ? {} : { session }), effective, recommended }
}
