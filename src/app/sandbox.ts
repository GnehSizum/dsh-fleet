import { z } from 'zod'
import type { WriteScope } from '../executors/adapter.ts'

const rank = { host: 0, 'tool-policy': 1, 'os-enforced-fs': 2 } as const
type Tier = keyof typeof rank
type Runtime = 'codex' | 'grok' | 'agy'

// Approval, autoReview and tool policy govern decisions, never the isolation tier.
// Optional requirements are exact matches. Unknown capabilities cannot satisfy them.
export interface SandboxPolicy {
  fsMode: WriteScope
  requiredTier: Tier
  gitMetadataPolicy?: 'protected'
  tempDirPolicy?: 'private'
  // S1 vocabulary only. No production job offers restricted or proxy.
  // offline/none describe the Agy probe. oauth-copy remains readable by
  // the CLI in its private HOME and never authorizes credential forwarding.
  networkPolicy?: 'restricted' | 'offline' | 'unrestricted'
  credentialPolicy?: 'runtime-store' | 'oauth-copy' | 'proxy' | 'none'
  pathPolicy?: 'worktree' | 'empty'
  allowDegraded?: boolean
}

// Only persist known fields. A guard's --version output is an untrusted CLI banner.
const launchReceipt = z.object({
  runtime: z.enum(['codex', 'grok', 'agy']),
  enforcementLayer: z.enum(['native', 'outer-cage', 'tool-policy', 'host']),
  tier: z.enum(['host', 'tool-policy', 'os-enforced-fs']),
  capabilities: z.object({
    fsMode: z.enum(['read-only', 'workspace-write']),
    gitMetadataPolicy: z.enum(['protected', 'unverified']),
    tempDirPolicy: z.enum(['private', 'runtime']),
    // Legacy v1 records omit these dimensions. Do not infer them from today's defaults.
    networkPolicy: z.enum(['unverified', 'unrestricted', 'restricted', 'offline']).optional(),
    credentialPolicy: z.enum(['runtime-store', 'oauth-copy', 'proxy', 'none']).optional(),
    pathPolicy: z.enum(['runtime', 'tool-policy', 'worktree', 'empty']).optional(),
  }),
  degraded: z.boolean(),
  evidence: z.enum(['cli-args', 'acp-policy', 'bwrap-args']),
  version: z.string().max(64).regex(/^(?:(?:codex-cli|agy|grok) )?v?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.?\d+)?$/).optional().catch(undefined),
})

// A launch decision, never proof that a child started or the kernel enforced it.
export type IsolationReceipt = z.output<typeof launchReceipt>
export type SandboxCapabilities = IsolationReceipt['capabilities']

export const sandboxLaunchSchema = z.object({
  schemaVersion: z.literal(1), runId: z.string().min(1), receipt: launchReceipt,
})

type Offer = Omit<IsolationReceipt, 'runtime' | 'degraded'>

export interface RuntimeSandboxAdapter {
  runtime: Runtime
  probeNativeCapabilities(): Offer
  buildNativeSpawnSpec(): string[]
}

export interface OuterCageProvider {
  probeCapabilities(): Offer | undefined
  buildCageArgs(): string[]
}

export function planSandbox(policy: SandboxPolicy, adapter: RuntimeSandboxAdapter, outer?: OuterCageProvider) {
  // Only tier may be relaxed. Never substitute a writable launch for read-only.
  function fits({ tier, capabilities: caps }: Offer) {
    return Object.hasOwn(rank, policy.requiredTier) && Object.hasOwn(rank, tier) && caps.fsMode === policy.fsMode &&
      (policy.gitMetadataPolicy === undefined || caps.gitMetadataPolicy === policy.gitMetadataPolicy) &&
      (policy.tempDirPolicy === undefined || caps.tempDirPolicy === policy.tempDirPolicy) &&
      (policy.networkPolicy === undefined || caps.networkPolicy === policy.networkPolicy) &&
      (policy.credentialPolicy === undefined || caps.credentialPolicy === policy.credentialPolicy) &&
      (policy.pathPolicy === undefined || caps.pathPolicy === policy.pathPolicy)
  }
  const native = adapter.probeNativeCapabilities()
  let selected = fits(native) ? native : undefined
  let build = () => adapter.buildNativeSpawnSpec()
  if (outer && (!selected || rank[selected.tier] < rank[policy.requiredTier])) {
    const cage = outer.probeCapabilities()
    if (cage && fits(cage) && (!selected || rank[cage.tier] > rank[selected.tier])) {
      selected = cage
      build = () => outer.buildCageArgs()
    }
  }
  if (!selected) throw Error('Sandbox capabilities unavailable')
  const degraded = rank[selected.tier] < rank[policy.requiredTier]
  if (degraded && policy.allowDegraded !== true) throw Error('Insufficient sandbox tier')
  const receipt: IsolationReceipt = { runtime: adapter.runtime, ...selected, degraded }
  return { args: build(), receipt }
}

export const agySandbox: RuntimeSandboxAdapter = {
  runtime: 'agy',
  probeNativeCapabilities: () => ({
    tier: 'tool-policy', enforcementLayer: 'tool-policy', evidence: 'acp-policy',
    capabilities: {
      fsMode: 'workspace-write', gitMetadataPolicy: 'unverified', tempDirPolicy: 'runtime',
      networkPolicy: 'unverified', credentialPolicy: 'runtime-store', pathPolicy: 'tool-policy',
    },
  }),
  buildNativeSpawnSpec: () => ['acp'],
}

type CliLaunch = { runtime: 'grok' } | {
  runtime: 'codex'
  mode: 'resume' | 'auto-review' | 'explicit'
  version?: string
}

// Native capabilities describe the requested CLI profile, not an OS attestation.
export function cliProfile(fsMode: WriteScope) {
  return {
    tier: 'os-enforced-fs', enforcementLayer: 'native', evidence: 'cli-args',
    capabilities: {
      fsMode, gitMetadataPolicy: 'unverified', tempDirPolicy: 'runtime',
      networkPolicy: 'unverified', credentialPolicy: 'runtime-store', pathPolicy: 'runtime',
    },
  } as const
}

export function planCliSandbox(fsMode: WriteScope, launch: CliLaunch) {
  const adapter: RuntimeSandboxAdapter = {
    runtime: launch.runtime,
    probeNativeCapabilities: () => ({
      ...cliProfile(fsMode),
      ...(launch.runtime === 'codex' && launch.version && { version: launch.version }),
    }),
    buildNativeSpawnSpec() {
      if (launch.runtime === 'grok') return ['--sandbox', fsMode === 'read-only' ? 'read-only' : 'workspace']
      if (launch.mode === 'resume') return ['-c', `sandbox_mode="${fsMode}"`, '-c', 'approval_policy="never"']
      if (launch.mode === 'auto-review' && fsMode === 'workspace-write') return ['--approve-for-me']
      return ['-s', fsMode]
    },
  }
  if (process.platform !== 'linux') return { args: adapter.buildNativeSpawnSpec(), receipt: undefined }
  return planSandbox({ fsMode, requiredTier: 'os-enforced-fs' }, adapter)
}
