import type { Context } from '@deepseek-ai/cordis'
import { rm } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { DshHost } from '../src/app/ds-host.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import { Config } from '../src/deployment.ts'
import { knownUsage, sumTokens, type TokenSummary } from '../src/store/cost.ts'
import { tempDir } from './support.ts'

it.each(['subagent_codex', 'spawn_agent', 'agent_team', 'run_code'])('stops and audits nested DS %s', async name => {
  const id = 'fleet-task'
  const cwd = '/work/task'
  let guard!: (args: object, next: () => void) => Promise<unknown>
  const next = vi.fn()
  const agent = {
    id, session: { header: { id, cwd } }, cancel: vi.fn(), followup: vi.fn(),
    ctx: { on(_: string, hook: typeof guard) { guard = hook } },
    async whenIdle() {
      const args = { code: 'return await tools.spawn_agent({})' }
      expect(await guard({ name, arguments: args }, next)).toMatchObject({ kind: 'deny' })
    },
  }
  const audit = vi.fn()
  const host = new DshHost({ agents: { get: () => agent } } as unknown as Context, undefined, audit)
  await expect(host.prompt(id, 'test', new AbortController().signal, cwd)).rejects.toMatchObject({ code: 'policy_violation' })
  expect(agent.cancel).toHaveBeenCalledOnce()
  expect(next).not.toHaveBeenCalled()
  expect(JSON.parse(audit.mock.calls[0][3])).toMatchObject({
    rule: 'nested_orchestration', decision: 'deny', code: 'policy_violation', tool: name === 'run_code' ? 'spawn_agent' : name,
  })
})

it('charges cached steps once, tracks gaps and preserves both verifier tool barriers', async () => {
  const stateDir = await tempDir('telemetry')
  let emit!: (session: { id: string }, event: object) => void
  let close!: () => Promise<void>
  const restrict = vi.fn()
  const on = vi.fn()
  const verifier = { id: 'fleet-verifier-test', session: { header: {} }, ctx: { tools: { restrict }, on } }
  const ctx = {
    agents: { list: () => [verifier] }, logger: { warn: vi.fn(), error: vi.fn() },
    effect(setup: () => typeof close) { close = setup() },
    on(name: string, callback: typeof emit) { if (name === 'session/event') emit = callback },
  } as unknown as Context
  const runtime = new FleetRuntime(ctx, Config({ stateDir, deliver: { enabled: false } }))
  runtime.mount()
  try {
    expect(restrict).toHaveBeenCalledWith({ allow: [] })
    expect(on).toHaveBeenCalledWith('tools/pre-execute', expect.any(Function), { prepend: true })
    await expect(on.mock.calls[0][1]({ name: 'read' })).resolves.toMatchObject({ kind: 'deny' })
    const store = runtime['store']
    const ticket = store.createTicket({ id: 'task', kind: 'ds', repo: stateDir, cwd: stateDir,
      title: 'test', brief: 'test', branch: 'fleet/test' })
    const runId = store.beginRun(ticket, 'host')!
    store.updateRun(runId, { dsTurn: { promptId: 'prompt', preset: null, capability: 'native' } })
    const worker = { id: 'fleet-task' }
    const notice = { id: 'root' }
    vi.spyOn(store, 'notificationRun').mockReturnValue(runId)
    emit(worker, { type: 'user/message', data: { id: 'prompt' } })
    emit(notice, { type: 'user/message', data: { id: 'notice', source: { kind: 'dsh-fleet', ticketId: 'task', generation: 1 } } })
    const usage = { inputTokens: 2, outputTokens: 1, cacheReadTokens: 3, cacheWriteTokens: 4 }
    const stream = [{ type: 'chunk', chunk: { type: 'usage', usage } }]
    const gap = { type: 'assistant/attempt', seq: 1, data: {} }
    const message = { type: 'assistant/message', seq: 2, data: { usage, stream } }
    emit(worker, gap)
    expect(knownUsage(store, ticket.id, runId)).toBeNull()
    const steps = new Map<number, TokenSummary>()
    runtime['reviews'].activeVerifiers.set(verifier.id, { runId, requestId: 'verify', steps })
    for (const session of [worker, notice, verifier]) {
      emit(session, gap)
      emit(session, message)
      emit(session, message)
    }
    expect(store.knownTokens(ticket.id)).toBe(20)
    expect(knownUsage(store, ticket.id, runId)).toBe(20)
    store.recordCost({ runId, eventId: verifier.id, stage: 'verifier', startedAt: Date.now(), durationMs: 1,
      failed: false, usage: sumTokens(steps.values()) })
    const partial = { inputTokens: 9, totalTokens: 10, unknownUsage: 1 }
    expect(store.costSummary(ticket.id)).toMatchObject({
      total: { totalTokens: 30, unknownUsage: 3 }, stages: { builder: partial, notification: partial, verifier: partial },
    })
    emit(worker, { ...gap, data: { stream } })
    emit(worker, gap)
    expect(store.costSummary(ticket.id)?.stages.builder).toMatchObject({ totalTokens: 20, unknownUsage: 0 })
    expect(knownUsage(store, ticket.id, runId)).toBe(40)
  } finally {
    await close()
    await rm(stateDir, { recursive: true, force: true })
  }
})
