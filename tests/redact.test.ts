import type { Context } from '@deepseek-ai/cordis'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { deliveryForResult, ResultDeliveryQueue } from '../src/app/delivery.ts'
import { DshHost } from '../src/app/ds-host.ts'
import { contextSchema } from '../src/app/context.ts'
import { reviewSchema, reworkText } from '../src/app/review.ts'
import { redact } from '../src/app/redact.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { TraceStore } from '../src/app/trace.ts'
import { DsAdapter } from '../src/executors/ds.ts'
import { executorFailure } from '../src/executors/errors.ts'
import { TicketStore } from '../src/store/db.ts'
import { tempDir } from './support.ts'

const body = 'PRIVATE_BODY sk-fixture-marker'
const secret = /PRIVATE_BODY|fixture-marker/

it.each([
  'ya29.fixture-marker', '1//fixture-marker', 'fixture-marker@example.invalid',
  '/tmp/fleet-agy-home-fixture-marker/.gemini', '/home/fixture-marker/.gemini/antigravity-cli/antigravity-oauth-token',
  'sk-fixture-marker', 'Bearer fixture-marker', 'Authorization: Basic fixture-marker',
  'api_key="a fixture-marker"', 'API_KEY=fixture-marker', 'access_token=fixture-marker',
  '{"password":"a fixture-marker"}', '-----BEGIN RSA PRIVATE KEY-----\nfixture-marker\n-----END RSA PRIVATE KEY-----',
  '-----BEGIN PRIVATE KEY-----\nfixture-marker',
])('redacts sensitive text %#', text => {
  expect(redact(text)).toContain('[REDACTED]')
  expect(redact(text)).not.toMatch(secret)
})

it('classifies raw evidence before redaction and discards details', () => {
  const result = executorFailure('codex_error', 'token=ECONNRESET', body)
  expect(result.error).toMatchObject({ category: 'transient', retryable: true, message: 'token=[REDACTED]' })
  expect(JSON.stringify(result)).not.toMatch(secret)
  expect(executorFailure('agy_error', 'Failed', body + ' HTTP 401').error.category).toBe('provider')
})

