import type { AgentKind } from './executors/adapter.ts'

export const queueBacklogMs = 5 * 60_000

export interface ExecutorHealth {
  available: boolean
  version?: string
  reason?: 'not_found' | 'timeout' | 'probe_failed' | 'session_controller_missing'
}

export interface DeliveryHealth {
  pendingDeliveries: number
  stuckDeliveries: number
  droppedDeliveries: number
}

export interface FleetHealth extends Partial<DeliveryHealth> {
  status: 'ok' | 'degraded'
  checkedAt: number
  executors: Record<AgentKind, ExecutorHealth>
  circuit: Record<AgentKind, { open: boolean; until?: number }>
  queue: { queued: number; oldestWaitMs: number | null }
  lastFailure?: { ticketId: string; title: string; summary: string; at: number }
}
