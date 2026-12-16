import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { JudgeRequest } from '../src/app/judge.ts'
import { Reviewer, reviewerSessionId, reviewerSessionIdFor } from '../src/app/reviewer.ts'
import { Config, type DeploymentConfig } from '../src/deployment.ts'
import { tempDir } from './support.ts'

const request: JudgeRequest = { ticketId: 'task', tool: 'bash', cwd: '/work/task/sub', command: 'python3 -c "print(9)"' }
const worktree = '/work/task'
const notFound = { error: { code: 'session/not-found' } }
const allow = { decision: 'allow', reason: 'Prints a number' }
let stateDir: string

beforeEach(async () => { stateDir = await tempDir('l3') })
afterEach(async () => {
  vi.useRealTimers()
  await rm(stateDir, { recursive: true, force: true })
})

function fixture(overrides: Partial<DeploymentConfig['judge']['l3']> = {}) {
  type Followup = Parameters<Agent['followup']>[0]
  const cwd = join(stateDir, 'review')
  type Text = { type: 'text'; text: string }
  type HostMessage = { role: 'user'; source: { kind: 'time-context' }; content: Text[] }
  type Reply = { role: 'assistant'; content: Text[] }
  const messages: (Followup | HostMessage | Reply)[] = []
  let output = JSON.stringify(allow)
  const agent = {
    id: reviewerSessionId, status: 'idle',
    ctx: { tools: { restrict: vi.fn() }, on: vi.fn() },
    session: { header: { cwd }, deriveMessages: () => messages },
    followup: vi.fn((message: Followup) => {
      messages.push(message)
      messages.push({ role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Host reminder' }] })
      if (output) messages.push({ role: 'assistant', content: [{ type: 'text', text: output }] })
    }),
    whenIdle: vi.fn(async () => {}),
    cancel: vi.fn(),
  }
  const controller = {
    resolveAgent: vi.fn(async (): Promise<typeof notFound | { agent: typeof agent }> => ({ agent })),
    create: vi.fn(async () => ({ sessionId: reviewerSessionId })),
  }
  const archivedSessionIds: string[] = []
  const registry = {
    archivedSessionIds,
    archiveSession: vi.fn(async (id: string) => { archivedSessionIds.push(id) }),
    unarchiveSession: vi.fn(async () => { archivedSessionIds.pop() }),
  }
  const services = { sessionController: controller, workspaceRegistry: registry }
  const get = vi.fn<(name: keyof typeof services) => typeof services[keyof typeof services] | undefined>(name => services[name])
  const ctx = { get, logger: { warn: vi.fn() } } as unknown as Context
  const audit = vi.fn()
  const reviewer = new Reviewer(ctx, stateDir, Config({ stateDir, judge: { l3: overrides } }).judge.l3, audit)
  return { reviewer, audit, agent, controller, registry, cwd, get, setOutput: (text: string) => { output = text } }
}

it.each(['allow', 'deny'] as const)('creates the restricted session and audits its %s verdict after archiving', async (decision) => {
  const { reviewer, audit, agent, controller, registry, cwd, setOutput } = fixture()
  const verdict = { decision, reason: 'Reviewed the command' }
  setOutput(JSON.stringify(verdict))
  controller.resolveAgent.mockResolvedValueOnce(notFound)

  await expect(reviewer.review({ ...request, revision: 12 }, worktree)).resolves.toEqual(verdict)
  expect((await stat(cwd)).isDirectory()).toBe(true)
  expect(controller.create).toHaveBeenCalledExactlyOnceWith({ sessionId: reviewerSessionId, cwd })
  expect(controller.resolveAgent.mock.calls).toEqual([[reviewerSessionId], [reviewerSessionId]])
  expect(agent.ctx.tools.restrict).toHaveBeenCalledExactlyOnceWith({ allow: [] })
  expect(agent.ctx.tools.restrict).toHaveBeenCalledBefore(agent.followup)
  const [hook, guard] = agent.ctx.on.mock.calls[0]
  expect(hook).toBe('tools/pre-execute')
  await expect(guard()).resolves.toMatchObject({ kind: 'deny' })
  const [part] = agent.followup.mock.calls[0][0].content
  if (part.type !== 'text') throw new Error('Expected a text prompt')
  const [instructions, data] = part.text.split('\n\n')
  expect(instructions).toContain('Return only a JSON object')
  expect(JSON.parse(data)).toMatchObject({ tool: request.tool, command: request.command, cwd: request.cwd, worktree })
  expect(registry.archiveSession).toHaveBeenCalledExactlyOnceWith(reviewerSessionId)
  expect(registry.archiveSession).toHaveBeenCalledBefore(audit)
  expect(audit).toHaveBeenCalledExactlyOnceWith('task', 'l3', 'tool_call', expect.any(String))
  expect(JSON.parse(audit.mock.calls[0][3])).toEqual({
    rule: 'l3', tier: 'L3', revision: 12, reasonCode: decision, ...verdict,
    tool: 'bash', latencyMs: expect.any(Number), sessionId: reviewerSessionId,
  })
})

it.each(['not JSON', '{"decision":"escalate","reason":"Uncertain"}', ''])('denies an invalid or missing response %j', async (output) => {
  const { reviewer, setOutput, registry } = fixture()
  setOutput(output)
  await expect(reviewer.review(request, worktree)).resolves.toEqual({ decision: 'deny', reason: 'Invalid L3 reviewer response' })
  expect(registry.archiveSession).toHaveBeenCalledOnce()
})

it('leaves a legacy session bound elsewhere untouched and creates a directory-scoped session', async () => {
  const { reviewer, agent, registry, controller, cwd } = fixture()
  agent.session.header.cwd = worktree
  const scopedId = reviewerSessionIdFor(cwd)
  const scoped = { ...agent, id: scopedId, session: { ...agent.session, header: { cwd } } }
  controller.resolveAgent
    .mockResolvedValueOnce({ agent })
    .mockResolvedValueOnce(notFound)
    .mockResolvedValueOnce({ agent: scoped })
  controller.create.mockResolvedValueOnce({ sessionId: scopedId })
  await expect(reviewer.review(request, worktree)).resolves.toEqual(allow)
  expect(controller.resolveAgent.mock.calls).toEqual([[reviewerSessionId], [scopedId], [scopedId]])
  expect(controller.create).toHaveBeenCalledExactlyOnceWith({ sessionId: scopedId, cwd })
  expect(agent.ctx.tools.restrict).toHaveBeenCalledOnce()
  expect(agent.followup).toHaveBeenCalledOnce()
  expect(registry.archiveSession).toHaveBeenCalledExactlyOnceWith(scopedId)
  expect(registry.archivedSessionIds).toEqual([scopedId])
})

it('denies when disabled or session services are unavailable', async () => {
  const disabled = fixture({ enabled: false })
  await expect(disabled.reviewer.review(request, worktree)).resolves.toEqual({ decision: 'deny', reason: 'L3 reviewer disabled' })
  expect(disabled.get).not.toHaveBeenCalled()
  const unavailable = fixture()
  unavailable.get.mockReturnValueOnce(undefined)
  await expect(unavailable.reviewer.review(request, worktree)).resolves.toEqual({ decision: 'deny', reason: 'L3 reviewer unavailable' })
  expect(unavailable.agent.followup).not.toHaveBeenCalled()
})

it('waits for the first turn and archive before unarchiving for the next review', async () => {
  const { reviewer, agent, registry, setOutput } = fixture()
  const firstPrompted = Promise.withResolvers<void>()
  const firstIdle = Promise.withResolvers<void>()
  agent.whenIdle.mockImplementationOnce(() => {
    firstPrompted.resolve()
    return firstIdle.promise
  })
  const archiveStarted = Promise.withResolvers<void>()
  const archiveComplete = Promise.withResolvers<void>()
  registry.archiveSession.mockImplementationOnce(async () => {
    archiveStarted.resolve()
    await archiveComplete.promise
    registry.archivedSessionIds.push(reviewerSessionId)
  })

  const first = reviewer.review(request, worktree)
  const second = reviewer.review({ ...request, ticketId: 'second' }, worktree)
  await firstPrompted.promise
  expect(agent.followup).toHaveBeenCalledOnce()
  const deny = { decision: 'deny', reason: 'Second verdict' }
  setOutput(JSON.stringify(deny))
  firstIdle.resolve()
  await archiveStarted.promise
  expect(agent.followup).toHaveBeenCalledOnce()
  archiveComplete.resolve()
  await expect(first).resolves.toEqual(allow)
  await expect(second).resolves.toEqual(deny)
  expect(registry.unarchiveSession).toHaveBeenCalledExactlyOnceWith(reviewerSessionId)
  expect(registry.unarchiveSession.mock.invocationCallOrder[0]).toBeLessThan(agent.followup.mock.invocationCallOrder[1])
  expect(registry.archiveSession).toHaveBeenCalledTimes(2)
})

it('denies on timeout, cancels and archives without overlapping a subsequent turn', async () => {
  vi.useFakeTimers()
  const { reviewer, agent, registry } = fixture({ timeoutMs: 30 })
  const firstIdle = Promise.withResolvers<void>()
  const firstPrompted = Promise.withResolvers<void>()
  agent.whenIdle.mockImplementationOnce(() => {
    firstPrompted.resolve()
    return firstIdle.promise
  })
  const first = reviewer.review(request, worktree)
  await firstPrompted.promise
  await vi.advanceTimersByTimeAsync(30)
  await expect(first).resolves.toEqual({ decision: 'deny', reason: 'L3 reviewer timed out' })
  expect(agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'hook', reason: 'L3 review interrupted' })
  expect(registry.archiveSession).toHaveBeenCalledExactlyOnceWith(reviewerSessionId, { stopActivity: true })

  const second = reviewer.review(request, worktree)
  await vi.advanceTimersByTimeAsync(1)
  expect(agent.followup).toHaveBeenCalledOnce()
  firstIdle.resolve()
  await expect(second).resolves.toEqual(allow)
  expect(agent.followup).toHaveBeenCalledTimes(2)
})
