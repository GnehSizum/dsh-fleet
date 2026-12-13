import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tempDir } from './support.ts'
import { expect, it, vi } from 'vitest'
import { DshHost } from '../src/app/ds-host.ts'
import type { ToolJudge, ToolReviewer } from '../src/app/judge.ts'
import type { ModelSeed } from '../src/app/model-selection.ts'
import type { Ticket } from '../src/store/db.ts'

const sessionId = 'fleet-task'
const cwd = '/work/task'
const title = 'Task title'
const notFound = { error: { code: 'session/not-found' } }

function fixture(header: { cwd?: string; origin?: 'subagent' } = { cwd }, modelSeed?: ModelSeed) {
  type Hook = (execution: Pick<ToolExecution, 'name' | 'arguments' | 'signal' | 'parent'>,
    next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>
  const hooks = new Set<Hook>()
  const dispose = vi.fn((hook: Hook) => { hooks.delete(hook) })
  const on = vi.fn((_event: string, check: Hook) => {
    hooks.add(check)
    return () => dispose(check)
  })
  const agent = {
    id: sessionId,
    ctx: { on },
    session: { header: { id: sessionId, ...header } },
    model: { select: vi.fn() },
    status: 'idle',
    followup: vi.fn(),
    whenIdle: vi.fn(async () => {}),
  }
  const controller = {
    resolveAgent: vi.fn(async (_id: string): Promise<{ agent: typeof agent } | typeof notFound> => ({ agent })),
    create: vi.fn(async () => ({ sessionId })),
    rename: vi.fn(async () => {}),
  }
  const registry = {
    archivedSessionIds: [] as string[],
    archiveSession: vi.fn(async (_id: string) => {}),
    unarchiveSession: vi.fn(async (_id: string) => {}),
    list: vi.fn<() => { path: string; title: string; setTitle: (title: string) => Promise<void> }[]>(() => []),
  }
  const query = {
    observeSession: vi.fn(async (_id: string) => ({ header: agent.session.header, [Symbol.dispose]() {} })),
    listSessions: vi.fn<() => Promise<{ header: { id: string; cwd: string } }[]>>(async () => []),
  }
  const agents = {
    get: vi.fn(() => undefined),
    create: vi.fn(async () => ({ agent })),
    resume: vi.fn(async () => ({ agent })),
  }
  const titles = { rename: vi.fn(async () => {}) }
  const workingDirectory = { get: vi.fn(() => cwd) }
  const logger = { warn: vi.fn(), info: vi.fn() }
  const services = { sessionController: controller as typeof controller | undefined, workspaceRegistry: registry,
    sessionQuery: query, sessionTitle: titles, workingDirectory }
  const ctx = {
    get: (name: keyof typeof services) => services[name],
    agents,
    logger,
    tools: { get: (name: string) => name === 'write' ? {} : undefined },
  } as unknown as Context
  const audit = vi.fn()
  const judge = { review: vi.fn<ToolJudge['review']>() }
  const reviewer = { review: vi.fn<ToolReviewer['review']>() }
  const signal = new AbortController().signal
  const next = vi.fn(async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
  const call = (name: string, args: unknown, parent?: ToolExecution['parent']) =>
    [...hooks][0]({ name, arguments: args, signal, parent }, next)
  return { host: new DshHost(ctx, modelSeed, audit, judge, reviewer), agent, agents, controller, registry, query, titles, services,
    logger, audit, hooks, dispose, judge, reviewer, call, next, signal }
}

it('applies the resolved selection for each DS launch in the existing session', async () => {
  const { host, agent, controller } = fixture({ cwd }, { provider: 'profile-provider', model: 'profile-model', reasoningEffort: 'high' })
  await host.ensure(sessionId, cwd, title, { model: 'first-model', effort: 'low' })
  await host.ensure(sessionId, cwd, title, { model: 'second-model', effort: 'max' })
  expect(agent.model.select.mock.calls).toEqual([
    [{ provider: 'profile-provider', model: 'first-model', reasoningEffort: 'low' }],
    [{ provider: 'profile-provider', model: 'second-model', reasoningEffort: 'max' }],
  ])
  expect(controller.create).not.toHaveBeenCalled()
})

it('keeps a persisted DS session unverified and recognizes a matching busy agent', async () => {
  const { host, agent, query, controller } = fixture()
  const spec = { cwd, hostId: 'previous-host', pid: null, pidStart: null, signal: new AbortController().signal }
  await expect(host.probe(spec, sessionId)).resolves.toBe('unknown')
  expect(query.observeSession).toHaveBeenCalledWith(sessionId)
  expect(controller.resolveAgent).toHaveBeenCalledWith(sessionId)
  agent.status = 'working'
  await expect(host.probe(spec, sessionId)).resolves.toBe('alive')
  expect(agent.followup).not.toHaveBeenCalled()
})

it('guards the same worker once and audits both denials and allowed calls', async () => {
  const { host, agent, call, audit, judge, reviewer, next } = fixture()
  await Promise.all([host.ensure(sessionId, cwd, title), host.ensure(sessionId, cwd, title)])
  expect(agent.ctx.on).toHaveBeenCalledExactlyOnceWith('tools/pre-execute', expect.any(Function), { prepend: true })
  await expect(call('bash', { command: 'cat /etc/passwd' }))
    .resolves.toEqual({ kind: 'deny', reason: 'Command matches red rule: sensitive_path' })
  await expect(call('bash', { command: 'echo ok' })).resolves.toEqual({ kind: 'allow' })
  const path = '/var/fleet-tests/outside.txt'
  await expect(call('write', { file_path: path }))
    .resolves.toEqual({ kind: 'deny', reason: `Write outside worktree or /tmp: ${path}` })
  expect(judge.review).not.toHaveBeenCalled()
  expect(reviewer.review).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
  expect(audit.mock.calls).toEqual([
    ['task', 'policy', 'tool_call', JSON.stringify({ rule: 'sensitive_path', decision: 'deny', tool: 'bash' })],
    ['task', 'policy', 'tool_call', JSON.stringify({ rule: 'default_allow', decision: 'allow', tool: 'bash' })],
    ['task', 'policy', 'tool_call', JSON.stringify({ rule: 'write_outside_worktree', decision: 'deny', tool: 'write', path })],
  ])
})

it('keeps missing write destinations and unknown tools from reaching execution or the model', async () => {
  const { host, call, judge, next, audit } = fixture()
  await host.ensure(sessionId, cwd, title)
  for (const [tool, args, rule] of [
    ['write', { path: '' }, 'missing_write_path'], ['unknown', { command: 'echo ok' }, 'unknown_tool'],
  ] as const) {
    await expect(call(tool, args)).resolves.toMatchObject({ kind: 'deny' })
    expect(audit).toHaveBeenLastCalledWith('task', 'policy', 'tool_call', JSON.stringify({ rule, decision: 'review', tool }))
  }
  expect(judge.review).not.toHaveBeenCalled()
  expect(next).not.toHaveBeenCalled()
  await expect(call('read', { path: 'file.txt' })).resolves.toEqual({ kind: 'allow' })
  await expect(call('write', { path: 'file.txt' })).resolves.toEqual({ kind: 'allow' })
  expect(next).toHaveBeenCalledTimes(2)
})

it('admits a single PTC SDK call and still checks the nested tool destination', async () => {
  const { host, call, next, audit } = fixture()
  await host.ensure(sessionId, cwd, title)
  const parent = { token: {} as ToolExecution['token'], host: undefined }
  const path = '/var/fleet-tests/outside.txt'
  const args = { file_path: path, content: 'ok' }
  await expect(call('run_code', { code: `return await tools.write(${JSON.stringify(args)})` }))
    .resolves.toEqual({ kind: 'allow' })
  await expect(call('write', args, parent)).resolves.toMatchObject({ kind: 'deny' })
  await expect(call('write', { ...args, file_path: 'task.txt' }, parent)).resolves.toEqual({ kind: 'allow' })
  expect(next).toHaveBeenCalledTimes(2)
  expect(audit.mock.calls.map(([, , , detail]) => JSON.parse(detail))).toMatchObject([
    { tool: 'run_code', rule: 'ptc_sdk_call', decision: 'allow' },
    { tool: 'write', rule: 'write_outside_worktree', decision: 'deny', path },
    { tool: 'write', rule: 'default_allow', decision: 'allow' },
  ])
})

it('denies PTC programs outside the single SDK call form', async () => {
  const { host, call, next, judge } = fixture()
  await host.ensure(sessionId, cwd, title)
  const code = 'return await tools.write({"file_path":"task.txt","content":"ok"});'
  const parent = { token: {} as ToolExecution['token'], host: undefined }
  await expect(call('run_code', { code })).resolves.toEqual({ kind: 'allow' })
  for (const args of [
    { code: '// comment\n' + code },
    { code: 'return await tools.write({"file_path": buildPath()})' },
    { code: code + ' return 1' },
    { code: 'return await tools.unknown({})' },
    { code, sandbox_permissions: 'danger-full-access' },
  ]) {
    await expect(call('run_code', args)).resolves.toMatchObject({ kind: 'deny' })
  }
  await expect(call('run_code', { code }, parent)).resolves.toMatchObject({ kind: 'deny' })
  expect(next).toHaveBeenCalledOnce()
  expect(judge.review).not.toHaveBeenCalled()
})

it.each(['allow', 'deny'] as const)('applies a judge %s verdict before reaching the next policy', async (decision) => {
  const { host, call, audit, judge, reviewer, next, signal } = fixture()
  await host.ensure(sessionId, cwd, title)
  const command = 'python3 x.py'
  const verdict = Promise.withResolvers<Awaited<ReturnType<ToolJudge['review']>>>()
  judge.review.mockReturnValue(verdict.promise)
  const pending = call('bash', { command, workdir: 'sub' })
  expect(next).not.toHaveBeenCalled()
  expect(judge.review).toHaveBeenCalledExactlyOnceWith({
    ticketId: 'task', tool: 'bash', command, path: undefined, cwd: cwd + '/sub', signal,
  }, cwd, 'tool_call')
  verdict.resolve({ decision, reason: 'Judge reason', cached: false })
  await expect(pending).resolves.toEqual(decision === 'allow' ? { kind: 'allow' } : { kind: 'deny', reason: 'Judge reason' })
  expect(reviewer.review).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0)
  expect(audit).toHaveBeenCalledExactlyOnceWith('task', 'policy', 'tool_call',
    JSON.stringify({ rule: 'command_review', decision: 'review', tool: 'bash' }))
})

it.each(['allow', 'deny'] as const)('uses the L3 %s verdict when the DS judge escalates', async (decision) => {
  const { host, call, judge, reviewer, next, signal } = fixture()
  await host.ensure(sessionId, cwd, title)
  judge.review.mockResolvedValue({ decision: 'escalate', reason: 'Uncertain', cached: false })
  reviewer.review.mockResolvedValue({ decision, reason: 'L3 reason' })
  const command = 'python3 -c "print(9)"'
  await expect(call('bash', { command })).resolves.toEqual(
    decision === 'allow' ? { kind: 'allow' } : { kind: 'deny', reason: 'L3 reason' },
  )
  expect(reviewer.review).toHaveBeenCalledExactlyOnceWith({
    ticketId: 'task', tool: 'bash', command, path: undefined, cwd, signal,
  }, cwd, 'tool_call')
  expect(next).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0)
})

