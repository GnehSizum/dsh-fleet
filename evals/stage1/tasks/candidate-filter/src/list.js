const { readPage } = require('./store')

function list(records, options) {
  const { status, offset, limit } = options
  const page = readPage(records, offset, limit)
  if (status !== undefined) page.items = page.items.filter(item => item.status === status)
  return page
}

module.exports = { list }
