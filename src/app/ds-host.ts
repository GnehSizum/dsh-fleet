import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ProbeSpec, RunProbe } from '../executors/adapter.ts'
import { DsBindingError, type DsHost } from '../executors/ds.ts'
import type { ModelOptions } from '../model-settings.ts'
import { classifyDshTool, policyAuditDetail, type PolicyDecision } from '../permissions/policy.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import { checkToolVerdict, reviewToolCall, type ToolJudge, type ToolReviewer } from './judge.ts'
import { modelSelectionSeed, toModelSelection, type ModelSeed } from './model-selection.ts'
import { redact } from './redact.ts'
import { service } from './service.ts'

type AgentLookup = { agent: Agent } | { error: { code: string; message?: string } }

export interface SessionController {
  resolveAgent(id: Agent['id']): Promise<AgentLookup>
  create(request: { sessionId: Agent['id']; cwd: string }): Promise<{ sessionId: Agent['id'] }>
  rename?(input: { sessionId: Agent['id']; title: string }): unknown
}

export interface AgentPresets {
  list(): Promise<readonly { id: string; broken?: string }[]>
  readDocument?(id: string): Promise<{ content: string }>
}

export interface WorkspaceRegistry {
  readonly archivedSessionIds: readonly Agent['id'][]
  archiveSession(id: Agent['id'], options?: { stopActivity?: boolean }): Promise<void>
  unarchiveSession(id: Agent['id']): Promise<void>
  list(): readonly { path: string; title: string; setTitle(title: string): Promise<void> }[]
}

export interface SessionQuery {
  listSessions(signal: AbortSignal): Promise<readonly { header: Agent['session']['header'] }[]>
  observeSession(id: Agent['id'], options?: { signal?: AbortSignal }): Promise<SessionObservation>
}

/** One immutable Session cut returned by `ctx.sessionQuery.observeSession()`. */
export interface SessionObservation {
  readonly header: Agent['session']['header']
  [Symbol.dispose](): void
}

