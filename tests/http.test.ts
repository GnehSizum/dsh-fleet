import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { hasLinuxBwrap } from '../src/app/linux-bwrap.ts'
import { fleetRoute } from '../src/app/http.ts'
import { FleetRuntime } from '../src/app/runtime.ts'
import { attachTools } from '../src/app/tools.ts'
import type { FleetHealth } from '../src/app/health.ts'
import { Config } from '../src/index.ts'
import { TicketStore } from '../src/store/db.ts'
import { ticketTeamId } from '../src/store/tickets.ts'
import { tempDir } from './support.ts'

const endpoint = { host: '127.0.0.1', port: 3080, protocol: 'http:' as const }
const prefix = '/fleet/api/tickets'
const batchReadPath = '/fleet/api/batch/read'
const controlPath = '/fleet/api/control'
const healthPath = '/fleet/api/health'
const headers = { host: '127.0.0.1:3080', 'x-fleet-request': '1' }
const controlView = {
  paused: false, limits: { maxConcurrent: 4, pools: { codex: 2, agy: 2, ds: 2, grok: 2 } },
  load: { active: 1, byKind: { codex: 0, agy: 0, ds: 1, grok: 0 }, queued: 3 },
}

function fixture(server = endpoint) {
  const fleet = {
    teams: undefined as FleetRuntime['teams'],
    hostTeams: vi.fn<FleetRuntime['hostTeams']>(),
    status: vi.fn<Parameters<typeof fleetRoute>[1]['status']>(() => ({ tickets: [], total: 0 })),
    evidence: vi.fn<FleetRuntime['evidence']>(),
    events: vi.fn<FleetRuntime['events']>(() => ({ cursor: 0, latest: 0, oldest: 0, resetRequired: false, events: [] })),
    pending: vi.fn<FleetRuntime['pending']>(() => ({ total: 0, items: [] })),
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
    sandboxPolicy: vi.fn<FleetRuntime['sandboxPolicy']>(),
    health: vi.fn<Parameters<typeof fleetRoute>[1]['health']>(),
    quota: vi.fn<Parameters<typeof fleetRoute>[1]['quota']>() as unknown as FleetRuntime['quota'],
    modelDefaultsView: vi.fn<FleetRuntime['modelDefaultsView']>() as unknown as FleetRuntime['modelDefaultsView'],
    setModelDefaults: vi.fn<FleetRuntime['setModelDefaults']>() as unknown as FleetRuntime['setModelDefaults'],
    modelOptions: vi.fn<FleetRuntime['modelOptions']>() as unknown as FleetRuntime['modelOptions'],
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

it.each(['unconfigured', 'disabled', 'missing', ...(hasLinuxBwrap() ? ['auto'] : [])])(
  'reports consistent Agy status on both read-only endpoints for %s', async mode => {
    const { fleet, call } = fixture()
    const stateDir = await tempDir('agy-api')
    let stop: (() => Promise<void>) | undefined
    const ctx = {
      agents: { list: () => [] }, on() {},
      effect: (setup: () => () => Promise<void>) => { stop = setup() },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as Context
    vi.stubEnv('HOME', stateDir)
    vi.stubEnv('PATH', stateDir)
    try {
      if (mode === 'auto') {
        await mkdir(join(stateDir, '.local/bin'), { recursive: true })
        await writeFile(join(stateDir, '.local/bin/agy'), 'fixture', { mode: 0o700 })
      }
      const agy = mode === 'unconfigured' ? { isolation: 'tool-policy' as const }
        : mode === 'auto' ? {} : { enabled: mode === 'missing' }
      const runtime = new FleetRuntime(ctx, Config({ stateDir, agy }))
      runtime.mount()
      fleet.sandboxPolicy.mockImplementation(runtime.sandboxPolicy.bind(runtime))
      fleet.health.mockImplementation(runtime.health.bind(runtime))
      const health = (await call(healthPath)).payload.executors.agy
      for (const path of [healthPath, '/fleet/api/sandbox-policy']) {
        const { status, payload } = await call(path)
        expect(status).toBe(200)
        expect(payload.executors.agy).toMatchObject(health)
        expect(health.available).toBe(false)
        if (mode === 'unconfigured') expect(health).toMatchObject({ activation: 'auto', enabled: false,
          isolation: 'tool-policy', reason: 'unconfigured' })
        if (mode === 'disabled') expect(health).toMatchObject({ enabled: false, reason: 'disabled' })
        if (mode === 'missing') expect(health).toMatchObject({ enabled: false, isolation: 'bwrap', activation: 'explicit' })
        if (mode === 'auto') {
          expect(health).toMatchObject({ activation: 'auto', isolation: 'bwrap', defaultIsolation: true })
          if (health.enabled) expect(health.reason).toBe('auth_probe_unavailable')
          if (path !== healthPath) expect(payload.executors.agy.capabilities).toMatchObject({
            networkPolicy: 'unrestricted', credentialPolicy: 'oauth-copy',
          })
        }
        expect(JSON.stringify(payload)).not.toContain(stateDir)
      }
      if (!health.enabled) expect(runtime.delegate({ kind: 'agy', repo: stateDir, brief: 'test' }, new AbortController().signal, 'root'))
        .toMatchObject({ code: 'agy_disabled' })
      expect(runtime.status().total).toBe(0)
    } finally {
      vi.unstubAllEnvs()
      await stop?.()
      await rm(stateDir, { recursive: true, force: true })
    }
  })

it('exposes sandbox defaults and an optional run-bound declaration only to same-origin readers', async () => {
  const { fleet, call } = fixture()
  const path = '/fleet/api/sandbox-policy'
  expect((await call(path, { headers: { host: headers.host } })).status).toBe(403)
  expect((await call(path, { method: 'POST' })).status).toBe(404)
  for (const query of ['ticketId=a', 'runId=r', 'ticketId=a&runId=r&runId=s', 'allowDegraded=true']) {
    expect((await call(path + '?' + query)).status).toBe(400)
  }
  expect(fleet.sandboxPolicy).not.toHaveBeenCalled()

  const stateDir = await tempDir('sandbox-api')
  let stop: (() => Promise<void>) | undefined
  const ctx = {
    agents: { list: () => [] }, on() {},
    effect: (setup: () => () => Promise<void>) => { stop = setup() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const store = new TicketStore(join(stateDir, 'fleet.sqlite'))
  try {
    const runtime = new FleetRuntime(ctx, Config({ stateDir, agy: { enabled: false }, codex: { sandbox: 'read-only', autoReview: false } }))
    runtime.mount()
    runtime.control({ paused: true })
    fleet.sandboxPolicy.mockImplementation(runtime.sandboxPolicy.bind(runtime))
    const result = await call(path)
    expect(result).toMatchObject({ status: 200, payload: {
      scope: 'implement-defaults', executors: {
        codex: { capabilities: { fsMode: 'read-only' } }, agy: { reason: 'disabled', activation: 'disabled', isolation: 'bwrap', enabled: false },
      },
    } })
    expect(result.payload).not.toHaveProperty('launch')
    const ticket = store.createTicket({ id: 'a', title: 'Test', brief: 'Test', kind: 'codex',
      repo: stateDir, cwd: stateDir, branch: 'a' })
    const runId = store.beginRun(ticket, 'host')!
    const receipt = {
      runtime: 'codex', enforcementLayer: 'native', tier: 'os-enforced-fs', degraded: false, evidence: 'cli-args',
      capabilities: { fsMode: 'workspace-write', gitMetadataPolicy: 'unverified', tempDirPolicy: 'runtime' },
    }
    store.appendAudit('a', 'scheduler', 'sandbox_launch', JSON.stringify({
      schemaVersion: 1, runId, receipt: { ...receipt, env: stateDir, version: 'private banner' },
    }))
    const actual = await call(path + '?ticketId=a&runId=' + runId)
    expect(actual.payload.launch).toEqual(receipt)
    expect(JSON.stringify(actual.payload)).not.toContain(stateDir)
    expect((await call(path + '?ticketId=b&runId=' + runId)).payload.launch).toBeNull()
  } finally {
    store.close()
    await stop?.()
    await rm(stateDir, { recursive: true, force: true })
  }
})

it('serves degraded health only to authorized GET requests without waiting on health from the ticket list', async () => {
  const { fleet, call } = fixture()
  const result: FleetHealth = {
    status: 'degraded', checkedAt: 123,
    executors: { codex: { available: true }, agy: { available: false, reason: 'not_found' }, ds: { available: true }, grok: { available: true } },
    circuit: { codex: { open: true, until: 456 }, agy: { open: false }, ds: { open: false }, grok: { open: false } },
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

it.each([
  'models', 'session/models?session=root', 'session/models/reset?session=root',
  'prompt', 'prompt/reset', 'judge', 'judge/reset',
])('retires GET and POST /fleet/api/%s behind the existing origin guard', async path => {
  const { call } = fixture()
  for (const method of ['GET', 'POST']) {
    const url = '/fleet/api/' + path
    expect((await call(url, { method, headers: { host: headers.host } })).status).toBe(403)
    expect(await call(url, { method })).toEqual({ status: 404, payload: { error: 'Unknown Fleet operation' } })
  }
})

it('returns 404 for the retired external process scan', async () => {
  const { call } = fixture()
  expect(await call('/fleet/api/external')).toEqual({ status: 404, payload: { error: 'Unknown Fleet operation' } })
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
  const detail = { ticket, teamId: 'alpha', cost: undefined, review: null, permissions: [], runElapsedMs: null, elapsedMs: 0, action: { kind: 'cancel' as const, disabledReason: null }, report: null, reportId: null, delivery: null, audit: [], trace: [],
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

it('requires same-origin GET and exactly one valid session for pending items', async () => {
  const { fleet, call } = fixture()
  const path = '/fleet/api/pending'
  const session = 'session-示例+1'
  const url = `${path}?session=${encodeURIComponent(session)}`
  expect((await call(url, { method: 'POST' })).status).toBe(404)
  expect((await call(url, { headers: { host: headers.host } })).status).toBe(403)
  expect((await call(url, { headers: { ...headers, origin: 'http://localhost:3080' } })).status).toBe(403)
  expect((await call(url, { remoteAddress: '192.0.2.1' })).status).toBe(403)
  for (const query of ['', 'session=', 'session=a+b', 'session=%00', 'session=%FF', 'session=a&session=b', `session=${'a'.repeat(129)}`]) {
    expect((await call(`${path}?${query}`)).status).toBe(400)
  }
  expect(fleet.pending).not.toHaveBeenCalled()
  expect(await call(url)).toEqual({ status: 200, payload: { total: 0, items: [] } })
  expect(fleet.pending).toHaveBeenCalledExactlyOnceWith(session)
})

it('forwards deprecated session cluster and direct ticket queries', async () => {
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
    store.createTicket({ id: 'ticket-a', title: 'Example', brief: 'Example', kind: 'codex', initiatorSession: 'tabs',
      repo: stateDir, cwd: stateDir, branch: 'fixture' })
    store.updateTicket('ticket-a', { state: 'ready' })
    const runtime = new FleetRuntime(ctx, Config({ stateDir, deliver: { enabled: false } }))
    runtime.mount()
    const { fleet, call } = fixture()
    fleet.detail.mockImplementation(runtime.detail.bind(runtime))
    fleet.status.mockImplementation(runtime.status.bind(runtime))
    fleet.pending.mockImplementation(runtime.pending.bind(runtime))
    fleet.markRead.mockImplementation(runtime.markRead.bind(runtime))
    fleet.markBatchRead.mockImplementation(runtime.markBatchRead.bind(runtime))
    const read = (reportId: string) => call(`${path}/read`, { method: 'POST', body: JSON.stringify({ reportId }) })
    const needs = () => call(`${prefix}?needs=true`)

    expect(await call(path)).toMatchObject({ status: 200, payload: { report: null, reportId: null, delivery: null } })
    expect((await read('42')).status).toBe(409)
    store.appendReport('ticket-a', report)
    const pending = () => call('/fleet/api/pending?session=tabs')
    expect((await call('/fleet/api/pending?session=other')).payload).toEqual({ total: 0, items: [] })
    expect((await pending()).payload).toMatchObject({ total: 1, items: [
      { ticketId: 'ticket-a', kind: 'readyUnreviewed', summary: report.summary, action: 'readReport' },
    ] })
    const firstTab = (await call(path)).payload
    expect(firstTab.report).toEqual({ ...report, runId: null, generation: null })
    expect(typeof firstTab.reportId).toBe('string')
    expect((await call(path)).payload.reportId).toBe(firstTab.reportId)
    expect((await read(firstTab.reportId)).status).toBe(200)
    expect((await pending()).payload).toEqual({ total: 0, items: [] })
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
  const updated = { ...controlView, paused: true, limits: { maxConcurrent: 1, pools: { codex: 2, agy: 3, ds: 2, grok: 2 } } }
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

it.each([`${prefix}/ticket-a/cancel`, `${prefix}/ticket-a/answer`, `${prefix}/ticket-a/read`, batchReadPath, controlPath])('protects %s against unmarked, cross-origin, non-loopback and rebinding requests', async (url) => {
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
  expect(publicBinding.fleet.cancel).not.toHaveBeenCalled()
  expect(publicBinding.fleet.answer).not.toHaveBeenCalled()
  expect(publicBinding.fleet.markRead).not.toHaveBeenCalled()
  expect(publicBinding.fleet.markBatchRead).not.toHaveBeenCalled()
  expect(publicBinding.fleet.control).not.toHaveBeenCalled()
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
    expect((await call(`${prefix}/current`)).payload.teamId).toBeNull()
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

it('gates team reads and cancellation on enabled loopback host access', async () => {
  const { fleet, call } = fixture()
  const path = '/fleet/api/teams'
  const cancel = path + '/alpha/cancel'
  const post = { method: 'POST', body: '{}' }
  expect((await call(path)).status).toBe(404)
  expect((await call(path + '/alpha')).status).toBe(404)
  expect((await call(cancel, post)).status).toBe(404)
  fleet.teams = {} as FleetRuntime['teams']
  for (const options of [{ headers: { host: headers.host } }, { headers: { ...headers, 'x-fleet-request': '0' } },
    { headers: { ...headers, origin: 'https://example.org' } }, { remoteAddress: '192.0.2.1' }]) {
    expect((await call(path, options)).status).toBe(403)
    expect((await call(cancel, { ...post, ...options })).status).toBe(403)
  }
  for (const body of ['{', '{"reason":" "}', '{"global":true}']) {
    expect((await call(cancel, { ...post, body })).status).toBe(400)
  }
  expect(fleet.hostTeams).not.toHaveBeenCalled()
  fleet.hostTeams.mockResolvedValueOnce({ status: 200, teams: [] })
    .mockResolvedValueOnce({ status: 404, code: 'team_not_found' })
    .mockResolvedValueOnce({ status: 409, code: 'team_unavailable' })
    .mockResolvedValueOnce({ status: 200, cancelled: true, teamId: 'alpha', state: 'cancelled' })
  expect((await call(path)).payload.teams).toEqual([])
  expect((await call(path + '/unknown')).status).toBe(404)
  expect((await call(path + '/alpha')).status).toBe(409)
  expect((await call(cancel, { ...post, body: '{"reason":" halt "}' })).payload.cancelled).toBe(true)
  expect(fleet.hostTeams.mock.calls).toEqual([[undefined, undefined], ['unknown', undefined], ['alpha', undefined], ['alpha', 'halt']])
})

it('resolves legacy denied runs and dispatches without indexed attempts', async () => {
  const store = new TicketStore(':memory:')
  try {
    const ticket = store.createTicket({ id: 'legacy', title: 'Legacy', brief: 'Test', kind: 'codex',
      repo: '/fixture', cwd: '/fixture', branch: 'fixture' })
    const runId = store.beginRun(ticket, 'first')!
    const lookup = () => store.teamTransaction(db => ticketTeamId(db, ticket.id), 'read')
    expect(lookup()).toBeNull()
    store.appendAudit(ticket.id, 'foreman', 'team_dispatch', JSON.stringify({ teamId: 'dispatch' }))
    expect(lookup()).toBe('dispatch')
    store.teamTransaction(db => db.prepare(`INSERT INTO team_imports(team_id, recorded_at, error, denied)
      VALUES ('denied', 1, 'import_conflict', ?)`).run(JSON.stringify([{ runId }])))
    expect(lookup()).toBe('denied')
  } finally {
    store.close()
  }
})

it('serves the restored quota endpoint and validates source and method', async () => {
  const { fleet, call } = fixture()
  const quota = { codex: {}, agy: {}, grok: {}, ds: {} }
  expect((await call('/fleet/api/quota', { headers: { host: headers.host } })).status).toBe(403)
  const quotaMock = fleet.quota as unknown as ReturnType<typeof vi.fn>
  quotaMock.mockResolvedValue(quota)
  const result = await call('/fleet/api/quota?source=ds')
  expect(result.status).toBe(200)
  expect(result.payload).toEqual(quota)
  expect(fleet.quota).toHaveBeenCalledWith(false, 'ds')

  quotaMock.mockClear()
  expect((await call('/fleet/api/quota', { method: 'POST' })).status).toBe(200)
  expect(fleet.quota).toHaveBeenCalledWith(true)

  quotaMock.mockClear()
  expect((await call('/fleet/api/quota?source=grok')).status).toBe(200)
  expect(fleet.quota).toHaveBeenCalledWith(false, 'grok')
  quotaMock.mockClear()
  expect((await call('/fleet/api/quota?source=grok&source=ds')).status).toBe(400)
  expect((await call('/fleet/api/quota?source=invalid')).status).toBe(400)
  expect(fleet.quota).not.toHaveBeenCalled()
})

it('serves and updates global or per-session model defaults', async () => {
  const { fleet, call } = fixture()
  const view = { defaults: {}, global: {}, effective: {} }
  const viewMock = fleet.modelDefaultsView as unknown as ReturnType<typeof vi.fn>
  const setMock = fleet.setModelDefaults as unknown as ReturnType<typeof vi.fn>
  viewMock.mockReturnValue(view)
  setMock.mockReturnValue(view)

  expect(await call('/fleet/api/model-defaults')).toEqual({ status: 200, payload: view })
  expect(fleet.modelDefaultsView).toHaveBeenCalledWith(undefined)
  expect(await call('/fleet/api/model-defaults?session=root')).toEqual({ status: 200, payload: view })
  expect(fleet.modelDefaultsView).toHaveBeenCalledWith('root')
  expect((await call('/fleet/api/model-defaults?session=')).status).toBe(400)

  const update = { codex: { model: 'gpt-test', effort: 'high' } }
  const result = await call('/fleet/api/model-defaults?session=root', { method: 'POST', body: JSON.stringify(update), headers: { ...headers, 'content-type': 'application/json' } })
  expect(result).toEqual({ status: 200, payload: view })
  expect(fleet.setModelDefaults).toHaveBeenCalledWith(update, 'root')
  expect((await call('/fleet/api/model-defaults', { method: 'POST', body: JSON.stringify({ codex: { model: '  ' } }) })).status).toBe(400)
})

it('serves the dynamic model-options catalog', async () => {
  const { fleet, call } = fixture()
  const payload = { models: { codex: [{ id: 'gpt-test', name: 'GPT Test' }], agy: [], ds: [] }, status: {} }
  const mock = fleet.modelOptions as unknown as ReturnType<typeof vi.fn>
  mock.mockResolvedValue(payload)
  expect(await call('/fleet/api/model-options')).toEqual({ status: 200, payload })
  expect(fleet.modelOptions).toHaveBeenCalledOnce()
})
