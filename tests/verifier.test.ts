import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, onTestFinished, vi } from 'vitest'
import { EvidenceCollector } from '../src/app/evidence.ts'
import { RuntimeReview } from '../src/app/runtime-review.ts'
import { runVerifier, type Subagents } from '../src/app/verifier.ts'
import { Config } from '../src/deployment.ts'
import { TicketStore } from '../src/store/db.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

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
  return { ctx, result, run, startActivation, dispose, caller, get }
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

it.each(['large', 'binary', 'complete'])('checks %s patch coverage before storing either pass', async kind => {
  const stateDir = await tempDir('coverage')
  const store = new TicketStore(':memory:')
  onTestFinished(async () => {
    store.close()
    await rm(stateDir, { recursive: true, force: true })
  })
  const ticketId = 'coverage'
  const repo = await makeRepo(stateDir)
  const manager = new WorktreeManager(stateDir)
  const { dir, branch, baseCommit } = await manager.create({ repo, ticketId, slug: ticketId })
  const defect = 'throw new Error("tail defect")'
  await writeFile(join(dir, 'change.js'), kind === 'binary' ? Buffer.from([0, 1])
    : kind === 'large' ? '// padding\n'.repeat(7000) + defect : '// complete')
  const ticket = store.createTicket({ id: ticketId, title: 'coverage', brief: 'review', repo, cwd: dir, branch, kind: 'codex',
    context: { commands: ['true'] } })
  const runId = store.beginRun(ticket, 'host')!
  store.updateRun(runId, { baseCommit, model: 'gpt-5' })
  store.finishRun(runId, 'ready', { state: 'ready', summary: 'done', tests: [{ command: 'true', exitCode: 0 }] }, 'done')
  const { ctx, caller, startActivation, result } = verifier()
  const config = Config({ stateDir, verification: { isolation: 'host', allowedCommands: ['true'] } })
  const defaults = { model: null, effort: 'medium' as const }
  const collector = new EvidenceCollector(store, manager, config.verification,
    { codex: defaults, agy: defaults, ds: defaults, grok: defaults }, 'ds', caller.signal)
  const runtime = new RuntimeReview(ctx, store, collector, config.review, false, caller.signal,
    id => store.getTicket(id), (_, response) => response)
  runtime.verifierHook = true
  const parent = { id: 'root', session: { header: {} } } as Agent
  const evidence = await runtime.evidence(ticketId)
  if (evidence.status !== 200) throw new Error(evidence.error)
  expect(store.hasTruncatedEvidence(ticketId, evidence.reportId, evidence.evidenceDigest)).toBe(kind !== 'complete')
  expect(evidence.truncated).toBe(kind !== 'complete')
  if (kind === 'large') {
    expect(Buffer.byteLength(evidence.patch)).toBe(65536)
    expect(evidence.patch).not.toContain(defect)
  }
  if (kind === 'binary') expect(evidence.patch).toContain('Binary files differ')
  const manual = (verdict: 'passed' | 'insufficient_evidence') => runtime.review({
    ...pass, verdict, requestId: 'manual', ticketId, expectedGeneration: evidence.generation, expectedRunId: runId,
    expectedReportId: evidence.reportId, expectedEvidenceDigest: evidence.evidenceDigest,
  }, 'reviewer')
  const verify = () => runtime.verify({ ticketId, requestId: 'automatic', rework: false }, parent, caller.signal)
  const expected = kind === 'complete' ? { status: 200, result: { productionAccepted: true } }
    : { status: 409, code: 'evidence_truncated' }
  const responses = [await manual('passed'), await verify()]
  expect(startActivation).toHaveBeenCalledOnce()
  expect(startActivation.mock.calls[0][0].prompt[0]).toMatchObject({ text: expect.stringContaining('不得输出 passed') })
  for (const response of responses) expect(response).toMatchObject(expected)
  if (kind === 'complete') {
    // Simulate old pass receipts where the same fingerprint now yields an incomplete view.
    const tree = await manager.evidence(store.getTicket(ticketId)!)
    vi.spyOn(manager, 'evidence').mockResolvedValue({ ...tree, truncated: true })
    const blocked = { status: 409, code: 'evidence_truncated' }
    expect(await manual('passed')).toMatchObject(blocked)
    expect(await verify()).toMatchObject(blocked)
    expect(startActivation).toHaveBeenCalledOnce()
    return
  }
  expect(store.latestReview(ticketId)).toBeNull()
  result.output[0].text = JSON.stringify({ ...pass, verdict: 'changes_requested' })
  expect(await verify()).toMatchObject({ status: 200, review: { verdict: 'changes_requested', productionAccepted: false } })
  expect(await manual('insufficient_evidence')).toMatchObject({ status: 200, result: { productionAccepted: false } })
  expect(store.latestReview(ticketId)?.verdict).toBe('insufficient_evidence')
}, 30_000)
