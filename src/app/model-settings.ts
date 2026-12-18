import { z } from 'zod'
import { maxModelLength, reasoningEfforts, type AgentKind, type ReasoningEffort } from '../contracts.ts'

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

export interface ModelOptions { model?: string; effort?: ReasoningEffort }
type ReasoningDefaults = { model: string | null; effort: ReasoningEffort }
export type ModelDefaults = { codex: ReasoningDefaults; agy: { model: string | null }; ds: ReasoningDefaults }
// Completed runs can still reference the former session and panel overrides.
export type ModelSource = 'ticket' | 'session' | 'panel' | 'config'
export interface ExecutionConfig {
  model: string | null
  effort: ReasoningEffort | null
  modelSource: ModelSource | null
  effortSource: ModelSource | null
}

export function resolveExecutionConfig(
  kind: AgentKind, defaults: { model?: string | null; effort?: ReasoningEffort }, ticket?: ModelOptions,
): ExecutionConfig {
  const ticketModel = ticket?.model?.trim()
  const effort = kind === 'agy' ? null : ticket?.effort ?? defaults.effort ?? null
  return {
    model: ticketModel || defaults.model?.trim() || null, effort,
    modelSource: ticketModel ? 'ticket' : 'config',
    effortSource: effort === null ? null : ticket?.effort ? 'ticket' : 'config',
  }
}
