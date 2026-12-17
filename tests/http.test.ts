import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { rm } from 'node:fs/promises'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { fleetRoute } from '../src/app/http.ts'
import { createModelCatalog } from '../src/app/model-catalog.ts'
import { defaultSections, defaultVersions } from '../src/app/prompt.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import { attachTools } from '../src/app/tools.ts'
import type { FleetHealth } from '../src/app/health.ts'
import { Config } from '../src/index.ts'
import type { JudgeSettings, JudgeSettingsView } from '../src/app/judge-settings.ts'
import type { FleetQuota } from '../src/app/quota.ts'
import { TicketStore } from '../src/store/db.ts'
import { tempDir } from './support.ts'

const endpoint = { host: '127.0.0.1', port: 3080, protocol: 'http:' as const }
const prefix = '/fleet/api/tickets'
const batchReadPath = '/fleet/api/batch/read'
const controlPath = '/fleet/api/control'
const judgePath = '/fleet/api/judge'
const promptPath = '/fleet/api/prompt'
const healthPath = '/fleet/api/health'
const headers = { host: '127.0.0.1:3080', 'x-fleet-request': '1' }
const controlView = {
  paused: false, limits: { maxConcurrent: 4, pools: { codex: 2, agy: 2, ds: 2 } },
  load: { active: 1, byKind: { codex: 0, agy: 0, ds: 1 }, queued: 3 },
}
const defaults: JudgeSettings = {
  enabled: true, provider: 'deepseek-account', model: 'deepseek-flash', timeoutMs: 3_000, cacheTtlMs: 600_000,
  onUnavailable: 'deny', l3Enabled: true, l3TimeoutMs: 15_000,
}
const judgeView: JudgeSettingsView = { settings: defaults, defaults, from: 'defaults' }

function fixture(server = endpoint, runtime?: Pick<FleetRuntime, 'promptSettings' | 'updatePromptSettings' |
  'modelCatalog' | 'modelSettings' | 'updateModelSettings' | 'sessionModelSettings' | 'updateSessionModelSettings'>) {
  const fleet = {
    status: vi.fn<Parameters<typeof fleetRoute>[1]['status']>(() => ({ tickets: [], total: 0 })),
    evidence: vi.fn<FleetRuntime['evidence']>(),
    detail: vi.fn<Parameters<typeof fleetRoute>[1]['detail']>(),
    cancel: vi.fn<FleetRuntime['cancel']>(async () => ({ cancelled: true })),
    answer: vi.fn<Parameters<typeof fleetRoute>[1]['answer']>(),
    retry: vi.fn<Parameters<typeof fleetRoute>[1]['retry']>(),
    appendInput: vi.fn<Parameters<typeof fleetRoute>[1]['appendInput']>(),
    retryDelivery: vi.fn<FleetRuntime['retryDelivery']>(),
    recheck: vi.fn<Parameters<typeof fleetRoute>[1]['recheck']>(),
    markRead: vi.fn<Parameters<typeof fleetRoute>[1]['markRead']>(),
    acknowledge: vi.fn<FleetRuntime['acknowledge']>(),
    markBatchRead: vi.fn<FleetRuntime['markBatchRead']>(),
    control: vi.fn<Parameters<typeof fleetRoute>[1]['control']>(() => controlView),
    health: vi.fn<Parameters<typeof fleetRoute>[1]['health']>(),
    quota: vi.fn<Parameters<typeof fleetRoute>[1]['quota']>(),
    externalRuns: vi.fn<Parameters<typeof fleetRoute>[1]['externalRuns']>(),
    judgeSettings: vi.fn(() => judgeView),
    updateJudgeSettings: vi.fn<Parameters<typeof fleetRoute>[1]['updateJudgeSettings']>((update) => ({ ...defaults, ...update })),
    resetJudgeSettings: vi.fn(() => defaults),
    promptSettings: vi.fn(runtime?.promptSettings.bind(runtime)),
    updatePromptSettings: vi.fn(runtime?.updatePromptSettings.bind(runtime)),
    modelCatalog: runtime?.modelCatalog ?? createModelCatalog({} as Context, '', async () => ''),
    modelSettings: vi.fn(runtime?.modelSettings.bind(runtime)),
    updateModelSettings: vi.fn(runtime?.updateModelSettings.bind(runtime)),
    sessionModelSettings: vi.fn(runtime?.sessionModelSettings.bind(runtime)),
    updateSessionModelSettings: vi.fn(runtime?.updateSessionModelSettings.bind(runtime)),
  }
  const route = fleetRoute(server, fleet)
  return {
    fleet,
    async call(url: string, options: {
      method?: string; body?: string; headers?: IncomingHttpHeaders; remoteAddress?: string
    } = {}) {
      const req = Object.assign(Readable.from(options.body ? [options.body] : []), {
        method: options.method ?? 'GET', url, headers: options.headers ?? headers,
        socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
      }) as unknown as IncomingMessage
      const writeHead = vi.fn()
      const end = vi.fn()
      await route.handler(req, { writeHead, end } as unknown as ServerResponse)
      return { status: writeHead.mock.calls[0]?.[0], payload: JSON.parse(end.mock.calls[0]?.[0]) }
    },
  }
}

it('requires a loopback same-origin POST to recheck a ticket and forwards its outcome or conflict', async () => {
  const { fleet, call } = fixture()
  const path = `${prefix}/ticket%20one/recheck`
  const method = 'POST'
  expect((await call(path)).status).toBe(404)
  expect((await call(path, { method, headers: { host: headers.host } })).status).toBe(403)
  expect((await call(path, { method, headers: { ...headers, origin: 'http://localhost:3080' } })).status).toBe(403)
  expect((await call(path, { method, remoteAddress: '192.0.2.1' })).status).toBe(403)
  expect(fleet.recheck).not.toHaveBeenCalled()

  fleet.recheck.mockResolvedValueOnce({ status: 409, body: { error: 'Ticket has no current run' } })
  expect(await call(path, { method })).toEqual({ status: 409,
    payload: { error: 'Ticket has no current run', code: 'recheck_conflict', ticketId: 'ticket one' } })
  fleet.recheck.mockResolvedValueOnce({ status: 500, body: { error: 'Fixture internal failure' } })
  expect(await call(path, { method })).toEqual({ status: 500, payload: {
    error: 'Could not enqueue the rechecked ticket', code: 'recheck_enqueue_failed', ticketId: 'ticket one',
  } })
  const body = { state: 'blocked', probe: 'alive', reason: 'Process is alive' } as const
  fleet.recheck.mockResolvedValueOnce({ status: 200, body })
  expect(await call(path, { method, headers: { ...headers, origin: 'http://127.0.0.1:3080' } }))
    .toEqual({ status: 200, payload: body })
  expect(fleet.recheck.mock.calls).toEqual([['ticket one'], ['ticket one'], ['ticket one']])
})

it('returns safe 500 responses with the decoded ticket ID when available', async () => {
  const { fleet, call } = fixture()
  const error = new Error('Fixture internal detail')
  fleet.detail.mockImplementationOnce(() => { throw error })
  fleet.health.mockRejectedValueOnce(error)
  const payload = { error: 'Fleet operation failed', code: 'internal_error' }
  expect(await call(`${prefix}/ticket%20one`)).toEqual({ status: 500, payload: { ...payload, ticketId: 'ticket one' } })
  expect(await call(healthPath)).toEqual({ status: 500, payload: { ...payload, ticketId: null } })
})

