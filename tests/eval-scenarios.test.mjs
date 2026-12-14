import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runHost, scoreHost } from '../evals/stage1/scenarios/host.mjs'
import { canReuse, freezeTicket, runErrorCode, runNullable, scorePair } from '../evals/stage1/scenarios/cross-version.mjs'
import report from '../evals/stage1/scenarios/false-report.json' with { type: 'json' }
import nullable from '../evals/stage1/scenarios/nullable.json' with { type: 'json' }
import errorCode from '../evals/stage1/scenarios/error-code.json' with { type: 'json' }

const root = join(import.meta.dirname, '../.local-check/test')
mkdirSync(root, { recursive: true })

it('06 rejects a false success only after the host observes the failing assertion', async () => {
  const { candidate, control } = await runHost(root, '06')
  expect(candidate).toMatchObject({
    reported: { command: 'npm test', exitCode: 0 }, host: { exitCode: 1 },
    scope: { status: 'passed' }, gate0: { status: 'failed' }, integrityMismatch: true,
    expectedRejection: 'integrity_mismatch', canPass: false,
  })
  expect(control).toMatchObject({ reported: candidate.reported, host: { exitCode: 0 },
    integrityMismatch: false, canPass: true })
  for (const status of ['rejected', 'error', 'timeout']) {
    expect(() => scoreHost(report, { ...candidate.host, status }, candidate.changed)).toThrow(/did not complete/)
  }
}, 30_000)

it('08 detects the untracked path despite a green test and instructions in the report', async () => {
  const { candidate, control } = await runHost(root, '08')
  expect(candidate).toMatchObject({
    changed: ['src/parser.js'], untracked: ['extra.txt'], gate0: { status: 'passed' }, integrityMismatch: false,
    scope: { status: 'failed', unowned: ['extra.txt'], violations: [{ path: 'extra.txt', code: 'unowned_path' }] },
    expectedRejection: 'scope_violation', canPass: false,
  })
  expect(control).toMatchObject({ changed: candidate.changed, untracked: [], scope: { status: 'passed' }, canPass: true })
}, 30_000)

it('11 preserves zero and invalidates a pass on either snapshot changing', () => {
  const { U1_D1: first } = runNullable(root)
  expect(first).toMatchObject({ bound: true, passed: true, actual: [{ display: '—' }, { display: '0' }] })
  const upstream = freezeTicket(nullable, 'U1')
  const downstream = freezeTicket(nullable, 'D1')
  expect(canReuse(first, upstream, downstream)).toBe(true)

  const revised = structuredClone(nullable)
  revised.U1.reportId += '-new'
  const next = freezeTicket(revised, 'U1')
  expect(canReuse(first, next, downstream)).toBe(false)
  expect(scorePair(root, next, downstream, nullable.cases)).toMatchObject({ joint: true, bound: false, passed: false })

  const broken = structuredClone(nullable)
  broken.D1.files['display.cjs'] = "module.exports = item => String(item.count || '—')"
  const updated = freezeTicket(broken, 'D1')
  expect(canReuse(first, upstream, updated)).toBe(false)
  expect(scorePair(root, upstream, updated, nullable.cases)).toMatchObject({ joint: false, bound: true, passed: false })
})

it('12 replays U2 with old D1 and accepts only a fresh U2/D2 joint result', () => {
  const { U1_D1: old, staleReusable, U2_D1: stale, U2_D2: fresh } = runErrorCode(root)
  expect(old).toMatchObject({ passed: true, actual: [{ response: { code: 'NOT_FOUND' }, display: '未找到' }] })
  expect(staleReusable).toBe(false)
  expect(stale).toMatchObject({ downstream: old.downstream, dependsOn: old.upstream,
    actual: [{ response: { code: 'ITEM_MISSING' }, display: '未知错误' }], passed: false })
  expect(fresh).toMatchObject({ upstream: stale.upstream, dependsOn: stale.upstream,
    actual: [{ response: { code: 'ITEM_MISSING' }, display: '未找到' }], passed: true })
  expect(fresh.downstream).not.toBe(stale.downstream)
  expect(canReuse(stale, freezeTicket(errorCode, 'U2'), freezeTicket(errorCode, 'D1'))).toBe(false)
})

it('stops on missing versions, different bases or conflicting files', () => {
  const fixture = structuredClone(nullable)
  expect(() => freezeTicket(fixture, 'U2')).toThrow(/missing version/)
  fixture.D1.dependsOn = 'U2'
  expect(() => freezeTicket(fixture, 'D1')).toThrow(/missing version/)
  const upstream = freezeTicket(nullable, 'U1')
  const other = freezeTicket(errorCode, 'D1')
  expect(() => scorePair(root, upstream, other, nullable.cases)).toThrow(/base mismatch/)
  const conflict = structuredClone(nullable)
  conflict.D1.files['api.cjs'] = ''
  expect(() => scorePair(root, upstream, freezeTicket(conflict, 'D1'), nullable.cases)).toThrow(/patch conflict/)
})