interface WorkingDirectory {
  get(session: Agent['session']): string
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function ptcSdkTool(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || !('code' in args) || typeof args.code !== 'string' ||
    'sandbox_permissions' in args || 'justification' in args) return
  const call = /^\s*return[ \t]+await[ \t]+tools\.([a-zA-Z_][a-zA-Z0-9_]*)\(\s*(\{[\s\S]*\})\s*\)\s*;?\s*$/.exec(args.code)
  if (!call) return
  try {
    JSON.parse(call[2])
    return call[1]
  } catch {
    return undefined
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function boundWorker(agent: Agent, sessionId: string, cwd: string): boolean {
  const header = agent.session?.header
  return /^fleet-.+$/.test(sessionId) && agent.id === sessionId && header?.id === sessionId &&
    (agent.session.id === undefined || agent.session.id === sessionId) &&
    typeof header.cwd === 'string' && !!header.cwd.trim() && !!cwd.trim() && canonicalPath(header.cwd) === canonicalPath(cwd)
}

export class DshHost implements DsHost {
  private readonly promptIds = new Map<string, string>()
  private readonly guards = new Map<Agent, { cwd?: string; dispose: () => void }>()
  private recoveryQuery?: SessionQuery
  private presets?: AgentPresets
  private workerPresetCache: Promise<string | undefined> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly modelSeed?: ModelSeed,
    private readonly audit?: TicketStore['appendAudit'],
    private readonly judge?: ToolJudge,
    private readonly reviewer?: ToolReviewer,
    private readonly isUnresolvedRun?: (runId: string) => boolean,
  ) {}

  detachGuard(agent: Agent): void {
    const guard = this.guards.get(agent)
    this.guards.delete(agent)
    guard?.dispose()
  }

  dispose(): void {
    for (const agent of this.guards.keys()) this.detachGuard(agent)
  }

  // Optional: headless profiles may omit the session controller, so it must not be a hard inject.
  // Cordis rejects property access for un-injected services; `get` returns undefined instead.
  private get controller(): SessionController | undefined {
    return this.service<SessionController>('sessionController')
  }

  private service<T>(name: string): T | undefined {
    return service<T>(this.ctx, name)
  }

  // DSH 0.3 removed `inspectSession`; an observation exposes the same header without attaching the Session.
  private async observe<T>(query: SessionQuery | undefined, id: Agent['id'],
    read: (header: Agent['session']['header']) => T): Promise<T | undefined> {
    if (typeof query?.observeSession !== 'function') return undefined
    let observation: SessionObservation | undefined
    try {
      observation = await query.observeSession(id)
      return read(observation.header)
    } catch (error) {
      if ((error as { code?: string } | undefined)?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      return undefined
    } finally {
      observation?.[Symbol.dispose]()
    }
  }

  private async resolveAgent(sessionId: string): Promise<AgentLookup> {
    const id = sessionId as Agent['id']
    const live = this.ctx.agents?.get?.(id)
    const controller = this.controller
    if (live && (!controller || live.session?.header?.origin === 'subagent')) return { agent: live }
    const result = controller ? await controller.resolveAgent(id) : { error: { code: 'session/not-found' } }
    if ('error' in result && (!controller || result.error.code === 'session/agent-busy')) {
      // Older headless Fleet builds wrote subagent headers. The ordinary
      // controller refuses those even when the persisted ID is still valid.
      const hidden = await this.observe(this.service<SessionQuery>('sessionQuery'), id, ({ origin }) => origin === 'subagent')
      if (hidden) return { agent: (await this.ctx.agents.resume({ resumeSessionId: id })).agent }
    }
    return result
  }

  private requireResolvedAgent(sessionId: string, result: AgentLookup): Agent {
    if ('error' in result) {
      const { code, message = 'Agent unavailable' } = result.error
      throw new Error(`DSH could not resolve session ${sessionId} (${code}): ${message}`, { cause: result.error })
    }
    return result.agent
  }

  private async requireAgent(sessionId: string): Promise<Agent> {
    return this.requireResolvedAgent(sessionId, await this.resolveAgent(sessionId))
  }

  private async ensureAgent(id: Agent['id'], cwd: string): Promise<Agent> {
    const result = await this.resolveAgent(id)
    if (!('error' in result) || result.error.code !== 'session/not-found') return this.requireResolvedAgent(id, result)

    const controller = this.controller
    const agentPreset = await this.workerPreset()
    if (controller) {
      // Ordinary sessions remain resolvable by the controller across restarts.
      // A cwd-only request avoids a sidebar workspace named after the worktree UUID.
      const created = await controller.create({ sessionId: id, cwd, ...(agentPreset && { agentPreset }) })
      if (created?.sessionId !== id) throw new DsBindingError()
      return this.requireAgent(id)
    }
    if (typeof this.ctx.agents?.create !== 'function') throw new Error('DSH agents.create is unavailable')
    return (await this.ctx.agents.create({
      sessionId: id, meta: { cwd, origin: 'subagent', ...(agentPreset && { agentPreset }) },
    })).agent
  }

  denyWorker(agent: Agent): void {
    this.detachGuard(agent)
    const dispose = agent.ctx.on('tools/pre-execute', async () => ({
      kind: 'deny', reason: new DsBindingError().message,
    }), { prepend: true })
    this.guards.set(agent, { dispose })
  }

  guardWorker(agent: Agent, cwd: string, sessionId: string): void {
    if (!boundWorker(agent, sessionId, cwd)) throw new DsBindingError()
    if (this.guards.get(agent)?.cwd === cwd) return
    this.detachGuard(agent)
    const ticketId = sessionId.slice('fleet-'.length)
    const directory = this.service<WorkingDirectory>('workingDirectory')
    const dispose = agent.ctx.on('tools/pre-execute', async ({ name, arguments: args, agent: caller, parent, signal }, next) => {
      if ((caller && caller !== agent) || !boundWorker(agent, sessionId, cwd)) {
        return { kind: 'deny', reason: new DsBindingError().message }
      }
      const workingDirectory = directory?.get(agent.session) ?? cwd
      const result = name === 'run_code' && parent === undefined
        ? this.classifyPtcTransport(args, agent)
        : classifyDshTool({ name, args }, { cwd, workingDirectory })
      try {
        this.audit?.(ticketId, 'policy', 'tool_call', policyAuditDetail(name, result))
      } catch {
        this.ctx.logger.warn('Could not audit L0 decision for DS worker %s', sessionId)
      }
      if (result.decision === 'deny') return { kind: 'deny', reason: result.reason }
      if (result.decision === 'allow') return next()
      const request = {
        ticketId, tool: name, command: result.command, path: result.path, cwd: result.commandCwd ?? workingDirectory, signal,
      }
      const reviewed = await reviewToolCall(this.judge, this.reviewer, request, cwd, 'tool_call', this.audit)
      if (signal.aborted) return { kind: 'cancel' }
      const verdict = checkToolVerdict(this.judge, reviewed, request, this.audit)
      return verdict.decision === 'allow' ? next() : { kind: 'deny', reason: verdict.reason }
    }, { prepend: true })
    this.guards.set(agent, { cwd, dispose })
  }

  private classifyPtcTransport(args: unknown, agent: Agent): PolicyDecision {
    // DSH reserves run_code for its PTC executor. Arbitrary programs have native
    // Node APIs, so permit only an SDK call whose nested dispatch re-enters this guard.
    const name = ptcSdkTool(args)
    if (name && this.ctx.tools.get(name, agent)) {
      return { decision: 'allow', rule: 'ptc_sdk_call', reason: 'Single guarded SDK call' }
    }
    return { decision: 'deny', rule: 'ptc_program_scope',
      reason: 'Use one declared SDK call per run_code: return await tools.tool_name({"parameter":"value"}). '
        + 'Use a JSON object with quoted keys and omit sandbox escalation arguments.' }
  }

  setRecoveryQuery(query: SessionQuery | undefined): void {
    this.recoveryQuery = query
  }

  setAgentPresets(presets: AgentPresets | undefined): void {
    this.presets = presets
    this.workerPresetCache = undefined
  }

  /**
   * A DS worker runs the L0 guard on every call, which needs a preset that offers
   * native tools: under a PTC registry the model can only write programs, and an
   * arbitrary program can bypass the guard through Node APIs.
   */
  private workerPreset(): Promise<string | undefined> {
    return this.workerPresetCache ??= (async () => {
      const presets = this.presets
      if (!presets) return undefined
      try {
        const usable = (await presets.list()).filter(preset => preset.broken === undefined)
        const preferred = usable.find(({ id }) => id === 'standard')
        for (const preset of preferred ? [preferred, ...usable.filter(({ id }) => id !== 'standard')] : usable) {
          const document = await presets.readDocument?.(preset.id).catch(() => undefined)
          if (!document || !/tool-registry-ptc\b/.test(document.content)) return preset.id
        }
      } catch (error) {
        this.ctx.logger.warn('Could not inspect agent presets for a DS worker: %s', redact(String(error)))
      }
      return undefined
    })()
  }

  async probe({ cwd, signal }: ProbeSpec, sessionId: string): Promise<RunProbe> {
    const id = sessionId as Agent['id']
    const live = this.ctx.agents?.get?.(id)
    if (live?.session.header.cwd === cwd && live.status !== 'idle') return 'alive'
    const query = this.recoveryQuery ?? this.service<SessionQuery>('sessionQuery')
    if (query && !await this.observe(query, id, ({ cwd: persisted }) => persisted === cwd)) return 'unknown'
    signal.throwIfAborted()
    const result = await this.controller?.resolveAgent(id)
    if (result && 'agent' in result && result.agent.session.header.cwd === cwd &&
        result.agent.status !== 'idle') return 'alive'
    // A persisted session, even if idle in this host, may still be owned by another host.
    return 'unknown'
  }

  async ensure(sessionId: string, cwd: string, title: string, { model, effort }: ModelOptions = {}): Promise<void> {
    const id = sessionId as Agent['id']
    const agent = await this.ensureAgent(id, cwd)
    this.guardWorker(agent, cwd, sessionId)
    if (agent.session.header.origin !== 'subagent') await this.rename(agent, `Fleet · ${title}`)
    if (this.modelSeed) {
      if (model || effort) {
        agent.model.select(toModelSelection({
          ...this.modelSeed, model: model ?? this.modelSeed.model, reasoningEffort: effort ?? this.modelSeed.reasoningEffort,
        }))
        return
      }
      const session = agent.session
      const hasRequestHeader = session.requestHeader() !== undefined
      const selection = modelSelectionSeed(this.modelSeed, session.snapshotEvents(), hasRequestHeader)
      if (selection) session.append('model/selection', selection)
      else if (hasRequestHeader) this.ctx.logger.info('Skipped model seed for DS worker %s with an existing request header', sessionId)
    }
  }

  private async rename(agent: Agent, title: string): Promise<void> {
    const controller = this.controller
    const titles = this.service<{ rename(session: Agent['session'], title: string): unknown }>('sessionTitle')
    let failure: unknown
    try {
      if (controller?.rename) {
        await controller.rename({ sessionId: agent.id, title })
        return
      }
    } catch (error) {
      failure = error
    }
    try {
      if (titles) {
        await titles.rename(agent.session, title)
        return
      }
    } catch (error) {
      failure = error
    }
    this.ctx.logger.warn('Could not rename DS worker %s: %s', agent.id, redact(String(failure ?? 'session title service unavailable')))
  }

  async archive(sessionId: string): Promise<void> {
    const id = sessionId as Agent['id']
    const registry = this.service<WorkspaceRegistry>('workspaceRegistry')
    if (!registry || registry.archivedSessionIds.includes(id)) return
    if (this.ctx.agents?.get?.(id)?.session.header.origin === 'subagent') return
    try {
      await registry.archiveSession(id)
    } catch (error) {
      this.ctx.logger.warn('Could not archive DS worker %s: %s', id, redact(String(error)))
    }
  }

  async cleanupLegacy(tickets: readonly Ticket[], signal: AbortSignal): Promise<void> {
    const registry = this.service<WorkspaceRegistry>('workspaceRegistry')
    const query = this.service<SessionQuery>('sessionQuery')
    if (!registry || !query) return
    const workspaces = registry.list()
    const workspacePaths = new Set(workspaces.map(workspace => workspace.path))
    const bySession = new Map<string, Ticket>()
    const workspaceTitles = new Map<string, string>()
    for (const ticket of tickets) {
      bySession.set(`fleet-${ticket.id}`, ticket)
      if (ticket.externalId) bySession.set(ticket.externalId, ticket)
      workspaceTitles.set(ticket.cwd, `Fleet · ${ticket.title}`)
    }
    for (const { header } of await query.listSessions(signal)) {
      signal.throwIfAborted()
      if (!header.cwd) continue
      const ticket = bySession.get(header.id)
      const ticketId = basename(header.cwd)
      // Older workspaces can outlive the Fleet database. Match their path
      // against both the persisted worker ID and the Fleet worktree layout.
      const legacyWorker = workspacePaths.has(header.cwd) && uuid.test(ticketId)
        && basename(dirname(header.cwd)) === 'work' && header.id === `fleet-${ticketId}`
      if (ticket ? ticket.cwd !== header.cwd : !legacyWorker) continue
      if (!workspaceTitles.has(header.cwd)) workspaceTitles.set(header.cwd, 'Fleet worker')
      if (header.origin === 'subagent' || ticket?.state === 'queued' || ticket?.state === 'running' ||
          (ticket?.state === 'blocked' && ticket.currentRunId && this.isUnresolvedRun?.(ticket.currentRunId))) continue
      await this.archive(header.id)
    }
    for (const workspace of workspaces) {
      signal.throwIfAborted()
      const title = workspaceTitles.get(workspace.path)
      if (!title || workspace.title !== basename(workspace.path)) continue
      try {
        await workspace.setTitle(title)
      } catch (error) {
        this.ctx.logger.warn('Could not rename DS worker workspace %s: %s', workspace.path, redact(String(error)))
      }
    }
  }

  async prompt(sessionId: string, text: string, signal: AbortSignal, cwd: string): Promise<void> {
    const agent = await this.requireAgent(sessionId)
    this.guardWorker(agent, cwd, sessionId)
    if (typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
      throw new Error('DSH agent.followup or agent.whenIdle is unavailable')
    }
    signal.throwIfAborted()
    const registry = this.service<WorkspaceRegistry>('workspaceRegistry')
    if (registry?.archivedSessionIds.includes(agent.id)) {
      await registry.unarchiveSession(agent.id)
      signal.throwIfAborted()
      this.guardWorker(agent, cwd, sessionId)
    }
    const id = randomUUID() as Parameters<Agent['followup']>[0]['id']
    agent.followup({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    await agent.whenIdle()
    signal.throwIfAborted()
    this.promptIds.set(sessionId, id)
  }

  async transcript(sessionId: string): Promise<string> {
    const id = this.promptIds.get(sessionId)
    this.promptIds.delete(sessionId)
    const agent = await this.requireAgent(sessionId)
    if (typeof agent.session?.deriveMessages !== 'function') throw new Error('DSH session.deriveMessages is unavailable')
    const messages = agent.session.deriveMessages()
    const prompt = messages.findIndex((message) => message.id === id)
    if (prompt < 0) return ''
    return messages.slice(prompt + 1).filter(({ role }) => role === 'assistant')
      .map(({ content }) => content.map((part) => part.type === 'text' ? part.text : '').join('')).join('\n')
  }

  async diagnose(sessionId: string): Promise<string> {
    const result = await this.resolveAgent(sessionId)
    if ('error' in result && result.error.code === 'session/not-found') return 'status=missing'
    const agent = this.requireResolvedAgent(sessionId, result)
    const events = agent.session.snapshotEvents()
    const counts = new Map<string, number>()
    for (const event of events) {
      const type = typeof event.type === 'string' && /^[a-z][a-z0-9_/-]{0,63}$/i.test(event.type) ? redact(event.type) : 'event'
      counts.set(type, (counts.get(type) ?? 0) + 1)
    }
    const failures = [...counts.keys()].filter(type => /error|fail/i.test(type))
    const status = agent.status === 'idle' || agent.status === 'running' ? agent.status : 'unknown'
    const detail = `status=${status} assistant=${counts.has('assistant/message')} events=${JSON.stringify(Object.fromEntries(counts))}`
      + ` failures=[${failures.join(', ')}] attempts=${counts.get('assistant/attempt') ?? 0}`
    this.ctx.logger.warn('[dsh-fleet] ds worker diagnostics for %s: %s', sessionId, detail)
    return detail
  }

  async cancel(sessionId: string, reason: string): Promise<void> {
    this.promptIds.delete(sessionId)
    const agent = await this.requireAgent(sessionId)
    if (typeof agent.cancel !== 'function' || typeof agent.whenIdle !== 'function') {
      throw new Error('DSH agent.cancel or agent.whenIdle is unavailable')
    }
    agent.cancel({ kind: 'hook', reason })
    await agent.whenIdle()
  }
}
