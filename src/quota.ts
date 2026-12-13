export type QuotaStatus = 'ok' | 'expired' | 'error' | 'unconfigured'
export type QuotaIssueCode = 'version_old' | 'version_unknown' | 'not_found' | 'timeout' | 'command_failed' |
  'output_invalid' | 'invalid_key' | 'request_failed'
export type QuotaState = { status: QuotaStatus; error?: QuotaIssueCode }
export type CodexWindow = { label: string; usedPercent: number; remainingPercent: number; resetsAt?: string }
export type AgyWindow = { group: string; window: string; remainingPercent: number; resetsAt?: string }
export type CodexQuota = QuotaState & { plan?: string; windows?: CodexWindow[]; credits?: string }
export type AgyQuota = QuotaState & { windows?: AgyWindow[] }
export type DeepSeekQuota = QuotaState & { balances?: { currency: string; total: string }[] }

export type FleetQuota = {
  codex: CodexQuota & { checkedAt: number }
  agy: AgyQuota & { checkedAt: number }
  ds: DeepSeekQuota & { checkedAt: number }
}
