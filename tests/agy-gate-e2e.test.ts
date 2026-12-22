import { access, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Scheduler } from '../src/app/scheduler.ts'
import { spawnAcp } from '../src/executors/acp.ts'
import { AgyAdapter } from '../src/executors/agy.ts'
import { TicketStore } from '../src/store/db.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

it.skipIf(process.env.RUN_E2E_AGY !== '1')('live gate: run_command gets allowed and executes', async () => {
  const root = await tempDir('agy-gate')
  const store = new TicketStore(join(root, 'fleet.sqlite'))
  const manager = new WorktreeManager(root)
  const audit: string[] = []
  const original = store.appendAudit.bind(store)
  store.appendAudit = (...args: Parameters<typeof store.appendAudit>) => {
    audit.push(`${String(args[2])} ${String(args[3])}`)
    return original(...args)
  }
  // The real deployment wires a judge; without one every grey-zone command is denied.
  const judge = { review: async () => ({ decision: 'allow' as const, reason: 'e2e permissive judge', cached: false }) }
  const scheduler = new Scheduler(store, new Map([['agy', new AgyAdapter(store, spawnAcp, judge)]]), {
    agyEnabled: true,
    maxConcurrent: 1,
    defaults: new Map([['agy', { sandbox: 'workspace-write', model: 'gemini-4-neon-high', effort: 'high', timeoutMs: 900_000 }]]),
    prepare: async ({ id, repo }, signal) => {
      const { dir, branch } = await manager.create({ ticketId: id, repo, slug: 'gate' }, signal)
      return { cwd: dir, branch }
    },
  })
  try {
    const repo = await makeRepo(root)
    const id = 'gate-e2e'
    const { dir: cwd, branch } = manager.location({ ticketId: id, slug: 'gate' })
    const ticket = store.createTicket({ id, repo, cwd, branch, kind: 'agy', title: 'Gate',
      brief: 'Run the shell command exactly: touch gate.txt. Then confirm the file exists and report ready as JSON.' })
    const result = await scheduler.enqueue(ticket)
    expect(result).toMatchObject({ ok: true, report: { state: 'ready' } })
    await expect(access(join(cwd, 'gate.txt'))).resolves.toBeUndefined()
    const permission = audit.filter((entry) => entry.includes('request_permission'))
    expect(permission.length).toBeGreaterThan(0)
    expect(permission.join('\n')).toContain('allow')
  } finally {
    await scheduler.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
}, 920_000)
