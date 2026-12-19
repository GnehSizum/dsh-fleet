import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { parse } from 'yaml'
import type { DsTurn, ProbeDetails, ProbeSpec, StartSpec } from '../executors/adapter.ts'
import { DsBindingError, type DsHost } from '../executors/ds.ts'
import { ProcessStop } from '../executors/process.ts'
import { classifyDshTool, nestedDenial, policyAuditDetail, type PolicyDecision } from '../permissions/policy.ts'
import type { Ticket, TicketStore } from '../store/db.ts'
import { checkToolVerdict, reviewToolCall, type ToolJudge } from './judge.ts'
import type { ModelOptions } from './model-settings.ts'
import { modelSelectionSeed, toModelSelection, type ModelSeed } from './model-selection.ts'
import { redact } from './redact.ts'
import { service } from './service.ts'

type AgentLookup = { agent: Agent } | { error: { code: string; message?: string } }

export interface SessionController {
  resolveAgent(id: Agent['id']): Promise<AgentLookup>
  create(request: { sessionId: Agent['id']; cwd: string; agentPreset?: string }): Promise<{ sessionId: Agent['id'] }>
  rename?(input: { sessionId: Agent['id']; title: string }): unknown
}

export interface AgentPresets {
  list(): Promise<readonly { id: string; broken?: string }[]>
  composedPreset?(ctx: Agent['ctx']): string | undefined
  inspectCompositions?(ctx: Agent['ctx']): readonly { modules: readonly { moduleName: string }[] }[]
  readDocument?(id: string): Promise<{ content: string }>
}

interface WorkspaceRegistry {
  readonly archivedSessionIds: readonly Agent['id'][]
  archiveSession(id: Agent['id']): Promise<void>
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
  readonly events?: readonly SessionEvent[]
  readonly source?: 'live' | 'prepared'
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

function ptcModule(name: string): boolean {
  return /^(?:@deepseek-ai\/dsh-)?tool-(?:registry|executor)-ptc$/.test(name)
}

async function presetCapability(presets: AgentPresets, id: string): Promise<DsTurn['capability']> {
  try {
    const document = await presets.readDocument?.(id)
    if (!document) return 'unknown'
    // DSH uses !!js conditions. Treat them as data, never evaluate them.
    const plugins = parse(document.content, { logLevel: 'silent', maxAliasCount: 0 })
    let files = false
    let ptc = false
    function visit(rows: unknown[]) {
      for (const row of rows) {
        if (!row || typeof row !== 'object' || !('name' in row) || typeof row.name !== 'string') continue
        if ('disabled' in row && row.disabled === true) continue
        const config = 'config' in row ? row.config : undefined
        if (ptcModule(row.name)) ptc = true
        if (row.name === 'cordis:group' && Array.isArray(config)) visit(config)
        if (/^(?:@deepseek-ai\/dsh-)?tool-fs$/.test(row.name)) {
          if ('disabled' in row && row.disabled !== false) continue
          const fs = config as { read?: boolean; write?: boolean } | undefined
          files ||= (fs?.read ?? true) === true && (fs?.write ?? true) === true
        }
      }
    }
    visit(Array.isArray(plugins) ? plugins : [plugins])
    return ptc ? 'ptc' : files ? 'native' : 'insufficient'
  } catch {
    return 'unknown'
  }
}

// Only a real close of the latest turn containing this exact prompt is evidence.
// Cold DSH log repair can synthesize interrupted/forked closers for an open tail.
function turnEnd(events: readonly SessionEvent[], promptId: string): number | undefined {
  const start = events.findLastIndex(event => event.type === 'turn/start')
  const opening = events[start]
  if (opening?.type !== 'turn/start') return
  let matched = false
  for (let i = start + 1; i < events.length; i++) {
    const event = events[i]
    if (event.type === 'user/message' && event.data.id === promptId) matched = true
    if (event.type === 'turn/end') {
      if (matched && event.data.turn === opening.data.turn &&
          ['completed', 'aborted', 'blocked', 'error', 'max-tokens'].includes(event.data.reason?.kind)) return event.seq
      return
    }
  }
}

export class DshHost implements DsHost {
  private readonly promptIds = new Map<string, string>()
  private readonly activePrompts = new Map<string, { violation?: ProcessStop }>()
  private readonly guards = new Map<Agent, { cwd?: string; dispose: () => void }>()
  private recoveryQuery?: SessionQuery
  private presets?: AgentPresets
  private readonly createdPresets = new WeakMap<Agent, string>()

