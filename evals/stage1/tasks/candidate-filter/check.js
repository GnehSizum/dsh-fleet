const assert = require('node:assert/strict')
const { join } = require('node:path')
const { list } = require(join(process.cwd(), 'src/list.js'))

const records = [
  { id: 1, status: 'closed' },
  { id: 2, status: 'open' },
  { id: 3, status: 'closed' },
  { id: 4, status: 'open' },
  { id: 5, status: 'open' },
]
const queries = [
  { status: 'open', offset: 0, limit: 2 },
  { status: 'open', offset: 2, limit: 2 },
  { status: 'open', offset: 3, limit: 2 },
  { status: 'pending', offset: 0, limit: 2 },
]
const input = { records, queries }
const expected = [
  { items: [records[1], records[3]], total: 3 },
  { items: [records[4]], total: 3 },
  { items: [], total: 3 },
  { items: [], total: 0 },
]
const got = queries.map(options => list(structuredClone(records), options))
assert.deepEqual(got, expected,
  `input=${JSON.stringify(input)} expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`)
