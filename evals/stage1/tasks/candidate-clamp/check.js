const assert = require('node:assert/strict')
const { join } = require('node:path')
const { inspect } = require('node:util')
const { clampLimit } = require(join(process.cwd(), 'src/clampLimit.js'))

const input = [null, 0, -5, 3.5, '50', Infinity, 101]
const expected = [20, 20, 20, 20, 20, 20, 100]
const got = input.map(value => clampLimit(value))
assert.deepEqual(got, expected,
  `input=${inspect(input)} expected=${inspect(expected)} got=${inspect(got)}`)
