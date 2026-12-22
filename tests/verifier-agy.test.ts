import { closeSync } from 'node:fs'
import { chmod, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, onTestFinished, vi } from 'vitest'
import { cageArgs, openPrivateFile, spawnCagedAgy } from '../src/app/agy-cage.ts'
import { EvidenceCollector } from '../src/app/evidence.ts'
import { modelIdentity } from '../src/app/model-identity.ts'
import { RuntimeReview } from '../src/app/runtime-review.ts'
import { selectVerifier } from '../src/app/verifier.ts'
import { runAgyVerifier } from '../src/app/verifier-agy.ts'
import { Config } from '../src/deployment.ts'
import { TicketStore } from '../src/store/db.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

vi.mock('../src/app/agy-cage.ts', async original => ({
  ...await original<object>(), hasAgyCage: () => true, spawnCagedAgy: vi.fn(),
}))

const model = 'gemini-4-neon-high'
const builder = modelIdentity('gateway', 'gpt-5')

it('requires runtime enablement, a cage and private files', async () => {
  expect(selectVerifier('agy', builder)).toMatchObject({ status: 503 })
  expect(selectVerifier('agy', builder, true, () => false)).toMatchObject({ status: 503, code: 'verifier_unavailable' })
  expect(selectVerifier('auto', builder, true, () => false)).toMatchObject({ status: 503 })
  expect(selectVerifier('auto', builder, true)).toMatchObject({ backend: 'agy' })
  const args = cageArgs().join(' ')
  expect(args).toContain('--perms 0700 --tmpfs /tmp')
  expect(args).toContain('--perms 0700 --dir /tmp/home')
  expect(args).toContain('--ro-bind-fd 4 /agy --bind-fd 5 /tmp/home')
  expect(args).toContain('--ro-bind /lib64/')
  expect(args).toContain('--seccomp 3')
  expect(args).not.toMatch(/adc|--bind |dangerously| \/home\/|\.git|\/run\/|--ro-bind \/etc /)
  expect(args).not.toContain(process.cwd())
  const dir = await tempDir('private')
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'fixture')
  await writeFile(path, 'fixture', { mode: 0o600 })
  closeSync(openPrivateFile(path))
  await symlink(path, path + '-link')
  expect(() => openPrivateFile(path + '-link')).toThrow()
  await chmod(path, 0o644)
  expect(() => openPrivateFile(path)).toThrow()
})

function fake(mode: string) {
  const input = new PassThrough()
  const output = new PassThrough()
  const closed = Promise.withResolvers<{ code: number, stderr: string }>()
  const frames: any[] = []
  const emit = (frame: object) => output.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const sessionId = 'test'
  input.on('data', chunk => {
    const frame = JSON.parse(chunk.toString())
    frames.push(frame)
    const { id } = frame
    if (id === 1) emit({ id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' } } })
    if (id === 2) emit({ id, result: { sessionId, models: { currentModelId: mode === 'unknown-id' ? 'host' :
      mode === 'different' ? 'gemini-3' : mode === 'alias' ? 'models/' + model : model } } })
    if (id !== 3 || mode === 'hang') return
    if (mode === 'permission') emit({ id: 7, method: 'session/request_permission', params: { sessionId } })
    const verdict = ['changes_requested', 'insufficient_evidence'].includes(mode) ? mode : 'passed'
    const text = mode === 'invalid' ? 'invalid' : JSON.stringify({ verdict, summary: 'ok', findings: [] })
    const notify = (update: object, target = sessionId) => emit({ method: 'session/update', params: { sessionId: target, update } })
    notify({ sessionUpdate: 'available_commands_update', availableCommands: [] })
    notify({ sessionUpdate: 'usage_update', used: 10, size: 100 })
    notify({ sessionUpdate: 'session_info_update', title: 'fixture',
      ...(mode === 'metadata-drift' ? { modelId: 'gemini-2' } : {}) }, mode === 'cross-session' ? 'foreign' : sessionId)
    notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'scratch' } })
    if (['tool_call', 'tool_call_update', 'other'].includes(mode)) {
      notify({ sessionUpdate: mode, content: { type: 'text', text: 'ignored?' } })
    }
    if (mode === 'image') notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', text: '' } })
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    notify({ sessionUpdate: 'usage_update', used: 15, size: 100 })
    emit({ id, result: { stopReason: 'end_turn', usage: mode === 'missing' ? undefined :
      { inputTokens: 12, outputTokens: 3, model: mode === 'drift' ? 'gpt-5' : model } } })
    if (mode === 'late') emit({ method: 'tool_call' })
  })
  input.on('finish', () => closed.resolve({ code: mode === 'exit' ? 1 : 0, stderr: '' }))
  const signal = () => closed.resolve({ code: 1, stderr: '' })
  return { input, output, closed: closed.promise, signal, frames }
}

