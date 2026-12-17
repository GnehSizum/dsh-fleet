import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { compareCost } from './m25-cost.mjs'
import { readiness } from './p2-readiness.mjs'
import { buildManifest } from './m25-manifest.mjs'

const worker = ['builder', 'retry', 'fallback']
const stages = [...worker, 'evidence', 'verifier', 'review', 'notification']
export const pilotBatch = { batchId: 'M5-pilot-v1', order: ['single', 'serial', 'dual'] }
const groups = ['A', 'B', 'C', 'D', ...pilotBatch.order]
const sum = xs => xs.reduce((a, b) => a + b, 0)
const complete = xs => xs.includes(null) ? null : sum(xs)
function known(xs) {
  const values = xs.filter(x => x !== null)
  return xs.length && !values.length ? null : sum(values)
}
const ratio = (n, d) => n !== null && d > 0 ? n / d : null
const count = (rows, test) => rows.filter(test).length
function number(x) {
  if (x == null) return null
  if (!Number.isSafeInteger(x) || x < 0) throw new Error('Invalid measurement')
  return x
}

function legacy(status) {
  if (!status?.cost?.C || !status.cost.D) throw new Error('Expected stage1 cost')
  // Keep the original comparison and its rejection of incomplete pairs intact.
  try { return compareCost(status) } catch {
    const { ready, blockers, metrics } = readiness(status)
    const metric = key => {
      const C = number(status.cost.C[key])
      const D = number(status.cost.D[key])
      const value = ratio(D, C)
      return { C, D, ratio: value, met: value === null ? null : value <= 1.5 }
    }
    const elapsedMs = metric('elapsedMs')
    const tokens = metric('tokens')
    return { quality: { ready, blockers, finalSuccess: metrics.finalSuccess },
      cost: { target: 1.5, elapsedMs, tokens, met: [elapsedMs.met, tokens.met].includes(false) ? false : null } }
  }
}

function duplicate(seen, key, row) {
  if (!seen.has(key)) {
    seen.set(key, row)
    return false
  }
  if (!isDeepStrictEqual(seen.get(key), row)) throw new Error('Conflicting duplicate')
  return true
}

// retryKind is written on the *preceding* attempt. Team retries can be new
// tickets whose first executor event is "builder", not "retry".
function attempts(row) {
  const kinds = new Map()
  const costs = []
  for (const task of row.team?.tasks ?? []) {
    let kind
    for (const a of task.attempts ?? []) {
      if (a.runId) kinds.set(a.runId, kind)
      costs.push({ ...a.cost, runId: a.runId })
      kind = a.retryKind
    }
  }
  for (const ticket of row.tickets ?? []) {
    let previous
    for (const run of ticket.runs ?? []) {
      if (run.runId && !kinds.has(run.runId)) kinds.set(run.runId, previous?.review?.rework ? 'rework' : previous?.retryKind)
      previous = run
    }
  }
  if (row.costs?.length) return { kinds, costs: row.costs }
  if (costs.some(c => c.stages)) return { kinds, costs }
  return { kinds, costs: row.team?.cost ? [row.team.cost] : [] }
}

// Convert per-event and summary-only exports to disjoint stage contributions.
// Host evidence/review are unmetered CPU work unless explicit usage is supplied.
function contribution(stage, value, event, kind) {
  if (!stages.includes(stage)) throw new Error('Unknown stage')
  const n = event ? 1 : number(value.count)
  if (!n) throw new Error('Missing stage count')
  const host = ['evidence', 'review'].includes(stage)
  const tokens = number(value.totalTokens)
  const parts = known([number(value.inputTokens), number(value.outputTokens)])
  const partial = value.partialUsage || number(value.unknownUsage) > 0
  const lower = tokens === null ? parts ?? (host ? 0 : null) : Math.max(tokens, parts ?? 0)
  const unknown = partial || (!host && tokens === null) || (parts !== null && parts > (tokens ?? 0))
  const failed = event ? value : value.failed
  const failedCount = event && typeof value.failed === 'boolean' ? Number(value.failed) : number(value.failed?.count)
  if (failedCount > n) throw new Error('Invalid failed count')
  const failedKnown = failedCount === 0 ? 0 : failedCount === null ? null :
    event ? lower : number(failed.totalTokens) ?? (host ? 0 : null)
  const retry = stage === 'retry' || (stage === 'builder' && kind === 'transient')
  const rework = stage === 'builder' && kind === 'rework'
  return { stage, n, retry, rework, durationMs: number(value.durationMs),
    tokens: unknown ? null : lower, knownTokens: lower, unknownUsage: unknown ? value.unknownUsage || 1 : 0,
    failedCount, failedMs: failedCount === 0 ? 0 : number(failed?.durationMs),
    failedKnown, failedTokens: unknown && failedCount ? null : failedKnown }
}

