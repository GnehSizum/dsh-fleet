import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { reportSchema } from '../../src/reports/schema.ts'

const fromDsh = createRequire(process.env.FLEET_ACCEPTANCE_DSH_ENTRY)
const { LlmAdapter } = await import(pathToFileURL(fromDsh.resolve('@deepseek-ai/dsh-llm')))

export const inject = ['sessionController', 'agentPresets', 'llm', 'tools', 'webServer']

const preset = process.env.PRESET
const rootPtc = preset === 'ptc'
const live = process.env.LIVE_DS === '1'
const state = process.env.FLEET_ACCEPTANCE_STATE
const fleetTools = ['fleet_delegate', 'fleet_status', 'fleet_control', 'fleet_collect', 'fleet_answer', 'fleet_trace', 'fleet_cancel', 'fleet_evidence', 'fleet_review', 'fleet_verify']
const toolCallId = 'fleet-preset-call'

const textOf = (message) => message.content.filter(({ type }) => type === 'text').map(({ text }) => text).join('')

class FixtureModel extends LlmAdapter {
  async resolveModel(provider, model) {
    assert.equal(model, 'fixture')
    return { provider, id: model, name: model, defaultMaxTokens: 4096 }
  }

  async *stream({ messages, tools, signal }) {
    signal.throwIfAborted()
    try {
      yield* this.respond(messages, tools ?? [])
    } catch (error) {
      this.failure = error
      throw error
    }
  }

