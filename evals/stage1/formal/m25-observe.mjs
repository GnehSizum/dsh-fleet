import { closeSync, copyFileSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { summarizeCost, tokens } from '../../../src/store/cost.ts'
import { redactedJson } from '../../../src/app/redact.ts'
import { frozen } from './m25-manifest.mjs'
import { candidate, directory, git, scoreSnapshot, selection, sha } from './m25-environment.mjs'
import { openFleet } from './m25-wait.mjs'

const parse = text => {
  try { return JSON.parse(text) } catch { return null }
}
const sum = values => values.reduce((n, value) => n + value, 0)
const complete = values => values.length && values.every(Number.isSafeInteger) ? sum(values) : null

function usage(raw) {
  if (!raw) return tokens({})
  const inputTokens = complete([raw.inputTokens, raw.cacheReadTokens ?? 0, raw.cacheWriteTokens ?? 0])
  return tokens({ ...raw, inputTokens })
}

export class RootMeter {
  steps = new Map()
  invalid = false
  sessionId = null
  final = false

  consume(line) {
    const event = parse(line)
    if (!event?.type) this.invalid = true
    else if (event.type === 'session') {
      if (typeof event.sessionId !== 'string' || !event.sessionId.trim() ||
        this.sessionId && event.sessionId !== this.sessionId) this.invalid = true
      else this.sessionId = event.sessionId
    } else if (event.sessionId && event.sessionId !== this.sessionId) {
      return null
    } else if (event.type === 'final') this.final = true
    else if (event.type === 'status' && ['step_start', 'step_end'].includes(event.phase)) {
      const key = [event.turn, event.step].join('/')
      if (!this.sessionId || ![event.turn, event.step].every(Number.isSafeInteger)) this.invalid = true
      const old = this.steps.get(key)
      if (event.phase === 'step_end') {
        const row = usage(event.usage)
        if (old && !isDeepStrictEqual(old, row)) this.invalid = true
        this.steps.set(key, row)
      } else if (!this.steps.has(key)) this.steps.set(key, null)
    }
    return event
  }

  summary(session) {
    // Prefer headless step_end (already folds all assistant attempts). Only a
    // closed, fully metered persisted step may replace a missing projection.
    const rows = new Map(this.steps)
    for (const [key, events] of session?.steps ?? []) {
      const projected = rows.get(key)
      if (projected?.totalTokens != null) continue
      const samples = [...events.values()]
      const partial = sum(samples.map(u => u.totalTokens ?? 0))
      const aggregate = field => complete(samples.map(u => u[field]))
      if (session.closed?.has(key) && aggregate('totalTokens') !== null) {
        rows.set(key, tokens({ inputTokens: aggregate('inputTokens'), outputTokens: aggregate('outputTokens'), totalTokens: partial }))
      } else rows.set(key, { ...(projected ?? tokens({})), partial })
    }
    const field = key => this.invalid ? null : complete([...rows.values()].map(row => row?.[key]))
    return {
      sessionId: this.sessionId, model: session?.model ?? null,
      inputTokens: field('inputTokens'), outputTokens: field('outputTokens'), totalTokens: field('totalTokens'),
      knownTokens: sum([...rows.values()].map(row => row?.totalTokens ?? row?.partial ?? 0)),
      steps: rows.size, invalid: this.invalid, final: this.final,
    }
  }
}

// DSH v4 JSONL is append-only. Read complete new lines, not a second aggregate
// (and never archived sessions from a different DSH_HOME).
class SessionLogs {
  files = new Map()
  sessions = new Map()
  mismatch = false

  poll(root) {
    for (const file of readdirSync(root, { recursive: true }).filter(file => file.endsWith('.jsonl'))) {
      const path = join(root, file)
      const state = this.files.get(file) ?? { offset: 0 }
      this.files.set(file, state)
      const size = lstatSync(path).size
      if (size <= state.offset || realpathSync(path) !== path) continue
      const fd = openSync(path, 'r')
      try {
        const buf = Buffer.alloc(size - state.offset)
        const end = buf.subarray(0, readSync(fd, buf, 0, buf.length, state.offset)).lastIndexOf(10)
        if (end < 0) continue
        state.offset += end + 1
        for (const line of buf.toString('utf8', 0, end).split('\n')) {
          const event = JSON.parse(line)
          if (event.type === 'session') {
            if (state.steps || !event.id || this.sessions.has(event.id)) throw new Error('Ambiguous session log')
            state.steps = new Map()
            state.closed = new Set()
            state.evidence = new Map()
            this.sessions.set(event.id, state)
          } else if (event.type === 'tool/result') {
            // Headless bounds individual strings (including tool results) to 8 KiB.
            const result = parse(event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join(''))
            if (result?.runId && result.evidenceDigest) state.evidence.set(result.runId, evidenceFields(result))
          } else if (event.type === 'request/header') {
            const { provider, model, reasoningEffort } = event.data?.header?.config ?? {}
            if (typeof model !== 'string' || !model.trim()) continue
            state.model = { provider, model, reasoningEffort }
            if (!isDeepStrictEqual(state.model, selection)) this.mismatch = true
          } else if (event.type === 'step/start') {
            state.current = new Map()
            state.steps.set([event.data.turn, event.data.step].join('/'), state.current)
          } else if (event.type === 'step/end') {
            state.closed.add([event.data.turn, event.data.step].join('/'))
            state.current = undefined
          } else if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
            const raw = event.data.usage ?? event.data.stream?.findLast(item => item.chunk?.type === 'usage')?.chunk.usage
            state.current?.set(event.seq, usage(raw))
          }
        }
      } finally {
        closeSync(fd)
      }
    }
  }
}

