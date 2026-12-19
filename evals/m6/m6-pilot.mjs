// Offline only. No headless session, Fleet runtime, adapter or credential setup.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { approve } from '../../scripts/approve-team.ts'
import { mountDependencies } from '../../src/team/dependencies.ts'
import { approvedPlan } from '../../src/team/approval.ts'
import { serialReason, templateSchema } from '../../src/team/plan.ts'
import { compareModels, modelIdentity } from '../../src/app/model-identity.ts'
import { verifySchema } from '../../src/app/review.ts'
import { runVerification } from '../../src/app/verification.ts'
import { Config } from '../../src/deployment.ts'
import { WorktreeManager } from '../../src/worktree/manager.ts'
import { frozen } from '../stage1/formal/m25-manifest.mjs'
import { command, directory, git, repo, sha } from '../stage1/formal/m25-environment.mjs'
import { metrics, pilotBatch } from './m6-metrics.mjs'

const { worker, reviewer } = frozen
const cases = [
  { taskKey: 'clamp', file: 'clampLimit.js', title: '分页上限',
    brief: '修复 clampLimit。仅接受正整数，最多 100，其余输入返回 20。保持 CommonJS 接口。' },
  { taskKey: 'dedupe', file: 'dedupe.js', title: '批量去重',
    brief: '修复 dedupeById。按字符串 id 在批内及跨批去重，保留首次记录和顺序，区分 007 与 7。保持 CommonJS 接口。' },
]
const combined = 'node combined.js'
const commands = cases.map(c => 'node ' + c.taskKey + '/test.js')
const verificationPolicy = { requireGate0: true, requireVerifier: true, maxReworks: 1, maxRetries: 1 }
export const pilot = {
  ...pilotBatch, subject: 'bc1240ff82333319fbaa46603630aaee3a3948bc',
  approval: 'pending', teamStart: ['approvalId', 'expectedPlanDigest'], worker, root: reviewer, verifier: reviewer,
  requireCrossFamily: true, degradation: false, agy: false, fallback: false,
  perRun: { tokens: 1_200_000, elapsedMs: 45 * 60_000 }, batch: { tokens: 4_800_000, elapsedMs: 3 * 3_600_000 },
  taskTokens: 500_000, totalBudgetTokens: 1_000_000, verificationPolicy,
  integration: { dependencyPaths: ['node_modules'], checks: [{ id: 'combined', command: combined + ' mounted', expectedExitCode: 0 }], timeoutMs: 30_000 },
}

function fixture() {
  // Gate 0 runs in Git worktrees without untracked dependencies. Ship the
  // same package there, but require the mounted layer in team integration.
  const data = "exports.ids = n => Array.from({ length: n }, (_, i) => ({ id: String(i) }))\n"
  const files = {
    'package.json': '{"type":"commonjs"}\n',
    '.gitignore': '/node_modules/\n',
    'vendor/pilot-data/index.js': data,
    'node_modules/pilot-data/index.js': data,
    'clamp/src/clampLimit.js': 'exports.clampLimit = n => Math.min(n ?? 20, 100)\n',
    'dedupe/src/dedupe.js': 'exports.dedupeById = xs => xs\n',
  }
  const setup = `const assert = require('node:assert/strict')
const { ids } = require(require('node:fs').existsSync('./node_modules') ? 'pilot-data' : '../vendor/pilot-data')
`
  files['clamp/test.js'] = setup + `const { clampLimit } = require('./src/clampLimit')
assert.equal(clampLimit(ids(37).length), 37)
assert.equal(clampLimit(ids(125).length), 100)
`
  files['dedupe/test.js'] = setup + `const { dedupeById } = require('./src/dedupe')
assert.deepEqual(dedupeById([...ids(3), ...ids(3)]), ids(3))
`
  files['clamp/test.js'] += `
assert.deepEqual([0, -1, 3.5, "50", Infinity, 101].map(clampLimit), [20, 20, 20, 20, 20, 100])
`
  files['dedupe/test.js'] += `
const first = {id: '007', name: 'first'}
assert.deepEqual(dedupeById([first, {id: '007'}, {id: '7'}]), [first, {id: '7'}])
assert.deepEqual(dedupeById([first]), [])
`
  files['combined.js'] = `const assert = require('node:assert/strict')
const { clampLimit } = require('./clamp/src/clampLimit')
const { dedupeById } = require('./dedupe/src/dedupe')
const { ids } = process.argv[2] === 'mounted' ? require('pilot-data') : require('./vendor/pilot-data')
const data = ids(125)
const page = (list, n) => dedupeById(list).slice(0, clampLimit(n))
assert.deepEqual(page([data[0], ...data], -1), data.slice(0, 20))
assert.deepEqual(page(data, 10), [])
assert.deepEqual(page(data.map(x => ({ id: 'other-' + x.id })), 125).length, 100)
`
  return files
}

