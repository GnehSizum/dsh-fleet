import type { IsolationReceipt } from '../app/sandbox.ts'
import { redact } from '../app/redact.ts'
import type { Report, Usage } from '../reports/schema.ts'
import type { ToolCall } from '../permissions/policy.ts'
import type { FailureCategory } from './errors.ts'
import type { ModelOptions } from '../app/model-settings.ts'
import type { AgentKind } from '../contracts.ts'

export type TicketMode = 'plan' | 'implement'
export type WriteScope = 'read-only' | 'workspace-write'

export interface StartSpec extends ModelOptions {
  ticketId: string
  mode: TicketMode
  title?: string
  cwd: string
  prompt: string
  sandbox: WriteScope
  /** Ask Codex to auto-review its own approval requests; mutually exclusive with an explicit `-s` sandbox. */
  autoReview?: boolean
  timeoutMs: number
  /** Abort after this many ms without effective progress; 0/undefined disables the idle check. */
  idleTimeoutMs?: number
  signal: AbortSignal
  onEvent(event: AgentEvent): void
}

export type RunProbe = 'gone' | 'alive' | 'unknown'

export interface ProcessIdentity {
  pid: number
  pidStart: string
}

export interface DsTurn {
  promptId: string
  preset: string | null
  capability: 'native' | 'ptc' | 'insufficient' | 'unknown'
  ptcReason?: string
  endSeq?: number
}

export interface ProbeDetails {
  probe: RunProbe
  reason?: string
  endSeq?: number
}

export interface ProbeSpec {
  dsTurn?: DsTurn | null
  cwd: string
  hostId: string
  pid: number | null
  pidStart: string | null
  signal: AbortSignal
}

export interface AgentAdapter {
  readonly kind: AgentKind
  start(spec: StartSpec): Promise<RunHandle>
  probe?(spec: ProbeSpec, externalId: string | null): Promise<RunProbe | ProbeDetails>
  resume?(spec: StartSpec, externalId: string): Promise<RunHandle>
}

export interface RunHandle {
  readonly sandboxReceipt?: IsolationReceipt
  /** True only after CLI spawn or validated ACP initialize. A plan alone is insufficient. */
  readonly sandboxReady?: Promise<boolean>
  readonly externalId: string
  done: Promise<RunResult>
  cancel(reason: string): Promise<void>
}

export type RunError = {
  code: string
  message: string
  retryable: boolean
  category?: FailureCategory
  /** Bounded, redacted partial output captured when the process was stopped. */
  evidence?: string
  /** Set for a timeout only after the adapter has observed executor shutdown. */
  processStopped?: true
}

export type AgentEvent =
  | ({ type: 'spawned' } & ProcessIdentity)
  | { type: 'ds_turn'; turn: DsTurn }
  | { type: 'started'; externalId: string }
  | { type: 'model_fallback'; model: string | null }
  | { type: 'message'; text: string }
  | { type: 'progress'; report: Report }
  | { type: 'tool_call'; toolCall: ToolCall; status?: string }
  | { type: 'tool_call_update'; toolCallId: string; status?: string }
  | ({ type: 'usage' } & Usage)
  | ({ type: 'error'; usage?: Usage } & RunError)

export type RunResult =
  | { ok: true; finalText: string; report?: Report; usage?: Usage }
  | { ok: false; error: RunError; usage?: Usage }

export function failure(code: string, message: string, category?: FailureCategory): RunResult & { ok: false } {
  return { ok: false, error: { code, message: redact(message).slice(0, 4_000), retryable: false, ...(category && { category }) } }
}
