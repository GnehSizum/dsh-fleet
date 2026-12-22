import { currentAgy, type AgyStatus } from './agy-availability.ts'
import type { WriteScope } from '../executors/adapter.ts'
import { resolveExecutable } from '../executors/guard.ts'
import { bwrapPreflight, bwrapProfile } from './linux-bwrap.ts'
import { agySandbox, cliProfile } from './sandbox.ts'

interface Settings {
  codex: WriteScope
  agy: AgyStatus
  sessionController: boolean
}

// Deployment defaults for implement tickets. Do not run a CLI, consult a
// credential store or turn a successful preflight into execution evidence.
export async function sandboxStatus(settings: Settings, preflight = bwrapPreflight) {
  const [bwrap, codex, grok] = await Promise.all([
    preflight(), resolveExecutable('codex'), resolveExecutable('grok'),
  ])
  const agy = await currentAgy(settings.agy, bwrap)

  function native(fsMode: WriteScope, executable?: string) {
    const { tier, enforcementLayer, capabilities } = cliProfile(fsMode)
    return {
      enforcementLayer, tier: process.platform === 'linux' ? tier : null, capabilities, degraded: false,
      available: !!executable, reason: executable ? null : 'not_found',
    }
  }

  const { tier, enforcementLayer, capabilities } = agy.isolation === 'bwrap' ? bwrapProfile('worktree') : agySandbox.probeNativeCapabilities()
  return {
    scope: 'implement-defaults', bwrap,
    executors: {
      codex: native(settings.codex, codex),
      grok: native('workspace-write', grok),
      agy: { tier, enforcementLayer, capabilities, degraded: false, ...agy },
      ds: {
        tier: 'tool-policy', enforcementLayer: 'tool-policy', degraded: false,
        available: settings.sessionController, reason: settings.sessionController ? null : 'session_controller_missing',
        capabilities: {
          fsMode: 'workspace-write', gitMetadataPolicy: 'unverified', tempDirPolicy: 'runtime',
          networkPolicy: 'unverified', credentialPolicy: 'runtime-store', pathPolicy: 'tool-policy',
        },
      },
    },
  } as const
}