export function plan(group, project) {
  assert.ok(pilot.order.includes(group))
  const tasks = cases.map(({ taskKey, title, brief, file }, i) => {
    const ownedPaths = [taskKey + '/src/' + file]
    return { taskKey, title, brief: brief + ' 运行 ' + commands[i] + ' 并报告退出码。', ownedPaths,
      context: { ownedPaths, commands: [commands[i]] },
      executor: worker.executor, model: worker.model, effort: worker.effort, dependsOn: [], budgetTokens: pilot.taskTokens }
  })
  if (group === 'single') return {
    repo: project, kind: worker.executor, mode: 'implement', model: worker.model, effort: worker.effort,
    brief: [...tasks.map(t => t.brief), '另运行 ' + combined + ' 并报告退出码。'].join('\n'),
    context: { ownedPaths: tasks.flatMap(t => t.ownedPaths), commands: [...commands, combined] },
  }
  return templateSchema.parse({ teamId: 'm6-' + group, repo: project, tasks, maxConcurrency: group === 'serial' ? 1 : 2,
    totalBudgetTokens: pilot.totalBudgetTokens, verificationPolicy, integration: pilot.integration })
}

export function deployment(stateDir, group, approvalHashes = []) {
  assert.ok(pilot.order.includes(group))
  const n = group === 'dual' ? 2 : 1
  return Config({ stateDir, team: { enabled: group !== 'single', maxConcurrency: n, approvalHashes },
    maxConcurrent: n, schedule: { repoConcurrency: n }, pools: { codex: n },
    fallback: { enabled: false }, codex: { model: worker.model, effort: worker.effort },
    ds: { provider: reviewer.provider, model: reviewer.model, reasoningEffort: reviewer.effort },
    review: { enabled: true, requireCrossFamily: true, agentPreset: reviewer.preset, maxReworks: 1 },
    verification: { enabled: true, allowedCommands: [...commands, group === 'single' ? combined : pilot.integration.checks[0].command], timeoutMs: 30_000 },
    budget: { maxTicketTokens: group === 'single' ? pilot.totalBudgetTokens : pilot.taskTokens },
    maxDurationMs: pilot.perRun.elapsedMs })
}

// Bind the actual source bytes and parsed plans, independent of temporary paths,
// UUIDs and timestamps. Changing any of these requires a new protocol review.
export function protocolHash(files = fixture()) {
  return sha(JSON.stringify({ pilot, files, plans: pilot.order.map(group => plan(group, '/fixture')),
    configs: pilot.order.map(group => deployment('/state', group)) }))
}

