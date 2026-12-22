import { z } from 'zod'
import type { TicketState } from '../store/db.ts'

const limitSchema = z.int().min(1)
const poolsSchema = z.strictObject({ codex: limitSchema, agy: limitSchema, ds: limitSchema, grok: limitSchema.optional() })

export const savedControlSchema = z.strictObject({
  paused: z.boolean(),
  maxConcurrent: limitSchema,
  pools: poolsSchema,
})

export const controlUpdateSchema = savedControlSchema.extend({ pools: poolsSchema.partial() }).partial()

export type FleetControlUpdate = z.output<typeof controlUpdateSchema>
export type FleetLimits = { maxConcurrent: number; pools: Required<z.output<typeof poolsSchema>> }

export function ticketAction(state: TicketState, { pending, canRecheck, busy, canCancel }: {
  pending: boolean; canRecheck: boolean; busy: boolean; canCancel: boolean
}) {
  if (state === 'queued' || state === 'running') {
    return { kind: 'cancel', disabledReason: canCancel ? null : 'cancelUnavailable' } as const
  }
  if (state === 'blocked' && !pending) {
    return { kind: 'recheck', disabledReason: canRecheck ? null : 'noRecoveryRun' } as const
  }
  if (state === 'cancelled' || state === 'done') return null
  const kind = state === 'blocked' ? 'answer' : state === 'failed' ? 'retry' : 'input'
  return { kind, disabledReason: busy ? 'worktreeBusy' : null } as const
}
