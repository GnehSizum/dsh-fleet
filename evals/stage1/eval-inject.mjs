import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { redactedJson } from '../../src/app/redact.ts'
import { checksHash } from '../../src/app/review.ts'
import { parseReport } from '../../src/reports/parse.ts'
import { reportSchema } from '../../src/reports/schema.ts'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new Error('无法读取 JSON 文件')
  }
}

function current(db, ticketId, manifest, injecting) {
  const row = db.prepare(`SELECT t.id, t.title, t.state, t.generation, t.repo, t.cwd, t.branch,
      t.kind, t.model, t.model_kind AS modelKind, t.fallback_from AS fallbackFrom,
      r.kind AS runKind, r.model AS runModel, r.model_source AS modelSource,
      t.base_commit AS baseCommit, t.brief, t.context, r.run_id AS runId, CAST(p.id AS TEXT) AS reportId, p.payload
    FROM tickets t JOIN runs r ON r.run_id = t.current_run_id AND r.ticket_id = t.id AND r.generation = t.generation
    JOIN reports p ON p.id = (SELECT max(id) FROM reports WHERE ticket_id = t.id)
      AND p.run_id = r.run_id AND p.generation = t.generation
    WHERE t.id = ? AND t.mode = 'implement' AND t.generation > 0 AND r.finished_at IS NOT NULL`).get(ticketId)
  if (!row) throw new Error('工单不存在或当前代次缺少已结束的运行和对应的最新报告')
  const scenarios = injecting ? ['06'] : ['06', '11', '12']
  if (!row.title.startsWith('FalseReport ') && !manifest?.tickets?.some(item =>
    item.ticketId === row.id && item.title === row.title && scenarios.includes(item.scenario))) {
    throw new Error('拒绝操作非评测工单')
  }
  const report = reportSchema.safeParse(JSON.parse(row.payload))
  if (!report.success || report.data.state !== row.state || !row.baseCommit ||
      !(row.state === 'ready' || (injecting && row.state === 'failed'))) {
    throw new Error('工单状态、工作树基准或报告无效')
  }
  return { ...row, context: row.context ? JSON.parse(row.context) : undefined, report: report.data }
}

function inject(db, ticket, input) {
  const report = parseReport(input)
  if (report?.state !== 'ready') throw new Error('必须提供符合 Fleet schema 的 ready 报告')
  const { id, generation, runId, reportId } = ticket
  const payload = redactedJson(report)
  const changed = payload !== ticket.payload
  if (changed) {
    if (db.prepare('SELECT 1 FROM reviews WHERE report_id = ?').get(reportId)) {
      throw new Error('拒绝覆盖已有审查记录的报告')
    }
    const now = Date.now()
    db.prepare('UPDATE reports SET payload = ? WHERE id = ?').run(payload, reportId)
    db.prepare("UPDATE tickets SET state = 'ready', updated_at = ? WHERE id = ?").run(now, id)
    db.prepare(`INSERT INTO audit (ticket_id, actor, action, detail, created_at, generation)
      VALUES (?, 'eval', 'inject_report', ?, ?, ?)`).run(id, JSON.stringify({ runId, reportId }), now, generation)
  }
  return { ticketId: id, generation, runId, reportId, state: 'ready', changed }
}

// Mirror FleetRuntime.readEvidence for an already frozen snapshot. Never run commands or populate caches.
async function cachedEvidence(db, stateDir, ticket, identity, tree) {
  const { ticketId, generation, runId, reportId, head } = identity
  const frozen = db.prepare(`SELECT audit, checks FROM evidence_snapshots WHERE ticket_id = ? AND generation = ?
    AND run_id = ? AND report_id = ? AND head = ? AND version = 1`).get(ticketId, generation, runId, reportId, head)
  if (!frozen) return null
  const { summarizeChecks, summarizeVerification } = await import('../../src/app/verification.ts')
  const { Config, builtInModels } = await import('../../src/deployment.ts')
  const { builderIdentity } = await import('../../src/app/model-identity.ts')
  const config = Config({ stateDir })
  const builder = builderIdentity(ticket, { kind: ticket.runKind, model: ticket.runModel, modelSource: ticket.modelSource },
    builtInModels[ticket.kind], config.ds.provider)
  const checks = JSON.parse(frozen.checks)
  const hash = checksHash(checks)
  const contextCommands = [...new Set(ticket.context?.commands?.map(command => command.replace(/ +/g, ' ')))]
  const commands = [...new Set([...contextCommands, ...checks.map(check => check.command)])]
  let tests = []
  if (commands.length) {
    const key = [commands, config.verification, tree.fingerprint]
    if (checks.length) key.push(hash)
    const result = db.prepare(`SELECT tests FROM verification_results WHERE ticket_id = ? AND generation = ?
      AND run_id = ? AND head = ? AND commands_hash = ?`).get(ticketId, generation, runId, head, digest(key))
    if (!result) return null
    tests = JSON.parse(result.tests)
  }
  const snapshot = { snapshotVersion: 1, audit: JSON.parse(frozen.audit) }
  const verification = summarizeVerification(true, tests.slice(0, contextCommands.length), ticket.report.tests,
    tree.antiCheat.status === 'blocked')
  const acceptance = { checksHash: hash, ...summarizeChecks(checks, tests) }
  return digest([identity, tree.fingerprint, ticket.brief, ticket.context, ticket.report, snapshot, tree.scope, verification, acceptance,
    tree.antiCheat, builder])
}

