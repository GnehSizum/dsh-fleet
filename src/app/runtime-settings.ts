import type { Context } from '@deepseek-ai/cordis'
import { builtInModels, type DeploymentConfig } from '../deployment.ts'
import { promptSections } from '../contracts.ts'
import type { TicketStore, Ticket } from '../store/db.ts'
import { Judge, type ToolJudge } from './judge.ts'
import { judgeSettingsUpdateSchema, type JudgeSettings, type JudgeSettingsUpdate, type JudgeSettingsView } from './judge-settings.ts'
import type { createModelCatalog } from './model-catalog.ts'
import {
  collectModelSuggestions, resolveExecutionConfig, savedModelOverridesSchema, savedModelsSchema,
  updateModelGroups, type ModelOverrides, type ModelSettings, type ModelSettingsUpdate,
  type ModelSettingsView, type SessionModelSettingsView,
} from './model-settings.ts'
import { defaultSections, defaultVersions } from './prompt.ts'
import {
  savedPromptSchema, type PromptSettings, type PromptSettingsConflict, type PromptSettingsUpdate,
  type PromptSettingsView,
} from './prompt-settings.ts'

const judgeKey = 'fleet.judge'
const promptKey = 'fleet.prompt'
const modelsKey = 'fleet.models'
const recentModelRunLimit = 100

function promptView(settings: PromptSettings): PromptSettingsView {
  return {
    settings, defaults: { ...defaultSections, teamNotes: '' }, defaultVersions,
    from: settings.boundary || settings.verification || settings.teamNotes?.trim() ? 'settings' : 'defaults',
  }
}

export class RuntimeSettings {
  private readonly configuredModels: ModelOverrides
  readonly modelDefaults
  private judge: Judge
  private readonly l3Defaults: DeploymentConfig['judge']['l3']
  private readonly judgeDefaults: JudgeSettings
  private judgeOverrides: JudgeSettingsUpdate = {}
  private activeJudgeSettings: JudgeSettings
  readonly toolJudge: ToolJudge

  constructor(private readonly ctx: Context, config: DeploymentConfig, private readonly store: TicketStore,
    private readonly modelCatalog: ReturnType<typeof createModelCatalog>) {
    const { codex, agy, ds } = config
    this.configuredModels = { codex: { model: codex.model }, agy: { model: agy.model }, ds: { model: ds.model } }
    const agyModel = agy.model ?? builtInModels.agy
    const dsModel = ds.model ?? builtInModels.ds
    this.modelDefaults = {
      codex: { model: codex.model ?? builtInModels.codex, effort: codex.effort },
      agy: { model: agyModel },
      ds: { model: dsModel, effort: ds.reasoningEffort },
    }
    const { l3, ...l2 } = config.judge
    this.judgeDefaults = { ...l2, l3Enabled: l3.enabled, l3TimeoutMs: l3.timeoutMs }
    this.migrateJudgeSettings()
    const saved = this.store.getVersionedSetting(judgeKey)
    this.l3Defaults = l3
    this.judgeOverrides = this.readJudgeOverrides(saved.value)
    this.activeJudgeSettings = { ...this.judgeDefaults, ...this.judgeOverrides }
    this.judge = this.createJudge(saved.revision)
    this.toolJudge = {
      review: (request, worktree, action, tier) => {
        if (tier !== 'L3') this.refreshJudge()
        return this.judge.review(request, worktree, action, tier)
      },
      currentRevision: () => this.judgeRevision(),
    }
  }

  judgeRevision() { return this.store.getVersionedSetting(judgeKey).revision }
  currentPrompt() { return this.readPromptSettings(this.store.getVersionedSetting(promptKey)) }
  currentModels() { return this.readModelSettings(this.store.getVersionedSetting(modelsKey)) }
  sessionOverrides(id: string) { return this.readSessionModelOverrides(this.store.getSessionModels(id).value) }

  judgeSettings(): JudgeSettingsView {
    this.refreshJudge()
    return {
      settings: this.activeJudgeSettings,
      defaults: this.judgeDefaults,
      from: Object.keys(this.judgeOverrides).length ? 'settings' : 'defaults',
    }
  }

