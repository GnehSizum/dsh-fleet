import { randomUUID } from 'node:crypto'
import { appendFileSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { tempDir } from './support.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import { createModelCatalog } from '../src/app/model-catalog.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import { approvedPlan } from '../src/team/approval.ts'
import { TicketStore } from '../src/store/db.ts'
import { selection } from '../evals/stage1/formal/m25-environment.mjs'
import { metrics } from '../evals/stage1/formal/m5-metrics.mjs'
import { contractProbe, deployment, materialize, pilot, plan, recordSchema } from '../evals/stage1/formal/m5-pilot.mjs'
import { Audit, receipt } from '../evals/stage1/formal/m5-pilot-audit.mjs'
import { bindApproval } from '../evals/stage1/formal/m5-pilot-host.mjs'
import { Meter, budget } from '../evals/stage1/formal/m5-pilot-meter.mjs'
import { Protocol } from '../evals/stage1/formal/m5-pilot-protocol.mjs'
import { main, publish, report, reserve, sample } from '../evals/stage1/formal/m5-pilot-runner.mjs'

const dirs = []
async function scratch() {
  const dir = await tempDir('m5-runner')
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function fixture(dir, group) {
  const host = { dir, group, sessionId: 'session-' + randomUUID(), project: join(dir, 'fixture'),
    stateDir: join(dir, 'fleet'), permits: join(dir, 'permits') }
  for (const path of [host.stateDir, host.permits]) mkdirSync(path, { mode: 0o700 })
  host.baseCommit = materialize(host.project)
  host.input = plan(group, host.project)
  host.config = deployment(host.stateDir, group)
  if (group !== 'single') Object.assign(host, await bindApproval(host, Date.now() + 60_000))
  return host
}

it('pins file, session, expiry and deployment before admitting a team', async () => {
  const host = await fixture(await scratch(), 'serial')
  const { input, config, path, frozen } = host
  expect(lstatSync(path).mode & 0o777).toBe(0o600)
  expect(lstatSync(join(host.stateDir, 'team-approvals')).mode & 0o777).toBe(0o700)
  expect(config.team.approvalHashes).toEqual([frozen.approval.fileHash])
  await expect(approvedPlan(input, 'wrong', config, async () => host.baseCommit)).rejects.toThrow(/mismatch/)
  const now = vi.spyOn(Date, 'now').mockReturnValue(frozen.approval.expiresAt)
  await expect(host.verify()).rejects.toThrow()
  now.mockRestore()
  appendFileSync(path, ' ')
  await expect(host.verify()).rejects.toThrow(/Unapproved/)
})

it('rejects out of order calls, extra args, duplicate dispatch and verification without a fresh wait', () => {
  const input = plan('single', '/fixture')
  const p = new Protocol({ input, group: 'single' })
  const first = { tool: 'fleet_delegate', input, callId: '1' }
  expect(() => p.before({ ...first, input: { ...input, kind: 'agy' } })).toThrow()
  p.before(first)
  const ticketId = 'id'
  p.after({ callId: '1', value: { ticketId } })
  const verify = { tool: 'fleet_verify', callId: '3', input: { ticketId, requestId: 'M5-pilot-v1-single-both-g1-verify',
    checks: ['clamp', 'dedupe', 'combined'].map((id, i) => ({ id, command: input.context.commands[i], expectedExitCode: 0 })), rework: true } }
  for (const call of [{ ...first, callId: '2' }, verify, { tool: 'fleet_status', input: { ticketId, global: true }, callId: '2' }]) {
    expect(() => p.before(call)).toThrow()
  }
  const status = { tool: 'fleet_status', callId: '2', input: { ticketId } }
  p.before(status)
  const ready = { tickets: [{ id: ticketId, state: 'ready', generation: 1, currentRunId: 'a' }] }
  p.after({ callId: '2', value: ready })
  expect(() => p.before({ ...verify, input: { ...verify.input, checks: [] } })).toThrow()
  p.before(verify)
  p.after({ callId: '3', value: { status: 200,
    review: { generation: 1, runId: 'a', verdict: 'changes_requested', rework: true } } })
  p.before({ ...status, callId: '4' })
  p.after({ callId: '4', value: ready })
  expect(() => p.before({ ...verify, callId: '5' })).toThrow()
})

it('deduplicates projection, attempts, pending verifier, notification and partial cost', () => {
  const meter = new Meter('root')
  meter.consume({ type: 'session', sessionId: 'root' })
  const id = 'fleet-verifier-' + randomUUID()
  for (const sessionId of ['root', id]) {
    meter.consume({ type: 'model', sessionId, ...selection })
    meter.consume({ type: 'step/start', sessionId, turn: 1, step: 2 })
    const attempt = { type: 'attempt', sessionId, seq: 11, usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 1 } }
    meter.consume(attempt)
    meter.consume(attempt)
    meter.consume({ type: 'step/end', sessionId, turn: 1, step: 2 })
  }
  meter.consume({ type: 'status', phase: 'step_end', turn: 1, step: 2, usage: { totalTokens: 6 } })
  meter.consume({ type: 'final' })
  const builder = { stage: 'builder', runId: 'a', eventId: 'a', totalTokens: 3 }
  const events = [builder, builder, { ...builder, stage: 'notification' }, { ...builder, replay: true }]
  expect(meter.account([{ events }])).toMatchObject({ knownTokens: 15, tokens: null, pendingVerifiers: 1 })
  events.push({ ...builder, stage: 'verifier', eventId: id, totalTokens: 6 })
  expect(meter.account([{ events }])).toMatchObject({ knownTokens: 15, tokens: 15 })
  builder.partialUsage = true
  builder.inputTokens = 9
  expect(meter.account([{ events }])).toMatchObject({ knownTokens: 21, tokens: null })
  expect(() => meter.consume({ type: 'model', ...selection, reasoningEffort: 'low' })).toThrow()
})

it('locks a slot on reservation, preserves history and reports missing and fallback separately', async () => {
  const out = await scratch()
  for (const args of [['--preflight', '--slot', 'dual'], ['--slot', 'single', '--slot', 'dual', '--out', out]]) {
    await expect(main(args)).rejects.toThrow()
  }
  expect(() => reserve(out, 'serial')).toThrow()
  for (const group of pilot.order) {
    const { slot } = reserve(out, group)
    expect(() => reserve(out, group)).toThrow()
    const row = { ...contractProbe(group), ...slot, deviations: [] }
    if (group === 'single') row.success = false
    if (group === 'dual') row.team.peakConcurrency = 1
    row.budgetDebited = row.tokens
    publish(out, row)
    expect(() => publish(out, row)).toThrow()
    const result = report(out)
    expect(result.groups.single.perSuccess.tokens).toBeNull()
    expect(result.groups.dual.missing).toBe(group === 'dual' ? 0 : 1)
    expect(result.serialVsDual.speedup).toBeNull()
    expect(readFileSync(join(result.dir, 'metrics.md'), 'utf8')).not.toContain(slot.batchStartedAt.toString())
  }
  expect(report(out).budgetDebited).toBe(13)
  expect(() => reserve(out, 'dual')).toThrow()
  appendFileSync(join(out, 'results/001.json'), 'invalid')
  expect(() => report(out)).toThrow()
})

it('reports a measured paired speedup only with two successful teams at the required peak', async () => {
  const out = await scratch()
  for (const group of pilot.order) {
    const { slot } = reserve(out, group)
    const row = { ...contractProbe(group), ...slot, deviations: [], elapsedMs: group === 'serial' ? 20 : 10 }
    publish(out, { ...row, budgetDebited: row.tokens })
  }
  expect(await main(['--report', '--out', out])).toMatchObject({
    concurrentComparison: true, serialVsDual: { speedup: 2, paired: true, tokenRatioDualSerial: 1 },
  })
})

const frame = event => 'console.log(' + JSON.stringify(JSON.stringify(event)) + ')\n'
const hook = (type, host) => frame({ type, sessionId: host.sessionId, nonce: randomUUID() })
const launch = (dir, code) => () => ({ file: process.execPath, args: ['-e', code], cwd: dir, env: {} })

it.each(['slot_tokens', 'slot_elapsed', 'protocol_violation'])('interrupts a process group for %s and preserves late usage', async reason => {
  const out = await scratch()
  const { slot, dir } = reserve(out, 'single')
  const host = await fixture(dir, 'single')
  new TicketStore(join(host.stateDir, 'fleet.sqlite')).close()
  const fakeClock = reason === 'slot_elapsed'
  const time = Date.now()
  if (fakeClock) vi.spyOn(Date, 'now').mockReturnValueOnce(time - pilot.perRun.elapsedMs + 1000)
  host.launch = launch(dir, `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'])
    require('node:fs').writeFileSync('pid', String(child.pid))
    process.on('SIGTERM', () => { console.log(JSON.stringify({ type:'status', phase:'step_end', turn:2, step:1, usage:{totalTokens:11} })); process.exitCode=1; clearInterval(timer) })
    const timer = setInterval(()=>{}, 1000)
    ${hook('guard', host)}
    ${frame({ type: 'session', sessionId: host.sessionId })}
    ${frame({ type: 'model', ...selection })}
    ${frame({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { totalTokens: reason === 'slot_tokens' ? 1200002 : 2 } })}
    ${reason === 'protocol_violation' ? frame({ type: 'before', sessionId: host.sessionId,
      tool: 'fleet_review', input: {}, callId: '1', nonce: randomUUID() }) : ''}
  `)
  const row = await sample(slot, host)
  expect(row).toMatchObject({ state: 'interrupted', stopReason: reason, lateUsage: 11, success: null,
    knownTokens: reason === 'slot_tokens' ? 1200013 : 13, tokens: null })
  expect(row.budgetDebited).toBe(Math.max(pilot.perRun.tokens, row.knownTokens))
  const pid = Number(readFileSync(join(dir, 'pid')))
  expect(() => process.kill(pid, 0)).toThrow()
  expect(report(out)).toMatchObject({ budgetDebited: pilot.perRun.tokens, stops: [{ stopReason: 'unclosed' }] })
  publish(out, row)
  expect(() => reserve(out, 'serial')).toThrow()
  expect(report(out).groups.single.missing).toBe(1)
}, 8000)

it('accounts for batch gaps and checks limits before launch', () => {
  const row = { batchStartedAt: 1, previousTokens: 3600000, knownTokens: 0 }
  expect(budget(row, 2)).toBe('batch_tokens')
  expect(budget({ ...row, previousTokens: 0 }, 1 + pilot.batch.elapsedMs)).toBe('batch_elapsed')
})

it('never launches at the batch ceiling, including a team interrupted before approval consumption', async () => {
  const host = await fixture(await scratch(), 'serial')
  new TicketStore(join(host.stateDir, 'fleet.sqlite')).close()
  host.launch = launch(host.dir, 'process.exit(90)')
  const slot = { batchId: pilot.batchId, batchStartedAt: Date.now(), previousTokens: pilot.batch.tokens,
    seq: 2, group: 'serial', task: 'fixture', rep: 'r1' }
  const row = await sample(slot, host)
  expect(row.process).toBeUndefined()
  expect(row).toMatchObject({ state: 'interrupted', stopReason: 'batch_tokens', tokens: null, knownTokens: null,
    team: { planDigest: host.frozen.planDigest, integrationMs: null, integration: { conflicts: null } } })
  recordSchema.parse(row)
})

// Real scheduler, store, approval burn, verification, Foreman and integration.
// The fake adapter only edits this disposable fixture. No provider is started.
it.each(pilot.order)('binds %s evidence through the actual Fleet tools and read-only DB', async group => {
  const dir = await scratch()
  const host = await fixture(dir, group)
  // Simulate a standalone batch outside this ESM repository.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'commonjs' }))
  const meter = new Meter(host.sessionId)
  const protocol = new Protocol(host)
  meter.consume({ type: 'session', sessionId: host.sessionId })
  meter.consume({ type: 'model', ...selection })
  meter.consume({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { totalTokens: 2 } })
  const tools = new Map()
  const agent = { id: host.sessionId, session: { header: { id: host.sessionId } },
    ctx: { tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } } } }
  const rework = group !== 'dual'
  let close, sessionEvent, firstReview = true
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const subagents = { async startActivation({ childId, agentPreset }) {
    expect(agentPreset).toBe('minimal')
    meter.consume({ type: 'model', sessionId: childId, ...selection })
    meter.consume({ type: 'step/start', sessionId: childId, turn: 1, step: 1 })
    meter.consume({ type: 'attempt', sessionId: childId, seq: 1, usage: { totalTokens: 3 } })
    meter.consume({ type: 'step/end', sessionId: childId, turn: 1, step: 1 })
    sessionEvent({ id: childId }, { type: 'request/header', data: { header: { config: selection } } })
    sessionEvent({ id: childId }, { type: 'assistant/message', seq: 1, data: { usage: { totalTokens: 3 } } })
    const pass = rework && firstReview ? { verdict: 'changes_requested', summary: 'test rework',
      findings: [{ severity: 'minor', message: 'test revision' }] } : { verdict: 'passed', summary: 'ok', findings: [] }
    firstReview = false
    return { childId, dispose: async () => {}, result: Promise.resolve({ stopReason: 'completed',
      output: [{ type: 'text', text: JSON.stringify(pass) }] }) }
  } }
  const ctx = { agents: { list: () => [agent], get: () => undefined }, logger,
    get: name => name === 'subagents' ? subagents : undefined,
    on(name, callback) { if (name === 'session/event') sessionEvent = callback },
    effect(setup) { close = setup() } }
  const catalog = createModelCatalog(ctx, 'mock', async () => '{"models":[]}')
  const fleet = new FleetRuntime(ctx, host.config, undefined, catalog)
  const fake = async ({ cwd, title }) => {
    const task = host.frozen?.tasks.find(t => t.title === title) ?? host.input
    for (const path of task.context.ownedPaths) writeFileSync(join(cwd, path), path.startsWith('clamp')
      ? 'exports.clampLimit = n => Number.isInteger(n) && n > 0 ? Math.min(n, 100) : 20\n'
      : 'const seen = new Set()\nexports.dedupeById = xs => xs.filter(x => !seen.has(x.id) && seen.add(x.id))\n')
    if (!firstReview) appendFileSync(join(cwd, task.context.ownedPaths[0]), '// revision\n')
    const done = delay(150).then(() => ({ ok: true, finalText: '', usage: { totalTokens: 4 },
      report: { state: 'ready', summary: 'done', tests: task.context.commands.map(command => ({ command, exitCode: 0 })) } }))
    return { externalId: 'mock', done, cancel: async () => {} }
  }
  vi.spyOn(CodexAdapter.prototype, 'start').mockImplementation(fake)
  vi.spyOn(CodexAdapter.prototype, 'resume').mockImplementation(fake)
  fleet.mount()
  await fleet.whenRecovered()
  const audit = new Audit(host, meter)
  const call = async (tool, input) => {
    const request = { tool, input, callId: randomUUID() }
    audit.poll()
    protocol.projection(request)
    const call = protocol.before(request)
    await audit.before(call)
    const value = await tools.get(tool).execute(input, { signal: AbortSignal.timeout(8000) })
    audit.poll()
    audit.after(call, value)
    protocol.after({ ...request, value })
    return value
  }
  try {
    const teamId = host.input.teamId
    const first = await call(teamId ? 'fleet_team_start' : 'fleet_delegate', host.input)
    if (teamId) {
      expect(receipt(audit.db, host.frozen).planDigest).toBe(first.planDigest)
      expect(await fleet.startTeam(host.input, new AbortController().signal, host.sessionId)).toMatchObject({ status: 409 })
    }
    for (let i = 0; i < 80 && !protocol.done; i++) {
      if (protocol.terminal) await call('fleet_team_report', { teamId })
      else if (protocol.ready.size) {
        const { key, ticketId, generation } = protocol.ready.values().next().value
        const task = teamId ? host.input.tasks.find(t => t.taskKey === key) : host.input
        const checks = task.context.commands.map(command => ({
          id: command.slice(5).split(/[/.]/)[0], command, expectedExitCode: 0 }))
        const result = await call('fleet_verify', { ticketId, checks, rework: generation === 1,
          requestId: [pilot.batchId, group, key, 'g' + generation, 'verify'].join('-') })
        expect(result.review.productionAccepted).toBe(result.review.verdict === 'passed')
      } else if (teamId) await call('fleet_wait', { teamId, timeoutMs: 120000 })
      else {
        await delay(50)
        await call('fleet_status', { ticketId: first.ticketId })
      }
    }
    expect(protocol.complete()).toBe(true)
    meter.consume({ type: 'final' })
    const detail = audit.export()
    expect(await audit.passed(detail, protocol)).toBe(true)
    const usage = meter.account(detail.costs)
    expect(detail.reworks).toBe(Number(rework))
    expect(usage.tokens).toBe((teamId ? 16 : 9) + (rework ? 7 : 0))
    const row = { ...contractProbe(group), ...detail, ...usage }
    recordSchema.parse(row)
    expect(metrics([row]).groups[group]).toMatchObject({ success: 1, tokens: usage.tokens,
      mismatches: 0, missingStages: 0, reworks: Number(rework), rework: { tokens: rework ? 4 : 0 } })
    if (teamId) expect(detail.team.integration).toMatchObject({ status: 'passed', conflicts: [] })
    const latest = audit.tickets.at(-1)
    appendFileSync(join(latest.cwd, latest.context.ownedPaths[0]), '// post-review change\n')
    await expect(audit.passed(detail, protocol)).rejects.toThrow()
  } finally {
    audit.db.close()
    await close()
  }
}, 20000)
