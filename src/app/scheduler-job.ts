import type { DeploymentConfig } from '../deployment.ts'
import type { AgentKind } from '../contracts.ts'
import type { RunResult, StartSpec } from '../executors/adapter.ts'
import type { ProcessStop } from '../executors/process.ts'
import type { Report } from '../reports/schema.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import type { createModelCatalog } from './model-catalog.ts'
import type { ModelOverrides } from './model-settings.ts'
import type { PromptSettings } from './prompt-settings.ts'
import type { createQuotaService } from './quota.ts'
import type { TraceEntry } from './trace.ts'

export type AdapterDefaults = Pick<StartSpec, 'sandbox' | 'model' | 'effort' | 'timeoutMs' | 'idleTimeoutMs' | 'autoReview'>

type Catalog = ReturnType<typeof createModelCatalog>

export interface SchedulerOptions {
  maxConcurrent: number
  repoConcurrency?: number
  pathLeaseTtlMs?: number
  deferRecovery?: boolean
  pools?: Readonly<Record<AgentKind, number>>
  fallback?: DeploymentConfig['fallback']
  budget?: DeploymentConfig['budget']
  quota?: ReturnType<typeof createQuotaService>
  defaults: ReadonlyMap<AgentKind, AdapterDefaults>
  modelCatalog?: Pick<Catalog, 'current' | 'refresh'> & Partial<Pick<Catalog, 'status'>>
  modelSettings?(): ModelOverrides
  sessionModelSettings?(sessionId: string): ModelOverrides
  judgeRevision?(): number
  promptSettings?(): PromptSettings
  prepare?(ticket: Ticket, signal: AbortSignal): Promise<Pick<Ticket, 'cwd' | 'branch' | 'baseCommit'>>
  checkTeamScope?(ticket: Ticket, signal: AbortSignal): Promise<boolean>
  artifacts?(ticket: Ticket, signal: AbortSignal, runId: string): Promise<Report['artifacts']>
  progressFingerprint?(ticket: Ticket, signal: AbortSignal): Promise<string | null>
  trace?(ticketId: string, entry: TraceEntry): void
  flushDeliveries?(): void
  onTicketError?(ticketId: string, operation: string, error: unknown): void
}

export interface Job {
  ticket: Ticket
  repo: string
  continuation?: ReturnType<TicketStore['continuationForTicket']>
  attempt: number
  runId?: string
  controller: AbortController
  cancellation?: ProcessStop
  approved?: () => boolean
  teamFailure?: string
  retryAllowed?: boolean
  confirmStop?: boolean
  stopFailed?: boolean
  cancelId?: string
  slot?: AgentKind
  lease?: { tokens: string[]; timer: NodeJS.Timeout }
  backoffCode?: string
  timeout?: { kind: 'idle' | 'duration'; timeoutMs: number; at: number }
  budgets?: { maxDurationMs: number; idleTimeoutMs?: number }
  runStartedAt?: number
  promise: Promise<RunResult>
  resolve(result: RunResult): void
  reject(error: unknown): void
}

export function recordError(options: SchedulerOptions, ticket: Ticket, code: string, run?: { runId: string; generation: number | null },
  attempt = ticket.attempts): void {
  options.trace?.(ticket.id, { event: 'error', code, runId: run?.runId ?? null,
    generation: run ? run.generation : ticket.generation, kind: ticket.kind, mode: ticket.mode, attempt })
}
