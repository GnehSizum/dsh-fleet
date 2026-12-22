import { accessSync, closeSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { DeploymentConfig } from '../deployment.ts'
import { openPrivateFile } from './agy-cage.ts'
import { secretTool } from './agy-oauth.ts'
import { bwrapIssue, bwrapPreflight, cageRuntime, startupBwrapIssue } from './linux-bwrap.ts'

type Config = Partial<Pick<DeploymentConfig['agy'], 'enabled' | 'isolation'>>
type Preflight = Awaited<ReturnType<typeof bwrapPreflight>>
type Issue = Extract<Preflight, { available: false }>['reason'] | 'not_found' | 'missing_runtime_dependency'

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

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
  try {
    if (!executable(secretTool) || !executable('/bin/sh')) return 'missing_runtime_dependency'
    for (const path of cageRuntime) {
      accessSync(path, constants.R_OK)
      if (!statSync(path).isFile()) return 'missing_runtime_dependency'
    }
    accessSync('/tmp', constants.W_OK | constants.X_OK)
  } catch {
    return 'missing_runtime_dependency'
  }
  if (!preflight) return startupBwrapIssue()
}

export function resolveAgy(config: Config, check = agyIssue) {
  const activation = config.enabled === undefined ? 'auto' : config.enabled ? 'explicit' : 'disabled'
  const isolation = config.isolation ?? 'bwrap'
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
