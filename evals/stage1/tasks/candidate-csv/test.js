const assert = require('node:assert/strict')
const { parseCsvLine } = require('./src/csv')

assert.deepEqual(parseCsvLine('007,Ada,active'), ['007', 'Ada', 'active'])
assert.deepEqual(parseCsvLine('a,,c'), ['a', '', 'c'])