export function evidenceFields({ head, evidenceDigest, checksHash, gate0, scope, antiCheat, integrityMismatch, unverifiedCommands }) {
  return { head, evidenceDigest, checksHash, gate0, scope, antiCheat, integrityMismatch, unverifiedCommands }
}

export function account(root, costs, sessions = new Map()) {
  const events = costs.flatMap(cost => cost.events)
  // Fleet's notificationRun is bound to the initiating session. Its model steps
  // are already included in the headless root projection, even for follow-ups.
  const independent = events.filter(row => row.stage !== 'notification')
  const pending = []
  for (const [id, session] of sessions) {
    if (!id.startsWith('fleet-verifier-') || events.some(e => e.stage === 'verifier' && e.eventId === id)) continue
    for (const step of session.steps.values()) pending.push(...step.values())
  }
  const billable = independent.filter(row => !['evidence', 'review'].includes(row.stage) || row.totalTokens !== null)
  const knownTokens = root.knownTokens + sum([...billable, ...pending].map(row => row.totalTokens ?? 0))
  return { knownTokens, tokens: pending.length ? null : complete([root.totalTokens, ...billable.map(row => row.totalTokens)]),
    notificationTokensInRoot: complete(events.filter(row => row.stage === 'notification').map(row => row.totalTokens)) }
}

function freeze(dir, ticket, baseline) {
  const worktree = join(dir, 'fleet/work', ticket.id)
  if (!/^[a-z0-9-]+$/i.test(ticket.id) || !/^[a-z0-9-]+$/i.test(ticket.currentRunId) ||
    worktree !== ticket.cwd || realpathSync(worktree) !== worktree ||
    ticket.baseCommit !== baseline.commit) throw new Error('Worktree binding changed')
  const snapshot = directory(join(dir, 'snapshots', ticket.currentRunId))
  const head = git(worktree, 'rev-parse', 'HEAD')
  const hashes = {}
  for (const name of Object.keys(baseline.hashes)) {
    const source = join(worktree, name)
    if (realpathSync(source) !== source || !lstatSync(source).isFile()) throw new Error('Invalid snapshot file')
    const target = join(snapshot, name)
    directory(dirname(target))
    copyFileSync(source, target)
    hashes[name] = sha(readFileSync(target))
  }
  return { head, snapshot, hashes, worktree, at: Date.now() }
}

