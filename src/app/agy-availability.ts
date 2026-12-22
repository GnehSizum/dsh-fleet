import { closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { DeploymentConfig } from '../deployment.ts'
import { executable, hasCageRuntime, openPrivateFile } from './agy-cage.ts'
import { bwrapIssue, bwrapPreflight, startupBwrapIssue } from './linux-bwrap.ts'

type Config = Partial<Pick<DeploymentConfig['agy'], 'enabled' | 'isolation'>>
type Preflight = Awaited<ReturnType<typeof bwrapPreflight>>
type Issue = Extract<Preflight, { available: false }>['reason'] | 'not_found' | 'missing_runtime_dependency'

// Check metadata only. Reuse the launcher's ownership, mode and alias checks.
// Neither a version banner nor a working secret-tool proves a login.
export function agyIssue(caged: boolean, preflight?: Preflight): Issue | undefined {
  if (!caged) {
    return (process.env.PATH ?? '').split(delimiter).some(dir => dir && executable(join(dir, 'agy')))
      ? undefined : 'not_found'
  }
  const issue = preflight ? preflight.reason : bwrapIssue()
  if (issue) return issue
  try {
    const path = join(homedir(), '.local/bin/agy')
    if (!executable(path)) return 'not_found'
    closeSync(openPrivateFile(path, true))
  } catch {
    return 'not_found'
  }
  if (!hasCageRuntime()) return 'missing_runtime_dependency'
  if (!preflight) return startupBwrapIssue()
}

export function resolveAgy(config: Config, check = agyIssue) {
  const activation = config.enabled === undefined ? 'auto' : config.enabled === true ? 'explicit' : 'disabled'
  const isolation = config.isolation === 'tool-policy' ? 'tool-policy' : 'bwrap'
  const issue = activation === 'disabled' ? 'disabled'
    : activation === 'auto' && isolation === 'tool-policy' ? 'unconfigured'
    : check(isolation === 'bwrap')
  return {
    activation, isolation, defaultIsolation: config.isolation === undefined, enabled: !issue,
    available: false, reason: issue ?? 'auth_probe_unavailable',
  } as const
}

export type AgyStatus = ReturnType<typeof resolveAgy>

// Registration is fixed until reload. Refresh diagnostics without enabling a
// previously rejected adapter or ever consulting the personal credential store.
export async function currentAgy(status: AgyStatus, preflight?: Preflight): Promise<AgyStatus> {
  if (!status.enabled) return status
  const caged = status.isolation === 'bwrap'
  const issue = agyIssue(caged, preflight ?? (caged ? await bwrapPreflight() : undefined))
  return issue ? { ...status, reason: issue } : status
}
