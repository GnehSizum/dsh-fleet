import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { Scheduler } from '../src/app/scheduler.ts'
import { executionHostId, probeProcess, processIdentity } from '../src/executors/process.ts'
import { TicketStore } from '../src/store/db.ts'
import type { AgentAdapter, RunHandle, StartSpec } from '../src/executors/adapter.ts'
import { tempDir } from './support.ts'

async function crashHost(dir: string, phase?: 'before' | 'after' | 'answer') {
  // Type stripping alone rejects TypeScript parameter properties.
  const child = spawn(process.execPath, [
    ...(process.allowedNodeEnvironmentFlags.has('--experimental-transform-types')
      ? ['--experimental-transform-types']
      : ['--import', new URL('./support/register-ts.mjs', import.meta.url).href]),
    join(import.meta.dirname, 'support', 'crash-child.ts'), dir, ...(phase ? [phase] : []),
  ])
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text })
  const [code, signal] = await once(child, 'close')
  expect([code, signal], stderr).toEqual([null, 'SIGKILL'])
}

const defaults = new Map([['codex', { sandbox: 'workspace-write', timeoutMs: 60_000 }]] as const)

it('recovers a killed run and continues it through adapter.resume', async () => {
  const dir = await tempDir('crash')
  await crashHost(dir)

  const store = new TicketStore(join(dir, 'fleet.sqlite'))
  try {
    expect(store.getTicket('crash-ticket')?.state).toBe('running')
    expect(store.getTicket('crash-ticket')?.externalId).toBe('thread-crash')

    const resumed: string[] = []
    const adapter: AgentAdapter = {
      kind: 'codex',
      probe: probeProcess,
      async start(): Promise<RunHandle> { throw new Error('start should not run') },
      async resume(_spec: StartSpec, externalId: string): Promise<RunHandle> {
        resumed.push(externalId)
        return { externalId, done: Promise.resolve({ ok: true, finalText: '{}', report: { state: 'ready', summary: 'resumed' } }), cancel: async () => {} }
      },
    }
    const scheduler = new Scheduler(store, new Map([['codex', adapter]]), {
      maxConcurrent: 1,
      defaults,
    })
    expect(await scheduler.recover(new AbortController().signal)).toBe(1)
    expect(store.getTicket('crash-ticket')?.state).toBe('queued')
    expect(await scheduler.enqueue(store.getTicket('crash-ticket')!)).toMatchObject({ ok: true, report: { state: 'ready' } })
    expect(resumed).toEqual(['thread-crash'])
    expect(store.getTicket('crash-ticket')).toMatchObject({ state: 'ready', generation: 2 })
    expect(await scheduler.recover(new AbortController().signal)).toBe(0)
    await scheduler.close()
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

it('blocks a live CLI and unverified identities, and releases exited and reused PIDs', async () => {
  const dir = await tempDir('recovery-identities')
  const path = join(dir, 'fleet.sqlite')
  const alive = spawn('sleep', ['30'])
  const aliveClosed = once(alive, 'close')
  const exited = spawn('sleep', ['30'])
  const exitedClosed = once(exited, 'close')
  let store = new TicketStore(path)
  try {
    const liveIdentity = processIdentity(alive.pid)!
    const exitedIdentity = processIdentity(exited.pid)!
    expect(liveIdentity).toBeDefined()
    expect(exitedIdentity).toBeDefined()
    exited.kill()
    await exitedClosed

    const cases = [
      { id: 'alive', identity: liveIdentity, state: 'blocked', outcome: 'alive' },
      { id: 'gone', identity: exitedIdentity, state: 'queued', outcome: 'recovered' },
      { id: 'reused', identity: { ...liveIdentity, pidStart: String(BigInt(liveIdentity.pidStart) + 1n) },
        state: 'queued', outcome: 'recovered' },
      { id: 'missing', identity: undefined, state: 'blocked', outcome: 'unknown' },
      { id: 'foreign', identity: liveIdentity, state: 'blocked', outcome: 'unknown' },
    ] as const
    for (const { id, identity } of cases) {
      const ticket = store.createTicket({ id, kind: 'codex', repo: dir, cwd: join(dir, id), branch: id, title: id, brief: id })
      const runId = store.beginRun(ticket, id === 'foreign' ? 'foreign-host' : executionHostId)!
      if (identity) expect(store.updateRun(runId, identity)).toBe(true)
    }
    store.close()
    store = new TicketStore(path)
    const adapter = { kind: 'codex', probe: probeProcess, start: vi.fn() } as const
    const first = new Scheduler(store, new Map([['codex', adapter]]), { maxConcurrent: 1, defaults })
    const signal = new AbortController().signal
    expect(await first.recover(signal)).toBe(cases.length)
    await first.close()
    store.close()
    store = new TicketStore(path)
    const scheduler = new Scheduler(store, new Map([['codex', adapter]]), { maxConcurrent: 1, defaults })
    expect(await scheduler.recover(signal)).toBe(3)
    expect(store.getSetting('fleet.host')).toBe(executionHostId)
    for (const { id, state, outcome } of cases) {
      const ticket = store.getTicket(id)!
      expect(ticket.state, id).toBe(state)
      expect(store.getRun(ticket.currentRunId!)?.outcome, id).toBe(outcome)
    }
    expect(store.latestReport('alive')?.summary).toContain(`pid ${alive.pid}`)
    expect(store.latestReport('missing')?.summary).toContain('待核查')
    const contender = store.createTicket({ id: 'contender', kind: 'codex', repo: dir, cwd: join(dir, 'alive'),
      branch: 'alive', title: 'Contender', brief: 'Contender' })
    expect(await scheduler.enqueue(contender)).toMatchObject({ report: { state: 'blocked' } })
    expect(alive.exitCode).toBeNull()
    expect(alive.signalCode).toBeNull()
    const oldRunId = store.getTicket('alive')!.currentRunId!
    alive.kill()
    await aliveClosed
    expect(await scheduler.recover(signal)).toBe(3)
    expect(store.getTicket('alive')).toMatchObject({ state: 'queued', generation: 2, currentRunId: undefined })
    expect(store.getRun(oldRunId)).toMatchObject({ outcome: 'recovered', finishedAt: expect.any(Number) })
    expect(await scheduler.recover(signal)).toBe(2)
    expect(store.listAudit('alive', 10).filter(({ action }) => action === 'recovered')).toHaveLength(1)
    expect(adapter.start).not.toHaveBeenCalled()
    await scheduler.close()
  } finally {
    alive.kill()
    exited.kill()
    await Promise.all([aliveClosed, exitedClosed])
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each(['before', 'after'] as const)('preserves one current binding when the host dies %s handoff', async (phase) => {
  const dir = await tempDir('handoff-crash')
  const path = join(dir, 'fleet.sqlite')
  let store = new TicketStore(path)
  try {
    const ticket = store.createTicket({ id: 'handoff', kind: 'codex', repo: dir, cwd: dir,
      branch: 'handoff', title: 'Handoff', brief: 'Handoff' })
    store.appendReport(ticket.id, { state: 'progress', summary: 'Original report' })
    const oldRunId = store.beginRun(ticket, executionHostId)!
    store.close()

    await crashHost(dir, phase)
    store = new TicketStore(path)
    let current = store.getTicket(ticket.id)!
    if (phase === 'before') {
      expect(current).toMatchObject({ generation: 1, state: 'running', currentRunId: oldRunId })
      expect(store.getRun(oldRunId)?.finishedAt).toBeNull()
      // Simulate an error after the ticket change and old-run close, before the new binding commits.
      const db = new DatabaseSync(path)
      try {
        db.exec(`CREATE TRIGGER interrupt_handoff BEFORE INSERT ON runs WHEN NEW.kind = 'agy'
          BEGIN SELECT RAISE(ABORT, 'interrupted handoff'); END;`)
        expect(() => store.handoffRun(oldRunId, executionHostId, { from: 'codex', to: 'agy', code: 'provider_unavailable' }))
          .toThrow('interrupted handoff')
        expect(store.getTicket(ticket.id)).toEqual(current)
        expect(store.getRun(oldRunId)?.finishedAt).toBeNull()
        db.exec('DROP TRIGGER interrupt_handoff')
      } finally {
        db.close()
      }
      expect(store.recoverRun(oldRunId, 'gone')).toBe(true)
      current = store.getTicket(ticket.id)!
    } else {
      expect(current).toMatchObject({ generation: 2, state: 'queued', kind: 'agy' })
      expect(store.getRun(oldRunId)?.outcome).toBe('fallback')
      expect(store.getRun(current.currentRunId!)?.startedAt).toBeNull()
    }
    const next = store.beginRun(current, executionHostId)!
    expect(next).not.toEqual(oldRunId)
    if (phase === 'after') expect(next).toBe(current.currentRunId)
    expect(store.beginRun(current, executionHostId)).toBeUndefined()
    expect(store.isRunCurrent(oldRunId)).toBe(false)
    expect(store.isRunCurrent(next)).toBe(true)
    expect(store.finishRun(oldRunId, 'ready', { state: 'ready', summary: 'Stale' }, 'Stale')).toBe(false)
    expect(store.latestReport(ticket.id)?.summary).toBe('Original report')
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)

it('rolls back a partial answer and recovers exactly one queued generation after a host crash', async () => {
  const dir = await tempDir('answer-crash')
  const path = join(dir, 'fleet.sqlite')
  const id = 'answer-crash'
  try {
    const first = new TicketStore(path)
    let attentionId: string
    try {
      const ticket = first.createTicket({ id, kind: 'codex', repo: dir, cwd: dir, branch: id, title: id, brief: id })
      const runId = first.beginRun(ticket, executionHostId)!
      const report = { state: 'blocked', summary: 'Waiting', question: { text: 'Proceed?' } } as const
      expect(first.finishRun(runId, 'blocked', report, 'Waiting')).toBe(true)
      attentionId = first.pendingAttention(id)!.attentionId
      const db = new DatabaseSync(path)
      try {
        // Fail the queue update after the answer row has been consumed in the same transaction.
        db.exec(`CREATE TRIGGER interrupt_answer BEFORE UPDATE OF generation ON tickets
          WHEN NEW.id = 'answer-crash' BEGIN SELECT RAISE(ABORT, 'interrupted answer'); END;`)
        expect(() => first.answer(id, { attentionId, requestId: 'crash-request', answer: 'Yes' })).toThrow('interrupted answer')
        expect(first.pendingAttention(id)?.attentionId).toBe(attentionId)
        expect(first.listTickets({ state: 'queued' })).toEqual([])
        expect(first.listAudit(id, 10).some(({ action }) => action === 'answer')).toBe(false)
        db.exec('DROP TRIGGER interrupt_answer')
      } finally {
        db.close()
      }
    } finally {
      first.close()
    }

    await crashHost(dir, 'answer')
    const restarted = new TicketStore(path)
    try {
      const queued = restarted.listTickets({ state: 'queued' })
      expect(queued).toMatchObject([{ id, generation: 2, currentRunId: undefined }])
      expect(restarted.pendingAttention(id)).toBeUndefined()
      const request = { attentionId, requestId: 'crash-request', answer: 'Yes' }
      const accepted = { status: 200, result: { ticketId: id, attentionId, requestId: request.requestId, generation: 2 } }
      expect(restarted.answer(id, request)).toEqual(accepted)
      const runId = restarted.beginRun(queued[0], executionHostId)!
      expect(restarted.beginRun(queued[0], executionHostId)).toBeUndefined()
      expect(restarted.getRun(runId)?.generation).toBe(2)
      expect(restarted.answerForRun(runId)).toEqual({ question: 'Proceed?', answer: 'Yes' })
      expect(restarted.answer(id, request)).toEqual(accepted)
      expect(restarted.listTickets({ state: 'queued' })).toEqual([])
      expect(restarted.listAudit(id, 10).filter(({ action }) => action === 'answer')).toHaveLength(1)
    } finally {
      restarted.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)
