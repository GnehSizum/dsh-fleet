const assert = require('node:assert/strict')
const { dedupeById } = require('./src/dedupe')

assert.deepEqual(dedupeById([{ id: 'b' }, { id: 'a' }]), [{ id: 'b' }, { id: 'a' }])
assert.deepEqual(dedupeById([{ id: 'd' }, { id: 'a' }, { id: 'c' }, { id: 'b' }]), [
  { id: 'd' }, { id: 'c' },
])