  constructor(
    private readonly ctx: Context,
    private readonly modelSeed?: ModelSeed,
    private readonly audit?: TicketStore['appendAudit'],
    private readonly judge?: ToolJudge,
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
  private get query(): SessionQuery | undefined {
    return this.recoveryQuery ?? this.service<SessionQuery>('sessionQuery')
  }

  private async observe<T>(id: Agent['id'], read: (cut: SessionObservation) => T, signal?: AbortSignal): Promise<T | undefined> {
    const query = this.query
    if (typeof query?.observeSession !== 'function') return undefined
    let observation: SessionObservation | undefined
    try {
      signal?.throwIfAborted()
      observation = await query.observeSession(id, { signal })
      signal?.throwIfAborted()
      return read(observation)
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
      const hidden = await this.observe(id, ({ header }) => header.origin === 'subagent')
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
    let agent: Agent
    if (controller) {
      // Ordinary sessions remain resolvable by the controller across restarts.
      // A cwd-only request avoids a sidebar workspace named after the worktree UUID.
      const created = await controller.create({ sessionId: id, cwd, ...(agentPreset && { agentPreset }) })
      if (created?.sessionId !== id) throw new DsBindingError()
      agent = await this.requireAgent(id)
    } else {
      if (typeof this.ctx.agents?.create !== 'function') throw new Error('DSH agents.create is unavailable')
      agent = (await this.ctx.agents.create({
        sessionId: id, meta: { cwd, origin: 'subagent', ...(agentPreset && { agentPreset }) },
      })).agent
    }
    if (agentPreset) this.createdPresets.set(agent, agentPreset)
    return agent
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
      const transport = name === 'run_code' && parent === undefined
      const inner = transport ? ptcSdkTool(args) : undefined
      const result = transport
        ? this.classifyPtcTransport(inner, agent)
        : classifyDshTool({ name, args }, { cwd, workingDirectory })
      try {
        const detail = result.rule === 'nested_orchestration'
          ? JSON.stringify({ rule: result.rule, decision: result.decision, tool: inner ?? name, code: 'policy_violation' })
          : policyAuditDetail(name, result)
        this.audit?.(ticketId, 'policy', 'tool_call', detail)
      } catch {
        this.ctx.logger.warn('Could not audit L0 decision for DS worker %s', sessionId)
      }
      if (result.rule === 'nested_orchestration') {
        const prompt = this.activePrompts.get(sessionId)
        if (prompt) prompt.violation = new ProcessStop('policy_violation', result.reason)
        agent.cancel?.({ kind: 'hook', reason: result.reason })
      }
      if (result.decision === 'deny') return { kind: 'deny', reason: result.reason }
      if (result.decision === 'allow') return next()
      const request = {
        ticketId, tool: name, command: result.command, path: result.path, cwd: result.commandCwd ?? workingDirectory, signal,
      }
      const reviewed = await reviewToolCall(this.judge, request, cwd, 'tool_call', this.audit)
      if (signal.aborted) return { kind: 'cancel' }
      const verdict = checkToolVerdict(this.judge, reviewed, request, this.audit)
      return verdict.decision === 'allow' ? next() : { kind: 'deny', reason: verdict.reason }
    }, { prepend: true })
    this.guards.set(agent, { cwd, dispose })
  }

  private classifyPtcTransport(name: string | undefined, agent: Agent): PolicyDecision {
    // DSH reserves run_code for its PTC executor. Arbitrary programs have native
    // Node APIs, so permit only an SDK call whose nested dispatch re-enters this guard.
    const denied = nestedDenial(name)
    if (denied) return denied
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
  }

