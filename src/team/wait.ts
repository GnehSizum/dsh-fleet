import { z } from 'zod'
import type { Changes } from '../changes.ts'
import { taskSpecSchema, teamIdSchema } from './plan.ts'
import { isTerminal, summarizeTeam, type Team } from './state.ts'

export const waitSchema = z.strictObject({
  ticketId: z.string().min(1).max(128).refine(value => value.trim() === value).optional(),
  teamId: teamIdSchema.optional(),
  taskKey: taskSpecSchema.shape.taskKey.optional(),
  timeoutMs: z.int().min(1).max(300_000).default(30_000),
}).refine(({ ticketId, teamId, taskKey }) => ticketId ? !teamId && !taskKey : !!teamId)

export type WaitRequest = z.output<typeof waitSchema>

export function teamSnapshot(team: Team, taskKey?: string) {
  const task = taskKey && team.tasks.find(t => t.taskKey === taskKey)
  if (taskKey && !task) return { status: 404, code: 'task_not_found' }
  const state = task ? task.state : team.state
  if (!isTerminal(state) && state !== 'waiting' && (task || !team.tasks.some(t => t.waitReason))) return
  return {
    status: 200, teamId: team.teamId, teamState: team.state, ...(taskKey && { taskKey }), state, summary: summarizeTeam(team),
    tasks: (task ? [task] : team.tasks).map(({ taskKey, state, waitReason, attempts }) => ({
      taskKey, state, waitReason: waitReason ?? null, attempts: attempts.map(({ initial, ...summary }) => summary),
    })),
  }
}

export function waitForChange(changes: Changes, id: string, timeoutMs: number, signal: AbortSignal,
  read: () => object | undefined | Promise<object | undefined>) {
  signal.throwIfAborted()
  const { promise, resolve, reject } = Promise.withResolvers<object>()
  let reading = false
  let dirty = false
  let closed = false
  // Subscribe before the first read. Coalesce notifications during
  // asynchronous reads and recheck if a commit raced the snapshot.
  async function check() {
    dirty = true
    if (reading || closed) return
    reading = true
    try {
      while (dirty && !closed) {
        dirty = false
        const snapshot = read()
        const result = snapshot instanceof Promise ? await snapshot : snapshot
        if (result && !dirty) {
          closed = true
          resolve(result)
        }
      }
    } catch (error) {
      reject(error)
    } finally {
      reading = false
    }
  }
  const unsubscribe = changes.subscribe(id, check)
  const abort = () => reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => resolve({ status: 408, code: 'wait_timeout' }), timeoutMs)
  void check()
  return promise.finally(() => {
    closed = true
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    unsubscribe()
  })
}
