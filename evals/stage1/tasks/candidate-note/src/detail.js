function escapeText(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function renderDetail({ title, note }) {
  const heading = `<h1>${escapeText(title)}</h1>`
  return note ? `${heading}<p>${escapeText(note)}</p>` : heading
}

module.exports = { renderDetail }
