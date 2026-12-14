const assert = require('node:assert/strict')
const { parse } = require('./src/parse')

assert.equal(parse('10'), 10, 'decimal parser')
