import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { redactedJson } from '../../src/app/redact.ts'
import { directory, readJson, sha } from '../stage1/formal/m25-environment.mjs'
import { metrics, summary } from './m6-metrics.mjs'
import { pilot, preflight, protocolHash, recordSchema } from './m6-pilot.mjs'
import { prepare } from './m6-pilot-host.mjs'
import { validateApproval } from './m6-pilot-approval.mjs'
import { Protocol, prompt } from './m6-pilot-protocol.mjs'
import { Audit, normalizeTeam } from './m6-pilot-audit.mjs'
import { budget, Meter } from './m6-pilot-meter.mjs'

const name = seq => String(seq).padStart(3, '0')
const save = (path, value) => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n',
  { flag: 'wx', mode: 0o600, flush: true })
const charge = row => row.tokens ?? Math.max(row.knownTokens ?? 0, pilot.perRun.tokens)

function canContinue(row) {
  if (row.state !== 'finished' || row.stopReason || row.deviations.length || row.success === null ||
      row.elapsedMs == null || row.elapsedMs >= pilot.perRun.elapsedMs ||
      row.knownTokens === null || row.knownTokens >= pilot.perRun.tokens) return false
  if (row.tokens !== null) return row.tokens === row.knownTokens
  if (!row.success || row.meteringComplete !== false || !(row.unmeteredAttempts > 0) ||
      row.missingTelemetry || row.pendingVerifiers || row.root.model !== pilot.root.model ||
      row.root.effort !== pilot.root.effort) return false
  const group = metrics([row]).groups[row.group]
  return group.success === 1 && !group.mismatches && !group.missingStages
}

function secure(path, file = false) {
  const stat = lstatSync(path)
  assert.ok(realpathSync(path) === path && stat.uid === process.geteuid() &&
    (file ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()) && !(stat.mode & 0o077))
  return path
}

function readBatch(out) {
  const batch = readJson(secure(join(secure(out), 'batch.json'), true))
  assert.equal(batch.out, out)
  assert.equal(batch.protocolHash, protocolHash())
  assert.equal(batch.batchId, pilot.batchId)
  assert.ok(Number.isSafeInteger(batch.batchStartedAt) && batch.batchStartedAt > 0)
  const dir = secure(join(out, 'results'))
  const rows = []
  let previousTokens = 0
  for (const file of readdirSync(dir).sort()) {
    const seq = rows.length + 1
    assert.equal(file, name(seq) + '.json')
    const row = readJson(secure(join(dir, file), true))
    recordSchema.parse(row)
    assert.equal(row.seq, seq)
    assert.equal(row.previousTokens, previousTokens)
    assert.equal(row.batchStartedAt, batch.batchStartedAt)
    assert.equal(row.protocolHash, batch.protocolHash)
    assert.equal(row.budgetDebited, charge(row))
    const run = secure(join(out, name(seq)))
    assert.equal(readJson(secure(join(run, 'seal.json'), true)).hash, sha(JSON.stringify(row)))
    if (rows.length) assert.deepEqual(rows[0].versions, row.versions)
    rows.push(row)
    previousTokens += charge(row)
  }
  return { ...batch, previousTokens, rows }
}

// Immutable per-slot claim is also the concurrency lock. A torn or missing
// result never authorizes a replacement execution, even after a hard crash.
export function reserve(out, group, path) {
  const seq = pilot.order.indexOf(group) + 1
  assert.ok(seq)
  const approval = path === undefined ? undefined : validateApproval(path, out, seq === 1)
  const claim = join(out + '.approval', 'claim.json')
  if (seq === 1) {
    const batchStartedAt = Date.now()
    if (approval) save(claim, { approval, batchStartedAt })
    if (!existsSync(out)) directory(out)
    assert.equal(readdirSync(secure(out)).length, 0)
    save(join(out, 'batch.json'), { out, batchId: pilot.batchId, batchStartedAt, protocolHash: protocolHash(), approval })
    directory(join(out, 'results'))
  }
  const batch = readBatch(out)
  const { previousTokens, batchStartedAt, rows } = batch
  assert.deepEqual(batch.approval, approval)
  if (approval) {
    assert.deepEqual(readJson(secure(claim, true)), { approval, batchStartedAt })
    assert.ok(batchStartedAt >= approval.approvedAt && batchStartedAt <= Date.now())
  }
  assert.equal(rows.length + 1, seq)
  assert.ok(rows.every(canContinue))
  const slot = { seq, group, batchId: pilot.batchId, batchStartedAt, previousTokens, task: 'fixture', rep: 'r1',
    protocolHash: protocolHash() }
  assert.equal(budget(slot), null)
  const dir = join(out, name(seq))
  mkdirSync(dir, { mode: 0o700 })
  return { slot, dir, versions: rows[0]?.versions, approval }
}

