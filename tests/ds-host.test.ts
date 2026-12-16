import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tempDir } from './support.ts'
import { expect, it, vi } from 'vitest'
import { DshHost, type SessionQuery } from '../src/app/ds-host.ts'
import type { ToolJudge, ToolReviewer } from '../src/app/judge.ts'
import type { ModelSeed } from '../src/app/model-selection.ts'
import { TicketStore, type Ticket } from '../src/store/db.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { DsAdapter } from '../src/executors/ds.ts'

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
    get: vi.fn<() => typeof agent | undefined>(() => undefined),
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

const probe = { cwd, hostId: 'previous-host', pid: null, pidStart: null,
  dsTurn: { promptId: 'prompt', preset: 'standard', capability: 'native' } } as const

function closedTurn(id = 'prompt', kind = 'completed') {
  return [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { id } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind } } },
  ]
}

it('distinguishes history, idle, busy and missing workers without resolving or starting them', async () => {
  const { host, agents, agent, signal, query, controller } = fixture()
  const spec = { ...probe, signal }
  expect(await host.probe(spec, sessionId)).toMatchObject({ probe: 'unknown', reason: expect.stringContaining('历史') })
  expect(query.observeSession).toHaveBeenCalledWith(sessionId, { signal })
  agents.get.mockReturnValue(agent)
  expect(await host.probe(spec, sessionId)).toMatchObject({ probe: 'unknown', reason: expect.stringContaining('空闲') })
  agent.status = 'working'
  expect(await host.probe(spec, sessionId)).toMatchObject({ probe: 'alive' })
  query.observeSession.mockRejectedValueOnce({ code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  expect(await host.probe(spec, sessionId)).toMatchObject({ probe: 'unknown', reason: expect.stringContaining('缺失') })
  expect(controller.resolveAgent).not.toHaveBeenCalled()
  expect(agent.followup).not.toHaveBeenCalled()
})

it.each([
  ['hidden worker', closedTurn(), 'gone'],
  ['old prompt', closedTurn('old'), 'unknown'],
  ['synthetic cold close', closedTurn('prompt', 'interrupted'), 'unknown'],
  ['later activity', [...closedTurn(), { type: 'turn/start', seq: 3, data: { turn: 2 } }], 'unknown'],
  ['wrong directory', closedTurn(), 'unknown'],
  ['agent replaced', closedTurn(), 'unknown'],
] as const)('probes an injected observation once for %s', async (scenario, events, expected) => {
  const { host, agents, agent, controller, signal, query } = fixture({ cwd, origin: 'subagent' })
  const dispose = vi.fn()
  const observeSession = vi.fn(async () => ({
    header: { ...agent.session.header, cwd: scenario === 'wrong directory' ? '/elsewhere' : cwd }, events,
    [Symbol.dispose]: dispose,
  }))
  host.setRecoveryQuery({ observeSession } as unknown as SessionQuery)
  if (scenario === 'agent replaced') agents.get.mockReturnValueOnce(agent).mockReturnValue({ ...agent })
  const result = await host.probe({ ...probe, signal }, sessionId)
  expect(result.probe).toBe(expected)
  if (expected === 'gone') expect(result.endSeq).toBe(2)
  expect(observeSession).toHaveBeenCalledExactlyOnceWith(sessionId, { signal })
  expect(dispose).toHaveBeenCalledOnce()
  for (const call of [query.observeSession, agents.create, agents.resume, controller.resolveAgent, controller.create, agent.followup]) {
    expect(call).not.toHaveBeenCalled()
  }
})

it.each(['AbortError', 'TimeoutError'])('disposes a late observation after %s and ignores its evidence', async name => {
  const { host, query, agent } = fixture()
  const abort = new AbortController()
  const dispose = vi.fn()
  query.observeSession.mockImplementation(async () => {
    abort.abort(new DOMException('stop', name))
    return { header: agent.session.header, events: closedTurn(), [Symbol.dispose]: dispose }
  })
  await expect(host.probe({ ...probe, signal: abort.signal }, sessionId)).rejects.toMatchObject({ name })
  expect(dispose).toHaveBeenCalledOnce()
  await expect(host.probe({ ...probe, signal: abort.signal }, sessionId)).rejects.toMatchObject({ name })
  expect(query.observeSession).toHaveBeenCalledOnce()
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
    expect(audit.mock.calls.slice(-2)).toEqual([
      ['task', 'policy', 'tool_call', JSON.stringify({ rule, decision: 'review', tool })],
      ['task', 'policy', 'scope_denied', JSON.stringify({ tier: 'L0', decision: 'deny', tool, reason: 'Tool scope could not be verified' })],
    ])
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
    readDocument: async id => ({ content: id === 'ptc' ? 'name: tool-registry-ptc' : "- name: '@deepseek-ai/dsh-tool-fs'" }),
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
    readDocument: async () => ({ content: "- name: '@deepseek-ai/dsh-tool-fs'" }),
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
    attempts: 1, generation: 0, acknowledged: false, createdAt: 0, updatedAt: 0,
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

const native = `- name: '@deepseek-ai/dsh-tool-fs'
- name: persona
  config: { prefix: "tool-registry-ptc" }
- name: tool-registry-ptc
  disabled: true`
const ptc = `${native}
- name: cordis:group
  config:
    - name: '@deepseek-ai/dsh-tool-registry-ptc'`
const minimal = "- name: '@deepseek-ai/dsh-tool-fs'\n  config: { read: false, write: false }"

it('rechecks the roster and documents, preferring verified standard, then custom over minimal or unknown', async () => {
  const { host, controller } = fixture()
  const documents = new Map([['minimal', minimal], ['ptc', ptc], ['custom', native], ['standard', native]])
  host.setAgentPresets({
    list: async () => [...documents.keys()].map(id => ({ id })),
    readDocument: async id => {
      const content = documents.get(id)
      if (!content) throw new Error('unavailable')
      return { content }
    },
  })
  async function create(agentPreset: string) {
    controller.resolveAgent.mockResolvedValueOnce(notFound)
    await host.ensure(sessionId, cwd, title)
    expect(controller.create).toHaveBeenLastCalledWith({ sessionId, cwd, agentPreset })
  }
  await create('standard')
  documents.set('standard', '')
  await create('custom')
  documents.set('standard', minimal)
  documents.delete('custom')
  await create('ptc')
  documents.set('custom', native)
  await create('custom')
  documents.set('standard', native)
  await create('standard')
})

it('does not implicitly create a minimal worker when no suitable preset is available', async () => {
  const { host, controller } = fixture()
  controller.resolveAgent.mockResolvedValueOnce(notFound)
  host.setAgentPresets({ list: async () => [{ id: 'minimal' }], readDocument: async () => ({ content: minimal }) })
  await expect(host.ensure(sessionId, cwd, title)).rejects.toThrow('No verified DS worker preset')
  expect(controller.create).not.toHaveBeenCalled()
})

it('records the actual worker preset before followup, including PTC-only fallback and an existing PTC session', async () => {
  const { host, controller, agent, signal } = fixture()
  controller.resolveAgent.mockResolvedValueOnce(notFound)
  const list = vi.fn(async () => [{ id: 'ptc' }])
  host.setAgentPresets({ list, composedPreset: () => 'ptc', readDocument: async id => ({ content: id === 'ptc' ? ptc : native }) })
  const onEvent = vi.fn()
  Object.assign(agent.session, { snapshotEvents: () => closedTurn(agent.followup.mock.calls.at(-1)?.[0].id) })
  for (const ptcReason of ['no_verified_native_preset', 'existing_session']) {
    await host.ensure(sessionId, cwd, title)
    await host.prompt(sessionId, 'Go', signal, cwd, onEvent)
    const promptId = agent.followup.mock.calls.at(-1)?.[0].id
    const turn = { preset: 'ptc', capability: 'ptc', ptcReason, promptId }
    expect(onEvent.mock.calls.at(-2)?.[0]).toEqual({ type: 'ds_turn', turn })
    expect(onEvent.mock.calls.at(-1)?.[0]).toEqual({ type: 'ds_turn', turn: { ...turn, endSeq: 2 } })
    expect(onEvent.mock.invocationCallOrder.at(-2)).toBeLessThan(agent.followup.mock.invocationCallOrder.at(-1)!)
    list.mockResolvedValue([{ id: 'standard' }, { id: 'ptc' }])
  }
  expect(list).toHaveBeenCalledOnce()
  expect(controller.create).toHaveBeenCalledExactlyOnceWith({ sessionId, cwd, agentPreset: 'ptc' })
})

it('persists a native DS prompt before dispatch and its terminal sequence before collecting the report', async () => {
  const { host, agent, controller } = fixture()
  const store = new TicketStore(':memory:')
  const scheduler = new Scheduler(store, new Map([['ds', new DsAdapter(host)]]), {
    maxConcurrent: 1, defaults: new Map([['ds', { sandbox: 'workspace-write', timeoutMs: 5_000 }]]),
  })
  try {
    const task = store.createTicket({ id: 'task', cwd, title, kind: 'ds', brief: 'go', repo: process.cwd(), branch: 'test' })
    const turn = () => store.runForTicket(store.getTicket(task.id)!)?.dsTurn
    controller.resolveAgent.mockResolvedValueOnce(notFound)
    host.setAgentPresets({
      list: async () => [{ id: 'ptc' }, { id: 'standard' }],
      readDocument: async id => ({ content: id === 'ptc' ? ptc : native }),
      composedPreset: () => 'standard',
    })
    let promptId = ''
    agent.followup.mockImplementation(({ id }) => {
      promptId = id
      expect(turn()).toEqual({ promptId: id, preset: 'standard', capability: 'native' })
    })
    Object.assign(agent.session, {
      snapshotEvents: () => closedTurn(promptId),
      deriveMessages: () => {
        expect(turn()?.endSeq).toBe(2)
        return [{ id: promptId, role: 'user' }, { role: 'assistant', content: [{ type: 'text', text: '{"state":"ready","summary":"ok"}' }] }]
      },
    })
    expect(await scheduler.enqueue(task)).toMatchObject({ ok: true })
    expect(turn()).toEqual({ promptId, preset: 'standard', capability: 'native', endSeq: 2 })
    expect(agent.followup).toHaveBeenCalledOnce()
  } finally {
    await scheduler.close()
    store.close()
  }
})

it('keeps the DS lease on query timeout and rechecks a confirmed close exactly once without attaching a worker', async () => {
  const { host, agent, controller, agents, signal } = fixture()
  const store = new TicketStore(':memory:')
  const scheduler = new Scheduler(store, new Map([['ds', new DsAdapter(host)]]), {
    maxConcurrent: 1, defaults: new Map([['ds', { sandbox: 'workspace-write', timeoutMs: 5_000 }]]),
  })
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  try {
    scheduler.setPaused(true)
    const task = store.createTicket({ id: 'task', cwd, title, kind: 'ds', brief: 'go', repo: process.cwd(), branch: 'test' })
    const runId = store.beginRun(task, 'previous-host')!
    store.updateRun(runId, { dsTurn: probe.dsTurn, externalId: sessionId })
    const dispose = vi.fn()
    const cut = () => ({ header: agent.session.header, events: closedTurn(), [Symbol.dispose]: dispose })
    const late = Promise.withResolvers<ReturnType<typeof cut>>()
    const observeSession = vi.fn(async (_id: string, _options: { signal: AbortSignal }) => cut())
      .mockReturnValueOnce(late.promise)
    host.setRecoveryQuery({ observeSession } as unknown as SessionQuery)
    const recovering = scheduler.recover(signal)
    deadline.abort()
    expect(await recovering).toBe(1)
    expect(observeSession.mock.calls[0][1].signal.aborted).toBe(true)
    expect(store.getRun(runId)).toMatchObject({ finishedAt: null, outcome: 'unknown', reason: expect.stringContaining('超时') })
    late.resolve(cut())
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
    expect(store.getRun(runId)?.finishedAt).toBeNull()
    expect(await scheduler.recheck(task.id)).toMatchObject({ body: { state: 'queued', probe: 'gone' } })
    expect(await scheduler.recheck(task.id)).toMatchObject({ status: 409 })
    expect(store.getRun(runId)).toMatchObject({ outcome: 'recovered', dsTurn: { ...probe.dsTurn, endSeq: 2 } })
    expect(scheduler.load().queued).toBe(1)
    expect(dispose).toHaveBeenCalledTimes(2)
    for (const call of [agents.create, agents.resume, controller.resolveAgent, controller.create, agent.followup]) {
      expect(call).not.toHaveBeenCalled()
    }
  } finally {
    timeout.mockRestore()
    await scheduler.close()
    store.close()
  }
})

it('records unknown on a resumed unreadable preset and recognizes a retained PTC revision independently', async () => {
  const { host, controller, signal } = fixture()
  const presets = {
    list: vi.fn(async () => []),
    composedPreset: () => 'custom',
    readDocument: vi.fn(async () => { throw new Error('unreadable') }),
  }
  host.setAgentPresets(presets)
  const onEvent = vi.fn()
  await host.prompt(sessionId, 'Resume', signal, cwd, onEvent)
  expect(onEvent.mock.calls[0][0].turn).toMatchObject({ preset: 'custom', capability: 'unknown' })
  host.setAgentPresets({ ...presets, inspectCompositions: () => [
    { modules: [{ moduleName: '@deepseek-ai/dsh-tool-registry-ptc' }] },
  ] })
  await host.prompt(sessionId, 'Continue', signal, cwd, onEvent)
  expect(onEvent.mock.calls[1][0].turn).toMatchObject({ preset: 'custom', capability: 'ptc', ptcReason: 'existing_session' })
  expect(presets.readDocument).toHaveBeenCalledOnce()
  expect(presets.list).not.toHaveBeenCalled()
  expect(controller.create).not.toHaveBeenCalled()
})
