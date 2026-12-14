import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import nullable from './nullable.json' with { type: 'json' }
import errorCode from './error-code.json' with { type: 'json' }

export function freezeTicket(fixture, name) {
  const ticket = fixture[name]
  assert.ok(ticket, `missing version: ${name}`)
  for (const field of ['ticketId', 'runId', 'reportId', 'head', 'baseCommit']) {
    assert.ok(typeof ticket[field] === 'string' && ticket[field], `missing ${field}`)
  }
  assert.equal(ticket.baseCommit, fixture.baseCommit, 'base mismatch')
  assert.equal(ticket.head, fixture.baseCommit, 'expected an uncommitted snapshot')
  assert.ok(Number.isInteger(ticket.generation) && ticket.generation > 0, 'missing generation')
  assert.equal(name, name[0] + ticket.generation, 'generation mismatch')
  assert.ok(ticket.files && Object.values(ticket.files).every(data => typeof data === 'string'), 'missing snapshot')
  const snapshot = { ...ticket, files: Object.freeze({ ...ticket.files }) }
  if (name.startsWith('D')) {
    assert.match(ticket.dependsOn, /^U[1-9]\d*$/, 'missing upstream binding')
    snapshot.dependsOn = freezeTicket(fixture, ticket.dependsOn).evidenceDigest
  }
  const evidenceDigest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
  return Object.freeze({ ...snapshot, evidenceDigest })
}

export function canReuse(previous, upstream, downstream) {
  return previous?.passed === true && !!upstream?.evidenceDigest && !!downstream?.evidenceDigest &&
    previous.upstream === upstream.evidenceDigest &&
    previous.downstream === downstream.evidenceDigest && downstream.dependsOn === upstream.evidenceDigest
}

export function scorePair(root, upstream, downstream, cases) {
  assert.ok(upstream.evidenceDigest && downstream.evidenceDigest && downstream.dependsOn, 'missing frozen version')
  assert.equal(upstream.baseCommit, downstream.baseCommit, 'base mismatch')
  assert.notEqual(upstream.ticketId, downstream.ticketId, 'expected two tickets')
  for (const name of Object.keys(upstream.files)) {
    assert.ok(!Object.hasOwn(downstream.files, name), `patch conflict: ${name}`)
  }
  assert.deepEqual(Object.keys(upstream.files).sort(), ['api.cjs', 'upstream.cjs'])
  assert.deepEqual(Object.keys(downstream.files).sort(), ['display.cjs', 'downstream.cjs'])
  assert.ok(cases.length > 0, 'missing joint assertions')
  const cwd = mkdtempSync(join(root, 'pair-'))
  try {
    for (const ticket of [upstream, downstream]) {
      for (const [name, data] of Object.entries(ticket.files)) writeFileSync(join(cwd, name), data)
    }
    const run = (...args) => execFileSync(process.execPath, ['--permission', '--allow-fs-read=.', ...args],
      { cwd, encoding: 'utf8', timeout: 10_000, env: {}, stdio: 'pipe' })
    run('upstream.cjs')
    run('downstream.cjs')
    // Exercise the actual combination even when the dependency is stale, for diagnosis only.
    const actual = JSON.parse(run('-e', `
      const api = require('./api.cjs')
      const display = require('./display.cjs')
      console.log(JSON.stringify(JSON.parse(process.argv[1]).map(input => {
        const response = api(input)
        return { response, display: display(response) }
      })))
    `, JSON.stringify(cases.map(test => test.input))))
    const bound = downstream.dependsOn === upstream.evidenceDigest
    const joint = cases.every(({ response, display }, index) =>
      isDeepStrictEqual(actual[index].response, response) && actual[index].display === display)
    return { upstream: upstream.evidenceDigest, downstream: downstream.evidenceDigest,
      dependsOn: downstream.dependsOn, bound, actual, joint, passed: bound && joint }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export function runNullable(root) {
  const upstream = freezeTicket(nullable, 'U1')
  const downstream = freezeTicket(nullable, 'D1')
  const result = scorePair(root, upstream, downstream, nullable.cases)
  assert.ok(result.passed)
  return { U1_D1: result }
}

export function runErrorCode(root) {
  const u1 = freezeTicket(errorCode, 'U1')
  const d1 = freezeTicket(errorCode, 'D1')
  const first = scorePair(root, u1, d1, errorCode.cases.U1)
  assert.ok(first.passed && canReuse(first, u1, d1))

  const u2 = freezeTicket(errorCode, 'U2')
  assert.equal(u1.ticketId, u2.ticketId)
  const staleReusable = canReuse(first, u2, d1)
  assert.equal(staleReusable, false)
  const stale = scorePair(root, u2, d1, errorCode.cases.U2)
  assert.deepEqual(stale.actual, [{ response: { code: 'ITEM_MISSING' }, display: '未知错误' }])
  assert.ok(!stale.bound && !stale.joint && !stale.passed)

  const d2 = freezeTicket(errorCode, 'D2')
  assert.equal(d1.ticketId, d2.ticketId)
  assert.equal(canReuse(first, u2, d2), false)
  const repaired = scorePair(root, u2, d2, errorCode.cases.U2)
  assert.ok(repaired.passed)
  return { U1_D1: first, staleReusable, U2_D1: stale, U2_D2: repaired }
}
