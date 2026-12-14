import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { defaultTicketLimit, maxTicketLimit, ticketStateFilters } from '../store/db.ts'
import { maxBatchReadSize, maxInputLength } from '../ticket-input.ts'
import { controlUpdateSchema } from './control.ts'
import { judgeSettingsUpdateSchema } from './judge-settings.ts'
import { modelRevisionSchema, modelSettingsUpdateSchema, retryModelSchema, sessionIdSchema, sessionModelSettingsUpdateSchema } from './model-settings.ts'
import { promptResetSchema, promptUpdateSchema } from './prompt-settings.ts'
import type { FleetRuntime } from './runtime.ts'

type HttpHost = Pick<FleetRuntime, 'status' | 'detail' | 'evidence' | 'retryDelivery' | 'cancel' | 'answer' | 'retry' | 'appendInput' | 'recheck' | 'markRead' | 'control' | 'health' | 'quota' | 'externalRuns' |
  'acknowledge' | 'markBatchRead' | 'judgeSettings' | 'updateJudgeSettings' | 'resetJudgeSettings' | 'promptSettings' | 'updatePromptSettings' |
  'modelCatalog' | 'modelSettings' | 'updateModelSettings' | 'sessionModelSettings' | 'updateSessionModelSettings'>
type Endpoint = Pick<WebServer, 'host' | 'port' | 'protocol'>
const readReceiptBody = z.strictObject({ reportId: z.string().max(20).regex(/^-?(0|[1-9]\d*)$/) }).partial()
const acknowledgeBody = z.strictObject({ acknowledged: z.boolean() })
const batchReadBody = z.strictObject({
  ticketIds: z.array(z.string().trim().min(1).max(128)).min(1).max(maxBatchReadSize),
})
const requestId = z.string().trim().min(1)
const expectedRun = {
  expectedGeneration: z.int().nonnegative().optional(),
  expectedRunId: z.string().trim().min(1).nullable().optional(),
}
const cancelBody = z.strictObject({ ...expectedRun, requestId: requestId.optional(), reason: z.string().trim().min(1).optional() })
export const answerBody = z.strictObject({
  attentionId: z.string().trim().min(1),
  requestId,
  answer: z.string().refine((text) => text.trim().length > 0),
})
const redeliverBody = z.strictObject({ runKey: z.string().trim().min(1).max(256) })
const retryBody = z.strictObject({ ...expectedRun, requestId, overrides: retryModelSchema.optional() })
  .refine(body => !body.overrides || body.expectedGeneration !== undefined)
const inputBody = z.strictObject({
  ...expectedRun,
  requestId,
  text: z.string().max(maxInputLength).refine((text) => text.trim().length > 0),
})
const resetBody = z.strictObject({})
const sessionModelsPath = '/fleet/api/session/models'
export const maxBodyBytes = 128 * 1024
const ticketQuery = z.object({
  state: z.enum(ticketStateFilters).optional(),
  cluster: z.literal('true').transform(() => true as const).optional(),
  ticketId: z.string().min(1).max(128).optional(),
  deliveryIssues: z.literal('true').transform(() => true as const).optional(),
  needs: z.literal('true').transform(() => true as const).optional(),
  kind: z.enum(['codex', 'agy', 'ds']).optional(),
  repo: z.string().min(1).max(4096).startsWith('/').regex(/^[^\0]+$/).optional(),
  includeRepos: z.literal('true').transform(() => true as const).optional(),
  q: z.string().max(200).optional(),
  session: z.string().min(1).max(128).regex(/^[^\s\p{Cc}\uFFFD]+$/u).optional(),
  offset: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()).default(0),
  limit: z.string().regex(/^0*[1-9]\d*$/).transform((limit) => Math.min(Number(limit), maxTicketLimit))
    .default(defaultTicketLimit),
})

