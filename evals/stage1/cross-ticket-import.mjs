import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { canReuse, freezeTicket, scorePair } from './scenarios/cross-version.mjs'
import nullable from './scenarios/nullable.json' with { type: 'json' }
import errorCode from './scenarios/error-code.json' with { type: 'json' }

const scenarios = { nullable, 'error-code': errorCode }
const root = join(import.meta.dirname, '../../.local-check')
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function manifestFor(scenario) {
  if (typeof scenario !== 'string' || !Object.hasOwn(scenarios, scenario)) throw new Error('未知场景')
  const fixture = scenarios[scenario]
  const snapshots = {}
  for (const name of ['U1', 'D1', 'U2', 'D2']) {
    if (!fixture[name]) continue
    const { files, ...snapshot } = freezeTicket(fixture, name)
    const report = { state: 'ready', summary: snapshot.reportId }
    snapshots[name] = { ...snapshot, patchDigest: digest(files), reportDigest: digest(report) }
  }
  return { scenario, snapshots }
}

function importBundle(scenario, dest) {
  const manifest = manifestFor(scenario)
  mkdirSync(dest, { recursive: true })
  if (!lstatSync(dest).isDirectory() || readdirSync(dest).length) throw new Error('目标必须是空目录')
  for (const name of Object.keys(manifest.snapshots)) {
    const dir = join(dest, name)
    mkdirSync(dir)
    for (const [file, data] of Object.entries(scenarios[scenario][name].files)) {
      writeFileSync(join(dir, file), data, { flag: 'wx' })
    }
  }
  writeFileSync(join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  return { valid: true, ...manifest }
}

function readFile(path) {
  if (!lstatSync(path).isFile()) throw new Error('需要普通快照文件')
  return readFileSync(path, 'utf8')
}

function replay(bundle, pair) {
  if (!['U1+D1', 'U2+D1', 'U2+D2'].includes(pair)) throw new Error('未知版本对')
  const manifest = JSON.parse(readFile(join(bundle, 'manifest.json')))
  const { scenario, snapshots } = manifest
  // Pin the entire binding to the fixture, even if files and digests were edited together.
  if (!isDeepStrictEqual(manifest, manifestFor(scenario))) throw new Error('快照版本、摘要或依赖不符')
  const fixture = scenarios[scenario]
  const tickets = {}
  for (const [name, snapshot] of Object.entries(snapshots)) {
    const dir = join(bundle, name)
    const names = Object.keys(fixture[name].files)
    if (!lstatSync(dir).isDirectory() || !isDeepStrictEqual(readdirSync(dir).sort(), names.toSorted())) {
      throw new Error(`${name} 文件清单不符`)
    }
    const files = Object.fromEntries(names.map(file => [file, readFile(join(dir, file))]))
    if (digest(files) !== snapshot.patchDigest) throw new Error(`${name} 补丁摘要不符`)
    tickets[name] = { ...snapshot, files }
  }
  const [u, d] = pair.split('+')
  if (!tickets[u] || !tickets[d]) throw new Error('场景缺少所选版本')
  mkdirSync(root, { recursive: true })
  const { cases } = fixture
  const previous = u === 'U2' ? scorePair(root, tickets.U1, tickets.D1, cases.U1) : null
  const staleReusable = canReuse(previous, tickets[u], tickets[d])
  const details = scorePair(root, tickets[u], tickets[d], cases[u] ?? cases)
  return { pair, valid: details.bound, passed: details.passed, dependencyMatch: details.bound, staleReusable, details }
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  let pair = null
  try {
    const string = { type: 'string' }
    const options = command === 'import' ? { scenario: string, dest: string } : { bundle: string, pair: string }
    const { values, tokens } = parseArgs({ args, options, tokens: true })
    pair = values.pair ?? null
    if (!['import', 'replay'].includes(command) || tokens.length !== 2 || !Object.keys(options).every(k => values[k])) {
      throw new Error('需要 import --scenario --dest 或 replay --bundle --pair')
    }
    const result = command === 'import' ? importBundle(values.scenario, values.dest) : replay(values.bundle, pair)
    console.log(JSON.stringify(result))
    if (!result.valid || result.passed === false) process.exitCode = 1
  } catch (error) {
    const message = error.constructor === Error && !error.code ? error.message : '参数、快照读取或测试执行失败'
    console.log(JSON.stringify({ pair, valid: false, passed: false, dependencyMatch: false,
      staleReusable: false, details: { error: message } }))
    process.exitCode = 1
  }
}
