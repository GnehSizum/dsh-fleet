import { homedir } from 'node:os'
import { join } from 'node:path'
import type { WriteScope } from '../executors/adapter.ts'
import { resolveExecutable } from '../executors/guard.ts'
import { bwrapPreflight, bwrapProfile } from './linux-bwrap.ts'
import { agySandbox, cliProfile } from './sandbox.ts'

interface Settings {
  codex: WriteScope
  agyEnabled: boolean
  agyCaged: boolean
  sessionController: boolean
}

// Deployment defaults for implement tickets. Do not run a CLI, consult a
// credential store or turn a successful preflight into execution evidence.
export async function sandboxStatus(settings: Settings, preflight = bwrapPreflight) {
  const { agyEnabled, agyCaged } = settings
  const [bwrap, codex, grok, agy] = await Promise.all([
    preflight(), resolveExecutable('codex'), resolveExecutable('grok'),
    agyEnabled && resolveExecutable('agy', agyCaged ? { PATH: join(homedir(), '.local/bin') } : undefined),
  ])

  function native(fsMode: WriteScope, executable?: string) {
    const { tier, enforcementLayer, capabilities } = cliProfile(fsMode)
    return {
      enforcementLayer, tier: process.platform === 'linux' ? tier : null, capabilities, degraded: false,
      available: !!executable, reason: executable ? null : 'not_found',
    }
  }

  const { tier, enforcementLayer, capabilities } = agyCaged ? bwrapProfile('worktree') : agySandbox.probeNativeCapabilities()
  const reason = !agyEnabled ? 'disabled' : agyCaged && !bwrap.available ? bwrap.reason : !agy ? 'not_found' : null
  return {
    scope: 'implement-defaults', bwrap,
    executors: {
      codex: native(settings.codex, codex),
      grok: native('workspace-write', grok),
      agy: { tier, enforcementLayer, capabilities, degraded: false, available: reason === null, reason },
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
