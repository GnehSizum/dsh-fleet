import { execFile } from 'node:child_process'
import { promisify, stripVTControlCharacters } from 'node:util'
import { executorUnavailable, queueBacklogMs, type AgentKind } from '../contracts.ts'
import { redact } from './redact.ts'
import type { AgyStatus } from './agy-availability.ts'

export interface ExecutorHealth extends Partial<Omit<AgyStatus, 'available' | 'reason'>> {
  available: boolean
  version?: string
  reason?: AgyStatus['reason'] | 'timeout' | 'probe_failed' | 'session_controller_missing'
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

const probeTimeoutMs = 2_000
const probeCacheMs = 60_000
const recentFailureMs = 10 * 60_000

type ProbeOptions = { timeout: number; killSignal: 'SIGKILL'; maxBuffer: number }
type RunVersion = (command: string, args: string[], options: ProbeOptions) => Promise<{ stdout: string }>

async function probeVersion(command: string, run: RunVersion): Promise<ExecutorHealth> {
  try {
    const { stdout } = await run(command, ['--version'], { timeout: probeTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 16_384 })
    const banner = stripVTControlCharacters(stdout).trim().split(/\r?\n/, 1)[0]
    const version = /^(?:(?:codex-cli|codex|dsh|grok(?: build)?) )?v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc)\.?\d+)?$/i.test(banner)
      ? banner : undefined
    return { available: true, ...(version && { version }) }
  } catch (error) {
    const { code, killed, signal } = (error ?? {}) as NodeJS.ErrnoException & { killed?: boolean; signal?: string }
    const reason = code === 'ENOENT' ? 'not_found' : killed && signal === 'SIGKILL' ? 'timeout' : 'probe_failed'
    return { available: false, reason }
  }
}

export function probeExecutors(run: RunVersion = promisify(execFile), now = Date.now, agyStatus: () => Promise<ExecutorHealth> =
  async () => ({ available: false, reason: 'disabled' })) {
  async function probe() {
    const [codex, agy, dsh, grok] = await Promise.all([
      probeVersion('codex', run),
      agyStatus(),
      probeVersion('dsh', run),
      probeVersion('grok', run),
    ])
    return { codex, agy, dsh, grok }
  }

  let cached: { result: Awaited<ReturnType<typeof probe>>; until: number } | undefined
  let pending: ReturnType<typeof probe> | undefined
  async function versions() {
    if (cached && now() < cached.until) return cached.result
    return pending ??= probe().then((result) => {
      cached = { result, until: now() + probeCacheMs }
      return result
    }).finally(() => { pending = undefined })
  }

  return async (hasSessionController: () => boolean): Promise<FleetHealth['executors']> => {
    const { codex, agy, dsh, grok } = await versions()
    const available = hasSessionController()
    return {
      codex, agy, grok,
      ds: {
        available,
        ...(dsh.version && { version: dsh.version }),
        ...(!available && { reason: 'session_controller_missing' }),
      },
    }
  }
}

// Older persisted failures may still contain unfiltered CLI diagnostics.
function healthText(text: string) {
  return /secret-tool|(?:^|[\s"'=])\/[\w.-]+\//i.test(text) ? '[REDACTED]' : redact(text)
}

export function assessHealth(
  checkedAt: number,
  executors: FleetHealth['executors'],
  circuit: FleetHealth['circuit'],
  { queued, oldestQueuedAt }: { queued: number; oldestQueuedAt: number | null },
  lastFailure?: FleetHealth['lastFailure'],
  deliveries: DeliveryHealth = { pendingDeliveries: 0, stuckDeliveries: 0, droppedDeliveries: 0 },
): FleetHealth {
  const oldestWaitMs = oldestQueuedAt === null ? null : Math.max(0, checkedAt - oldestQueuedAt)
  const degraded = Object.values(executors).some(executorUnavailable) ||
    Object.values(circuit).some(({ open }) => open) || (oldestWaitMs ?? 0) > queueBacklogMs ||
    deliveries.stuckDeliveries > 0 || deliveries.droppedDeliveries > 0
  return {
    status: degraded ? 'degraded' : 'ok', checkedAt, executors, circuit, queue: { queued, oldestWaitMs },
    ...deliveries,
    ...(lastFailure && checkedAt - lastFailure.at <= recentFailureMs && {
      lastFailure: { ...lastFailure, title: healthText(lastFailure.title), summary: healthText(lastFailure.summary) },
    }),
  }
}
