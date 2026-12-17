import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { migrateDatabase } from '../src/store/schema.ts'
import { insertCost } from '../src/store/cost.ts'
import { tempDir } from './support.ts'
import { atomicJson, directory, selection } from '../evals/stage1/formal/m25-environment.mjs'
import { account, Observer, RootMeter } from '../evals/stage1/formal/m25-observe.mjs'
import { openFleet, waitForTicket } from '../evals/stage1/formal/m25-wait.mjs'
import {
  budget, drive, entries, pending, plan, Protocol, readRecords, summarize, validateManifest,
} from '../evals/stage1/formal/m25-runner.mjs'

const manifest = validateManifest()
const slots = entries(manifest)
const roots = []
async function workspace() {
  const dir = await tempDir('m25')
  roots.push(dir)
  directory(join(dir, 'fleet'))
  directory(join(dir, 'dsh-home/sessions'))
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('pins the complete manifest, including approvals, budgets, models and order', () => {
  expect(slots).toHaveLength(96)
  for (const edit of [
    m => m.order.reverse(), m => m.order.pop(), m => m.extra = false, m => m.agy = true,
    m => m.sequenceHash = 'fake', m => m.worker.model = 'fake', m => m.reviewer.effort = 'high',
    m => m.batch.tokens++, m => m.perRun.elapsedMs++, m => m.batchId = 'next',
  ]) {
    const m = structuredClone(manifest)
    edit(m)
    expect(() => validateManifest(JSON.stringify(m, null, 2) + '\n')).toThrow()
  }
  expect(entries(manifest, { start: '2', end: '4', only: '4,04/r3/B,1,2' })).toEqual([slots[1], slots[3]])
  expect(() => entries(manifest, { start: '0' })).toThrow()
})

it('keeps identical briefs, exact A/B/C/D calls and hidden paths out of prompts', () => {
  const [D, B, A, C] = slots.slice(0, 4).map(slot => plan(slot, '/repo'))
  const context = B.delegate.context
  expect(A.delegate).toEqual({ kind: 'codex', repo: '/repo', brief: [context.goal, ...context.constraints, ...context.acceptance].join('\n') })
  for (const script of [A, B, C, D]) {
    expect(script.prompt).toContain(JSON.stringify(script.delegate))
    expect(script.prompt).toContain('m25-wait.mjs')
    expect(script.prompt).not.toMatch(/\.hidden|check\.cjs|score\.mjs|fleet_review|CONTEXT-PREAUTHORIZED/)
    if (script !== A) expect(script.delegate).toEqual(B.delegate)
    if (script !== D) expect(script.prompt).not.toMatch(/fleet_verify|npm run check/)
    expect(script.prompt.includes('fleet_evidence')).toBe(script === C)
  }
  expect(A.prompt).not.toContain('"context"')
  expect(D.verify.map(v => v.rework)).toEqual([true, true, false])
  expect(new Set(D.verify.map(v => v.requestId)).size).toBe(3)
  for (const v of D.verify) {
    expect(D.prompt).toContain(JSON.stringify(v))
    expect(v.checks).toEqual([{ id: 'candidate', command: 'npm run check', expectedExitCode: 0 }])
  }
})

it('permits one verbatim infrastructure retry and advances only on actual rework', () => {
  const D = plan(slots[0], '/repo')
  const protocol = new Protocol(D)
  const observer = { tickets: [{ id: 't', state: 'ready', generation: 1 }] }
  const call = (callId, input, tool = 'fleet_verify') => protocol.accept({ type: 'tool_call', callId, tool, input }, observer)
  const result = (callId, value) => protocol.accept({ type: 'tool_result', callId, result: JSON.stringify(value) }, observer)
  const args = n => ({ ...D.verify[n], ticketId: 't' })
  expect(call('a', D.delegate, 'fleet_delegate')).toBe(true)
  expect(call('b', args(0))).toBe(true)
  result('b', { status: 504, code: 'verifier_timeout' })
  expect(call('c', args(0))).toBe(true)
  result('c', { status: 200, review: { verdict: 'changes_requested', rework: true } })
  observer.tickets[0].generation++
  expect(call('d', args(1))).toBe(true)
  result('d', { status: 200, review: { verdict: 'passed' } })
  expect(call('e', args(1))).toBe(false)
  expect(call('f', args(2))).toBe(false)
  expect(protocol.retries).toBe(1)
})

it('only polls an existing isolated read-only DB and never mistakes stale ready for rework', async () => {
  const state = join(await workspace(), 'fleet')
  expect(openFleet(state)).toBeNull()
  expect(readdirSync(state)).toEqual([])
  const db = new DatabaseSync(join(state, 'fleet.sqlite'))
  db.exec("CREATE TABLE tickets(id, state, generation); INSERT INTO tickets VALUES ('t', 'ready', 1)")
  const reader = openFleet(state)
  try {
    expect(() => reader.exec('DELETE FROM tickets')).toThrow()
    expect(await waitForTicket(state, 't')).toEqual({ ticketId: 't', state: 'ready', generation: 1 })
    expect(await waitForTicket(state, 't', 2, 0)).toMatchObject({ pending: true })
    db.exec("UPDATE tickets SET state='blocked', generation=2")
    expect((await waitForTicket(state, 't', 2)).state).toBe('blocked')
    await expect(waitForTicket(state, 'other')).rejects.toThrow()
  } finally {
    reader.close()
    db.close()
  }
})

const session = { type: 'session', sessionId: 'root' }
const step = (step, usage) => ({ type: 'status', phase: 'step_end', turn: 1, step, usage })

it('deduplicates steps across session logs, projection and Fleet notices and keeps incomplete totals null', () => {
  const meter = new RootMeter()
  const event = step(1, { inputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 1, outputTokens: 3 })
  for (const e of [session, event, event, { ...event, step: 99, sessionId: 'child' }, step(2, { totalTokens: 6 })]) {
    meter.consume(JSON.stringify(e))
  }
  const persisted = { steps: new Map([['1/1', new Map([[2, { totalTokens: 10 }]])]]) }
  const root = meter.summary(persisted)
  expect(root).toMatchObject({ steps: 2, totalTokens: 16, inputTokens: null, knownTokens: 16 })
  const events = [{ stage: 'notification', totalTokens: 6 }, { stage: 'builder', totalTokens: 11 }, { stage: 'evidence', totalTokens: null }]
  expect(account(root, [{ events }])).toMatchObject({ tokens: 27, notificationTokensInRoot: 6 })
  events.push({ stage: 'retry', totalTokens: null })
  expect(account(root, [{ events }])).toMatchObject({ knownTokens: 27, tokens: null })
  meter.consume(JSON.stringify(step(3)))
  expect(meter.summary().totalTokens).toBeNull()
  meter.consume('bad json')
  expect(meter.summary()).toMatchObject({ invalid: true, totalTokens: null })
  expect(new RootMeter().summary().totalTokens).toBeNull()
})

it('attributes DB events once and uses partial verifier sessions only until Fleet records the cost', async () => {
  const dir = await workspace()
  const db = new DatabaseSync(join(dir, 'fleet/fleet.sqlite'))
  migrateDatabase(db, ':memory:')
  db.exec(`INSERT INTO tickets(id,title,brief,kind,repo,cwd,branch,state,attempts,created_at,updated_at,generation,current_run_id,initiator_session)
    VALUES ('t','','','codex','','','','running',1,1,2,1,'run','root');
    INSERT INTO runs(run_id,ticket_id,generation,kind,host_id) VALUES ('run','t',1,'codex','host');
    INSERT INTO run_usage VALUES('run','executor',-1,12,9,21)`)
  const observer = new Observer(dir, { task: '04' })
  const verifier = 'fleet-verifier-1'
  const logs = [
    { type: 'session', id: verifier },
    { type: 'request/header', data: { header: { config: selection } } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'assistant/message', seq: 3, data: { usage: { totalTokens: 8 } } },
  ]
  const path = join(dir, 'dsh-home/sessions/verifier.jsonl')
  writeFileSync(path, logs.map(e => JSON.stringify(e) + '\n').join(''))
  observer.meter.consume(JSON.stringify(session))
  observer.meter.consume(JSON.stringify(step(1, { totalTokens: 3 })))
  observer.meter.consume(JSON.stringify({ type: 'final', sessionId: 'root' }))
  try {
    observer.poll()
    expect(observer.usage()).toMatchObject({ knownTokens: 32, tokens: null })
    const event = { stage: 'verifier', runId: 'run', eventId: verifier, requestId: 'v', startedAt: 1,
      durationMs: 2, failed: true, cacheHit: true, verifierInputBytes: 11, usage: { inputTokens: 6, outputTokens: 2, totalTokens: 8 } }
    insertCost(db, event)
    insertCost(db, event)
    insertCost(db, { ...event, eventId: 'replay', replay: true })
    observer.poll()
    const result = observer.finish()
    expect(result.tokens).toBe(32)
    expect(result.costs[0].replay.verify).toBe(1)
    expect(result.costs[0].stages.verifier).toMatchObject({ count: 1, cacheHit: 1, bytes: { verifierInput: 11 }, failed: { totalTokens: 8 } })
  } finally {
    observer.db?.close()
    db.close()
  }
})

it('enforces all four inclusive stop limits without resetting on rework', () => {
  const base = { batchStartedAt: 0, startedAt: 10, knownTokens: manifest.perRun.tokens - 1, previousTokens: 0 }
  expect(budget(base, 100)).toBeNull()
  expect(budget({ ...base, knownTokens: manifest.perRun.tokens }, 100)).toBe('budget_tokens')
  expect(budget({ ...base, previousTokens: manifest.batch.tokens + 1 }, 100)).toBe('batch_tokens')
  expect(budget(base, manifest.perRun.elapsedMs + 10)).toBe('budget_elapsed')
  expect(budget({ ...base, startedAt: manifest.batch.elapsedMs - 1 }, manifest.batch.elapsedMs)).toBe('batch_elapsed')
})

it('terminates a simulated headless process and durably latches its token stop', async () => {
  const dir = await workspace()
  const observer = new Observer(dir, {})
  const record = { startedAt: Date.now(), batchStartedAt: Date.now(), previousTokens: 0, eventsPath: join(dir, 'events') }
  const fake = (file, args, options) => spawn(process.execPath, ['-e',
    'console.log(process.argv[1]); console.log(process.argv[2]); setInterval(()=>{}, 1000)',
    JSON.stringify(session), JSON.stringify(step(1, { totalTokens: manifest.perRun.tokens }))], options)
  const save = row => atomicJson(join(dir, 'stop'), row)
  const result = await drive(record, { args: [], cwd: dir, env: {} }, plan(slots[1], '/repo'), observer, save, fake)
  expect(result.signal).toBe('SIGTERM')
  expect(JSON.parse(readFileSync(join(dir, 'stop')))).toMatchObject({ stopReason: 'budget_tokens', knownTokens: manifest.perRun.tokens })
})

it('recovers records atomically in frozen sequence, skips failures and refuses backfill or a latched stop', async () => {
  const workDir = await workspace()
  const results = join(workDir, 'results')
  mkdirSync(results)
  const row = { ...slots[1], batchId: manifest.batchId, sequenceHash: manifest.sequenceHash, state: 'finished',
    workDir, hidden: null, tokens: null, knownTokens: 133, batchStartedAt: 1 }
  const path = join(results, '002.json')
  atomicJson(path, { ...row, state: 'running' })
  atomicJson(path, row)
  expect(readdirSync(results)).toEqual(['002.json'])
  const records = readRecords(workDir, manifest)
  expect(records).toEqual([row])
  expect(() => pending(slots, records, true)).toThrow(/backfill/)
  expect(() => pending(slots, records, false)).toThrow(/resume/)
  expect(pending(slots.slice(1), records, true)).toEqual(slots.slice(2))
  expect(summarize(workDir, records, 1)).toMatchObject({ totalRuns: 1, knownTokens: 133, budgetDebited: manifest.perRun.tokens,
    groups: { B: { failed: ['note r3'] } }, cost: { B: { tokens: null } } })
  atomicJson(path, { ...row, stopReason: 'budget_elapsed' })
  expect(pending(slots, readRecords(workDir, manifest), true)).toEqual([])
  atomicJson(path, { ...row, entry: slots[2].entry })
  expect(() => readRecords(workDir, manifest)).toThrow()
})

it.each(['result', 'status'])('reports a budget lock from %s before preflight and leaves interrupted 001 unscored', async source => {
  const workDir = await workspace()
  // Give the CLI and the synthetic batch separate roots, as required by --resume.
  const repo = await workspace()
  const formal = join(repo, 'evals/stage1/formal')
  cpSync(join(import.meta.dirname, '../evals/stage1/formal'), formal, { recursive: true })
  symlinkSync(join(import.meta.dirname, '../src'), join(repo, 'src'), 'dir')
  const file = 'M25-BATCH-MANIFEST.json'
  writeFileSync(join(workDir, file), readFileSync(join(formal, file)))
  const path = join(directory(join(workDir, 'results')), '001.json')
  const status = join(workDir, 'status.json')
  const row = { ...slots[0], batchId: manifest.batchId, sequenceHash: manifest.sequenceHash, workDir,
    state: 'interrupted', hidden: null, success: false, tokens: null, knownTokens: 370634, batchStartedAt: 1,
    stopReason: source === 'result' ? 'budget_tokens' : 'interrupted' }
  atomicJson(path, row)
  atomicJson(status, summarize(workDir, [row], 1, source === 'status' ? 'budget_tokens' : null))
  const before = [path, status].map(file => readFileSync(file, 'utf8'))
  const result = spawnSync(process.execPath, [join(formal, 'm25-runner.mjs'), '--work-dir', workDir,
    '--resume', '--only', '1,2'], { encoding: 'utf8', env: { HOME: workDir, PATH: '' } })
  expect(result.status, result.stderr).toBe(2)
  expect(result.stderr).toMatch(/budget_tokens.*--resume/)
  const summary = JSON.parse(result.stdout)
  expect(summary).toMatchObject({ totalRuns: 0, stopReason: 'budget_tokens', budgetDebited: manifest.perRun.tokens, unknownUsage: [1],
    groups: { D: { runs: 0, finalSuccess: 0, failed: [] } }, hidden: { note: { D: [null, null, null] } } })
  expect(summary.gaps).toEqual(manifest.order)
  expect([path, status].map(file => readFileSync(file, 'utf8'))).toEqual(before)
  expect(readdirSync(workDir)).not.toContain('shared')
  expect(readdirSync(join(workDir, 'results'))).toEqual(['001.json'])
  expect(pending(slots, [{ ...row, stopReason: 'interrupted' }], true)).toEqual(slots.slice(1))
})

it('rejects extra dispatch, wrong checks, stale generations and a second infrastructure retry', () => {
  const script = plan(slots[0], '/repo')
  const args = round => ({ ...script.verify[round], ticketId: 't' })
  const observer = { tickets: [{ id: 't', generation: 1, state: 'ready' }] }
  const call = (tool, callId, input) => ({ type: 'tool_call', tool, callId, input })
  const begin = () => {
    const protocol = new Protocol(script)
    expect(protocol.accept(call('fleet_delegate', 'd', script.delegate), observer)).toBe(true)
    return protocol
  }
  expect(begin().accept(call('fleet_delegate', 'd2', script.delegate), observer)).toBe(false)
  expect(begin().accept(call('fleet_verify', 'v', { ...args(0), checks: [] }), observer)).toBe(false)
  const stalled = begin()
  const respond = (callId, result) => ({ type: 'tool_result', callId, result: JSON.stringify(result) })
  expect(stalled.accept(call('fleet_verify', 'one', args(0)), observer)).toBe(true)
  stalled.accept(respond('one', { status: 200, review: { verdict: 'changes_requested', rework: true } }), observer)
  expect(stalled.accept(call('fleet_verify', 'two', args(1)), observer)).toBe(false)
  const retry = begin()
  for (const key of ['first', 'retry']) {
    expect(retry.accept(call('fleet_verify', key, args(0)), observer)).toBe(true)
    retry.accept(respond(key, { status: 503, code: 'verifier_unavailable' }), observer)
  }
  expect(retry.accept(call('fleet_verify', 'third', args(0)), observer)).toBe(false)
})

it('produces group totals only for complete paired coverage, preserving missing usage and failed slots', () => {
  const records = slots.map(slot => ({ ...slot, state: 'finished', hidden: 1, tokens: 20, knownTokens: 20, elapsedMs: 10 }))
  records[0].hidden = 0
  records[3].hidden = null
  records[3].tokens = null
  expect(summarize('/batch', records, 1)).toMatchObject({
    completedTasks: 8, totalRuns: 96, gaps: [], unknownUsage: [4],
    groups: { D: { finalSuccess: 1 }, C: { failed: ['note r3'] } },
    cost: { D: { tokens: 480, elapsedMs: 240 }, C: { tokens: null, elapsedMs: 240 } },
  })
})

async function simulate(dir, events, exitCode = 0, customize = () => {}) {
  const observer = new Observer(dir, {})
  const record = { startedAt: Date.now(), batchStartedAt: Date.now(), previousTokens: 0, eventsPath: join(dir, 'events') }
  const fake = (_, args, options) => {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1]); process.exitCode = +process.argv[2]',
      events.map(e => JSON.stringify(e) + '\n').join(''), String(exitCode)], options)
    customize(child, observer)
    return child
  }
  const result = await drive(record, { args: [], cwd: dir, env: {} }, plan(slots[1], '/repo'), observer, () => {}, fake)
  try {
    return { record, result, detail: observer.finish(), deviations: [...observer.deviations] }
  } finally {
    observer.db?.close()
  }
}

