import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { sha } from '../evals/stage1/formal/m25-environment.mjs'
import { approvalBytes, checkOutput, frozenFields, validateApproval } from '../evals/m6/m6-pilot-approval.mjs'

export function approve({ out, approvedBy, reason, ttlMs = 3 * 3_600_000 }) {
  checkOutput(out, true)
  assert.ok(Number.isSafeInteger(ttlMs) && ttlMs > 0)
  const approvedAt = Date.now()
  const bytes = approvalBytes({ ...frozenFields(), outputDir: out, approvedBy, reason,
    approvedAt, expiresAt: approvedAt + ttlMs }, out)
  // Reserve one approval namespace per output, even if the expiry or reason changes.
  const dir = out + '.approval'
  mkdirSync(dir, { mode: 0o700 })
  const path = join(dir, sha(bytes) + '.json')
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true })
  return { path, ...validateApproval(path, out) }
}

export function main(args) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    out: { type: 'string' }, 'approved-by': { type: 'string' }, reason: { type: 'string' }, 'ttl-ms': { type: 'string' },
  } })
  assert.equal(tokens.length, Object.keys(values).length)
  const ttl = values['ttl-ms']
  if (ttl !== undefined) assert.match(ttl, /^[1-9]\d*$/)
  return approve({ out: values.out, approvedBy: values['approved-by'], reason: values.reason,
    ttlMs: ttl === undefined ? undefined : Number(ttl) })
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))))
  } catch {
    console.error('M6 approval refused. Check arguments, private output and existing approval directory.')
    process.exitCode = 1
  }
}
