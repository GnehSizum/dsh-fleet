import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentKind } from '../contracts.ts'
import type { TicketMode } from '../executors/adapter.ts'
import type { FailureCategory } from '../executors/errors.ts'
import type { ExecutionConfig } from './model-settings.ts'
import type { Report } from '../reports/schema.ts'
import type { Fallback, TicketState } from '../store/db.ts'
import { redactedJson } from './redact.ts'
import type { PromptMetadata } from './prompt.ts'

export type TraceDetails =
  | { event: 'delegate' | 'queued' | 'started' | 'cancelled' | 'waiting' }
  | { event: 'timeout'; reason?: 'idle' | 'duration'; timeoutMs?: number }
  | { event: 'guard_violation'; rule: string; tool?: string }
  | { event: 'progress'; summary: string }
  | { event: 'resume_fallback'; message: string }
  | ({ event: 'launch' } & Partial<PromptMetadata & ExecutionConfig>)
  | ({ event: 'warning'; message: string } & Partial<Pick<ExecutionConfig, 'model' | 'modelSource'>>)
  | ({ event: 'model_reported' } & Pick<ExecutionConfig, 'model' | 'modelSource'>)
  | { event: 'stale_result'; phase: string }
  | { event: 'error'; code: string; runId: string | null; generation: number | null }
  | { event: 'tool'; name?: string; status?: string }
  | { event: 'retry'; delayMs: number; code: string; category?: FailureCategory }
  | { event: 'retry' | 'input'; generation: number }
  | ({ event: 'fallback'; message?: string } & Fallback)
  | ({ event: 'fallback_denied'; reason: string } & Fallback)
  | { event: 'report'; state: Report['state'] }
  | { event: 'finished'; state: TicketState }

export type TraceEntry = TraceDetails & { kind: AgentKind; mode?: TicketMode; attempt: number; runId?: string | null }
export type TraceEvent = TraceEntry & { at: number; ticketId: string }
const maxTraceLimit = 500
const traceBlockSize = 64 * 1024

export class TraceStore {
  private readonly dir: string

  constructor(stateDir: string) {
    this.dir = join(stateDir, 'traces')
  }

  private path(ticketId: string): string | undefined {
    if (/^[a-z0-9_-]{1,128}$/i.test(ticketId)) return join(this.dir, `${ticketId}.jsonl`)
  }

  append(ticketId: string, entry: TraceEntry): void {
    const path = this.path(ticketId)
    if (!path) throw new Error('Invalid trace ticket ID')
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const event: TraceEvent = { at: Date.now(), ticketId, ...entry }
    appendFileSync(path, `${redactedJson(event)}\n`, { mode: 0o600 })
  }

  read(ticketId: string, limit = 50): TraceEvent[] {
    const path = this.path(ticketId)
    limit = Math.min(Math.trunc(limit), maxTraceLimit)
    if (!path || !(limit > 0)) return []
    let fd: number
    try {
      fd = openSync(path, 'r')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }

    try {
      const events: TraceEvent[] = []
      const fragments: Buffer[] = []
      let atTail = true
      const readLine = () => {
        if (!fragments.length) return
        // Decode only once the whole line is available, including split UTF-8 characters.
        let line = (fragments.length === 1 ? fragments[0] : Buffer.concat(fragments.reverse())).toString('utf8')
        fragments.length = 0
        if (atTail) {
          line = line.trimEnd()
          if (!line) return
          atTail = false
        }
        try {
          events.push(JSON.parse(line) as TraceEvent)
        } catch (error) {
          // An interrupted append can leave a partial JSON line.
          if (!(error instanceof SyntaxError)) throw error
        }
      }

      let position = fstatSync(fd).size
      while (position > 0) {
        const block = Buffer.allocUnsafe(Math.min(traceBlockSize, position))
        position -= block.length
        let bytesRead = 0
        while (bytesRead < block.length) {
          const count = readSync(fd, block, bytesRead, block.length - bytesRead, position + bytesRead)
          if (!count) break
          bytesRead += count
        }
        for (let end = bytesRead; end > 0;) {
          const newline = block.lastIndexOf(0x0a, end - 1)
          if (newline + 1 < end) fragments.push(block.subarray(newline + 1, end))
          if (newline < 0) break
          readLine()
          if (events.length === limit) return events
          end = newline
        }
      }
      readLine()
      return events
    } finally {
      closeSync(fd)
    }
  }

  size(ticketId: string): number {
    const path = this.path(ticketId)
    return path ? statSync(path, { throwIfNoEntry: false })?.size ?? 0 : 0
  }
}
