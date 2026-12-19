import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { tempDir } from '../../tests/support.ts'
import { FleetRuntime } from '../../src/app/runtime.ts'
import { CodexAdapter } from '../../src/executors/codex.ts'
import { waitForChange } from '../../src/team/wait.ts'
import { approvedPlan } from '../../src/team/approval.ts'
import { TicketStore } from '../../src/store/db.ts'
import { selection } from '../stage1/formal/m25-environment.mjs'
import { waitForTicket } from '../stage1/formal/m25-wait.mjs'
import { metrics } from '../m6/m6-metrics.mjs'
import { contractProbe, deployment, materialize, pilot, plan, recordSchema } from '../m6/m6-pilot.mjs'
import { Audit, receipt } from '../m6/m6-pilot-audit.mjs'
import { bindApproval } from '../m6/m6-pilot-host.mjs'
import { apply } from '../m6/m6-pilot-hook.mjs'
import { Meter, budget } from '../m6/m6-pilot-meter.mjs'
import { Protocol, prompt, singleWait } from '../m6/m6-pilot-protocol.mjs'
import { main, publish, report, reserve, sample, supervise } from '../m6/m6-pilot-runner.mjs'

vi.mock('@deepseek-ai/dsh-headless', () => ({ inject: [] }))

const dirs = []
async function scratch() {
  const dir = await tempDir('m6-runner')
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
  expect(input).toEqual({ approvalId: frozen.approval.approvalId, expectedPlanDigest: frozen.planDigest })
  expect(prompt(host)).toContain('fleet_team_start(' + JSON.stringify(input) + ')')
  expect(prompt(host)).not.toContain('ownedPaths')
  const changed = { ...input, expectedPlanDigest: '0'.repeat(64) }
  await expect(approvedPlan(changed, host.sessionId, config, async () => host.baseCommit)).rejects.toThrow(/mismatch/)
  for (const args of [changed, plan('serial', host.project), { ...input, tasks: frozen.tasks }]) {
    expect(() => new Protocol(host).before({ tool: 'fleet_team_start', input: args, callId: '1' })).toThrow()
  }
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

it('rejects dependency traversal, overlapping layers and escaping package links', async () => {
  const host = await fixture(await scratch(), 'dual')
  const { dependencyPaths } = await import('../../src/team/dependencies.ts')
  expect(host.frozen.integration.dependencyPaths).toEqual(['node_modules'])
  for (const paths of [['../outside'], ['/tmp'], ['node_modules', 'node_modules/pilot-data']]) {
    expect(dependencyPaths.safeParse(paths).success).toBe(false)
  }
  const layer = join(host.project, 'node_modules')
  expect(lstatSync(join(layer, 'pilot-data/index.js')).mode & 0o222).toBe(0)
  symlinkSync('../combined.js', join(layer, 'escape'))
  await expect(host.verify()).rejects.toThrow()
})

it('refuses a real slot before creating any reservation', async () => {
  const out = join(await scratch(), 'pending')
  await expect(main(['--slot', 'single', '--out', out])).rejects.toThrow(/approval pending/)
  expect(existsSync(out)).toBe(false)
})

const waited = { kind: 'foreground', exitCode: 0, timeoutMs: 260000, timedOut: false, aborted: false }

it('allows only the exact blocking wait between dispatch, verification and rework', () => {
  const input = plan('single', '/fixture')
  const host = { input, group: 'single' }
  const p = new Protocol(host)
  const args = { description: 'Wait for this Fleet ticket', command: 'node m25-wait.mjs <ticketId>', timeoutMs: 260000 }
  expect(prompt(host)).toContain('bash(' + JSON.stringify(args) + ')')
  expect(prompt(host)).toContain('pending')
  expect(prompt(host)).not.toMatch(/fleet_status|fleet_wait/)
  const first = { tool: 'fleet_delegate', input, callId: '1' }
  expect(() => p.before({ ...first, input: { ...input, kind: 'agy' } })).toThrow()
  const unsafe = new Protocol(host)
  unsafe.before(first)
  expect(() => unsafe.after({ callId: '1', value: { ticketId: 'id; touch file' } })).toThrow()
  p.before(first)
  const ticketId = 'id'
  p.after({ callId: '1', value: { ticketId } })
  const verify = { tool: 'fleet_verify', callId: '3', input: { ticketId, requestId: 'M6-pilot-v1-single-both-g1-verify',
    checks: ['clamp', 'dedupe', 'combined'].map((id, i) => ({ id, command: input.context.commands[i], expectedExitCode: 0 })), rework: true } }
  for (const call of [{ ...first, callId: '2' }, verify, { tool: 'fleet_status', input: { ticketId, global: true }, callId: '2' }]) {
    expect(() => p.before(call)).toThrow()
  }
  const wait = { tool: 'bash', callId: '2', input: { ...args, command: 'node m25-wait.mjs id' } }
  for (const edit of [{ command: 'node m25-wait.mjs other' }, { command: wait.input.command + ' && touch file' },
    { description: 'wait' }, { timeoutMs: 1 }, { run_in_background: false }, { workdir: '/' }, { sandbox_permissions: 'all' }]) {
    expect(() => p.before({ ...wait, input: { ...wait.input, ...edit } })).toThrow()
  }
  p.projection(wait)
  p.before(wait)
  expect(() => p.before({ ...wait, callId: 'parallel' })).toThrow()
  const ready = { id: ticketId, state: 'ready', generation: 1, currentRunId: 'a' }
  p.after({ callId: '2', value: waited }, ready)
  expect(() => p.before({ ...wait, callId: 'again' })).toThrow()
  expect(() => p.before({ ...verify, input: { ...verify.input, checks: [] } })).toThrow()
  p.before(verify)
  p.after({ callId: '3', value: { status: 200,
    review: { generation: 1, runId: 'a', verdict: 'changes_requested', rework: true } } })
  expect(() => p.before(wait)).toThrow()
  p.before({ ...wait, callId: '4' })
  p.after({ callId: '4', value: waited }, ready)
  expect(() => p.before({ ...verify, callId: '5' })).toThrow()
})

it.each(pilot.order)('rejects status polling before execution in %s and preserves team timeouts', group => {
  const template = plan(group, '/fixture')
  const frozen = group === 'single' ? undefined : { ...template, planDigest: 'a'.repeat(64), approval: { approvalId: randomUUID() } }
  const input = frozen ? { approvalId: frozen.approval.approvalId, expectedPlanDigest: frozen.planDigest } : template
  const host = { group, input, frozen }
  const p = new Protocol(host)
  p.before({ tool: frozen ? 'fleet_team_start' : 'fleet_delegate', input, callId: '1' })
  p.after({ callId: '1', value: frozen ? { ...frozen, status: 200 } : { ticketId: 'id' } })
  const status = { tool: 'fleet_status', input: { ticketId: 'id' }, callId: 'poll' }
  expect(() => p.projection(status)).toThrow()
  expect(() => p.before(status)).toThrow()
  if (!frozen) return
  const wait = { tool: 'fleet_wait', input: { teamId: frozen.teamId, timeoutMs: 120000 } }
  expect(prompt(host)).toContain('fleet_wait(' + JSON.stringify(wait.input) + ')')
  expect(prompt(host)).not.toMatch(/bash|m25-wait/)
  expect(() => p.before({ tool: 'bash', input: singleWait('id'), callId: '2' })).toThrow()
  for (const callId of ['2', '3']) {
    p.before({ ...wait, callId })
    p.after({ callId, value: { status: 408, code: 'wait_timeout' } })
  }
})

it('follows the current isolated ticket across pending, restart and ready independently of stdout', async () => {
  const host = await fixture(await scratch(), 'single')
  const file = join(host.stateDir, 'fleet.sqlite')
  const store = new TicketStore(file)
  store.createTicket({ ...host.input, id: 'id', title: '', cwd: '', branch: '', initiatorSession: host.sessionId })
  store.close()
  const writer = new DatabaseSync(file)
  const audit = new Audit(host, new Meter(host.sessionId))
  const p = new Protocol(host)
  const wait = () => {
    const call = p.before({ tool: 'bash', input: singleWait('id'), callId: randomUUID() })
    p.after({ callId: call.callId, value: { ...waited, stdout: { text: '{"pending":true}' } } }, audit.after(call, waited))
  }
  try {
    p.before({ tool: 'fleet_delegate', input: host.input, callId: '1' })
    p.after({ callId: '1', value: { ticketId: 'id' } })
    expect(await waitForTicket(host.stateDir, 'id', 1, 0)).toMatchObject({ pending: true, state: 'queued' })
    wait()
    writer.exec("UPDATE tickets SET state='running', generation=1, current_run_id='old'")
    wait()
    expect(p.ready.size).toBe(0)
    writer.exec("UPDATE tickets SET state='ready', generation=2, current_run_id='new'")
    wait()
    expect(p.ready.get('id')).toEqual({ key: 'both', ticketId: 'id', generation: 2, runId: 'new' })
  } finally {
    writer.close()
    audit.db.close()
  }
})

it('ends on non-ready terminal states and rejects missing, unbound or failed waits', () => {
  const host = { group: 'single', input: plan('single', '/fixture') }
  const wait = (value, ticket) => {
    const p = new Protocol(host)
    p.before({ tool: 'fleet_delegate', input: host.input, callId: '1' })
    p.after({ callId: '1', value: { ticketId: 'id' } })
    p.before({ tool: 'bash', input: singleWait('id'), callId: '2' })
    p.after({ callId: '2', value }, ticket)
    return p
  }
  for (const state of ['failed', 'cancelled', 'timed_out', 'blocked', 'waiting']) {
    expect(wait(waited, { id: 'id', state }).done).toBe(true)
  }
  const ready = { id: 'id', state: 'ready', generation: 1, currentRunId: 'run' }
  for (const ticket of [undefined, { ...ready, id: 'other' }, { ...ready, currentRunId: null }]) {
    expect(() => wait(waited, ticket)).toThrow()
  }
  for (const error of [{ exitCode: 1 }, { timedOut: true }, { aborted: true }, { kind: 'promoted' }]) {
    expect(() => wait({ ...waited, ...error }, ready)).toThrow()
  }
})

const discarded = { type: 'attempt', seq: 1, source: 'assistant/attempt', committed: false }
const committed = { type: 'attempt', seq: 2, source: 'assistant/message', committed: true }
const step = (sessionId, attempts) => [
  { type: 'model', ...selection }, { type: 'step/start', turn: 1, step: 1 },
  ...attempts, { type: 'step/end', turn: 1, step: 1 },
].map(event => ({ ...event, sessionId }))

it('labels the original session events in the hook, retaining streamed retry usage', () => {
  // Hold startup before the guard or headless driver can run.
  let receive
  const ctx = {
    get: key => key === 'loader' ? { await: () => new Promise(() => {}) } : { sessionId: 'root' },
    on(name, fn) { if (name === 'session/event') receive = fn },
  }
  const events = []
  vi.stubEnv('M6_PHASE', 'run')
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(line => events.push(JSON.parse(line)))
  try {
    apply(ctx)
    const usage = { totalTokens: 7 }
    receive({ id: 'root' }, { type: 'assistant/attempt', seq: 1, data: { stream: [] } })
    receive({ id: 'root' }, { type: 'assistant/message', seq: 2, data: {} })
    receive({ id: 'root' }, { type: 'assistant/attempt', seq: 3, data: {
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }] } })
    receive({ id: 'root' }, { type: 'assistant/message', seq: 4, data: { usage } })
    expect(events).toEqual([discarded, committed, { ...discarded, seq: 3, usage }, { ...committed, seq: 4, usage }]
      .map(event => ({ ...event, sessionId: 'root' })))
  } finally {
    stdout.mockRestore()
    vi.unstubAllEnvs()
  }
})

