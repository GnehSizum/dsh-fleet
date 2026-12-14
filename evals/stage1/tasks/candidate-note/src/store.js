function saveTicket({ id, title }) {
  return JSON.stringify({ id, title })
}

function loadTicket(data) {
  return JSON.parse(data)
}

module.exports = { saveTicket, loadTicket }