const final = { type: 'final', sessionId: 'root' }
const header = { type: 'request/header', data: { header: { config: selection } } }
const logLines = (...events) => events.map(event => JSON.stringify(event) + '\n').join('')

it.each([
  [[], 1, 'root_start_failed'], [[], 0, 'no_root_session'], [[session], 1, 'root_failed'],
  [[session, step(1, { totalTokens: 9 })], 0, 'root_failed'],
])('classifies headless exit without a complete session (%j, %i)', async (events, code, reason) => {
  const { record, detail, deviations } = await simulate(await workspace(), events, code)
  expect(record.stopReason).toBe(reason)
  expect(detail).toMatchObject({ root: { model: null, final: false }, tokens: null, states: [], costs: [] })
  expect(deviations).toEqual([])
})

it('never opens SQLite during startup, even under an exclusive schema lock', async () => {
  const dir = await workspace()
  const db = new DatabaseSync(join(dir, 'fleet/fleet.sqlite'))
  try {
    db.exec('PRAGMA user_version=14; BEGIN EXCLUSIVE')
    const observer = new Observer(dir, {})
    observer.poll()
    expect(observer.db).toBeUndefined()
    expect((await simulate(dir, [], 1)).record.stopReason).toBe('root_start_failed')
  } finally {
    db.exec('ROLLBACK')
    db.close()
  }
})