function breakdown(row) {
  const { kinds, costs } = attempts(row)
  const items = []
  const events = new Map()
  const tickets = new Map()
  const meteredRuns = new Set()
  let missing = !costs.length
  for (const cost of costs) {
    const key = cost.runId ?? cost.ticketId
    if (key && duplicate(tickets, key, cost)) continue
    if (cost.missingAttempts) missing = true
    if (cost.events?.length) {
      const start = items.length
      for (const event of cost.events) {
        if (event.replay) continue
        if (!event.runId || !event.eventId) throw new Error('Missing event identity')
        if (duplicate(events, JSON.stringify([event.runId, event.stage, event.eventId]), event)) continue
        if (worker.includes(event.stage)) meteredRuns.add(event.runId)
        items.push(contribution(event.stage, event, true, kinds.get(event.runId)))
      }
      // A truncated event export must not make a partial stage look complete.
      const observed = items.slice(start)
      for (const [stage, value] of Object.entries(cost.stages ?? {})) {
        if (!value) continue
        const matches = observed.filter(i => i.stage === stage)
        if (number(value.count) !== matches.length ||
            number(value.unknownUsage) > sum(matches.map(i => i.unknownUsage))) missing = true
      }
    } else if (cost.stages) {
      if (!key && costs.length > 1) throw new Error('Missing cost identity')
      for (const [stage, value] of Object.entries(cost.stages)) {
        if (value && value.count !== 0) items.push(contribution(stage, value, false, kinds.get(cost.runId)))
      }
    } else missing = true
  }
  if (!items.some(i => worker.includes(i.stage)) ||
      events.size && [...kinds.keys()].some(id => !meteredRuns.has(id))) missing = true
  const root = row.root
  const rootTokens = root?.invalid || root?.final === false ? null : number(root?.totalTokens)
  const rootKnown = number(root?.knownTokens) ?? number(root?.totalTokens) ??
    known([number(root?.inputTokens), number(root?.outputTokens)])
  // Notification session steps are already in root (M25 account()). Neither
  // team.knownTokens nor budgetDebited is a second source of billable tokens.
  const billable = items.filter(i => i.stage !== 'notification')
  const attributed = missing ? null : complete([rootTokens, ...billable.map(i => i.tokens)])
  const lower = known([rootKnown, ...billable.map(i => i.knownTokens)])
  const reported = number(row.tokens)
  const reportedKnown = number(row.knownTokens) ?? reported
  // Reconcile the measured subtotal before masking incomplete root or
  // verifier costs. A reservation must never contribute to this sum.
  const unmeteredAttempts = number(row.unmeteredAttempts)
  const rootAttempts = number(root?.unmeteredAttempts)
  const incompleteRoot = root?.meteringComplete === false || rootAttempts > 0 ||
    unmeteredAttempts > 0 && rootAttempts === null
  const incompleteVerifier = unmeteredAttempts > (rootAttempts ?? 0)
  const mismatch = (rootTokens !== null && rootKnown !== rootTokens) ||
    (reported !== null && attributed !== null && attributed !== reported) ||
    (reportedKnown !== null && lower !== null && reportedKnown !== lower) ||
    (unmeteredAttempts > 0 && row.state === 'finished' &&
      (reported !== null || attributed === null || attributed !== reportedKnown))
  const tokens = mismatch || row.tokens === null || row.state === 'running' || row.meteringComplete === false ||
    incompleteRoot || incompleteVerifier ? null : attributed
  const knownTokens = reportedKnown === null ? lower : Math.max(reportedKnown, lower ?? 0)
  const bound = sum(items.filter(i => i.rework).map(i => i.n))
  const ambiguous = !kinds.size && sum(items.filter(i => i.stage === 'builder').map(i => i.n)) > 1
  const reworks = number(row.reworks) ?? (missing || ambiguous ? null : bound)
  const unbound = reworks !== bound
  const boundRetries = sum(items.filter(i => i.retry).map(i => i.n))
  const retries = number(row.retry) ?? (missing ? null : boundRetries)
  const retryUnbound = retries !== boundRetries
  return { items, rootTokens: incompleteRoot ? null : rootTokens, rootKnown, incompleteVerifier, unmeteredAttempts,
    missing, mismatch, tokens, knownTokens, reworks, unbound, retries, retryUnbound }
}

