const assert = require('node:assert/strict')
const { clampLimit } = require('./src/clampLimit')
const cases = [[undefined,20],[null,20],[0,20],[-5,20],[1,1],[100,100],[101,100],[3.5,20],['50',20],[NaN,20],[Infinity,20]]
for (const [input, expected] of cases) assert.equal(clampLimit(input), expected, String(input))
console.log('pagination check ok')
