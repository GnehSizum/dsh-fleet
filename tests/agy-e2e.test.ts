import { access, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Scheduler } from '../src/app/scheduler.ts'
import { spawnAcp } from '../src/executors/acp.ts'
import { AgyAdapter } from '../src/executors/agy.ts'
import { TicketStore } from '../src/store/db.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

it.skipIf(process.env.RUN_E2E_AGY !== '1')('runs agy ACP in a real worktree and collects a ready report', async () => {
  const root = await tempDir('agy-e2e')
  const store = new TicketStore(join(root, 'fleet.sqlite'))
  const manager = new WorktreeManager(root)
  // The real deployment wires a judge; without one every grey-zone command is denied.
  const judge = { review: async () => ({ decision: 'allow' as const, reason: 'e2e permissive judge', cached: false }) }
  const scheduler = new Scheduler(store, new Map([['agy', new AgyAdapter(store, spawnAcp, judge)]]), {
    agyEnabled: true,
    maxConcurrent: 1,
    defaults: new Map([['agy', { sandbox: 'workspace-write', timeoutMs: 900_000 }]]),
    prepare: async ({ id, repo }, signal) => {
      const { dir, branch } = await manager.create({ ticketId: id, repo, slug: 'hello-agy' }, signal)
      return { cwd: dir, branch }
    },
  })
  try {
    const repo = await makeRepo(root)
    const id = 'hello-agy-e2e'
    const { dir: cwd, branch } = manager.location({ ticketId: id, slug: 'hello-agy' })
    const model = 'gemini-4-neon-high'
    const ticket = store.createTicket({ id, repo, cwd, branch, kind: 'agy', title: 'Hello',
      model,
      brief: 'Use write_file to create hello_agy.txt in this worktree containing hello. Verify the file and report ready as JSON.' })
    const result = await scheduler.enqueue(ticket)
    expect(result, result.ok ? undefined : `${result.error.code}: ${result.error.message}`).toMatchObject({ ok: true, report: { state: 'ready' } })
    await expect(access(join(cwd, 'hello_agy.txt'))).resolves.toBeUndefined()
    expect(store.latestReport(id)?.state).toBe('ready')
    expect(store.runForTicket(store.getTicket(id)!)).toMatchObject({ model, modelSource: 'ticket', effort: null })
  } finally {
    await scheduler.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
}, 920_000)
