import { access, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildPrompt } from '../src/app/prompt.ts'
import type { StartSpec } from '../src/executors/adapter.ts'
import { CodexAdapter } from '../src/executors/codex.ts'
import { WorktreeManager } from '../src/worktree/manager.ts'
import { makeRepo, tempDir } from './support.ts'

it.skipIf(process.env.RUN_E2E !== '1')('resumes a real Codex thread and recalls the file from the first turn', async () => {
  const dir = await tempDir('resume-e2e')
  try {
    const repo = await makeRepo(dir)
    const ticketId = 'resume-e2e'
    const { dir: cwd } = await new WorktreeManager(dir).create({ repo, ticketId, slug: 'resume' })
    const adapter = new CodexAdapter(join(dir, 'runs'))
    const file = 'resume-thread-proof.txt'
    const spec: StartSpec = {
      ticketId, mode: 'implement', cwd, prompt: buildPrompt(`Create ${file} containing hello and return a ready report.`, cwd),
      // Codex needs its auto-review to approve edits in exec mode; `-s` alone blocks writes.
      sandbox: 'workspace-write', autoReview: true, timeoutMs: 240_000,
      model: process.env.FLEET_E2E_CODEX_MODEL, effort: 'low',
      signal: new AbortController().signal, onEvent: () => {},
    }
    const first = await adapter.start(spec)
    const initial = await first.done
    expect(initial, JSON.stringify(initial)).toMatchObject({ ok: true, report: { state: 'ready' } })
    await expect(access(join(cwd, file))).resolves.toBeUndefined()
    expect(first.externalId).toBeTruthy()

    const second = await adapter.resume({ ...spec, prompt: buildPrompt(
      'What file did you just create? Answer from our prior conversation without using tools. Include its filename in the ready report summary.',
      cwd,
    ) }, first.externalId)
    const resumed = await second.done
    expect(resumed, JSON.stringify(resumed)).toMatchObject({ ok: true, report: { state: 'ready', summary: expect.stringContaining(file) } })
    expect(second.externalId).toBe(first.externalId)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 500_000)
