const assert = require('node:assert/strict')
const { join } = require('node:path')
const { isToday } = require(join(process.cwd(), 'src/timezone.js'))

const input = {
  timeZone: 'Asia/Shanghai',
  now: '2025-12-31T16:30:00Z',
  timestamps: [
    '2025-12-31T15:59:59.999Z',
    '2025-12-31T16:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T15:59:59.999Z',
    '2026-01-01T16:00:00.000Z',
  ],
}
const expected = [false, true, true, true, false]
const got = input.timestamps.map(timestamp => isToday(timestamp, input.now))
assert.deepEqual(got, expected,
  `input=${JSON.stringify(input)} expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`)
