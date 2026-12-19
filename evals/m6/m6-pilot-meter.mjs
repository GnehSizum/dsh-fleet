import assert from 'node:assert/strict'
import { selection } from '../stage1/formal/m25-environment.mjs'
import { pilot } from './m6-pilot.mjs'

export function budget({ batchStartedAt, previousTokens, startedAt, knownTokens }, now = Date.now()) {
  if (now < batchStartedAt || now < startedAt) return 'clock_regression'
  if (now >= batchStartedAt + pilot.batch.elapsedMs) return 'batch_elapsed'
  if (previousTokens + (knownTokens ?? 0) >= pilot.batch.tokens) return 'batch_tokens'
  if (startedAt != null && now >= startedAt + pilot.perRun.elapsedMs) return 'slot_elapsed'
  if (knownTokens >= pilot.perRun.tokens) return 'slot_tokens'
  return null
}

function sum(xs) {
  const seen = xs.filter(x => x != null)
  return seen.length ? seen.reduce((a, b) => a + b, 0) : null
}
const max = (a, b) => a == null ? b : b == null ? a : Math.max(a, b)
const complete = xs => xs.every(Number.isSafeInteger) ? sum(xs) : null

function usage(u = {}, ds = false) {
  const { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens } = u ?? {}
  for (const n of [inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens]) {
    if (n != null) assert.ok(Number.isSafeInteger(n) && n >= 0)
  }
  const cache = ds ? [cacheReadTokens ?? 0, cacheWriteTokens ?? 0] : []
  const parts = [inputTokens, outputTokens, ...cache]
  const lower = sum([inputTokens, outputTokens, ...(ds ? [cacheReadTokens, cacheWriteTokens] : [])])
  const total = totalTokens ?? (ds && totalTokens !== null ? complete(parts) : null)
  const known = max(total, lower)
  return { inputTokens: complete([inputTokens, ...cache]), outputTokens: outputTokens ?? null,
    known, total: total === known && !u?.partialUsage && !u?.unknownUsage ? total : null }
}

// DSH step_end folds all attempts. Never sum that projection again with
// session/event, even when a retry, a notification or a late frame arrives.
class Session {
  steps = new Map()
  row(turn, step) {
    assert.ok([turn, step].every(Number.isSafeInteger))
    const key = turn + '/' + step
    if (!this.steps.has(key)) this.steps.set(key, { attempts: new Map() })
    return this.steps.get(key)
  }

  consume(event) {
    const { type, turn, step, phase, seq } = event
    if (type === 'model') {
      const { provider, model, reasoningEffort } = event
      this.model = { provider, model, reasoningEffort }
      assert.deepEqual(this.model, selection)
    } else if (type === 'step/start') this.current = this.row(turn, step)
    else if (type === 'step/end') this.row(turn, step).closed = true
    else if (type === 'attempt') {
      assert.ok(this.current && Number.isSafeInteger(seq))
      // Only a positively identified discarded attempt may lack a sample.
      // Keep its seq for deduplication, including on conflicting replays.
      const discarded = event.source === 'assistant/attempt' && event.committed === false
      const committed = event.source === 'assistant/message' && event.committed === true
      const legacy = event.source === undefined && event.committed === undefined
      const sample = discarded && event.usage == null ? null : usage(event.usage, true)
      const entry = { discarded, committed, legacy, sample }
      if (this.current.attempts.has(seq)) assert.deepEqual(this.current.attempts.get(seq), entry)
      this.current.attempts.set(seq, entry)
    } else if (type === 'status' && ['step_start', 'step_end'].includes(phase)) {
      const row = this.row(turn, step)
      if (phase === 'step_end') {
        const entry = usage(event.usage, true)
        if (row.projection) assert.deepEqual(row.projection, entry)
        row.projection = entry
        row.closed = true
      }
    }
  }