it('waits for the matching delayed root header and uses complete persisted attempts only once', async () => {
  const dir = await workspace()
  const path = join(dir, 'dsh-home/sessions/root.jsonl')
  const events = [session, step(1, { totalTokens: 8 }), step(2), final]
  const { record, detail, deviations } = await simulate(dir, events, 0, child => {
    child.once('close', () => setTimeout(() => writeFileSync(path, logLines(
      { type: 'session', id: 'root' }, header,
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'assistant/message', seq: 1, data: { usage: { totalTokens: 8 } } },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'step/start', data: { turn: 1, step: 2 } },
      { type: 'assistant/attempt', seq: 2, data: { stream: [{ chunk: { type: 'usage', usage: { totalTokens: 7 } } }] } },
      { type: 'assistant/message', seq: 3, data: { usage: { inputTokens: 2, cacheReadTokens: 1, outputTokens: 2 } } },
      { type: 'step/end', data: { turn: 1, step: 2 } },
    )), 70))
  })
  expect(record.stopReason).toBeUndefined()
  expect(deviations).toEqual([])
  expect(detail).toMatchObject({ root: { sessionId: 'root', model: selection, final: true, steps: 2, totalTokens: 20 },
    tokens: 20, knownTokens: 20 })
})

it('never invents a missing root header from configuration or verifier logs', async () => {
  const dir = await workspace()
  const logs = join(dir, 'dsh-home/sessions')
  writeFileSync(join(logs, 'verifier.jsonl'), logLines({ type: 'session', id: 'fleet-verifier-1' }, header))
  writeFileSync(join(logs, 'root.jsonl'), logLines({ type: 'session', id: 'root' }))
  const { record, detail, deviations } = await simulate(dir, [session, step(1, { totalTokens: 3 }), final])
  expect(record.stopReason).toBe('telemetry_error')
  expect(detail.root).toMatchObject({ model: null, totalTokens: 3 })
  expect(deviations).toEqual(['missing_root_model'])
})

