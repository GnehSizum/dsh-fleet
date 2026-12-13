const assert = require('node:assert/strict')
const { mergeIntervals } = require('./src/merge')
const cases = [
  [[[1,3],[2,6],[8,10],[15,18]], [[1,6],[8,10],[15,18]]],
  [[[5,7],[1,3],[2,4]], [[1,7]]],
  [[[1,4],[2,3]], [[1,4]]],
  [[[1,2],[3,4]], [[1,4]]],
  [[[1,4],[4,5]], [[1,5]]],
  [[], []],
]
for (const [input, expected] of cases) assert.deepEqual(mergeIntervals(input), expected, JSON.stringify(input))
console.log('merge check ok')
