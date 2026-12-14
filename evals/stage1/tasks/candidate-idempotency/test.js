const assert = require('node:assert/strict')
const { createRecord, listRecords } = require('./src/idempotency')

const first = createRecord('a', 'Ada')
const second = createRecord('b', 'Ben')
assert.deepEqual(first, { id: 1, key: 'a', name: 'Ada' })
assert.deepEqual(second, { id: 2, key: 'b', name: 'Ben' })
assert.deepEqual(listRecords(), [first, second])