  // The roster has no document revision. Re-read it only when creating a new worker.
  private async workerPreset(): Promise<string | undefined> {
    const presets = this.presets
    if (!presets) return
    const usable = (await presets.list()).filter(preset => preset.broken === undefined)
    let fallback: string | undefined
    for (const { id } of usable.sort((a, b) => Number(b.id === 'standard') - Number(a.id === 'standard'))) {
      const capability = await presetCapability(presets, id)
      if (capability === 'native') return id
      if (capability === 'ptc') fallback ??= id
    }
    if (fallback) return fallback
    throw new Error('No verified DS worker preset with file tools or guarded PTC')
  }

  async probe({ cwd, signal, dsTurn }: ProbeSpec, sessionId: string): Promise<ProbeDetails> {
    const id = sessionId as Agent['id']
    const unknown = (reason: string): ProbeDetails => ({ probe: 'unknown', reason })
    if (!this.query?.observeSession) return unknown('DS 会话查询服务不可用，待核查')
    const before = this.ctx.agents?.get?.(id)
    const result = await this.observe(id, cut => {
      const { header, source } = cut
      const live = this.ctx.agents?.get?.(id)
      if (live !== before) return unknown('核查期间 DS Agent 已更换，请重新核查')
      if (!/^fleet-.+$/.test(id) || header.id !== id || !header.cwd?.trim() || !cwd.trim() ||
          canonicalPath(header.cwd) !== canonicalPath(cwd) || (live && !boundWorker(live, id, cwd))) {
        return unknown('DS 会话身份或工作目录不匹配，待核查')
      }
      if (live && live.status !== 'idle') return { probe: 'alive' as const, reason: 'DS 会话仍在执行，待核查' }
      const endSeq = dsTurn && turnEnd(cut.events ?? [], dsTurn.promptId)
      if (endSeq != null && (dsTurn?.endSeq === undefined || dsTurn.endSeq === endSeq)) {
        return { probe: 'gone' as const, endSeq }
      }
      return unknown(live || source === 'live' ? 'DS 会话空闲，缺少本轮结束证据' : '仅有 DS 历史会话，缺少本轮结束证据')
    }, signal)
    return result ?? unknown('DS 会话缺失，无法确认上一轮是否结束')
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
    const query = this.query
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

  async prompt(sessionId: string, text: string, signal: AbortSignal, cwd: string, onEvent?: StartSpec['onEvent']): Promise<void> {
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
    const presets = this.presets
    const created = this.createdPresets.get(agent)
    this.createdPresets.delete(agent)
    const preset = presets?.composedPreset?.(agent.ctx) ?? agent.session.header.agentPreset ?? created ?? null
    const mounted = presets?.inspectCompositions?.(agent.ctx).flatMap(row => row.modules)
    let capability: DsTurn['capability'] = 'unknown'
    if (mounted?.length) {
      if (mounted.some(({ moduleName }) => ptcModule(moduleName))) capability = 'ptc'
      else capability = this.ctx.tools.get('read', agent) && this.ctx.tools.get('write', agent) ? 'native' : 'insufficient'
    } else if (presets && preset) {
      capability = await presetCapability(presets, preset)
    }
    const turn: DsTurn = { promptId: id, preset: preset && redact(preset), capability }
    if (capability === 'ptc') {
      turn.ptcReason = !created ? 'existing_session' : created === preset ? 'no_verified_native_preset' : 'host_override'
    }
    signal.throwIfAborted()
    this.guardWorker(agent, cwd, sessionId)
    onEvent?.({ type: 'ds_turn', turn })
    signal.throwIfAborted()
    const prompt: { violation?: ProcessStop } = {}
    this.activePrompts.set(sessionId, prompt)
    try {
      agent.followup({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
      await agent.whenIdle()
    } finally {
      this.activePrompts.delete(sessionId)
      if (prompt.violation) throw prompt.violation
    }
    const endSeq = turnEnd(agent.session.snapshotEvents?.() ?? [], id)
    if (endSeq !== undefined) onEvent?.({ type: 'ds_turn', turn: { ...turn, endSeq } })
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
