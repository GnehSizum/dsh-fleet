import type { AgentKind } from '../contracts.ts'
import type { DsTurn, TicketMode, WriteScope } from '../executors/adapter.ts'
import type { ContextPack } from '../app/context.ts'
import type { ReviewModels } from '../app/model-identity.ts'
import type { FailureCategory } from '../executors/errors.ts'
import type { ExecutionConfig, ModelOptions } from '../app/model-settings.ts'
import type { ApprovalReceipt } from '../team/plan.ts'
import type { PromptMetadata } from '../app/prompt.ts'
import type { Report } from '../reports/schema.ts'

const ticketStates = ['queued', 'running', 'waiting', 'ready', 'blocked', 'failed', 'cancelled', 'done'] as const
export type TicketState = typeof ticketStates[number]

export const stateGroups = {
  open: ['queued', 'running', 'waiting'],
  ended: ['ready', 'failed', 'cancelled', 'done'],
} as const satisfies Record<string, readonly TicketState[]>

export const ticketStateFilters = [...ticketStates, 'open', 'ended'] as const
export const defaultTicketLimit = 50
export const maxTicketLimit = 200

export const ticketStages = [null, 'attention', 'failedUnreviewed', 'readyUnreviewed', 'blockedLegacy'] as const
export type TicketStage = NonNullable<typeof ticketStages[number]>

export interface TicketQuery {
  repo?: string
  state?: typeof ticketStateFilters[number]
  needs?: true
  deliveryIssues?: true
  kind?: AgentKind
  q?: string
  initiatorSession?: string
  cluster?: true
  offset?: number
  limit?: number
}

export interface Ticket extends ModelOptions {
  id: string
  title: string
  brief: string
  context?: ContextPack
  kind: AgentKind
  mode: TicketMode
  repo: string
  cwd: string
  branch: string
  baseCommit?: string | null
  state: TicketState
  attempts: number
  generation: number
  acknowledged: boolean
  currentRunId?: string
  externalId?: string
  fallbackFrom?: AgentKind
  writeScope?: WriteScope
  initiatorSession?: string
  policyRevision?: number
  modelKind?: AgentKind
  createdAt: number
  updatedAt: number
}

export interface RunPermissions {
  writeScope?: WriteScope
  sandbox: WriteScope | 'tool-policy'
  codexMode?: 'auto-review' | 'explicit' | 'resume'
  temporaryRoots: readonly string[] | null
  judgeRevision: number
}

// Frozen rows survive TTL cleanup and stale scheduler tokens. Only explicit
// host repair after inspection can restore an ordinary expiry.
export const frozenExpiry = Number.MAX_SAFE_INTEGER

export interface PathLease {
  token: string
  repo: string
  ticketId: string
  runId: string | null
  path: string
  acquiredAt: number
  renewedAt: number
  expiresAt: number
}

export interface ExecutionRun extends ExecutionConfig {
  runId: string
  ticketId: string
  generation: number
  kind: AgentKind
  externalId: string | null
  hostId: string
  pid: number | null
  pidStart: string | null
  startedAt: number | null
  finishedAt: number | null
  outcome: string | null
  reason: string | null
  promptVersion: string | null
  promptFragments: string[] | null
  packageVersion: string | null
  promptRevision: number | null
  overrides: PromptMetadata['overrides'] | null
  progressSummary: string | null
  dsTurn: DsTurn | null
}

export interface PendingAttention {
  attentionId: string
  question: string
  options?: string[]
}

export type AnswerResult =
  | { status: 200; result: { ticketId: string; attentionId: string; requestId: string; generation: number }; queued?: Ticket }
  | { status: 404 | 409 }

export function reviewMetadata(row: { verdict: unknown; degraded: unknown; models: unknown }) {
  const models: ReviewModels | null = row.models ? JSON.parse(String(row.models)) : null
  const degraded = !!row.degraded
  // Pre-v13 records have no attested pair. A historical verdict alone is never production acceptance.
  return { degraded, models, productionAccepted: row.verdict === 'passed' && !degraded && models?.crossFamily === true }
}

export type ContinuationResult =
  | { status: 200; result: { ticketId: string; requestId: string; generation: number } & Partial<ReturnType<typeof reviewMetadata>>; queued?: Ticket }
  | { status: 404 | 409; currentGeneration?: number; code?: string; error?: string }

export interface TicketInput {
  kind: 'retry' | 'input'
  text: string
  executor: AgentKind
  attemptsBefore: number
}

export type StoredReport = Report & { legacy?: true }
export type RunIdentity = Pick<ExecutionRun, 'runId' | 'generation'>
export type EvidenceKey = RunIdentity & { ticketId: string; head: string }
export type ReportView = { reportId: string; report: StoredReport; runId: string | null; generation: number | null }

export interface AuditEntry {
  actor: string
  action: string
  revision?: number | 'unknown'
  detail: string
  createdAt: number
}

export interface Fallback {
  from: AgentKind
  to: AgentKind
  code: string
  category?: FailureCategory
}

export interface TeamBinding {
  teamId: string
  taskKey: string
  requestId: string
  planDigest: string
  approval?: ApprovalReceipt
  gated?: true
  retryAllowed?: true
  previous?: { ticketId: string; runId: string; generation: number; reportId: string; reason: 'transient' | 'rework';
    reviewRequestId?: string; evidenceDigest?: string | null }
  baseCommit?: string
  upstream?: { taskKey: string; ticketId: string; baseCommit: string; fingerprint: string }[]
}

export type NewTicket = Pick<Ticket, 'id' | 'title' | 'brief' | 'context' | 'kind' | 'repo' | 'cwd' | 'branch' |
  'writeScope' | 'initiatorSession' | 'policyRevision' | keyof ModelOptions> & { mode?: TicketMode }
export type TicketUpdate = Partial<Pick<Ticket, 'cwd' | 'branch' | 'state' | 'attempts' | 'externalId'>>
export type TicketFilter = Partial<Pick<Ticket, 'state' | 'kind' | 'repo'>>
export type RunCompletionState = Exclude<TicketState, 'queued' | 'running'>

export interface DeliveryInput {
  runKey: string
  ticketId: string
  sessionId: string
  text: string
  messageId: string
}

export interface ClaimedDelivery extends DeliveryInput {
  generation: number
  attempts: number
  lockedAt: number
}

export interface DeliveryStatus {
  runKey: string
  generation: number | null
  canRetry: boolean
  state: 'pending' | 'sending' | 'delivered' | 'dropped'
  attempts: number
  lastError: string | null
  nextAt: number
  createdAt: number
  deliveredAt: number | null
}

export type ResultReport = Report & { configurationBlocked?: boolean }
export type ResultDelivery = (ticket: Ticket, runKey: string, report: ResultReport) => DeliveryInput | undefined
