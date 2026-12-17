// Installed only in the private profile. The stock driver is disabled in the
// patch. Its apply() is reached only through this guarded entry point.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import * as headless from '@deepseek-ai/dsh-headless'

export const name = 'm5-supervised'
export const inject = [...headless.inject, 'tools', 'headlessStartup']
const send = event => process.stdout.write(JSON.stringify(event) + '\n')

async function permit(event) {
  // The outer namespace sees the host mailbox read-only. Neither a tool
  // result nor a file written by a worker can release a pending call.
  const nonce = randomUUID()
  send({ ...event, nonce })
  const until = Date.now() + 30_000
  while (!existsSync('/m5-permits/' + nonce)) {
    if (Date.now() >= until) process.exit(71)
    await delay(15)
  }
}

export function apply(ctx) {
  const startup = ctx.get('headlessStartup')
  const phase = process.env.M5_PHASE
  const sessionId = startup.sessionId ?? 'session-' + randomUUID()
  const online = phase === 'run'
  let guarded, denied, observed
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id !== sessionId) return
    // A reload can replace the Agent without changing its session id. Never
    // leave the driver running with a guard attached to the previous object.
    if (guarded && guarded !== agent) process.exit(72)
    if (guarded) return
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.agent !== agent || exec.parent || exec.host) process.exit(72)
      if (!online) {
        assert.ok(exec.callId)
        if (phase === 'wait' && exec.name === 'bash') {
          assert.deepEqual(exec.arguments, { description: 'Wait for this Fleet ticket',
            command: 'node m25-wait.mjs m5-offline', timeoutMs: 260000 })
          return next()
        }
        assert.deepEqual(exec.arguments, {})
        if (exec.name === 'fleet_status') return next()
        denied = exec.name
        return { kind: 'deny', reason: 'M5 offline guard probe' }
      }
      await permit({ type: 'before', sessionId, tool: exec.name, callId: exec.callId, input: exec.arguments })
      return next()
    }, { prepend: true })
    agent.ctx.on('tools/post-execute', async (exec, result, next) => {
      // A failed shell command can be a successful tool invocation in DSH.
      if (online && exec.name === 'bash' && (result.isError || result.value?.exitCode !== 0)) {
        await permit({ type: 'after', sessionId, callId: exec.callId, value: { status: 500, code: 'wait_failed' } })
      } else if (!result.isError) {
        const value = result.value ?? JSON.parse(result.content.map(c => c.text).join(''))
        if (online) await permit({ type: 'after', sessionId, callId: exec.callId, value })
        else if (exec.name === 'fleet_status') observed = Array.isArray(value.tickets)
      }
      return next()
    }, { prepend: true })
    guarded = agent
  })
  ctx.on('session/event', (session, { type, seq, data }) => {
    if (type === 'request/header') {
      if (!online || !guarded || (session.id !== sessionId && !session.id.startsWith('fleet-verifier-'))) process.exit(73)
      const { provider, model, reasoningEffort } = data.header.config
      send({ type: 'model', sessionId: session.id, provider, model, reasoningEffort })
    } else if (online && (type === 'step/start' || type === 'step/end')) {
      send({ type, sessionId: session.id, turn: data.turn, step: data.step })
    } else if (online && (type === 'assistant/message' || type === 'assistant/attempt')) {
      const usage = data.usage ?? data.stream?.findLast(x => x.chunk?.type === 'usage')?.chunk.usage
      send({ type: 'attempt', sessionId: session.id, seq, source: type, committed: type === 'assistant/message', usage })
    }
  })
  async function start() {
    await ctx.get('loader')?.await()
    assert.ok(ctx.get('sessionPersistence') && ctx.get('subagents')?.startActivation)
    if (startup.sessionId) {
      const cut = await ctx.get('sessionQuery').observeSession(sessionId)
      try {
        assert.equal(cut.header.cwd, process.cwd())
        assert.equal(cut.header.id, sessionId)
        assert.equal(cut.projections?.values.agentPreset, null)
        assert.ok(!cut.header.parentSession && cut.header.origin !== 'subagent')
      } finally { cut[Symbol.dispose]() }
    }
    if (online) {
      assert.equal(startup.sessionId, sessionId)
      await permit({ type: 'guard', sessionId })
      headless.apply(ctx, { task: startup.task, sessionId, json: true })
      return
    }
    // Create a durable empty root and prove that the actual, scoped tool
    // pipeline intercepts a denied call and returns an untruncated read.
    const agents = ctx.get('agents')
    const { agent } = phase === 'create'
      ? await agents.create({ sessionId, meta: { cwd: process.cwd() } })
      : await agents.resume({ resumeSessionId: sessionId })
    assert.equal(guarded, agent)
    assert.equal(agent.session.header.id, sessionId)
    assert.equal(agent.session.header.cwd, process.cwd())
    assert.ok(!agent.session.header.parentSession && !agent.session.header.agentPreset)
    const tools = agent.ctx.tools
    for (const tool of ['fleet_delegate', 'fleet_verify', 'fleet_status']) assert.ok(tools.get(tool, agent))
    if (process.env.M5_GROUP === 'single') assert.ok(tools.get('bash', agent))
    assert.equal(!!tools.get('fleet_wait', agent), process.env.M5_GROUP !== 'single')
    const probe = (name, args = '{}') => tools.execute({ agent, signal: AbortSignal.timeout(5000),
      calls: [{ type: 'tool-call', name, arguments: args, id: randomUUID() }] })
    assert.ok((await probe('fleet_control')).results[0].result.isError)
    assert.equal(denied, 'fleet_control')
    await probe('fleet_status')
    assert.ok(observed)
    if (phase === 'wait') {
      const { value } = (await probe('bash', startup.task)).results[0].result
      assert.equal(value.kind, 'foreground')
      assert.equal(value.exitCode, 0)
      assert.equal(value.timeoutMs, 260000)
      assert.deepEqual(JSON.parse(value.stdout.text), { ticketId: 'm5-offline', state: 'cancelled', generation: 1 })
    }
    await ctx.get('sessions').flush(agent.session)
    send({ phase, sessionId, guard: true, modelCalls: 0 })
    ctx.get('appExit')(0)
  }
  start().catch(() => ctx.get('appExit')(74))
}
