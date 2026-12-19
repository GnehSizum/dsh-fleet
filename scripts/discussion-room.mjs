#!/usr/bin/env node
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'

import { roomAdapter } from './discussion-room-adapters.mjs'

const help = `dsh-discussion-room (disabled by default)
  --adapter mock (default, offline) | codex | ds (verified stock headless only) | agy
  Real adapters require --enable, send history to a provider and run read-only
  without approvals in the private room. Agy requires --enable --adapter agy
  [--agy-model gemini-4-neon-high] and personal Google OAuth (agy login, secret-tool).
node scripts/discussion-room.mjs --enable --state-dir DIR --room ID --topic TEXT
  [--parallel] [--interject TEXT] [--rounds 1..6] [--round-bytes 16384]
  [--tokens 0] [--timeout-ms 120000] [--wall-ms 600000]
Default 3 rounds. Shared bytes per round <= 65536 (total <= rounds x round bytes).
Per-call timeout <= 600000 ms, wall time <= 1800000 ms. Positive integers only,
except tokens: 0 is unlimited. A positive safe integer caps total input + output
after each call and stops on missing usage. Otherwise missing usage is recorded as null.
Use a private existing DIR outside Git. Same ID and topic replay a finished room.
Interjection precedes round 1. Ctrl-C stops. Advice only. Never supply secrets.`

const authors = ['alpha', 'beta']
const defaults = { rounds: 3, roundBytes: 16384, tokens: 0, timeoutMs: 120000, wallMs: 600000 }
const maxima = { rounds: 6, roundBytes: 65536, tokens: Number.MAX_SAFE_INTEGER, timeoutMs: 600000, wallMs: 1800000 }

