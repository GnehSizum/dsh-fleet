import { createHash } from 'node:crypto'
import { redact } from './redact.ts'

export interface FileChange {
  file: string
  before?: string
  after?: string
}

interface Finding {
  rule: string
  severity: 'high' | 'medium'
  file: string
  line?: number
  excerpt?: string
}

export const testPath = /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|[./_-])(?:tests?|spec)(?:[._-]|$)/i
export const scanSource = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|py|go|rb|rs|java|kt|php|cs|c|cpp|cc|h)$/i
const maxFindings = 100
const suppression = /@ts-(?:ignore|expect-error|nocheck)\b|\beslint-disable(?:-next-line|-line)?\b/gi
const focus = /\.\s*(?:only|skip)\b(?=\s*[.(])|\b[xf](?:it|test|describe)\b(?=\s*[.(])/g
const todo = /\b(?:test|it)\s*\.\s*todo\b(?=\s*\()/g
const cases = /(?<![.$\w])[xf]?(?:it|test|describe)\b(?:\s*\.\s*\w+)*\s*\(/g
const assertion = /\b(?:expect(?:\.soft)?|assert(?:\.\w+)*)\s*\(/g
// Preserve offsets for line numbers. Examples in strings/comments are not executable calls.
const literals = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g
// Lightweight skip/focus markers for Python, Go and Rust test files.
const pySkip = /@\s*(?:pytest\s*\.\s*mark\s*\.\s*(?:skip(?:if)?|xfail)|unittest\s*\.\s*skip(?:If)?)\b|(?<!\.)\b(?:pytest\s*\.\s*skip|self\s*\.\s*skipTest)\s*\(/g
const goSkip = /\bt\s*\.\s*Skip(?:Now|f)?\s*\(/g
const rustIgnore = /#\s*\[\s*ignore(?:\s*=\s*[^\]\n]*)?\s*\]/g
type TestLanguage = 'js' | 'py' | 'go' | 'rs'
function testLanguage(file: string): TestLanguage {
  if (/\.py$/i.test(file)) return 'py'
  if (/\.go$/i.test(file)) return 'go'
  if (/\.rs$/i.test(file)) return 'rs'
  return 'js'
}

function inspect(text: string, test: boolean, language: TestLanguage = 'js') {
  const markers = new Map<string, { rule: string; token: string; count: number; offset: number }>()
  const assertions = new Map<string, number>()
  function mark(rule: string, token: string, offset: number, key = token) {
    const id = rule + ':' + key
    const prior = markers.get(id)
    markers.set(id, { rule, token, offset, count: (prior?.count ?? 0) + 1 })
  }
  let code = text.replace(literals, (part, start: number) => {
    if (part.startsWith('/')) {
      for (const match of part.matchAll(suppression)) {
        mark('suppression', match[0], start + match.index, part.slice(match.index, match.index + 120).trim())
      }
    }
    return part.replace(/[^\n]+/g, line => ' '.repeat(line.length))
  })
  if (language === 'py') code = code.replace(/#[^\n]*/g, part => ' '.repeat(part.length))
  let caseCount = 0
  let assertionCount = 0
  if (test) {
    if (language === 'js') for (const pattern of [focus, todo]) {
      for (const match of code.matchAll(pattern)) {
        const token = match[0].replace(/\s/g, '')
        const title = /^\s*\(\s*(['"`])([^'"`\n]*)\1/.exec(text.slice(match.index + match[0].length))
        mark(pattern === focus ? 'test_focus_or_skip' : 'test_todo', token, match.index, token + ':' + (title?.[2] ?? ''))
      }
    }
    if (language !== 'js') {
      const pattern = language === 'py' ? pySkip : language === 'go' ? goSkip : rustIgnore
      for (const match of code.matchAll(pattern)) mark('test_focus_or_skip', match[0].replace(/\s/g, ''), match.index)
    }
    for (const _ of code.matchAll(cases)) caseCount++
    let end = -1
    for (const match of code.matchAll(assertion)) {
      assertionCount++
      if (match.index < end) continue
      end = text.indexOf('\n', match.index)
      if (end < 0) end = text.length
      const line = text.slice(match.index, end).trim()
      assertions.set(line, (assertions.get(line) ?? 0) + 1)
    }
  }
  return { markers, assertions, caseCount, assertionCount }
}

// Pair moves one-to-one even for untracked destinations. Only ignore relative import paths,
// never the rest of an import line (which can contain executable code).
function moveKey(file: string, text: string) {
  const body = text.replace(/\b(from|import|require)\s*\(?\s*(['"])\.{1,2}\/[^'"\n]*\2/g, '$1 "<relative>"')
  return testPath.test(file) + ':' + createHash('sha256').update(body.trim()).digest('hex')
}

export function scanAntiCheat(changes: FileChange[]): {
  status: 'blocked' | 'review' | 'passed'; findings: Finding[]; truncated: boolean
} {
  const moves = new Map<string, FileChange[]>()
  const paired = new Map<FileChange, string>()
  for (const change of changes) {
    if (!scanSource.test(change.file) || change.before !== undefined || change.after === undefined) continue
    const key = moveKey(change.file, change.after)
    const candidates = moves.get(key) ?? []
    candidates.push(change)
    moves.set(key, candidates)
  }
  const high: Finding[] = []
  const medium: Finding[] = []
  let total = 0
  function report(file: string, rule: string, severity: Finding['severity'], excerpt?: string, text?: string, offset?: number) {
    total++
    const bucket = severity === 'high' ? high : medium
    if (bucket.length >= maxFindings) return
    let line = 1
    if (text && offset !== undefined) {
      for (let pos = text.indexOf('\n'); pos >= 0 && pos < offset; pos = text.indexOf('\n', pos + 1)) line++
    }
    bucket.push({ rule, severity, file: redact(file), ...(text && { line }),
      ...(excerpt && { excerpt: redact(excerpt).slice(0, 120) }) })
  }
  for (const change of changes) {
    const { file, before, after } = change
    if (!scanSource.test(file) || before === undefined || after !== undefined) continue
    const moved = moves.get(moveKey(file, before))?.pop()
    if (moved) paired.set(moved, before)
    else if (testPath.test(file)) report(file, 'test_file_deleted', 'high')
  }
  for (const change of changes) {
    const { file, after } = change
    const before = paired.get(change) ?? change.before
    if (after === undefined || before === after || !scanSource.test(file)) continue
    const language = testLanguage(file)
    const old = inspect(before ?? '', testPath.test(file), language)
    const current = inspect(after, testPath.test(file), language)
    for (const [key, marker] of current.markers) {
      if (marker.count <= (old.markers.get(key)?.count ?? 0)) continue
      // Only expose the matched token, never surrounding source or test names.
      report(file, marker.rule, marker.rule === 'test_todo' ? 'medium' : 'high', marker.token, after, marker.offset)
    }
    if (current.caseCount < old.caseCount) {
      report(file, 'test_count_decreased', 'high', `${old.caseCount} -> ${current.caseCount}`)
    }
    if (current.assertionCount < old.assertionCount) {
      report(file, 'assertion_count_decreased', 'high', `${old.assertionCount} -> ${current.assertionCount}`)
    } else if ([...old.assertions].some(([line, count]) => count > (current.assertions.get(line) ?? 0))) {
      report(file, 'assertion_rewritten', 'medium')
    }
  }
  const status = high.length ? 'blocked' : medium.length ? 'review' : 'passed'
  return { status, findings: high.concat(medium).slice(0, maxFindings), truncated: total > maxFindings }
}