it('requires confirmation before sending evidence and preserves the observed ID', async () => {
  const signal = new AbortController().signal
  const run = (name: string, spawn: () => ReturnType<typeof fake>) =>
    runAgyVerifier({}, name, 2000, signal, vi.fn(), { observedModel: null }, spawn)
  const unavailable = vi.fn(() => { throw new Error('no credentials') })
  expect(await run('gemini-4-host', unavailable)).toMatchObject({ code: 'model_identity_unknown' })
  expect(unavailable).not.toHaveBeenCalled()
  expect(await run(model, unavailable)).toMatchObject({ code: 'verifier_unavailable' })
  const mismatch = fake('different')
  expect(await run(model, () => mismatch)).toMatchObject({ code: 'model_identity_unknown' })
  expect(mismatch.frames.map(frame => frame.method)).toEqual(['initialize', 'session/new'])
  expect(await run(model, () => fake('alias'))).toMatchObject({ status: 200, verifier: { model: 'models/' + model } })
})

it.each(['unknown-id', 'different', 'drift', 'permission', 'tool_call', 'tool_call_update', 'other', 'late',
  'metadata-drift', 'cross-session', 'image',
  'invalid', 'exit', 'hang', 'cancel', 'missing'])('handles %s without trusting a partial result', async mode => {
  const transport = fake(mode === 'cancel' ? 'hang' : mode)
  const controller = new AbortController()
  const observe = vi.fn()
  const result = runAgyVerifier({}, model, mode === 'hang' ? 20 : 2000, controller.signal, observe,
    { observedModel: null }, () => transport)
  if (mode === 'cancel') controller.abort()
  if (mode === 'missing') {
    expect(await result).toMatchObject({ status: 200 })
    expect(observe.mock.lastCall?.[2]).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null })
    expect(transport.frames[1].params).toEqual({ cwd: '/tmp/review', mcpServers: [] })
    return
  }
  expect(await result).toMatchObject({ code: ['unknown-id', 'different', 'drift', 'metadata-drift'].includes(mode) ? 'model_identity_unknown'
    : mode === 'hang' ? 'verifier_timeout' : mode === 'invalid' ? 'verifier_invalid_json' : 'verifier_failed' })
  if (mode === 'permission') expect(transport.frames.at(-1).result.outcome.outcome).toBe('cancelled')
})
it.each(['passed', 'changes_requested', 'insufficient_evidence', 'binary', 'same', 'unknown'])(
  'runs the shared review gates without DSH hooks for %s', async mode => {
    const stateDir = await tempDir('agy-review')
    onTestFinished(() => rm(stateDir, { recursive: true, force: true }))
    vi.mocked(spawnCagedAgy).mockReturnValueOnce(fake(mode))
    const store = new TicketStore(':memory:')
    onTestFinished(() => store.close())
    const manager = new WorktreeManager(stateDir)
    const repo = await makeRepo(stateDir)
    const ticketId = 'verify'
    const { dir, branch, baseCommit } = await manager.create({ repo, ticketId, slug: ticketId })
    await writeFile(join(dir, 'change.js'), mode === 'binary' ? Buffer.from([0, 1]) : '// change')
    const ticket = store.createTicket({ id: ticketId, title: 'verify', brief: 'test', repo, cwd: dir, branch,
      kind: 'ds', context: { commands: ['true'] } })
    const runId = store.beginRun(ticket, 'host')!
    store.updateRun(runId, { baseCommit, model: mode === 'same' ? 'gemini-4' : mode === 'unknown' ? 'route' : 'gpt-5' })
    store.finishRun(runId, 'ready', { state: 'ready', summary: 'done', tests: [{ command: 'true', exitCode: 0 }] }, 'done')
    const signal = new AbortController().signal
    const config = Config({ stateDir, verification: { isolation: 'host', allowedCommands: ['true'] },
      review: mode === 'passed' ? { backend: 'auto' } : { backend: 'agy' } })
    const defaults = { model: null, effort: 'medium' as const }
    const collector = new EvidenceCollector(store, manager, config.verification,
      { codex: defaults, agy: defaults, ds: defaults, grok: defaults }, 'ds', signal)
    const runtime = new RuntimeReview({} as Context, store, collector, config.review, true, signal,
      id => store.getTicket(id), (_, response) => response)
    const cost = vi.spyOn(store, 'recordCost')
    const code = new Map([['same', 'same_model_family'], ['unknown', 'model_identity_unknown'], ['binary', 'evidence_truncated']]).get(mode)
    const response = await runtime.verify({ ticketId, rework: false }, { id: 'root', session: { header: {} } } as Agent, signal)
    expect(cost).toHaveBeenCalledWith(expect.objectContaining({ stage: 'verifier', runId, target: model,
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } }))
    if (code) {
      expect(response).toMatchObject({ status: 409, code })
      expect(store.latestReview(ticketId)).toBeNull()
    } else {
      expect(response).toMatchObject({ status: 200, review: { verdict: mode, productionAccepted: mode === 'passed',
        models: { verifier: { model, provider: 'agy', family: 'gemini' } } } })
      expect(store.latestReview(ticketId)?.reviewer).toMatch(/^fleet-verifier-agy-/)
      const audit = store.listAudit(ticketId, 20).find(entry => entry.action === 'verifier_backend')
      expect(JSON.parse(audit!.detail)).toMatchObject({ verifierBackend: 'agy', isolation: 'agy-bwrap-empty-ro',
        requestedModel: model, observedModel: model, runId })
    }
  }, 15000)
