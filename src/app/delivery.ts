import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-llm'
import type { DeploymentConfig } from '../deployment.ts'
import type { Report } from '../reports/schema.ts'
import {
  permanentDeliveryErrors, type ClaimedDelivery, type DeliveryInput, type ResultReport, type Ticket, type TicketStore,
} from '../store/db.ts'
import type { SessionController } from './ds-host.ts'
import { redact } from './redact.ts'
import { service } from './service.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-fleet': { kind: 'dsh-fleet'; ticketId: string; generation: number }
  }
}

type DeliveryMode = DeploymentConfig['deliver']['mode']
const copy = {
  ready: ['已完成', '在「派工」入口查看报告。 Ready · View in Fleet.'],
  question: ['需要你回答', '打开「派工」入口作答。 Answer in Fleet.'],
  blocked: ['待核查', '在「派工」入口核查。 Recheck in Fleet.'],
  configuration: ['配置受阻', '打开「派工」入口查看原因。 Check the report in Fleet.'],
  failed: ['失败', '可在「派工」入口重试。 Failed · Retry in Fleet.'],
} as const

function clip(text: string, limit: number): string {
  const characters = Array.from(text)
  return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : text
}

function plainSummary(text: string): string {
  return redact(text)
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\r\n]*\x60/g, ' ')
    .replace(/^\s*[$>]\s+.*$/gm, ' ')
    .trim().split(/\r?\n/, 1)[0]
    .replace(/(?<![\w-])(?:pnpm|npm|yarn|bun|git|cargo|docker)\s+(?:run|install|build|test|check|typecheck|exec|status|add|commit|push|diff|log|fetch|clone|pull|checkout|switch|pack|start|lint|fmt)\b[^\r\n。！？!?，,；;]*/gi, ' ')
    .replace(/(?<![\w-])(?:node|python3?|bash|sh|curl|wget|codex|grok|dsh|agy)\s+-[^\r\n。！？!?，,；;]*/gi, ' ')
    .replace(/(?<![\w.])(?:(?:https?|file):\/\/|[A-Za-z]:[\\/]|~?[\\/]|(?:[\w.@%+-]+[\\/])+)[^\s<>"'，。！？；、()[\]{}]+/gi, ' ')
    .replace(/\s+/g, ' ').replace(/ +([，。！？；、])/g, '$1').trim()
    .replace(/[。！？.!?]+$/u, '')
}

function notice({ id, title, generation }: Pick<Ticket, 'id' | 'title' | 'generation'>,
  state: Report['state'], pending: boolean, configurationBlocked: boolean, detail = ''): string | undefined {
  if (state !== 'ready' && state !== 'blocked' && state !== 'failed') return
  const [verb, link] = copy[state === 'blocked' && pending ? 'question' : configurationBlocked ? 'configuration' : state]
  const prefix = `【Agent Fleet】#${id.slice(0, 8)} 第 ${generation} 代《`
  const available = 200 - Array.from(`${prefix}》${verb}。${link}`).length
  const body = detail ? '：' + clip(detail, Math.min(120, available - 5)) : ''
  const label = clip(plainSummary(title) || '工单', available - Array.from(body).length)
  return redact(`${prefix}${label}》${verb}${body}。${link}`)
}

export function deliveryText(ticket: Pick<Ticket, 'id' | 'title' | 'generation'>,
  { state, question, summary, configurationBlocked }: ResultReport, mode: DeliveryMode = 'status'): string | undefined {
  if (mode === 'panel') return
  const pending = state === 'blocked' && question?.text.trim()
  const detail = mode === 'summary'
    ? (pending && plainSummary(pending)) || plainSummary(summary) || '详见工单' : ''
  return notice(ticket, state, !!pending, !!configurationBlocked, detail)
}

export function deliveryForResult(ticket: Ticket, runKey: string, report: ResultReport, mode: DeliveryMode = 'status'): DeliveryInput | undefined {
  const sessionId = ticket.initiatorSession
  if (!sessionId) return
  const text = deliveryText(ticket, report, mode)
  if (text) return { runKey, ticketId: ticket.id, sessionId, text, messageId: randomUUID() }
}

const batchSize = 10
const resolveTimeoutMs = 5_000
const maxAttempts = 5

function errorCode(error: unknown): string {
  const { code, details } = (error ?? {}) as { code?: unknown; details?: { reason?: unknown } }
  if (code === 'session/agent-busy' && details?.reason === 'use subagent delivery for this child session') {
    return 'session/worker'
  }
  const label = code ?? (error instanceof Error ? error.name : undefined)
  return typeof label === 'string' && /^[\w/-]{1,80}$/.test(label) ? redact(label) : 'delivery-failed'
}

export class ResultDeliveryQueue {
  private flushing = false

  constructor(private readonly ctx: Context, private readonly store: TicketStore, private readonly signal: AbortSignal,
    private readonly mode: DeliveryMode = 'status') {}

  async flushDeliveries(): Promise<void> {
    if (this.mode === 'panel' || this.flushing || this.signal.aborted) return
    this.flushing = true
    try {
      for (const delivery of this.store.claimDueDeliveries(Date.now(), batchSize)) {
        if (this.signal.aborted) break
        const { ticketId, sessionId, messageId, generation, lockedAt } = delivery
        const runId = this.store.notificationRun(sessionId, messageId, ticketId, generation)
        const startedAt = Date.now()
        const sent = await this.deliverResult(delivery)
        if (runId && sent !== undefined && !this.signal.aborted) this.store.recordCost({
          runId, stage: 'notification', eventId: `${messageId}:${lockedAt}`, requestId: messageId,
          startedAt, durationMs: Math.max(0, Date.now() - startedAt), failed: !sent,
        })
      }
    } catch (error) {
      this.ctx.logger.warn('Could not flush Fleet result deliveries (%s)', errorCode(error))
    } finally {
      this.flushing = false
    }
  }

  private async deliverResult(delivery: ClaimedDelivery) {
    const { runKey, ticketId, generation, sessionId, messageId, text, attempts, lockedAt } = delivery
    try {
      const agent = await this.resolveRecipient(sessionId as Agent['id'])
      if (this.signal.aborted) return
      // Recipient lookup may have raced an answer or a newer report, even in summary mode.
      const status = this.store.deliveryStatus(delivery)
      if (!status) return
      const message = this.mode === 'summary' ? redact(text)
        : notice({ id: ticketId, title: status.title, generation }, status.state, !!status.pending, !!status.configurationBlocked)
      agent.followup({ id: messageId as Parameters<Agent['followup']>[0]['id'], role: 'user',
        source: { kind: 'dsh-fleet', ticketId, generation }, content: [
          { type: 'text', text: message || `【Agent Fleet】#${ticketId.slice(0, 8)} 第 ${generation} 代 请在「派工」入口查看详情。` },
        ] })
    } catch (error) {
      if (this.signal.aborted) return
      const reason = errorCode(error)
      if (permanentDeliveryErrors.has(reason)) {
        this.store.markDropped(runKey, reason, lockedAt)
        return false
      }
      const failures = attempts + 1
      if (failures >= maxAttempts) {
        this.store.markDropped(runKey, reason, lockedAt, true)
      } else {
        const backoff = Math.min(300_000, 5_000 * 2 ** failures)
        this.store.markRetry(runKey, reason, Date.now() + backoff, lockedAt)
      }
      this.ctx.logger.warn('Could not deliver Fleet result for ticket %s (%s)', ticketId, reason)
      return false
    }
    this.store.markDelivered(runKey, lockedAt)
    return true
  }

  private async resolveRecipient(id: Agent['id']): Promise<Agent> {
    if (id.startsWith('fleet-')) throw { code: 'session/worker' }
    let agent = this.ctx.agents?.get?.(id)
    if (!agent) {
      const controller = service<SessionController>(this.ctx, 'sessionController')
      if (!controller) throw { code: 'session/controller-unavailable' }
      // Bound each lookup so a slow recipient cannot exhaust the batch's lease.
      const lookup = new AbortController()
      const signal = AbortSignal.any([this.signal, lookup.signal])
      try {
        const result = await Promise.race([controller.resolveAgent(id), delay(resolveTimeoutMs, undefined, { signal })])
        if (!result) throw { code: 'session/resolve-timeout' }
        if ('error' in result) throw result.error
        agent = result.agent
      } finally {
        lookup.abort()
      }
    }
    const header = agent.session?.header
    if (agent.id !== id || !header) throw { code: 'session/agent-unavailable' }
    if (header.parentSession || header.origin === 'subagent') throw { code: 'session/worker' }
    return agent
  }
}