export function materialize(project) {
  const files = fixture()
  assert.equal(protocolHash(files), '28c7c66d74d26ad497ff0365b4f8ca31446b98a83ff34575b2bc07b732e69d9e')
  mkdirSync(project, { mode: 0o700 })
  for (const [name, content] of Object.entries(files)) {
    directory(dirname(join(project, name)))
    writeFileSync(join(project, name), content, { flag: 'wx', mode: name.startsWith('node_modules/') ? 0o444 : 0o644 })
  }
  git(project, '-c', 'init.templateDir=', 'init', '--object-format=sha1', '-b', 'main')
  git(project, 'add', '--all')
  const date = '2026-12-19T00:00:00Z'
  command('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fleet Pilot', '-c', 'user.email=pilot@example.invalid',
    'commit', '-m', pilot.batchId], project, { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
  const base = git(project, 'rev-parse', 'HEAD')
  assert.equal(base, '92878d41f4f67ca6f505b1801f0f6be3bc62c624')
  return base
}

// Schema for the normalized runner export, not a replacement approval or a
// second ledger. Null is an observation gap; omitted fields are schema drift.
const n = z.int().nonnegative()
const metering = { unmeteredAttempts: n, meteringComplete: z.boolean() }
const usage = z.object({ totalTokens: n.nullable(), knownTokens: n.nullable(), ...metering })
const attempt = z.object({
  runId: z.string(), generation: n, gate0Passed: z.boolean().nullable(), productionAccepted: z.boolean().nullable(),
  evidenceDigest: z.string().nullable(), reviewVerdict: z.string().nullable(), crossFamily: z.boolean().nullable(),
  model: z.string().nullable(), effort: z.string().nullable(), retryKind: z.enum(['transient', 'rework']).optional(),
})
const start = z.strictObject({ approvalId: z.uuidv4(), expectedPlanDigest: z.string().regex(/^[a-f0-9]{64}$/) })
const team = z.object({
  approval: z.object({ approvalId: z.uuidv4() }),
  state: z.string(), planDigest: z.string().regex(/^[a-f0-9]{64}$/), maxConcurrency: z.int().min(1).max(2),
  peakConcurrency: n, serialFallbacks: n, integrationMs: n.nullable(), knownTokens: n.nullable(), lateUsage: n,
  integration: z.object({ dependencyPaths: z.tuple([z.literal('node_modules')]).nullish(), status: z.string(), conflicts: z.array(z.unknown()).nullable() }),
  tasks: z.array(z.object({ taskKey: z.string(), state: z.string(), attempts: z.array(attempt) })).length(2),
})
export const recordSchema = z.object({
  batchId: z.literal(pilot.batchId), seq: n, task: z.literal('fixture'), rep: z.literal('r1'), group: z.enum(pilot.order),
  state: z.enum(['finished', 'interrupted']), success: z.boolean().nullable(), stopReason: z.string().nullable(),
  elapsedMs: n.nullable(), tokens: n.nullable(), knownTokens: n.nullable(), retry: n, reworks: n,
  ...metering, missingTelemetry: z.boolean().optional(),
  root: usage.extend({ model: z.string().nullable(), effort: z.string().nullable(), final: z.boolean() }),
  costs: z.array(z.object({ ticketId: z.string(), stages: z.object({ builder: z.object({ count: n, unknownUsage: n,
    durationMs: n, totalTokens: n.nullable() }) }).loose(), events: z.array(z.object({
    runId: z.string(), eventId: z.string(), stage: z.string(), totalTokens: n.nullable(), failed: z.boolean(), durationMs: n,
  }).loose()) }).loose()),
  calls: z.array(z.object({ tool: z.string(), input: z.unknown() })).optional(),
  tickets: z.array(z.object({ runs: z.array(attempt) })), team: team.nullable(),
}).refine(r => pilot.order[r.seq - 1] === r.group && (r.group === 'single' ? !r.team :
  r.team?.maxConcurrency === (r.group === 'serial' ? 1 : 2)), 'Invalid pilot slot')
  .refine(({ team, calls, state, success }) => {
    if (!team) return true
    if (!calls?.length) return state === 'interrupted'
    const first = start.safeParse(calls[0].input)
    return calls[0].tool === 'fleet_team_start' && first.success &&
      first.data.approvalId === team.approval.approvalId && first.data.expectedPlanDigest === team.planDigest &&
      !calls.slice(1).some(call => call.tool === 'fleet_team_start' || call.tool === 'fleet_delegate') &&
      (!success || !!team.integration.dependencyPaths)
  }, 'Invalid lightweight team start')
  .refine(r => {
    const { root, unmeteredAttempts, meteringComplete, tokens, knownTokens } = r
    if (meteringComplete !== (tokens !== null) || root.unmeteredAttempts > unmeteredAttempts ||
        root.meteringComplete !== (root.totalTokens !== null && root.unmeteredAttempts === 0)) return false
    if (meteringComplete) return unmeteredAttempts === 0 && tokens === knownTokens && !r.missingTelemetry
    return r.state !== 'finished' || unmeteredAttempts > 0 && knownTokens !== null && !r.missingTelemetry
  }, 'Inconsistent pilot metering')

// This probe has invented counts and IDs, is never persisted, and must not
// appear in the trial report. Exercise both ingestion and the output fields.
export function contractProbe(group) {
  const keys = group === 'single' ? ['both'] : cases.map(t => t.taskKey)
  const runs = keys.map(runId => ({ runId, generation: 1, gate0Passed: true, productionAccepted: true,
    evidenceDigest: 'd'.repeat(64), reviewVerdict: 'passed', crossFamily: true, model: worker.model, effort: worker.effort }))
  const maxConcurrency = group === 'dual' ? 2 : 1
  const tokens = 1 + 2 * runs.length
  const approvalId = '00000000-0000-4000-8000-000000000001'
  const planDigest = 'a'.repeat(64)
  return {
    batchId: pilot.batchId, seq: pilot.order.indexOf(group) + 1, task: 'fixture', rep: 'r1', group,
    state: 'finished', success: true, stopReason: null, elapsedMs: 10, tokens, knownTokens: tokens, retry: 0, reworks: 0,
    unmeteredAttempts: 0, meteringComplete: true,
    root: { totalTokens: 1, knownTokens: 1, model: reviewer.model, effort: reviewer.effort, final: true,
      unmeteredAttempts: 0, meteringComplete: true },
    costs: keys.map(runId => ({ ticketId: runId,
      stages: { builder: { count: 1, unknownUsage: 0, durationMs: 1, totalTokens: 1 } },
      events: ['builder', 'verifier'].map(stage => ({ runId, eventId: stage, stage, totalTokens: 1, durationMs: 1, failed: false })),
    })),
    tickets: runs.map(run => ({ runs: [run] })),
    calls: group === 'single' ? [] : [{ tool: 'fleet_team_start', input: { approvalId, expectedPlanDigest: planDigest } }],
    team: group === 'single' ? null : {
      state: 'succeeded', approval: { approvalId }, planDigest, maxConcurrency, peakConcurrency: maxConcurrency, serialFallbacks: 0,
      integrationMs: 1, knownTokens: tokens - 1, lateUsage: 0, integration: { status: 'passed', dependencyPaths: ['node_modules'], conflicts: [] },
      tasks: runs.map(run => ({ state: 'succeeded', taskKey: run.runId, attempts: [run] })),
    },
  }
}

function checkReportContract() {
  const report = metrics(pilot.order.map(group => recordSchema.parse(contractProbe(group))))
  for (const group of pilot.order) {
    const result = report.groups[group]
    assert.equal(result.success, 1)
    assert.equal(result.perSuccess.tokens, group === 'single' ? 3 : 5)
    assert.equal(result.perSuccess.elapsedMs, 10)
    assert.equal(result.overhead.tokens, group === 'single' ? 2 : 3)
  }
  assert.equal(report.serialVsDual.speedup, 1)
  assert.equal(report.serialVsDual.dual.integration.passed, 1)
}

async function checkApproval(stateDir, project, group, baseCommit) {
  const template = plan(group, project)
  const initiatorSession = 'offline-' + group
  const { lightweight: input, fileHash } = await approve(stateDir, { approvedBy: 'offline-fixture', reason: 'schema test only',
    expiresAt: Date.now() + 60_000, initiatorSession, template })
  const resolve = repo => new WorktreeManager(stateDir).resolveBase(repo)
  const verify = (hashes, session = initiatorSession) => approvedPlan(input, session, deployment(stateDir, group, hashes), resolve)
  await assert.rejects(verify([]), /Unapproved file/)
  await assert.rejects(verify([fileHash], 'wrong-session'), /Approval mismatch/)
  const frozen = await verify([fileHash])
  assert.deepEqual(input, { approvalId: frozen.approval.approvalId, expectedPlanDigest: frozen.planDigest })
  assert.deepEqual(frozen.integration.dependencyPaths, ['node_modules'])
  assert.equal(frozen.baseCommit, baseCommit)
  assert.equal(serialReason(...frozen.tasks), undefined)
  assert.deepEqual(frozen.verificationPolicy, verificationPolicy)
  assert.match(frozen.planDigest, /^[a-f0-9]{64}$/)
}

async function checkFixture(project, config, expected) {
  const results = await runVerification(project, config.verification.allowedCommands, config.verification,
    new AbortController().signal, 'isolated')
  assert.equal(results.length, 3)
  for (const result of results) {
    assert.equal(result.status, 'completed')
    assert.equal(result.exitCode, expected)
    if (expected === 1) assert.match(result.output, /AssertionError/)
  }
}

export async function preflight() {
  const tmp = mkdtempSync(join(directory(join(repo, '.local-check')), 'm6-pilot-'))
  try {
    const project = join(tmp, 'fixture')
    const baseCommit = materialize(project)
    const config = deployment(tmp, 'single')
    assert.equal(config.team.enabled, false)
    assert.equal(config.fallback.enabled, false)
    assert.equal(compareModels(modelIdentity(worker.provider, worker.model),
      modelIdentity(reviewer.provider, reviewer.model)).crossFamily, true)
    assert.deepEqual(plan('single', project).context.commands, config.verification.allowedCommands)
    for (const group of ['serial', 'dual']) await checkApproval(tmp, project, group, baseCommit)
    for (const rework of [true, false]) verifySchema.parse({ ticketId: 'offline', requestId: 'offline-' + rework, rework })
    await checkFixture(project, config, 1)
    // Reference fixes exist only in this disposable checkout after approval checks.
    writeFileSync(join(project, 'clamp/src/clampLimit.js'),
      'exports.clampLimit = n => Number.isInteger(n) && n > 0 ? Math.min(n, 100) : 20\n')
    writeFileSync(join(project, 'dedupe/src/dedupe.js'),
      'const seen = new Set()\nexports.dedupeById = xs => xs.filter(x => !seen.has(x.id) && seen.add(x.id))\n')
    await checkFixture(project, config, 0)
    const mounts = []
    const snapshot = directory(join(tmp, 'snapshot'))
    try {
      git(project, 'checkout-index', '--all', '--prefix=' + snapshot + '/')
      for (const task of plan('dual', project).tasks) {
        for (const path of task.ownedPaths) copyFileSync(join(project, path), join(snapshot, path))
      }
      await mountDependencies(project, pilot.integration.dependencyPaths, snapshot, mounts)
      const [result] = await runVerification(snapshot, [pilot.integration.checks[0].command],
        deployment(tmp, 'dual').verification, new AbortController().signal, 'isolated', mounts)
      assert.equal(result.exitCode, 0)
    } finally {
      for (const { handle } of mounts) await handle.close()
    }
    checkReportContract()
    return { preflight: 'passed', modelCalls: 0, hostApproval: 'pending', protocolHash: protocolHash(), baseCommit,
      slots: pilot.order, negativeChecks: 3, positiveChecks: 3, syntheticApprovals: 2 }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    assert.ok(process.argv.length === 2 || process.argv.length === 3 && process.argv[2] === '--preflight')
    console.log(JSON.stringify(await preflight(), null, 2))
  } catch {
    console.error('M6 offline preflight failed. Check arguments, fixture hash, approval, isolation and report schema.')
    process.exitCode = 1
  }
}
