function readPage(records, offset, limit) {
  return { items: records.slice(offset, offset + limit), total: records.length }
}

module.exports = { readPage }
