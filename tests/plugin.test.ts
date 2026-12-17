import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { projectToolSchema, type PreToolDecision, type ToolDefinition, type ToolExecution, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { defaultVersions, planTemplateVersion, recoveryNote, reportContract, templateVersion } from '../src/app/prompt.ts'
import { reviewerSessionId } from '../src/app/reviewer.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import type { CatalogSourceStatus, ModelCatalog } from '../src/model-settings.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { attachTools } from '../src/app/tools.ts'
import type { Subagents } from '../src/app/verifier.ts'
import { failure, type RunHandle, type RunProbe, type RunResult, type StartSpec } from '../src/executors/adapter.ts'
import { AgyAdapter } from '../src/executors/agy.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import { executionHostId, processIdentity } from '../src/executors/process.ts'
import { apply, Config } from '../src/index.ts'
import { TicketStore } from '../src/store/db.ts'
import { git, WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

function hostAgent(parentSession?: string, id = 'root-session', cwd?: string, origin?: 'subagent') {
  const tools = new Map<string, ToolDefinition>()
  type Hook = (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>
  const hooks = new Set<Hook>()
  const session: { header?: { id?: string; parentSession?: string; cwd?: string; origin?: 'subagent' } } = { header: { id, parentSession, cwd, origin } }
  const agent = {
    id,
    session,
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    ctx: {
      on(_event: 'tools/pre-execute', hook: Hook) {
        hooks.add(hook)
        return () => hooks.delete(hook)
      },
      tools: {
        restrict: vi.fn(),
        register(tool: ToolDefinition) {
          tools.set(tool.name, tool)
          return () => tools.delete(tool.name)
        },
      },
    },
  }
  const execution = { signal: new AbortController().signal } as ToolRunContext
  return {
    agent, tools, hooks,
    async call(name: string, args: unknown) {
      const tool = tools.get(name)
      if (!tool) throw new Error(`Tool ${name} missing`)
      return tool.execute(args, execution)
    },
  }
}

it('registers ten fleet tools with lossless JSON schemas for PTC projection', () => {
  const { agent, tools } = hostAgent()
  const detach = attachTools(agent as unknown as Agent, {} as FleetRuntime)
  try {
    expect(tools.size).toBe(10)
    expect(tools.get('fleet_answer')?.parameters).toMatchObject({
      additionalProperties: false, required: expect.arrayContaining(['ticketId', 'attentionId', 'requestId', 'answer']),
    })
    for (const definition of tools.values()) {
      expect(() => projectToolSchema(definition, true), definition.name).not.toThrow()
      const { parameters, output } = definition
      expect(isJsonValue(parameters), definition.name).toBe(true)
      expect(parameters, definition.name).toStrictEqual(JSON.parse(JSON.stringify(parameters)))
      expect(isJsonValue(output.schema), definition.name).toBe(true)
    }
  } finally {
    detach()
  }
})

it('validates model and effort before creating tickets and traces ignored agy effort', async () => {
  const stateDir = await tempDir('plugin-model-args')
  const root = hostAgent()
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  try {
    const runtime = new FleetRuntime(ctx, Config({ stateDir }))
    runtime.mount()
    runtime.control({ paused: true })
    const delegate = (override: object) => root.call('fleet_delegate', { kind: 'codex', repo: stateDir, brief: 'Read', ...override })
    for (const override of [{ model: '' }, { model: ' \t' }, { model: 'x'.repeat(121) }, { effort: 'persistent' }, { kind: 'agy', effort: 'persistent' }]) {
      await expect(delegate(override)).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    }
    expect(runtime.status().total).toBe(0)
    const { ticketId } = await delegate({ model: 'x'.repeat(120), effort: 'ultra' }) as { ticketId: string }
    expect(runtime.detail(ticketId)?.ticket).toMatchObject({ mode: 'implement', model: 'x'.repeat(120), effort: 'ultra' })
    const ds = await delegate({ kind: 'ds', effort: 'max' }) as { ticketId: string }
    expect(runtime.detail(ds.ticketId)?.ticket).toMatchObject({ effort: 'max' })
    const agy = await delegate({ kind: 'agy', model: ' agy-model ', effort: 'ultra' }) as { ticketId: string }
    expect(runtime.detail(agy.ticketId)?.ticket).toMatchObject({ model: 'agy-model', effort: undefined })
    expect(runtime.trace(agy.ticketId).events).toContainEqual(expect.objectContaining({ event: 'warning', message: 'effort ignored for agy' }))
  } finally {
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('accepts optional plan mode only for Codex and collects the audited planning report', async () => {
  const stateDir = await tempDir('plugin-plan')
  const root = hostAgent()
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const report = {
    state: 'ready' as const, summary: 'Plan ready',
    plan: { goal: 'Separate CLI parsing', steps: ['Identify callers'], files: ['src/cli.ts'], risks: [], verification: ['pnpm check'] },
  }
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockResolvedValue({
    externalId: 'planning-thread', cancel: async () => {},
    done: Promise.resolve({ ok: true, finalText: JSON.stringify(report), report }),
  })
  try {
    const repo = await makeRepo(stateDir)
    const runtime = new FleetRuntime(ctx, Config({ stateDir }))
    runtime.mount()
    const schema = root.tools.get('fleet_delegate')?.parameters
    expect(schema).toMatchObject({ properties: { mode: { enum: ['plan', 'implement'], default: 'implement' } } })
    expect(schema?.required).not.toContain('mode')
    const delegate = (kind: string, mode = 'plan') => root.call('fleet_delegate', { kind, mode, repo, brief: 'Plan a CLI change' })
    for (const kind of ['agy', 'ds']) {
      await expect(delegate(kind)).rejects.toMatchObject({ code: 'INVALID_ARGS' })
      await expect(delegate(kind)).rejects.toThrow(/mode="plan" requires kind="codex"/)
    }
    await expect(delegate('codex', 'unknown')).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    expect(runtime.status().total).toBe(0)
    const { ticketId } = await delegate('codex') as { ticketId: string }
    await vi.waitFor(() => expect(runtime.detail(ticketId)?.ticket.state).toBe('ready'))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'plan', sandbox: 'read-only', autoReview: false }))
    expect(await root.call('fleet_status', { ticketId })).toMatchObject({ tickets: [{ id: ticketId, mode: 'plan' }] })
    expect(await root.call('fleet_collect', { ticketId })).toMatchObject({ ...report, mode: 'plan' })
    const detail = runtime.detail(ticketId)!
    expect(detail).toMatchObject({ report, promptVersion: planTemplateVersion, promptFragments: ['base', 'plan'] })
    expect(detail.report?.artifacts).toBeUndefined()
    expect(JSON.parse(detail.audit.find(({ action }) => action === 'ready')!.detail))
      .toEqual({ mode: 'plan', summary: report.summary, plan: report.plan })
    expect(detail.trace).toContainEqual(expect.objectContaining({ event: 'launch', mode: 'plan', promptVersion: planTemplateVersion }))
    expect(runtime.status().total).toBe(1)
  } finally {
    start.mockRestore()
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('rebinds the policy to a replacement DS agent and releases it on unload', async () => {
  const dir = await tempDir('plugin-ds-guard')
  const cwd = join(dir, 'worktree')
  const worker = hostAgent(undefined, 'fleet-worker', cwd)
  const replacement = hostAgent(undefined, 'fleet-worker', cwd)
  const review = hostAgent(undefined, reviewerSessionId, join(dir, 'review'))
  const headless = hostAgent(undefined, 'headless-child', cwd, 'subagent')
  const orphan = hostAgent(undefined, 'orphan')
  orphan.agent.session.header = undefined
  const nonDsWorker = hostAgent(undefined, 'fleet-other', cwd)
  const unbound = hostAgent(undefined, 'fleet-worker')
  const logger = { warn: vi.fn(), error: vi.fn() }
  const listeners = new Map<string, (payload: { agent: typeof worker.agent }) => void>()
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [worker.agent, review.agent, headless.agent, orphan.agent, nonDsWorker.agent, unbound.agent] },
    on: (name: string, handler: (payload: { agent: typeof worker.agent }) => void) => listeners.set(name, handler),
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger,
  } as unknown as Context
  try {
    const store = new TicketStore(join(dir, 'fleet.sqlite'))
    store.createTicket({ id: 'worker', kind: 'ds', repo: dir, cwd, branch: 'test', brief: 'Test', title: 'Worker' })
    store.updateTicket('worker', { state: 'ready' })
    store.createTicket({ id: 'other', kind: 'agy', repo: dir, cwd, branch: 'test', brief: 'Test', title: 'Other' })
    store.updateTicket('other', { state: 'ready' })
    store.close()

    await apply(ctx, Config({ stateDir: dir }))
    expect(worker.hooks.size).toBe(1)
    expect(worker.tools.size).toBe(0)
    expect(review.hooks.size).toBe(1)
    expect(review.agent.ctx.tools.restrict).toHaveBeenCalledExactlyOnceWith({ allow: [] })
    expect(review.tools.size).toBe(0)
    expect(headless.tools.size).toBe(0)
    expect(orphan.tools.size).toBe(0)
    expect(nonDsWorker.tools.size).toBe(0)
    for (const denied of [nonDsWorker, unbound]) {
      const next = vi.fn()
      expect(denied.hooks.size).toBe(1)
      await expect([...denied.hooks][0]({} as ToolExecution, next)).resolves.toMatchObject({ kind: 'deny' })
      expect(next).not.toHaveBeenCalled()
    }
    expect(logger.error).toHaveBeenCalledTimes(2)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('without a session header'), 'orphan')
    listeners.get('agent/disposed')?.({ agent: worker.agent })
    expect(worker.hooks.size).toBe(0)
    listeners.get('agent/created')?.({ agent: replacement.agent })
    listeners.get('agent/created')?.({ agent: replacement.agent })
    expect(replacement.hooks.size).toBe(1)
    expect(replacement.tools.size).toBe(0)
    orphan.agent.session.header = {}
    listeners.get('agent/created')?.({ agent: headless.agent })
    expect(orphan.tools.size).toBe(10)
  } finally {
    await close?.()
    await rm(dir, { recursive: true, force: true })
  }
  expect(replacement.hooks.size).toBe(0)
})

it('applies judge changes to an attached DS worker, persists partial overrides and audits reset', async () => {
  const dir = await tempDir('plugin-judge-settings')
  const cwd = join(dir, 'worktree')
  const worker = hostAgent(undefined, 'fleet-worker', cwd)
  const stateFile = join(dir, 'fleet.sqlite')
  const llm = {
    resolveCallConfig: vi.fn<Context['llm']['resolveCallConfig']>(async (config) => {
      if (config.model === 'missing') throw new Error('Unknown model')
      return config
    }),
    stream: vi.fn<Context['llm']['stream']>(async function* () {
      yield { type: 'text-delta', index: 0, text: '{"decision":"allow","reason":"Prints a number"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }),
  }
  const messages: unknown[] = []
  const reviewer = {
    id: reviewerSessionId, status: 'idle',
    ctx: { tools: { restrict() {} }, on() {} },
    session: { header: { cwd: join(dir, 'review') }, deriveMessages: () => messages },
    followup(message: Parameters<Agent['followup']>[0]) {
      messages.push(message, { role: 'assistant', content: [{ type: 'text', text: '{"decision":"allow","reason":"Safe shell call"}' }] })
    },
    async whenIdle() {},
  }
  const services = {
    llm,
    sessionController: { resolveAgent: vi.fn(async () => ({ agent: reviewer })) },
    workspaceRegistry: { archivedSessionIds: [], async archiveSession() {} },
  }
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [worker.agent] }, on() {},
    get: (service: keyof typeof services) => services[service],
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const call = () => [...worker.hooks][0]({
    name: 'bash', arguments: { command: 'python3 -c "print(5)"' }, signal: new AbortController().signal,
  } as ToolExecution, async () => ({ kind: 'allow' }))
  try {
    const store = new TicketStore(stateFile)
    try {
      store.createTicket({ id: 'worker', kind: 'ds', repo: dir, cwd, branch: 'test', brief: 'Test', title: 'Worker' })
      store.updateTicket('worker', { state: 'ready' })
    } finally {
      store.close()
    }

    const first = new FleetRuntime(ctx, Config({ stateDir: dir }))
    first.mount()
    const { defaults } = first.judgeSettings()
    expect(first.judgeSettings()).toEqual({ settings: defaults, defaults, from: 'defaults' })
    expect(first.updateJudgeSettings({})).toEqual(defaults)
    await expect(call()).resolves.toEqual({ kind: 'allow' })
    await expect(call()).resolves.toEqual({ kind: 'allow' })
    expect(llm.stream).toHaveBeenCalledOnce()

    first.updateJudgeSettings({ enabled: false })
    await expect(call()).resolves.toEqual({ kind: 'deny', reason: 'Model judge disabled' })
    expect(llm.stream).toHaveBeenCalledOnce()
    expect(first.detail('worker')?.audit.find(({ actor }) => actor === 'judge')?.detail)
      .toContain('"decision":"deny"')
    first.updateJudgeSettings({ enabled: true, provider: 'panel-provider' })
    await expect(call()).resolves.toEqual({ kind: 'allow' })
    expect(llm.resolveCallConfig).toHaveBeenLastCalledWith(
      { provider: 'panel-provider', model: defaults.model, maxTokens: 512 }, expect.any(AbortSignal),
    )
    expect(llm.stream).toHaveBeenCalledTimes(2)

    first.updateJudgeSettings({ model: 'missing', onUnavailable: 'escalate', l3Enabled: false })
    await expect(call()).resolves.toEqual({ kind: 'deny', reason: 'L3 reviewer disabled' })
    expect(services.sessionController.resolveAgent).not.toHaveBeenCalled()
    first.updateJudgeSettings({ l3Enabled: true, l3TimeoutMs: 2_000 })
    await expect(call()).resolves.toEqual({ kind: 'allow' })
    expect(services.sessionController.resolveAgent).toHaveBeenCalledExactlyOnceWith(reviewerSessionId)
    const routeAudit = first.detail('worker')!.audit
    expect(JSON.parse(routeAudit.find(({ actor }) => actor === 'judge')!.detail))
      .toMatchObject({ decision: 'escalate', error: 'unavailable' })
    expect(JSON.parse(routeAudit.find(({ actor }) => actor === 'l3')!.detail)).toMatchObject({ decision: 'allow' })
    const saved = first.judgeSettings().settings

    await close?.()
    close = undefined
    const reopened = new FleetRuntime(ctx, Config({ stateDir: dir, judge: { cacheTtlMs: 0 } }))
    reopened.mount()
    const newDefaults = { ...defaults, cacheTtlMs: 0 }
    const reloaded = { ...saved, cacheTtlMs: 0 }
    expect(reopened.judgeSettings()).toEqual({ settings: reloaded, defaults: newDefaults, from: 'settings' })
    await expect(call()).resolves.toEqual({ kind: 'allow' })
    expect(reopened.resetJudgeSettings()).toEqual(newDefaults)
    expect(reopened.judgeSettings()).toEqual({ settings: newDefaults, defaults: newDefaults, from: 'defaults' })
    await expect(call()).resolves.toEqual({ kind: 'allow' })
    expect(llm.resolveCallConfig).toHaveBeenLastCalledWith(
      { provider: defaults.provider, model: defaults.model, maxTokens: 512 }, expect.any(AbortSignal),
    )

    const db = new DatabaseSync(stateFile, { readOnly: true })
    try {
      expect(db.prepare("SELECT value, revision FROM settings WHERE key = 'fleet.judge'").get())
        .toMatchObject({ value: '{}', revision: 5 })
      const audits = db.prepare("SELECT value FROM settings WHERE key LIKE 'fleet.judge.audit.%' ORDER BY rowid").all()
        .map(({ value }) => JSON.parse(String(value)))
      expect(audits).toHaveLength(5)
      expect(audits[0]).toMatchObject({
        actor: 'panel', action: 'judge.settings', before: defaults, after: { ...defaults, enabled: false },
      })
      expect(audits.at(-1)).toMatchObject({ actor: 'panel', action: 'judge.settings', before: reloaded, after: newDefaults })
    } finally {
      db.close()
    }
  } finally {
    await close?.()
    await rm(dir, { recursive: true, force: true })
  }
})

it('validates the required state directory and applies plugin defaults', () => {
  expect(() => Config({ stateDir: 'relative' })).toThrow()
  expect(() => Config({})).toThrow()
  expect(Config({ stateDir: '/fleet' })).toMatchObject({
    stateDir: '/fleet', maxConcurrent: 4, pools: { codex: 2, agy: 2, ds: 2 }, timeoutMs: 1_800_000, idleTimeoutMs: 600_000, baseRef: 'HEAD',
    codex: { effort: 'medium', sandbox: 'workspace-write' },
    agy: { timeoutMs: 900_000 },
    ds: { provider: 'deepseek-account', reasoningEffort: 'high' },
    judge: { enabled: true, provider: 'deepseek-account', model: 'deepseek-flash',
      timeoutMs: 3_000, cacheTtlMs: 600_000, onUnavailable: 'deny', l3: { enabled: true, timeoutMs: 15_000 } },
    fallback: { enabled: false, from: 'codex', to: 'agy' },
  })
  expect(Config({ stateDir: '/fleet', maxConcurrent: 1, pools: { agy: 1 } })).toMatchObject({
    maxConcurrent: 1, pools: { codex: 2, agy: 1, ds: 2 },
  })
  expect(Config({ stateDir: '/fleet', maxDurationMs: 1234, timeoutMs: 999 })).toMatchObject({
    maxDurationMs: 1234, timeoutMs: 999, idleTimeoutMs: 600_000,
  })
  expect(Config({ stateDir: '/fleet', ds: { model: 'worker-model', reasoningEffort: 'low' } }).ds).toEqual({
    provider: 'deepseek-account', model: 'worker-model', reasoningEffort: 'low',
  })
  expect(Config({ stateDir: '/fleet', fallback: { enabled: false } }).fallback).toEqual({
    enabled: false, from: 'codex', to: 'agy',
  })
  expect(Config({ stateDir: '/fleet', fallback: { from: 'codex', to: 'agy' } }).fallback.enabled).toBe(false)
  expect(Config({ stateDir: '/fleet', fallback: { enabled: true } }).fallback).toEqual({
    enabled: true, from: 'codex', to: 'agy',
  })
  // @ts-expect-error Profile files can contain values outside the typed config.
  expect(() => Config({ stateDir: '/fleet', ds: { reasoningEffort: 'minimal' } })).toThrow()
  // @ts-expect-error Antigravity is the only supported fallback target.
  expect(() => Config({ stateDir: '/fleet', fallback: { to: 'ds' } })).toThrow()
  // @ts-expect-error Old profiles must select one of the supported policies.
  expect(() => Config({ stateDir: '/fleet', judge: { onUnavailable: 'allow' } })).toThrow(/onUnavailable.*deny.*escalate/)
})

it('rejects Codex auto-review with an explicit read-only sandbox on startup', async () => {
  const config = Config({ stateDir: '/fleet', codex: { autoReview: true, sandbox: 'read-only' } })
  await expect(apply({} as Context, config)).rejects.toThrow('codex.sandbox=read-only requires codex.autoReview=false')
})

it('preserves the dispatched read-only ceiling after restart and refuses Antigravity handoff', async () => {
  const stateDir = await tempDir('plugin-read-only')
  const root = hostAgent()
  let close: (() => Promise<void>) | undefined
  async function shutdown() {
    const dispose = close
    close = undefined
    await dispose?.()
  }
  const ctx = {
    agents: { list: () => [root.agent] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const timeout = failure('timeout', 'Codex stopped after the deadline', 'timeout')
  timeout.error.processStopped = true
  const failed = (result: RunResult): RunHandle => ({ externalId: '', async cancel() {}, done: Promise.resolve(result) })
  const resume = vi.spyOn(CodexAdapter.prototype, 'resume').mockResolvedValue(failed(failure('codex_error', 'Unexpected exit')))
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockResolvedValue(failed(timeout))
  const agy = vi.spyOn(AgyAdapter.prototype, 'start').mockResolvedValue(failed(timeout))
  try {
    const repo = await makeRepo(stateDir)
    const first = new FleetRuntime(ctx, Config({ stateDir, codex: { autoReview: false, sandbox: 'read-only' } }))
    first.mount()
    first.control({ paused: true })
    const { ticketId } = await root.call('fleet_delegate', { kind: 'codex', repo, brief: 'Read code' }) as { ticketId: string }
    expect(first.detail(ticketId)?.ticket).toMatchObject({ writeScope: 'read-only', initiatorSession: root.agent.id, policyRevision: 0 })
    await shutdown()
    const db = new TicketStore(join(stateDir, 'fleet.sqlite'))
    try {
      for (const [id, kind] of [['legacy', 'codex'], ['legacy-agy', 'agy']] as const) {
        db.createTicket({ id, kind, repo, cwd: repo, branch: 'main', title: id, brief: id })
      }
      const saved = await new WorktreeManager(stateDir).create({ repo, ticketId: 'saved', slug: 'saved' })
      const ticket = db.createTicket({ id: 'saved', kind: 'codex', repo, cwd: saved.dir, branch: saved.branch,
        title: 'Saved', brief: 'Read', writeScope: 'read-only' })
      const savedRun = db.beginRun(ticket, executionHostId)!
      db.updateRun(savedRun, { baseCommit: saved.baseCommit, externalId: 'saved-thread' })
      db.recoverRun(savedRun, 'gone')
      const handedOff = db.createTicket({ id: 'handoff', kind: 'codex', repo, cwd: repo, branch: 'main',
        title: 'Handoff', brief: 'Read', writeScope: 'workspace-write' })
      const runId = db.beginRun(handedOff, 'test-host')!
      db.handoffRun(runId, 'test-host', { from: 'codex', to: 'agy', code: 'provider_unavailable' })
    } finally {
      db.close()
    }
    const stillReadOnly = new FleetRuntime(ctx, Config({ stateDir, codex: { autoReview: false, sandbox: 'read-only' } }))
    stillReadOnly.mount()
    await vi.waitFor(() => expect(stillReadOnly.detail('handoff')).toMatchObject({
      ticket: { state: 'blocked', attempts: 0 }, report: { summary: expect.stringContaining('当前执行器无法保证工单的只读权限') },
    }))
    for (const id of ['legacy', 'legacy-agy']) {
      expect(stillReadOnly.detail(id)).toMatchObject({
        ticket: { state: 'blocked', attempts: 0 }, report: { summary: expect.stringContaining('旧工单未记录写权限') },
      })
    }
    expect(start).not.toHaveBeenCalled()
    await shutdown()

    const reopened = new FleetRuntime(ctx, Config({ stateDir, fallback: { enabled: true } }))
    reopened.mount()
    reopened.control({ pools: { codex: 1 }, paused: false })
    await vi.waitFor(() => expect(reopened.detail('saved')?.ticket.state).toBe('failed'))
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sandbox: 'read-only', autoReview: false }), 'saved-thread')
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ticketId, sandbox: 'read-only', autoReview: false }))
    expect(reopened.detail(ticketId)).toMatchObject({
      ticket: { state: 'failed', kind: 'codex', writeScope: 'read-only' },
      audit: expect.arrayContaining([expect.objectContaining({ action: 'fallback_denied', detail: expect.stringContaining('降级会放宽写权限') })]),
      trace: expect.arrayContaining([expect.objectContaining({ event: 'fallback_denied', reason: '降级会放宽写权限' })]),
    })
    expect(agy).not.toHaveBeenCalled()
  } finally {
    await shutdown()
    resume.mockRestore()
    start.mockRestore()
    agy.mockRestore()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('migrates a saved fail-open judge policy once and keeps its other overrides', async () => {
  const stateDir = await tempDir('plugin-judge-migration')
  const stateFile = join(stateDir, 'fleet.sqlite')
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const overrides = { enabled: false, provider: 'saved-provider', cacheTtlMs: 0, l3Enabled: false }
  try {
    const store = new TicketStore(stateFile)
    try {
      store.setSetting('fleet.judge', JSON.stringify({ ...overrides, onUnavailable: 'allow' }))
    } finally {
      store.close()
    }
    for (let boot = 0; boot < 2; boot++) {
      const runtime = new FleetRuntime(ctx, Config({ stateDir }))
      runtime.mount()
      expect(runtime.judgeSettings()).toMatchObject({ from: 'settings', settings: { ...overrides, onUnavailable: 'deny' } })
      await close?.()
      close = undefined
    }
    const db = new DatabaseSync(stateFile, { readOnly: true })
    try {
      const settings = db.prepare("SELECT value FROM settings WHERE key = 'fleet.judge'").get()
      expect(JSON.parse(String(settings?.value))).toEqual({ ...overrides, onUnavailable: 'deny' })
      const audit = db.prepare("SELECT value FROM settings WHERE key LIKE 'fleet.judge.audit.%'").all()
      expect(audit.map(({ value }) => JSON.parse(String(value)))).toEqual([expect.objectContaining({
        actor: 'host', action: 'judge.settings.migrate', before: { onUnavailable: 'allow' }, after: { onUnavailable: 'deny' },
      })])
    } finally {
      db.close()
    }
  } finally {
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('attaches to root agents and delegates and collects through the registered tools', async () => {
  const dir = await tempDir('plugin')
  const existing = hostAgent()
  const root = hostAgent()
  const child = hostAgent('parent')
  const listeners = new Map<string, (payload: { agent: typeof root.agent }) => void>()
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [existing.agent, child.agent] },
    on: (name: string, handler: (payload: { agent: typeof root.agent }) => void) => listeners.set(name, handler),
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  try {
    const repo = await makeRepo(dir)
    const stateDir = join(dir, 'state')
    await writeFile(join(dir, 'codex'), `#!${process.execPath}
      import { readFileSync, writeFileSync } from 'node:fs'
      const argv = process.argv.slice(2)
      if (argv[0] === '--version') { process.stdout.write('codex-cli test\\n'); process.exit(0) }
      if (argv[0] === 'features' && argv[1] === 'list') {
        process.stdout.write('multi_agent deprecated true\\nmulti_agent_v2 stable false\\n'); process.exit(0)
      }
      const args = process.argv.slice(2)
      const task = readFileSync(0, 'utf8')
      if (!task.startsWith(${JSON.stringify('[任务]   Create hello.txt\nExactly.\n\n[边界]')})) process.exit(2)
      process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'local-thread' }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { model: 'cli-model' } }) + '\\n')
      writeFileSync('hello.txt', 'hello\\n')
      writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ state: 'ready', summary: 'Created hello.txt' }))
    `, { mode: 0o700 })
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`)
    await apply(ctx, Config({ stateDir }))
    expect(existing.tools.size).toBe(10)
    listeners.get('agent/created')?.({ agent: root.agent })
    listeners.get('agent/created')?.({ agent: child.agent })
    expect(child.tools.size).toBe(0)
    expect(root.tools.get('fleet_delegate')?.parameters).toMatchObject({
      properties: { kind: { enum: ['codex', 'agy', 'ds'] } },
    })
    const { ticketId } = await root.call('fleet_delegate', {
      kind: 'codex', brief: '  Create hello.txt\nExactly.', repo, note: 'For audit',
    }) as { ticketId: string }
    const reader = new TicketStore(join(stateDir, 'fleet.sqlite'))
    try {
      expect(reader.getTicket(ticketId)).toMatchObject({
        writeScope: 'workspace-write', initiatorSession: root.agent.id, policyRevision: 0,
      })
    } finally {
      reader.close()
    }
    await vi.waitFor(async () => {
      const status = await root.call('fleet_status', { ticketId })
      expect(status, JSON.stringify(status)).toMatchObject({ tickets: [{ id: ticketId, state: 'ready' }] })
    })
    const collected = await root.call('fleet_collect', { ticketId }) as { artifacts: [{ path: string }] }
    expect(collected).toEqual({
      state: 'ready', mode: 'implement', summary: 'Created hello.txt', usage: { model: 'cli-model' },
      artifacts: [{ kind: 'diff', path: expect.any(String),
        diff: { commits: '', staged: '', unstaged: '', untracked: 'hello.txt\n' } }],
      reportId: expect.any(String), runId: expect.any(String), generation: 1,
    })
    expect(collected.artifacts[0].path).toMatch(new RegExp(`/reports/${ticketId}\\.[a-f0-9-]+\\.diff\\.txt$`))
    expect(await readFile(collected.artifacts[0].path, 'utf8')).toContain('?? hello.txt')
    const { events } = await root.call('fleet_trace', { ticketId }) as { events: { event: string }[] }
    expect(events.map(({ event }) => event)).toEqual(['finished', 'report', 'model_reported', 'started', 'launch', 'queued', 'delegate'])
    expect(events.find(({ event }) => event === 'model_reported')).toMatchObject({ model: 'cli-model', modelSource: 'config' })
    expect(events.find(({ event }) => event === 'launch')).toMatchObject({
      promptVersion: templateVersion, promptFragments: ['base'], packageVersion: expect.any(String),
    })
    expect(JSON.stringify(events)).not.toMatch(/Create hello\.txt|Created hello\.txt|For audit/)
    expect(await root.call('fleet_trace', { ticketId: 'unknown' })).toEqual({ events: [] })
    expect(await root.call('fleet_cancel', { ticketId, reason: 'Done' })).toEqual({ cancelled: false })
  } finally {
    await close?.()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
  expect(root.tools.size).toBe(0)
})

const unknownCatalog: CatalogSourceStatus = { state: 'error', updatedAt: null }
const noCatalog = {
  current: (): ModelCatalog => ({ codex: [], agy: [], ds: [] }),
  status: () => ({ codex: unknownCatalog, agy: unknownCatalog, ds: unknownCatalog }),
  async refresh() {},
}

it('reads saved overrides on the next launch without changing an active run', async () => {
  const dir = await tempDir('plugin-prompt')
  const stateDir = join(dir, 'state')
  const cleanup: (() => Promise<void>)[] = []
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { cleanup.push(setup()) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const report = { state: 'ready', summary: 'Fake executor finished' } as const
  const result: RunResult = { ok: true, finalText: JSON.stringify(report), report }
    const first = Promise.withResolvers<RunResult>()
  const start = vi.spyOn(CodexAdapter.prototype, 'start')
    .mockResolvedValue({ externalId: 'next', done: Promise.resolve(result), async cancel() {} })
    .mockResolvedValueOnce({ externalId: 'first', done: first.promise, async cancel() { first.resolve(result) } })
  try {
    const repo = await makeRepo(dir)
    const config = Config({ stateDir, maxConcurrent: 1, deliver: { enabled: false }, codex: { model: 'profile-model', effort: 'medium' } })
    const panel = new FleetRuntime(ctx, config, undefined, noCatalog)
    const execution = new FleetRuntime(ctx, config, undefined, noCatalog)
    panel.mount()
    execution.mount()
    const signal = new AbortController().signal
    const active = execution.delegate({ brief: 'Original', kind: 'codex', repo }, signal, 'root').ticketId
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    expect(execution.detail(active)).toMatchObject({ promptVersion: templateVersion, promptRevision: 0, overrides: [] })
    const originalConfig = { model: 'profile-model', effort: 'medium', modelSource: 'config', effortSource: 'config' }
    expect(execution.detail(active)?.executionConfig).toEqual(originalConfig)

    const update = panel.updatePromptSettings({
      boundary: { text: 'Only edit {cwd}.', baseVersion: defaultVersions.boundary },
      verification: { text: 'Use pnpm check.', baseVersion: defaultVersions.verification },
      teamNotes: 'Record the test result.', expectedRevision: 0,
    })
    expect(update.status).toBe(200)
    expect(panel.updateModelSettings({ codex: { model: 'panel-model', effort: 'low' }, expectedRevision: 0 }).status).toBe(200)
    const next = execution.delegate({ brief: 'Next', kind: 'codex', repo, model: 'ticket-model' }, signal, 'root').ticketId
    expect(start).toHaveBeenCalledOnce()
    expect(execution.detail(active)).toMatchObject({ ticket: { state: 'running' }, promptVersion: templateVersion, promptRevision: 0 })
    expect(execution.detail(active)?.executionConfig).toEqual(originalConfig)
    expect(start.mock.calls[0][0].prompt).not.toContain('[团队约定]')

    first.resolve(result)
    await vi.waitFor(() => expect(execution.detail(next)?.ticket.state).toBe('ready'))
    const { cwd, prompt } = start.mock.calls[1][0]
    expect(start.mock.calls[1][0]).toMatchObject({ model: 'ticket-model', effort: 'low' })
    expect(prompt).toBe(`[任务] Next\n\n[边界] Only edit ${cwd}.\n` +
      `共享配置默认只读。修改须由 ownedPaths 覆盖，新增须列明文件路径。\n` +
      `[验证] Use pnpm check.\n[团队约定] Record the test result.\n\n${reportContract}`)
    const metadata = { promptVersion: expect.not.stringMatching(templateVersion), promptRevision: 1, overrides: ['boundary', 'verification', 'team'] }
    expect(execution.detail(next)).toMatchObject(metadata)
    const resolved = { model: 'ticket-model', effort: 'low', modelSource: 'ticket', effortSource: 'panel' }
    expect(execution.detail(next)?.executionConfig).toEqual(resolved)
    expect(execution.trace(next).events.find(({ event }) => event === 'launch')).toMatchObject({ ...metadata, ...resolved })
    expect(execution.detail(active)).toMatchObject({ promptVersion: templateVersion, promptRevision: 0, overrides: [] })
  } finally {
    first.resolve(result)
    for (const close of cleanup.reverse()) await close()
    start.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it('dispatches with the initiating session settings at launch and keeps earlier run sources', async () => {
  const dir = await tempDir('plugin-session-models')
  const root = hostAgent()
  const other = hostAgent(undefined, 'other-session')
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent, other.agent] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const report = { state: 'ready', summary: 'Test completed' } as const
  const result: RunResult = { ok: true, finalText: JSON.stringify(report), report }
  const start = vi.spyOn(CodexAdapter.prototype, 'start')
    .mockResolvedValue({ externalId: 'test-thread', done: Promise.resolve(result), async cancel() {} })
  try {
    const repo = await makeRepo(dir)
    const config = Config({ stateDir: join(dir, 'state'), maxConcurrent: 1, deliver: { enabled: false } })
    const catalog: ModelCatalog = { codex: [{ id: 'low-only', name: 'Low only', efforts: ['low'] }], agy: [], ds: [] }
    const runtime = new FleetRuntime(ctx, config, undefined, { ...noCatalog, current: () => catalog })
    runtime.mount()
    runtime.control({ paused: true })
    runtime.updateModelSettings({ codex: { model: 'panel-model', effort: 'low' } })
    runtime.updateSessionModelSettings(root.agent.id, { codex: { model: 'before', effort: 'high' } })
    const delegate = async (agent: typeof root, brief: string, model?: string) => (await agent.call('fleet_delegate', {
      kind: 'codex', brief, repo, ...(model && { model }),
    }) as { ticketId: string }).ticketId
    const first = await delegate(root, 'Session defaults')
    const explicit = await delegate(root, 'Ticket override', 'ticket-model')
    const unrelated = await delegate(other, 'Other session')
    runtime.updateJudgeSettings({ enabled: false })
    const incompatible = await delegate(root, 'Incompatible override', 'low-only')
    expect(runtime.detail(first)?.ticket).toMatchObject({ initiatorSession: root.agent.id, model: undefined, effort: undefined })
    runtime.updateSessionModelSettings(root.agent.id, { codex: { model: 'session-model' } })
    runtime.control({ paused: false })

    await vi.waitFor(() => {
      for (const id of [first, explicit, unrelated]) expect(runtime.detail(id)?.ticket.state).toBe('ready')
      expect(runtime.detail(incompatible)).toMatchObject({ ticket: { state: 'failed', attempts: 0, currentRunId: undefined },
        report: { summary: expect.stringMatching(/low-only（来源 工单）.*high（来源 会话）.*可用档位 low/) } })
    })
    expect(start.mock.calls.map(([spec]) => [spec.model, spec.effort])).toEqual([
      ['session-model', 'high'], ['ticket-model', 'high'], ['panel-model', 'low'],
    ])
    const session = { model: 'session-model', effort: 'high', modelSource: 'session', effortSource: 'session' }
    expect(runtime.detail(first)?.executionConfig).toEqual(session)
    expect(runtime.detail(explicit)?.executionConfig).toEqual({ ...session, model: 'ticket-model', modelSource: 'ticket' })
    expect(runtime.detail(unrelated)?.executionConfig).toMatchObject({ modelSource: 'panel', effortSource: 'panel' })
    expect(runtime.trace(first).events.find(({ event }) => event === 'launch')).toMatchObject(session)
    expect(runtime.trace(incompatible).events.some(({ event }) => event === 'launch')).toBe(false)
    const failed = runtime.detail(incompatible)!
    expect(failed.ticket.policyRevision).toBeGreaterThan(0)
    expect(failed.retryModel).toMatchObject({ settings: { model: 'low-only' }, inherited: session })
    const retry = { requestId: 'clear', expectedGeneration: failed.ticket.generation, expectedRunId: null }
    expect(runtime.retry(incompatible, { ...retry, overrides: { model: 'low-only', effort: null } }))
      .toMatchObject({ status: 409, code: 'model_effort_unsupported' })
    expect(runtime.detail(incompatible)?.ticket.model).toBe('low-only')
    expect(runtime.retry(incompatible, { ...retry, overrides: { model: null, effort: null } }).status).toBe(200)
    await vi.waitFor(() => expect(runtime.detail(incompatible)?.ticket.state).toBe('ready'))
    expect(runtime.detail(incompatible)).toMatchObject({
      executionConfig: session,
      permissions: [
        { generation: 2, snapshot: { judgeRevision: failed.ticket.policyRevision, codexMode: 'auto-review' } },
        { generation: 1, snapshot: null },
      ],
    })
    runtime.updateSessionModelSettings(root.agent.id, {}, true)
    expect(runtime.detail(first)?.executionConfig).toEqual(session)
  } finally {
    await close?.()
    start.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each(['failed', 'blocked', 'waiting', 'ready'] as const)('continues a %s ticket once after a paused host restarts', async (state) => {
  const dir = await tempDir('plugin-continuation')
  const stateDir = join(dir, 'state')
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [] },
    on: () => () => {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const report = { state, summary: 'Previous turn summary' } as const
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(async (spec) => {
    spec.onEvent({ type: 'started', externalId: 'original-thread' })
    await writeFile(join(spec.cwd, 'partial.txt'), 'existing edit')
    return { externalId: 'original-thread', done: Promise.resolve({ ok: true, finalText: '{}', report }), async cancel() {} }
  })
  const resume = vi.spyOn(CodexAdapter.prototype, 'resume').mockImplementation(async (spec, externalId) => {
    expect(await readFile(join(spec.cwd, 'partial.txt'), 'utf8')).toBe('existing edit')
    const report = { state: 'ready', summary: 'Finished on the original branch' } as const
    return { externalId, done: Promise.resolve({ ok: true, finalText: '{}', report }), async cancel() {} }
  })
  try {
    const repo = await makeRepo(dir)
    const config = Config({ stateDir })
    const first = new FleetRuntime(ctx, config, undefined, noCatalog)
    first.mount()
    const brief = '  Original brief.\nKeep its formatting.  '
    const selection = { model: 'persisted-model', effort: 'xhigh' } as const
    const { ticketId } = first.delegate({ kind: 'codex', repo, brief, ...selection }, new AbortController().signal, 'root-session')
    await vi.waitFor(() => expect(first.detail(ticketId)?.ticket.state).toBe(state))
    const { ticket: before } = first.detail(ticketId)!
    first.control({ paused: true })
    const requestId = 'same-request'
    const text = '  Finish the fixture.\nKeep its formatting.  '
    const submit = (runtime: FleetRuntime) => state === 'failed'
      ? runtime.retry(ticketId, requestId) : runtime.appendInput(ticketId, { requestId, text })
    const generation = before.generation + 1
    const accepted = { status: 200, result: { ticketId, requestId, generation } }
    expect(submit(first)).toEqual(accepted)
    expect(submit(first)).toEqual(accepted)
    expect(first.control().load.queued).toBe(1)
    expect(resume).not.toHaveBeenCalled()
    await close?.()
    close = undefined

    const restarted = new FleetRuntime(ctx, config, undefined, noCatalog)
    restarted.mount()
    restarted.updateModelSettings({ codex: { model: 'new-panel-model', effort: 'low' } })
    expect(submit(restarted)).toEqual(accepted)
    expect(restarted.control().load.queued).toBe(1)
    restarted.control({ paused: false })
    const fragment = state === 'failed' ? 'retry' : 'input'
    await vi.waitFor(() => expect(restarted.detail(ticketId)).toMatchObject({
      ticket: { state: 'ready', generation, cwd: before.cwd, branch: before.branch, externalId: 'original-thread', brief },
      report: { summary: 'Finished on the original branch' },
      promptFragments: ['base', 'recovery', fragment],
      executionConfig: { ...selection, modelSource: 'ticket', effortSource: 'ticket' },
    }))
    expect(start).toHaveBeenCalledTimes(1)
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ticketId, cwd: before.cwd, ...selection }), 'original-thread')
    const prompt = resume.mock.calls[0][0].prompt
    expect(prompt).toContain(state === 'failed' ? `[重试] 上一次失败：${report.summary}` : `[补充] ${text}\n`)
    expect(prompt).toContain(`[任务] ${brief}\n\n[边界]`)
    expect(submit(restarted)).toEqual(accepted)
    expect(restarted.trace(ticketId).events.filter(({ event }) => event === fragment))
      .toMatchObject([{ event: fragment, generation }])
  } finally {
    await close?.()
    start.mockRestore()
    resume.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it('keeps fleet_answer root-only and rejects stale attention without queueing a run', async () => {
  const stateDir = await tempDir('plugin-answer-scope')
  const root = hostAgent()
  const denied = [hostAgent(root.agent.id, 'child'), hostAgent(undefined, 'fleet-verifier-test'), hostAgent(undefined, 'fleet-worker')]
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent, ...denied.map(host => host.agent)] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const path = join(stateDir, 'fleet.sqlite')
  const store = new TicketStore(path)
  try {
    const runtime = new FleetRuntime(ctx, Config({ stateDir }))
    runtime.mount()
    runtime.control({ paused: true })
    const ticketId = 'blocked'
    for (const id of [ticketId, 'second']) {
      store.createTicket({ id, kind: 'codex', repo: stateDir, cwd: join(stateDir, id), branch: id,
        title: 'Test', brief: 'Test', initiatorSession: root.agent.id })
    }
    const block = (ticketId: string, text: string) => {
      const runId = store.beginRun(store.getTicket(ticketId)!, 'test-host')!
      store.finishRun(runId, 'blocked', { state: 'blocked', summary: text, question: { text } }, text)
      return { ticketId, attentionId: store.pendingAttention(ticketId)!.attentionId, answer: 'Yes', requestId: 'request' }
    }
    const old = block(ticketId, 'First?')
    const second = block('second', 'Another ticket?')
    expect(await root.call('fleet_answer', { ...old, ticketId: second.ticketId })).toMatchObject({ status: 400 })
    for (const host of denied) {
      expect(host.tools.has('fleet_answer')).toBe(false)
      expect(runtime.answer(ticketId, old, host.agent as unknown as Agent)).toMatchObject({ status: 403 })
    }
    store.updateTicket(ticketId, { state: 'queued' })
    const current = block(ticketId, 'Replacement?')
    expect(await root.call('fleet_answer', old)).toMatchObject({ status: 409 })
    expect(await root.call('fleet_collect', { ticketId })).toMatchObject({
      question: { text: 'Replacement?' }, attentionId: current.attentionId,
    })
    store.updateTicket(ticketId, { state: 'failed' })
    expect(await root.call('fleet_answer', current)).toMatchObject({ status: 409 })
    store.updateTicket(ticketId, { state: 'blocked' })
    const db = new DatabaseSync(path)
    try {
      db.prepare('UPDATE tickets SET generation = generation + 1 WHERE id = ?').run(ticketId)
    } finally {
      db.close()
    }
    expect(await root.call('fleet_answer', current)).toMatchObject({ status: 409 })
    expect(runtime.control().load.queued).toBe(0)
    expect(store.listAudit(ticketId, 20).some(row => row.action === 'answer')).toBe(false)
    expect(await root.call('fleet_answer', second)).toMatchObject({ status: 200 })
    expect(await root.call('fleet_answer', { ...second, ticketId })).toMatchObject({ status: 409 })
    expect(runtime.control().load.queued).toBe(1)
  } finally {
    store.close()
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('answers once via fleet_answer, restarts a paused runtime and resumes the same ticket for the root session', async () => {
  const dir = await tempDir('plugin-answer')
  const stateDir = join(dir, 'state')
  const root = hostAgent()
  const other = hostAgent(undefined, 'other')
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent, other.agent] },
    on: () => () => {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const delivery = Promise.withResolvers<RunResult>()
  const question = { text: 'Keep the existing edit?', options: ['Yes', 'No'] }
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(async (spec) => {
    spec.onEvent({ type: 'started', externalId: 'original-thread' })
    await writeFile(join(spec.cwd, 'partial.txt'), 'existing edit')
    const report = { state: 'blocked', summary: 'Waiting for a decision', question } as const
    return { externalId: 'original-thread', done: Promise.resolve({ ok: true, finalText: '{}', report }), async cancel() {} }
  })
  const resume = vi.spyOn(CodexAdapter.prototype, 'resume').mockImplementation(async (_spec, externalId) => ({
    externalId, done: delivery.promise, async cancel() { delivery.resolve(failure('cancelled', 'Test cleanup')) },
  }))
  try {
    const repo = await makeRepo(dir)
    const config = Config({ stateDir })
    const first = new FleetRuntime(ctx, config)
    first.mount()
    const brief = '  Original brief.\nKeep its formatting.  '
    const { ticketId } = first.delegate({ kind: 'codex', repo, brief }, new AbortController().signal, root.agent.id)
    await vi.waitFor(() => expect(first.detail(ticketId)?.ticket.state).toBe('blocked'))
    const blocked = first.detail(ticketId)!
    expect(blocked).toMatchObject({ promptVersion: templateVersion, promptFragments: ['base'], packageVersion: expect.any(String) })
    const { attentionId } = await root.call('fleet_collect', { ticketId }) as { attentionId: string }
    expect(attentionId).toBe(blocked.attention!.attentionId)
    expect(blocked.attention).toMatchObject({ question: question.text, options: question.options })
    expect(await root.call('fleet_status', { needs: true })).toMatchObject({
      total: 1, tickets: [{ id: ticketId, stage: 'attention', initiatorSession: root.agent.id }],
    })
    expect(first.status({ initiatorSession: 'another-session', needs: true })).toEqual({ total: 0, running: 0, tickets: [] })
    expect(first.answer(ticketId, { attentionId: 'unknown', requestId: 'unknown', answer: 'Yes' })).toEqual({ status: 404 })

    first.control({ paused: true })
    const body = { attentionId, requestId: 'same-request', answer: '  Yes.\nKeep the edit.  ' }
    const args = { ticketId, ...body }
    const answer = (override = {}) => root.call('fleet_answer', { ...args, ...override })
    for (const invalid of [{ global: true }, { extra: 1 }, { answer: '' }, { answer: '  ' }, { answer: '界'.repeat(44_000) },
      { ticketId: ' ' }, { attentionId: ' ' }, { requestId: ' ' }, { requestId: undefined }, { answer: true }]) {
      expect(await answer(invalid)).toMatchObject({ status: 400 })
    }
    expect(await other.call('fleet_answer', args)).toMatchObject({ status: 400 })
    expect(await answer({ attentionId: 'unknown' })).toMatchObject({ status: 400 })
    expect(first.detail(ticketId)?.attention).toEqual(blocked.attention)
    const accepted = await answer()
    const generation = blocked.ticket.generation + 1
    expect(accepted).toEqual({ status: 200, result: { ticketId, attentionId, requestId: body.requestId, generation } })
    expect(await answer()).toEqual(accepted)
    expect(first.answer(ticketId, body)).toEqual(accepted)
    expect(await other.call('fleet_answer', args)).toMatchObject({ status: 400 })
    expect(await answer({ answer: 'No' })).toMatchObject({ status: 409 })
    expect(await answer({ attentionId: 'different' })).toMatchObject({ status: 409 })
    expect(await answer({ requestId: 'another-request' })).toMatchObject({ status: 409 })
    expect(await root.call('fleet_collect', { ticketId })).not.toHaveProperty('attentionId')
    expect(first.answer(ticketId, { ...body, answer: 'No' })).toEqual({ status: 409 })
    expect(first.answer(ticketId, { ...body, requestId: 'another-request' })).toEqual({ status: 409 })
    expect(first.status({ needs: true })).toEqual({ total: 0, tickets: [] })
    expect(first.detail(ticketId)?.ticket).toMatchObject({
      id: ticketId, state: 'queued', generation, currentRunId: undefined, attempts: 0,
      kind: 'codex', repo, brief, cwd: blocked.ticket.cwd, branch: blocked.ticket.branch, externalId: 'original-thread',
    })
    expect(resume).not.toHaveBeenCalled()
    await close?.()
    close = undefined

    const restarted = new FleetRuntime(ctx, config)
    restarted.mount()
    expect(await answer()).toEqual(accepted)
    expect(restarted.control().load.queued).toBe(1)
    restarted.control({ paused: false })
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1))
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ ticketId, cwd: blocked.ticket.cwd }), 'original-thread')
    expect(resume.mock.calls[0][0].prompt).toContain(
      `[补充] 上一轮的问题：${question.text}\n[补充] 用户回答：${body.answer}\n[任务] ${brief}\n\n[边界]`,
    )
    expect(restarted.detail(ticketId)?.ticket).toMatchObject({
      state: 'running', generation, attempts: 1, currentRunId: expect.any(String),
    })
    expect(restarted.detail(ticketId)).toMatchObject({ promptVersion: templateVersion, promptFragments: ['base', 'recovery', 'answer'] })
    const trace = JSON.stringify(restarted.trace(ticketId).events)
    for (const text of [brief, question.text, body.answer]) expect(trace).not.toContain(JSON.stringify(text).slice(1, -1))
    expect(restarted.detail(ticketId)?.ticket.currentRunId).not.toBe(blocked.ticket.currentRunId)
    expect(restarted.answer(ticketId, { ...body, requestId: 'while-running' })).toEqual({ status: 409 })
    expect(await answer()).toEqual(accepted)
    const report = { state: 'ready', summary: 'Finished on the original branch' } as const
    delivery.resolve({ ok: true, finalText: '{}', report })
    await vi.waitFor(() => expect(restarted.detail(ticketId)?.ticket.state).toBe('ready'))
    expect(await root.call('fleet_collect', { ticketId })).toMatchObject(report)
    expect(await root.call('fleet_status', { ticketId })).toMatchObject({
      tickets: [{ id: ticketId, stage: 'readyUnreviewed' }],
    })
    expect(restarted.markRead(ticketId, restarted.detail(ticketId)!.reportId!)).toBe(200)
    expect(restarted.status({ needs: true })).toEqual({ total: 0, tickets: [] })
    expect(restarted.detail(ticketId)?.audit.filter(({ action }) => action === 'answer')).toEqual([
      expect.objectContaining({ actor: 'host', detail: JSON.stringify({ attentionId, requestId: body.requestId }) }),
    ])
    expect(await readFile(join(blocked.ticket.cwd, 'partial.txt'), 'utf8')).toBe('existing edit')
    expect(start).toHaveBeenCalledTimes(1)
    expect(resume).toHaveBeenCalledTimes(1)
  } finally {
    await close?.()
    start.mockRestore()
    resume.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it('hands the same worktree to Antigravity and exposes the fallback in Fleet status, detail and trace', async () => {
  const dir = await tempDir('plugin-fallback')
  const stateDir = join(dir, 'state')
  const root = hostAgent()
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent] }, on: () => {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  try {
    const repo = await makeRepo(dir)
    await writeFile(join(dir, 'codex'), `#!${process.execPath}
      import { writeFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      if (argv[0] === '--version') { process.stdout.write('codex-cli test\\n'); process.exit(0) }
      if (argv[0] === 'features' && argv[1] === 'list') {
        process.stdout.write('multi_agent deprecated true\\nmulti_agent_v2 stable false\\n'); process.exit(0)
      }
      if (process.argv[2] === 'debug') process.exit(1);
      writeFileSync('partial.txt', process.cwd());
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread' }));
      console.error('HTTP 401: authentication failed');
      process.exitCode = 1;
    `, { mode: 0o700 })
    await writeFile(join(dir, 'agy'), `#!${process.execPath}
      import { readFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const argv = process.argv.slice(2);
      if (argv[0] === '--version') { console.log('agy 1.5.31'); process.exit(0) }
      if (argv[0] === 'acp' && argv[1] === '--help') { console.log('--stdio'); process.exit(0) }
      if (process.argv[2] === 'models') process.exit(1);
      const send = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
      createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        let result;
        if (method === 'initialize') result = { agentInfo: { name: 'Antigravity ACP Server' } };
        else if (method === 'session/new' && params.cwd === process.cwd()) result = { sessionId: 'agy-session' };
        else if (method === 'session/set_model' && params.modelId === 'panel-agy') result = {};
        else if (method === 'session/set_model') process.exit(2);
        else if (method === 'session/prompt' && readFileSync('partial.txt', 'utf8') === process.cwd() &&
          params.prompt[0].text.startsWith('[降级] 上一个执行器（codex）以 provider_unavailable 失败。')) {
          const report = JSON.stringify({ state: 'ready', summary: 'Continued existing work' });
          send({ method: 'session/update', params: { sessionId: 'agy-session', update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: report },
          } } });
          result = { stopReason: 'end_turn' };
        } else process.exit(2);
        send({ id, result });
      });
    `, { mode: 0o700 })
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`)
    const runtime = new FleetRuntime(ctx, Config({ stateDir, fallback: { enabled: true, from: 'codex', to: 'agy' } }))
    runtime.mount()
    runtime.updateModelSettings({ agy: { model: 'panel-agy' } })
    const { ticketId } = await root.call('fleet_delegate', {
      kind: 'codex', repo, brief: 'Continue here', model: 'codex-only', effort: 'xhigh',
    }) as { ticketId: string }
    const display = { kind: 'agy', fallbackFrom: 'codex', kindLabel: 'agy（from codex）' }
    await vi.waitFor(async () => expect(await root.call('fleet_status', { ticketId })).toMatchObject({
      tickets: [{ id: ticketId, ...display, state: 'ready', summary: 'Continued existing work' }],
    }))
    const { dir: cwd, branch } = new WorktreeManager(stateDir).location({ ticketId, slug: 'continue-here' })
    expect(runtime.detail(ticketId)).toMatchObject({ kindLabel: display.kindLabel, ticket: {
      cwd, branch, kind: 'agy', fallbackFrom: 'codex', externalId: 'agy-session', attempts: 1, model: 'codex-only', effort: 'xhigh',
    }, executionConfig: { model: 'panel-agy', effort: null, modelSource: 'panel', effortSource: null } })
    expect((await git(repo, ['branch', '--list', '--format=%(refname:short)', 'fleet/*'])).trim()).toBe(branch)
    expect(await root.call('fleet_trace', { ticketId })).toMatchObject({ events: expect.arrayContaining([
      expect.objectContaining({ event: 'fallback', from: 'codex', to: 'agy', code: 'provider_unavailable', category: 'provider',
        message: 'model dropped on fallback' }),
    ]) })
  } finally {
    await close?.()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it('restores paused dispatch and limits before requeuing tickets, then dispatches serially on resume', async () => {
  const dir = await tempDir('plugin-control')
  const stateDir = join(dir, 'state')
  const root = hostAgent()
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent] }, on: () => {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const complete = new Map<string, () => void>()
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(async ({ ticketId }) => {
    const { promise, resolve } = Promise.withResolvers<RunResult>()
    complete.set(ticketId, () => resolve({ ok: true, finalText: '{}', report: { state: 'ready', summary: ticketId } }))
    return {
      externalId: ticketId, done: promise,
      async cancel(reason) { resolve(failure('cancelled', reason)) },
    }
  })
  try {
    const repo = await makeRepo(dir)
    await apply(ctx, Config({ stateDir }))
    expect(await root.call('fleet_control', {})).toMatchObject({
      paused: false, limits: { maxConcurrent: 4, pools: { codex: 2, agy: 2, ds: 2 } },
    })
    const limits = { maxConcurrent: 1, pools: { codex: 2, agy: 3, ds: 2 } }
    expect(await root.call('fleet_control', { global: true, paused: true, maxConcurrent: 1, pools: { agy: 3 } }))
      .toMatchObject({ paused: true, limits })
    const { ticketId: first } = await root.call('fleet_delegate', { brief: 'First', kind: 'codex', repo }) as { ticketId: string }
    const { ticketId: second } = await root.call('fleet_delegate', { brief: 'Second', kind: 'codex', repo }) as { ticketId: string }
    expect(await root.call('fleet_status', {})).toMatchObject({ total: 2, tickets: [
      { id: second, state: 'queued' }, { id: first, state: 'queued' },
    ] })
    expect(start).not.toHaveBeenCalled()

    const shutdown = close
    close = undefined
    await shutdown?.()
    await apply(ctx, Config({ stateDir, maxConcurrent: 5 }))
    expect(await root.call('fleet_control', {})).toEqual({
      paused: true, limits, load: { active: 0, byKind: { codex: 0, agy: 0, ds: 0 }, queued: 2 },
    })
    expect(start).not.toHaveBeenCalled()
    expect(await root.call('fleet_control', { global: true, paused: false })).toMatchObject({
      pressure: { remaining: 0, reasons: { global: 1 } },
      paused: false, limits, load: { active: 1, byKind: { codex: 1, agy: 0, ds: 0 }, queued: 1 },
    })
    await vi.waitFor(() => expect([...complete.keys()]).toEqual([first]))
    expect(await root.call('fleet_control', { global: true, paused: true, maxConcurrent: 2 })).toMatchObject({
      paused: true, limits: { maxConcurrent: 2 }, load: { active: 1, queued: 1 },
    })
    expect(await root.call('fleet_control', { global: true, paused: false, maxConcurrent: 1 })).toMatchObject({
      paused: false, limits, load: { active: 1, queued: 1 },
    })
    expect(await root.call('fleet_status', { ticketId: second })).toMatchObject({ tickets: [{ state: 'queued' }] })
    complete.get(first)?.()
    await vi.waitFor(() => expect([...complete.keys()]).toEqual([first, second]))
    complete.get(second)?.()
    await vi.waitFor(async () => {
      expect(await root.call('fleet_status', {})).toMatchObject({ tickets: [
        { id: second, state: 'ready' }, { id: first, state: 'ready' },
      ] })
    })
  } finally {
    await close?.()
    start.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it('dispatches preserved queued and newly verified blocked tickets once after an unpaused restart', async () => {
  const dir = await tempDir('plugin-recheck')
  const stateDir = join(dir, 'state')
  const root = hostAgent()
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent] }, on: () => {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const order: string[] = []
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(async ({ ticketId }) => {
    order.push(ticketId)
    const { promise, resolve } = Promise.withResolvers<RunResult>()
    return {
      externalId: ticketId,
      done: order.length === 1 ? promise : Promise.resolve({
        ok: true, finalText: '{}', report: { state: 'ready', summary: ticketId },
      }),
      async cancel(reason) { resolve(failure('cancelled', reason)) },
    }
  })
  try {
    const repo = await makeRepo(dir)
    const config = Config({ stateDir, maxConcurrent: 1 })
    await apply(ctx, config)
    const { ticketId: running } = await root.call('fleet_delegate', { brief: 'Running', kind: 'codex', repo }) as { ticketId: string }
    await vi.waitFor(() => expect(order).toEqual([running]))
    const { ticketId: queued } = await root.call('fleet_delegate', { brief: 'Queued', kind: 'codex', repo }) as { ticketId: string }
    expect(await root.call('fleet_control', {})).toMatchObject({ paused: false, load: { active: 1, queued: 1 } })
    const shutdown = close
    close = undefined
    await shutdown?.()

    const blocked = 'blocked-on-restart'
    const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
    try {
      expect(store.getTicket(running)?.state).toBe('cancelled')
      expect(store.getTicket(queued)).toMatchObject({ state: 'queued', attempts: 0, generation: 0 })
      const manager = new WorktreeManager(stateDir)
      const { dir: cwd, branch, baseCommit } = await manager.create({ repo, ticketId: blocked, slug: blocked })
      const target = store.createTicket({ id: blocked, repo, cwd, branch, kind: 'codex', title: blocked, brief: blocked })
      const oldRun = store.beginRun(target, executionHostId)!
      const { pid, pidStart } = processIdentity(process.pid)!
      expect(store.updateRun(oldRun, { baseCommit, pid, pidStart: String(BigInt(pidStart) + 1n) })).toBe(true)
      expect(store.recoverRun(oldRun, 'unknown')).toBe(true)
      expect(store.listTickets({ state: 'running' })).toEqual([])

      await apply(ctx, config)
      await vi.waitFor(() => {
        expect(store.getTicket(queued)).toMatchObject({ state: 'ready', attempts: 1, generation: 1 })
        expect(store.getTicket(blocked)).toMatchObject({ state: 'ready', attempts: 2, generation: 2 })
      })
      expect(store.getRun(oldRun)).toMatchObject({ outcome: 'recovered' })
      expect(order).toEqual([running, queued, blocked])
    } finally {
      store.close()
    }
  } finally {
    await close?.()
    start.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it('isolates recovery write and audit failures and cancels persisted queued work before startup dispatch', async () => {
  const dir = await tempDir('plugin-isolated-recovery')
  const stateDir = join(dir, 'state')
  const path = join(stateDir, 'fleet.sqlite')
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [] }, on: () => {}, logger,
    effect: (setup: () => () => Promise<void>) => { close = setup() },
  } as unknown as Context
  const firstProbe = Promise.withResolvers<RunProbe>()
  const probe = vi.spyOn(await import('../src/executors/process.ts'), 'probeProcess')
    .mockReturnValueOnce(firstProbe.promise).mockResolvedValue('gone')
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(async ({ ticketId }) => ({
    externalId: ticketId, async cancel() {},
    done: Promise.resolve({ ok: true, finalText: '{}', report: { state: 'ready', summary: ticketId } }),
  }))
  try {
    const repo = await makeRepo(dir)
    const manager = new WorktreeManager(stateDir)
    await mkdir(stateDir)
    const store = new TicketStore(path)
    try {
      function seed(id: string) {
        const { dir: cwd, branch } = manager.location({ ticketId: id, slug: id })
        return store.createTicket({ id, repo, cwd, branch, kind: 'codex', title: id, brief: id })
      }
      const badRun = store.beginRun(seed('bad-running'), 'old-host')!
      store.updateTicket(seed('bad-legacy').id, { state: 'running' })
      store.updateTicket(seed('good-legacy').id, { state: 'running' })
      const goodRun = store.beginRun(seed('good-running'), 'old-host')!
      const badBlocked = store.beginRun(seed('bad-blocked'), 'old-host')!
      const goodBlocked = store.beginRun(seed('good-blocked'), 'old-host')!
      const recovered = store.beginRun(seed('queued-with-run'), 'old-host')!
      for (const run of [goodRun, goodBlocked, recovered]) {
        const id = store.getRun(run)!.ticketId
        const { baseCommit } = await manager.create({ repo, ticketId: id, slug: id })
        store.updateRun(run, { baseCommit })
      }
      expect(store.recoverRun(badBlocked, 'alive')).toBe(true)
      expect(store.recoverRun(goodBlocked, 'unknown')).toBe(true)
      expect(store.recoverRun(recovered, 'gone')).toBe(true)
      seed('queued-survivor')
      seed('queued-cancel')

      const db = new DatabaseSync(path)
      try {
        db.exec(`CREATE TRIGGER fail_recovery_write BEFORE UPDATE ON tickets
          WHEN OLD.id = 'bad-running' AND NEW.state = 'queued'
          BEGIN SELECT RAISE(ABORT, 'injected recovery write failure'); END;
          CREATE TRIGGER fail_recovery_audit BEFORE INSERT ON audit
          WHEN (NEW.ticket_id = 'bad-legacy' AND NEW.action = 'recovered')
            OR (NEW.ticket_id = 'bad-blocked' AND NEW.action IN ('recovered', 'recovery_error'))
          BEGIN SELECT RAISE(ABORT, 'injected recovery audit failure'); END;`)
      } finally {
        db.close()
      }

      const runtime = new FleetRuntime(ctx, Config({ stateDir, maxConcurrent: 1 }))
      runtime.mount()
      expect(probe).toHaveBeenCalledOnce()
      expect(runtime.control().load.queued).toBe(0)
      expect(start).not.toHaveBeenCalled()
      await expect(runtime.cancel('queued-cancel', 'Cancelled before dispatch')).resolves.toEqual({ cancelled: true })
      await expect(runtime.cancel('queued-cancel', 'Already cancelled')).resolves.toEqual({ cancelled: false })
      for (const id of ['bad-running', 'bad-blocked', 'queued-with-run']) {
        await expect(runtime.cancel(id, 'Keep the run binding')).resolves.toEqual({ cancelled: false })
      }
      expect(store.getTicket('queued-cancel')).toMatchObject({ state: 'cancelled', attempts: 0, currentRunId: undefined })
      expect(store.listAudit('queued-cancel', 1)[0]).toMatchObject({ action: 'cancelled', detail: 'cancelled: Cancelled before dispatch' })

      firstProbe.resolve('gone')
      const dispatched = ['good-running', 'good-blocked', 'queued-with-run', 'queued-survivor']
      await vi.waitFor(() => {
        for (const id of dispatched) expect(store.getTicket(id)?.state).toBe('ready')
      })
      expect(runtime.detail('good-legacy')?.report).toMatchObject({ state: 'failed', summary: expect.stringContaining('缺失基准') })
      expect(start.mock.calls.map(([spec]) => spec.ticketId)).toEqual(dispatched)
      for (const runId of [goodRun, goodBlocked]) expect(store.getRun(runId)?.outcome).toBe('recovered')
      expect(store.getTicket('bad-running')?.state).toBe('running')
      expect(store.getRun(badRun)?.finishedAt).toBeNull()
      expect(store.getTicket('bad-legacy')?.state).toBe('running')
      expect(store.getRun(badBlocked)).toMatchObject({ outcome: 'alive', finishedAt: null })
      expect(store.getTicket('bad-blocked')?.state).toBe('blocked')
      expect(store.listAudit('bad-running', 1)[0]).toMatchObject({
        action: 'recovery_error', detail: expect.stringContaining('injected recovery write failure'),
      })
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), 'record recovery error', 'bad-blocked',
        expect.stringContaining('injected recovery audit failure'))
    } finally {
      store.close()
    }
  } finally {
    firstProbe.resolve('gone')
    await close?.()
    probe.mockRestore()
    start.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

it('loads the persisted queue when the startup recovery pass rejects', async () => {
  const stateDir = await tempDir('plugin-recovery-error')
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [] }, on: () => {}, logger,
    effect: (setup: () => () => Promise<void>) => { close = setup() },
  } as unknown as Context
  const recover = vi.spyOn(Scheduler.prototype, 'recover').mockRejectedValueOnce(new Error('injected recovery pass failure'))
  try {
    const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
    try {
      for (const id of ['running', 'queued']) {
        store.createTicket({ id, repo: stateDir, cwd: join(stateDir, id), branch: id, kind: 'codex', title: id, brief: id })
      }
      store.updateTicket('running', { state: 'running' })
    } finally {
      store.close()
    }
    const runtime = new FleetRuntime(ctx, Config({ stateDir }))
    runtime.control({ paused: true })
    runtime.mount()
    await vi.waitFor(() => expect(runtime.control().load.queued).toBe(1))
    expect(logger.error).toHaveBeenCalledWith('Could not recover Fleet tickets: %s', expect.stringContaining('injected recovery pass failure'))
  } finally {
    await close?.()
    recover.mockRestore()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('mounts recovered tickets on their saved worktrees and fails tickets at the attempt limit', async () => {
  const dir = await tempDir('plugin-recovery')
  const stateDir = join(dir, 'state')
  const root = hostAgent()
  let close: (() => Promise<void>) | undefined
  const unregister = vi.fn()
  const register = vi.fn(() => unregister)
  const ctx = {
    agents: { list: () => [root.agent] }, on: () => {},
    get: (name: string) => name === 'webServer' ? { register } : undefined,
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const complete = async (spec: StartSpec, externalId: string): Promise<RunHandle> => {
    spec.onEvent({ type: 'started', externalId })
    return {
      externalId, done: Promise.resolve({ ok: true, finalText: '{}', report: { state: 'ready', summary: spec.ticketId } }),
      async cancel() {},
    }
  }
  const resume = vi.spyOn(CodexAdapter.prototype, 'resume').mockImplementation(complete)
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation((spec) => complete(spec, 'new-thread'))
  try {
    const repo = await makeRepo(dir)
    const manager = new WorktreeManager(stateDir)
    const { dir: cwd, baseCommit } = await manager.create({ repo, ticketId: 'interrupted', slug: 'interrupted' })
    await writeFile(join(cwd, 'partial.txt'), 'keep this edit')
    const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
    try {
      function seed(id: string) {
        const { dir: cwd, branch } = manager.location({ ticketId: id, slug: id })
        store.createTicket({ id, repo, cwd, branch, kind: 'codex', title: id, brief: `Original ${id}\nBrief.` })
      }
      seed('already-requeued')
      const requeued = store.beginRun(store.getTicket('already-requeued')!, executionHostId)!
      const tree = await manager.create({ repo, ticketId: 'already-requeued', slug: 'already-requeued' })
      store.updateRun(requeued, { baseCommit: tree.baseCommit })
      store.recoverRun(requeued, 'gone')
      seed('interrupted')
      const previous = store.beginRun(store.getTicket('interrupted')!, executionHostId)!
      const { pid, pidStart } = processIdentity(process.pid)!
      store.updateRun(previous, { baseCommit, pid, pidStart: String(BigInt(pidStart) + 1n), externalId: 'old-thread' })
      seed('exhausted')
      store.updateTicket('exhausted', { state: 'running', attempts: 3, externalId: 'last-thread' })
      seed('unverified')
      store.beginRun(store.getTicket('unverified')!, executionHostId)
    } finally {
      store.close()
    }

    await apply(ctx, Config({ stateDir }))
    expect(register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'prefix', path: '/fleet' }))
    await vi.waitFor(async () => {
      expect(await root.call('fleet_status', { global: true })).toMatchObject({ tickets: [
        { id: 'unverified', state: 'blocked' }, { id: 'exhausted', state: 'failed' },
        { id: 'interrupted', state: 'ready' }, { id: 'already-requeued', state: 'ready' },
      ] })
    })
    expect(await root.call('fleet_collect', { global: true, ticketId: 'unverified' })).toMatchObject({
      state: 'blocked', summary: expect.stringContaining('待核查'),
    })
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ticketId: 'interrupted', cwd }), 'old-thread')
    expect(resume.mock.calls[0][0].prompt).toContain('[任务] Original interrupted\nBrief.')
    expect(resume.mock.calls[0][0].prompt.endsWith(recoveryNote)).toBe(true)
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ticketId: 'already-requeued' }))
    expect(start.mock.calls[0][0].prompt.endsWith(recoveryNote)).toBe(true)
    expect(await readFile(join(cwd, 'partial.txt'), 'utf8')).toBe('keep this edit')
    expect(await root.call('fleet_collect', { global: true, ticketId: 'exhausted' })).toMatchObject({
      state: 'failed', summary: expect.stringContaining('恢复次数上限'),
    })
    const reopened = new TicketStore(join(stateDir, 'fleet.sqlite'))
    try {
      expect(reopened.getTicket('interrupted')?.writeScope).toBe('workspace-write')
      expect(reopened.listAudit('interrupted', 10).filter(({ action }) => action === 'write_scope')).toEqual([
        expect.objectContaining({ detail: '旧工单未记录写权限，按 workspace-write 恢复' }),
      ])
    } finally {
      reopened.close()
    }
  } finally {
    await close?.()
    resume.mockRestore()
    start.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
  expect(unregister).toHaveBeenCalledOnce()
})

it.each(['L2', 'L3'] as const)('refuses to call DS next after settings change during %s', async (tier) => {
  const dir = await tempDir('plugin-judge-race')
  const path = join(dir, 'fleet.sqlite')
  const cwd = join(dir, 'worktree')
  const worker = hostAgent(undefined, 'fleet-worker', cwd)
  const waiting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const messages: unknown[] = []
  const allow = '{"decision":"allow","reason":"Reviewed"}'
  const reviewer = {
    id: reviewerSessionId, status: 'idle',
    ctx: { tools: { restrict() {} }, on() {} },
    session: { header: { cwd: join(dir, 'review') }, deriveMessages: () => messages },
    followup(message: Parameters<Agent['followup']>[0]) {
      messages.push(message, { role: 'assistant', content: [{ type: 'text', text: allow }] })
    },
    async whenIdle() {
      waiting.resolve()
      await release.promise
    },
  }
  const services = {
    llm: {
      resolveCallConfig: vi.fn<Context['llm']['resolveCallConfig']>(async config => config),
      stream: vi.fn<Context['llm']['stream']>(async function* () {
        if (tier === 'L2') {
          waiting.resolve()
          await release.promise
        }
        const text = tier === 'L2' ? allow : '{"decision":"escalate","reason":"Needs L3"}'
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }),
    },
    sessionController: { resolveAgent: async () => ({ agent: reviewer }) },
    workspaceRegistry: { archivedSessionIds: [], async archiveSession() {} },
  }
  const shutdown: (() => Promise<void>)[] = []
  function context(agents: unknown[]): Context {
    return {
      agents: { list: () => agents }, on() {},
      get: (name: keyof typeof services) => services[name],
      effect: (setup: () => () => Promise<void>) => { shutdown.push(setup()) },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Context
  }
  try {
    const store = new TicketStore(path)
    try {
      store.createTicket({ id: 'worker', kind: 'ds', repo: dir, cwd, branch: 'test', brief: 'Test', title: 'Worker' })
      store.updateTicket('worker', { state: 'ready' })
      store.appendAudit('worker', 'judge', 'tool_call', '{"decision":"allow"}')
    } finally {
      store.close()
    }
    const config = Config({ stateDir: dir, judge: { l3: { enabled: true, timeoutMs: 2_000 } } })
    const execution = new FleetRuntime(context([worker.agent]), config)
    const panel = new FleetRuntime(context([]), config)
    execution.mount()
    panel.mount()
    const next = vi.fn(async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    const call = () => [...worker.hooks][0]({
      name: 'bash', arguments: { command: 'python3 -c "print(5)"' }, signal: new AbortController().signal,
    } as ToolExecution, next)
    const pending = call()
    await waiting.promise
    expect(next).not.toHaveBeenCalled()
    panel.updateJudgeSettings({ enabled: false })
    release.resolve()
    await expect(pending).resolves.toEqual({ kind: 'deny', reason: 'Judge settings changed during review' })
    expect(next).not.toHaveBeenCalled()
    await expect(call()).resolves.toEqual({ kind: 'deny', reason: 'Model judge disabled' })
    expect(services.llm.stream).toHaveBeenCalledOnce()
    expect(next).not.toHaveBeenCalled()
    const audit = execution.detail('worker')!.audit
    expect(audit).toContainEqual(expect.objectContaining({ actor: 'judge', revision: 'unknown' }))
    expect(JSON.parse(audit.find(({ action }) => action === 'stale_verdict')!.detail)).toMatchObject({
      revision: 0, currentRevision: 1, tier, reasonCode: 'stale_verdict',
    })
    execution.updateJudgeSettings({ cacheTtlMs: 0 })
    expect(panel.judgeSettings().settings).toMatchObject({ enabled: false, cacheTtlMs: 0 })
    const verify = new TicketStore(path)
    try {
      expect(verify.getVersionedSetting('fleet.judge')).toMatchObject({ revision: 2 })
    } finally {
      verify.close()
    }
  } finally {
    release.resolve()
    await Promise.all(shutdown.map(close => close()))
    await rm(dir, { recursive: true, force: true })
  }
})

it('scopes root tools to the caller and retains filters on explicit ticket queries', async () => {
  const stateDir = await tempDir('tool-session')
  const root = hostAgent()
  const other = hostAgent(undefined, 'other')
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent, other.agent] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  try {
    const runtime = new FleetRuntime(ctx, Config({ stateDir }))
    runtime.mount()
    await expect(root.call('fleet_control', { paused: true })).rejects.toThrow('global')
    await root.call('fleet_control', { global: true, paused: true })
    const { ticketId } = await root.call('fleet_delegate', { kind: 'codex', repo: stateDir, brief: 'mine' }) as { ticketId: string }
    expect(await root.call('fleet_status', {})).toMatchObject({ total: 1, tickets: [{ id: ticketId }] })
    expect(await root.call('fleet_status', { ticketId, needs: true })).toEqual({ tickets: [] })
    expect(runtime.status({ ticketId, kind: 'ds' }).tickets).toEqual([])
    expect(await other.call('fleet_status', {})).toMatchObject({ total: 0 })
    expect(await other.call('fleet_control', {})).toMatchObject({ load: { queued: 0 } })
    expect(await other.call('fleet_control', { global: true })).toMatchObject({ load: { queued: 1 } })
    for (const tool of ['fleet_status', 'fleet_trace', 'fleet_collect', 'fleet_cancel']) {
      await expect(other.call(tool, { ticketId, ...(tool === 'fleet_cancel' && { reason: 'stop' }) })).rejects.toThrow('不属于当前会话')
    }
    expect(await other.call('fleet_status', { global: true })).toMatchObject({ total: 1 })
    expect(await other.call('fleet_cancel', { ticketId, reason: 'stop', global: true })).toEqual({ cancelled: true })
    expect(await other.call('fleet_collect', { ticketId, global: true })).toMatchObject({ state: 'dropped' })
  } finally {
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('stops a drifted handoff before changing executor and checks the branch again on retry', async () => {
  const stateDir = await tempDir('handoff-checkpoint')
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(async ({ cwd }) => {
    await git(cwd, ['switch', '-c', 'manual'])
    return { externalId: 'thread', async cancel() {}, done: Promise.resolve({
      ok: false as const, error: { code: 'timeout', message: 'stopped', category: 'timeout' as const, processStopped: true as const, retryable: false },
    }) }
  })
  const agy = vi.spyOn(AgyAdapter.prototype, 'start')
  try {
    const repo = await makeRepo(stateDir)
    const runtime = new FleetRuntime(ctx, Config({ stateDir, fallback: { enabled: true } }))
    runtime.mount()
    const { ticketId } = runtime.delegate({ kind: 'codex', repo, brief: 'check branch' }, new AbortController().signal, 'root')
    await vi.waitFor(() => expect(runtime.detail(ticketId)?.report?.summary).toContain('切回'))
    const { cwd, branch, baseCommit, kind } = runtime.detail(ticketId)!.ticket
    expect(kind).toBe('codex')
    expect(baseCommit).toBe((await git(repo, ['rev-parse', 'HEAD'])).trim())
    expect(agy).not.toHaveBeenCalled()
    await git(cwd, ['switch', '--detach'])
    expect(runtime.retry(ticketId, 'detached').status).toBe(200)
    await vi.waitFor(() => expect(runtime.detail(ticketId)?.report?.summary).toContain('detached HEAD'))
    expect(start).toHaveBeenCalledOnce()
    await git(cwd, ['switch', branch])
    start.mockResolvedValueOnce({ externalId: 'new', async cancel() {},
      done: Promise.resolve({ ok: true, finalText: '{}', report: { state: 'ready', summary: 'recovered' } }) })
    expect(runtime.retry(ticketId, 'restored').status).toBe(200)
    await vi.waitFor(() => expect(runtime.detail(ticketId)?.ticket.state).toBe('ready'))
    expect(runtime.detail(ticketId)?.ticket.baseCommit).toBe(baseCommit)
  } finally {
    await close?.()
    start.mockRestore()
    agy.mockRestore()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('binds root-only evidence and reviews to the exact ready snapshot and queues one idempotent rework', async () => {
  const stateDir = await tempDir('plugin-verifier')
  const root = hostAgent()
  const other = hostAgent(undefined, 'other')
  const child = hostAgent(root.agent.id, 'child', undefined, 'subagent')
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [root.agent, other.agent, child.agent] }, on() {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const report = { state: 'ready' as const, summary: 'Check password=fixture-marker', tests: [{ command: 'pnpm test', exitCode: 0 }] }
  const start = vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(async ({ onEvent }) => {
    onEvent({ type: 'usage', model: 'gpt-5.4' })
    return { externalId: 'worker-thread', cancel: async () => {}, done: Promise.resolve({ ok: true as const, finalText: JSON.stringify(report), report }) }
  })
  try {
    const repo = await makeRepo(stateDir)
    const runtime = new FleetRuntime(ctx, Config({ stateDir }))
    runtime.mount()
    expect(child.tools.size).toBe(0)
    const delegate = (context: object) => root.call('fleet_delegate', { kind: 'codex', repo, brief: 'Fix', context })
    for (const context of [{ messages: [] }, { commands: ['tool: raw'] }, { goal: 'line\nraw' },
      { decisions: [{ decision: 'no', unknown: true }] }, { files: Array(21).fill('path') }, { goal: 'x'.repeat(501) }]) {
      await expect(delegate(context)).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    }
    await expect(delegate({ acceptance: Array(12).fill('x'.repeat(500)) })).rejects.toThrow('6000')
    const { ticketId } = await delegate({ goal: 'Goal', decisions: [{ decision: 'keep', reason: 'token=fixture-marker' }] }) as { ticketId: string }
    await vi.waitFor(() => expect(runtime.detail(ticketId)?.ticket.state).toBe('ready'))
    runtime.control({ paused: true })
    const ticket = runtime.detail(ticketId)!.ticket
    expect(start.mock.calls[0][0].prompt).toContain('[上下文]')
    expect(start.mock.calls[0][0].prompt).not.toContain('fixture-marker')
    expect(runtime.detail(ticketId)?.cost?.stages.builder.bytes.context).toBeGreaterThan(0)
    expect(ticket.context?.decisions?.[0].reason).toBe('token=[REDACTED]')
    await expect(other.call('fleet_evidence', { ticketId })).rejects.toThrow('不属于当前会话')
    const config = join(ticket.cwd, 'package.json')
    await writeFile(config, '{}')
    const unauthorized = await runtime.evidence(ticketId)
    if (unauthorized.status !== 200) throw new Error(unauthorized.error)
    expect(unauthorized.scope).toMatchObject({ status: 'failed', unowned: ['package.json'] })
    expect(await runtime.review({
      ticketId, requestId: 'shared-config', expectedGeneration: 1, expectedRunId: unauthorized.runId,
      expectedReportId: unauthorized.reportId, expectedEvidenceDigest: unauthorized.evidenceDigest,
      verdict: 'passed', findings: [], summary: 'OK',
    }, root.agent.id)).toMatchObject({ status: 409, code: 'scope_violation' })
    await rm(config)
    const file = join(ticket.cwd, 'new.txt')
    const content = 'password=fixture-marker\n' + '界'.repeat(24_000)
    await writeFile(file, content + 'x')
    const evidence = await root.call('fleet_evidence', { ticketId }) as Extract<Awaited<ReturnType<FleetRuntime['evidence']>>, { status: 200 }>
    expect(evidence).toMatchObject({ status: 200, ticketId, generation: 1, runId: ticket.currentRunId, reportId: '1',
      head: ticket.baseCommit, baseCommit: ticket.baseCommit, truncated: true, context: ticket.context, tests: report.tests,
      gate0: { status: 'skipped', reason: 'no_commands' }, scope: { status: 'skipped' }, integrityMismatch: false })
    expect(Buffer.byteLength(evidence.patch)).toBeLessThanOrEqual(64 * 1024)
    expect(evidence.patch).toContain('[REDACTED]')
    expect(JSON.stringify(evidence)).not.toContain('fixture-marker')
    const review = { ticketId, expectedGeneration: 1, expectedRunId: evidence.runId, expectedReportId: evidence.reportId,
      requestId: 'review-1', verdict: 'passed', findings: [], summary: 'OK' }
    const submit = (override: object) => root.call('fleet_review', { ...review, ...override })
    await expect(other.call('fleet_review', review)).rejects.toThrow('不属于当前会话')
    for (const invalid of [{ verdict: 'yes' }, { summary: ' ' }, { summary: 'x'.repeat(1001) }, { rework: true },
      { findings: [{ severity: 'major', message: 'bad', line: 0 }] }, { findings: Array(51).fill({ severity: 'minor', message: 'bad' }) }]) {
      await expect(submit(invalid)).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    }
    for (const stale of [{ expectedGeneration: 2 }, { expectedReportId: '2' }, { expectedRunId: 'old' }]) {
      expect(await submit(stale)).toMatchObject({ status: 409 })
    }
    await writeFile(file, content + 'y')
    expect(await submit({})).toMatchObject({ status: 409 })
    expect(runtime.detail(ticketId)?.review).toBeNull()
    await writeFile(file, content + 'x')
    expect(await submit({})).toMatchObject({ status: 200 })
    expect(runtime.status({ needs: true }).tickets).toMatchObject([{ state: 'ready', stage: 'readyUnreviewed',
      review: { generation: 1, verdict: 'passed', summary: 'OK', findingsCount: 0 } }])
    expect(await submit({ summary: 'conflict' })).toMatchObject({ status: 409 })
    const rework = { expectedEvidenceDigest: evidence.evidenceDigest, requestId: 'review-2', verdict: 'changes_requested',
      findings: [{ severity: 'major', file: 'new.txt', line: 1, message: 'Remove password=fixture-marker', evidence: 'sk-fixture-marker' }],
      summary: 'Fix this', rework: true }
    const saved = await submit(rework)
    expect(saved).toMatchObject({ status: 200, result: { generation: 2 } })
    expect(await submit(rework)).toEqual(saved)
    expect(await submit({ requestId: 'review-3' })).toMatchObject({ status: 409 })
    const detail = runtime.detail(ticketId)!
    expect(detail.ticket).toMatchObject({ state: 'queued', generation: 2, context: ticket.context })
    expect(detail.review).toMatchObject({ verdict: 'changes_requested', findingsCount: 1, generation: 1,
      reviewer: root.agent.id, evidenceDigest: evidence.evidenceDigest })
    expect(JSON.stringify(detail.review)).not.toContain('fixture-marker')
    const reader = new TicketStore(join(stateDir, 'fleet.sqlite'))
    try {
      const input = reader.continuationForTicket(detail.ticket)!
      expect(input.text).toContain('new.txt')
      expect(input.text).not.toContain('fixture-marker')
      expect(reader.listAudit(ticketId, 20).filter(row => row.action === 'input')).toHaveLength(1)
    } finally {
      reader.close()
    }
  } finally {
    start.mockRestore()
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('freezes audit, reuses verified results across restarts and rejects stale, mismatched or out-of-scope passes', async () => {
  const stateDir = await tempDir('plugin-gate0')
  const path = join(stateDir, 'fleet.sqlite')
  const store = new TicketStore(path)
  const command = 'node check.cjs'
  const config = Config({ stateDir, deliver: { enabled: false }, verification: { isolation: 'host', allowedCommands: [command] } })
  let close: (() => Promise<void>) | undefined
  function open() {
    const runtime = new FleetRuntime({
      agents: { list: () => [], get: () => hostAgent(undefined, 'root').agent }, on() {},
      effect: (setup: () => () => Promise<void>) => { close = setup() },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Context, config)
    runtime.mount()
    return runtime
  }
  try {
    const repo = await makeRepo(stateDir)
    const ticketId = 'gate'
    const { dir, branch, baseCommit } = await new WorktreeManager(stateDir).create({ repo, ticketId, slug: 'test' })
    const ticket = store.createTicket({ id: ticketId, title: 'test', brief: 'check', repo, cwd: dir, branch, kind: 'codex',
      context: { commands: [command], ownedPaths: ['check.cjs', '.gitignore'] } })
    const runId = store.beginRun(ticket, 'host')!
    store.updateRun(runId, { baseCommit, model: 'gpt-5.4' })
    await writeFile(join(dir, '.gitignore'), 'calls\n')
    await writeFile(join(dir, 'check.cjs'), "require('node:fs').appendFileSync('calls', '1')")
    store.finishRun(runId, 'ready', { state: 'ready', summary: 'done', tests: [{ command, exitCode: 0 }] }, 'done')
    let runtime = open()
    const collect = async () => {
      const result = await runtime.evidence(ticketId)
      if (result.status !== 200) throw new Error(result.error)
      return result
    }
    const [first, parallel] = await Promise.all([collect(), collect()])
    expect(first).toMatchObject({ gate0: { status: 'passed' }, scope: { status: 'passed' }, snapshotVersion: 1,
      hostVerifiedTests: [{ command, exitCode: 0 }], integrityMismatch: false })
    expect(parallel).toEqual(first)
    const submit = (digest: string, verdict: 'passed' | 'changes_requested' | 'insufficient_evidence' = 'passed') =>
      runtime.review({ ticketId, expectedGeneration: 1, expectedRunId: runId, expectedReportId: first.reportId,
        expectedEvidenceDigest: digest, requestId: verdict + digest, verdict, findings: [], summary: 'review' }, 'root')
    store.appendAudit(ticketId, 'host', 'late', 'after evidence')
    await close!()
    runtime = open()
    expect(await collect()).toEqual(first)
    expect(await submit(first.evidenceDigest)).toMatchObject({ status: 200 })
    expect(await readFile(join(dir, 'calls'), 'utf8')).toBe('1')

    const outside = join(dir, 'other.txt')
    await writeFile(outside, 'outside')
    expect(await submit(first.evidenceDigest, 'changes_requested')).toMatchObject({ status: 409 })
    expect(await readFile(join(dir, 'calls'), 'utf8')).toBe('1')
    const second = await collect()
    expect(second.scope).toMatchObject({ unowned: ['other.txt'], violations: [{ path: 'other.txt' }] })
    expect(await submit(second.evidenceDigest)).toMatchObject({ status: 409, code: 'scope_violation' })
    for (const verdict of ['changes_requested', 'insufficient_evidence'] as const) {
      expect(await submit(second.evidenceDigest, verdict)).toMatchObject({ status: 200 })
    }
    expect(await readFile(join(dir, 'calls'), 'utf8')).toBe('11')
    await rm(outside)
    using db = new DatabaseSync(path)
    db.exec("UPDATE reports SET payload = json_remove(payload, '$.tests')")
    expect(await submit(first.evidenceDigest, 'insufficient_evidence')).toMatchObject({ status: 409 })
    const missing = await collect()
    expect(missing).toMatchObject({ integrityMismatch: true, gate0: { status: 'failed', executed: 1, workerReported: 0 } })
    expect(await submit(missing.evidenceDigest)).toMatchObject({ status: 409, code: 'integrity_mismatch' })
    db.exec("UPDATE verification_results SET tests = json_set(tests, '$[0].exitCode', 1)")
    expect(await submit(missing.evidenceDigest, 'insufficient_evidence')).toMatchObject({ status: 409 })
    db.prepare("UPDATE reports SET payload = json_set(payload, '$.tests', json(?))")
      .run(JSON.stringify([{ command, exitCode: 1 }]))
    const failed = await collect()
    expect(failed.integrityMismatch).toBe(false)
    expect(await submit(failed.evidenceDigest)).toMatchObject({ status: 409, code: 'gate0_failed' })
    expect(await readFile(join(dir, 'calls'), 'utf8')).toBe('11')
    await writeFile(join(dir, 'check.cjs'), "require('node:fs').writeFileSync('changed', 'x')")
    expect(await runtime.evidence(ticketId)).toMatchObject({ status: 409, error: expect.stringContaining('内容变化') })
    expect(store.listAudit(ticketId, 1)[0]).toMatchObject({ actor: 'host', action: 'gate0_host_requested',
      detail: expect.stringContaining('"verificationLevel":"unisolated"') })
  } finally {
    await close?.()
    store.close()
    await rm(stateDir, { recursive: true, force: true })
  }
}, 30_000)

async function verifierFixture(review = {}, verification = {}) {
  const stateDir = await tempDir('plugin-verify')
  const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
  let close: () => Promise<void>
  onTestFinished(async () => {
    await close?.()
    store.close()
    await rm(stateDir, { recursive: true, force: true })
  })
  const root = hostAgent()
  const other = hostAgent(undefined, 'other')
  const ticketId = 'verification'
  const repo = await makeRepo(stateDir)
  const { dir, branch, baseCommit } = await new WorktreeManager(stateDir).create({ repo, ticketId, slug: 'test' })
  const command = 'node check.cjs'
  const file = join(dir, 'check.cjs')
  await writeFile(file, '// initial patch')
  store.createTicket({ id: ticketId, title: 'test', brief: 'Verify this', repo, cwd: dir, branch, kind: 'codex',
    initiatorSession: root.agent.id,
    context: { commands: [command], ownedPaths: ['check.cjs', 'check.test.ts'], acceptance: ['exit zero'], constraints: ['keep API'] } })
  function ready() {
    const runId = store.beginRun(store.getTicket(ticketId)!, 'host')!
    store.updateRun(runId, { baseCommit, model: 'gpt-5.4' })
    store.finishRun(runId, 'ready', { state: 'ready', summary: 'done', tests: [{ command, exitCode: 0 }] }, 'done')
    return runId
  }
  const runId = ready()
  const dispose = vi.fn(async () => {})
  const children: ReturnType<typeof hostAgent>[] = []
  const childModel = { provider: 'deepseek-account', model: 'deepseek-flash' }
  let emit!: (session: { id: string }, event: object) => void
  let created: (payload: { agent: typeof root.agent }) => void
  const reply = { verdict: 'passed', summary: 'OK', findings: [] as object[] }
  const startActivation = vi.fn<Subagents['startActivation']>(async ({ childId, cwd }) => {
    const child = hostAgent(root.agent.id, childId, cwd, 'subagent')
    child.agent.model.current = () => childModel
    children.push(child)
    created({ agent: child.agent })
    return { childId, name: 'agent-1', dispose, result: Promise.resolve({
      stopReason: 'completed', output: [{ type: 'text', text: JSON.stringify(reply) }],
    }) }
  })
  const services = new Map<string, unknown>([['subagents', { startActivation }]])
  const ctx = {
    agents: { list: () => [root.agent, other.agent],
      get: (id: string) => children.find(child => child.agent.id === id)?.agent },
    get: (key: string) => services.get(key),
    on(event: string, callback: typeof created & typeof emit) {
      if (event === 'agent/created') created = callback
      if (event === 'session/event') emit = callback
    },
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const config = Config({ stateDir, deliver: { enabled: false }, verification: { allowedCommands: [command], ...verification }, review })
  const runtime = new FleetRuntime(ctx, config)
  runtime.mount()
  runtime.control({ paused: true })
  const verify = (args = {}) => root.call('fleet_verify', { ticketId, ...args })
  return { config, runtime, root, other, children, ticketId, runId, dir, file, store, ready, verify, reply,
    services, startActivation, dispose, childModel, emit }
}

it('binds isolation to Gate 0, cached evidence, reports and independent verifier receipts', async () => {
  const { config, runtime, root, ticketId, store, verify, startActivation, file } = await verifierFixture()
  const checks = [{ id: 'public', command: 'node check.cjs', expectedExitCode: 0 }]
  const bwrap = { isolation: 'bwrap', verificationLevel: 'isolated' }
  const host = { isolation: 'host', verificationLevel: 'unisolated' }
  for (const tool of ['fleet_evidence', 'fleet_verify']) {
    await expect(root.call(tool, { ticketId, isolation: 'host' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
  }
  await writeFile(file, "console.log(require('node:fs').existsSync('.git') ? 'host' : 'isolated')")
  const collect = async (execute = true) => {
    const result = await runtime.evidence(ticketId, undefined, undefined, undefined, execute, checks)
    if (result.status !== 200) throw new Error(result.error)
    return result
  }
  const first = await collect()
  expect(first).toMatchObject({ ...bwrap, gate0: { ...bwrap, status: 'passed' }, report: bwrap,
    hostVerifiedTests: [{ ...bwrap, output: 'isolated\n' }], acceptanceChecks: [bwrap] })
  config.verification.isolation = 'bwrap'
  expect(await collect(false)).toEqual(first)

  using db = new DatabaseSync(join(config.stateDir, 'fleet.sqlite'))
  // Simulate a persisted pre-isolation result under the frozen lookup hash.
  db.exec("UPDATE verification_results SET tests = json_remove(tests, '$[0].isolation', '$[0].verificationLevel')")
  await expect(collect(false)).rejects.toThrow('缺少')
  expect(await collect()).toMatchObject({ gate0: { ...bwrap, status: 'passed' } })
  expect(db.prepare('SELECT count(*) AS n FROM verification_results').get()?.n).toBe(2)
  expect(store.costSummary(ticketId)!.events.at(-1)?.cacheHit).toBe(false)

  config.verification.isolation = 'host'
  await expect(collect(false)).rejects.toThrow('缺少')
  const second = await collect()
  expect(second).toMatchObject({ ...host, gate0: { ...host, status: 'passed' }, report: host,
    hostVerifiedTests: [{ ...host, output: 'host\n' }], acceptanceChecks: [host] })
  expect(second.evidenceDigest).not.toBe(first.evidenceDigest)
  expect(await collect(false)).toEqual(second)
  expect(db.prepare('SELECT count(*) AS n FROM verification_results').get()?.n).toBe(3)
  const audit = store.listAudit(ticketId, 20).find(row => row.action === 'gate0')!
  expect(JSON.parse(audit.detail)).toMatchObject({ ...host, evidenceDigest: second.evidenceDigest })
  expect(await root.call('fleet_collect', { ticketId })).toMatchObject(host)
  const args = { requestId: 'host-review', checks }
  const result = await verify(args)
  expect(result).toMatchObject({ status: 200, result: host, review: { ...host, productionAccepted: true } })
  expect(await verify(args)).toEqual(result)
  const prompt = startActivation.mock.calls[0][0].prompt[0]
  if (prompt.type !== 'text') throw new Error('missing input')
  expect(JSON.parse(prompt.text.split('\n\n').at(-1)!)).toMatchObject({ ...host, gate0: host, report: host,
    acceptanceChecks: [host], hostVerifiedTests: [host] })
  config.verification.isolation = 'bwrap'
  expect(await verify(args)).toMatchObject({ status: 409 })
  expect(startActivation).toHaveBeenCalledOnce()
  expect(runtime.detail(ticketId)).toMatchObject({ report: host, review: host })
  expect(await collect()).toMatchObject({ ...bwrap })
  expect(runtime.detail(ticketId)).toMatchObject({ report: bwrap, review: host })
}, 30_000)

it('rejects changes outside the read-only mount before caching ticket verification', async () => {
  const { runtime, ticketId, file, config } = await verifierFixture()
  const read = WorktreeManager.prototype.evidence
  const evidence = vi.spyOn(WorktreeManager.prototype, 'evidence')
    .mockImplementationOnce(read)
    .mockImplementationOnce(async function (this: WorktreeManager, ...args) {
      await writeFile(file, '// changed by another process')
      return read.apply(this, args)
    })
  try {
    expect(await runtime.evidence(ticketId)).toMatchObject({ status: 409, error: expect.stringContaining('内容变化') })
    using db = new DatabaseSync(join(config.stateDir, 'fleet.sqlite'))
    expect(db.prepare('SELECT count(*) AS n FROM verification_results').get()?.n).toBe(0)
  } finally {
    evidence.mockRestore()
  }
})

it('binds the actual headless verifier request across disposal and D rework', async () => {
  const command = 'node check.cjs candidate'
  const { verify, startActivation, children, childModel, root, emit, file, reply, ready, store, ticketId } =
    await verifierFixture({ agentPreset: 'minimal' }, { allowedCommands: ['node check.cjs', command] })
  const activate = startActivation.getMockImplementation()!
  const config = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
  const models = { builder: { family: 'gpt' }, verifier: { provider: config.provider, model: config.model, family: 'deepseek' },
    crossFamily: true }
  root.agent.model.current = () => ({ provider: 'openai', model: 'gpt-5' })
  childModel.model = 'gpt-5'
  startActivation.mockImplementation(async spec => {
    const activation = await activate(spec)
    const header = { type: 'request/header', data: { header: { config } } }
    emit({ id: spec.childId }, header)
    emit({ id: 'fleet-verifier-unrelated' }, { ...header, data: { header: { config: childModel } } })
    // DSH settles the activation promise only after unregistering the child.
    children.pop()
    return activation
  })
  await writeFile(file, "if (process.argv[2] === 'candidate') process.exit(1)")
  Object.assign(reply, { verdict: 'changes_requested', findings: [{ severity: 'major', message: 'missing case' }] })
  const checks = [{ id: 'candidate', command, expectedExitCode: 0 }]
  expect(await verify({ requestId: 'g1', checks, rework: true })).toMatchObject({
    status: 200, review: { verdict: 'changes_requested', rework: true, productionAccepted: false, models },
    result: { generation: 2 },
  })
  await writeFile(file, '// fixed case')
  ready()
  Object.assign(reply, { verdict: 'passed', findings: [] })
  expect(await verify({ requestId: 'g2', checks, rework: true })).toMatchObject({
    status: 200, review: { verdict: 'passed', productionAccepted: true, models },
  })
  expect(store.latestReview(ticketId)).toMatchObject({ models, productionAccepted: true })
  expect(store.costSummary(ticketId)!.events.filter(e => e.stage === 'verifier').map(e => e.target))
    .toEqual([config.model, config.model])
}, 30_000)

it('does not borrow another request or the parent model for a released verifier', async () => {
  const { verify, startActivation, emit, children } = await verifierFixture()
  const activate = startActivation.getMockImplementation()!
  startActivation.mockImplementationOnce(async spec => {
    const activation = await activate(spec)
    emit({ id: 'fleet-verifier-unrelated' }, { type: 'request/header',
      data: { header: { config: { provider: 'deepseek-account', model: 'deepseek-flash' } } } })
    children.pop()
    return activation
  })
  expect(await verify()).toMatchObject({ status: 409, code: 'model_identity_unknown', models: { crossFamily: null } })
})

it('validates acceptance checks on both tools without starting a verifier', async () => {
  const { root, ticketId, startActivation } = await verifierFixture()
  const valid = { id: 'a_1-B', command: 'node check.cjs' }
  for (const checks of [[valid, valid], Array.from({ length: 6 }, (_, i) => ({ ...valid, id: String(i) })),
    ...['', 'x'.repeat(33), 'a/b', 'a b', 'a\n'].map(id => [{ ...valid, id }]),
    [{ ...valid, command: ' ' }], [{ ...valid, command: 'x'.repeat(301) }],
    [{ ...valid, expectedExitCode: 1.5 }], [{ ...valid, extra: true }]]) {
    for (const tool of ['fleet_evidence', 'fleet_verify']) {
      await expect(root.call(tool, { ticketId, checks })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    }
  }
  expect(startActivation).not.toHaveBeenCalled()
})

it('runs each argv once, binds the latest checks to review and keeps hidden tests separate from Gate 0', async () => {
  const command = 'node check.cjs boundary'
  const { config, root, ticketId, file, runId, store } = await verifierFixture({}, {
    isolation: 'host', allowedCommands: ['node check.cjs', command], maxOutputBytes: 8,
  })
  const calls = join(config.stateDir, 'calls')
  await writeFile(file, [
    `require('node:fs').appendFileSync(${JSON.stringify(calls)}, process.argv[2] ? 'B' : 'A')`,
    "if (process.argv[2]) { console.log('boundary output'); process.exitCode = 7 }",
  ].join('\n'))
  const checks = [{ id: 'public', command: 'node  check.cjs' }, { id: 'hidden', command, expectedExitCode: 7 },
    { id: 'alias', command: ' node  check.cjs boundary ', expectedExitCode: 7 }]
  const collect = () => root.call('fleet_evidence', { ticketId, checks }) as Promise<
    Extract<Awaited<ReturnType<FleetRuntime['evidence']>>, { status: 200 }>>
  const first = await collect()
  expect(first).toMatchObject({ status: 200, checksHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    gate0: { status: 'passed', executed: 1 }, integrityMismatch: false, checksSummary: { passed: 3, failed: 0, rejected: 0 },
    acceptanceChecks: [
      { id: 'public', status: 'passed', expectedExitCode: 0, exitCode: 0 },
      { id: 'hidden', command, status: 'passed', exitCode: 7, expectedExitCode: 7, duration: expect.any(Number),
        outputHash: expect.stringMatching(/^[a-f0-9]{64}$/), truncated: true },
      { id: 'alias', status: 'passed', exitCode: 7 },
    ] })
  expect(first.hostVerifiedTests).toHaveLength(1)
  expect(JSON.stringify(store.getTicket(ticketId)?.context)).not.toContain('boundary')
  expect(await collect()).toEqual(first)
  expect(await readFile(calls, 'utf8')).toBe('AB')
  const submit = (expectedEvidenceDigest: string, verdict = 'passed') => root.call('fleet_review', {
    ticketId, expectedGeneration: 1, expectedRunId: runId, expectedReportId: first.reportId, expectedEvidenceDigest,
    requestId: verdict + expectedEvidenceDigest, verdict, findings: [], summary: 'review',
  })
  checks[1].expectedExitCode = 0
  const second = await collect()
  expect(second.checksHash).not.toBe(first.checksHash)
  expect(second.evidenceDigest).not.toBe(first.evidenceDigest)
  expect(second.acceptanceChecks[1]).toMatchObject({ status: 'failed', exitCode: 7, expectedExitCode: 0 })
  expect(second.checksSummary).toEqual({ passed: 2, failed: 1, rejected: 0 })
  expect(await submit(first.evidenceDigest)).toMatchObject({ status: 409 })
  expect(await submit(second.evidenceDigest)).toMatchObject({ status: 409, code: 'check_failed' })
  for (const verdict of ['changes_requested', 'insufficient_evidence']) {
    expect(await submit(second.evidenceDigest, verdict)).toMatchObject({ status: 200 })
  }
  expect(await readFile(calls, 'utf8')).toBe('ABAB')
  using db = new DatabaseSync(join(config.stateDir, 'fleet.sqlite'))
  db.exec("UPDATE verification_results SET tests = json_set(tests, '$[1].outputHash', 'changed')")
  expect(await submit(second.evidenceDigest)).toMatchObject({ status: 409, error: expect.stringContaining('证据已变化') })
}, 30_000)

it('keeps Gate 0 and each acceptance verdict independent when a public command is shared', async () => {
  const { verify, file, startActivation, store, ticketId } = await verifierFixture()
  const command = 'node check.cjs'
  const checks = [{ id: 'zero', command }, { id: 'seven', command, expectedExitCode: 7 }]
  const input = () => {
    const prompt = startActivation.mock.calls.at(-1)![0].prompt[0]
    if (prompt.type !== 'text') throw new Error('missing prompt')
    return JSON.parse(prompt.text.split('\n\n').at(-1)!)
  }
  await writeFile(file, "console.log('zero')")
  expect(await verify({ checks })).toMatchObject({ status: 409, code: 'check_failed' })
  expect(input()).toMatchObject({
    gate0: { status: 'passed' }, checksSummary: { passed: 1, failed: 1 },
    hostVerifiedTests: [{ status: 'completed', exitCode: 0, acceptanceCheckId: 'zero' }],
    acceptanceChecks: [{ id: 'zero', status: 'passed' }, { id: 'seven', status: 'failed', output: 'zero\n' }],
  })
  await writeFile(file, "console.log('seven'); process.exitCode = 7")
  expect(await verify({ checks: [checks[1]] })).toMatchObject({ status: 409, code: 'integrity_mismatch' })
  const data = input()
  expect(data).toMatchObject({
    gate0: { status: 'failed' }, integrityMismatch: true, unverifiedCommands: [command],
    hostVerifiedTests: [{ command, status: 'completed', exitCode: 7, output: 'seven\n' }],
    acceptanceChecks: [{ id: 'seven', status: 'passed', exitCode: 7, expectedExitCode: 7 }],
  })
  expect(data.acceptanceChecks[0]).not.toHaveProperty('output')
  expect(store.latestReview(ticketId)).toBeNull()
}, 30_000)

it('gives only host check results to the read-only verifier and guards rejected checks, replay and rework', async () => {
  const injection = 'node check.cjs | cat'
  const { verify, startActivation, reply, dispose, store, ticketId } = await verifierFixture({}, {
    allowedCommands: ['node check.cjs', injection],
  })
  const checks = [{ id: 'pipe', command: injection }, { id: 'missing', command: 'node check.cjs extra' }]
  expect(await verify({ checks })).toMatchObject({ status: 409, code: 'check_failed' })
  expect(store.latestReview(ticketId)).toBeNull()
  expect(dispose).toHaveBeenCalledOnce()
  const prompt = startActivation.mock.calls[0][0].prompt[0]
  if (prompt.type !== 'text') throw new Error('missing prompt')
  expect(prompt.text).toContain('未列入白名单或未执行不能算通过')
  const data = JSON.parse(prompt.text.split('\n\n').at(-1)!)
  expect(data).toMatchObject({ checksSummary: { failed: 0, rejected: 2 },
    acceptanceChecks: checks.map(check => ({ ...check, status: 'rejected', exitCode: null, duration: 0, outputHash: null })) })
  Object.assign(reply, { verdict: 'changes_requested', summary: injection, findings: [{ severity: 'major', message: checks[1].command }] })
  const args = { checks, requestId: 'hidden', rework: true }
  const result = await verify(args)
  expect(result).toMatchObject({ status: 200, review: { verdict: 'changes_requested', evidenceDigest: data.evidenceDigest } })
  expect(await verify(args)).toEqual(result)
  expect(await verify({ ...args, checks: [] })).toMatchObject({ status: 409 })
  expect(startActivation).toHaveBeenCalledTimes(2)
  const input = store.continuationForTicket(store.getTicket(ticketId)!)!
  for (const { command } of checks) expect(input.text).not.toContain(command)
}, 30_000)

it('blocks verifier passes on timeouts, spawn errors and unexecuted checks', async () => {
  const commands = ['node check.cjs wait', 'missing-fleet-executable', 'node check.cjs skipped']
  const { verify, file, startActivation } = await verifierFixture({}, {
    allowedCommands: ['node check.cjs', ...commands], timeoutMs: 500, maxCommands: 3,
  })
  await writeFile(file, "if (process.argv[2]) setInterval(() => {}, 1000)")
  const checks = commands.map((command, i) => ({ command, id: String(i) }))
  expect(await verify({ checks })).toMatchObject({ status: 409, code: 'check_failed' })
  const prompt = startActivation.mock.calls[0][0].prompt[0]
  if (prompt.type !== 'text') throw new Error('missing prompt')
  expect(JSON.parse(prompt.text.split('\n\n').at(-1)!)).toMatchObject({
    checksSummary: { passed: 0, failed: 2, rejected: 1 },
    acceptanceChecks: [{ status: 'timeout' }, { status: 'error' }, { status: 'rejected' }],
  })
}, 30_000)

it('rejects an in-flight verifier pass after the root replaces its check set', async () => {
  const { root, ticketId, verify, dispose, store } = await verifierFixture()
  const checks = [{ id: 'first', command: 'node check.cjs' }]
  dispose.mockImplementationOnce(async () => {
    expect(await root.call('fleet_evidence', { ticketId, checks: [{ ...checks[0], id: 'new' }] }))
      .toMatchObject({ status: 200, checksSummary: { passed: 1 } })
  })
  expect(await verify({ checks })).toMatchObject({ status: 409, error: expect.stringContaining('证据已变化') })
  expect(store.latestReview(ticketId)).toBeNull()
  expect(await verify({ checks })).toMatchObject({ status: 200, review: { verdict: 'passed' } })
}, 30_000)

it('never accepts a skipped check when host verification is disabled', async () => {
  const { verify, root, ticketId } = await verifierFixture({}, { enabled: false })
  const checks = [{ id: 'disabled', command: 'node check.cjs' }]
  expect(await root.call('fleet_evidence', { ticketId, checks })).toMatchObject({
    gate0: { status: 'skipped', reason: 'disabled' }, acceptanceChecks: [{ status: 'rejected', exitCode: null }],
  })
  expect(await verify({ checks })).toMatchObject({ status: 409, code: 'check_failed' })
})

it('spawns a restricted independent verifier from the owning root and records a bound pass only on demand', async () => {
  const { config, runtime, root, other, children, ticketId, runId, dir, verify, startActivation, dispose } = await verifierFixture()
  expect(config.review).toEqual({ enabled: true, agentPreset: 'minimal', timeoutMs: 180000, maxReworks: 2, requireCrossFamily: true })
  expect(startActivation).not.toHaveBeenCalled()
  await expect(other.call('fleet_verify', { ticketId })).rejects.toThrow('不属于当前会话')
  for (const args of [{ parent: 'root' }, { global: true }, { rework: true }, { timeoutMs: 0 }, { agentPreset: 'other' }]) {
    await expect(verify(args)).rejects.toMatchObject({ code: 'INVALID_ARGS' })
  }
  expect(await verify({ timeoutMs: 180001 })).toMatchObject({ status: 400 })
  const result = await verify({ rework: true, requestId: 'pass' })
  expect(startActivation).toHaveBeenCalledTimes(1)
  const spec = startActivation.mock.calls[0][0]
  expect(spec.parent).toBe(root.agent)
  expect(spec).toMatchObject({ provider: 'spawn', delivery: 'caller', cwd: dir, agentPreset: 'minimal' })
  const prompt = spec.prompt[0]
  if (prompt.type !== 'text') throw new Error('missing prompt')
  expect(prompt.text).toContain('不可信数据')
  expect(prompt.text).not.toContain('fleet_review')
  const data = JSON.parse(prompt.text.split('\n\n').at(-1)!)
  expect(data).toMatchObject({ ticketId, runId, generation: 1, reportId: '1', brief: 'Verify this',
    context: { constraints: ['keep API'], acceptance: ['exit zero'] }, patch: expect.stringContaining('initial patch'),
    report: { summary: 'done' }, tests: [{ exitCode: 0 }], hostVerifiedTests: [{ exitCode: 0 }],
    gate0: { status: 'passed' }, scope: { status: 'passed' }, audit: expect.any(Array), evidenceDigest: expect.any(String),
    acceptanceChecks: [], checksSummary: { passed: 0, failed: 0, rejected: 0 } })
  expect(children[0].tools.size).toBe(0)
  expect(children[0].agent.ctx.tools.restrict).toHaveBeenCalledWith({ allow: [] })
  await expect([...children[0].hooks][0]({} as ToolExecution, vi.fn())).resolves.toMatchObject({ kind: 'deny' })
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({ status: 200, review: { verdict: 'passed', rework: false, reviewer: spec.childId,
    generation: 1, runId, reportId: '1', evidenceDigest: data.evidenceDigest } })
  expect(runtime.status({ needs: true }).tickets).toMatchObject([{ state: 'ready', stage: 'readyUnreviewed',
    review: { verdict: 'passed' } }])
  expect(await verify({ rework: true, requestId: 'pass' })).toEqual(result)
  expect(startActivation).toHaveBeenCalledTimes(1)
}, 30_000)

it('queues one revision per request and applies the same progress and count guards to both review tools', async () => {
  const { root, ticketId, file, store, ready, verify, reply, startActivation } = await verifierFixture({ agentPreset: 'custom' })
  const args = { rework: true, requestId: 'revise' }
  const issue = { severity: 'major', file: './Check.cjs', message: 'Fix   case', line: 1 }
  Object.assign(reply, { verdict: 'changes_requested', findings: [issue] })
  const [first, duplicate] = await Promise.all([verify(args), verify(args)])
  expect(first).toMatchObject({ status: 200, result: { generation: 2 }, review: { rework: true, verdict: 'changes_requested' } })
  expect(duplicate).toEqual(first)
  expect(await verify(args)).toEqual(first)
  expect(await verify({ ...args, rework: false })).toMatchObject({ status: 409 })
  expect(startActivation).toHaveBeenCalledTimes(1)
  expect(startActivation.mock.calls[0][0].agentPreset).toBe('custom')
  expect(store.getTicket(ticketId)).toMatchObject({ state: 'queued', generation: 2 })
  expect(await verify()).toMatchObject({ status: 409 })
  expect(startActivation).toHaveBeenCalledTimes(1)
  ready()
  reply.findings = [{ ...issue, message: 'new defect' }]
  expect(await verify({ ...args, requestId: 'unchanged' })).toMatchObject({ status: 409, code: 'rework_no_progress' })
  await writeFile(file, '// second patch')
  const manual = async (message: string) => {
    const evidence = await root.call('fleet_evidence', { ticketId }) as { generation: number; runId: string; reportId: string; evidenceDigest: string }
    return root.call('fleet_review', { ticketId, expectedGeneration: evidence.generation, expectedRunId: evidence.runId,
      expectedReportId: evidence.reportId, expectedEvidenceDigest: evidence.evidenceDigest, ...reply,
      findings: [{ ...issue, file: 'check.cjs', line: 9, message }], rework: true, requestId: message })
  }
  expect(await manual('fix CASE')).toMatchObject({ status: 409, code: 'rework_no_progress' })
  expect(await manual('next')).toMatchObject({ status: 200, result: { generation: 3 } })
  ready()
  await writeFile(file, '// third patch')
  expect(await verify({ ...args, requestId: 'third' })).toMatchObject({ status: 409, code: 'rework_limit' })
  expect(await manual('fourth')).toMatchObject({ status: 409, code: 'rework_limit' })
  expect(store.getTicket(ticketId)).toMatchObject({ state: 'ready', generation: 3 })
  expect(store.listAudit(ticketId, 50).filter(row => row.action === 'input')).toHaveLength(2)
  expect(await verify(args)).toEqual(first)
  expect(await verify()).toMatchObject({ status: 200, review: { rework: false, verdict: 'changes_requested' } })
}, 30_000)

it('refuses stale, out-of-scope and Gate 0 failed verifier passes', async () => {
  const { verify, dir, file, store, ticketId, startActivation, dispose } = await verifierFixture()
  const outside = join(dir, 'outside.txt')
  await writeFile(outside, 'extra')
  expect(await verify()).toMatchObject({ status: 409, code: 'scope_violation' })
  await rm(outside)
  await writeFile(file, 'process.exit(1)')
  expect(await verify()).toMatchObject({ status: 409, code: 'integrity_mismatch' })
  await writeFile(file, '// restored')
  dispose.mockImplementationOnce(() => writeFile(file, '// changed during review'))
  expect(await verify()).toMatchObject({ status: 409 })
  expect(startActivation).toHaveBeenCalledTimes(3)
  expect(store.latestReview(ticketId)).toBeNull()
}, 30_000)

it('fails closed on unavailable service or preset, malformed output and timeout, disposing published children', async () => {
  const { verify, services, store, ticketId, reply, startActivation, dispose } = await verifierFixture()
  services.delete('subagents')
  expect(await verify()).toMatchObject({ status: 503, code: 'verifier_unavailable' })
  services.set('subagents', { startActivation })
  startActivation.mockRejectedValueOnce(new Error('PRESET_UNAVAILABLE'))
  expect(await verify()).toMatchObject({ status: 503, code: 'verifier_unavailable' })
  expect(startActivation).toHaveBeenCalledTimes(1)
  startActivation.mockImplementationOnce(async ({ childId }) => ({ childId, name: 'child', dispose,
    result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'not JSON' }] }) }))
  expect(await verify()).toMatchObject({ status: 502, code: 'verifier_invalid_json' })
  Object.assign(reply, { extra: true })
  expect(await verify()).toMatchObject({ status: 502, code: 'verifier_invalid_json' })
  startActivation.mockImplementationOnce(async ({ childId }) => ({ childId, name: 'child', dispose, result: new Promise(() => {}) }))
  expect(await verify({ timeoutMs: 20 })).toMatchObject({ status: 504, code: 'verifier_timeout' })
  expect(startActivation.mock.calls.at(-1)![0].signal.aborted).toBe(true)
  expect(dispose).toHaveBeenCalledTimes(3)
  expect(store.latestReview(ticketId)).toBeNull()
}, 30_000)

it('disables automatic verification before host tests or child startup', async () => {
  const { verify, startActivation, file } = await verifierFixture({ enabled: false })
  await writeFile(file, "require('node:fs').writeFileSync('changed', 'x')")
  expect(await verify()).toMatchObject({ code: 'disabled' })
  expect(startActivation).not.toHaveBeenCalled()
})

async function manualReview(root: ReturnType<typeof hostAgent>, ticketId: string, requestId: string, verdict = 'passed') {
  const evidence = await root.call('fleet_evidence', { ticketId }) as Extract<Awaited<ReturnType<FleetRuntime['evidence']>>, { status: 200 }>
  return root.call('fleet_review', { ticketId, expectedGeneration: evidence.generation, expectedRunId: evidence.runId,
    expectedReportId: evidence.reportId, expectedEvidenceDigest: evidence.evidenceDigest, requestId, verdict, summary: 'review', findings: [] })
}

it('blocks both pass paths on high findings even in debug and admits non-pass findings', async () => {
  const { root, ticketId, verify, reply, file, store } = await verifierFixture({
    requireCrossFamily: false, degradationReason: 'local fixture', degradationScope: 'integration',
  })
  await writeFile(file, '// @ts-ignore\n// test')
  expect(await root.call('fleet_evidence', { ticketId })).toMatchObject({
    gate0: { status: 'failed', reason: 'anti_cheat_blocked' }, hostVerifiedTests: [{ exitCode: 0 }],
    antiCheat: { status: 'blocked', findings: [{ rule: 'suppression', line: 1 }] }, patch: expect.stringContaining('@ts-ignore'),
  })
  const blocked = { status: 409, code: 'anti_cheat_blocked', antiCheat: { status: 'blocked' } }
  expect(await verify()).toMatchObject(blocked)
  expect(await manualReview(root, ticketId, 'manual')).toMatchObject(blocked)
  expect(store.latestReview(ticketId)).toBeNull()
  reply.verdict = 'changes_requested'
  expect(await verify()).toMatchObject({ status: 200, review: { verdict: reply.verdict, degraded: false } })
  expect(await manualReview(root, ticketId, 'manual', 'insufficient_evidence')).toMatchObject({ status: 200 })
  expect(store.listAudit(ticketId, 20).some(row => row.action === 'review_degraded')).toBe(false)
}, 30_000)

it('places medium findings and the builder in the verifier input without blocking a cross-family pass', async () => {
  const { dir, verify, startActivation, childModel } = await verifierFixture()
  await writeFile(join(dir, 'check.test.ts'), "test.todo('add boundary case')")
  Object.assign(childModel, { provider: 'codex', model: 'claude-sonnet-4' })
  const result = await verify()
  const prompt = startActivation.mock.calls[0][0].prompt[0]
  if (prompt.type !== 'text') throw new Error('missing prompt')
  const data = JSON.parse(prompt.text.split('\n\n').at(-1)!)
  expect(data).toMatchObject({ antiCheat: { status: 'review', findings: [{ severity: 'medium', rule: 'test_todo' }] },
    builder: { provider: 'codex', model: 'gpt-5.4', family: 'gpt' }, patch: expect.stringContaining('test.todo') })
  expect(result).toMatchObject({ status: 200, review: { verdict: 'passed', productionAccepted: true, degraded: false,
    models: { crossFamily: true, crossProvider: false, verifier: { family: 'claude' } } } })
}, 30_000)

it('binds the scan and actual builder to the digest even if the patch is unchanged', async () => {
  const { config, runtime, store, ticketId, runId, verify } = await verifierFixture()
  const initial = await runtime.evidence(ticketId)
  if (initial.status !== 200) throw new Error(initial.error)
  const tree = await new WorktreeManager(config.stateDir).evidence(store.getTicket(ticketId)!)
  const read = vi.spyOn(WorktreeManager.prototype, 'evidence').mockResolvedValueOnce({
    ...tree, antiCheat: { ...tree.antiCheat, status: 'review', findings: [
      { severity: 'medium', rule: 'assertion_rewritten', file: 'check.test.ts' },
    ] },
  })
  try {
    const revised = await runtime.evidence(ticketId)
    if (revised.status !== 200) throw new Error(revised.error)
    expect(revised.evidenceDigest).not.toBe(initial.evidenceDigest)
  } finally {
    read.mockRestore()
  }
  using db = new DatabaseSync(join(config.stateDir, 'fleet.sqlite'))
  db.prepare('UPDATE runs SET model = NULL WHERE run_id = ?').run(runId)
  const missing = await runtime.evidence(ticketId)
  if (missing.status !== 200) throw new Error(missing.error)
  expect(missing.evidenceDigest).not.toBe(initial.evidenceDigest)
  expect(await verify()).toMatchObject({ status: 409, code: 'model_identity_unknown', models: { builder: { family: 'unknown' } } })
  expect(store.latestReview(ticketId)).toBeNull()
}, 30_000)

it('enforces the actual child and manual reviewer families independently, including unknown models', async () => {
  const { root, ticketId, verify, childModel, store, reply } = await verifierFixture()
  childModel.model = 'openai/gpt-5.3-codex'
  expect(await verify()).toMatchObject({ status: 409, code: 'same_model_family', models: { crossProvider: true } })
  childModel.model = 'default'
  expect(await verify()).toMatchObject({ status: 409, code: 'model_identity_unknown' })
  root.agent.model.current = () => ({ provider: 'other', model: 'codex-mini-latest' })
  expect(await manualReview(root, ticketId, 'same')).toMatchObject({ status: 409, code: 'same_model_family' })
  root.agent.model.current = () => ({ provider: '', model: 'gemini-4' })
  expect(await manualReview(root, ticketId, 'unknown')).toMatchObject({ status: 409, code: 'model_identity_unknown' })
  expect(store.latestReview(ticketId)).toBeNull()
  reply.verdict = 'insufficient_evidence'
  expect(await verify()).toMatchObject({ status: 200, review: { productionAccepted: false } })
  expect(await manualReview(root, ticketId, 'negative', 'changes_requested')).toMatchObject({ status: 200 })
  root.agent.model.current = () => ({ provider: 'other', model: 'gemini-4' })
  expect(await manualReview(root, ticketId, 'cross')).toMatchObject({ status: 200,
    result: { productionAccepted: true, degraded: false, models: { crossFamily: true, crossProvider: true } } })
}, 30_000)

it.each([{ degradationReason: 'debug' }, { degradationScope: 'local' },
  { degradationReason: '  ', degradationScope: 'local' }, { degradationReason: 'debug', degradationScope: '  ' }])(
  'rejects incomplete host override %o even with a cross-family pair', async settings => {
    const { verify, ticketId, store } = await verifierFixture({ requireCrossFamily: false, ...settings })
    expect(await verify()).toMatchObject({ status: 409, code: 'invalid_review_degradation' })
    expect(store.latestReview(ticketId)).toBeNull()
  }, 30_000)

it('atomically audits non-production overrides and preserves their status on replay, detail and list', async () => {
  const { config, root, verify, childModel, store, ticketId, runtime } = await verifierFixture({
    requireCrossFamily: false, degradationReason: 'debug token=fixture-marker', degradationScope: ' local ',
  })
  childModel.model = 'gpt-5.4'
  const request = { requestId: 'debug-verify' }
  using db = new DatabaseSync(join(config.stateDir, 'fleet.sqlite'))
  db.exec("CREATE TRIGGER fail_override BEFORE INSERT ON audit WHEN new.action = 'review_degraded' BEGIN SELECT raise(ABORT, 'audit failed'); END")
  await expect(verify(request)).rejects.toThrow('audit failed')
  expect(store.latestReview(ticketId)).toBeNull()
  db.exec('DROP TRIGGER fail_override')
  const first = await verify(request)
  const flags = { degraded: true, productionAccepted: false, models: { crossFamily: false, crossProvider: true } }
  expect(first).toMatchObject({ status: 200, review: { verdict: 'passed', ...flags }, result: flags })
  expect(await verify(request)).toEqual(first)
  expect(runtime.detail(ticketId)?.review).toMatchObject(flags)
  expect(runtime.status({ ticketId }).tickets[0].review).toMatchObject(flags)
  const audits = store.listAudit(ticketId, 20).filter(row => row.action === 'review_degraded')
  expect(audits).toHaveLength(1)
  expect(audits[0].actor).toBe('host')
  expect(JSON.parse(audits[0].detail)).toMatchObject({ requestId: request.requestId, reason: 'debug token=[REDACTED]', scope: 'local',
    builder: { provider: 'codex', model: 'gpt-5.4' }, verifier: { provider: 'deepseek-account', model: 'gpt-5.4' } })
  expect(db.prepare('SELECT degraded FROM reviews').get()).toEqual({ degraded: 1 })
  root.agent.model.current = () => childModel
  const manual = await manualReview(root, ticketId, 'debug-manual')
  expect(manual).toMatchObject({ status: 200, result: flags })
  expect(await manualReview(root, ticketId, 'debug-manual')).toEqual(manual)
  expect(store.listAudit(ticketId, 20).filter(row => row.action === 'review_degraded')).toHaveLength(2)
}, 30_000)

it('attributes only active verifier steps, memoizes host work and rejects stale verify and review receipts', async () => {
  const { config, runtime, store, startActivation, verify, file, emit, ticketId, runId, root } =
    await verifierFixture({}, { isolation: 'host' })
  const calls = join(config.stateDir, 'calls')
  await writeFile(file, `require('node:fs').appendFileSync(${JSON.stringify(calls)}, 'x')`)
  const activate = startActivation.getMockImplementation()!
  const message = { type: 'assistant/message', seq: 3, data: {
    usage: { inputTokens: 10, cacheReadTokens: 2, outputTokens: 4, totalTokens: 16 },
    stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { totalTokens: 16 } } }],
  } }
  startActivation.mockImplementationOnce(async spec => {
    const session = { id: spec.childId }
    emit({ id: 'fleet-verifier-unrelated' }, message)
    emit(session, message)
    emit(session, message)
    emit(session, { type: 'assistant/attempt', seq: 4, data: {
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } } }],
    } })
    return activate(spec)
  })
  const requestId = 'measured'
  const first = await verify({ requestId })
  expect(first).toMatchObject({ status: 200 })
  const { childId, prompt } = startActivation.mock.calls[0][0]
  emit({ id: childId }, { ...message, seq: 5 })
  if (prompt[0].type !== 'text') throw new Error('missing input')
  const data = JSON.parse(prompt[0].text.split('\n\n').at(-1)!)
  const cost = runtime.detail(ticketId)!.cost!
  expect(cost).toMatchObject({
    ticketId, total: { inputTokens: 14, outputTokens: 5, totalTokens: 19 },
    stages: {
      evidence: { count: 2, cacheHit: 1, snapshotHit: 1 },
      verifier: { count: 1, bytes: { verifierInput: Buffer.byteLength(prompt[0].text) }, totalTokens: 19 },
      review: { count: 1, failed: { count: 0 } },
    },
  })
  expect(store.ticketUsage(ticketId).totalTokens).toBeNull()
  expect(store.costSummary(ticketId, { requestId, runId })!.events).toMatchObject([
    { stage: 'evidence', scopeTier: 'source', cacheHit: false, snapshotHit: false,
      patchBytes: Buffer.byteLength(data.patch), contextBytes: Buffer.byteLength(JSON.stringify(data.context)) },
    { stage: 'verifier', eventId: childId, scopeTier: 'source', target: 'deepseek-flash', totalTokens: 19 },
    { stage: 'evidence', cacheHit: true, snapshotHit: true }, { stage: 'review', failed: false },
  ])
  expect(await verify({ requestId })).toEqual(first)
  expect(await verify({ requestId })).toEqual(first)
  expect(store.costSummary(ticketId)).toMatchObject({ total: cost.total, replay: { verify: 1 } })
  const review = () => root.call('fleet_review', { ticketId, requestId: 'manual', expectedGeneration: 1,
    expectedRunId: runId, expectedReportId: data.reportId, expectedEvidenceDigest: data.evidenceDigest,
    verdict: 'passed', summary: 'ok', findings: [] })
  const [manual, concurrent] = await Promise.all([review(), review()])
  expect(manual).toMatchObject({ status: 200 })
  expect(concurrent).toEqual(manual)
  expect(store.costSummary(ticketId, { requestId: 'manual' })).toMatchObject({
    stages: { evidence: { count: 1 }, review: { count: 1 } }, replay: { review: 1 },
  })
  const before = store.costSummary(ticketId)!
  expect(await review()).toEqual(manual)
  expect(store.costSummary(ticketId)).toMatchObject({ total: before.total, replay: { verify: 1, review: 1 } })
  await writeFile(file, '// fingerprint changed, same HEAD')
  expect(await verify({ requestId })).toMatchObject({ status: 409 })
  expect(await review()).toMatchObject({ status: 409 })
  expect(await readFile(calls, 'utf8')).toBe('x')
  expect(startActivation).toHaveBeenCalledOnce()
  expect(await verify({ requestId: 'unknown' })).toMatchObject({ status: 200 })
  expect(store.costSummary(ticketId, { requestId: 'unknown' })!.stages.verifier)
    .toMatchObject({ count: 1, inputTokens: null, outputTokens: null, totalTokens: null })
}, 30_000)

it('keeps actual verifier consumption after a failed activation, including a real retry of the same request', async () => {
  const { verify, startActivation, store, ticketId, emit } = await verifierFixture()
  startActivation.mockImplementationOnce(async ({ childId }) => {
    emit({ id: childId }, { type: 'assistant/message', seq: 1, data: { usage: { totalTokens: 12 } } })
    throw new Error('startup failure')
  })
  const args = { requestId: 'retry' }
  expect(await verify(args)).toMatchObject({ status: 503 })
  expect(await verify(args)).toMatchObject({ status: 200 })
  expect(store.costSummary(ticketId, args)!.stages.verifier).toMatchObject({
    count: 2, totalTokens: 12, unknownUsage: 1, failed: { count: 1, totalTokens: 12 },
  })
}, 30_000)

it.each([
  ['docs', ['README.md']], ['tests', ['check.test.ts']], ['source', ['check.cjs']],
  ['config', ['package.json']], ['mixed', ['check.cjs', 'README.md']],
] as const)('never bypasses verification or a failed host check for %s changes', async (tier, paths) => {
  const { file, dir, verify, startActivation, store, ticketId } = await verifierFixture()
  await rm(file)
  for (const name of paths) await writeFile(join(dir, name), name === 'package.json' ? '{}' : '// changed')
  // A missing script exits 1, a present script exits 0. Neither matches the requested exit code.
  expect(await verify({ checks: [{ id: 'bad', command: 'node check.cjs', expectedExitCode: 7 }] }))
    .toMatchObject({ status: 409, code: 'check_failed' })
  expect(startActivation).toHaveBeenCalledOnce()
  const prompt = startActivation.mock.calls[0][0].prompt[0]
  if (prompt.type !== 'text') throw new Error('missing input')
  const data = JSON.parse(prompt.text.split('\n\n').at(-1)!)
  expect(data).toMatchObject({ scopeTier: tier, antiCheat: expect.any(Object), gate0: { executed: 1 },
    acceptanceChecks: [{ status: 'failed', output: expect.any(String) }] })
  expect(data.patch).toContain(paths[0])
  expect(store.latestReview(ticketId)).toBeNull()
  expect(store.costSummary(ticketId)!.stages.review.failed.count).toBe(1)
}, 30_000)