  updateJudgeSettings(update: JudgeSettingsUpdate): JudgeSettings {
    const changes = Object.entries(judgeSettingsUpdateSchema.parse(update)).filter(([, value]) => value !== undefined)
    if (!changes.length) {
      this.refreshJudge()
      return this.activeJudgeSettings
    }
    return this.applyJudgeSettings(Object.fromEntries(changes))
  }

  resetJudgeSettings(): JudgeSettings {
    return this.applyJudgeSettings()
  }

  private readJudgeOverrides(value: string | undefined): JudgeSettingsUpdate {
    if (value === undefined) return {}
    try {
      return judgeSettingsUpdateSchema.parse(JSON.parse(value))
    } catch {
      this.ctx.logger.warn('Invalid saved Fleet judge settings; using profile defaults')
      return {}
    }
  }

  private migrateJudgeSettings(): void {
    this.store.updateVersionedSetting(judgeKey, (value) => {
      if (value === undefined) return
      let overrides
      try { overrides = JSON.parse(value) } catch { return }
      if (overrides?.onUnavailable !== 'allow') return
      return {
        value: JSON.stringify({ ...overrides, onUnavailable: 'deny' }),
        actor: 'host', action: 'judge.settings.migrate',
        before: { onUnavailable: 'allow' }, after: { onUnavailable: 'deny' },
      }
    })
  }

  private applyJudgeSettings(changes?: JudgeSettingsUpdate): JudgeSettings {
    this.store.updateVersionedSetting(judgeKey, (value) => {
      const current = this.readJudgeOverrides(value)
      if (!changes && !Object.keys(current).length) return
      const overrides = changes ? { ...current, ...changes } : {}
      return {
        value: JSON.stringify(overrides), actor: 'panel', action: 'judge.settings',
        before: { ...this.judgeDefaults, ...current }, after: { ...this.judgeDefaults, ...overrides },
      }
    })
    this.refreshJudge()
    return this.activeJudgeSettings
  }

  private createJudge(revision: number) {
    const { l3Enabled, l3TimeoutMs, ...l2 } = this.activeJudgeSettings
    const l3 = { ...this.l3Defaults, enabled: l3Enabled, timeoutMs: l3TimeoutMs }
    return new Judge(this.ctx, { ...l2, l3 }, this.store.appendAudit.bind(this.store), revision)
  }

  private refreshJudge(): void {
    const { value, revision } = this.store.getVersionedSetting(judgeKey)
    if (revision === this.judge.revision) return
    this.judgeOverrides = this.readJudgeOverrides(value)
    this.activeJudgeSettings = { ...this.judgeDefaults, ...this.judgeOverrides }
    this.judge = this.createJudge(revision)
  }

  private readPromptSettings({ value, revision }: { value?: string; revision: number }): PromptSettings {
    if (value === undefined) return { revision }
    try {
      return { ...savedPromptSchema.parse(JSON.parse(value)), revision }
    } catch {
      this.ctx.logger.warn('Invalid saved Fleet prompt settings; using defaults')
      return { revision }
    }
  }

  promptSettings(): PromptSettingsView {
    return promptView(this.currentPrompt())
  }

  private readModelSettings({ value, revision }: { value?: string; revision: number }): ModelSettings {
    if (value !== undefined) {
      try {
        return { ...savedModelsSchema.parse(JSON.parse(value)), revision }
      } catch {
        this.ctx.logger.warn('Invalid saved Fleet model settings; using profile defaults')
      }
    }
    return { revision }
  }

  private readSessionModelOverrides(value: string | undefined): ModelOverrides {
    if (value !== undefined) {
      try {
        return savedModelOverridesSchema.parse(JSON.parse(value))
      } catch {
        this.ctx.logger.warn('Invalid saved Fleet session model settings; using inherited defaults')
      }
    }
    return {}
  }

  private effectiveModels(panel: ModelOverrides, session?: ModelOverrides): ModelSettingsView['effective'] {
    const defaults = this.modelDefaults
    return {
      codex: resolveExecutionConfig('codex', defaults.codex, panel.codex, session?.codex),
      agy: resolveExecutionConfig('agy', defaults.agy, panel.agy, session?.agy),
      ds: resolveExecutionConfig('ds', defaults.ds, panel.ds, session?.ds),
    }
  }

  private *savedSessionModels(): Iterable<ModelOverrides> {
    for (const value of this.store.listSessionModelSettings()) yield this.readSessionModelOverrides(value)
  }

