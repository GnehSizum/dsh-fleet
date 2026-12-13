import * as fs from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TraceStore, type TraceEvent } from '../src/app/trace.ts'
import { tempDir } from './support.ts'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, readSync: vi.fn(fs.readSync) }
})

let dir: string
let trace: TraceStore

beforeEach(async () => {
  dir = await tempDir('trace')
  trace = new TraceStore(dir)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function writeTrace(contents: string) {
  await mkdir(join(dir, 'traces'))
  await writeFile(join(dir, 'traces', 'ticket-a.jsonl'), contents)
}

function readWholeTrace(contents: string, limit: number): TraceEvent[] {
  const events: TraceEvent[] = []
  const lines = contents.trimEnd().split('\n')
  for (let index = lines.length - 1; index >= 0 && events.length < limit; index--) {
    try {
      events.push(JSON.parse(lines[index]) as TraceEvent)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return events
}

it('appends JSON lines in event order and reads newest first after reopening', async () => {
  trace.append('ticket-a', { kind: 'codex', event: 'delegate', attempt: 0 })
  trace.append('ticket-a', { kind: 'codex', event: 'started', attempt: 1 })
  const lines = await readFile(join(dir, 'traces', 'ticket-a.jsonl'), 'utf8')
  const stored = lines.trimEnd().split('\n').map((line) => JSON.parse(line))
  expect(stored).toEqual([
    { ticketId: 'ticket-a', kind: 'codex', event: 'delegate', attempt: 0, at: expect.any(Number) },
    { ticketId: 'ticket-a', kind: 'codex', event: 'started', attempt: 1, at: expect.any(Number) },
  ])
  expect(trace.size('ticket-a')).toBe(Buffer.byteLength(lines))
  expect(new TraceStore(dir).read('ticket-a')).toEqual(stored.reverse())
})

it('applies the default and maximum limits and returns only the latest entries', () => {
  for (let attempt = 1; attempt <= 505; attempt++) trace.append('ticket-a', { kind: 'agy', event: 'launch', attempt })
  expect(trace.read('ticket-a')).toHaveLength(50)
  expect(trace.read('ticket-a', 2).map(({ attempt }) => attempt)).toEqual([505, 504])
  const capped = trace.read('ticket-a', 1_000)
  expect(capped).toHaveLength(500)
  expect(capped.at(-1)?.attempt).toBe(6)
})

it('returns empty traces for missing or invalid ticket IDs', () => {
  for (const id of ['missing-ticket', '../ticket-a', '']) {
    expect(trace.read(id)).toEqual([])
    expect(trace.size(id)).toBe(0)
  }
})

it.each(['', '{invalid}\n{"partial":', ' \n\u3000\n'])('returns no events for trace %j', async (contents) => {
  await writeTrace(contents)
  expect(trace.read('ticket-a')).toEqual([])
})

it('decodes a UTF-8 character split across read blocks in a line without a final newline', async () => {
  const blockSize = 64 * 1024
  const row = JSON.stringify({ ticketId: 'ticket-a', event: 'tool', kind: 'codex', attempt: 1, name: '中文' })
  const beforeSplit = Buffer.byteLength(row.slice(0, row.indexOf('中'))) + 1
  const contents = row + ' '.repeat(blockSize + beforeSplit - Buffer.byteLength(row))
  await writeTrace(contents)
  expect(trace.read('ticket-a')).toEqual([JSON.parse(row)])
})

it('matches full reads of a long multilingual trace while reading only the necessary tail blocks', async () => {
  const rows = Array.from({ length: 10_000 }, (_, attempt) => JSON.stringify({
    ticketId: 'ticket-a', at: attempt, kind: 'codex', event: 'tool', attempt, name: '进度', status: '处理中'.repeat(16),
  }))
  const contents = `${rows.join('\n')}\n{"status":"未完成`
  const size = Buffer.byteLength(contents)
  expect(size).toBeGreaterThan(1024 * 1024)
  await writeTrace(contents)
  const read = vi.mocked(fs.readSync)
  for (const [limit, maxBlocks] of [[50, 1], [500, 3]]) {
    read.mockClear()
    const expected = readWholeTrace(contents, limit)
    expect(expected).toHaveLength(limit)
    expect(trace.read('ticket-a', limit)).toEqual(expected)
    const bytesRead = read.mock.results.reduce((total, result) => total + Number(result.value), 0)
    expect(bytesRead).toBeGreaterThan(0)
    expect(bytesRead).toBeLessThanOrEqual(maxBlocks * 64 * 1024)
  }
})