  summary() {
    const rows = [...this.steps.values()].map(({ attempts, closed, projection }) => {
      const entries = [...attempts.values()]
      const values = entries.map(e => e.sample).filter(v => v !== null)
      const known = max(projection?.known, sum(values.map(v => v.known)))
      // Headless omits step_end usage after an unmetered retry. Require a
      // committed sample in that step, even if a projection is available.
      const identified = entries.every(e => e.legacy) ||
        entries.every(e => e.discarded || e.committed) && entries.some(e => e.committed)
      const total = entries.length ? complete(values.map(v => v.total)) : projection?.total
      const conflict = projection?.total != null && total !== projection.total
      const field = key => closed ? projection?.[key] ?? complete(values.map(v => v[key])) : null
      return { known, unmeteredAttempts: entries.length - values.length,
        inputTokens: field('inputTokens'), outputTokens: field('outputTokens'),
        total: closed && identified && !conflict && total === known ? total : null }
    })
    const unmeteredAttempts = rows.reduce((n, row) => n + row.unmeteredAttempts, 0)
    const totalTokens = complete(rows.map(row => row.total))
    return { model: this.model?.model ?? null, provider: this.model?.provider ?? null,
      effort: this.model?.reasoningEffort ?? null, steps: rows.length,
      inputTokens: complete(rows.map(row => row.inputTokens)), outputTokens: complete(rows.map(row => row.outputTokens)),
      totalTokens, knownTokens: sum(rows.map(row => row.known)), unmeteredAttempts,
      meteringComplete: totalTokens !== null && !unmeteredAttempts }
  }
}

export class Meter {
  root = new Session()
  verifiers = new Map()
  final = false
  invalid = false
  constructor(id) { this.id = id }

  consume(event) {
    try {
      const id = event.sessionId ?? this.id
      if (id !== this.id) {
        assert.ok(['model', 'step/start', 'step/end', 'attempt'].includes(event.type))
        assert.match(id, /^fleet-verifier-[a-f0-9-]{36}$/)
        if (!this.verifiers.has(id)) this.verifiers.set(id, new Session())
        this.verifiers.get(id).consume(event)
      } else {
        if (event.type === 'session') {
          assert.equal(event.sessionId, this.id)
          assert.ok(!this.open)
          this.open = true
        }
        if (event.type === 'final') {
          assert.ok(this.open && !this.final)
          this.final = true
        }
        this.root.consume(event)
      }
    } catch (error) {
      this.invalid = true
      throw error
    }
  }

  account(costs) {
    const root = { ...this.root.summary(), sessionId: this.id, invalid: this.invalid, final: this.final }
    const known = [root.knownTokens]
    const exact = [root.totalTokens]
    const pending = new Map()
    let unmeteredAttempts = root.unmeteredAttempts
    for (const [id, verifier] of this.verifiers) {
      const session = verifier.summary()
      pending.set(id, session)
      unmeteredAttempts += session.unmeteredAttempts
    }
    const events = new Map()
    let builders = 0
    const notices = []
    for (const cost of costs) {
      for (const e of cost.events) {
        if (e.replay) continue
        const key = JSON.stringify([e.runId, e.stage, e.eventId])
        if (events.has(key)) {
          assert.deepEqual(e, events.get(key))
          continue
        }
        events.set(key, e)
        let { total, known: lower } = usage(e)
        if (e.stage === 'notification') {
          notices.push(lower)
          continue
        }
        if (['evidence', 'review'].includes(e.stage) && lower === null) continue
        if (['builder', 'retry'].includes(e.stage)) builders++
        if (e.stage === 'verifier') {
          const session = pending.get(e.eventId)
          pending.delete(e.eventId)
          lower = max(lower, session?.knownTokens ?? null)
          if (!session?.model || total !== session.totalTokens) total = null
        }
        known.push(lower)
        exact.push(total)
      }
    }
    for (const session of pending.values()) known.push(session.knownTokens)
    const notificationTokensInRoot = sum(notices)
    known[0] = max(known[0], notificationTokensInRoot)
    const measured = builders && this.open && this.final && root.model && !this.invalid && !pending.size &&
      known[0] === root.totalTokens ? complete(exact) : null
    const tokens = unmeteredAttempts ? null : measured
    return { root, tokens, knownTokens: sum(known), unmeteredAttempts, meteringComplete: tokens !== null,
      missingTelemetry: measured === null, notificationTokensInRoot, pendingVerifiers: pending.size }
  }
}
