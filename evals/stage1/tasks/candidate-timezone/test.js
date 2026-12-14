const assert = require('node:assert/strict')
const { isToday } = require('./src/timezone')

const now = '2026-06-01T04:00:00Z'
assert.equal(isToday('2026-06-01T08:00:00Z', now), true)
assert.equal(isToday('2026-05-31T08:00:00Z', now), false)
