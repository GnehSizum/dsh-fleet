import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { DeploymentConfig } from '../deployment.ts'
import type { ExecutionRun, Ticket } from '../store/db.ts'
import { ticketOverrides } from './model-settings.ts'
import { redact } from './redact.ts'

type Family = 'gpt' | 'gemini' | 'claude' | 'deepseek' | 'grok' | 'unknown'

export interface ModelIdentity {
  provider: string
  model: string
  family: Family
}

function label(value?: string | null) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || name.length > 160 || redact(name) !== name || /^(?:unknown|auto|default|unspecified)$/i.test(name)) return 'unknown'
  return name
}

export function modelIdentity(provider?: string | null, model?: string | null): ModelIdentity {
  provider = label(provider).toLowerCase()
  model = label(model)
  const name = model.toLowerCase().replace(/^(?:openai|anthropic|google|models)[/.:]/, '')
  const parts = name.split(/[^a-z0-9]+/)
  // Do not infer a family from an executor, route name, or an arbitrary substring.
  const families = new Set<Family>()
  for (const token of parts) {
    if (/^(?:(?:chat)?gpt(?:\d+o?)?|codex|o[134])$/.test(token)) families.add('gpt')
    if (/^gemini\d*$/.test(token)) families.add('gemini')
    if (/^(?:claude\d*|sonnet|opus|haiku)$/.test(token)) families.add('claude')
    if (token === 'grok') families.add('grok')
    if (/^deepseek\d*$/.test(token)) families.add('deepseek')
  }
  const recognized = /^(?:(?:chat)?gpt|codex|o[134]|gemini|claude|sonnet|opus|haiku|deepseek|grok-\d+)(?:[^a-z]|$)/.test(name)
  // Codex alone names an executor. Only explicit model aliases can establish its family.
  const executorOnly = /^codex(?:[^a-z]|$)/.test(name) && !/^codex(?:-mini\b|\/gpt-?\d)/.test(name)
  const ambiguous = executorOnly || parts.some(token => ['auto', 'unknown', 'default', 'unspecified', 'or'].includes(token))
  const family = provider !== 'unknown' && recognized && !ambiguous && families.size === 1 ? [...families][0] : 'unknown'
  return { provider, model, family }
}

export function builderIdentity(ticket: Pick<Ticket, 'kind' | 'model' | 'modelKind' | 'fallbackFrom'>,
  run: Pick<ExecutionRun, 'kind' | 'model' | 'modelSource'>, defaultModel: string | null, dsProvider: string) {
  if (ticket.kind !== run.kind) return modelIdentity()
  // An explicit null after model selection (e.g. failed Agy selection) is not a confirmed default.
  const model = run.model ?? (run.modelSource ? null : ticketOverrides(ticket).model ?? defaultModel)
  return modelIdentity(ticket.kind === 'ds' ? dsProvider : ticket.kind, model)
}

export function agentIdentity(ctx: Context, reviewer: Agent | string): ModelIdentity {
  try {
    const agent = typeof reviewer === 'string' ? ctx.agents.get(reviewer as Agent['id']) : reviewer
    if (typeof reviewer === 'string' && (!reviewer || (agent?.id && agent.id !== reviewer))) return modelIdentity()
    // current() may already reflect a pending selection for the next turn.
    const selection = agent?.session?.requestHeader?.()?.config ?? agent?.model.current()
    return modelIdentity(selection?.provider, selection?.model)
  } catch {
    return modelIdentity()
  }
}

export function compareModels(builder: ModelIdentity, verifier: ModelIdentity) {
  const known = builder.family !== 'unknown' && verifier.family !== 'unknown'
  return {
    builder, verifier,
    crossFamily: known ? builder.family !== verifier.family : null,
    crossProvider: builder.provider === 'unknown' || verifier.provider === 'unknown' ? null : builder.provider !== verifier.provider,
  }
}

export type ReviewModels = ReturnType<typeof compareModels>
export interface ReviewPolicy {
  models: ReviewModels
  degradation?: { reason: string; scope: string }
}

export function checkReviewModels(models: ReviewModels, config: DeploymentConfig['review']) {
  if (config.requireCrossFamily === false) {
    const reason = config.degradationReason?.trim()
    const scope = config.degradationScope?.trim()
    if (!reason || !scope) return { code: 'invalid_review_degradation', error: '非生产调试降级必须提供原因和范围' }
    return { degradation: { reason: redact(reason), scope: redact(scope) } }
  }
  if (models.crossFamily === null) return { code: 'model_identity_unknown', error: '无法确认双方模型家族' }
  if (!models.crossFamily) return { code: 'same_model_family', error: '验收与实现必须使用不同模型家族' }
  return {}
}
