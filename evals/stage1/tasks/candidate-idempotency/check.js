const assert = require('node:assert/strict')
const { join } = require('node:path')
const { createRecord, listRecords } = require(join(process.cwd(), 'src/idempotency.js'))

const input = [['a', 'Ada'], ['a', 'Ada'], ['b', 'Ada'], ['a', 'Ada']]
const first = { id: 1, key: 'a', name: 'Ada' }
const second = { id: 2, key: 'b', name: 'Ada' }
const expected = { results: [first, first, second, first], records: [first, second] }
const results = input.map(([key, name]) => createRecord(key, name))
const got = { results, records: listRecords() }
assert.deepEqual(got, expected,
  `input=${JSON.stringify(input)} expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`)
