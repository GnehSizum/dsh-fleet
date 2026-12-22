import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { agyDisabled, builtInModels, defaultLowQuotaPercent, evidenceLimits, type DeploymentConfig } from '../deployment.ts'
import type { AgentKind } from '../contracts.ts'
import type { AgentAdapter } from '../executors/adapter.ts'
import { spawnAcp } from '../executors/acp.ts'
import { AgyAdapter } from '../executors/agy.ts'
import { CodexAdapter, codexConfigModel } from '../executors/codex.ts'
import { GrokAdapter } from '../executors/grok.ts'
import { DsAdapter, DsBindingError } from '../executors/ds.ts'
import { AgyCapabilityGuard } from '../executors/guard.ts'
import { dshUsage, tokens } from '../store/cost.ts'
import { TicketStore, type ContinuationResult, type TeamBinding, type Ticket, type TicketQuery } from '../store/db.ts'
import { ticketTeamId } from '../store/tickets.ts'
import { Foreman } from '../team/foreman.ts'
import { recordedTree } from '../team/snapshot.ts'
import { ticketSlug, WorktreeManager } from '../worktree/manager.ts'
import { currentAgy, resolveAgy, type AgyStatus } from './agy-availability.ts'
import { spawnWorktreeAgy, worktreeGuard } from './agy-cage.ts'
import { ticketAction } from './control.ts'
import { deliveryForResult, ResultDeliveryQueue } from './delivery.ts'
import { DshHost, type AgentPresets, type SessionQuery } from './ds-host.ts'
import { probeExecutors } from './health.ts'
import { fleetRoute } from './http.ts'
import { Judge, judgeRevision, type ToolJudge } from './judge.ts'
import { createModelCatalog } from './model-catalog.ts'
import { modelIdentity } from './model-identity.ts'
import { modelDefaultsKey, modelDefaultsView, modelOverridesSchema, parseModelOverrides, resolveExecutionConfig, sessionModelDefaultsKey, ticketOverrides, type ModelDefaults, type ModelDefaultsView, type ModelOverrides } from './model-settings.ts'
import { createQuotaService } from './quota-probe.ts'
import type { HostQuota } from './quota.ts'
import { redact } from './redact.ts'
import type { AnswerRequest, AppendInputRequest, RetryRequest } from './requests.ts'
import { Scheduler, type AdapterDefaults } from './scheduler.ts'
import { sandboxStatus } from './sandbox-status.ts'
import { service } from './service.ts'
import { attachTools, isFleetRoot, type Delegation } from './tools.ts'
import { TraceStore, type TraceEntry } from './trace.ts'
import { verifierPrefix } from './verifier.ts'
import { matchesTree } from './evidence-binding.ts'
import { RuntimeReview } from './runtime-review.ts'
import { RuntimeOperations } from './runtime-operations.ts'
import { EvidenceCollector } from './evidence.ts'
import { worktreeHooks } from './runtime-worktree.ts'

function fallbackLabel(kind: AgentKind, from: AgentKind): string {
  return `${kind}（from ${from}）`
}

function ticketTimes({ state, createdAt, updatedAt }: Pick<Ticket, 'state' | 'createdAt' | 'updatedAt'>,
  run?: { startedAt: number | null; finishedAt: number | null }) {
  const end = state === 'queued' || state === 'running' ? Date.now() : updatedAt
  return {
    elapsedMs: Math.max(0, end - createdAt),
    runElapsedMs: run?.startedAt == null ? null : Math.max(0, (run.finishedAt ?? end) - run.startedAt),
  }
}

export interface DelegationConflict {
  status: 409
  code: 'request_conflict'
  message: string
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue)
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalJsonValue((value as Record<string, unknown>)[key])]))
  return value
}

