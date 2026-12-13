import type { ExternalRuns } from '../app/external-runs.ts'
import type { FleetRuntime } from '../app/runtime.ts'

export type ClusterTicket = ReturnType<FleetRuntime['status']>['tickets'][number]

export function clusterVisibility(ticketCount: number, external: ExternalRuns | undefined, error: boolean) {
  const unavailable = error || external?.state === 'unavailable'
  const showExternal = !unavailable && external?.state === 'ok' && external.count > 0
  return { visible: ticketCount > 0 || showExternal || unavailable, showExternal, unavailable }
}

export function clusterStatus({ state, stage }: Pick<ClusterTicket, 'state' | 'stage'>) {
  return stage === 'attention' ? 'attention' : state
}

export function historicalReport({ generation, state }: Pick<ClusterTicket, 'generation' | 'state'>,
  report: { generation: number | null } | null) {
  return !!report && (state === 'queued' || state === 'running' || (report.generation ?? 0) !== generation)
}

export function clusterHue(id: string) {
  let hash = 2166136261
  for (const character of id) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619)
  return (hash >>> 0) % 360
}

export function clusterConfig(config: { model?: string | null; effort?: string | null } | undefined, inherited: string) {
  const model = config?.model?.trim()
  const effort = config?.effort?.trim()
  return model || effort ? `${model || inherited} · ${effort || inherited}` : inherited
}

export function clusterElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  if (seconds >= 3_600) return Math.floor(seconds / 3_600) + 'h'
  if (seconds >= 60) return Math.floor(seconds / 60) + 'm'
  return seconds + 's'
}