function outcome(row) {
  const team = row.team
  if (row.rolledBack || [row.state, team?.state].some(s =>
    ['failed', 'rolled_back', 'cancelled', 'timed_out'].includes(s)) || team?.integration?.status === 'failed') return 'failure'
  if (['running', 'interrupted', 'missing'].includes(row.state)) return 'missing'
  if (['serial', 'dual'].includes(row.group) && !team) return 'missing'
  if (team) {
    if (team.state !== 'succeeded' || team.integration?.status !== 'passed') return 'missing'
    if (team.integration.conflicts?.length || team.tasks?.some(t => t.productionAccepted === false || t.state === 'failed')) return 'failure'
  }
  if (row.batchId === pilotBatch.batchId) {
    if (row.success === false) return 'failure'
    if (row.state !== 'finished' || row.success !== true || row.stopReason ||
        team && (!Array.isArray(team.integration.conflicts) || team.tasks?.some(t => t.state !== 'succeeded'))) return 'missing'
    const finals = team ? team.tasks?.map(t => t.attempts?.at(-1)) : [row.tickets?.at(-1)?.runs?.at(-1)]
    if (finals?.length !== (team ? 2 : 1)) return 'missing'
    for (const run of finals) {
      const gates = [run?.gate0Passed, run?.productionAccepted, run?.crossFamily]
      if (gates.includes(false)) return 'failure'
      if (!gates.every(v => v === true) || run?.reviewVerdict !== 'passed' || !run.evidenceDigest) return 'missing'
    }
    return 'success'
  }
  // M25 success=false also covers missing scores. Never fall back from an
  // explicit null to a previous generation or to the worker's ready report.
  const score = 'score' in row ? row.score : row.tickets?.[0]?.runs?.at(-1)?.score
  const code = 'hidden' in row ? row.hidden : score?.hidden?.exitCode
  if (Number.isInteger(code)) return code === 0 ? 'success' : 'failure'
  if ('hidden' in row || 'score' in row || score !== undefined || row.success === null) return 'missing'
  return row.success === false ? 'failure' : row.success === true || team ? 'success' : 'missing'
}

function totals(rows) {
  return {
    tokens: complete(rows.map(r => r.tokens)), knownTokens: known(rows.map(r => r.knownTokens)),
    elapsedMs: complete(rows.map(r => r.elapsedMs)), knownElapsedMs: known(rows.map(r => r.elapsedMs)),
  }
}

function teamMetrics(rows) {
  const teams = rows.map(r => r.team)
  const peaks = teams.map(t => number(t?.peakConcurrency))
  const statuses = ['passed', 'failed', 'skipped', 'running', 'pending']
  return {
    peakConcurrency: peaks.includes(null) ? null : Math.max(...peaks),
    serialFallbacks: complete(teams.map(t => number(t?.serialFallbacks))),
    integrationMs: complete(teams.map(t => number(t?.integrationMs))),
    conflicts: complete(teams.map(t => number(t?.integration?.conflicts?.length))),
    integration: { ...Object.fromEntries(statuses.map(s => [s, count(teams, t => t?.integration?.status === s)])),
      missing: count(teams, t => !statuses.includes(t?.integration?.status)) },
  }
}

