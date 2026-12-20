import { approvalFile, fileHash } from '../src/team/approval.ts'
import { planDigest, templateSchema } from '../src/team/plan.ts'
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
  expect(legacy.budget).toMatchObject({ maxTicketTokens: 0, pauseOnLowQuota: false })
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
      'fleet_evidence', 'fleet_evidence_file', 'fleet_pending', 'fleet_review', 'fleet_status', 'fleet_trace', 'fleet_verify',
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

it('preserves canonical v2 approval bytes and frozen plan digest', () => {
  const template = { teamId: 'old', repo: '/repo', maxConcurrency: 1, totalBudgetTokens: 100,
    tasks: [{ taskKey: 'a', title: 'A', brief: 'work', ownedPaths: ['a'], executor: 'codex',
      dependsOn: [], budgetTokens: 50, effort: 'medium', model: 'gpt-5' }] }
  const paths = [{ leasePaths: ['a'], resolvedPaths: ['a'] }]
  const record = approvalFile.parse({ template, paths, initiatorSession: 'root', baseCommit: 'a'.repeat(40),
    approvalId: '11111111-1111-4111-8111-111111111111', approvedBy: 'host', reason: 'trial', approvedAt: 1, expiresAt: 2 })
  const hash = fileHash(Buffer.from(JSON.stringify(record) + '\n'))
  const { initiatorSession, baseCommit, template: parsed, paths: frozen, ...metadata } = record
  const plan = { ...parsed, initiatorSession, baseCommit, approval: { ...metadata, fileHash: hash },
    tasks: [{ ...parsed.tasks[0], ...frozen[0], context: { ownedPaths: ['a'] } }] }
  expect(hash).toBe('e6ddc7d9d671232ea8ae534a1b3dbedb7bf06125f96040ef65be8aefb84877aa')
  expect(planDigest(plan)).toBe('63a37e3cb8f7396c7183efcc01caae71d8f99213de4ee1424983a0edaf50dd2e')
  expect(planDigest({ ...plan, totalBudgetTokens: null })).not.toBe(planDigest(plan))
  expect(planDigest({ ...plan, tasks: [{ ...plan.tasks[0], budgetTokens: null }] })).not.toBe(planDigest(plan))
  for (const value of [undefined, 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(templateSchema.safeParse({ ...template, totalBudgetTokens: value }).success).toBe(false)
    expect(templateSchema.safeParse({ ...template, tasks: [{ ...template.tasks[0], budgetTokens: value }] }).success).toBe(false)
  }
})