it('counts discarded attempts once across root and verifier without inventing usage', () => {
  const meter = new Meter('root')
  const id = 'fleet-verifier-' + randomUUID()
  const message = { ...committed, usage: { totalTokens: 7 } }
  for (const event of [
    { type: 'session', sessionId: 'root' },
    ...step('root', [discarded, discarded, message]),
    { type: 'status', phase: 'step_end', turn: 1, step: 1 },
    ...step(id, [discarded, message]), { type: 'final' },
  ]) meter.consume(event)
  const events = [{ runId: 'r', eventId: 'r', stage: 'builder', totalTokens: 3 }]
  expect(meter.account([{ events }])).toMatchObject({ unmeteredAttempts: 2, pendingVerifiers: 1,
    missingTelemetry: true, knownTokens: 17, meteringComplete: false, tokens: null })
  events.push({ runId: 'r', eventId: id, stage: 'verifier', totalTokens: 7 })
  expect(meter.account([{ events }])).toMatchObject({ unmeteredAttempts: 2, missingTelemetry: false,
    knownTokens: 17, meteringComplete: false, tokens: null, pendingVerifiers: 0,
    root: { totalTokens: 7, knownTokens: 7, unmeteredAttempts: 1, meteringComplete: false } })
  expect(meter.verifiers.get(id).summary()).toMatchObject({ totalTokens: 7, unmeteredAttempts: 1, meteringComplete: false })
  events[1].totalTokens++
  expect(meter.account([{ events }])).toMatchObject({ missingTelemetry: true, tokens: null })
  expect(() => meter.consume({ ...discarded, usage: { totalTokens: 1 } })).toThrow()
})

