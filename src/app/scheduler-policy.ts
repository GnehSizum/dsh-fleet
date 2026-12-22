import type { DeploymentConfig } from '../deployment.ts'
import { teamAgyEnabled } from '../team/plan.ts'
import type { AgentKind } from '../contracts.ts'
import type { RunResult, TicketMode, WriteScope } from '../executors/adapter.ts'
import { failure } from '../executors/adapter.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import { modelDefaultsKey, parseModelOverrides, resolveExecutionConfig, sessionModelDefaultsKey, ticketOverrides, type ExecutionConfig } from './model-settings.ts'
import type { Job, AdapterDefaults, SchedulerOptions } from './scheduler-job.ts'

// Never infer retry permission from worker summaries or diagnostic text.
export function teamTransient(result: RunResult) {
  if (!result.ok && result.error.category === 'transient' &&
      ['network', 'codex_error', 'grok_error', 'ds_error', 'execution_error'].includes(result.error.code)) return result.error.code
}

export const retryDelays = [15_000, 60_000]
export const maxAttempts = retryDelays.length + 1
export const circuitMs = 10 * 60_000
const fallbackExclusions = new Set(['cancelled', 'policy_violation', 'invalid_report', 'unsupported_kind', 'circuit_open'])

export function circuitFailure(kind: AgentKind): RunResult {
  return failure('circuit_open', `${kind} 已暂停派工约 10 分钟，可能因认证失败、地区限制、请求限流或额度不足。` +
    '仅在确认地区受限时才需更换支持地区的出口节点。已保留工作树、已有会话和改动，请等待恢复后重试。不自动切换执行器，也不绕过额度限制。')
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

// A bare truthy callback must never admit an Agy ticket to the legacy transport.
const cagedApprovals = new WeakMap<() => boolean, string>()
export function bindAgyApproval(ticket: Ticket, agy: DeploymentConfig['agy'], approved: () => boolean) {
  if (ticket.kind === 'agy' && teamAgyEnabled(agy)) cagedApprovals.set(approved, ticket.id)
  return approved
}

export function dispatchBinding(store: TicketStore, ticket: Ticket, approved: Job['approved']) {
  const marker = store.teamBinding(ticket.id)
  const rework = approved && ticket.generation >= 2 && ticket.generation <= 3 &&
    ticket.attempts === ticket.generation - 1 && !!store.teamBinding(ticket.id, ticket.generation)
  if ((!approved && store.isTeamTicket(ticket.id)) || (approved && !marker) ||
      (approved && ((!rework && (ticket.generation || ticket.attempts || ticket.externalId)) || ticket.fallbackFrom ||
        (ticket.kind === 'agy' && cagedApprovals.get(approved) !== ticket.id)))) {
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
    // Approved tasks are pinned, including any legacy null model. Never re-resolve them on restart.
    // Preserve the plan field for ledger equality. ACP selects effort via model ID only.
    if (approved && ticket.kind === 'agy') {
      return { ...resolveExecutionConfig(ticket.kind, {}, undefined, undefined, ticket), effort: ticket.effort ?? null }
    }
    if (approved) return resolveExecutionConfig(ticket.kind, {}, undefined, undefined, ticket)
    const global = parseModelOverrides(this.store.getSetting(modelDefaultsKey))
    const session = ticket.initiatorSession === undefined ? undefined : parseModelOverrides(this.store.getSetting(sessionModelDefaultsKey(ticket.initiatorSession)))
    return resolveExecutionConfig(ticket.kind, settings, global[ticket.kind], session?.[ticket.kind], ticketOverrides(ticket))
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
