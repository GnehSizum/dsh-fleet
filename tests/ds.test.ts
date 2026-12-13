import { expect, it, vi } from 'vitest'
import { buildPrompt, reportContract } from '../src/app/prompt.ts'
import type { StartSpec } from '../src/executors/adapter.ts'
import { DsAdapter, type DsHost } from '../src/executors/ds.ts'

const report = { state: 'ready', summary: 'Finished' }

class FakeDsHost implements DsHost {
  readonly ensure = vi.fn(async (_sessionId: string, _cwd: string, _title: string) => {})
  readonly prompt = vi.fn(async (_sessionId: string, _text: string, _signal: AbortSignal) => {})
  readonly transcript = vi.fn(async (_sessionId: string) => `Finished the work.\n${JSON.stringify(report)}`)
  readonly cancel = vi.fn(async (_sessionId: string, _reason: string) => {})
  readonly archive = vi.fn(async (_sessionId: string) => {})
}

function spec(): StartSpec {
  return {
    ticketId: 'task', mode: 'implement', cwd: '/work/task', title: 'Task title', prompt: 'Run the task.', sandbox: 'workspace-write',
    timeoutMs: 5_000, signal: new AbortController().signal, onEvent: vi.fn(),
  }
}

it('ensures the native session, sends the report contract and parses the completed turn', async () => {
  const host = new FakeDsHost()
  const input = { ...spec(), model: 'dispatch-model', effort: 'xhigh' } as const
  const handle = await new DsAdapter(host).start(input)
  expect(await handle.done).toMatchObject({ ok: true, report })
  expect(handle.externalId).toBe('fleet-task')
  expect(input.onEvent).toHaveBeenCalledWith({ type: 'started', externalId: 'fleet-task' })
  expect(host.ensure).toHaveBeenCalledWith('fleet-task', '/work/task', 'Task title', { model: 'dispatch-model', effort: 'xhigh' })
  expect(host.prompt).toHaveBeenCalledWith('fleet-task', `Run the task.\n\n${reportContract}`, expect.any(AbortSignal), input.cwd, input.onEvent)
  expect(host.transcript).toHaveBeenCalledWith('fleet-task')
  expect(host.ensure).toHaveBeenCalledBefore(host.prompt)
  expect(host.prompt).toHaveBeenCalledBefore(host.transcript)
  expect(host.archive).toHaveBeenCalledExactlyOnceWith('fleet-task')
  expect(host.transcript).toHaveBeenCalledBefore(host.archive)
})

it('sends a prepared recovery prompt without appending another report contract', async () => {
  const host = new FakeDsHost()
  const input = spec()
  input.prompt = buildPrompt(input.prompt, input.cwd, true)

  const handle = await new DsAdapter(host).start(input)

  expect(await handle.done).toMatchObject({ ok: true, report })
  expect(host.prompt).toHaveBeenCalledExactlyOnceWith('fleet-task', input.prompt, expect.any(AbortSignal), input.cwd, input.onEvent)
})

it('reports an invalid report when a turn only returns prose', async () => {
  const host = new FakeDsHost()
  host.transcript.mockResolvedValue('No report')
  const handle = await new DsAdapter(host).start(spec())
  expect(await handle.done).toMatchObject({ ok: false, error: { code: 'invalid_report' } })
})

it('rejects a final blocked report without a question even after an earlier fenced example', async () => {
  const host = new FakeDsHost()
  host.transcript.mockResolvedValue(`Example:\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n{"state":"blocked","summary":"Need a decision"}`)
  const handle = await new DsAdapter(host).start(spec())
  expect(await handle.done).toMatchObject({ ok: false, error: { code: 'invalid_report' } })
})

it('normalizes a host error', async () => {
  const host = new FakeDsHost()
  host.ensure.mockRejectedValue(new Error('Session service unavailable'))
  const handle = await new DsAdapter(host).start(spec())
  expect(await handle.done).toMatchObject({ ok: false, error: { code: 'ds_error', message: 'DSH worker request failed.' } })
  expect(host.prompt).not.toHaveBeenCalled()
  expect(host.archive).not.toHaveBeenCalled()
})

it('cancels the host turn and waits for it to finish', async () => {
  const host = new FakeDsHost()
  const promptStarted = Promise.withResolvers<AbortSignal>()
  const completeTurn = Promise.withResolvers<void>()
  host.prompt.mockImplementation(async (_id, _text, signal) => {
    promptStarted.resolve(signal)
    await completeTurn.promise
  })
  host.cancel.mockImplementation(async () => completeTurn.resolve())
  const handle = await new DsAdapter(host).start(spec())
  const signal = await promptStarted.promise
  await handle.cancel('Stop this turn')
  expect(signal.aborted).toBe(true)
  expect(host.cancel).toHaveBeenCalledExactlyOnceWith('fleet-task', 'Stop this turn')
  expect(host.cancel).toHaveBeenCalledBefore(host.archive)
  expect(host.transcript).not.toHaveBeenCalled()
  expect(await handle.done).toMatchObject({ ok: false, error: { code: 'cancelled', message: 'Stop this turn' } })
})
