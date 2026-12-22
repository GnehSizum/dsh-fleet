import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, onTestFinished, vi } from 'vitest'
import { EvidenceCollector } from '../src/app/evidence.ts'
import { modelIdentity } from '../src/app/model-identity.ts'
import { RuntimeReview } from '../src/app/runtime-review.ts'
import { selectVerifier } from '../src/app/verifier.ts'
import { codexIdentity, runCodexVerifier } from '../src/app/verifier-codex.ts'
import { Config } from '../src/deployment.ts'
import { TicketStore } from '../src/store/db.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

const model = 'gpt-5.3-codex'
const pass = { verdict: 'passed', summary: 'ok', findings: [] }

async function fake() {
  const dir = await tempDir('codex-review')
  const log = join(dir, 'observed')
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })
  vi.stubEnv('PATH', dir + ':' + process.env.PATH)
  vi.stubEnv('OPENAI_API_KEY', 'synthetic-private-value')
  vi.stubEnv('CODEX_API_KEY', undefined)
  vi.stubEnv('CODEX_HOME', dir)
  await writeFile(join(dir, 'codex'), `#!${process.execPath}
const fs = process.getBuiltinModule('node:fs')
const args = process.argv.slice(2)
const input = fs.readFileSync(0, 'utf8')
const cwd = process.cwd()
const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1]))
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd, schema, input, files: fs.readdirSync('.'),
  mode: fs.statSync('.').mode & 511, git: process.env.GIT_WORK_TREE, home: process.env.CODEX_HOME }))
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'mode'))}))
const emit = event => console.log(JSON.stringify(event))
console.error(process.env.OPENAI_API_KEY)
emit({type:'thread.started',thread_id:'fake'})
emit({type:'turn.started'})
if (mode === 'tool') emit({type:'item.started',item:{type:'command_execution'}})
if (mode === 'unexpected') emit({type:'anything'})
const text = mode === 'invalid' ? 'invalid' : JSON.stringify(typeof mode === 'object' ? mode : ${JSON.stringify(pass)})
emit({type:'item.completed',item:{type:'agent_message',text}})
emit({type:'turn.completed', usage:mode === 'missing' ? undefined :
  {input_tokens:12,output_tokens:3,model:mode === 'wrong' ? 'gpt-4' : '${model}'}})
if (mode === 'late') emit({type:'error'})
if (mode === 'exit') process.exitCode = 1
if (mode === 'hang') setInterval(() => {},1000)
`, { mode: 0o700 })
  const set = (mode: unknown) => writeFile(join(dir, 'mode'), JSON.stringify(mode))
  await set(pass)
  return { dir, set, log }
}

it('preserves the serialized baseline and rejects unverifiable routes', () => {
  expect(createHash('sha256').update(JSON.stringify(Config({ stateDir: '/fleet' }))).digest('hex'))
    .toBe('36d6a2b4e9b6556a2c10d6f4677031ad585428bd3a347c9c1a4d0e7204602eb1')
  expect(selectVerifier(undefined, modelIdentity())).toMatchObject({ backend: 'dsh' })
  expect(selectVerifier('auto', modelIdentity())).toMatchObject({ code: 'model_identity_unknown' })
  expect(selectVerifier('auto', modelIdentity('gateway', model))).toMatchObject({ status: 503, error: expect.stringContaining('Agy') })
  expect(selectVerifier('auto', modelIdentity('ds', 'deepseek-chat'))).toMatchObject({ backend: 'codex' })
  expect(codexIdentity()).toMatchObject({ code: 'verifier_model_required' })
  for (const name of ['unknown', 'codex', 'gemini-4', 'gpt-5-auto', 'gpt-5/claude']) {
    expect(codexIdentity(name)).toMatchObject({ code: 'model_identity_unknown' })
  }
})