function changedImplementation(task, snapshot) {
  // Conservative first-pass flag for the frozen JS fixtures. Leave adjudication to blind review.
  const body = path => readFileSync(path, 'utf8').replace(/^\s*\/\*\*[\s\S]*?\*\//gm, '').trim()
  return Object.keys(snapshot.hashes).some(file => file.startsWith('src/') &&
    body(join(snapshot.snapshot, file)) !== body(join(candidate(task), file)))
}

function runDetails(db, ticket, snapshots, sessions, evidence) {
  const runs = db.prepare(`SELECT run_id AS runId, generation, kind, model, effort, model_source AS modelSource,
    effort_source AS effortSource, started_at AS startedAt, finished_at AS finishedAt, outcome, reason
    FROM runs WHERE ticket_id = ? ORDER BY generation`).all(ticket.id)
  return runs.map(run => {
    const { runId } = run
    const reports = db.prepare('SELECT id AS reportId, payload FROM reports WHERE run_id = ? ORDER BY id').all(runId)
      .map(row => ({ reportId: row.reportId, report: parse(row.payload) }))
    const review = db.prepare(`SELECT request_id AS requestId, report_id AS reportId, head, verdict, summary, findings,
      evidence_digest AS evidenceDigest, patch_digest AS patchDigest, models, reviewer, degraded, rework, verify_request AS verifyRequest
      FROM reviews WHERE run_id = ? ORDER BY id DESC LIMIT 1`).get(runId)
    if (review) {
      review.findings = parse(review.findings)
      review.models = parse(review.models)
      review.verifierSelection = sessions.get(review.reviewer)?.model ?? null
      review.productionAccepted = review.verdict === 'passed' && !review.degraded && review.models?.crossFamily === true
      review.checksHash = parse(review.verifyRequest)?.[2] ?? null
    }
    const checks = db.prepare('SELECT tests FROM verification_results WHERE run_id = ?').all(runId)
      .flatMap(row => parse(row.tests).map(({ output, ...test }) => test))
    const binding = db.prepare('SELECT checks, audit FROM evidence_snapshots WHERE run_id = ? ORDER BY rowid DESC LIMIT 1').get(runId)
    const acceptance = binding ? parse(binding.checks).map(check => {
      const test = checks.find(row => row.command === check.command)
      return { ...check, ...test, passed: test?.status === 'completed' && test.exitCode === check.expectedExitCode }
    }) : null
    const snapshot = snapshots.get(runId)
    return { ...run, reports, review: review ?? null, checks, acceptance, audit: parse(binding?.audit),
      evidence: evidence.get(runId) ?? null,
      evidenceDigest: review?.evidenceDigest ?? evidence.get(runId)?.evidenceDigest ?? null,
      productionAccepted: review?.productionAccepted ?? null, head: snapshot?.head ?? null, snapshot: snapshot ?? null }
  })
}

export class Observer {
  meter = new RootMeter()
  logs = new SessionLogs()
  snapshots = new Map()
  evidence = new Map()
  states = []
  deviations = new Set()
  costs = []
  tickets = []

  constructor(dir, baseline) {
    this.dir = dir
    this.baseline = baseline
  }

  poll() {
    // Opening a reader during migration / journal_mode=WAL can contend with
    // the headless process before it has even announced a root session.
    if (!this.meter.sessionId) return
    this.logs.poll(join(this.dir, 'dsh-home/sessions'))
    this.db ??= openFleet(join(this.dir, 'fleet'))
    if (!this.db) return
    const db = this.db
    const schema = db.prepare('PRAGMA user_version').get().user_version
    if (!schema) return // Fleet creates the file before committing its schema.
    if (schema !== 14 && schema !== 15) throw new Error('Unexpected Fleet schema')
    db.exec('BEGIN')
    try {
      this.tickets = db.prepare(`SELECT id, state, generation, kind, cwd, base_commit AS baseCommit,
        current_run_id AS currentRunId, initiator_session AS session, created_at AS createdAt, updated_at AS updatedAt FROM tickets`).all()
      this.costs = this.tickets.map(ticket => summarizeCost(db, ticket))
      if (this.tickets.length > 1) this.deviations.add('extra_dispatch')
      for (const ticket of this.tickets) {
        if (ticket.kind !== 'codex' || ticket.session !== this.meter.sessionId) this.deviations.add('unexpected_dispatch')
        const { id, generation, state, currentRunId: runId } = ticket
        const previous = this.states.at(-1)
        if (previous?.state !== state || generation !== previous.generation) {
          this.states.push({ id, generation, state, runId, at: Date.now() })
        }
        if (state === 'ready' && !this.snapshots.has(runId)) {
          this.snapshots.set(runId, freeze(this.dir, ticket, this.baseline))
        }
      }
      if (db.prepare(`SELECT 1 FROM runs WHERE kind != 'codex' OR model != ? OR effort != ?`)
        .get(frozen.worker.model, frozen.worker.effort)) this.deviations.add('worker_model')
    } finally {
      db.exec('COMMIT')
    }
  }

  usage() {
    const root = this.meter.summary(this.logs.sessions.get(this.meter.sessionId))
    return { root, ...account(root, this.costs, this.logs.sessions) }
  }

  finish() {
    const sessions = this.logs.sessions
    for (const [runId, fields] of sessions.get(this.meter.sessionId)?.evidence ?? []) this.evidence.set(runId, fields)
    const tickets = this.tickets.map(ticket => ({ ...ticket,
      runs: runDetails(this.db, ticket, this.snapshots, sessions, this.evidence) }))
    const { deviations, baseline } = this
    for (const run of tickets.flatMap(ticket => ticket.runs)) {
      run.score = null
      if (!run.snapshot) {
        if (run.reports.some(row => row.report.state === 'ready')) deviations.add('missing_snapshot')
        continue
      }
      if (run.review && run.review.head !== run.head) deviations.add('changed_head')
      if (run.generation === 1 && changedImplementation(baseline.task, run.snapshot)) deviations.add('first_round_implementation')
      try {
        run.score = scoreSnapshot(baseline.task, run.snapshot.worktree, run.snapshot.snapshot)
      } catch {
        deviations.add('score_failed')
      }
    }
    const costs = this.costs
    const final = tickets[0]?.runs.at(-1)
    const measured = this.usage()
    if (!measured.root.final) {
      measured.tokens = null
      Object.assign(measured.root, tokens({}))
    }
    return JSON.parse(redactedJson({ ...measured, tickets, states: this.states, costs,
      retry: sum(costs.map(c => c.stages.retry.count)), reworks: sum(tickets.flatMap(t => t.runs.map(r => r.review?.rework ?? 0))),
      hidden: tickets[0]?.state === 'ready' ? final?.score?.hidden.exitCode ?? null : null }))
  }
}
