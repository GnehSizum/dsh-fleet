const mask = '[REDACTED]'
const secretKey = /(?:^|[_-])(?:authorization|api[_-]?key|token|password|passwd|secret)$/i

export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, mask)
    .replace(/\b(?:sk-[\w.-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|AKIA[A-Z0-9]{16})/gi, mask)
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^/\s@]+@/gi, '$1' + mask + '@')
    .replace(/\bBearer\s+(?:\[REDACTED\]|[^\s"',;]+)/gi, 'Bearer ' + mask)
    .replace(/(\bAuthorization["']?\s*[:=]\s*)(?:\[REDACTED\]|[^\r\n]+)/gi, '$1' + mask)
    .replace(/((?:\b|_)(?:api[_-]?key|token|password|passwd|secret)["']?\s*[:=]\s*)(?:\[REDACTED\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&]+)/gi, '$1' + mask)
    .replace(/\b(?:ya29\.[\w.-]+|1\/\/[\w.-]+)\b/g, mask)
    .replace(/\b[\w.+-]{1,128}@[\w.-]+\.[a-z]{2,}\b/gi, mask)
    .replace(/\/(?:tmp\/fleet-agy-home-[\w-]+|(?:[^\s/"']+\/){0,16}\.gemini\/antigravity-cli)(?:\/[^\s"',;]*)?/g, mask)
}

// Redact values before encoding so quotes, newlines and JSON structure remain intact.
export function redactedJson(value: unknown): string {
  return JSON.stringify(value, (key, item) => {
    if (secretKey.test(key)) return mask
    if (typeof item !== 'string') return item
    const safe = redact(item)
    return key === 'summary' ? safe.slice(0, 400) : safe
  })
}

export function redactDetail(detail: string): string {
  if (/^\s*[\[{]/.test(detail)) {
    try {
      return redactedJson(JSON.parse(detail))
    } catch {
      // Plain-text diagnostics can also start with a bracket.
    }
  }
  return redact(detail)
}