  *respond(messages, tools) {
    const result = messages.findLast(({ role }) => role === 'tool')
    if (!result) {
      const nativeTools = tools.map(({ name }) => name)
      if (rootPtc) {
        assert.deepEqual(nativeTools, ['run_code'], 'PTC exposes only the native transport')
        const system = messages.filter(({ role }) => role === 'system').map(textOf).join('\n')
        for (const name of fleetTools) {
          assert.ok(new RegExp(`^\\s*${name}\\s*:`, 'm').test(system), `PTC SDK is missing ${name}`)
        }
      } else {
        for (const name of fleetTools) assert.ok(nativeTools.includes(name), `Native schema is missing ${name}`)
        if (preset === 'minimal') {
          for (const name of ['read', 'write', 'edit']) assert.ok(!nativeTools.includes(name), `minimal exposed ${name}`)
        }
      }

      const tool = live ? 'fleet_delegate' : 'fleet_status'
      const args = live ? {
        kind: 'ds', repo: process.cwd(), title: 'DS worker acceptance',
        brief: 'Use the write tool to create ptc-worker.txt in this worktree with exactly two bytes: ok. '
          + 'Read the file back to verify the contents. Return a ready JSON report after verifying it. Do not commit.',
      } : {}
      const name = rootPtc ? 'run_code' : tool
      // DSH 0.3 runs a scoped REPL: no top-level return; inspect() publishes the result.
      const code = `const result = await tools.${tool}(${JSON.stringify(args)})\ninspect(JSON.stringify(result))`
      const input = JSON.stringify(rootPtc ? { code,
        description: live ? 'Delegate the worker acceptance task' : 'Read Fleet status' } : args)
      yield { type: 'block-start', blockType: 'tool-call', index: 0 }
      yield { type: 'tool-call-delta', index: 0, id: toolCallId, name, argumentsDelta: input }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: toolCallId, name, arguments: input } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    assert.equal(result.toolCallId, toolCallId)
    assert.ok(!result.isError, `${result.name} returned a tool error: ${textOf(result).slice(0, 240)}`)
    const payload = JSON.parse(textOf(result))
    if (live) assert.match(payload.ticketId, /^[a-f0-9-]{36}$/)
    else {
      assert.deepEqual(payload.tickets, [])
      assert.equal(payload.total, 0)
      assert.equal(payload.running, 0)
    }
    this.payload = payload
    const text = 'Fleet tool result confirmed.'
    yield { type: 'block-start', blockType: 'text', index: 0 }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx) {
  const fixture = new FixtureModel()
  ctx.llm.registerAdapter(['fleet-preset-fixture'], fixture)
  process.once('message', async (message) => {
    if (message !== 'fleet-acceptance-start') return
    let result
    try {
      result = await run(ctx, fixture)
    } catch (error) {
      result = { reason: error.message }
    }
    process.send({ type: 'fleet-acceptance-result', result })
  })
  process.send({ type: 'fleet-acceptance-ready' })
}

async function run(ctx, fixture) {
  assert.equal(ctx.agentPresets.defaultId, preset)
  const { sessionId } = await ctx.sessionController.create({ sessionId: 'presets-accept-root', cwd: process.cwd() })
  const { agent } = await ctx.sessionController.resolveAgent(sessionId)
  assert.ok(agent, 'Web host did not resolve the root session')
  assert.equal(ctx.agentPresets.composedPreset(agent.ctx), preset, 'Root session preset')
  if (rootPtc) {
    // A PTC root exposes only the program transport; the Fleet tools are checked
    // through the SDK bindings in the system prompt by the fixture model below.
    assert.ok(ctx.tools.get('run_code', agent), 'Root ptc scope is missing run_code; tools service is loaded')
  } else {
    for (const name of fleetTools) {
      assert.ok(ctx.tools.get(name, agent), `Root ${preset} scope is missing ${name}; tools service is loaded`)
    }
  }
  const text = live ? 'Delegate the worker acceptance task to a DS worker.' : 'Read Fleet status.'
  agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  await agent.whenIdle()
  if (fixture.failure) throw fixture.failure
  assert.ok(fixture.payload, 'Fleet tool result did not reach the model')
  return live ? verifyWorker(ctx, agent, fixture.payload.ticketId) : {}
}

async function verifyWorker(ctx, root, ticketId) {
  const signal = AbortSignal.timeout(105_000)
  let ticket
  let report
  if (rootPtc) {
    // A PTC root exposes only run_code; poll the durable store instead of ctx.tools.get().
    const db = new DatabaseSync(join(state, 'fleet.sqlite'), { readOnly: true })
    try {
      do {
        await delay(250, undefined, { signal })
        ticket = db.prepare('SELECT state FROM tickets WHERE id = ?').get(ticketId)
        assert.ok(ticket, 'Worker ticket disappeared')
      } while (['queued', 'running'].includes(ticket.state))
      const row = db.prepare('SELECT payload FROM reports WHERE ticket_id = ? ORDER BY id DESC LIMIT 1').get(ticketId)
      report = row ? reportSchema.parse(JSON.parse(row.payload)) : undefined
    } finally {
      db.close()
    }
    assert.ok(report, 'Worker report is missing')
  } else {
    const call = (name) => ctx.tools.get(name, root).execute({ ticketId }, { signal })
    do {
      await delay(250, undefined, { signal })
      const { tickets } = await call('fleet_status')
      assert.equal(tickets.length, 1)
      ticket = tickets[0]
    } while (['queued', 'running'].includes(ticket.state))
    report = reportSchema.parse(await call('fleet_collect'))
  }
  const db = new DatabaseSync(join(state, 'fleet.sqlite'), { readOnly: true })
  let decisions
  let turn
  try {
    if (ticket.state !== 'ready') {
      const { reason } = db.prepare('SELECT reason FROM runs WHERE ticket_id = ? ORDER BY generation DESC LIMIT 1')
        .get(ticketId) ?? {}
      const detail = providerFailure(reason)
      if (detail) return { skipped: true, reason: `${detail} (ticket ${ticketId})` }
      return { reason: `Worker ticket ${ticketId} reached ${ticket.state}; see Fleet report` }
    }
    const row = db.prepare('SELECT ds_turn FROM runs WHERE ticket_id = ? ORDER BY generation DESC LIMIT 1').get(ticketId)
    turn = JSON.parse(row.ds_turn)
    decisions = db.prepare("SELECT detail FROM audit WHERE ticket_id = ? AND actor = 'policy' AND action = 'tool_call'")
      .all(ticketId).map(({ detail }) => JSON.parse(detail))
  } finally {
    db.close()
  }

  assert.equal(report.state, 'ready')
  assert.ok(report.summary.trim(), 'Ready report needs a summary')
  assert.equal(await readFile(join(state, 'work', ticketId, 'ptc-worker.txt'), 'utf8'), 'ok')
  const { agent } = await ctx.sessionController.resolveAgent(`fleet-${ticketId}`)
  assert.ok(agent, 'Worker session is unavailable')
  const worker = ctx.agentPresets.composedPreset(agent.ctx)
  assert.equal(worker, process.env.WORKER_PRESET ?? 'standard', 'Worker session preset')
  assert.equal(turn.preset, worker, 'Recorded worker preset')
  assert.ok(turn.promptId && Number.isInteger(turn.endSeq), 'Missing worker turn evidence')
  const workerPtc = ctx.agentPresets.inspectCompositions(agent.ctx).some(({ modules }) =>
    modules.some(({ moduleName }) => /tool-(registry|executor)-ptc$/.test(moduleName)))
  assert.equal(turn.capability, workerPtc ? 'ptc' : 'native')
  const allowed = decisions.filter(({ decision }) => decision === 'allow')
  const transport = allowed.filter(({ tool, rule }) => tool === 'run_code' && rule === 'ptc_sdk_call')
  if (workerPtc) {
    assert.ok(turn.ptcReason && transport.length, 'Missing guarded PTC fallback evidence')
  } else {
    for (const name of ['read', 'write']) assert.ok(ctx.tools.get(name, agent), `Worker is missing native ${name}`)
    assert.equal(transport.length, 0, 'Native worker unexpectedly used PTC')
  }
  const events = agent.session.snapshotEvents()
  // DSH 0.3 tool/result carries only the callId; the name belongs to its tool/call.
  const callNames = new Map(events.filter(({ type }) => type === 'tool/call').map(({ data }) => [data.callId, data.name]))
  const tool = allowed.find(({ tool }) => ['write', 'write_file', 'bash'].includes(tool) &&
    events.some(({ type, data }) => workerPtc
      ? type === 'tool/ptc-dispatch' && !data.isError && data.name === tool
      : type === 'tool/result' && !data.message.isError && callNames.get(data.message.toolCallId) === tool))?.tool
  assert.ok(tool, 'Worker audit and session are missing a successful bash or write call')
  return { detail: `ticket=${ticketId} root=${preset} worker=${worker} tool=${tool} run_code=${workerPtc}` }
}

function providerFailure(reason) {
  if (typeof reason !== 'string' || !/^(ds_no_output|ds_error): /.test(reason)) return
  return [
    [/\b(?:401|403)\b|unauthorized|not signed in|missing (?:api key|credential)|not authenticated|login required/i, 'authentication unavailable'],
    [/\b429\b|rate limit|quota|insufficient balance/i, 'rate limit or quota unavailable'],
    [/fetch failed|network error|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i, 'provider connection unavailable'],
    [/unknown model|model not found|no adapter|model is not available|no default model/i, 'provider model unavailable'],
  ].find(([pattern]) => pattern.test(reason))?.[1]
}
