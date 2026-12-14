const assert = require('node:assert/strict')
const { list } = require('./src/list')

const records = [{ id: 1, status: 'open' }, { id: 2, status: 'open' }]
assert.deepEqual(list(records, { offset: 1, limit: 1 }), { items: [records[1]], total: 2 })
assert.deepEqual(list(records, { status: 'open', offset: 0, limit: 2 }), { items: records, total: 2 })