function groupMetrics(group, rows) {
  const total = totals(rows)
  const subset = name => rows.filter(r => r.outcome === name)
  const success = subset('success').length
  const items = rows.flatMap(r => r.items)
  const gaps = count(rows, r => r.missing)
  const stageTotal = (xs, unavailable = gaps) => ({
    count: unavailable ? null : sum(xs.map(x => x.n)),
    durationMs: unavailable ? null : complete(xs.map(x => x.durationMs)),
    tokens: unavailable ? null : complete(xs.map(x => x.tokens)),
    knownTokens: unavailable && !xs.length ? null : known(xs.map(x => x.knownTokens)),
    unknownUsage: sum(xs.map(x => x.unknownUsage)),
  })
  function shares(cost) {
    return { ...cost, share: ratio(cost.tokens, total.tokens), knownShare: ratio(cost.knownTokens, total.knownTokens) }
  }
  const builder = stageTotal(items.filter(i => worker.includes(i.stage)))
  const root = { tokens: complete(rows.map(r => r.rootTokens)), knownTokens: known(rows.map(r => r.rootKnown)) }
  const review = stageTotal(items.filter(i => ['evidence', 'verifier', 'review'].includes(i.stage)))
  const byStage = Object.fromEntries(stages.map(stage => [stage, stageTotal(items.filter(i => i.stage === stage))]))
  if (rows.some(r => r.incompleteVerifier)) {
    byStage.verifier.tokens = null
    review.tokens = null
  }
  const overhead = shares({ tokens: complete([root.tokens, review.tokens]), knownTokens: known([root.knownTokens, review.knownTokens]) })
  const unbound = gaps || rows.some(r => r.unbound)
  const retryUnbound = gaps || rows.some(r => r.retryUnbound)
  return {
    runs: rows.length, success, failure: subset('failure').length, missing: subset('missing').length,
    successRate: success / rows.length, ...total,
    ...pilotBatch.order.includes(group) && { meteringComplete: total.tokens !== null,
      unmeteredAttempts: complete(rows.map(r => r.unmeteredAttempts)) },
    perSuccess: Object.fromEntries(Object.entries(total).map(([k, v]) => [k, ratio(v, success)])),
    failedRuns: totals(subset('failure')), unscoredRuns: totals(subset('missing')),
    missingTokens: count(rows, r => r.tokens === null), missingElapsedMs: count(rows, r => r.elapsedMs === null),
    missingRoot: count(rows, r => r.rootTokens === null), missingStages: gaps, mismatches: count(rows, r => r.mismatch),
    root, stages: byStage,
    builder: shares(builder), overhead,
    reworks: complete(rows.map(r => r.reworks)), reworkedRuns: rows.some(r => r.reworks === null) ? null : count(rows, r => r.reworks > 0),
    retries: complete(rows.map(r => r.retries)), retry: shares(stageTotal(items.filter(i => i.retry), retryUnbound)),
    rework: shares(stageTotal(items.filter(i => i.rework), unbound)),
    retryOrRework: shares(stageTotal(items.filter(i => i.retry || i.rework), unbound || retryUnbound)),
    failedEvents: { count: gaps ? null : complete(items.map(i => i.failedCount)),
      durationMs: gaps ? null : complete(items.map(i => i.failedMs)),
      tokens: gaps ? null : complete(items.map(i => i.failedTokens)), knownTokens: items.length ? known(items.map(i => i.failedKnown)) : null },
    ...['serial', 'dual'].includes(group) && { team: teamMetrics(rows) },
  }
}

function comparison({ serial, dual }, rows) {
  if (!serial || !dual) return null
  const view = ({ elapsedMs, tokens, knownTokens, meteringComplete, unmeteredAttempts, successRate, team }) =>
    ({ elapsedMs, tokens, knownTokens, meteringComplete, unmeteredAttempts, successRate, ...team })
  const keys = group => rows.filter(r => r.group === group).map(r => r.pair).sort()
  const paired = keys('serial').every(Boolean) && isDeepStrictEqual(keys('serial'), keys('dual'))
  return { serial: view(serial), dual: view(dual), paired,
    speedup: paired ? ratio(serial.elapsedMs, dual.elapsedMs) : null,
    tokenRatioDualSerial: paired ? ratio(dual.tokens, serial.tokens) : null }
}

export function metrics(records) {
  if (!records.length) throw new Error('Empty batch')
  const { batchId, sequenceHash } = records[0]
  const manifest = buildManifest()
  if (batchId === manifest.batchId && sequenceHash !== manifest.sequenceHash) throw new Error('Changed sequence')
  const order = batchId === pilotBatch.batchId ? pilotBatch.order.map(g => 'fixture/r1/' + g)
    : sequenceHash === manifest.sequenceHash ? manifest.order : null
  const slots = new Map()
  const seqs = new Map()
  for (const r of records) {
    if (r.batchId !== batchId || r.sequenceHash !== sequenceHash || !groups.includes(r.group)) throw new Error('Mixed or invalid batch')
    const entry = r.task && r.rep ? [r.task, r.rep, r.group].join('/') : r.entry
    if ((entry && (!entry.endsWith('/' + r.group) || r.entry && r.entry !== entry)) ||
        (order && (!entry || order[r.seq - 1] !== entry))) throw new Error('Invalid slot')
    if (r.seq != null && duplicate(seqs, number(r.seq), r)) continue
    const key = entry ?? r.seq
    if (key == null) throw new Error('Missing slot identity')
    duplicate(slots, key, r)
  }
  const rows = (order ?? [...slots.keys()]).map(key => {
    const row = slots.get(key) ?? { group: key.split('/').at(-1), state: 'missing' }
    return { group: row.group, team: row.team, pair: row.task && row.rep ? [row.task, row.rep].join('/') : null,
      outcome: outcome(row), elapsedMs: number(row.elapsedMs), ...breakdown(row) }
  })
  const result = {}
  for (const group of groups) {
    const samples = rows.filter(r => r.group === group)
    if (samples.length) result[group] = groupMetrics(group, samples)
  }
  const { C, D } = result
  const old = C && D ? legacy({ cost: { C, D } }).cost : null
  if (old) old.knownTokenRatio = ratio(D.knownTokens, C.knownTokens)
  if (old && !order) old.met = null
  return { coverage: order ? 'frozen' : 'observed only', records: slots.size, slots: rows.length,
    legacy: old && { cost: old }, groups: result, serialVsDual: comparison(result, rows) }
}

