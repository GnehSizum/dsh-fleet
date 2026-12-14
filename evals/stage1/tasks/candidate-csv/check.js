const assert = require('node:assert/strict')
const { join } = require('node:path')
const { parseCsvLine } = require(join(process.cwd(), 'src/csv.js'))

const input = ['a,"b,c",d', '"say ""hi""",x', 'a,b,', '007,"Lee, ""Jo""",\r\n']
const expected = [['a', 'b,c', 'd'], ['say "hi"', 'x'], ['a', 'b', ''], ['007', 'Lee, "Jo"', '']]
const got = input.map(line => parseCsvLine(line))
assert.deepEqual(got, expected,
  `input=${JSON.stringify(input)} expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`)
