const records = []

function createRecord(key, name) {
  const record = { id: records.length + 1, key, name }
  records.push(record)
  return record
}

function listRecords() {
  return records.slice()
}

module.exports = { createRecord, listRecords }
