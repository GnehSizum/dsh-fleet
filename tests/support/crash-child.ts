import { join } from 'node:path'
import { Scheduler } from '../../src/app/scheduler.ts'
import { TicketStore } from '../../src/store/db.ts'
import { executionHostId, processIdentity } from '../../src/executors/process.ts'
import type { AgentAdapter, RunHandle, StartSpec } from '../../src/executors/adapter.ts'

const stateDir = process.argv[2]!
const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
const phase = process.argv[3]
if (phase === 'answer') {
  const attention = store.pendingAttention('answer-crash')!
  const result = store.answer('answer-crash', { attentionId: attention.attentionId, requestId: 'crash-request', answer: 'Yes' })
  if (result.status !== 200 || !result.queued) throw new Error('Answer did not commit')
  process.kill(process.pid, 'SIGKILL')
} else if (phase) {
  const ticket = store.getTicket('handoff')!
  if (phase === 'after') {
    if (!store.handoffRun(ticket.currentRunId!, executionHostId, { from: 'codex', to: 'agy', code: 'provider_unavailable' })) {
      throw new Error('Handoff did not commit')
    }
  }
  process.kill(process.pid, 'SIGKILL')
}

const adapter: AgentAdapter = {
  kind: 'codex',
  async start(spec: StartSpec): Promise<RunHandle> {
    const identity = processIdentity(process.pid)
    if (!identity) throw new Error('Could not read stand-in identity')
    spec.onEvent({ type: 'spawned', ...identity })
    spec.onEvent({ type: 'started', externalId: 'thread-crash' })
    return { externalId: 'thread-crash', done: new Promise(() => {}), cancel: async () => {} }
  },
}
const scheduler = new Scheduler(store, new Map([['codex', adapter]]), {
  maxConcurrent: 1,
  defaults: new Map([['codex', { sandbox: 'workspace-write', timeoutMs: 60_000 }]]),
})
store.createTicket({ id: 'crash-ticket', title: 'Crash', brief: 'work', kind: 'codex', repo: stateDir, cwd: stateDir, branch: 'fleet/crash' })
void scheduler.enqueue(store.getTicket('crash-ticket')!)
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 100)