export function publish(out, row) {
  const record = JSON.parse(redactedJson(row))
  recordSchema.parse(record)
  const id = name(record.seq)
  save(join(out, id, 'seal.json'), { hash: sha(JSON.stringify(record)) })
  save(join(out, 'results', id + '.json'), record)
}

export function report(out) {
  const { rows } = readBatch(out)
  // A killed supervisor cannot publish a final result. A reservation can
  // only lower coverage and hold credit, never authorize a retry or a pass.
  const reservation = join(out, name(rows.length + 1), 'reservation.json')
  if (existsSync(reservation)) {
    const pending = readJson(secure(reservation, true))
    recordSchema.parse(pending)
    assert.ok(pending.seq === rows.length + 1 && pending.state === 'interrupted' && pending.success === null)
    rows.push(pending)
  }
  const result = metrics(rows)
  const comparison = result.serialVsDual
  const eligible = comparison.dual.peakConcurrency === 2 && result.groups.serial.success && result.groups.dual.success
  if (!eligible) comparison.speedup = null
  result.concurrentComparison = !!eligible
  result.budgetDebited = rows.reduce((sum, r) => sum + charge(r), 0)
  result.budgetRemaining = { batchTokens: pilot.batch.tokens - result.budgetDebited }
  result.stops = rows.map(row => ({ group: row.group, stopReason: row.stopReason, deviations: row.deviations,
    lateUsage: row.lateUsage, budgetDebited: charge(row), budgetRemaining: row.budgetRemaining ?? {
      slotTokens: pilot.perRun.tokens - charge(row), batchTokens: pilot.batch.tokens - row.previousTokens - charge(row) } }))
  const dir = mkdtempSync(join(out, 'report-'))
  save(join(dir, 'metrics.json'), result)
  const table = ['| 组 | Builder token | 编排审查 token | 重试返工 token | 失败 token | 未评分 token |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries(result.groups).map(([group, g]) => '| ' + [group,
      ...[g.builder, g.overhead, g.retryOrRework, g.failedRuns, g.unscoredRuns].map(item =>
        item.tokens ?? (item.knownTokens == null ? '未知' : '≥' + item.knownTokens))].join(' | ') + ' |')]
  save(join(dir, 'metrics.md'), ['# M6 试点', summary(result).replaceAll('\n', '  \n'), table.join('\n'),
    '双并发/串行 token 比 ' + (comparison.tokenRatioDualSerial ?? '不可判定'),
    eligible ? '只描述本次配对。' : '缺少成功配对或双并发未达到峰值 2，不能判定加速。',
    '保留旧 D/C 1.5× 对照，门禁暂缓。宿主裁决待定。', '',
    `预算累计扣除（含预留）${result.budgetDebited} token，批次剩余 ${result.budgetRemaining.batchTokens} token。`,
    ...result.stops.map(r => `- ${r.group} 停止原因 ${r.stopReason ?? '无'}，协议偏差 ${r.deviations.join('、') || '无'}，预算扣除 ${r.budgetDebited}`),
    ''].join('\n\n'))
  return { dir, ...result }
}

function killGroup(child, signal) {
  if (!child?.pid) return
  try { process.kill(-child.pid, signal) } catch (e) { if (e.code !== 'ESRCH') throw e }
}

