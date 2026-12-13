import type { ModelSelection } from '@deepseek-ai/dsh-agent'

export interface ModelSeed {
  provider: string
  model: string
  reasoningEffort?: string
}

export function modelSelectionSeed(
  seed: ModelSeed,
  events: readonly { type: string }[],
  hasRequestHeader: boolean,
): ModelSelection | undefined {
  if (hasRequestHeader || events.some((event) => event.type === 'model/selection')) return undefined
  return toModelSelection(seed)
}

export function toModelSelection({ provider, model, reasoningEffort }: ModelSeed): ModelSelection {
  return {
    provider,
    model,
    // DSH represents the effort string with a branded type.
    ...(reasoningEffort ? { reasoningEffort: reasoningEffort as NonNullable<ModelSelection['reasoningEffort']> } : {}),
  }
}
