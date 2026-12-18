import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { readdir, rm } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { FleetRuntime } from '../src/app/runtime.ts'
import { Config } from '../src/deployment.ts'
import { TicketStore } from '../src/store/db.ts'
import { TeamService } from '../src/team/service.ts'
import { tempDir } from './support.ts'

it('parses legacy profiles and limits team concurrency independently of the ticket scheduler', () => {
  const stateDir = '/unused'
  const legacy = Config({ stateDir, maxConcurrent: 6, schedule: { repoConcurrency: 3 } })
  expect(legacy.team).toEqual({ enabled: false, maxConcurrency: 2 })
  expect(legacy).toMatchObject({ maxConcurrent: 6, schedule: { repoConcurrency: 3 } })
  const store = new TicketStore(':memory:')
  try {
    expect(() => new TeamService(legacy, store)).toThrow(/disabled/)
  } finally { store.close() }
  expect(Config({ stateDir, team: { enabled: true } }).team).toEqual({ enabled: true, maxConcurrency: 2 })
  expect(Config({ stateDir, team: { maxConcurrency: 1 } }).team.enabled).toBe(false)
  for (const maxConcurrency of [0, 1.5, 3]) expect(() => Config({ stateDir, team: { maxConcurrency } })).toThrow()
})

it.each([undefined, false, true])('keeps the original tools and isolated single ticket path with team.enabled=%s', async enabled => {
  const stateDir = await tempDir('team-compat')
  const tools = new Map<string, ToolDefinition>()
  const agent = {
    id: 'root', session: { header: { id: 'root' } },
    ctx: { tools: { register(tool: ToolDefinition) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } } },
  }
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [agent] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
  } as unknown as Context
  try {
    const config = Config({ stateDir, ...(enabled !== undefined && { team: { enabled } }) })
    const runtime = new FleetRuntime(ctx, config)
    runtime.mount()
    runtime.control({ paused: true })
    expect(!!runtime.teams).toBe(!!enabled)
    expect([...tools.keys()].sort()).toEqual([
      'fleet_answer', 'fleet_cancel', 'fleet_collect', 'fleet_control', 'fleet_delegate',
      'fleet_evidence', 'fleet_review', 'fleet_status', 'fleet_trace', 'fleet_verify',
      ...(enabled ? ['fleet_team_start', 'fleet_team_report', 'fleet_wait'] : []),
    ].sort())
    const execution = { signal: new AbortController().signal } as ToolRunContext
    const response = await tools.get('fleet_delegate')!.execute({ kind: 'codex', repo: stateDir, brief: 'Read' }, execution)
    expect(response).toEqual({ ticketId: expect.any(String) })
    expect(await tools.get('fleet_status')!.execute(response, execution)).toMatchObject({
      tickets: [{ state: 'queued', id: (response as { ticketId: string }).ticketId, mode: 'implement' }],
    })
    if (enabled) expect(await runtime.teams!.listTeams()).toEqual([])
    expect(await readdir(stateDir)).not.toContain('teams')
  } finally {
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})