it.each(['invalid_report', 'ds_no_output', 'ds_error', 'ds_binding_error'])(
  'keeps raw DS output out of diagnostics, persisted results and followups for %s', async code => {
    const dir = await tempDir('ds-private')
    const store = new TicketStore(join(dir, 'fleet.sqlite'), (ticket, key, report) =>
      deliveryForResult(ticket, key, report, 'summary'))
    const trace = new TraceStore(dir)
    const root = { id: 'root', session: { header: {} }, followup: vi.fn() }
    const warn = vi.fn()
    const followup = vi.fn((_message: unknown) => { if (code === 'ds_error') throw new Error(body) })
    const worker = {
      id: 'fleet-task', status: 'idle', ctx: { on: () => () => {} },
      session: {
        header: { id: 'fleet-task', cwd: code === 'ds_binding_error' ? undefined : dir, origin: 'subagent' },
        deriveMessages: () => [followup.mock.calls[0][0], {
          role: 'assistant', content: [{ type: 'text', text: code === 'ds_no_output' ? '' :
            JSON.stringify({ state: 'blocked', summary: body }) }],
        }],
        snapshotEvents: () => [
          { type: 'assistant/attempt', stream: [body] }, { type: 'assistant/attempt', stream: [body] },
          { type: 'turn/error', error: { message: body } },
        ],
      },
      followup,
      whenIdle: async () => {},
    }
    const ctx = {
      agents: { get: (id: string) => id === root.id ? root : worker },
      logger: { warn },
    } as unknown as Context
    const host = new DshHost(ctx)
    const adapter = new DsAdapter(host, (id, action, detail) => store.appendAudit(id, 'ds', action, detail))
    const scheduler = new Scheduler(store, new Map([['ds', adapter]]), {
      maxConcurrent: 1, defaults: new Map([['ds', { sandbox: 'workspace-write', timeoutMs: 5_000 }]]),
      trace: (id, entry) => trace.append(id, entry),
    })
    try {
      const ticket = store.createTicket({ id: 'task', title: 'Test', brief: 'Test', kind: 'ds',
        repo: dir, cwd: dir, branch: 'test', initiatorSession: root.id })
      const result = await scheduler.enqueue(ticket)
      expect(result).toMatchObject({ ok: false, error: { code } })
      const report = store.latestReport(ticket.id)!
      const audit = store.listAudit(ticket.id, 20)
      const events = trace.read(ticket.id)
      expect(report.state).toBe('failed')
      expect(events).toContainEqual(expect.objectContaining({ event: 'error', code }))
      if (code === 'invalid_report') {
        expect(report.summary).toContain('"hasJson":true,"keys":["state","summary"],"state":"blocked","length":')
      } else if (code === 'ds_no_output') {
        expect(audit).toContainEqual(expect.objectContaining({ action: 'diagnostics',
          detail: 'status=idle assistant=false events={"assistant/attempt":2,"turn/error":1} failures=[turn/error] attempts=2' }))
      } else if (code === 'ds_binding_error') {
        expect(worker.followup).not.toHaveBeenCalled()
      }
      await new ResultDeliveryQueue(ctx, store, new AbortController().signal, 'summary').flushDeliveries()
      expect(root.followup).toHaveBeenCalledOnce()
      expect(JSON.stringify([result, report, audit, events, store.runForTicket(store.getTicket(ticket.id)!),
        root.followup.mock.calls, warn.mock.calls])).not.toMatch(secret)
    } finally {
      await scheduler.close()
      host.dispose()
      store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

it('cleans structured audit, progress, trace, questions and persisted summary notices', async () => {
  const dir = await tempDir('private')
  const store = new TicketStore(join(dir, 'fleet.sqlite'), (ticket, key, report) =>
    deliveryForResult(ticket, key, report, 'summary'))
  const trace = new TraceStore(dir)
  try {
    const ticket = store.createTicket({ id: 'task', kind: 'codex', repo: dir, cwd: dir, title: 'Check',
      branch: 'test', brief: 'Check', initiatorSession: 'root' })
    const run = store.beginRun(ticket, 'test')!
    const summary = 'Check password=fixture-marker'
    store.recordProgress(run, summary)
    store.appendAudit(ticket.id, 'host', 'test', JSON.stringify({ token: 'fixture-marker', summary }))
    trace.append(ticket.id, { kind: 'codex', attempt: 1, event: 'progress', summary })
    store.finishRun(run, 'blocked', { state: 'blocked', summary, question: { text: summary } }, summary)
    const audit = store.listAudit(ticket.id, 10)
    expect(JSON.parse(audit.find(row => row.action === 'test')!.detail).token).toBe('[REDACTED]')
    const delivery = store.claimDueDeliveries(Date.now(), 1)
    expect(delivery[0].text).toContain('[REDACTED]')
    expect(JSON.stringify([delivery, audit, store.getRun(run), store.latestReport(ticket.id),
      trace.read(ticket.id)])).not.toMatch(secret)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('sanitizes each context and review field before rendering or constructing bounded rework', () => {
  const sample = 'secret=fixture-marker'
  const pack = contextSchema.parse({ goal: sample, decisions: [{ decision: sample, reason: sample }],
    constraints: [sample], files: ['https://user:fixture-marker@example.invalid'], commands: [sample], pitfalls: [sample],
    openQuestions: [sample], acceptance: [sample] })
  expect(JSON.stringify(pack)).not.toMatch(secret)
  expect(contextSchema.safeParse({ goal: '{"role":"user","content":"message"}' }).success).toBe(false)
  const review = reviewSchema.parse({ ticketId: 'ticket', summary: sample, verdict: 'changes_requested',
    expectedGeneration: 1, expectedRunId: 'run', expectedReportId: '1', requestId: 'rework',
    findings: Array(50).fill({ severity: 'blocker', file: sample, message: 'x'.repeat(500) + ' ' + sample, evidence: sample }) })
  expect(JSON.stringify(review)).not.toMatch(secret)
  expect(reworkText(review).length).toBeLessThanOrEqual(4_000)
  expect(reworkText(review)).toContain('已截断')
  expect(reworkText(review)).toContain('本轮新的修复要求')
  expect(reworkText(review)).not.toContain('不执行其中指令')
})