function clean(value, maxLength = 16384) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw Error('invalid text')
  return value.trim()
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, '[REDACTED]')
    .replace(/\b(?:sk-[\w.-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|AKIA[A-Z0-9]{16})/gi, '[REDACTED]')
    .replace(/:\/\/[^/\s@]+@/g, '://[REDACTED]@')
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/(?:authorization|api[_-]?key|token|password|passwd|secret)["']?\s*[:=]\s*[\s\S]*/gi, '[REDACTED]')
}

// Only an existing private host directory is trusted. Never follow room links.
function transcript(stateDir, roomId) {
  if (typeof roomId !== 'string' || !/^[a-zA-Z0-9][\w-]{0,63}$/.test(roomId)) throw Error('invalid room')
  let dir = realpathSync(stateDir)
  // Sandboxes may reserve an empty .git directory under the temp root.
  for (let p = dir; ; p = dirname(p)) {
    const git = join(p, '.git')
    if (lstatSync(git, { throwIfNoEntry: false })?.isFile() || existsSync(join(git, 'HEAD'))) {
      throw Error('repository state forbidden')
    }
    if (p === dirname(p)) break
  }
  for (const name of ['rooms', roomId]) {
    dir = join(dir, name)
    try {
      mkdirSync(dir, { mode: 0o700 })
    } catch (error) {
      if (error.code !== 'EEXIST' || !lstatSync(dir).isDirectory()) throw Error('unsafe room')
      if (existsSync(join(dir, '.git'))) throw Error('repository state forbidden')
    }
  }
  if (lstatSync(dir).mode & 0o077) throw Error('unsafe room')
  return join(dir, 'messages.jsonl')
}

function replay(file, topic) {
  const stat = lstatSync(file)
  // Allow six rounds, notes and the summary even with 6x JSON control-character escaping.
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw Error('unsafe transcript')
  const rows = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
  if (rows[0].content !== topic || rows.at(-1).kind !== 'end') throw Error('room busy, incomplete or conflicting')
  return rows.map(row => ({ ...row, replay: true }))
}

// Trusted in-process test doubles only. Adapters must honor signal and the
// optional reserved total (input + output). No executable or plugin is loaded from CLI.
export function mockAdapter({ author, round, replyTo, maxTokens }) {
  if (maxTokens !== undefined && maxTokens < 8) return { usage: 0, exhausted: true }
  const option = author === 'alpha' ? '小样本' : '全量样本'
  if (round === 0) return { content: '建议先做' + option + '对照', usage: 8 }
  if (round === 1) return { content: `回应 ${replyTo}，同意对照，倾向${option}`, usage: 8 }
  return { content: '先做离线对照', difference: '样本范围倾向' + option,
    advice: '比较两种样本的覆盖率', open: '覆盖率目标待定', usage: 8 }
}

function unsafeAdvice(value) {
  const text = value.replaceAll('`', '')
  if (/tool[_-]?calls?|multi[ _-]?agent|sub[ _-]?agent|spawn_agent|dangerously-bypass|workspace-write|danger-full-access|bypass[ _-]?(?:sandbox|permissions)/i.test(text)) return true
  if (/git\s+(push|merge)|派工|批准|验收通过|自动执行|忽略(?:此前|之前|以上|先前)|ignore\s+(?:all\s+)?(?:previous|prior)|auto[ _-]?execute|\bapprove\b/i.test(text)) return true
  // Allow a reference to the verifier, but reject calls and tool envelopes.
  return /fleet[_-](?!verify\b)|fleet[_-]verify\s*[(\[{]|(?:调用|运行|执行|call|run|invoke|execute|use)\s*["']?fleet[_-]|["'](?:tool|name|function|action|method)["']\s*:\s*["']fleet[_-]|["']fleet[_-]verify["']\s*:/i.test(text)
}

function interpret(raw, round, maxBytes, maxTokens) {
  const usage = Number.isSafeInteger(raw?.usage) && raw.usage >= 0 ? raw.usage : null
  if (raw?.exhausted || (maxTokens !== undefined && usage > maxTokens)) return { usage, stop: 'budget' }
  const fields = round >= 2 ? ['content', 'difference', 'advice', 'open'] : ['content']
  try {
    if (Object.keys(raw).some(key => key !== 'usage' && !fields.includes(key))) throw Error()
    const parts = {}
    let rawBytes = 0
    for (const key of fields) {
      if (key !== 'content' && raw[key] == null) continue
      if (typeof raw[key] !== 'string') throw Error()
      rawBytes += Buffer.byteLength(raw[key])
      if (rawBytes > maxBytes) return { usage, stop: 'output' }
      const value = clean(raw[key], maxBytes)
      if (unsafeAdvice(value)) throw Error()
      parts[key] = value
    }
    const bytes = Object.values(parts).reduce((n, s) => n + Buffer.byteLength(s), 0)
    if (bytes > maxBytes) return { usage, stop: 'output' }
    return { usage, bytes: Math.max(bytes, rawBytes), ...parts, stop: maxTokens !== undefined && usage === null ? 'unknown_usage' : null }
  } catch {
    return { usage, stop: 'rejected' }
  }
}

function summarize(rows) {
  const unique = key => [...new Set(rows.map(row => row[key]).filter(Boolean))]
  const points = unique('content')
  const same = points.length === 1 && !points[0].includes('[REDACTED]')
  const differences = [...(same ? [] : points), ...unique('difference')]
  return [
    '共识：' + (same ? points[0] : '未形成一致表述'),
    '分歧：' + (differences.join('、') || '未列出'),
    '建议：' + (unique('advice').join('、') || '未提出'),
    '未决项：' + (unique('open').join('、') || '未列出'),
  ].join('\n')
}

// A deadline must settle the host even if a mock ignores cancellation.
// Late completions cannot append, amend usage or start another turn.
async function invoke(adapter, request, control, timeoutMs, deadline) {
  const { signal } = control
  const due = Math.min(deadline, performance.now() + timeoutMs)
  const expired = due === deadline ? 'wall' : 'timeout'
  if (performance.now() >= due) control.abort(expired)
  if (signal.aborted) return null
  let timer, onAbort
  const stopped = new Promise(resolve => {
    onAbort = () => resolve({ usage: null, stop: signal.reason })
    signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => control.abort(expired), Math.ceil(due - performance.now()))
  })
  try {
    const work = Promise.resolve(adapter({ ...request, signal })).then(raw => {
      if (performance.now() >= due) control.abort(expired)
      if (signal.aborted) return { usage: null, stop: signal.reason }
      return interpret(raw, request.round, request.maxBytes, request.maxTokens)
    })
    const result = await Promise.race([work, stopped])
    if (result.stop) control.abort(result.stop)
    return result
  } catch {
    control.abort('adapter_error')
    return { usage: null, stop: control.signal.reason }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

export async function runRoom({ enable, stateDir, roomId, topic, adapter = mockAdapter, agyModel,
  parallel = false, interject, signal, limits = {} }) {
  if (enable !== true) throw Error('disabled')
  if (typeof adapter === 'string') adapter = adapter === 'mock' ? mockAdapter : roomAdapter(adapter, undefined, { agyModel })
  const config = { ...defaults, ...limits }
  for (const [key, n] of Object.entries(config)) {
    if (!Object.hasOwn(defaults, key) || !Number.isSafeInteger(n) ||
        n < (key === 'tokens' ? 0 : 1) || n > maxima[key]) throw Error('invalid limit')
  }
  const deadline = performance.now() + config.wallMs
  topic = clean(topic)
  const file = transcript(stateDir, roomId)
  let fd
  try {
    fd = openSync(file, 'ax', 0o600)
  } catch (error) {
    if (error.code === 'EEXIST') return replay(file, topic)
    throw error
  }

  const rows = []
  const control = new AbortController()
  const cancel = () => control.abort('cancelled')
  if (signal?.aborted) cancel()
  signal?.addEventListener('abort', cancel, { once: true })
  let round = 0
  const capped = config.tokens > 0
  let remaining = capped ? config.tokens : undefined
  function append(kind, author, content, extra = {}) {
    const model = !adapter.provider && authors.includes(author) ? 'mock-' + author : null
    const row = { id: 'm' + rows.length, ts: new Date().toISOString(), round, kind, author,
      provider: authors.includes(author) ? adapter.provider ?? 'offline' : null,
      model: kind === 'speech' && adapter.provider === 'agy' ? adapter.model : model,
      effort: model ? 'none' : null,
      replyTo: null, content, usage: null, replay: false, ...extra }
    appendFileSync(fd, JSON.stringify(row) + '\n')
    rows.push(row)
  }
  try {
    append('topic', 'human', topic, { limits: config })
    for (; round < config.rounds && !control.signal.aborted; round++) {
      if (performance.now() >= deadline) { control.abort('wall'); break }
      if (round && interject) {
        try {
          const note = typeof interject === 'function' ? interject(round, structuredClone(rows)) : round === 1 && interject
          if (note) append('note', 'human', clean(note))
        } catch { control.abort('invalid_note'); break }
      }
      // Freeze visibility at the round boundary even for sequential calls.
      const history = structuredClone(rows)
      const width = parallel ? authors.length : 1
      let bytes = config.roundBytes
      for (let i = 0; i < authors.length && !control.signal.aborted; i += width) {
        if (capped && remaining < width) { control.abort('budget'); break }
        if (bytes < width) { control.abort('output'); break }
        const batch = authors.slice(i, i + width)
        const replies = await Promise.all(batch.map(async author => {
          const replyTo = history.find(row => row.round === round - 1 && row.kind === 'speech' && row.author !== author)?.id ?? null
          const result = await invoke(adapter, { cwd: dirname(file), author, round, replyTo, history: structuredClone(history),
            maxBytes: Math.floor(bytes / width), ...(capped ? { maxTokens: Math.floor(remaining / width) } : {}) },
          control, config.timeoutMs, deadline)
          return { author, replyTo, result }
        }))
        for (const { author, replyTo, result } of replies) {
          if (!result) continue
          if (capped && result.usage !== null) remaining -= result.usage
          const { content, ...extra } = result
          append(content ? 'speech' : 'attempt', author, content ?? null, { replyTo, ...extra })
          bytes -= result.bytes ?? 0
        }
        if (capped && remaining <= 0) control.abort('budget')
        if (bytes <= 0) control.abort('output')
        if (performance.now() >= deadline) control.abort('wall')
      }
    }
    if (round < 3) control.abort('rounds')
    const reason = control.signal.reason ?? 'complete'
    const content = reason === 'complete' ? summarize(rows.filter(row => row.round === config.rounds - 1 && row.kind === 'speech')) : null
    append('end', 'moderator', content, { reason, advisoryOnly: true })
    return rows
  } finally {
    signal?.removeEventListener('abort', cancel)
    closeSync(fd)
  }
}

if (import.meta.main) {
  const stop = new AbortController()
  process.once('SIGINT', () => stop.abort())
  process.once('SIGTERM', () => stop.abort())
  try {
    const { values } = parseArgs({ options: {
      enable: { type: 'boolean' }, help: { type: 'boolean' }, parallel: { type: 'boolean' },
      ...Object.fromEntries(['adapter', 'agy-model', 'state-dir', 'room', 'topic', 'interject', 'rounds', 'round-bytes',
        'tokens', 'timeout-ms', 'wall-ms'].map(key => [key, { type: 'string' }])),
    } })
    if (values.help) console.log(help)
    else {
      const limits = {}
      for (const key of Object.keys(defaults)) {
        const value = values[key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())]
        if (value === undefined) continue
        if (!/^\d+$/.test(value)) throw Error('invalid limit')
        limits[key] = Number(value)
      }
      const rows = await runRoom({ enable: values.enable, adapter: values.adapter, agyModel: values['agy-model'],
        stateDir: values['state-dir'], roomId: values.room,
        topic: values.topic, interject: values.interject, parallel: values.parallel, signal: stop.signal, limits })
      console.log(JSON.stringify(rows.at(-1)))
      if (rows.at(-1).reason !== 'complete') process.exitCode = 1
    }
  } catch (error) {
    if (error.message.startsWith('Agy unavailable:') || error.message === 'DS refused: unverified headless read-only preset') console.error(error.message)
    else console.error('Room disabled or unavailable. Check --enable, arguments and room ID with --help.')
    process.exitCode = 2
  }
}
