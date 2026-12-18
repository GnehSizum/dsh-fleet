import { modelEffortConflict, type AgentKind } from '../contracts.ts'
import type { RunResult, TicketMode, WriteScope } from '../executors/adapter.ts'
import { failure } from '../executors/adapter.ts'
import { providerHint } from '../executors/errors.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import { resolveExecutionConfig, ticketOverrides, type ExecutionConfig, type ModelSource } from './model-settings.ts'
import type { Job, AdapterDefaults, SchedulerOptions } from './scheduler-job.ts'

// Never infer retry permission from worker summaries or diagnostic text.
export function teamTransient(result: RunResult) {
  if (!result.ok && result.error.category === 'transient' &&
      ['network', 'codex_error', 'ds_error', 'execution_error'].includes(result.error.code)) return result.error.code
}

export const retryDelays = [15_000, 60_000]
export const maxAttempts = retryDelays.length + 1
export const circuitMs = 10 * 60_000
const fallbackExclusions = new Set(['cancelled', 'policy_violation', 'invalid_report', 'unsupported_kind', 'circuit_open'])
const sourceLabel: Record<ModelSource, string> = { ticket: '工单', session: '会话', panel: '面板', config: '配置' }

export function circuitFailure(kind: AgentKind): RunResult {
  return failure('circuit_open', `${kind} 暂停派工。${providerHint}如遇供应商限流，请稍后重试。`)
}

export function normalizeLimit(value: number | undefined, current: number): number {
  if (value === undefined || !Number.isFinite(value)) return current
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(value)))
}

export function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve) => {
    const timer = setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
  })
}

export function dispatchBinding(store: TicketStore, ticket: Ticket, approved: Job['approved']) {
  const marker = store.teamBinding(ticket.id)
  const rework = approved && ticket.generation >= 2 && ticket.generation <= 3 &&
    ticket.attempts === ticket.generation - 1 && !!store.teamBinding(ticket.id, ticket.generation)
  if ((!approved && store.isTeamTicket(ticket.id)) || (approved && !marker) ||
      (approved && ((!rework && (ticket.generation || ticket.attempts || ticket.externalId)) || ticket.fallbackFrom || ticket.kind === 'agy'))) {
    return
  }
  return { marker, rework }
}

export function mayFallback(result: Extract<RunResult, { ok: false }>) {
  const { code, category, processStopped } = result.error
  return !fallbackExclusions.has(code) &&
    (category === 'transient' || category === 'provider' || (category === 'timeout' && processStopped))
}

export class DispatchPolicy {
  constructor(private readonly store: TicketStore, private readonly options: SchedulerOptions) {}

  writeScope(kind: AgentKind, mode: TicketMode = 'implement'): WriteScope {
    if (mode === 'plan') return 'read-only'
    const codex = this.options.defaults.get('codex')
    return kind === 'codex' && codex?.autoReview === false && codex.sandbox === 'read-only' ? 'read-only' : 'workspace-write'
  }

  fallbackFor({ ticket, approved }: Job) {
    if (approved) return
    const fallback = this.options.fallback
    if (ticket.mode !== 'plan' && fallback?.enabled && ticket.kind === fallback.from && !ticket.fallbackFrom) return fallback
  }

  resolveConfig({ ticket, approved }: Job, settings: AdapterDefaults): ExecutionConfig {
    const { kind, initiatorSession } = ticket
    if (approved) return resolveExecutionConfig(kind, {}, undefined, undefined, ticket)
    const session = initiatorSession ? this.options.sessionModelSettings?.(initiatorSession) : undefined
    return resolveExecutionConfig(kind, settings, this.options.modelSettings?.()[kind],
      session?.[kind], ticketOverrides(ticket))
  }

  invalidConfig(kind: AgentKind, config: ExecutionConfig) {
    const { model, effort, modelSource, effortSource } = config
    const conflict = effort && modelEffortConflict(this.options.modelCatalog?.current()[kind], model, effort)
    if (conflict && modelSource && effortSource) {
      return failure('model_effort_unsupported', `${kind} 模型 ${model}（来源 ${sourceLabel[modelSource]}）` +
        `不支持推理强度 ${effort}（来源 ${sourceLabel[effortSource]}）。可用档位 ${conflict.choices.join('、')}。`, 'config')
    }
  }

  tokenLimit(ticketId: string) {
    const limit = this.options.budget?.maxTicketTokens
    if (!limit) return
    const totalTokens = this.store.knownTokens(ticketId)
    if (totalTokens !== null && totalTokens >= limit) {
      return failure('ticket_token_limit', `工单已知用量 ${totalTokens} token，达到单票上限 ${limit}，请调整预算后重试`)
    }
  }
}