it('isolates stdin, schema and process, and rejects failures even after a valid verdict', async () => {
  const { log, set } = await fake()
  vi.stubEnv('GIT_WORK_TREE', '/untrusted')
  const observe = vi.fn()
  const caller = new AbortController()
  const run = (timeout = 3000) => runCodexVerifier({ brief: 'private brief' }, model, 'high', timeout, caller.signal, observe)
  await set({ ...pass, findings: [{ severity: 'minor', message: 'check', line: null, file: null, evidence: null }] })
  expect(await run()).toMatchObject({ status: 200, review: { findings: [{ severity: 'minor', message: 'check' }] } })
  await set('missing')
  expect(await run()).toMatchObject({ status: 200, review: pass })
  expect(observe.mock.lastCall?.[2]).toEqual({ inputTokens: null, outputTokens: null, totalTokens: null })
  const observed = JSON.parse(await readFile(log, 'utf8'))
  expect(observed).toMatchObject({ files: [], mode: 0o700, input: expect.stringContaining('private brief'),
    schema: { additionalProperties: false, required: ['verdict', 'summary', 'findings'] } })
  expect(observed.git).toBeUndefined()
  expect(observed.home).toBeUndefined()
  expect(existsSync(observed.cwd)).toBe(false)
  expect(observed.args).toEqual(['-a', 'never', 'exec', '-s', 'read-only', '--ephemeral', '--no-subagents',
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--disable', 'shell_tool', '--disable', 'apps',
    '--disable', 'hooks', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--json',
    '--output-schema', expect.any(String), '-m', model, '-c', 'model_reasoning_effort=high', '-'])
  for (const mode of ['invalid', 'wrong', 'tool', 'unexpected', 'late', 'exit', 'hang']) {
    await set(mode)
    const result = await run(mode === 'hang' ? 300 : 3000)
    expect(result).toMatchObject({ code: mode === 'invalid' ? 'verifier_invalid_json' : mode === 'wrong' ?
      'model_identity_unknown' : mode === 'hang' ? 'verifier_timeout' : 'verifier_failed' })
    expect(JSON.stringify(result)).not.toContain('synthetic-private-value')
  }
  await set({ ...pass, summary: 'synthetic-private-value' })
  expect(await run()).toEqual({ status: 502, code: 'verifier_failed', error: 'Codex 未正常完成只读验收' })
  await set('hang')
  await rm(log)
  const task = run()
  await vi.waitFor(() => expect(existsSync(log)).toBe(true))
  caller.abort()
  expect(await task).toMatchObject({ code: 'verifier_failed' })
  expect(existsSync(JSON.parse(await readFile(log, 'utf8')).cwd)).toBe(false)
})

it.each(['passed', 'changes_requested', 'insufficient_evidence', 'binary', 'same', 'unknown'])(
  'runs the shared review gates without DSH hooks for %s', async mode => {
    const { dir: stateDir, set } = await fake()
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
    store.updateRun(runId, { baseCommit, model: mode === 'same' ? 'gpt-5' : mode === 'unknown' ? 'route' : 'gemini-4' })
    store.finishRun(runId, 'ready', { state: 'ready', summary: 'done', tests: [{ command: 'true', exitCode: 0 }] }, 'done')
    const signal = new AbortController().signal
    const config = Config({ stateDir, verification: { isolation: 'host', allowedCommands: ['true'] },
      review: mode === 'passed' ? { backend: 'auto', codex: { model } } : { backend: 'codex' } })
    const defaults = { model: null, effort: 'medium' as const }
    const collector = new EvidenceCollector(store, manager, config.verification,
      { codex: defaults, agy: defaults, ds: defaults, grok: defaults }, 'ds', signal)
    const runtime = new RuntimeReview({} as Context, store, collector, config.review, false, signal,
      id => store.getTicket(id), (_, response) => response, mode === 'passed' ? 'gpt-4' : model)
    const cost = vi.spyOn(store, 'recordCost')
    const code = new Map([['same', 'same_model_family'], ['unknown', 'model_identity_unknown'], ['binary', 'evidence_truncated']]).get(mode)
    if (!code) await set({ ...pass, verdict: mode })
    const response = await runtime.verify({ ticketId, rework: false }, { id: 'root', session: { header: {} } } as Agent, signal)
    expect(cost).toHaveBeenCalledWith(expect.objectContaining({ stage: 'verifier', runId, target: model,
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } }))
    if (code) {
      expect(response).toMatchObject({ status: 409, code })
      expect(store.latestReview(ticketId)).toBeNull()
    } else {
      expect(response).toMatchObject({ status: 200, review: { verdict: mode, productionAccepted: mode === 'passed',
        models: { verifier: { model, provider: 'codex', family: 'gpt' } } } })
      expect(store.latestReview(ticketId)?.reviewer).toMatch(/^fleet-verifier-codex-/)
      const audit = store.listAudit(ticketId, 20).find(entry => entry.action === 'verifier_backend')
      expect(JSON.parse(audit!.detail)).toMatchObject({ verifierBackend: 'codex', isolation: 'ephemeral-read-only',
        requestedModel: model, reportedModel: model, runId })
    }
  }, 15000)