it('detaches a destroyed worker guard and removes remaining guards on plugin disposal', async () => {
  const { host, agent, hooks, dispose } = fixture()
  await host.ensure(sessionId, cwd, title)
  host.detachGuard(agent as unknown as Agent)
  expect(hooks.size).toBe(0)
  expect(dispose).toHaveBeenCalledOnce()

  await host.ensure(sessionId, cwd, title)
  host.dispose()
  host.dispose()
  expect(hooks.size).toBe(0)
  expect(dispose).toHaveBeenCalledTimes(2)
})

it('checks relative writes using the worker’s current directory and preserves the decision if audit fails', async () => {
  const { host, call, services, audit, logger } = fixture()
  await host.ensure(sessionId, cwd, title)
  services.workingDirectory.get.mockReturnValue('/var')
  audit.mockImplementationOnce(() => { throw new Error('database busy') })
  await expect(call('write', { file_path: 'outside.txt' }))
    .resolves.toEqual({ kind: 'deny', reason: 'Write outside worktree or /tmp: outside.txt' })
  expect(logger.warn).toHaveBeenCalledOnce()
})

it('uses the resolved Agent to reuse the session and deliver a prompt', async () => {
  const { host, agent, controller } = fixture()
  await host.ensure(sessionId, cwd, title)

  expect(controller.resolveAgent).toHaveBeenCalledExactlyOnceWith(sessionId)
  expect(controller.create).not.toHaveBeenCalled()
  expect(controller.rename).toHaveBeenCalledExactlyOnceWith({ sessionId, title: `Fleet · ${title}` })

  await host.prompt(sessionId, 'Run the task.', new AbortController().signal, cwd)
  expect(agent.followup).toHaveBeenCalledWith(expect.objectContaining({
    content: [{ type: 'text', text: 'Run the task.' }],
  }))
  expect(agent.whenIdle).toHaveBeenCalledOnce()
})