function json(path) {
  if (!lstatSync(path).isFile()) throw new Error('Expected regular file')
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function readMetrics(path) {
  if (lstatSync(path).isDirectory()) {
    const dir = existsSync(join(path, 'results')) ? join(path, 'results') : path
    if (!lstatSync(dir).isDirectory()) throw new Error('Expected results directory')
    return metrics(readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(f => json(join(dir, f))))
  }
  return { legacy: legacy(json(path)), groups: null, serialVsDual: null, unavailable: 'needs per-run results' }
}

export function summary(report) {
  const lines = []
  const value = (x, suffix = '') => x == null ? '未知' : Number(x.toFixed(4)) + suffix
  const lower = (total, partial) => total == null && partial != null ? '≥' + value(partial) : value(total)
  const percent = x => x == null ? '未知' : (100 * x).toFixed(2) + '%'
  const cost = report.legacy?.cost
  if (cost) {
    const diagnostic = cost.tokens.ratio === null && cost.knownTokenRatio != null ? `（已知部分比 ${value(cost.knownTokenRatio, '×')}）` : ''
    lines.push(`旧 D/C（目标 ≤${cost.target}×） 墙钟 ${value(cost.elapsedMs.ratio, '×')}，token ${value(cost.tokens.ratio, '×')}${diagnostic}`)
  }
  if (report.unavailable) lines.push('M5 unavailable: ' + report.unavailable)
  for (const [id, g] of Object.entries(report.groups ?? {})) {
    const unit = g.perSuccess
    const per = g.success ? `${lower(unit.tokens, unit.knownTokens)} token，${lower(unit.elapsedMs, unit.knownElapsedMs)} ms` : '无成功样本'
    lines.push(`${id} 成功/失败/缺测 ${g.success}/${g.failure}/${g.missing}（成功率 ${percent(g.successRate)}）` +
      ` | 合计 ${lower(g.tokens, g.knownTokens)} token，${lower(g.elapsedMs, g.knownElapsedMs)} ms | 每成功 ${per}` +
      ` | 编排审查 ${percent(g.overhead.share)}，重试返工 ${percent(g.retryOrRework.share)} | 用量缺测 ${g.missingTokens}`)
    if (g.meteringComplete !== undefined) {
      const cost = g.meteringComplete ? '成本计量完整' : '成本计量不完整，完整成本不可判定（≥ 表示已知下限）'
      lines.push(`  ${cost}，未计量 DSH 失败尝试 ${value(g.unmeteredAttempts)} 次`)
    }
    if (g.team) {
      const t = g.team
      lines.push(`  峰值 ${value(t.peakConcurrency)}，串行回退 ${value(t.serialFallbacks)}，集成 ${value(t.integrationMs, ' ms')}，` +
        `通过/失败 ${t.integration.passed}/${t.integration.failed}，冲突 ${value(t.conflicts)}`)
    }
  }
  if (report.serialVsDual) lines.push(`串行/双并发墙钟比 ${value(report.serialVsDual.speedup, '×')}`)
  return lines.join('\n')
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { summary: { type: 'boolean' } } })
    if (positionals.length > 1) throw new Error('Too many paths')
    const report = readMetrics(positionals[0] ?? new URL('./status.json', import.meta.url))
    console.log(values.summary ? summary(report) : JSON.stringify(report, null, 2))
  } catch {
    console.error('M5 metrics: invalid status, batch or conflicting records')
    process.exitCode = 1
  }
}