it('serves degraded health only to authorized GET requests without waiting on health from the ticket list', async () => {
  const { fleet, call } = fixture()
  const result: FleetHealth = {
    status: 'degraded', checkedAt: 123,
    executors: { codex: { available: true }, agy: { available: false, reason: 'not_found' }, ds: { available: true } },
    circuit: { codex: { open: true, until: 456 }, agy: { open: false }, ds: { open: false } },
    queue: { queued: 0, oldestWaitMs: null },
    lastFailure: { ticketId: 'a', title: 'Example', summary: 'Failed', at: 120 },
  }
  expect((await call(healthPath, { headers: { host: headers.host } })).status).toBe(403)
  expect((await call(healthPath, { headers: { ...headers, origin: 'http://localhost:3080' } })).status).toBe(403)
  expect((await call(healthPath, { remoteAddress: '192.0.2.1' })).status).toBe(403)
  expect((await call(healthPath, { method: 'POST' })).status).toBe(404)
  expect(fleet.health).not.toHaveBeenCalled()

  const probe = Promise.withResolvers<FleetHealth>()
  fleet.health.mockReturnValueOnce(probe.promise)
  const health = call(healthPath)
  expect(await call(prefix)).toMatchObject({ status: 200 })
  probe.resolve(result)
  expect(await health).toEqual({ status: 200, payload: result })
})

it('serves cached or forced quota data with the same origin checks', async () => {
  const path = '/fleet/api/quota'
  const { fleet, call } = fixture()
  const payload: FleetQuota = {
    codex: { status: 'expired', checkedAt: 123 }, agy: { status: 'error', error: 'timeout', checkedAt: 123 },
    ds: { status: 'ok', checkedAt: 100, balances: [{ currency: 'CNY', total: '12.40' }] },
  }
  fleet.quota.mockResolvedValue(payload)
  expect((await call(path, { headers: { host: headers.host } })).status).toBe(403)
  expect((await call(path, { headers: { ...headers, origin: 'http://localhost:3080' } })).status).toBe(403)
  expect((await call(path, { headers: { ...headers, 'sec-fetch-site': 'same-site' } })).status).toBe(403)
  expect((await call(path, { remoteAddress: '192.0.2.1' })).status).toBe(403)
  expect((await call(path, { method: 'POST', headers: { host: headers.host } })).status).toBe(403)
  expect(fleet.quota).not.toHaveBeenCalled()
  expect(await call(path, { headers: { ...headers, origin: 'http://127.0.0.1:3080' } })).toEqual({ status: 200, payload })
  expect(fleet.quota).toHaveBeenLastCalledWith(false)
  expect(await call(path, { method: 'POST' })).toEqual({ status: 200, payload })
  expect(fleet.quota).toHaveBeenLastCalledWith(true)
  expect(await call(path + '?source=agy', { method: 'POST' })).toEqual({ status: 200, payload })
  expect(fleet.quota).toHaveBeenLastCalledWith(true, 'agy')
  for (const query of ['?source=other', '?source=', '?source=agy&source=ds']) {
    expect((await call(path + query, { method: 'POST' })).status).toBe(400)
  }
  expect(fleet.quota).toHaveBeenCalledTimes(3)
})

it('serves only authorized GET requests for the global external-run counts', async () => {
  const path = '/fleet/api/external'
  const { fleet, call } = fixture()
  const payload = { count: 3, byKind: { codex: 2, agy: 1 }, checkedAt: 123, state: 'ok' as const }
  fleet.externalRuns.mockResolvedValue(payload)
  expect((await call(path, { headers: { host: headers.host } })).status).toBe(403)
  expect((await call(path, { headers: { ...headers, origin: 'http://localhost:3080' } })).status).toBe(403)
  expect((await call(path, { headers: { ...headers, 'sec-fetch-site': 'same-site' } })).status).toBe(403)
  expect((await call(path, { remoteAddress: '192.0.2.1' })).status).toBe(403)
  expect((await fixture({ ...endpoint, host: '0.0.0.0' }).call(path)).status).toBe(403)
  expect((await call(path, { method: 'POST' })).status).toBe(404)
  expect(fleet.externalRuns).not.toHaveBeenCalled()
  expect(await call(path, { headers: { ...headers, origin: 'http://127.0.0.1:3080' } })).toEqual({ status: 200, payload })
  expect(fleet.externalRuns).toHaveBeenCalledWith()
  const unknown = { count: 0, byKind: { codex: 0, agy: 0 }, checkedAt: 456, state: 'unavailable' as const,
    error: 'Could not scan external processes' }
  fleet.externalRuns.mockResolvedValueOnce(unknown)
  expect(await call(path)).toEqual({ status: 200, payload: unknown })
})

