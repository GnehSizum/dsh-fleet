function isToday(timestamp, now) {
  return new Date(timestamp).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10)
}

module.exports = { isToday }