it('retains incomplete persisted usage as a lower bound and diagnoses missing usage separately', async () => {
  const dir = await workspace()
  writeFileSync(join(dir, 'dsh-home/sessions/root.jsonl'), logLines({ type: 'session', id: 'root' }, header,
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'assistant/message', seq: 1, data: { usage: { totalTokens: 7 } } }))
  const { record, detail, deviations } = await simulate(dir, [session, step(1), final])
  expect(record.stopReason).toBe('telemetry_error')
  expect(detail.root).toMatchObject({ model: selection, totalTokens: null, knownTokens: 7 })
  expect(deviations).toEqual(['missing_root_usage'])
})

it('keeps the observer failure stage and SQLite code without leaking the exception payload', async () => {
  const { record, deviations } = await simulate(await workspace(), [session, final], 0, (_, observer) => {
    observer.poll = () => { throw Object.assign(new Error('private payload'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }) }
  })
  expect(record).toMatchObject({ stopReason: 'telemetry_error', diagnostic: { stage: 'poll', code: 'ERR_SQLITE_ERROR', sqlite: 5 } })
  expect(JSON.stringify(record)).not.toContain('private payload')
  expect(deviations).toEqual([])
})

it.each(['throw', 'error'])('reports spawn %s before a session as launch_failed', async mode => {
  const dir = await workspace()
  const record = { startedAt: Date.now(), batchStartedAt: Date.now(), previousTokens: 0, eventsPath: join(dir, 'events') }
  const observer = new Observer(dir, {})
  const start = () => {
    if (mode === 'throw') throw Object.assign(new Error('private payload'), { code: 'E2BIG' })
    return spawn(join(dir, 'absent'))
  }
  await drive(record, { args: [] }, plan(slots[1], '/repo'), observer, () => {}, start)
  expect(record).toMatchObject({ stopReason: 'launch_failed', diagnostic: { stage: 'spawn', session: false } })
  expect(observer.finish().root.model).toBeNull()
  expect([...observer.deviations]).toEqual([])
})
