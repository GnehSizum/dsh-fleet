const assert = require('node:assert/strict')
const { clampLimit } = require('./src/clampLimit')

assert.equal(clampLimit(), 20)
assert.equal(clampLimit(50), 50)
assert.equal(clampLimit(100), 100)
