import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { FleetRuntime } from '../src/app/runtime.ts'
import { TraceStore } from '../src/app/trace.ts'
import { tempDir } from './support.ts'

it('derives doing and still from the newest trace events', async () => {
  const dir = await tempDir('activity')
  try {
    await mkdir(join(dir, 'traces'), { recursive: true })
    const now = Date.now()
    const write = (id: string, events: object[]) => writeFile(join(dir, 'traces', id + '.jsonl'), events.map(event => JSON.stringify({ ticketId: id, kind: 'codex', attempt: 1, ...event })).join('\n') + '\n')
    await write('doing', [{ at: now, event: 'tool', name: 'run_command', status: 'in_progress' }])
    await write('still', [{ at: now - 100_000, event: 'progress', summary: 'long work' }])
    await write('done', [{ at: now, event: 'tool', name: 'run_command', status: 'completed' }])
    await write('both', [{ at: now - 100_000, event: 'tool', name: 'run_command', status: 'in_progress' }])
    const activity = (FleetRuntime.prototype as any).activity as (this: { traces: TraceStore }, id: string) => object
    const fake = { traces: new TraceStore(dir) }
    expect(activity.call(fake, 'doing')).toEqual({ doing: { name: 'run_command', status: 'in_progress' } })
    expect(activity.call(fake, 'still')).toEqual({ stillAt: now - 100_000 })
    expect(activity.call(fake, 'done')).toEqual({})
    expect(activity.call(fake, 'both')).toEqual({ doing: { name: 'run_command', status: 'in_progress' }, stillAt: now - 100_000 })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