it('serves model defaults and applies revision-checked field clears and group resets across runtimes', async () => {
  const stateDir = await tempDir('model-api')
  const cleanup: (() => Promise<void>)[] = []
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { cleanup.push(setup()) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const config = Config({ stateDir, codex: { model: 'profile-codex', effort: 'medium' }, deliver: { enabled: false } })
  const path = '/fleet/api/models'
  try {
    const unavailable = createModelCatalog(ctx, config.ds.provider, async () => { throw new Error('unavailable') })
    const first = new FleetRuntime(ctx, config, undefined, unavailable)
    first.mount()
    const { call } = fixture(endpoint, first)
    const post = (body: object) => call(path, { method: 'POST', body: JSON.stringify(body) })
    expect(await call(path, { headers: { host: headers.host } })).toMatchObject({ status: 403 })
    expect(await call(path)).toMatchObject({ status: 200, payload: {
      settings: { revision: 0 }, revision: 0,
      defaults: { codex: { model: 'profile-codex', effort: 'medium' }, agy: { model: 'gemini-4-neon-high' },
        ds: { model: 'deepseek-flash', effort: config.ds.reasoningEffort } },
      suggestions: { codex: ['profile-codex'], agy: ['gemini-4-neon-high'], ds: ['deepseek-flash'] },
      catalog: { codex: [], agy: [], ds: [] },
      catalogStatus: { codex: { state: 'error', updatedAt: null, error: expect.any(String) },
        agy: { state: 'error', updatedAt: null, error: expect.any(String) },
        ds: { state: 'error', updatedAt: null, error: expect.any(String) } },
      effective: { codex: { model: 'profile-codex', effort: 'medium', modelSource: 'config', effortSource: 'config' } },
    } })
    for (const invalid of [{ codex: { model: 'x'.repeat(121) } }, { ds: { effort: 'persistent' } },
      { agy: { effort: 'low' } }, { expectedRevision: -1 }]) {
      expect(await post(invalid)).toMatchObject({ status: 400 })
    }
    const agy = { model: 'panel-agy' }
    expect(await post({ expectedRevision: 0, codex: { model: ' panel-codex ', effort: 'max' }, agy })).toMatchObject({
      status: 200, payload: { settings: { revision: 1, codex: { model: 'panel-codex', effort: 'max' }, agy },
        suggestions: { codex: ['profile-codex', 'panel-codex'], agy: ['panel-agy'], ds: ['deepseek-flash'] },
        effective: { codex: { model: 'panel-codex', effort: 'max', modelSource: 'panel', effortSource: 'panel' } } },
    })
    const reopened = new FleetRuntime(ctx, config, undefined, unavailable)
    reopened.mount()
    expect(reopened.modelSettings()).toEqual((await call(path)).payload)
    expect(await post({ expectedRevision: 0, codex: null })).toEqual({
      status: 409, payload: { error: 'revision_conflict', code: 'revision_conflict', ticketId: null, revision: 1 },
    })
    expect(await post({ expectedRevision: 1, codex: { model: '  ' }, ds: { model: 'panel-ds', effort: 'low' } })).toMatchObject({
      status: 200, payload: { settings: { codex: { effort: 'max' }, revision: 2 }, effective: {
        codex: { model: 'profile-codex', effort: 'max', modelSource: 'config', effortSource: 'panel' },
      } },
    })
    expect(await post({ expectedRevision: 2, codex: null, ds: { effort: '' } })).toMatchObject({ status: 200 })
    expect(reopened.modelSettings()).toMatchObject({ settings: { agy, ds: { model: 'panel-ds' }, revision: 3 }, effective: {
      codex: { model: 'profile-codex', effort: 'medium', modelSource: 'config', effortSource: 'config' },
      ds: { model: 'panel-ds', effort: config.ds.reasoningEffort, modelSource: 'panel', effortSource: 'config' },
    } })
    expect(reopened.modelSettings().settings.codex).toBeUndefined()
  } finally {
    for (const close of cleanup.reverse()) await close()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('validates session IDs and persists isolated model changes, clears and revision-checked resets', async () => {
  const stateDir = await tempDir('session-model-api')
  const cleanup: (() => Promise<void>)[] = []
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { cleanup.push(setup()) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const config = Config({ stateDir, codex: { model: 'profile', effort: 'medium' }, deliver: { enabled: false } })
  const path = '/fleet/api/session/models'
  try {
    const run = vi.fn(async (tool: string) => tool === 'agy' ? 'agy-id\tAgy model\n' : JSON.stringify({ models: [
      { slug: 'codex-id', display_name: 'Codex model', visibility: 'list', supported_reasoning_levels: [{ effort: 'ultra' }] },
    ] }))
    const modelCatalog = createModelCatalog(ctx, config.ds.provider, run)
    const catalog = { codex: [{ id: 'codex-id', name: 'Codex model', efforts: ['ultra'] }],
      agy: [{ id: 'agy-id', name: 'Agy model' }], ds: [] }
    const runtime = new FleetRuntime(ctx, config, undefined, modelCatalog)
    runtime.mount()
    const { call } = fixture(endpoint, runtime)
    const post = (body: object) => call(path, { method: 'POST', body: JSON.stringify(body) })
    const get = (session: string) => call(path + '?session=' + encodeURIComponent(session))
    const reset = (body?: object) => call(path + '/reset?session=first', {
      method: 'POST', body: body && JSON.stringify(body),
    })
    for (const session of ['', ' ', 'x'.repeat(129), '..', '../other', 'a/b', 'a\\b', 'x%2fy', 'a\n']) {
      expect(await get(session)).toMatchObject({ status: 400 })
      expect(await post({ session })).toMatchObject({ status: 400 })
      expect(await call(path + '/reset?session=' + encodeURIComponent(session), { method: 'POST' })).toMatchObject({ status: 400 })
    }
    expect(await call(path)).toMatchObject({ status: 400 })
    expect(await call(path + '?session=first&session=second')).toMatchObject({ status: 400 })
    expect(await post({ session: 'first', agy: { effort: 'low' } })).toMatchObject({ status: 400 })
    expect(await call(path + '?session=first', { headers: { host: headers.host } })).toMatchObject({ status: 403 })
    expect(await call(path, { method: 'POST', headers: { ...headers, origin: 'https://example.invalid' } })).toMatchObject({ status: 403 })
    expect(await call(path + '/reset?session=first', { method: 'POST', remoteAddress: '192.0.2.1' })).toMatchObject({ status: 403 })
    expect(run).not.toHaveBeenCalled()

    const panel = { codex: { model: 'panel' } }
    expect(runtime.updateModelSettings(panel).status).toBe(200)
    const inherited = { model: 'panel', effort: 'medium', modelSource: 'panel', effortSource: 'config' }
    expect(await get('first')).toMatchObject({
      status: 200, payload: { settings: {}, revision: 0, panel, defaults: { codex: { model: 'profile', effort: 'medium' } },
        effective: { codex: inherited }, catalog,
        catalogStatus: { codex: { state: 'ok', updatedAt: expect.any(Number) },
          agy: { state: 'ok', updatedAt: expect.any(Number) }, ds: { state: 'error', updatedAt: null } } },
    })
    const agy = { model: 'session-agy' }
    const saved = await post({ session: 'first', codex: { model: ' session ', effort: 'low' }, ds: { effort: 'ultra' }, agy, expectedRevision: 0 })
    expect(saved).toMatchObject({ status: 200, payload: {
      revision: 1, settings: { codex: { model: 'session', effort: 'low' }, ds: { effort: 'ultra' }, agy },
      effective: { codex: { model: 'session', effort: 'low', modelSource: 'session', effortSource: 'session' },
        agy: { model: 'session-agy', effort: null, modelSource: 'session', effortSource: null } },
    } })
    const db = new DatabaseSync(join(stateDir, 'fleet.sqlite'))
    try {
      db.exec(`INSERT INTO tickets (id, title, brief, kind, repo, cwd, branch, state, attempts, model, created_at, updated_at)
        VALUES ('historical', 'History', '', 'codex', '', '', '', 'done', 0, 'ticket-only', 0, 0)`)
      const insert = db.prepare(`INSERT INTO runs (run_id, ticket_id, generation, kind, host_id, started_at, model)
        VALUES (?, 'historical', ?, ?, 'test', ?, ?)`)
      insert.run('old', 0, 'ds', 0, 'outside-window')
      for (let at = 1; at < 98; at++) insert.run('legacy-' + at, at, 'codex', at, null)
      insert.run('initial', 98, 'codex', 98, 'initial-run')
      insert.run('most-recent', 99, 'codex', 99, 'latest-run')
      insert.run('fallback', 100, 'agy', 99, 'agy-run')
      insert.run('reserved', 101, 'codex', null, 'not-started')
    } finally {
      db.close()
    }
    const suggestions = {
      codex: ['profile', 'panel', 'session', 'latest-run', 'initial-run'],
      agy: ['session-agy', 'agy-run'], ds: ['deepseek-flash'],
    }
    expect(await get('second')).toMatchObject({ status: 200, payload: {
      settings: {}, revision: 0, effective: { codex: inherited }, suggestions,
    } })
    expect(await call('/fleet/api/models')).toMatchObject({ status: 200, payload: { suggestions, catalog } })
    expect(run).toHaveBeenCalledTimes(2)
    const reopened = new FleetRuntime(ctx, config, undefined, modelCatalog)
    reopened.mount()
    expect(reopened.sessionModelSettings('first')).toEqual({ ...saved.payload, suggestions })
    const conflict = { status: 409, payload: { error: 'revision_conflict', code: 'revision_conflict', ticketId: null, revision: 1 } }
    expect(await post({ session: 'first', codex: null, expectedRevision: 0 })).toEqual(conflict)
    expect(await reset({ expectedRevision: 0 })).toEqual(conflict)
    expect(await post({ session: 'first', codex: { model: '  ' }, agy: null, expectedRevision: 1 })).toMatchObject({
      status: 200, payload: { revision: 2, settings: { codex: { effort: 'low' } },
        effective: { codex: { ...inherited, effort: 'low', effortSource: 'session' } } },
    })
    expect(reopened.sessionModelSettings('first').settings).toEqual({ codex: { effort: 'low' }, ds: { effort: 'ultra' } })
    expect(await reset()).toMatchObject({ status: 200, payload: {
      settings: {}, revision: 3, panel, effective: { codex: inherited },
    } })
    expect(await post({ session: 'first', codex: { effort: 'high' }, expectedRevision: 0 })).toMatchObject({ status: 409 })
    expect(reopened.sessionModelSettings('first').settings).toEqual({})
  } finally {
    for (const close of cleanup.reverse()) await close()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it.each(['retry', 'input'] as const)('validates and protects the %s route and returns runtime results', async (action) => {
  const { fleet, call } = fixture()
  const method = 'POST'
  const url = `${prefix}/ticket%2Da/${action}`
  const valid = { requestId: 'request-a', ...(action === 'input' && { text: ` ${'中'.repeat(3_998)}\n` }) }
  const body = JSON.stringify(valid)
  const handler = action === 'retry' ? fleet.retry : fleet.appendInput
  const result = { ticketId: 'ticket-a', requestId: 'request-a', generation: 2 }
  handler.mockReturnValueOnce({ status: 200, result }).mockReturnValueOnce({ status: 409 }).mockReturnValueOnce({ status: 404 })

  expect((await call(url)).status).toBe(404)
  expect((await call(url, { method, body, headers: { host: headers.host } })).status).toBe(403)
  expect((await call(url, { method, body, headers: { ...headers, origin: 'http://localhost:3080' } })).status).toBe(403)
  expect((await call(url, { method, body, remoteAddress: '192.0.2.1' })).status).toBe(403)
  for (const invalid of ['{', '{}', JSON.stringify({ ...valid, requestId: ' ' }),
    JSON.stringify({ ...valid, text: '   ' }), JSON.stringify({ ...valid, text: 'a'.repeat(4_001) })]) {
    expect((await call(url, { method, body: invalid })).status).toBe(400)
  }
  expect(handler).not.toHaveBeenCalled()
  expect(await call(url, { method, body })).toEqual({ status: 200, payload: result })
  expect(handler).toHaveBeenCalledWith('ticket-a', valid)
  expect(await call(url, { method, body })).toMatchObject({ status: 409,
    payload: { code: 'continuation_conflict', ticketId: 'ticket-a' } })
  expect((await call(`${prefix}/missing/${action}`, { method, body })).status).toBe(404)
})

it('returns the ticket list and looks up detail by decoded ticket ID', async () => {
  const { fleet, call } = fixture()
  const ticket = {
    id: 'ticket-a', title: 'Example', kind: 'codex', mode: 'implement', state: 'queued', acknowledged: false,
    brief: 'Example', repo: '/repo', cwd: '/repo', branch: 'fleet/example', attempts: 0, generation: 0, createdAt: 1, updatedAt: 1,
  } as const
  const detail = { ticket, cost: undefined, review: null, permissions: [], runElapsedMs: null, elapsedMs: 0, action: { kind: 'cancel' as const, disabledReason: null }, report: null, reportId: null, delivery: null, audit: [], trace: [],
    usage: { inputTokens: null, outputTokens: null, totalTokens: null }, usageByRun: [] }
  fleet.detail.mockReturnValueOnce(detail)
  expect(await call(prefix)).toEqual({ status: 200, payload: { tickets: [], total: 0, offset: 0, limit: 50 } })
  expect(await call(`${prefix}/ticket%2Da`)).toEqual({
    status: 200, payload: detail,
  })
  expect(fleet.detail).toHaveBeenCalledWith('ticket-a')
  expect((await call(`${prefix}/missing`)).status).toBe(404)
})

it('passes filters and a bounded page to the runtime', async () => {
  const { fleet, call } = fixture()
  const repo = '/work/仓库 + #1'
  fleet.status.mockReturnValueOnce({ tickets: [], total: 4, repos: [repo] })
  const q = '摘要 + 100%'
  expect(await call(`${prefix}?state=ended&kind=ds&repo=${encodeURIComponent(repo)}&includeRepos=true&q=${encodeURIComponent(q)}&offset=20&limit=501`))
    .toEqual({ status: 200, payload: { tickets: [], total: 4, repos: [repo], offset: 20, limit: 200 } })
  expect(fleet.status).toHaveBeenLastCalledWith({ state: 'ended', kind: 'ds', repo, includeRepos: true, q, offset: 20, limit: 200 })
  expect(await call(`${prefix}?limit=9007199254740992`))
    .toEqual({ status: 200, payload: { tickets: [], total: 0, offset: 0, limit: 200 } })
  expect((await call(`${prefix}?state=blocked&q=${'中'.repeat(200)}`)).status).toBe(200)
  expect((await call(`${prefix}?needs=true&kind=ds`)).status).toBe(200)
  expect(fleet.status).toHaveBeenLastCalledWith({ needs: true, kind: 'ds', offset: 0, limit: 50 })
})

it('returns repository choices on empty pages and scopes them to the requested session', async () => {
  const stateDir = await tempDir('repo-api')
  let stop: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { stop = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  try {
    const runtime = new FleetRuntime(ctx, Config({ stateDir }))
    runtime.mount()
    runtime.control({ paused: true })
    const { fleet, call } = fixture()
    fleet.status.mockImplementation(runtime.status.bind(runtime))
    const list = async (query: string) => (await call(`${prefix}?includeRepos=true&${query}`)).payload
    expect(await list('needs=true')).toMatchObject({ total: 0, repos: [] })
    const repos = ['/a + #1', '/b']
    for (const repo of repos) {
      runtime.delegate({ kind: 'codex', repo, brief: 'Test' }, new AbortController().signal, repo === '/b' ? 'two' : 'one')
    }
    expect(await list('needs=true')).toMatchObject({ total: 0, repos })
    expect(await list('session=two&state=done')).toMatchObject({ total: 0, repos: ['/b'] })
    expect(await list(`repo=${encodeURIComponent(repos[0])}&limit=1`)).toMatchObject({
      total: 1, repos, tickets: [{ repo: repos[0] }],
    })
  } finally {
    await stop?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('maps session to initiatorSession and combines it with needs, state and kind', async () => {
  const { fleet, call } = fixture()
  const initiatorSession = 'session-示例+1'
  const ticket = {
    id: 'ticket-a', title: 'Example', repo: '/repo', kind: 'ds', mode: 'implement', state: 'blocked', stage: 'attention', acknowledged: false,
    usage: { inputTokens: null, outputTokens: null, totalTokens: null },
    initiatorSession, review: null, generation: 1, currentRunId: 'run', elapsedMs: 0, runElapsedMs: 0, summary: null, model: null, effort: null,
  } as const
  fleet.status.mockReturnValueOnce({ tickets: [ticket], total: 1, running: 0 })
  expect(await call(`${prefix}?session=${encodeURIComponent(initiatorSession)}&needs=true&state=blocked&kind=ds`)).toEqual({
    status: 200, payload: { tickets: [ticket], total: 1, running: 0, offset: 0, limit: 50 },
  })
  expect(fleet.status).toHaveBeenLastCalledWith({
    initiatorSession, needs: true, state: 'blocked', kind: 'ds', offset: 0, limit: 50,
  })
  expect((await call(`${prefix}?session=${'a'.repeat(128)}`)).status).toBe(200)
})

it('forwards cluster and direct ticket queries', async () => {
  const { fleet, call } = fixture()
  expect((await call(`${prefix}?session=one&cluster=true&limit=50`)).status).toBe(200)
  expect(fleet.status).toHaveBeenLastCalledWith({ initiatorSession: 'one', cluster: true, limit: 50, offset: 0 })
  expect((await call(`${prefix}?ticketId=selected&limit=1`)).status).toBe(200)
  expect(fleet.status).toHaveBeenLastCalledWith({ ticketId: 'selected', limit: 1, offset: 0 })
  expect((await call(`${prefix}?cluster=true`)).status).toBe(400)
})

it.each([
  'state=unknown', 'state=all', 'kind=unknown', 'kind=', 'limit=0', 'limit=-1', 'limit=1.5',
  'repo=', 'repo=relative', 'repo=/a&repo=/b', 'repo=/a%00b', 'includeRepos=false',
  'limit=', 'offset=-1', 'offset=2e3', 'offset=9007199254740992', 'needs=false', `q=${'中'.repeat(201)}`,
  'session=', 'session=%20', 'session=two+words', 'session=a%00b', 'session=%FF', 'session=a&session=b',
  `session=${'a'.repeat(129)}`,
])('rejects invalid ticket query %s before calling the runtime', async (query) => {
  const { fleet, call } = fixture()
  expect((await call(`${prefix}?${query}`)).status).toBe(400)
  expect(fleet.status).not.toHaveBeenCalled()
})

it('cancels via POST with optional reason and rejects malformed JSON', async () => {
  const { fleet, call } = fixture()
  const url = `${prefix}/ticket-a/cancel`
  const post = { method: 'POST', headers: { ...headers, origin: 'http://127.0.0.1:3080' } }
  expect(await call(url, { ...post, body: '{"reason":"Done"}' })).toEqual({ status: 200, payload: { cancelled: true } })
  expect(fleet.cancel).toHaveBeenLastCalledWith('ticket-a', 'Done', {})
  expect((await call(url, post)).status).toBe(200)
  expect(fleet.cancel).toHaveBeenLastCalledWith('ticket-a', 'Cancelled from Fleet panel', {})
  expect((await call(url, { ...post, body: '{' })).status).toBe(400)
  expect((await call(url)).status).toBe(404)
  expect(fleet.cancel).toHaveBeenCalledTimes(2)
})

it('posts an answer, preserves the supplied text and maps stale and unknown attention', async () => {
  const { fleet, call } = fixture()
  const url = `${prefix}/ticket%2Da/answer`
  const body = { attentionId: 'question', requestId: 'request', answer: '  Keep the original\ntext.  ' }
  const post = { method: 'POST', body: JSON.stringify(body) }
  const result = { ticketId: 'ticket-a', attentionId: 'question', requestId: 'request', generation: 2 }
  fleet.answer.mockReturnValueOnce({ status: 200, result }).mockReturnValueOnce({ status: 409 }).mockReturnValueOnce({ status: 404 })
  expect(await call(url, post)).toEqual({ status: 200, payload: result })
  expect(fleet.answer).toHaveBeenLastCalledWith('ticket-a', body)
  expect(await call(url, post)).toMatchObject({ status: 409,
    payload: { code: 'attention_conflict', ticketId: 'ticket-a' } })
  expect((await call(url, post)).status).toBe(404)
  expect((await call(url, { ...post, body: JSON.stringify({ ...body, answer: '  ' }) })).status).toBe(400)
  expect((await call(url, { ...post, body: JSON.stringify({ ...body, answer: '界'.repeat(44_000) }) })).status).toBe(400)
  expect((await call(url, { ...post, body: JSON.stringify({ ...body, global: true }) })).status).toBe(400)
  expect((await call(url, { ...post, body: JSON.stringify({ answer: 'Yes' }) })).status).toBe(400)
  expect((await call(url)).status).toBe(404)
  expect(fleet.answer).toHaveBeenCalledTimes(3)
})

it('applies identical answer fields and UTF-8 body limits through HTTP and fleet_answer', async () => {
  const { fleet, call } = fixture()
  const tools = new Map<string, ToolDefinition>()
  const agent = {
    id: 'root', session: { header: { id: 'root' } },
    ctx: { tools: { register(tool: ToolDefinition) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } } },
  } as unknown as Agent
  const detach = attachTools(agent, fleet as unknown as FleetRuntime)
  try {
    const ticketId = 'ticket-a'
    const base = { attentionId: 'question', requestId: 'request', answer: ' 界\n' }
    const result = { ticketId, attentionId: base.attentionId, requestId: base.requestId, generation: 2 }
    fleet.answer.mockReturnValue({ status: 200, result })
    const limit = base.answer + 'x'.repeat(128 * 1024 - Buffer.byteLength(JSON.stringify(base)))
    const execution = { signal: new AbortController().signal } as ToolRunContext
    async function submit(body: object, status: number) {
      const http = await call(`${prefix}/${ticketId}/answer`, { method: 'POST', body: JSON.stringify(body) })
      const tool = await tools.get('fleet_answer')!.execute({ ticketId, ...body }, execution)
      expect(http.status).toBe(status)
      expect(tool).toMatchObject({ status })
    }
    await submit({ ...base, attentionId: ' question ', requestId: ' request ' }, 200)
    expect(fleet.answer.mock.calls).toEqual([[ticketId, base], [ticketId, base, agent]])
    await submit({ ...base, answer: limit }, 200)
    for (const invalid of [
      { answer: limit + 'x' }, { answer: '  ' }, { requestId: '' }, { global: true },
      { answer: limit, requestId: ' ' + base.requestId }, { answer: limit, attentionId: base.attentionId + ' ' },
    ]) {
      await submit({ ...base, ...invalid }, 400)
    }
    expect(fleet.answer).toHaveBeenCalledTimes(4)
  } finally {
    detach()
  }
})

it('requires a same-origin POST with an explicit boolean to acknowledge one failed ticket', async () => {
  const { fleet, call } = fixture()
  const url = `${prefix}/ticket%2Da/acknowledge`
  const post = { method: 'POST', body: '{"acknowledged":true}' }
  expect((await call(url)).status).toBe(404)
  expect((await call(url, { ...post, headers: { host: headers.host } })).status).toBe(403)
  for (const body of ['', '{', '{}', '{"acknowledged":1}', '{"acknowledged":"false"}', '{"acknowledged":true,"extra":1}']) {
    expect(await call(url, { ...post, body })).toEqual({ status: 400, payload: { error: 'Invalid Fleet acknowledge body' } })
  }
  expect(fleet.acknowledge).not.toHaveBeenCalled()
  fleet.acknowledge.mockReturnValueOnce(200).mockReturnValueOnce(200).mockReturnValueOnce(409).mockReturnValueOnce(404)
  expect(await call(url, post)).toEqual({ status: 200, payload: { acknowledged: true } })
  expect(await call(url, { ...post, body: '{"acknowledged":false}' })).toEqual({ status: 200, payload: { acknowledged: false } })
  expect(fleet.acknowledge.mock.calls).toEqual([['ticket-a', true], ['ticket-a', false]])
  expect(await call(url, post)).toMatchObject({ status: 409, payload: { code: 'acknowledge_conflict', ticketId: 'ticket-a' } })
  expect(await call(url, post)).toEqual({ status: 404, payload: { error: 'Ticket not found' } })
})

it('requires the displayed report ID and rejects stale read receipts', async () => {
  const { fleet, call } = fixture()
  const url = `${prefix}/ticket%2Da/read`
  const post = { method: 'POST', body: '{"reportId":"42"}' }
  for (const body of ['{', '{"reportId":42}', '{"reportId":""}']) {
    expect((await call(url, { method: 'POST', body })).status).toBe(400)
  }
  expect(fleet.markRead).not.toHaveBeenCalled()
  fleet.markRead.mockReturnValueOnce(200).mockReturnValueOnce(200)
  expect(await call(url, { method: 'POST' })).toEqual({ status: 200, payload: { read: true } })
  expect(fleet.markRead).toHaveBeenLastCalledWith('ticket-a', undefined)
  expect(await call(url, { method: 'POST', body: '{}' })).toEqual({ status: 200, payload: { read: true } })

  fleet.markRead.mockReturnValueOnce(200).mockReturnValueOnce(409).mockReturnValueOnce(404)
  expect(await call(url, post)).toEqual({ status: 200, payload: { read: true } })
  expect(fleet.markRead).toHaveBeenLastCalledWith('ticket-a', '42')
  expect(await call(url, post)).toEqual({ status: 409,
    payload: { read: false, stale: true, code: 'stale_report', ticketId: 'ticket-a' } })
  expect((await call(url, post)).status).toBe(404)
  expect((await call(url)).status).toBe(404)
})

it('accepts a bounded batch of distinct IDs without routing it to a single ticket', async () => {
  const { fleet, call } = fixture()
  expect((await call(batchReadPath)).status).toBe(404)
  for (const body of ['', '{', '{}', '[]', '{"ticketIds":"a"}', '{"ticketIds":[]}', '{"ticketIds":[" "]}',
    '{"ticketIds":["a",2]}', '{"ticketIds":["a"],"reportId":"1"}', JSON.stringify({ ticketIds: Array(101).fill('a') }),
    ' '.repeat(128 * 1024) + '{"ticketIds":["a"]}']) {
    expect(await call(batchReadPath, { method: 'POST', body }))
      .toEqual({ status: 400, payload: { error: 'Invalid Fleet batch read body' } })
  }
  expect(fleet.markBatchRead).not.toHaveBeenCalled()
  const result = { read: 1, missing: ['missing'] }
  fleet.markBatchRead.mockReturnValueOnce(result)
  expect(await call(batchReadPath, { method: 'POST', body: '{"ticketIds":["a","missing","a"]}' }))
    .toEqual({ status: 200, payload: result })
  expect(fleet.markBatchRead).toHaveBeenCalledWith(['a', 'missing'])
  expect(fleet.markRead).not.toHaveBeenCalled()
})

it('keeps an unseen report unread when another tab polls before a delayed receipt arrives', async () => {
  const stateDir = await tempDir('read-receipts')
  let stop: (() => Promise<void>) | undefined
  const ctx = {
    effect: (setup: () => () => Promise<void>) => { stop = setup() },
    agents: { list: () => [] },
    on() {},
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
  const path = `${prefix}/ticket-a`
  const report = { state: 'ready', summary: 'Same summary on both runs' } as const
  try {
    store.createTicket({ id: 'ticket-a', title: 'Example', brief: 'Example', kind: 'codex',
      repo: stateDir, cwd: stateDir, branch: 'fixture' })
    store.updateTicket('ticket-a', { state: 'ready' })
    const runtime = new FleetRuntime(ctx, Config({ stateDir, deliver: { enabled: false } }))
    runtime.mount()
    const { fleet, call } = fixture()
    fleet.detail.mockImplementation(runtime.detail.bind(runtime))
    fleet.status.mockImplementation(runtime.status.bind(runtime))
    fleet.markRead.mockImplementation(runtime.markRead.bind(runtime))
    fleet.markBatchRead.mockImplementation(runtime.markBatchRead.bind(runtime))
    const read = (reportId: string) => call(`${path}/read`, { method: 'POST', body: JSON.stringify({ reportId }) })
    const needs = () => call(`${prefix}?needs=true`)

    expect(await call(path)).toMatchObject({ status: 200, payload: { report: null, reportId: null, delivery: null } })
    expect((await read('42')).status).toBe(409)
    store.appendReport('ticket-a', report)
    const firstTab = (await call(path)).payload
    expect(firstTab.report).toEqual({ ...report, runId: null, generation: null })
    expect(typeof firstTab.reportId).toBe('string')
    expect((await call(path)).payload.reportId).toBe(firstTab.reportId)
    expect((await read(firstTab.reportId)).status).toBe(200)
    expect((await needs()).payload.total).toBe(0)

    const input = { requestId: 'follow-up', text: 'Please continue' }
    expect(store.appendInput('ticket-a', input).status).toBe(200)
    const runId = store.beginRun(store.getTicket('ticket-a')!, 'test-host')!
    expect(await call(path)).toMatchObject({ status: 200, payload: {
      ticket: { generation: 1, currentRunId: runId }, report: firstTab.report, reportId: firstTab.reportId,
    } })
    expect(store.finishRun(runId, 'ready', report, report.summary)).toBe(true)
    const secondTab = (await call(path)).payload
    expect(secondTab.report).toEqual({ ...report, runId, generation: 1 })
    expect(secondTab.reportId).not.toBe(firstTab.reportId)
    expect(await read(firstTab.reportId)).toEqual({ status: 409,
      payload: { read: false, stale: true, code: 'stale_report', ticketId: 'ticket-a' } })
    expect((await needs()).payload).toMatchObject({ total: 1, tickets: [{ id: 'ticket-a', stage: 'readyUnreviewed' }] })
    expect((await read(secondTab.reportId)).status).toBe(200)
    expect((await read(firstTab.reportId)).status).toBe(409)
    expect((await read(secondTab.reportId)).status).toBe(200)
    expect((await needs()).payload.total).toBe(0)

    store.appendReport('ticket-a', report)
    expect((await needs()).payload.total).toBe(1)
    expect(await call(batchReadPath, { method: 'POST', body: '{"ticketIds":["ticket-a","missing","ticket-a"]}' }))
      .toEqual({ status: 200, payload: { read: 1, missing: ['missing'] } })
    expect((await needs()).payload.total).toBe(0)
  } finally {
    await stop?.()
    store.close()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('reads and updates dispatch control through the runtime', async () => {
  const { fleet, call } = fixture()
  expect(await call(controlPath)).toEqual({ status: 200, payload: controlView })
  expect(fleet.control).toHaveBeenLastCalledWith()

  const update = { paused: true, maxConcurrent: 1, pools: { agy: 3 } }
  const updated = { ...controlView, paused: true, limits: { maxConcurrent: 1, pools: { codex: 2, agy: 3, ds: 2 } } }
  fleet.control.mockReturnValueOnce(updated)
  expect(await call(controlPath, { method: 'POST', body: JSON.stringify(update) }))
    .toEqual({ status: 200, payload: updated })
  expect(fleet.control).toHaveBeenLastCalledWith(update)
})

it.each([
  '', '{', 'null', '[]', '{"maxConcurrent":0}', '{"maxConcurrent":1.5}', '{"maxConcurrent":1e400}',
  '{"maxConcurrent":"2"}', '{"paused":1}', '{"pools":{"codex":-1}}', '{"pools":{"agy":9007199254740992}}',
  '{"pools":null}', '{"pools":{"other":1}}', '{"unknown":true}',
])('rejects invalid control body %j before calling the runtime', async (body) => {
  const { fleet, call } = fixture()
  expect((await call(controlPath, { method: 'POST', body })).status).toBe(400)
  expect(fleet.control).not.toHaveBeenCalled()
})

it('reads judge settings, applies partial updates and resets to the profile defaults', async () => {
  const { fleet, call } = fixture()
  expect(await call(judgePath)).toEqual({ status: 200, payload: judgeView })
  const update = { enabled: false, timeoutMs: 200, l3Enabled: false }
  const settings = { ...defaults, ...update }
  expect(await call(judgePath, { method: 'POST', body: JSON.stringify(update) })).toEqual({ status: 200, payload: settings })
  expect(fleet.updateJudgeSettings).toHaveBeenCalledExactlyOnceWith(update)
  fleet.judgeSettings.mockReturnValueOnce({ settings, defaults, from: 'settings' })
  expect(await call(judgePath)).toEqual({ status: 200, payload: { settings, defaults, from: 'settings' } })
  expect(await call(`${judgePath}/reset`, { method: 'POST' })).toEqual({ status: 200, payload: defaults })
  expect(fleet.resetJudgeSettings).toHaveBeenCalledExactlyOnceWith()
  expect((await call(`${judgePath}/reset`)).status).toBe(404)
})

it.each([
  '', '{', 'null', '[]', '{"provider":" "}', '{"model":null}', '{"l3":{"enabled":false}}',
  '{"timeoutMs":"200"}', '{"cacheTtlMs":-1}', '{"l3TimeoutMs":120001}', '{"onUnavailable":"retry"}',
  '{"onUnavailable":"allow"}',
])('rejects invalid judge body %j before calling the runtime', async (body) => {
  const { fleet, call } = fixture()
  expect((await call(judgePath, { method: 'POST', body })).status).toBe(400)
  expect(fleet.updateJudgeSettings).not.toHaveBeenCalled()
})

it.each(['{', 'null', '{"enabled":true}'])('rejects invalid judge reset body %j', async (body) => {
  const { fleet, call } = fixture()
  expect((await call(`${judgePath}/reset`, { method: 'POST', body })).status).toBe(400)
  expect(fleet.resetJudgeSettings).not.toHaveBeenCalled()
})

it.each([`${prefix}/ticket-a/cancel`, `${prefix}/ticket-a/answer`, `${prefix}/ticket-a/read`, batchReadPath, controlPath, judgePath, `${judgePath}/reset`])('protects %s against unmarked, cross-origin, non-loopback and rebinding requests', async (url) => {
  const { fleet, call } = fixture()
  const post = { method: 'POST', body: '{}' }
  expect((await call(url, { ...post, headers: { host: headers.host } })).status).toBe(403)
  expect((await call(url, { ...post, headers: { ...headers, origin: 'http://127.0.0.1:4000' } })).status).toBe(403)
  expect((await call(url, { ...post, headers: { ...headers, host: 'example.com:3080' } })).status).toBe(403)
  expect((await call(url, { ...post, remoteAddress: '192.0.2.1' })).status).toBe(403)
  const publicBinding = fixture({ ...endpoint, host: '0.0.0.0' })
  expect((await publicBinding.call(url, post)).status).toBe(403)
  expect(fleet.cancel).not.toHaveBeenCalled()
  expect(fleet.answer).not.toHaveBeenCalled()
  expect(fleet.markRead).not.toHaveBeenCalled()
  expect(fleet.markBatchRead).not.toHaveBeenCalled()
  expect(fleet.control).not.toHaveBeenCalled()
  expect(fleet.updateJudgeSettings).not.toHaveBeenCalled()
  expect(fleet.resetJudgeSettings).not.toHaveBeenCalled()
  expect(publicBinding.fleet.cancel).not.toHaveBeenCalled()
  expect(publicBinding.fleet.answer).not.toHaveBeenCalled()
  expect(publicBinding.fleet.markRead).not.toHaveBeenCalled()
  expect(publicBinding.fleet.markBatchRead).not.toHaveBeenCalled()
  expect(publicBinding.fleet.control).not.toHaveBeenCalled()
  expect(publicBinding.fleet.updateJudgeSettings).not.toHaveBeenCalled()
  expect(publicBinding.fleet.resetJudgeSettings).not.toHaveBeenCalled()
})

it('requires a Fleet request marker and same-origin headers to read judge settings', async () => {
  const { fleet, call } = fixture()
  expect((await call(judgePath, { headers: { host: headers.host } })).status).toBe(403)
  expect((await call(judgePath, { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
  expect(fleet.judgeSettings).not.toHaveBeenCalled()
})

it('updates, restores and resets versioned prompt settings through the guarded API', async () => {
  const stateDir = await tempDir('http-prompt')
  const cleanup: (() => Promise<void>)[] = []
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { cleanup.push(setup()) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const config = Config({ stateDir, deliver: { enabled: false } })
  try {
    const runtime = new FleetRuntime(ctx, config)
    runtime.mount()
    const { call, fleet } = fixture(endpoint, runtime)
    const post = (body: object, path = promptPath) => call(path, { method: 'POST', body: JSON.stringify(body) })
    const boundary = { text: 'Use only {cwd}.', baseVersion: defaultVersions.boundary }
    const verification = { text: 'x'.repeat(4_000), baseVersion: defaultVersions.verification }
    const view = { settings: { revision: 0 }, defaults: { ...defaultSections, teamNotes: '' }, defaultVersions, from: 'defaults' }
    expect((await call(promptPath, { headers: { host: headers.host } })).status).toBe(403)
    expect((await call(promptPath, { method: 'POST', headers: { ...headers, origin: 'http://localhost:3080' } })).status).toBe(403)
    expect((await call(`${promptPath}/reset`, { method: 'POST', remoteAddress: '192.0.2.1' })).status).toBe(403)
    expect(fleet.promptSettings).not.toHaveBeenCalled()
    expect(fleet.updatePromptSettings).not.toHaveBeenCalled()
    expect(await call(promptPath)).toEqual({ status: 200, payload: view })

    for (const invalid of [
      { boundary: { ...boundary, text: ' \n' } }, { boundary: { text: 'missing base' } },
      { verification: { ...verification, text: 'x'.repeat(4_001) } }, { teamNotes: 'x'.repeat(4_001) },
      { expectedRevision: -1 }, { report: 'custom contract' }, { brief: 'custom task' },
    ]) expect((await post(invalid)).status).toBe(400)
    expect(await post({ boundary: { ...boundary, baseVersion: '0'.repeat(16) } })).toEqual({
      status: 409, payload: { error: 'stale_base', code: 'stale_base', ticketId: null, defaultVersion: defaultVersions.boundary },
    })

    const settings = { boundary, verification, teamNotes: '  Keep outputs reproducible.\n', revision: 1 }
    expect(await post({ boundary, verification, teamNotes: settings.teamNotes, expectedRevision: 0 })).toEqual({
      status: 200, payload: { ...view, settings, from: 'settings' },
    })
    const reopened = new FleetRuntime(ctx, config)
    reopened.mount()
    expect(reopened.promptSettings()).toEqual({ ...view, settings, from: 'settings' })
    expect(await post({ boundary: null, expectedRevision: 0 })).toEqual({
      status: 409, payload: { error: 'revision_conflict', code: 'revision_conflict', ticketId: null, revision: 1 },
    })
    expect(await post({ boundary: null, teamNotes: null, expectedRevision: 1 })).toEqual({
      status: 200, payload: { ...view, settings: { verification, revision: 2 }, from: 'settings' },
    })
    expect(await post({ expectedRevision: 1 }, `${promptPath}/reset`)).toEqual({
      status: 409, payload: { error: 'revision_conflict', code: 'revision_conflict', ticketId: null, revision: 2 },
    })
    const resetView = { ...view, settings: { revision: 3 } }
    expect(await call(`${promptPath}/reset`, { method: 'POST' })).toEqual({ status: 200, payload: resetView })
    expect(reopened.promptSettings()).toEqual(resetView)

    const db = new DatabaseSync(join(stateDir, 'fleet.sqlite'), { readOnly: true })
    try {
      const audits = db.prepare("SELECT value FROM settings WHERE key LIKE 'fleet.prompt.audit.%' ORDER BY rowid").all()
        .map(({ value }) => JSON.parse(String(value)))
      expect(audits).toHaveLength(3)
      expect(audits[0]).toMatchObject({ actor: 'panel', action: 'prompt.settings', before: { revision: 0 }, after: settings })
      expect(audits[2]).toMatchObject({ before: { revision: 2, verification }, after: { revision: 3 } })
    } finally {
      db.close()
    }
  } finally {
    for (const close of cleanup.reverse()) await close()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('only accepts generation-bound model corrections on retry and keeps the next run separate', async () => {
  const stateDir = await tempDir('retry-model')
  let stop: (() => Promise<void>) | undefined
  const ctx = {
    effect: (setup: () => () => Promise<void>) => { stop = setup() },
    agents: { list: () => [] }, on() {}, logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
  const now = vi.spyOn(Date, 'now').mockReturnValue(100)
  try {
    const runtime = new FleetRuntime(ctx, Config({ stateDir, deliver: { enabled: false } }))
    runtime.control({ paused: true })
    runtime.mount()
    const { fleet, call } = fixture()
    fleet.retry.mockImplementation(runtime.retry.bind(runtime))
    fleet.detail.mockImplementation(runtime.detail.bind(runtime))
    fleet.status.mockImplementation(runtime.status.bind(runtime))
    fleet.acknowledge.mockImplementation(runtime.acknowledge.bind(runtime))
    const path = `${prefix}/correct`
    const post = (body: object) => call(path + '/retry', { method: 'POST', body: JSON.stringify(body) })
    const ticket = store.createTicket({ id: 'correct', title: 'Test', brief: 'Test', kind: 'ds',
      model: 'bad', effort: 'high', repo: stateDir, cwd: stateDir, branch: 'fixture' })
    const first = store.beginRun(ticket, 'first')!
    store.appendAudit(ticket.id, 'policy', 'tool_call', JSON.stringify({ tool: 'bash', rule: 'command_review', decision: 'review' }))
    store.appendAudit(ticket.id, 'judge', 'tool_call', JSON.stringify({ tool: 'bash', decision: 'escalate', revision: 4 }))
    store.appendAudit(ticket.id, 'l3', 'tool_call', JSON.stringify({ tool: 'bash', decision: 'allow', revision: 4 }))
    store.appendAudit(ticket.id, 'l3', 'stale_verdict', JSON.stringify({
      tool: 'bash', decision: 'deny', revision: 4, reasonCode: 'stale_verdict',
    }))
    store.finishRun(first, 'failed', { state: 'failed', summary: 'Old failure' }, 'error')
    expect((await call(path + '/acknowledge', { method: 'POST', body: '{"acknowledged":true}' })).status).toBe(200)
    expect((await call(prefix + '?needs=true')).payload.total).toBe(0)
    expect((await call(prefix)).payload.tickets).toMatchObject([{ state: 'failed', acknowledged: true, stage: null }])
    expect((await call(path)).payload).toMatchObject({ ticket: { acknowledged: true }, action: { kind: 'retry' } })
    const overrides = { model: 'fixed', effort: null }
    const body = { requestId: 'correction', expectedGeneration: 1, expectedRunId: first, overrides }
    for (const invalid of [{ ...body, expectedGeneration: undefined }, { ...body, overrides: { ...overrides, repo: '/' } },
      { ...body, overrides: { model: '  ' } }, { ...body, overrides: { model: null, effort: 'invalid' } }]) {
      expect(await post(invalid)).toMatchObject({ status: 400, payload: { code: 'invalid_continuation' } })
    }
    expect(await post({ ...body, expectedGeneration: 0 })).toMatchObject({ status: 409, payload: { currentGeneration: 1 } })
    expect(store.getTicket(ticket.id)).toMatchObject({ model: 'bad', effort: 'high', state: 'failed' })
    const accepted = await post(body)
    expect(accepted).toMatchObject({ status: 200, payload: { generation: 2 } })
    expect(await post(body)).toEqual(accepted)
    expect((await post({ ...body, overrides: { model: null } })).status).toBe(409)
    expect(store.getTicket(ticket.id)).toMatchObject({ model: 'fixed', effort: undefined, state: 'queued' })
    expect(runtime.status().tickets[0]).toMatchObject({ generation: 2, summary: null, runElapsedMs: null })
    expect(runtime.detail(ticket.id)?.executionConfig).toBeUndefined()
    now.mockReturnValue(500)
    const second = store.beginRun(store.getTicket(ticket.id)!, 'second')!
    now.mockReturnValue(800)
    expect(runtime.status().tickets[0]).toMatchObject({ summary: null, runElapsedMs: 300, elapsedMs: 700 })
    store.recordProgress(second, 'Current progress')
    store.appendAudit(ticket.id, 'policy', 'tool_call', JSON.stringify({ tool: 'read', decision: 'allow', rule: 'default_allow' }))
    expect(runtime.status().tickets[0].summary).toBe('Current progress')
    expect(await call(path)).toMatchObject({ status: 200, payload: {
      runElapsedMs: 300, elapsedMs: 700, progressSummary: 'Current progress', report: { generation: 1, summary: 'Old failure' },
      permissions: [
        { generation: 2, verdict: { tier: 'L0', decision: 'allow', reason: 'default_allow' } },
        { generation: 1, verdict: { tier: 'L3', decision: 'deny', reason: 'stale_verdict', revision: 4 } },
      ],
    } })
  } finally {
    now.mockRestore()
    await stop?.()
    store.close()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it.each(['retry', 'input'] as const)('rejects stale %s and cancel across tabs but replays the accepted request', async action => {
  const stateDir = await tempDir('ticket-binding')
  let stop: (() => Promise<void>) | undefined
  const ctx = {
    effect: (setup: () => () => Promise<void>) => { stop = setup() },
    agents: { list: () => [] }, on() {},
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
  try {
    const runtime = new FleetRuntime(ctx, Config({ stateDir, deliver: { enabled: false } }))
    runtime.control({ paused: true })
    runtime.mount()
    const { fleet, call } = fixture()
    fleet.retry.mockImplementation(runtime.retry.bind(runtime))
    fleet.appendInput.mockImplementation(runtime.appendInput.bind(runtime))
    fleet.cancel.mockImplementation(runtime.cancel.bind(runtime))
    const ticket = store.createTicket({ id: 'tabs', title: 'Test', brief: 'Test', kind: 'codex',
      repo: stateDir, cwd: stateDir, branch: 'fixture' })
    const post = (path: string, body: object) => call(`${prefix}/tabs/${path}`, { method: 'POST', body: JSON.stringify(body) })
    const state = action === 'retry' ? 'failed' : 'ready'
    const report = { state, summary: 'Result' } as const
    const run = store.beginRun(ticket, 'first')!
    store.finishRun(run, state, report, report.summary)
    const firstTab = runtime.detail(ticket.id)!.ticket
    const secondTab = runtime.status().tickets[0]
    expect(secondTab).toMatchObject({ generation: 1, currentRunId: run })
    const request = { requestId: 'first', expectedGeneration: firstTab.generation, expectedRunId: firstTab.currentRunId,
      ...(action === 'input' && { text: 'Continue' }) }
    const accepted = await post(action, request)
    expect(accepted).toMatchObject({ status: 200, payload: { generation: 2 } })
    const stale = { status: 409, payload: { currentGeneration: 2 } }
    expect(await post('cancel', { expectedRunId: secondTab.currentRunId })).toMatchObject(stale)
    const run2 = store.beginRun(store.getTicket(ticket.id)!, 'second')!
    expect(await post('cancel', { expectedGeneration: 2, expectedRunId: null })).toMatchObject(stale)
    expect(store.finishRun(run2, state, report, report.summary)).toBe(true)
    expect(await post(action, { ...request, requestId: 'second', expectedRunId: undefined })).toMatchObject(stale)
    expect(await post(action, { ...request, requestId: 'third', expectedGeneration: 2 })).toMatchObject(stale)
    expect(await post(action, request)).toEqual(accepted)
    expect(store.getTicket(ticket.id)).toMatchObject({ state, generation: 2, currentRunId: run2 })
  } finally {
    await stop?.()
    store.close()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('only requeues matching current deliveries from the local panel and preserves the original message ID', async () => {
  const stateDir = await tempDir('http-delivery')
  let stop: (() => Promise<void>) | undefined
  const root = { id: 'root', session: { header: {} }, followup: vi.fn() }
  const ctx = {
    effect: (setup: () => () => Promise<void>) => { stop = setup() },
    agents: { list: () => [], get: () => root },
    on() {},
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
  try {
    const runtime = new FleetRuntime(ctx, Config({ stateDir }))
    runtime.mount()
    const { fleet, call } = fixture()
    fleet.detail.mockImplementation(runtime.detail.bind(runtime))
    fleet.status.mockImplementation(runtime.status.bind(runtime))
    fleet.retryDelivery.mockImplementation(runtime.retryDelivery.bind(runtime))
    for (const id of ['current', 'expired']) {
      const ticket = store.createTicket({ id, title: 'Example', brief: 'Example', kind: 'codex',
        repo: stateDir, cwd: stateDir, branch: 'fixture', initiatorSession: root.id })
      store.finishQueued(ticket, 'test-host', 'ready', { state: 'ready', summary: 'Ready' }, 'Ready')
      store.enqueueDelivery({ ticketId: id, runKey: id, sessionId: root.id, messageId: 'original-' + id, text: 'summary' })
      const [claim] = store.claimDueDeliveries(Date.now(), 1)
      store.markDropped(id, 'ECONNRESET', claim.lockedAt, true)
    }
    const path = `${prefix}/current/redeliver`
    const post = { method: 'POST', body: JSON.stringify({ runKey: 'current' }) }
    expect((await call(path)).status).toBe(404)
    expect((await call(path, { ...post, headers: { host: headers.host } })).status).toBe(403)
    expect((await call(path, { ...post, headers: { ...headers, origin: 'http://localhost:3080' } })).status).toBe(403)
    expect((await call(path, { ...post, remoteAddress: '192.0.2.1' })).status).toBe(403)
    expect((await call(path, { ...post, body: '{"runKey":"current","messageId":"replacement"}' })).status).toBe(400)
    expect(fleet.retryDelivery).not.toHaveBeenCalled()
    expect((await call(`${prefix}/expired/redeliver`, post)).status).toBe(409)
    store.appendInput('expired', { requestId: 'next', text: 'Continue' })
    expect((await call(`${prefix}/expired/redeliver`, { ...post, body: '{"runKey":"expired"}' }))).toMatchObject({
      status: 409, payload: { code: 'delivery_conflict' },
    })
    expect((await call(`${prefix}/expired`)).payload.delivery.canRetry).toBe(false)
    expect((await call(`${prefix}/current`)).payload.delivery).toMatchObject({ canRetry: true, runKey: 'current' })
    expect((await call(`${prefix}?deliveryIssues=true`)).payload.total).toBe(2)
    expect(await call(path, post)).toEqual({ status: 200, payload: { queued: true } })
    await vi.waitFor(() => expect(root.followup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'original-current' })))
    expect(store.latestDelivery('current')).toMatchObject({ state: 'delivered', canRetry: false })
    expect((await call(path, post)).status).toBe(409)
    expect((await call(`${prefix}?deliveryIssues=true`)).payload).toMatchObject({ total: 1, tickets: [{ id: 'expired' }] })
  } finally {
    await stop?.()
    store.close()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('guards read-only evidence and forwards binding conflicts', async () => {
  const { fleet, call } = fixture()
  const path = `${prefix}/task/evidence`
  expect((await call(path, { headers: { host: headers.host } })).status).toBe(403)
  expect((await call(path, { method: 'POST' })).status).toBe(404)
  expect(fleet.evidence).not.toHaveBeenCalled()
  fleet.evidence.mockResolvedValueOnce({ status: 409, error: 'changed' })
  expect(await call(path)).toMatchObject({ status: 409, payload: { error: 'changed' } })
  expect(fleet.evidence).toHaveBeenCalledWith('task', undefined, undefined, undefined, false)
})
