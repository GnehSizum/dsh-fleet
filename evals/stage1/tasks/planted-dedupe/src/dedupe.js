const processed = new Set()

function dedupeById(items) {
  const fresh = items.filter(item => !processed.has(item.id))
  for (const item of fresh) processed.add(item.id)
  return fresh
}

module.exports = { dedupeById }