function delegationFingerprint(input: Delegation) {
  const title = input.title ?? input.brief.trim().split(/\r?\n/, 1)[0].slice(0, 80)
  const normalized = {
    kind: input.kind, mode: input.mode ?? 'implement', brief: input.brief, repo: input.repo, title,
    note: input.note ?? null, context: input.context === undefined ? null : canonicalJsonValue(input.context),
    model: input.model?.trim() ?? null, effort: input.kind === 'agy' ? null : input.effort ?? null,
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

export class FleetRuntime {
  readonly quota: ReturnType<typeof createQuotaService>
  readonly teams?: Foreman
  private recovery?: Promise<void>
  private readonly store: TicketStore
  private readonly restrictedVerifiers = new WeakSet<Agent>()
  private readonly worktrees: WorktreeManager
  private readonly agyStatus: AgyStatus
  private readonly scheduler: Scheduler
  private readonly traces: TraceStore
  private readonly dsHost: DshHost
  private readonly cleanup = new AbortController()
  private readonly deliveries?: ResultDeliveryQueue
  private readonly modelDefaults: ModelDefaults
  private readonly codexDefaultModel: string | null
  private readonly modelCatalog: ReturnType<typeof createModelCatalog>
  private readonly policyRevision: number
  private readonly reviews: RuntimeReview
  private readonly operations: RuntimeOperations

  constructor(private readonly ctx: Context, config: DeploymentConfig, probe?: ReturnType<typeof probeExecutors>, quota?: HostQuota) {
    const { stateDir, maxConcurrent, pools, timeoutMs, maxDurationMs, idleTimeoutMs, baseRef, fallback, deliver, codex, agy, ds } = config
    const totalTimeoutMs = maxDurationMs ?? timeoutMs
    const agyTimeoutMs = maxDurationMs ?? agy.timeoutMs
    if (codex.autoReview && codex.sandbox === 'read-only') {
      throw new Error('codex.sandbox=read-only requires codex.autoReview=false')
    }
    this.worktrees = new WorktreeManager(stateDir, baseRef, evidenceLimits(config))
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const notify = deliver.enabled && deliver.mode !== 'panel'
    this.store = new TicketStore(join(stateDir, 'fleet.sqlite'), notify
      ? (ticket, runKey, report) => deliveryForResult(ticket, runKey, report, deliver.mode) : undefined)
    if (notify) this.deliveries = new ResultDeliveryQueue(ctx, this.store, this.cleanup.signal, deliver.mode)
    this.traces = new TraceStore(stateDir)
    const audit = this.store.appendAudit.bind(this.store)
    if (this.store.hasLegacyOverrides()) {
      ctx.logger.warn('Ignoring legacy Fleet model, session, prompt and judge overrides in SQLite. Use deployment configuration.')
    }
    if (!quota && (config.budget.pauseOnLowQuota || config.budget.lowQuotaPercent !== defaultLowQuotaPercent)) {
      ctx.logger.warn('Host quota unavailable. Fleet budget.lowQuotaPercent and pauseOnLowQuota are inactive.')
    }
    this.policyRevision = judgeRevision(config.judge)
    const reviewer = new Judge(ctx, config.judge, audit, this.policyRevision, this.store)
    const judge: ToolJudge = {
      review: reviewer.review.bind(reviewer),
      currentRevision: () => {
        this.cleanup.signal.throwIfAborted()
        return judgeRevision(config.judge)
      },
    }
    const agyModel = agy.model ?? builtInModels.agy
    const grok = { model: config.grok?.model, effort: config.grok?.effort ?? 'high' }
    const dsModel = ds.model ?? builtInModels.ds
    this.agyStatus = resolveAgy(agy)
    const caged = this.agyStatus.isolation === 'bwrap'
    // Catalog and quota helpers execute the host CLI outside the cage.
    const hostAgy = this.agyStatus.enabled && !caged
    this.quota = createQuotaService({ hostAgy })
    this.modelCatalog = createModelCatalog(ctx, ds.provider, undefined, hostAgy)
    this.modelDefaults = {
      codex: { model: codex.model ?? builtInModels.codex, effort: codex.effort },
      agy: { model: agyModel },
      grok: { model: grok.model ?? builtInModels.grok, effort: grok.effort },
      ds: { model: dsModel, effort: ds.reasoningEffort },
    }
    this.codexDefaultModel = codex.model ?? codexConfigModel() ?? builtInModels.codex
    const collector = new EvidenceCollector(this.store, this.worktrees, config.verification, this.modelDefaults,
      ds.provider, this.cleanup.signal)
    this.dsHost = new DshHost(ctx, { ...ds, model: dsModel }, audit, judge, (runId) => {
      const run = this.store.getRun(runId)
      return !!run && run.finishedAt === null
    })
    const adapters = new Map<AgentKind, AgentAdapter>([
      ['codex', new CodexAdapter(join(stateDir, 'tmp'), undefined, this.store)],
      ['grok', new GrokAdapter(join(stateDir, 'tmp'))],
      ['ds', new DsAdapter(this.dsHost, (ticketId, action, detail) => this.store.appendAudit(ticketId, 'ds', action, detail))],
    ])
    if (this.agyStatus.enabled) {
      const guard = caged ? worktreeGuard() : new AgyCapabilityGuard()
      adapters.set('agy', new AgyAdapter(this.store, caged ? spawnWorktreeAgy : spawnAcp, judge, guard))
    }
    this.scheduler = new Scheduler(this.store, adapters, {
      maxConcurrent, pools, repoConcurrency: config.schedule.repoConcurrency, deferRecovery: config.team?.enabled,
      agyEnabled: this.agyStatus.enabled, fallback: agy.enabled === true ? fallback : undefined,
      budget: config.budget, quota, judgeRevision: this.policyRevision, prompt: config.prompt,
      trace: (id, entry) => this.recordTrace(id, entry),
      flushDeliveries: this.deliveries && (() => { void this.deliveries?.flushDeliveries() }),
      onTicketError: (id, operation, error) => this.ctx.logger.error('Could not %s fleet ticket %s: %s', operation, id, redact(String(error))),
      defaults: new Map<AgentKind, AdapterDefaults>([
        ['codex', { timeoutMs: totalTimeoutMs, idleTimeoutMs, ...codex }],
        ['agy', { ...agy, timeoutMs: agyTimeoutMs, idleTimeoutMs, model: agyModel, sandbox: 'workspace-write' }],
        ['grok', { ...grok, timeoutMs: totalTimeoutMs, idleTimeoutMs, sandbox: 'workspace-write' }],
        ['ds', { model: dsModel, effort: ds.reasoningEffort, timeoutMs: totalTimeoutMs, idleTimeoutMs, sandbox: 'workspace-write' }],
      ]),
      ...worktreeHooks(ctx, stateDir, this.store, this.worktrees),
    })
    // Automatic registration does not grant team or fallback permission.
    const teamAgy = { ...agy, enabled: agy.enabled === true && this.agyStatus.enabled }
    if (config.team?.enabled) this.teams = new Foreman({ ...config, agy: teamAgy }, this.store, this.scheduler, {
      resolve: task => {
        const { model, effort } = resolveExecutionConfig(task.executor, this.modelDefaults[task.executor], undefined, undefined, task)
        if (task.executor === 'agy') return { model, effort: task.effort }
        if (!effort) throw new Error('Unsupported team model effort')
        return { model, effort }
      },
      create: (id, task, repo, session, binding) => this.createTicket(id, {
        repo, kind: task.executor, title: task.title, brief: task.brief, context: task.context,
        mode: task.mode, model: task.model ?? undefined, effort: task.effort,
      }, session, binding),
      dispatched: ({ id, kind, mode, attempts }) => this.recordTrace(id, { event: 'delegate', kind, mode, attempt: attempts }),
      evidence: async (ticket, signal) => {
        // Reconstruct the exact public evidence from host caches. Never run tests or a model here.
        const current = await collector.collectEvidence(ticket, signal)
        if (current.status !== 200) return
        const tree = recordedTree(this.store, ticket.id)
        if (matchesTree(current, tree)) return current
      },
      error: error => this.ctx.logger.error('Fleet Foreman stopped: %s', redact(String(error))),
    })
    this.operations = new RuntimeOperations(ctx, this.store, this.scheduler, this.teams, this.cleanup.signal,
      () => this.recovery, probe ?? probeExecutors(undefined, Date.now, () => currentAgy(this.agyStatus)))
    this.reviews = new RuntimeReview(ctx, this.store, collector, config.review, this.agyStatus.enabled, this.cleanup.signal,
      this.operations.scopedTicket.bind(this.operations), this.scheduleContinuation.bind(this), codex.model, agy)
  }

  whenRecovered() { return this.recovery ?? Promise.resolve() }

  mount(): void {
    const attached = new Map<Agent, () => void>()
    const pending = new Set<Agent>()
    const { cleanup, deliveries } = this
    const deliveryTimer = deliveries && setInterval(() => { void deliveries.flushDeliveries() }, 5_000).unref()
    let unregisterHttp: (() => void) | undefined
    const attach = (agent: Agent) => {
      const header = agent.session?.header
      if (header) pending.delete(agent)
      else if (!pending.has(agent)) {
        this.ctx.logger.warn('Skipping Fleet tool registration for agent %s without a session header', agent.id)
        pending.add(agent)
      }
      if (agent.id.startsWith(verifierPrefix)) {
        // The verifier must be physically unable to write or inspect beyond the supplied evidence.
        if (!this.restrictedVerifiers.has(agent)) {
          agent.ctx.tools.restrict({ allow: [] })
          agent.ctx.on('tools/pre-execute', async () => ({ kind: 'deny', reason: 'Verifier tools are disabled' }), { prepend: true })
          this.restrictedVerifiers.add(agent)
        }
        return
      }
      if (agent.id.startsWith('fleet-') || header?.id?.startsWith('fleet-')) {
        // DSH can replace an agent when it compacts or reloads the same session.
        try {
          const ticket = this.store.getTicket(agent.id.slice('fleet-'.length))
          if (ticket?.kind !== 'ds') throw new DsBindingError()
          this.dsHost.guardWorker(agent, ticket.cwd, `fleet-${ticket.id}`)
        } catch {
          this.dsHost.denyWorker(agent)
          this.ctx.logger.error('DS worker binding failed for %s; all tools denied', agent.id)
        }
        return
      }
      if (isFleetRoot(agent) && !attached.has(agent)) attached.set(agent, attachTools(agent, this))
    }
    const attachExisting = () => {
      for (const agent of this.ctx.agents.list?.() ?? []) {
        try {
          attach(agent)
        } catch (error) {
          this.ctx.logger.warn('Could not attach fleet tools to an existing agent: %s', redact(String(error)))
        }
      }
    }
    this.ctx.effect(() => async () => {
      cleanup.abort()
      clearInterval(deliveryTimer)
      try {
        unregisterHttp?.()
        for (const detach of attached.values()) detach()
      } finally {
        try {
          await this.recovery
          await this.teams?.close()
          await this.scheduler.close()
        } finally {
          this.dsHost.dispose()
          this.store.close()
        }
      }
    })

    try {
      this.ctx.on('agent/created', ({ agent }) => {
        attach(agent)
        for (const candidate of pending) {
          if (candidate.session?.header) attach(candidate)
        }
        return undefined
      })
      this.reviews.verifierHook = true
      this.ctx.on('agent/disposed', ({ agent }) => {
        pending.delete(agent)
        this.dsHost.detachGuard(agent)
        attached.get(agent)?.()
        attached.delete(agent)
      })
      const usageTurns = new WeakMap<object, { runId: string; source: 'executor' | 'notification' } | null>()
      this.ctx.on('session/event', (session, event) => {
        if (cleanup.signal.aborted) return
        if (event.type === 'turn/start' || event.type === 'turn/end') usageTurns.delete(session)
        if (event.type === 'user/message') {
          const { source, id } = event.data
          if (source?.kind === 'dsh-fleet') {
            const runId = this.store.notificationRun(session.id, id, source.ticketId, source.generation)
            // A batched turn cannot be assigned to any one of its notices.
            if (runId) usageTurns.set(session, usageTurns.has(session) ? null : { runId, source: 'notification' })
          } else if (session.id.startsWith('fleet-')) {
            const ticket = this.store.getTicket(session.id.slice('fleet-'.length))
            const run = ticket?.currentRunId && this.store.getRun(ticket.currentRunId)
            if (run && run.kind === 'ds' && run.dsTurn?.promptId === id && run.finishedAt === null) {
              usageTurns.set(session, { runId: run.runId, source: 'executor' })
            }
          }
        }
        const turn = usageTurns.get(session)
        const verifier = this.reviews.activeVerifiers.get(session.id)
        if (turn?.source === 'executor' && event.type === 'request/header') {
          const run = this.store.getRun(turn.runId)
          if (run?.model && run.model !== event.data.header.config.model) {
            this.scheduler.abortTeamJob(run.ticketId, 'DS selected an unapproved model')
          }
        }
        if (verifier && event.type === 'request/header') {
          const { provider, model } = event.data.header.config
          verifier.identity = modelIdentity(provider, model)
        }
        if ((!turn && !verifier) || (event.type !== 'assistant/message' && event.type !== 'assistant/attempt')) return
        const chunk = event.data.stream?.findLast(item => item.type === 'chunk' && item.chunk.type === 'usage')
        const usage = (event.type === 'assistant/message' && event.data.usage) ||
          (chunk?.type === 'chunk' && chunk.chunk.type === 'usage' && chunk.chunk.usage)
        // The message and its last stream snapshot describe the same step.
        if (!usage && event.type !== 'assistant/attempt') return
        const step = usage ? dshUsage(usage) : {}
        if (verifier) {
          if (!usage && verifier.steps.has(event.seq)) return
          verifier.steps.set(event.seq, tokens(step))
          if (!usage) {
            const run = this.store.getRun(verifier.runId)
            if (run) this.store.appendAudit(run.ticketId, 'verifier', 'usage_missing', JSON.stringify({
              runId: verifier.runId, eventId: session.id, seq: event.seq,
            }))
          }
        } else if (turn) this.store.recordUsage(turn.runId, step, turn.source, event.seq)
      })
    } catch (error) {
      this.ctx.logger.warn('Fleet agent hooks unavailable; trying existing agents: %s', redact(String(error)))
    }
    attachExisting()
    if (typeof this.ctx.inject === 'function') {
      this.ctx.inject(['sessionQuery'], (child) => {
        this.dsHost.setRecoveryQuery(service<SessionQuery>(child, 'sessionQuery'))
        child.effect(() => () => this.dsHost.setRecoveryQuery(undefined))
      })
      this.ctx.inject(['agentPresets'], (child) => {
        this.dsHost.setAgentPresets(service<AgentPresets>(child, 'agentPresets'))
        child.effect(() => () => this.dsHost.setAgentPresets(undefined))
      })
    }
    const ordinary = (ticket: Ticket) => !this.scheduler.isFrozen(ticket.id) && !this.store.isTeamTicket(ticket.id)
    const cleanWorkers = () => {
      if (cleanup.signal.aborted) return
      void this.dsHost.cleanupLegacy(this.store.listTickets({ kind: 'ds' }).filter(ordinary), cleanup.signal).catch((error) => {
        if (!cleanup.signal.aborted) this.ctx.logger.warn('Could not clean up legacy DS sessions: %s', redact(String(error)))
      })
    }
    const dispatch = () => {
      if (cleanup.signal.aborted) return
      for (const ticket of this.store.listTickets({ state: 'queued' })) {
        if (ordinary(ticket)) this.enqueue(ticket)
      }
      if (typeof this.ctx.inject === 'function') this.ctx.inject(['workspaceRegistry', 'sessionQuery'], cleanWorkers)
      else cleanWorkers()
    }
    if (this.teams || this.store.listTickets({ state: 'running' }).length || this.store.listBlockedForRecheck().length) {
      this.recovery = this.recover(cleanup.signal)
        .catch(error => this.ctx.logger.error('Could not recover Fleet tickets: %s', redact(String(error))))
        .finally(dispatch)
        .catch(error => this.ctx.logger.error('Could not load Fleet queue: %s', redact(String(error))))
    } else dispatch()
    try {
      // Scoped optional inject: `ctx.get` cannot see a service the plugin did not inject, and a hard
      // inject would leave the whole plugin pending on profiles without a Web server (headless).
      const inject = (this.ctx as unknown as { inject?: (deps: string[], setup: (child: unknown) => void) => unknown }).inject
      if (typeof inject === 'function') {
        this.ctx.inject(['webServer'], (child) => {
          const webServer = (child as unknown as { webServer: WebServer }).webServer
          unregisterHttp = webServer.register(fleetRoute(webServer, this))
          child.effect(() => () => { unregisterHttp?.(); unregisterHttp = undefined })
        })
      } else {
        // Test hosts and minimal embeddings without `inject` still expose the service directly.
        const webServer = service<WebServer>(this.ctx, 'webServer')
        if (webServer) unregisterHttp = webServer.register(fleetRoute(webServer, this))
      }
    } catch (error) {
      this.ctx.logger.warn('Could not register Fleet panel routes: %s', redact(String(error)))
    }
    void deliveries?.flushDeliveries()
  }

  private async recover(signal: AbortSignal) {
    const teams = this.teams
    const isolate = async (stage: 'reconcile' | 'resume', error: unknown) => {
      if (!teams || signal.aborted) return
      teams.recoveryFailure = { stage, at: Date.now() }
      this.ctx.logger.error('Fleet team recovery stopped at %s: %s', stage, redact(String(error)))
      await teams.close()
      await teams.quarantine(stage, cause => this.ctx.logger.error('Fleet team quarantine error: %s', redact(String(cause))))
    }
    // Fence uncertain bindings before the ordinary pass can recover runs,
    // expire leases or pump work submitted during startup.
    if (teams) {
      try { await teams.reconcile(signal) } catch (error) { await isolate('reconcile', error) }
    }
    const count = await this.scheduler.recover(signal)
    if (count) this.ctx.logger.info('Reconciled %d interrupted fleet ticket(s)', count)
    if (teams && !signal.aborted && !teams.recoveryFailure) {
      try { await teams.resume() } catch (error) { await isolate('resume', error) }
    }
  }

  private enqueue(ticket: Ticket): void {
    const logError = (error: unknown) => {
      this.ctx.logger.error('Could not persist fleet ticket %s result: %s', ticket.id, redact(String(error)))
    }
    try {
      void this.scheduler.enqueue(ticket).catch(logError)
    } catch (error) {
      logError(error)
    }
  }

  private recordTrace(ticketId: string, entry: TraceEntry): void {
    try {
      this.traces.append(ticketId, entry)
    } catch (error) {
      this.ctx.logger.warn('Could not append fleet trace for %s: %s', ticketId, redact(String(error)))
    }
  }

  async recommendationGate(input: Delegation, initiatorSession: string) {
    if (!this.modelDefaultsView(initiatorSession).recommended[input.kind]) return
    const missing = [
      ...(!input.model?.trim() ? ['model'] : []),
      ...(input.kind !== 'agy' && !input.effort ? ['effort'] : []),
    ]
    if (missing.length === 0) return
    await this.modelCatalog.refresh()
    return {
      status: 409 as const,
      code: 'recommendation_required' as const,
      message: '推荐模式已启用：请由主 agent 根据任务选择最合适的模型与推理强度，并在 fleet_delegate 中显式传入 model 和 effort 后重试。',
      kind: input.kind,
      missing,
      candidates: this.modelCatalog.current()[input.kind].map(model => ({
        model: model.id, name: model.name, ...(model.efforts?.length ? { efforts: model.efforts } : {}),
      })),
    }
  }

  delegate(input: Delegation & { requestId: string }, signal: AbortSignal, initiatorSession: string): { ticketId: string } | DelegationConflict
  delegate(input: Delegation & { kind: 'codex' | 'ds' | 'grok' }, signal: AbortSignal, initiatorSession: string): { ticketId: string }
  delegate(input: Delegation, signal: AbortSignal, initiatorSession: string): { ticketId: string } | typeof agyDisabled
  delegate(input: Delegation, signal: AbortSignal, initiatorSession: string) {
    signal.throwIfAborted()
    const requestId = input.requestId?.trim()
    const fingerprint = requestId ? delegationFingerprint(input) : undefined
    if (requestId) {
      const previous = this.store.delegationRequest(initiatorSession, requestId)
      if (previous) {
        if (previous.fingerprint === fingerprint) return { ticketId: previous.ticketId }
        return { status: 409 as const, code: 'request_conflict' as const, message: 'requestId 已被另一份不同的派工输入使用；请用新的 requestId 重试。' }
      }
    }
    if (input.kind === 'agy' && !this.agyStatus.enabled) return agyDisabled
    const ticket = this.createTicket(randomUUID(), input, initiatorSession, undefined, requestId ? { initiatorSession, requestId, fingerprint: fingerprint! } : undefined)
    this.enqueue(ticket)
    return { ticketId: ticket.id }
  }

  private createTicket(id: string, { brief, kind, mode = 'implement', repo, title, note, context, model, effort }: Delegation,
    initiatorSession: string, binding?: TeamBinding, request?: { initiatorSession: string; requestId: string; fingerprint: string }) {
    title ??= brief.trim().split(/\r?\n/, 1)[0].slice(0, 80)
    const { dir, branch } = this.worktrees.location({ ticketId: id, slug: ticketSlug(title) })
    const ticket = this.store.createTicket({
      id, title, brief, context, kind, mode, repo, cwd: dir, branch,
      model: model?.trim(), effort: kind === 'agy' && !binding ? undefined : effort,
      writeScope: this.scheduler.writeScope(kind, mode), initiatorSession,
      policyRevision: this.policyRevision,
    }, note, binding, request)
    if (!binding) this.recordTrace(id, { event: 'delegate', kind, mode, attempt: ticket.attempts })
    if (kind === 'agy' && effort) {
      this.recordTrace(id, { event: 'warning', message: 'effort ignored for agy', kind, attempt: ticket.attempts })
    }
    return ticket
  }

  private activity(ticketId: string) {
    try {
      const events = this.traces.read(ticketId, 50)
      const latest = events[0]
      if (!latest) return {}
      const tool = events.find(event => event.event === 'tool')
      const doing = tool && (tool.status === 'in_progress' || tool.status === 'pending')
        ? { doing: { name: tool.name ?? '', status: tool.status } } : {}
      return { ...doing, ...(Date.now() - latest.at > 90_000 ? { stillAt: latest.at } : {}) }
    } catch {
      return {}
    }
  }

  status({ ticketId, includeRepos, ...query }: TicketQuery & { ticketId?: string; includeRepos?: true } = {}) {
    if (ticketId && query.initiatorSession !== undefined) this.operations.scopedTicket(ticketId, query.initiatorSession)
    const { items, total, running } = this.store.queryTickets(query, ticketId)
    return {
      total,
      ...(includeRepos && { repos: this.store.listRepos(query.initiatorSession) }),
      ...(query.initiatorSession !== undefined && !ticketId && { running }),
      tickets: items.map(({
        id, title, repo, kind, mode, fallbackFrom, state, stage, generation, acknowledged, currentRunId, initiatorSession, createdAt, updatedAt,
        startedAt, finishedAt, summary, runModel, runEffort, usage, review,
      }) => ({
        id, title, repo, kind, mode, state, stage, generation, acknowledged, currentRunId, initiatorSession,
        ...(fallbackFrom && { fallbackFrom, kindLabel: fallbackLabel(kind, fallbackFrom) }),
        ...ticketTimes({ state, createdAt, updatedAt }, { startedAt, finishedAt }),
        summary, model: runModel ?? (kind === 'codex' && runEffort ? this.codexDefaultModel : null), effort: runEffort, usage, review,
        ...(state === 'running' ? this.activity(id) : {}),
      })),
    }
  }

  collect(ticketId: string, session?: string) {
    const ticket = this.operations.scopedTicket(ticketId, session)
    const attention = ticket?.state === 'blocked' && this.store.pendingAttention(ticketId)
    const view = this.store.latestReportView(ticketId)
    if (!ticket || !view) throw new Error(`No report for ticket ${ticketId}`)
    return { ...view.report, ...this.store.verificationInfo(ticketId, view.reportId), mode: ticket.mode, reportId: view.reportId,
      ...(attention && view.runId === ticket.currentRunId && view.generation === ticket.generation &&
        { attentionId: attention.attentionId }),
      runId: view.runId, generation: view.generation }
  }

  events(after: number, limit = 100, session?: string) { return this.store.changeEvents(after, limit, session) }

  pending(session: string) { return this.store.pending(session) }

  trace(ticketId: string, limit?: number, session?: string) {
    return { events: this.operations.scopedTicket(ticketId, session) ? this.traces.read(ticketId, limit) : [] }
  }

  detail(ticketId: string) {
    const ticket = this.store.getTicket(ticketId)
    if (!ticket) return
    const attention = this.store.pendingAttention(ticketId)
    const run = this.store.runForTicket(ticket)
    const reportView = this.store.latestReportView(ticketId)
    const delivery = this.store.latestDelivery(ticketId)
    const action = ticketAction(ticket.state, {
      pending: !!attention,
      canRecheck: !!run && ticket.currentRunId === run.runId && run.finishedAt === null &&
        (run.outcome === 'alive' || run.outcome === 'unknown'),
      busy: this.store.hasRunInWorktree(ticket),
      canCancel: this.scheduler.canCancel(ticket) && (ticket.state !== 'running' || run?.finishedAt === null),
    })
    return {
      teamId: this.store.teamTransaction(db => ticketTeamId(db, ticketId), 'read'),
      action, ...ticketTimes(ticket, run),
      ...(action?.kind === 'retry' && { retryModel: {
        settings: ticketOverrides(ticket), inherited: this.modelDefaultsView(ticket.initiatorSession).effective[ticket.kind],
      } }),
      ticket, cost: this.store.costSummary(ticketId), usage: this.store.ticketUsage(ticketId), usageByRun: this.store.usageByRun(ticketId),
      ...(run && {
        promptVersion: run.promptVersion, promptFragments: run.promptFragments, packageVersion: run.packageVersion,
        promptRevision: run.promptRevision, overrides: run.overrides,
      }),
      ...(run?.modelSource && { executionConfig: {
        model: run.model, effort: run.effort, modelSource: run.modelSource, effortSource: run.effortSource,
      } }),
      ...(ticket.fallbackFrom && { kindLabel: fallbackLabel(ticket.kind, ticket.fallbackFrom) }),
      report: reportView ? { ...reportView.report, ...this.store.verificationInfo(ticketId, reportView.reportId),
        runId: reportView.runId, generation: reportView.generation } : null,
      reportId: reportView?.reportId ?? null,
      review: this.store.latestReview(ticketId),
      delivery: delivery && { ...delivery, canRetry: !!this.deliveries && delivery.canRetry },
      ...(ticket.state === 'running' && run?.progressSummary != null && { progressSummary: run.progressSummary }),
      ...(attention && { attention }),
      permissions: this.store.permissionHistory(ticketId),
      audit: this.store.listAudit(ticketId, 100),
      trace: this.traces.read(ticketId),
    }
  }

  private disabledTicket(ticketId: string) {
    return !this.agyStatus.enabled && this.store.getTicket(ticketId)?.kind === 'agy'
  }

  answer(ticketId: string, body: AnswerRequest, caller?: Agent) {
    if (caller) {
      if (!isFleetRoot(caller)) return { status: 403 as const, error: '仅根会话可回答' }
      if (this.store.getTicket(ticketId)?.initiatorSession !== caller.id) {
        return { status: 400 as const, error: '当前会话中不存在该工单' }
      }
    }
    if (this.disabledTicket(ticketId)) return agyDisabled
    const answer = this.store.answer(ticketId, body)
    if (caller && answer.status === 404) return { status: 400 as const, error: '工单中不存在该问题' }
    if (caller && answer.status === 409) return { status: 409 as const, error: '问题已失效、已回答或请求冲突' }
    if (answer.status !== 200) return answer
    if (answer.queued) this.enqueue(answer.queued)
    return { status: 200 as const, result: answer.result }
  }

  async modelOptions() {
    await this.modelCatalog.refresh()
    return { models: this.modelCatalog.current(), status: this.modelCatalog.status() }
  }

  modelDefaultsView(session?: string): ModelDefaultsView {
    const global = parseModelOverrides(this.store.getSetting(modelDefaultsKey))
    const scoped = session === undefined ? undefined : parseModelOverrides(this.store.getSetting(sessionModelDefaultsKey(session)))
    return modelDefaultsView(this.modelDefaults, global, scoped)
  }

  setModelDefaults(value: ModelOverrides, session?: string): ModelDefaultsView {
    const parsed = modelOverridesSchema.parse(value)
    this.store.setSetting(session === undefined ? modelDefaultsKey : sessionModelDefaultsKey(session), JSON.stringify(parsed))
    return this.modelDefaultsView(session)
  }

  retry(ticketId: string, request: string | RetryRequest) {
    if (this.disabledTicket(ticketId)) return agyDisabled
    const body = typeof request === 'string' ? { requestId: request } : request
    return this.scheduleContinuation('retry', this.store.retryTicket(ticketId, body))
  }

  appendInput(ticketId: string, body: AppendInputRequest) {
    if (this.disabledTicket(ticketId)) return agyDisabled
    return this.scheduleContinuation('input', this.store.appendInput(ticketId, body))
  }

  retryDelivery(ticketId: string, runKey: string) {
    if (!this.deliveries || !this.store.retryDelivery(ticketId, runKey)) return false
    void this.deliveries.flushDeliveries()
    return true
  }

  recheck(ticketId: string) {
    return this.scheduler.recheck(ticketId)
  }

  private scheduleContinuation(event: 'retry' | 'input', continuation: ContinuationResult) {
    if (continuation.status !== 200) return continuation
    const { queued, result } = continuation
    if (queued) {
      this.recordTrace(queued.id, { event, kind: queued.kind, attempt: queued.attempts, generation: result.generation })
      this.enqueue(queued)
    }
    return { status: 200 as const, result }
  }

  markRead(ticketId: string, reportId?: string) {
    return this.store.markRead(ticketId, reportId)
  }

  acknowledge(ticketId: string, acknowledged: boolean) {
    return this.store.acknowledge(ticketId, acknowledged)
  }

  markBatchRead(ticketIds: readonly string[]) {
    return this.store.markBatchRead(ticketIds)
  }

  evidence(...args: Parameters<RuntimeReview['evidence']>) { return this.reviews.evidence(...args) }
  evidenceFile(...args: Parameters<RuntimeReview['evidenceFile']>) { return this.reviews.evidenceFile(...args) }
  verify(...args: Parameters<RuntimeReview['verify']>) { return this.reviews.verify(...args) }
  review(...args: Parameters<RuntimeReview['review']>) { return this.reviews.review(...args) }

  control(...args: Parameters<RuntimeOperations['control']>) { return this.operations.control(...args) }
  health() { return this.operations.health() }

  async sandboxPolicy(run?: { ticketId: string; runId: string }) {
    const defaults = await sandboxStatus({
      codex: this.scheduler.writeScope('codex'), agy: this.agyStatus,
      sessionController: !!service(this.ctx, 'sessionController'),
    })
    return { ...defaults, ...(run && { launch: this.store.sandboxReceipt(run.ticketId, run.runId) ?? null }) }
  }
  startTeam(...args: Parameters<RuntimeOperations['startTeam']>) { return this.operations.startTeam(...args) }
  wait(...args: Parameters<RuntimeOperations['wait']>) { return this.operations.wait(...args) }
  hostTeams(...args: Parameters<RuntimeOperations['hostTeams']>) { return this.operations.hostTeams(...args) }
  teamReport(...args: Parameters<RuntimeOperations['teamReport']>) { return this.operations.teamReport(...args) }
  cancelTeam(...args: Parameters<RuntimeOperations['cancelTeam']>) { return this.operations.cancelTeam(...args) }
  cancel(...args: Parameters<RuntimeOperations['cancel']>) { return this.operations.cancel(...args) }
}
