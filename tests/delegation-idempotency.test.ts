import type { Context } from '@deepseek-ai/cordis'
import { rm } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { FleetRuntime } from '../src/app/runtime.ts'
import { Config } from '../src/index.ts'
import { tempDir } from './support.ts'

function runtimeWithContext(stateDir: string) {
  let close: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [] }, on: () => () => {},
    effect: (setup: () => () => Promise<void>) => { close = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const runtime = new FleetRuntime(ctx, Config({ stateDir }))
  runtime.mount()
  runtime.control({ paused: true })
  return { runtime, close: () => close?.() ?? Promise.resolve() }
}

it('replays fleet_delegate requestId with the same ticket and rejects changed input', async () => {
  const stateDir = await tempDir('delegate-idempotent')
  let close: (() => Promise<void>) | undefined
  try {
    const first = runtimeWithContext(stateDir)
    close = first.close
    const input = { kind: 'codex' as const, repo: stateDir, brief: 'Stable architecture review', requestId: 'request-1' }
    const issued = first.runtime.delegate(input, new AbortController().signal, 'root-a')
    if (!('ticketId' in issued)) throw new Error('expected a ticketId')
    expect(issued.ticketId).toMatch(/^[0-9a-f-]{36}$/)
    expect(first.runtime.delegate({ ...input }, new AbortController().signal, 'root-a')).toEqual(issued)
    expect(first.runtime.status({}).total).toBe(1)
    expect(first.runtime.delegate({ ...input, brief: 'Changed input' }, new AbortController().signal, 'root-a'))
      .toMatchObject({ status: 409, code: 'request_conflict' })
    expect(first.runtime.status({}).total).toBe(1)
    const otherSession = first.runtime.delegate(input, new AbortController().signal, 'root-b')
    expect(otherSession).not.toEqual(issued)
    expect(first.runtime.status({}).total).toBe(2)
    await first.close()
    close = undefined
    const reopened = runtimeWithContext(stateDir)
    close = reopened.close
    expect(reopened.runtime.delegate({ ...input }, new AbortController().signal, 'root-a')).toEqual(issued)
    expect(reopened.runtime.status({}).total).toBe(2)
  } finally {
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('fleet_cancel rejects stale expected generation without cancelling the ticket', async () => {
  const stateDir = await tempDir('delegate-cancel-fence')
  let close: (() => Promise<void>) | undefined
  try {
    const instance = runtimeWithContext(stateDir)
    close = instance.close
    const issued = instance.runtime.delegate({ kind: 'codex', repo: stateDir, brief: 'cancel fence', requestId: 'cf-1' }, new AbortController().signal, 'root')
    if (!('ticketId' in issued)) throw new Error('expected a ticketId')
    const before = instance.runtime.status({ ticketId: issued.ticketId }).tickets[0]!
    const stale = await instance.runtime.cancel(issued.ticketId, 'too late', { expectedGeneration: before.generation + 1 }, 'root')
    expect(stale).toEqual({ currentGeneration: before.generation })
    expect(instance.runtime.status({ ticketId: issued.ticketId }).tickets[0]!.state).toBe('queued')
  } finally {
    await close?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})
