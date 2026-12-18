import type { AgentKind } from '../contracts.ts'

// An embedding may expose a fresh snapshot. Reading it must never start I/O or wait for a probe.
export type HostQuota = (kind: AgentKind) =>
  { status: 'ok'; remainingPercent: number } | { status: 'exhausted' | 'unavailable' }

export function quotaWarning(quota: HostQuota, kind: AgentKind, threshold: number): string | undefined {
  try {
    const snapshot = quota(kind)
    if (snapshot.status === 'exhausted') return `${kind} 额度已用尽`
    if (snapshot.status !== 'ok') return
    const remaining = snapshot.remainingPercent
    if (Number.isFinite(remaining) && remaining >= 0 && remaining <= 100 && remaining < threshold) {
      return `${kind} 剩余额度 ${remaining}%，低于 ${threshold}%`
    }
  } catch {
    // A failed adapter is unavailable, never evidence of low quota.
  }
}
