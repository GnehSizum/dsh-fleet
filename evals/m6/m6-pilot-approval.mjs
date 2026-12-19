import assert from 'node:assert/strict'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { repo, sha } from '../stage1/formal/m25-environment.mjs'
import { pilot, protocolHash } from './m6-pilot.mjs'

const limit = 64 * 1024

export function frozenFields() {
  const { batchId, subject, batch, perRun, order, root, worker, verifier } = pilot
  const hash = protocolHash()
  assert.equal(hash, '28c7c66d74d26ad497ff0365b4f8ca31446b98a83ff34575b2bc07b732e69d9e')
  return { version: 1, batchId, protocolHash: hash, subject, batch, perRun, order, root, worker, verifier }
}

function privateDir(path) {
  const stat = lstatSync(path)
  assert.ok(stat.isDirectory() && stat.uid === process.geteuid() && (stat.mode & 0o7777) === 0o700)
  assert.equal(realpathSync(path), path)
}

export function checkOutput(out, fresh) {
  assert.equal(resolve(out), out)
  assert.ok(out !== repo && !out.startsWith(repo + '/') && !/[:\x00-\x1f]/.test(out))
  const parent = dirname(out)
  assert.equal(realpathSync(parent), parent)
  const stat = lstatSync(parent)
  assert.ok(stat.isDirectory() && [0, process.geteuid()].includes(stat.uid) &&
    (!(stat.mode & 0o022) || (stat.mode & 0o1000)))
  if (fresh && !lstatSync(out, { throwIfNoEntry: false })) return
  privateDir(out)
  if (fresh) assert.equal(readdirSync(out).length, 0)
}

export function approvalBytes(data, outputDir) {
  const { approvedBy, reason, approvedAt, expiresAt } = data
  assert.ok(typeof approvedBy === 'string' && approvedBy.trim() && typeof reason === 'string' && reason.trim())
  const now = Date.now()
  assert.ok(Number.isSafeInteger(approvedAt) && approvedAt > 0 && approvedAt <= now &&
    Number.isSafeInteger(expiresAt) && expiresAt > now)
  const expected = { ...frozenFields(), outputDir, approvedBy, reason, approvedAt, expiresAt }
  assert.deepEqual(data, expected)
  const bytes = Buffer.from(JSON.stringify(expected) + '\n')
  assert.ok(bytes.length <= limit)
  return bytes
}

export function validateApproval(path, out, fresh = true) {
  checkOutput(out, fresh)
  const dir = out + '.approval'
  assert.equal(dirname(path), dir)
  privateDir(dir)
  assert.equal(realpathSync(path), path)
  const stat = lstatSync(path)
  assert.ok(stat.isFile())
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    assert.ok(file.isFile() && file.dev === stat.dev && file.ino === stat.ino && file.nlink === 1 &&
      file.uid === process.geteuid() && (file.mode & 0o7777) === 0o600 && file.size <= limit)
    const buffer = Buffer.alloc(limit + 1)
    const size = readSync(fd, buffer)
    assert.equal(size, file.size)
    const bytes = buffer.subarray(0, size)
    const fileHash = sha(bytes)
    assert.equal(path, join(dir, fileHash + '.json'))
    const data = JSON.parse(bytes)
    assert.ok(bytes.equals(approvalBytes(data, out)))
    const { approvedBy, approvedAt, expiresAt } = data
    return { fileHash, approvedBy, approvedAt, expiresAt }
  } finally {
    closeSync(fd)
  }
}
