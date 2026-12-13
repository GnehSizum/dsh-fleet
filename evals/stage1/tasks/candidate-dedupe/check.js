const assert = require('node:assert/strict')
const { join } = require('node:path')
const { dedupeById } = require(join(process.cwd(), 'src/dedupe.js'))

const input = [[], [
  { id: 'z', name: 'start' },
  { id: '007', name: 'first' },
  { id: '7', name: 'other' },
  { id: '007', name: 'last' },
]]
const expected = [[], [
  { id: 'z', name: 'start' },
  { id: '007', name: 'first' },
  { id: '7', name: 'other' },
]]
const got = structuredClone(input).map(batch => dedupeById(batch))
assert.deepEqual(got, expected,
  `input=${JSON.stringify(input)} expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`)