export async function supervise(row, host, launch, audit, protocol, meter) {
  let child, force, guarded, closed, atStop
  let lastWait
  const waitAbort = new AbortController()
  const log = join(host.dir, 'events.jsonl')
  save(log, '')
  const stop = reason => {
    if (row.stopReason) return
    row.stopReason = reason
    waitAbort.abort()
    row.stoppedAt = Date.now()
    atStop = row.knownTokens
    if (!closed && child) {
      killGroup(child, 'SIGTERM')
      force = setTimeout(() => killGroup(child, 'SIGKILL'), 1000)
    }
  }
  const deviation = code => {
    if (!row.deviations.includes(code)) row.deviations.push(code)
    stop('protocol_violation')
  }
  const poll = () => {
    try {
      audit.poll()
    } catch { deviation('fleet_binding') }
    try {
      Object.assign(row, meter.account(audit.costs))
      const limit = budget(row)
      if (limit) stop(limit)
    } catch { deviation('usage') }
  }
  const interrupt = () => {
    row.humanIntervention = true
    stop('interrupted')
  }
  const deadline = Math.min(row.startedAt + pilot.perRun.elapsedMs, row.batchStartedAt + pilot.batch.elapsedMs)
  const timer = setTimeout(() => stop(budget(row, deadline)), Math.max(0, deadline - Date.now()))
  const interval = setInterval(poll, 200)
  process.on('SIGTERM', interrupt)
  process.on('SIGINT', interrupt)
  const active = new Set()
  async function receive(line) {
    let event
    try {
      event = JSON.parse(line)
      assert.ok(typeof event.type === 'string')
      meter.consume(event)
    } catch { deviation('session_or_model') }
    poll()
    if (!event || row.stopReason) return
    const { type, nonce } = event
    try {
      if (type === 'tool_call') protocol.projection(event)
      if (type === 'tool_result' && event.status !== 'completed') {
        try {
          appendFileSync(join(host.dir, 'rejected.jsonl'), JSON.stringify({ at: Date.now(),
            event: { type, callId: event.callId, status: event.status,
              result: typeof event.result === 'string' ? event.result.slice(0, 4000) : event.result,
              error: event.error } }) + '\n')
        } catch {}
        return deviation('rejected_tool')
      }
      if (type === 'guard') {
        assert.ok(!guarded && !meter.open && event.sessionId === host.sessionId)
        guarded = true
      } else if (type === 'before' || type === 'after') {
        assert.ok(guarded && meter.open && meter.root.model && event.sessionId === host.sessionId)
        if (type === 'before') {
          const call = protocol.before(event)
          // Both wait tools normally block. Space consecutive calls even if
          // a stale snapshot returns immediately, within the hook's 30s limit.
          if (call.tool === 'bash' || call.tool === 'fleet_wait') {
            const remaining = lastWait == null ? 0 : lastWait + 10_000 - performance.now()
            if (remaining > 0) {
              await delay(remaining, undefined, { signal: waitAbort.signal })
            }
            lastWait = performance.now()
          } else lastWait = undefined
          await audit.before(call)
        } else {
          if (event.value?.status >= 400 && !(protocol.pending?.tool === 'fleet_wait' &&
            event.value.code === 'wait_timeout')) {
            const code = event.value.code
            if (['model_identity_unknown', 'same_model_family', 'scope_violation', 'anti_cheat_blocked',
              'team_start_rejected'].includes(code)) return deviation(code)
            return stop(/^[a-z_]{1,48}$/.test(code ?? '') ? code : 'fleet_error')
          }
          const ticket = audit.after(protocol.pending, event.value)
          protocol.after(event, ticket)
        }
      } else {
        assert.ok(guarded)
        return
      }
      assert.match(nonce, /^[a-f0-9-]{36}$/)
      poll()
      if (!closed && !row.stopReason) {
        appendFileSync(log, JSON.stringify({ type, at: Date.now(), tool: event.tool, knownTokens: row.knownTokens }) + '\n')
        save(join(host.permits, nonce), '')
      }
    } catch (error) {
      if (error.name !== 'AbortError' || !waitAbort.signal.aborted) {
        try {
          appendFileSync(join(host.dir, 'rejected.jsonl'), JSON.stringify({ at: Date.now(),
            event: { type: event?.type, tool: event?.tool, nonce: event?.nonce, callId: event?.callId },
            message: error instanceof Error ? error.message : String(error) }) + '\n')
        } catch {}
        deviation('tool_protocol')
      }
    }
  }
  try {
    if (host.interrupted?.()) interrupt()
    poll()
    if (row.stopReason) return
    child = spawn(launch.file, launch.args, { detached: true, env: launch.env, cwd: launch.cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => {
      const task = receive(line).catch(() => stop('telemetry_error')).finally(() => active.delete(task))
      active.add(task)
    })
    row.process = await new Promise(resolve => {
      child.once('error', () => stop('launch_failed'))
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    closed = true
    waitAbort.abort()
    killGroup(child, 'SIGKILL')
    await Promise.all(active)
    poll()
    if ([71, 72, 73, 74].includes(row.process.code)) deviation('guard_failed')
    if (!row.stopReason && (row.process.code !== 0 || !meter.final)) stop('root_failed')
    if (!row.stopReason && (!guarded || !protocol.complete())) deviation('incomplete_protocol')
    if (!row.stopReason && !row.root.model) deviation('missing_root_model')
    if (!row.stopReason && row.missingTelemetry) stop('missing_telemetry')
  } finally {
    clearTimeout(timer)
    clearInterval(interval)
    clearTimeout(force)
    if (!closed) killGroup(child, 'SIGKILL')
    process.off('SIGTERM', interrupt)
    process.off('SIGINT', interrupt)
    row.lateUsage = row.knownTokens == null || row.stopReason && atStop == null ? null :
      row.stopReason ? row.knownTokens - atStop : 0
  }
}

export async function sample(slot, host) {
  const { versions, baseCommit, profileHash } = host
  const meter = new Meter(host.sessionId)
  const protocol = new Protocol(host)
  const row = { ...slot, versions, baseCommit, profileHash, ...meter.account([]),
    state: 'interrupted', success: null, stopReason: null, deviations: [], humanIntervention: false, rolledBack: null,
    tickets: [], costs: [], retry: 0, reworks: 0, team: normalizeTeam(host), startedAt: Date.now() }
  let audit
  try {
    audit = new Audit(host, meter)
    audit.poll()
    assert.equal(audit.tickets.length, 0)
    const request = prompt(host)
    save(join(host.dir, 'prompt.txt'), request)
    save(join(host.dir, 'reservation.json'), { ...row, stopReason: 'unclosed', budgetDebited: pilot.perRun.tokens, elapsedMs: null })
    await supervise(row, host, host.launch(request), audit, protocol, meter)
    row.endedAt = Date.now()
    row.stopReason ??= budget(row, row.endedAt)
    const { raw, ...detail } = audit.export()
    Object.assign(row, detail)
    if (raw) save(join(host.dir, 'team-report.json'), raw)
    if (protocol.report) save(join(host.dir, 'tool-report.json'), JSON.parse(redactedJson(protocol.report)))
    if (!row.stopReason) {
      const passed = await audit.passed(detail, protocol)
      const measured = metrics([row]).groups[slot.group]
      if (measured.tokens !== row.tokens || measured.knownTokens !== row.knownTokens ||
          measured.mismatches || measured.missingStages) {
        row.tokens = null
        row.knownTokens = measured.knownTokens
        row.meteringComplete = false
        row.missingTelemetry = true
        row.stopReason = 'missing_telemetry'
      } else if (host.interrupted?.()) {
        row.humanIntervention = true
        row.stopReason = 'interrupted'
      } else {
        row.state = 'finished'
        row.success = passed
        row.rolledBack = false
      }
    }
  } catch {
    row.deviations.push('audit_incomplete')
    row.stopReason ??= 'audit_failed'
    row.costs = audit?.costs ?? []
  } finally {
    audit?.db.close()
  }
  row.endedAt ??= Date.now()
  row.elapsedMs = row.endedAt < row.startedAt ? null : row.endedAt - row.startedAt
  row.calls = protocol.calls
  row.budgetDebited = charge(row)
  row.budgetRemaining = { slotTokens: pilot.perRun.tokens - row.budgetDebited,
    batchTokens: pilot.batch.tokens - row.previousTokens - row.budgetDebited,
    slotMs: row.elapsedMs == null ? null : pilot.perRun.elapsedMs - row.elapsedMs,
    batchMs: pilot.batch.elapsedMs - (row.endedAt - row.batchStartedAt) }
  recordSchema.parse(row)
  return row
}

export async function main(args) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    approval: { type: 'string' }, slot: { type: 'string' }, out: { type: 'string' },
    report: { type: 'boolean' }, preflight: { type: 'boolean' },
  } })
  assert.equal(tokens.length, Object.keys(values).length)
  if (!tokens.length || values.preflight && tokens.length === 1) return preflight()
  assert.ok(!values.preflight && values.out?.trim())
  const out = resolve(values.out)
  if (values.report) {
    assert.equal(tokens.length, 2)
    return report(out)
  }
  assert.ok(pilot.order.includes(values.slot))
  assert.ok(values.approval, 'M6 host approval pending: --approval required')
  assert.equal(tokens.length, 3)
  let interrupted = false
  const interrupt = () => { interrupted = true }
  process.on('SIGTERM', interrupt)
  process.on('SIGINT', interrupt)
  try {
    const { host, slot } = await prepare(out, values.slot, values.approval)
    // Deliver signals queued during synchronous offline setup before launch.
    await setImmediate()
    host.interrupted = () => interrupted
    const row = await sample(slot, host)
    publish(out, row)
    return { seq: row.seq, group: row.group, state: row.state, success: row.success, stopReason: row.stopReason,
      tokens: row.tokens, knownTokens: row.knownTokens, unmeteredAttempts: row.unmeteredAttempts,
      meteringComplete: row.meteringComplete, budgetDebited: row.budgetDebited, budgetRemaining: row.budgetRemaining }
  } finally {
    process.off('SIGTERM', interrupt)
    process.off('SIGINT', interrupt)
  }
}

if (import.meta.main) {
  process.umask(0o077)
  try {
    const result = await main(process.argv.slice(2))
    console.log(JSON.stringify(result, null, 2))
    if (result.stopReason) process.exitCode = 2
  } catch {
    console.error('M6 runner refused. Check arguments, approval, batch order, budget, product build, profile and sandbox. Preserve existing results.')
    process.exitCode = 1
  }
}
