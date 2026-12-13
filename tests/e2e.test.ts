import { access, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Scheduler } from '../src/app/scheduler.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import { TicketStore } from '../src/store/db.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

it.skipIf(process.env.RUN_E2E !== '1')('runs Codex in a real worktree and collects a ready report', async () => {
  const dir = await tempDir('e2e')
  const store = new TicketStore(join(dir, 'fleet.sqlite'))
  const manager = new WorktreeManager(dir)
  const scheduler = new Scheduler(store, new Map([['codex', new CodexAdapter(join(dir, 'runs'))]]), {
    maxConcurrent: 1, defaults: new Map([['codex', { sandbox: 'workspace-write', timeoutMs: 240_000 }]]),
    prepare: async ({ id, repo }, signal) => {
      const { dir, branch } = await manager.create({ ticketId: id, repo, slug: 'hello' }, signal)
      return { cwd: dir, branch }
    },
  })
  try {
    const repo = await makeRepo(dir)
    const id = 'hello-e2e'
    const { dir: cwd, branch } = manager.location({ ticketId: id, slug: 'hello' })
    const model = process.env.FLEET_E2E_CODEX_MODEL
    const ticket = store.createTicket({ id, repo, cwd, branch, kind: 'codex', title: 'Hello',
      model, effort: 'low',
      brief: 'Create hello.txt containing hello, verify that the file exists, and report ready.' })
    const result = await scheduler.enqueue(ticket)
    expect(result).toMatchObject({ ok: true, report: { state: 'ready' } })
    await expect(access(join(cwd, 'hello.txt'))).resolves.toBeUndefined()
    expect((await manager.diff({ dir: cwd })).status).toContain('?? hello.txt')
    expect(store.latestReport(id)?.state).toBe('ready')
    expect(store.getTicket(id)?.externalId).toBeTruthy()
    expect(store.runForTicket(store.getTicket(id)!)).toMatchObject({ effort: 'low', effortSource: 'ticket',
      ...(model && { model, modelSource: 'ticket' }) })
  } finally {
    await scheduler.close()
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 250_000)
