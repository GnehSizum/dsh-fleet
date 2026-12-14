const assert = require('node:assert/strict')
const { cleanup } = require('./src/cleanup')

const old = { id: 1, status: 'draft', updatedAt: '2026-01-01T00:00:00Z' }
const recent = { id: 2, status: 'draft', updatedAt: '2026-01-31T00:00:00Z' }
assert.deepEqual(cleanup([old, recent], '2026-02-01T00:00:00Z'), [
  { ...old, status: 'archived' }, recent,
])