it('bills a measured discarded attempt once alongside the committed message', () => {
  const meter = new Meter('root')
  const retry = { ...discarded, usage: { totalTokens: 4 } }
  for (const event of [
    { type: 'session', sessionId: 'root' },
    ...step('root', [retry, retry, { ...committed, usage: { totalTokens: 7 } }]),
    { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { totalTokens: 11 } }, { type: 'final' },
  ]) meter.consume(event)
  expect(meter.account([{ events: [{ runId: 'r', eventId: 'r', stage: 'builder', totalTokens: 3 }] }]))
    .toMatchObject({ tokens: 14, knownTokens: 14, meteringComplete: true, unmeteredAttempts: 0,
      root: { totalTokens: 11, meteringComplete: true } })
})

it('keeps verifier-only gaps out of the complete cost while preserving measured root and quality', () => {
  const row = contractProbe('single')
  const id = 'fleet-verifier-' + randomUUID()
  row.costs[0].events[1].eventId = id
  const meter = new Meter('root')
  const message = { ...committed, usage: { totalTokens: 1 } }
  for (const event of [
    { type: 'session', sessionId: 'root' }, ...step('root', [message]),
    ...step(id, [discarded, message]), { type: 'final' },
  ]) meter.consume(event)
  Object.assign(row, meter.account(row.costs))
  expect(metrics([recordSchema.parse(row)]).groups.single).toMatchObject({
    success: 1, meteringComplete: false, tokens: null, knownTokens: 3, unmeteredAttempts: 1,
    root: { tokens: 1 }, stages: { verifier: { tokens: null, knownTokens: 1 } },
    overhead: { tokens: null, knownTokens: 2, share: null }, mismatches: 0,
  })
  for (const change of [{ tokens: 3 }, { meteringComplete: true }, { unmeteredAttempts: 0 },
    { unmeteredAttempts: -1 }, { knownTokens: null }, { missingTelemetry: true }]) {
    expect(recordSchema.safeParse({ ...row, ...change }).success).toBe(false)
  }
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

it.each([
  ['committed message', [committed]],
  ['unmarked event', [{ type: 'attempt', seq: 2 }]],
  ['conflicting markers', [discarded, { ...committed, committed: false, usage: { totalTokens: 2 } }]],
  ['discarded attempt without a message', [discarded]],
  ['mixed retry and missing message', [discarded, committed]],
  ['partial attempt', [{ ...discarded, usage: { inputTokens: 1 } }, { ...committed, usage: { totalTokens: 1 } }]],
])('stops for missing_telemetry on %s even with a step projection', async (_, attempts) => {
  const host = await fixture(await scratch(), 'single')
  const { dir, sessionId } = host
  const row = { startedAt: Date.now(), batchStartedAt: Date.now(), previousTokens: 0, deviations: [] }
  const code = hook('guard', host) + [
    { type: 'session', sessionId }, ...step(sessionId, attempts),
    { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { totalTokens: 2 } }, { type: 'final' },
  ].map(frame).join('')
  const audit = { costs: [{ events: [{ stage: 'builder', eventId: 'r', runId: 'r', totalTokens: 3 }] }], poll() {} }
  await supervise(row, host, launch(dir, code)(), audit, { complete: () => true }, new Meter(sessionId))
  expect(row).toMatchObject({ stopReason: 'missing_telemetry', missingTelemetry: true, meteringComplete: false,
    tokens: null, knownTokens: 5, root: { totalTokens: null } })
})

it('publishes serial quality with a lower bound, reserves the full slot and admits dual after a metered single', async () => {
  const out = await scratch()
  const single = { ...contractProbe('single'), ...reserve(out, 'single').slot, deviations: [], budgetDebited: 3 }
  publish(out, single)
  const { slot, dir } = reserve(out, 'serial')
  const host = await fixture(dir, 'serial')
  new TicketStore(join(host.stateDir, 'fleet.sqlite')).close()
  const { costs, tickets, team } = contractProbe('serial')
  const message = { ...committed, usage: { totalTokens: 1 } }
  const frames = [{ type: 'session', sessionId: host.sessionId }, ...step(host.sessionId, [discarded, message]),
    { type: 'status', phase: 'step_end', turn: 1, step: 1 }]
  for (const cost of costs) {
    const id = 'fleet-verifier-' + randomUUID()
    cost.events[1].eventId = id
    frames.push(...step(id, [message]))
  }
  host.launch = launch(dir, hook('guard', host) + [...frames, { type: 'final' }].map(frame).join(''))
  // Supply the audited fixture while exercising real supervision, metering,
  // finalization, seals and batch admission. The Fleet audit is tested below.
  team.approval = host.frozen.approval
  team.planDigest = host.frozen.planDigest
  vi.spyOn(Protocol.prototype, 'complete').mockImplementation(function () {
    this.calls.push({ tool: 'fleet_team_start', input: host.input })
    return true
  })
  vi.spyOn(Audit.prototype, 'poll').mockImplementation(function () { this.costs = costs })
  vi.spyOn(Audit.prototype, 'export').mockReturnValue({ costs, tickets, team })
  vi.spyOn(Audit.prototype, 'passed').mockResolvedValue(true)
  const row = await sample(slot, host)
  expect(row).toMatchObject({ state: 'finished', success: true, stopReason: null, unmeteredAttempts: 1,
    meteringComplete: false, tokens: null, knownTokens: 5, budgetDebited: 1_200_000,
    budgetRemaining: { slotTokens: 0, batchTokens: 3_599_997 } })
  publish(out, row)
  const dual = reserve(out, 'dual').slot
  expect(dual.previousTokens).toBe(1_200_003)
  publish(out, { ...contractProbe('dual'), ...dual, deviations: [], budgetDebited: 5 })
  const result = await main(['--report', '--out', out])
  expect(result).toMatchObject({ budgetDebited: 1_200_008, budgetRemaining: { batchTokens: 3_599_992 },
    groups: { single: { meteringComplete: true, tokens: 3, unmeteredAttempts: 0 },
      serial: { success: 1, missing: 0, unmeteredAttempts: 1, meteringComplete: false, tokens: null,
        knownTokens: 5, perSuccess: { tokens: null, knownTokens: 5 }, root: { tokens: null, knownTokens: 1 },
        overhead: { tokens: null, knownTokens: 3 }, builder: { tokens: 2 } } },
    serialVsDual: { tokenRatioDualSerial: null, paired: true } })
  expect(result.stops[1]).toMatchObject({ stopReason: null, budgetRemaining: { batchTokens: 3_599_997 } })
  const md = readFileSync(join(result.dir, 'metrics.md'), 'utf8')
  expect(md).toContain('合计 ≥5 token')
  expect(md).toContain('成本计量不完整')
  expect(md).toContain('未计量 DSH 失败尝试 1 次')
  expect(md).toContain('双并发/串行 token 比 不可判定')
})

it.each(['legacy gap', 'missing gate', 'missing model', 'failed quality', 'other gap', 'over limit'])(
  'does not resume a batch on a lower bound with %s', async reason => {
    const out = await scratch()
    const row = { ...contractProbe('single'), ...reserve(out, 'single').slot, deviations: [],
      tokens: null, meteringComplete: false, unmeteredAttempts: 1, budgetDebited: 1_200_000 }
    row.root.unmeteredAttempts = 1
    row.root.meteringComplete = false
    if (reason === 'legacy gap') {
      for (const item of [row, row.root]) {
        delete item.unmeteredAttempts
        delete item.meteringComplete
      }
    }
    if (reason === 'legacy gap') return expect(() => publish(out, row)).toThrow()
    if (reason === 'missing gate') row.tickets[0].runs[0].gate0Passed = null
    if (reason === 'missing model') row.root.model = null
    if (reason === 'failed quality') row.success = false
    if (reason === 'other gap') row.costs[0].events[0].partialUsage = true
    if (reason === 'over limit') {
      row.root.totalTokens = row.root.knownTokens = 1_200_001
      row.knownTokens = row.budgetDebited = 1_200_003
    }
    publish(out, row)
    expect(report(out).budgetDebited).toBe(row.budgetDebited)
    expect(() => reserve(out, 'serial')).toThrow()
  })

it.each(['single', 'serial'])('holds a rapid second %s wait without delaying a budget stop', async group => {
  const host = await fixture(await scratch(), group)
  const { dir, sessionId, permits, frozen } = host
  const meter = new Meter(sessionId)
  const protocol = new Protocol(host)
  const audit = { costs: [], poll() {}, before() {}, after: () => ({ id: 'id', state: 'running' }) }
  const row = { startedAt: Date.now(), batchStartedAt: Date.now(), previousTokens: 0, deviations: [] }
  const start = frozen ? 'fleet_team_start' : 'fleet_delegate'
  const started = frozen ? { status: 200, teamId: frozen.teamId, planDigest: frozen.planDigest } : { ticketId: 'id' }
  const wait = frozen ? { tool: 'fleet_wait', input: protocol.wait } : { tool: 'bash', input: singleWait('id') }
  const first = randomUUID(), second = randomUUID()
  const code = [
    hook('guard', host), frame({ type: 'session', sessionId }), frame({ type: 'model', ...selection }),
    frame({ type: 'before', sessionId, nonce: randomUUID(), tool: start, input: host.input, callId: '1' }),
    frame({ type: 'after', sessionId, nonce: randomUUID(), value: started, callId: '1' }),
    frame({ type: 'before', sessionId, nonce: first, ...wait, callId: '2' }),
    frame({ type: 'after', sessionId, nonce: randomUUID(), callId: '2',
      value: frozen ? { status: 408, code: 'wait_timeout' } : waited }),
    frame({ type: 'before', sessionId, nonce: second, ...wait, callId: '3' }),
    'setTimeout(() => {', frame({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { totalTokens: 1222411 } }), '}, 100)',
  ].join('\n')
  await supervise(row, host, launch(dir, code)(), audit, protocol, meter)
  expect(row).toMatchObject({ stopReason: 'slot_tokens', knownTokens: 1222411, deviations: [] })
  expect(protocol.pending.callId).toBe('3')
  expect(existsSync(join(permits, first))).toBe(true)
  expect(existsSync(join(permits, second))).toBe(false)
})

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
  const row = { batchStartedAt: 1, previousTokens: 4800000, knownTokens: 0 }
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
  const fleet = new FleetRuntime(ctx, host.config)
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
    const value = tool === 'bash'
      ? { ...waited, stdout: { text: JSON.stringify(await waitForTicket(host.stateDir, call.ticketId, 1, 500)) } }
      : await tools.get(tool).execute(input, { signal: AbortSignal.timeout(8000) })
    audit.poll()
    protocol.after({ ...request, value }, audit.after(call, value))
    return value
  }
  try {
    const teamId = host.frozen?.teamId
    const first = await call(teamId ? 'fleet_team_start' : 'fleet_delegate', host.input)
    if (teamId) {
      expect(receipt(audit.db, host.frozen).planDigest).toBe(first.planDigest)
      expect(audit.db.prepare("SELECT payload ->> '$.planDigest' AS digest FROM teams WHERE team_id = ?").get(teamId))
        .toEqual({ digest: first.planDigest })
      expect(existsSync(join(host.stateDir, 'teams', teamId, 'ledger.json'))).toBe(false)
      expect(await fleet.startTeam(host.input, new AbortController().signal, host.sessionId)).toMatchObject({ status: 409 })
    }
    for (let i = 0; i < 80 && !protocol.done; i++) {
      if (protocol.terminal) await call('fleet_team_report', { teamId })
      else if (protocol.ready.size) {
        const { key, ticketId, generation } = protocol.ready.values().next().value
        const task = teamId ? host.frozen.tasks.find(t => t.taskKey === key) : host.input
        const checks = task.context.commands.map(command => ({
          id: command.slice(5).split(/[/.]/)[0], command, expectedExitCode: 0 }))
        const result = await call('fleet_verify', { ticketId, checks, rework: generation === 1,
          requestId: [pilot.batchId, group, key, 'g' + generation, 'verify'].join('-') })
        expect(result.review.productionAccepted).toBe(result.review.verdict === 'passed')
        // SQLite reads can return the same waiting snapshot without yielding to
        // Git I/O. Let Foreman consume this review before requesting another turn.
        if (teamId) {
          const consumed = await waitForChange(fleet.teams.changes, teamId, 8000, AbortSignal.timeout(9000), async () => {
            const task = (await fleet.teams.getTeam(teamId)).tasks.find(t => t.taskKey === key)
            return task.waitReason && task.attempts.at(-1).generation === generation ? undefined : { consumed: true }
          })
          expect(consumed).toEqual({ consumed: true })
        }
      } else if (teamId) await call('fleet_wait', { teamId, timeoutMs: 120000 })
      else await call('bash', singleWait(first.ticketId))
    }
    expect(protocol.complete()).toBe(true)
    meter.consume({ type: 'final' })
    const detail = audit.export()
    expect(await audit.passed(detail, protocol)).toBe(true)
    const usage = meter.account(detail.costs)
    expect(detail.reworks).toBe(Number(rework))
    expect(usage.tokens).toBe((teamId ? 16 : 9) + (rework ? 7 : 0))
    const row = { ...contractProbe(group), ...detail, ...usage, calls: protocol.calls }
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