it('claims the missing session by cwd without registering a workspace and resolves the requested id again', async () => {
  const { host, controller } = fixture()
  controller.resolveAgent.mockResolvedValueOnce(notFound)

  await host.ensure(sessionId, cwd, title)

  expect(controller.create).toHaveBeenCalledExactlyOnceWith({ sessionId, cwd })
  expect(controller.resolveAgent.mock.calls).toEqual([[sessionId], [sessionId]])
  const [initialResolve, finalResolve] = controller.resolveAgent.mock.invocationCallOrder
  expect(initialResolve).toBeLessThan(controller.create.mock.invocationCallOrder[0])
  expect(controller.create.mock.invocationCallOrder[0]).toBeLessThan(finalResolve)
  expect(controller.rename).toHaveBeenCalledExactlyOnceWith({ sessionId, title: `Fleet · ${title}` })
})

it('reports controller errors other than not-found without trying to create a session', async () => {
  const { host, controller } = fixture()
  const error = { code: 'session/writer-held', message: 'The session already has a writer' }
  controller.resolveAgent.mockResolvedValueOnce({ error })

  await expect(host.ensure(sessionId, cwd, title)).rejects.toThrow(/session\/writer-held.*already has a writer/)
  expect(controller.create).not.toHaveBeenCalled()
  expect(controller.rename).not.toHaveBeenCalled()
})

