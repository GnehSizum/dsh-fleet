const assert = require('node:assert/strict')
const { saveTicket, loadTicket } = require('./src/store')
const { renderDetail } = require('./src/detail')

const ticket = { id: 1, title: '回访' }
assert.deepEqual(loadTicket(saveTicket(ticket)), ticket)
assert.equal(renderDetail(ticket), '<h1>回访</h1>')
assert.equal(renderDetail({ ...ticket, note: '明天' }), '<h1>回访</h1><p>明天</p>')
