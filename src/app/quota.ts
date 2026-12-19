import type { AgentKind } from '../contracts.ts'

// An embedding may expose a fresh snapshot. Reading it must never start I/O or wait for a probe.
export type HostQuota = (kind: AgentKind) =>
  { status: 'ok'; remainingPercent: number } | { status: 'exhausted' | 'unavailable' }

export function quotaWarning(quota: HostQuota, kind: AgentKind, threshold: number): string | undefined {
  try {
    const snapshot = quota(kind)
    if (snapshot.status === 'exhausted') return `宿主报告 ${kind} 额度已用尽`
    if (snapshot.status !== 'ok') return
    const remaining = snapshot.remainingPercent
    if (Number.isFinite(remaining) && remaining >= 0 && remaining <= 100 && remaining < threshold) {
      return `宿主报告 ${kind} 剩余额度 ${remaining}%，低于提醒阈值 ${threshold}%`
    }
  } catch {
    // A failed adapter is unavailable, never evidence of low quota.
  }
}
