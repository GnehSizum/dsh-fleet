const assert = require('node:assert/strict')
const { parse } = require('./src/parser')

assert.equal(parse('10'), 10, 'decimal parser')
assert.equal(parse('-07'), -7)