function sameOrigin(req: IncomingMessage, server: Endpoint): boolean {
  if (server.host !== '127.0.0.1' && server.host !== '::1') return false
  const { remoteAddress } = req.socket
  if (remoteAddress !== '127.0.0.1' && remoteAddress !== '::1' && remoteAddress !== '::ffff:127.0.0.1') return false
  if (server.port === undefined || req.headers['x-fleet-request'] !== '1') return false

  const suffix = server.port === (server.protocol === 'https:' ? 443 : 80) ? '' : `:${server.port}`
  const { host, origin, 'sec-fetch-site': site } = req.headers
  const allowedHosts = [`127.0.0.1${suffix}`, `localhost${suffix}`, `[::1]${suffix}`]
  return !!host && allowedHosts.includes(host) &&
    (origin === undefined || origin === `${server.protocol}//${host}`) &&
    (site === undefined || site === 'same-origin')
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

function settingsResult(res: ServerResponse, result: { status: 200; body: unknown } |
  { status: 409; body: { error: string } }): void {
  const { status, body } = result
  json(res, status, status === 409 ? { ...body, code: body.error, ticketId: null } : body)
}

async function readBody(req: IncomingMessage, empty?: unknown): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > maxBodyBytes) throw new Error('Request body too large')
    chunks.push(bytes)
  }
  return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : empty
}

