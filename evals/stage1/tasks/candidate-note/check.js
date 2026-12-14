const assert = require('node:assert/strict')
const { join } = require('node:path')
const { saveTicket, loadTicket } = require(join(process.cwd(), 'src/store.js'))
const { renderDetail } = require(join(process.cwd(), 'src/detail.js'))

const legacy = { id: 1, title: '回访' }
const input = { id: 2, title: 'A & B', note: '联系 <客服> & 确认' }
const expected = {
  stored: input,
  detail: '<h1>A &amp; B</h1><p>联系 &lt;客服&gt; &amp; 确认</p>',
  withoutNote: ['<h1>回访</h1>', '<h1>回访</h1>', '<h1>回访</h1>'],
}
const data = saveTicket({ ...input })
const got = {
  stored: JSON.parse(data),
  detail: renderDetail(loadTicket(data)),
  withoutNote: [legacy, { ...legacy, note: null }, { ...legacy, note: '' }]
    .map(record => renderDetail(loadTicket(JSON.stringify(record)))),
}
assert.deepEqual(got, expected,
  `input=${JSON.stringify(input)} expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`)