it('reports not-found when the requested id is still missing after creation', async () => {
  const { host, controller } = fixture()
  controller.resolveAgent.mockResolvedValue(notFound)

  await expect(host.ensure(sessionId, cwd, title)).rejects.toThrow(/fleet-task.*session\/not-found/)
  expect(controller.create).toHaveBeenCalledOnce()
  expect(controller.resolveAgent).toHaveBeenCalledTimes(2)
  expect(controller.rename).not.toHaveBeenCalled()
})

it.each([{}, { cwd: '/work/other' }])('rejects missing or mismatched cwd %#', async header => {
  const { host, agent, controller } = fixture(header)
  await expect(host.ensure(sessionId, cwd, title)).rejects.toThrow(/binding failed.*header.cwd/)
  expect(controller.rename).not.toHaveBeenCalled()
  expect(agent.followup).not.toHaveBeenCalled()
})

it('accepts a symlink to the ticket worktree', async () => {
  const dir = await tempDir('ds-binding')
  try {
    const link = join(dir, 'alias')
    await symlink(dir, link)
    await fixture({ cwd: link }).host.ensure(sessionId, dir, title)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('checks creation, session header and agent identity before dispatch', async () => {
  const { host, agent, controller, signal } = fixture()
  controller.resolveAgent.mockResolvedValueOnce(notFound)
  controller.create.mockResolvedValueOnce({ sessionId: 'fleet-wrong' })
  await expect(host.ensure(sessionId, cwd, title)).rejects.toThrow('binding failed')
  agent.session.header.id = 'fleet-wrong'
  await expect(host.ensure(sessionId, cwd, title)).rejects.toThrow('binding failed')
  agent.session.header.id = sessionId
  await host.ensure(sessionId, cwd, title)
  agent.id = 'fleet-wrong'
  await expect(host.prompt(sessionId, 'Continue.', signal, cwd)).rejects.toThrow('binding failed')
  expect(agent.followup).not.toHaveBeenCalled()
})

it('creates a hidden headless session without an artificial parent when the controller is absent', async () => {
  const { host, agents, query, services, controller } = fixture({ cwd, origin: 'subagent' })
  services.sessionController = undefined
  query.observeSession.mockRejectedValueOnce({ code: 'SESSION_QUERY_SESSION_NOT_FOUND' })

  await host.ensure(sessionId, cwd, title)

  expect(agents.create).toHaveBeenCalledExactlyOnceWith({ sessionId, meta: { cwd, origin: 'subagent' } })
  expect(controller.rename).not.toHaveBeenCalled()
})

it('creates hidden DS workers with a native-tool preset instead of the PTC default', async () => {
  const { host, agents, services, query } = fixture({ cwd, origin: 'subagent' })
  services.sessionController = undefined
  query.observeSession.mockRejectedValueOnce({ code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  host.setAgentPresets({
    list: async () => [{ id: 'ptc' }, { id: 'standard' }],
    readDocument: async id => ({ content: id === 'ptc' ? 'name: tool-registry-ptc' : 'name: tool-registry-native' }),
  })

  await host.ensure(sessionId, cwd, title)

  expect(agents.create).toHaveBeenCalledExactlyOnceWith({
    sessionId, meta: { cwd, origin: 'subagent', agentPreset: 'standard' },
  })
})

it('records the native-tool preset when the session controller creates the worker', async () => {
  const { host, controller } = fixture()
  controller.resolveAgent.mockResolvedValueOnce({ error: { code: 'session/not-found' } })
  host.setAgentPresets({
    list: async () => [{ id: 'standard', broken: 'failed to load' }, { id: 'chat' }],
    readDocument: async () => ({ content: 'name: tool-registry-native' }),
  })

  await host.ensure(sessionId, cwd, title)

  expect(controller.create).toHaveBeenCalledExactlyOnceWith({ sessionId, cwd, agentPreset: 'chat' })
})

it('resumes an older hidden worker by the same id after the controller rejects it', async () => {
  const { host, agent, agents, controller, query } = fixture({ cwd, origin: 'subagent' })
  controller.resolveAgent.mockResolvedValue({ error: { code: 'session/agent-busy' } })

  await host.prompt(sessionId, 'Continue.', new AbortController().signal, cwd)

  expect(query.observeSession).toHaveBeenCalledOnce()
  expect(agents.resume).toHaveBeenCalledExactlyOnceWith({ resumeSessionId: sessionId })
  expect(agents.create).not.toHaveBeenCalled()
  expect(agent.followup).toHaveBeenCalledOnce()
})

it('falls back to renaming the resolved session when the controller rename fails', async () => {
  const { host, agent, controller, titles } = fixture()
  controller.rename.mockRejectedValueOnce(new Error('cannot resolve a rename owner'))

  await host.ensure(sessionId, cwd, title)

  expect(titles.rename).toHaveBeenCalledExactlyOnceWith(agent.session, `Fleet · ${title}`)
})

it('unarchives the stable worker id before prompting and can archive it again', async () => {
  const { host, agent, registry } = fixture()
  registry.archivedSessionIds.push(sessionId)
  registry.unarchiveSession.mockImplementationOnce(async () => { registry.archivedSessionIds.pop() })

  await host.prompt(sessionId, 'Continue.', new AbortController().signal, cwd)
  await host.archive(sessionId)

  expect(registry.unarchiveSession).toHaveBeenCalledExactlyOnceWith(sessionId)
  expect(registry.unarchiveSession).toHaveBeenCalledBefore(agent.followup)
  expect(registry.archiveSession).toHaveBeenCalledExactlyOnceWith(sessionId)
})

it('cleans up confirmed legacy sessions and UUID workspace titles while leaving active work and unrelated sessions alone', async () => {
  const { host, query, registry } = fixture()
  const orphan = '519eb9d1-c87d-4000-8000-000000000000'
  const orphanCwd = `/fleet/work/${orphan}`
  const completed = 'b7fcdbaa-0000-4000-8000-000000000000'
  const completedCwd = `/fleet/work/${completed}`
  const activeCwd = '/fleet/work/current'
  const headers = [
    { id: completed, cwd: completedCwd },
    { id: `fleet-${orphan}`, cwd: orphanCwd },
    { id: `session-${orphan}`, cwd: orphanCwd },
    { id: 'fleet-current', cwd: activeCwd },
    { id: 'fleet-wrong-worktree', cwd: '/other/path' },
  ]
  query.listSessions.mockResolvedValue(headers.map(header => ({ header })))
  const oldWorkspace = { path: completedCwd, title: completed, setTitle: vi.fn() }
  const orphanWorkspace = { path: orphanCwd, title: orphan, setTitle: vi.fn() }
  const customWorkspace = { path: activeCwd, title: 'Custom title', setTitle: vi.fn() }
  const otherWorkspace = { path: `/somewhere/${orphan}`, title: orphan, setTitle: vi.fn() }
  registry.list.mockReturnValue([oldWorkspace, orphanWorkspace, customWorkspace, otherWorkspace])
  const ticket = (id: string, cwd: string, state: Ticket['state'], externalId?: string): Ticket => ({
    id, cwd, state, externalId, title, kind: 'ds', mode: 'implement', repo: '/repo', branch: 'worker', brief: 'Do the task',
    attempts: 1, generation: 0, createdAt: 0, updatedAt: 0,
  })

  await host.cleanupLegacy([
    ticket(completed, completedCwd, 'ready', completed),
    ticket('current', activeCwd, 'queued'),
    ticket('wrong-worktree', '/fleet/work/wrong-worktree', 'ready'),
  ], new AbortController().signal)

  expect(registry.archiveSession.mock.calls).toEqual([[completed], [`fleet-${orphan}`]])
  expect(oldWorkspace.setTitle).toHaveBeenCalledExactlyOnceWith(`Fleet · ${title}`)
  expect(orphanWorkspace.setTitle).toHaveBeenCalledExactlyOnceWith('Fleet worker')
  expect(customWorkspace.setTitle).not.toHaveBeenCalled()
  expect(otherWorkspace.setTitle).not.toHaveBeenCalled()
})
