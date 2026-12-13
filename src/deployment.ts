import Schema from '@deepseek-ai/schemastery'
import type { AgentKind } from './executors/adapter.ts'
import { unavailablePolicies } from './judge-settings.ts'
import { reasoningEfforts } from './model-settings.ts'

export const defaultPools = { codex: 2, agy: 2, ds: 2 }
// Apply executor defaults at runtime so an omitted model stays distinguishable from a configured one.
export const builtInModels = { codex: null, agy: 'gemini-4-neon-high', ds: 'deepseek-flash' } as const

// Suggestions shown when no configured or recorded model exists for an executor.
export const fallbackModels: Record<AgentKind, readonly string[]> = {
  codex: ['gpt-6.2-sol', 'gpt-6.2-astra'], agy: ['gemini-4-neon-high'], ds: ['deepseek-flash'],
}

const codex = Schema.object({
  model: Schema.string().min(1),
  effort: Schema.union(reasoningEfforts).default('medium'),
  sandbox: Schema.union(['read-only', 'workspace-write'] as const).default('workspace-write'),
  // Codex auto-review pins a workspace-write sandbox and cannot be combined with read-only.
  autoReview: Schema.boolean().default(true),
})

const agy = Schema.object({
  model: Schema.string().min(1),
  timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(900_000),
})

const ds = Schema.object({
  provider: Schema.string().min(1).default('deepseek-account'),
  model: Schema.string().min(1),
  reasoningEffort: Schema.union(reasoningEfforts).default('high'),
})

export const Config = Schema.object({
  stateDir: Schema.string().required().pattern(/^\//),
  maxConcurrent: Schema.natural().min(1).default(4),
  schedule: Schema.object({
    repoConcurrency: Schema.natural().default(0),
  }).default({}),
  pools: Schema.object({
    codex: Schema.natural().min(1).default(defaultPools.codex),
    agy: Schema.natural().min(1).default(defaultPools.agy),
    ds: Schema.natural().min(1).default(defaultPools.ds),
  }).default({}),
  timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(1_800_000),
  baseRef: Schema.string().min(1).default('HEAD'),
  budget: Schema.object({
    maxTicketTokens: Schema.natural().default(0),
    lowQuotaPercent: Schema.natural().max(100).default(10),
    pauseOnLowQuota: Schema.boolean().default(false),
  }).default({}),
  fallback: Schema.object({
    enabled: Schema.boolean().default(true),
    from: Schema.union(['codex'] as const).default('codex'),
    to: Schema.union(['agy'] as const).default('agy'),
  }).default({}),
  deliver: Schema.object({
    mode: Schema.union(['status', 'summary', 'panel'] as const).default('status'),
    enabled: Schema.boolean().default(true),
  }).default({}),
  codex: codex.default({}),
  agy: agy.default({}),
  ds: ds.default({}),
  judge: Schema.object({
    enabled: Schema.boolean().default(true),
    provider: Schema.string().min(1).default('deepseek-account'),
    model: Schema.string().min(1).default('deepseek-flash'),
    timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(3_000),
    cacheTtlMs: Schema.natural().default(600_000),
    onUnavailable: Schema.union(unavailablePolicies).default('deny'),
    l3: Schema.object({
      enabled: Schema.boolean().default(true),
      timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(15_000),
    }).default({}),
  }).default({}),
})

export type DeploymentConfig = ReturnType<typeof Config>
