import type { DeploymentConfig } from '../deployment.ts'
import type { AgentKind } from '../contracts.ts'
import type { RunResult, StartSpec } from '../executors/adapter.ts'
import type { ProcessStop } from '../executors/process.ts'
import type { Report } from '../reports/schema.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import type { HostQuota } from './quota.ts'
import type { TraceEntry } from './trace.ts'

export type AdapterDefaults = Pick<StartSpec, 'sandbox' | 'model' | 'effort' | 'timeoutMs' | 'idleTimeoutMs' | 'autoReview'>

export interface SchedulerOptions {
  maxConcurrent: number
  repoConcurrency?: number
  pathLeaseTtlMs?: number
  deferRecovery?: boolean
  pools?: Readonly<Partial<Record<AgentKind, number>>>
  agyEnabled?: boolean
  fallback?: DeploymentConfig['fallback']
  budget?: DeploymentConfig['budget']
  quota?: HostQuota
  defaults: ReadonlyMap<AgentKind, AdapterDefaults>
  judgeRevision?: number
  prompt?: DeploymentConfig['prompt']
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
