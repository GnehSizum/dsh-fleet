function cleanup(records, now) {
  const cutoff = Date.parse(now) - 30 * 24 * 60 * 60 * 1000
  return records.map(record => {
    if (record.status === 'draft' && Date.parse(record.updatedAt) <= cutoff) {
      return { ...record, status: 'archived' }
    }
    return record
  })
}

module.exports = { cleanup }