  private modelSuggestions(panel: ModelOverrides): ModelSettingsView['suggestions'] {
    return collectModelSuggestions(this.configuredModels, panel, this.savedSessionModels(),
      this.store.recentRunModels(recentModelRunLimit))
  }

  private modelSettingsView(settings: ModelSettings): ModelSettingsView {
    return {
      settings, defaults: this.modelDefaults, revision: settings.revision, effective: this.effectiveModels(settings),
      suggestions: this.modelSuggestions(settings), catalog: this.modelCatalog.current(), catalogStatus: this.modelCatalog.status(),
    }
  }

  private sessionModelsView({ value, revision }: { value?: string; revision: number }): SessionModelSettingsView {
    const { revision: _panelRevision, ...panel } = this.currentModels()
    const settings = this.readSessionModelOverrides(value)
    return {
      settings, revision, panel, defaults: this.modelDefaults, effective: this.effectiveModels(panel, settings),
      suggestions: this.modelSuggestions(panel), catalog: this.modelCatalog.current(), catalogStatus: this.modelCatalog.status(),
    }
  }

  sessionModelSettings(sessionId: string): SessionModelSettingsView {
    return this.sessionModelsView(this.store.getSessionModels(sessionId))
  }

  updateSessionModelSettings(sessionId: string, { expectedRevision, ...changes }: ModelSettingsUpdate, reset = false) {
    const saved = this.store.updateSessionModels(sessionId, (value, revision) => {
      if (expectedRevision !== undefined && expectedRevision !== revision) return
      return JSON.stringify(reset ? {} : updateModelGroups(this.readSessionModelOverrides(value), changes))
    })
    return saved.value !== undefined
      ? { status: 200 as const, body: this.sessionModelsView(saved) }
      : { status: 409 as const, body: { error: 'revision_conflict', revision: saved.revision } }
  }

  modelSettings(): ModelSettingsView {
    return this.modelSettingsView(this.currentModels())
  }

  updateModelSettings({ expectedRevision, ...changes }: ModelSettingsUpdate) {
    let revision = 0
    const saved = this.store.updateVersionedSetting(modelsKey, (value, currentRevision) => {
      revision = currentRevision
      if (expectedRevision !== undefined && expectedRevision !== revision) return
      const before = this.readModelSettings({ value, revision })
      const after = { ...updateModelGroups(before, changes), revision: revision + 1 }
      return { value: JSON.stringify(after), actor: 'panel', action: 'models.settings', before, after }
    })
    return saved
      ? { status: 200 as const, body: this.modelSettingsView(this.readModelSettings(saved)) }
      : { status: 409 as const, body: { error: 'revision_conflict', revision } }
  }

  updatePromptSettings({ expectedRevision, ...changes }: PromptSettingsUpdate, reset = false) {
    let conflict: PromptSettingsConflict | undefined
    const saved = this.store.updateVersionedSetting(promptKey, (value, revision) => {
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        conflict = { error: 'revision_conflict', revision }
        return
      }
      for (const section of promptSections) {
        const override = changes[section]
        if (override && override.baseVersion !== defaultVersions[section]) {
          conflict = { error: 'stale_base', defaultVersion: defaultVersions[section] }
          return
        }
      }
      const before = this.readPromptSettings({ value, revision })
      const after: PromptSettings = { ...(reset ? {} : before), revision: revision + 1 }
      if (!reset) {
        for (const section of promptSections) {
          const override = changes[section]
          if (override === null) delete after[section]
          else if (override !== undefined) after[section] = override
        }
        if (changes.teamNotes !== undefined) {
          if (changes.teamNotes?.trim()) after.teamNotes = changes.teamNotes
          else delete after.teamNotes
        }
      }
      return { value: JSON.stringify(after), actor: 'panel', action: 'prompt.settings', before, after }
    })
    if (conflict) return { status: 409 as const, body: conflict }
    return { status: 200 as const, body: promptView(this.readPromptSettings(saved!)) }
  }

  inheritedModel({ kind, initiatorSession }: Ticket) {
    const panel = this.currentModels()
    const session = initiatorSession ? this.sessionOverrides(initiatorSession) : undefined
    return resolveExecutionConfig(kind, this.modelDefaults[kind], panel[kind], session?.[kind])
  }
}