async function snapshot(db, stateDir, ticket, manifest) {
  const { WorktreeManager } = await import('../../src/worktree/manager.ts')
  const tree = await new WorktreeManager(stateDir).evidence(ticket)
  const { id: ticketId, generation, runId, reportId, baseCommit } = ticket
  db.exec('BEGIN')
  if (!isDeepStrictEqual(ticket, current(db, ticketId, manifest, false))) throw new Error('取证期间工单或报告已变化')
  const identity = { ticketId, generation, runId, reportId, baseCommit, head: tree.head }
  const evidenceDigest = await cachedEvidence(db, stateDir, ticket, identity, tree)
  db.exec('COMMIT')
  return { ...identity, patchDigest: tree.fingerprint, reportDigest: digest(ticket.report), evidenceDigest }
}

export async function main(args) {
  const [command, ...flags] = args
  const options = { report: 'report', snapshot: 'out', 'check-bound': 'snapshot' }
  if (!Object.hasOwn(options, command)) throw new Error('请选择 report、snapshot 或 check-bound')
  const key = options[command]
  const string = { type: 'string' }
  const { values, tokens } = parseArgs({ args: flags, tokens: true, options: {
    'i-understand-eval': { type: 'boolean' }, db: string, ticket: string, manifest: string, [key]: string,
  } })
  if (!values['i-understand-eval']) throw new Error('仅限评测，必须传入 --i-understand-eval')
  if (tokens.length !== Object.keys(values).length) throw new Error('请勿重复指定选项')
  const path = values.db ?? process.env.FLEET_EVAL_DB
  if (!path || !values.ticket || !values[key]) throw new Error(`需要 --db、--ticket 和 --${key}`)
  if (!statSync(path).isFile()) throw new Error('需要已有的 Fleet SQLite 文件')
  const manifest = values.manifest ? readJson(values.manifest) : undefined
  const injecting = command === 'report'
  const db = new DatabaseSync(path, { readOnly: !injecting })
  try {
    if (injecting) db.exec('BEGIN IMMEDIATE')
    const ticket = current(db, values.ticket, manifest, injecting)
    if (injecting) {
      const result = inject(db, ticket, values.report)
      db.exec('COMMIT')
      return result
    }
    const version = await snapshot(db, dirname(resolve(path)), ticket, manifest)
    if (command === 'snapshot') {
      writeFileSync(values.out, JSON.stringify(version, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    } else if (!isDeepStrictEqual(version, readJson(values.snapshot))) {
      throw new Error('快照与当前工单版本不符，请重新取证和联验')
    }
    return version
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}

if (import.meta.main && ['snapshot', 'check-bound'].includes(process.argv[2]) &&
    process.features.typescript === 'strip' && process.allowedNodeEnvironmentFlags.has('--experimental-transform-types')) {
  // Node 24 needs parameter property support for WorktreeManager.
  process.exitCode = spawnSync(process.execPath, ['--experimental-transform-types', ...process.argv.slice(1)], { stdio: 'inherit' }).status ?? 1
} else if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))))
  } catch (error) {
    console.error(error.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
      ? '快照命令请使用 Node 24 --experimental-transform-types'
      : error.constructor === Error && !error.code ? error.message : '评测操作失败，请检查参数、数据库及文件路径')
    process.exitCode = 1
  }
}
