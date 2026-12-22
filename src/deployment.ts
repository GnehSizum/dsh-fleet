import Schema from '@deepseek-ai/schemastery'
import { grokEfforts, reasoningEfforts } from './contracts.ts'

export const defaultLowQuotaPercent = 10
export const defaultEvidenceLimits = { maxPatchBytes: 64 * 1024, maxReadBytes: 8 * 1024 * 1024, maxSnapshotBytes: 128 * 1024 * 1024 } as const
export const defaultPools = { codex: 2, agy: 2, ds: 2, grok: 2 }
// Apply executor defaults at runtime so an omitted model stays distinguishable from a configured one.
export const builtInModels = { codex: null, agy: 'gemini-4-neon-high', ds: 'deepseek-flash', grok: null } as const

// Older profiles may carry editor objects or other unused prompt fields.
const section = Schema.transform(Schema.any<unknown>(), value =>
  typeof value === 'string' && value.trim() && value.length <= 4_000 ? value : undefined)
const prompt = Schema.union([
  Schema.object({ boundary: section, verification: section, teamNotes: section }),
  Schema.transform(Schema.any<unknown>(), () => undefined),
])

const allowedCommands = [
  'pnpm test', 'pnpm check', 'npm test', 'npm check', 'yarn test', 'yarn check', 'bun test', 'bun check',
  'pnpm run test', 'pnpm run check', 'npm run test', 'npm run check', 'yarn run test', 'yarn run check',
  'bun run test', 'bun run check', 'pytest', 'go test', 'go test ./...', 'cargo test', 'make test',
]

const codex = Schema.object({
  model: Schema.string().min(1),
  effort: Schema.union(reasoningEfforts).default('medium'),
  sandbox: Schema.union(['read-only', 'workspace-write'] as const).default('workspace-write'),
  // Codex auto-review pins a workspace-write sandbox and cannot be combined with read-only.
  autoReview: Schema.boolean().default(true),
})

export const agyDisabled = { status: 400, code: 'agy_disabled', error: 'Agy 已禁用，请在部署配置中设置 agy.enabled: true' } as const

const agy = Schema.object({
  // Keep omitted fields out of serialized legacy profiles and the frozen evaluation protocol.
  enabled: Schema.boolean(),
  isolation: Schema.union(['bwrap', 'tool-policy'] as const),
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
  team: Schema.object({
    enabled: Schema.boolean().default(false),
    maxConcurrency: Schema.natural().min(1).max(2).default(2),
    // A bare array would add an implicit [] to legacy profiles.
    approvalHashes: Schema.union([Schema.array(Schema.string().pattern(/^[0-9a-f]{64}$/))]),
  }).default({}),
  pools: Schema.object({
    codex: Schema.natural().min(1).default(defaultPools.codex),
    agy: Schema.natural().min(1).default(defaultPools.agy),
    grok: Schema.natural().min(1),
    ds: Schema.natural().min(1).default(defaultPools.ds),
  }).default({}),
  timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(1_800_000),
  // Preferred total duration limit; timeoutMs remains a legacy alias.
  maxDurationMs: Schema.natural().min(1).max(2_147_483_647),
  idleTimeoutMs: Schema.natural().min(1).max(2_147_483_647).default(600_000),
  baseRef: Schema.string().min(1).default('HEAD'),
  review: Schema.object({
    backend: Schema.union(['dsh', 'codex', 'agy', 'auto'] as const),
    // A bare object would materialize {} in legacy protocol hashes.
    codex: Schema.union([Schema.object({
      model: Schema.string().min(1).required(),
      effort: Schema.union(reasoningEfforts),
    })]),
    enabled: Schema.boolean().default(true),
    requireCrossFamily: Schema.boolean().default(true),
    degradationReason: Schema.string().max(500),
    degradationScope: Schema.string().max(500),
    agentPreset: Schema.string().pattern(/^\S+$/).default('minimal'),
    timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(180_000),
    maxReworks: Schema.natural().max(2).default(2),
  }).default({}),
  verification: Schema.object({
    enabled: Schema.boolean().default(true),
    // Resolve the default at execution time to preserve frozen deployment hashes.
    isolation: Schema.union(['bwrap', 'host'] as const),
    allowedCommands: Schema.array(Schema.string().min(1)).default(allowedCommands),
    timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(300_000),
    maxOutputBytes: Schema.natural().min(1).default(65_536),
    maxCommands: Schema.natural().min(1).max(5).default(5),
  }).default({}),
  // Omitted evidence fields resolve at runtime so legacy Config serialization and frozen protocol hashes stay unchanged.
  evidence: Schema.transform(Schema.object({
    maxPatchBytes: Schema.natural().min(1024),
    maxReadBytes: Schema.natural().min(1024),
    maxSnapshotBytes: Schema.natural().min(1024),
  }), value => Object.keys(value ?? {}).length ? value : undefined),
  budget: Schema.object({
    maxTicketTokens: Schema.natural().default(0),
    lowQuotaPercent: Schema.natural().max(100).default(defaultLowQuotaPercent),
    pauseOnLowQuota: Schema.boolean().default(false),
  }).default({}),
  fallback: Schema.object({
    enabled: Schema.boolean().default(false),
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
  // Resolve both Grok defaults at runtime to preserve serialized legacy profiles.
  grok: Schema.union([Schema.object({
    model: Schema.string().min(1),
    effort: Schema.union(grokEfforts),
  })]),
  prompt,
  judge: Schema.object({
    enabled: Schema.boolean().default(true),
    provider: Schema.string().min(1).default('deepseek-account'),
    model: Schema.string().min(1).default('deepseek-flash'),
    timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(3_000),
    cacheTtlMs: Schema.natural().default(600_000),
    onUnavailable: Schema.transform(Schema.union(['deny', 'escalate', 'allow'] as const),
      policy => policy === 'allow' ? 'deny' : policy).default('deny'),
    l3: Schema.object({
      // Omitted routes inherit the effective L2 settings without changing legacy profile hashes.
      provider: Schema.string().min(1),
      model: Schema.string().min(1),
      enabled: Schema.boolean().default(true),
      timeoutMs: Schema.natural().min(1).max(2_147_483_647).default(15_000),
    }).default({}),
  }).default({}),
})

export type DeploymentConfig = ReturnType<typeof Config>

export function evidenceLimits(config: Pick<DeploymentConfig, 'evidence'>) {
  return {
    maxPatchBytes: config.evidence?.maxPatchBytes ?? defaultEvidenceLimits.maxPatchBytes,
    maxReadBytes: config.evidence?.maxReadBytes ?? defaultEvidenceLimits.maxReadBytes,
    maxSnapshotBytes: config.evidence?.maxSnapshotBytes ?? defaultEvidenceLimits.maxSnapshotBytes,
  }
}