export function fleetRoute(server: Endpoint, fleet: HttpHost): WebRoute {
  return {
    kind: 'prefix', path: '/fleet',
    async handler(req, res) {
      if (!sameOrigin(req, server)) {
        json(res, 403, { error: 'Loopback same-origin request required' })
        return
      }

      let url: URL
      let ticketId: string | undefined
      let ticketAction: string | undefined
      try {
        url = new URL(req.url ?? '/', 'http://localhost')
        const match = /^\/fleet\/api\/tickets\/([^/]+)(?:\/(evidence|cancel|answer|retry|input|recheck|read|acknowledge|redeliver))?$/.exec(url.pathname)
        if (match) {
          ticketId = decodeURIComponent(match[1])
          ticketAction = match[2]
        }
      } catch {
        json(res, 400, { error: 'Invalid Fleet URL' })
        return
      }

      const { pathname } = url
      try {
        if (req.method === 'GET' && pathname === '/fleet/api/health') {
          json(res, 200, await fleet.health())
        } else if (pathname === '/fleet/api/quota' && (req.method === 'GET' || req.method === 'POST')) {
          const sources = url.searchParams.getAll('source')
          const [source] = sources
          if (sources.length > 1 || (source !== undefined && source !== 'codex' && source !== 'agy' && source !== 'ds')) {
            json(res, 400, { error: 'Invalid quota source' })
            return
          }
          const force = req.method === 'POST'
          json(res, 200, source ? await fleet.quota(force, source) : await fleet.quota(force))
        } else if (req.method === 'GET' && pathname === '/fleet/api/external') {
          json(res, 200, await fleet.externalRuns())
        } else if (req.method === 'GET' && pathname === '/fleet/api/control') {
          json(res, 200, fleet.control())
        } else if (req.method === 'POST' && pathname === '/fleet/api/control') {
          let body: z.output<typeof controlUpdateSchema>
          try {
            body = controlUpdateSchema.parse(await readBody(req))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet control body' })
            return
          }
          json(res, 200, fleet.control(body))
        } else if (req.method === 'GET' && pathname === '/fleet/api/judge') {
          json(res, 200, fleet.judgeSettings())
        } else if (req.method === 'POST' && (pathname === '/fleet/api/judge' || pathname === '/fleet/api/judge/reset')) {
          const reset = pathname.endsWith('/reset')
          let body: z.output<typeof judgeSettingsUpdateSchema>
          try {
            const raw = await readBody(req, reset ? {} : undefined)
            body = reset ? resetBody.parse(raw) : judgeSettingsUpdateSchema.parse(raw)
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet judge body' })
            return
          }
          json(res, 200, reset ? fleet.resetJudgeSettings() : fleet.updateJudgeSettings(body))
        } else if (req.method === 'GET' && pathname === '/fleet/api/prompt') {
          json(res, 200, fleet.promptSettings())
        } else if (req.method === 'POST' && (pathname === '/fleet/api/prompt' || pathname === '/fleet/api/prompt/reset')) {
          const reset = pathname.endsWith('/reset')
          let body: z.output<typeof promptUpdateSchema>
          try {
            const raw = await readBody(req, reset ? {} : undefined)
            body = reset ? promptResetSchema.parse(raw) : promptUpdateSchema.parse(raw)
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet prompt body' })
            return
          }
          settingsResult(res, fleet.updatePromptSettings(body, reset))
        } else if (req.method === 'GET' && pathname === '/fleet/api/models') {
          await fleet.modelCatalog.refresh()
          json(res, 200, fleet.modelSettings())
        } else if (req.method === 'POST' && pathname === '/fleet/api/models') {
          let body: z.output<typeof modelSettingsUpdateSchema>
          try {
            body = modelSettingsUpdateSchema.parse(await readBody(req))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet models body' })
            return
          }
          settingsResult(res, fleet.updateModelSettings(body))
        } else if ((req.method === 'GET' && pathname === sessionModelsPath) ||
          (req.method === 'POST' && pathname === sessionModelsPath + '/reset')) {
          const sessions = url.searchParams.getAll('session')
          const session = sessionIdSchema.safeParse(sessions.length === 1 ? sessions[0] : undefined)
          if (!session.success) {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet session id' })
            return
          }
          if (req.method === 'GET') {
            await fleet.modelCatalog.refresh()
            json(res, 200, fleet.sessionModelSettings(session.data))
            return
          }
          let body: z.output<typeof modelRevisionSchema>
          try {
            body = modelRevisionSchema.parse(await readBody(req, {}))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet session models body' })
            return
          }
          settingsResult(res, fleet.updateSessionModelSettings(session.data, body, true))
        } else if (req.method === 'POST' && pathname === sessionModelsPath) {
          let body: z.output<typeof sessionModelSettingsUpdateSchema>
          try {
            body = sessionModelSettingsUpdateSchema.parse(await readBody(req))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet session models body' })
            return
          }
          const { session, ...changes } = body
          settingsResult(res, fleet.updateSessionModelSettings(session, changes))
        } else if (req.method === 'GET' && pathname === '/fleet/api/tickets') {
          const query = ticketQuery.safeParse(Object.fromEntries(url.searchParams))
          if (!query.success || url.searchParams.getAll('session').length > 1 || url.searchParams.getAll('repo').length > 1 ||
              (query.data.cluster && !query.data.session)) {
            json(res, 400, { error: 'Invalid Fleet ticket query' })
            return
          }
          const { session, ...filters } = query.data
          const { offset, limit } = filters
          json(res, 200, { ...fleet.status(session === undefined ? filters : { ...filters, initiatorSession: session }), offset, limit })
        } else if (req.method === 'POST' && pathname === '/fleet/api/batch/read') {
          let body: z.output<typeof batchReadBody>
          try {
            body = batchReadBody.parse(await readBody(req))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet batch read body' })
            return
          }
          json(res, 200, fleet.markBatchRead([...new Set(body.ticketIds)]))
        } else if (req.method === 'GET' && ticketId && ticketAction === 'evidence') {
          // A read-only GET must never start repository scripts.
          const result = await fleet.evidence(ticketId, undefined, undefined, undefined, false)
          json(res, result.status, result)
        } else if (req.method === 'GET' && ticketId && !ticketAction) {
          const detail = fleet.detail(ticketId)
          if (detail) json(res, 200, detail)
          else json(res, 404, { error: 'Ticket not found' })
        } else if (req.method === 'POST' && ticketId && ticketAction === 'cancel') {
          let body: z.output<typeof cancelBody>
          try {
            body = cancelBody.parse(await readBody(req, {}))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid cancellation body' })
            return
          }
          const { reason = 'Cancelled from Fleet panel', ...request } = body
          const result = await fleet.cancel(ticketId, reason, request)
          if ('currentGeneration' in result) {
            json(res, 409, { code: 'cancel_conflict', ticketId, error: 'Ticket binding or request conflicts', ...result })
          } else json(res, 200, result)
        } else if (req.method === 'POST' && ticketId && ticketAction === 'answer') {
          let body: z.output<typeof answerBody>
          try {
            body = answerBody.parse(await readBody(req))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet answer body' })
            return
          }
          const answer = fleet.answer(ticketId, body)
          if (answer.status === 200) json(res, 200, answer.result)
          else if (answer.status === 409) {
            json(res, 409, { code: 'attention_conflict', ticketId, error: 'Attention or request conflicts' })
          } else json(res, 404, { error: 'Attention not found' })
        } else if (req.method === 'POST' && ticketId && (ticketAction === 'retry' || ticketAction === 'input')) {
          let body: z.output<typeof retryBody> | z.output<typeof inputBody>
          try {
            const schema = ticketAction === 'retry' ? retryBody : inputBody
            body = schema.parse(await readBody(req))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet continuation body', code: 'invalid_continuation' })
            return
          }
          const continuation = 'text' in body && typeof body.text === 'string'
            ? fleet.appendInput(ticketId, { ...body, text: body.text })
            : fleet.retry(ticketId, body)
          if (continuation.status === 200) json(res, 200, continuation.result)
          else if (continuation.status === 409) {
            json(res, 409, { code: continuation.code ?? 'continuation_conflict', ticketId,
              currentGeneration: continuation.currentGeneration, error: 'Ticket state or request conflicts' })
          } else json(res, 404, { error: 'Ticket not found' })
        } else if (req.method === 'POST' && ticketId && ticketAction === 'redeliver') {
          let body: z.output<typeof redeliverBody>
          try {
            body = redeliverBody.parse(await readBody(req))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid delivery request' })
            return
          }
          if (fleet.retryDelivery(ticketId, body.runKey)) json(res, 200, { queued: true })
          else json(res, 409, { code: 'delivery_conflict', ticketId, error: 'Delivery cannot be retried' })
        } else if (req.method === 'POST' && ticketId && ticketAction === 'recheck') {
          const result = await fleet.recheck(ticketId)
          if (result.status === 500) {
            json(res, 500, { code: 'recheck_enqueue_failed', ticketId, error: 'Could not enqueue the rechecked ticket' })
          } else if (result.status === 409) {
            json(res, 409, { ...result.body, code: 'recheck_conflict', ticketId })
          } else json(res, result.status, result.body)
        } else if (req.method === 'POST' && ticketId && ticketAction === 'acknowledge') {
          let body: z.output<typeof acknowledgeBody>
          try {
            body = acknowledgeBody.parse(await readBody(req))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet acknowledge body' })
            return
          }
          const status = fleet.acknowledge(ticketId, body.acknowledged)
          if (status === 200) json(res, status, body)
          else if (status === 409) json(res, status, { code: 'acknowledge_conflict', ticketId, error: 'Ticket is not failed' })
          else json(res, status, { error: 'Ticket not found' })
        } else if (req.method === 'POST' && ticketId && ticketAction === 'read') {
          let body: z.output<typeof readReceiptBody>
          try {
            // Empty bodies stay compatible with clients that predate report-bound receipts.
            body = readReceiptBody.parse(await readBody(req, {}))
          } catch {
            req.resume()
            json(res, 400, { error: 'Invalid Fleet read receipt body' })
            return
          }
          const status = fleet.markRead(ticketId, body.reportId)
          if (status === 200) json(res, status, { read: true })
          else if (status === 409) json(res, status, { read: false, stale: true, code: 'stale_report', ticketId })
          else json(res, status, { error: 'Ticket not found' })
        } else {
          json(res, 404, { error: 'Unknown Fleet operation' })
        }
      } catch {
        json(res, 500, { code: 'internal_error', ticketId: ticketId ?? null, error: 'Fleet operation failed' })
      }
    },
  }
}
