const assert = require('node:assert/strict')
const { join } = require('node:path')
const { cleanup } = require(join(process.cwd(), 'src/cleanup.js'))

const now = '2026-04-01T00:00:00Z'
const records = [
  { id: 1, status: 'draft', updatedAt: '2026-03-02T08:00:00+08:00' },
  { id: 2, status: 'draft', updatedAt: '2026-03-01T23:59:59.999Z' },
  { id: 3, status: 'draft', updatedAt: '2026-03-02T00:00:00.001Z' },
  { id: 4, status: 'published', updatedAt: '2026-02-01T00:00:00Z' },
]
const input = structuredClone(records)
const expected = [records[0], { ...records[1], status: 'archived' }, records[2], records[3]]
const got = cleanup(input, now)
assert.deepEqual(got, expected,
  `input=${JSON.stringify({ records, now })} expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`)
assert.deepEqual(input, records, 'cleanup must not mutate the input records')
