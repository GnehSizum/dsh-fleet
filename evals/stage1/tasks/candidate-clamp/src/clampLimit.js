function clampLimit(value) {
  return Math.min(100, value ?? 20)
}

module.exports = { clampLimit }
