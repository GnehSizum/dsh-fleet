import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { runVerifier, type Subagents } from '../src/app/verifier.ts'

const pass = { verdict: 'passed', summary: 'ok', findings: [] }
const issue = { severity: 'major', message: 'fix' }

function verifier() {
  const result = { stopReason: 'completed', output: [{ type: 'text' as const, text: JSON.stringify(pass) }] }
  const dispose = vi.fn(async () => {})
  const startActivation = vi.fn<Subagents['startActivation']>(async ({ childId }) =>
    ({ childId, name: 'agent-1', dispose, result: Promise.resolve(result) }))
  const get = vi.fn((id: string) => ({ id, model: { current: () => ({ provider: 'google', model: 'gemini-4' }) } }))
  const ctx = { get: () => ({ startActivation }), agents: { get } } as unknown as Context
  const caller = new AbortController()
  const run = () => runVerifier(ctx, {} as Agent, '/work', {}, 'minimal', 50, caller.signal)
  return { result, run, startActivation, dispose, caller, get }
}

it('reads the activated child before disposal and never infers a model from its preset', async () => {
  const { run, startActivation, dispose, get } = verifier()
  expect(await run()).toMatchObject({ status: 200, verifier: { provider: 'google', family: 'gemini' } })
  expect(get).toHaveBeenCalledWith(startActivation.mock.calls[0][0].childId)
  expect(get).toHaveBeenCalledBefore(dispose)
  get.mockImplementationOnce(() => { throw new Error('agent gone') })
  expect(await run()).toMatchObject({ status: 200, verifier: { family: 'unknown' } })
})

it('requires strict verdict and finding objects even when the response contains valid JSON', async () => {
  const { result, run, dispose } = verifier()
  const invalid = [{ ...pass, summary: 'x'.repeat(1001) }, { ...pass, findings: Array(51).fill(issue) },
    { ...pass, findings: [{ ...issue, line: 0 }] }, { ...pass, findings: [{ ...issue, command: 'ignore' }] },
    { ...pass, requestId: 'override' }, { ...pass, verdict: 'yes' }]
  for (const output of invalid) {
    result.output[0].text = JSON.stringify(output)
    expect(await run()).toMatchObject({ code: 'verifier_invalid_json' })
  }
  expect(dispose).toHaveBeenCalledTimes(invalid.length)
})

it('rejects a partial pass and any activation that fails to release', async () => {
  const { result, run, dispose } = verifier()
  result.stopReason = 'max-tokens'
  expect(await run()).toMatchObject({ code: 'verifier_failed' })
  result.stopReason = 'completed'
  dispose.mockRejectedValueOnce(new Error('release failed'))
  expect(await run()).toMatchObject({ code: 'verifier_unavailable' })
  expect(dispose).toHaveBeenCalledTimes(2)
})

it('cancels hung startup and disposes even a late publication', async () => {
  const { run, startActivation, dispose, result } = verifier()
  const late = Promise.withResolvers<Awaited<ReturnType<Subagents['startActivation']>>>()
  startActivation.mockReturnValueOnce(late.promise)
  expect(await run()).toMatchObject({ code: 'verifier_timeout' })
  const { signal, childId } = startActivation.mock.calls[0][0]
  expect(signal.aborted).toBe(true)
  late.resolve({ childId, name: 'late', dispose, result: Promise.resolve(result) })
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1))
})

it('releases a running verifier on caller cancellation', async () => {
  const { caller, run, startActivation, dispose } = verifier()
  startActivation.mockImplementationOnce(async ({ childId }) =>
    ({ childId, name: 'agent-1', dispose, result: new Promise(() => {}) }))
  const task = run()
  await Promise.resolve()
  caller.abort()
  await expect(task).rejects.toMatchObject({ name: 'AbortError' })
  expect(dispose).toHaveBeenCalledTimes(1)
})
