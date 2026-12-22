import type { Context } from '@deepseek-ai/cordis'
import { stripVTControlCharacters } from 'node:util'
import { z } from 'zod'
import { runProcess } from '../executors/process.ts'
import { grokEfforts, maxModelLength, type CatalogModel, type CatalogSourceStatus, type ModelCatalog,
  type ModelCatalogStatus, type ReasoningEffort } from '../contracts.ts'
import { effortSchema, modelNameSchema } from './model-settings.ts'
import { service } from './service.ts'

const ttlMs = 600_000
const retryMs = 60_000
// `codex debug models` needs ~5 s and `agy models` 7–12 s on macOS (network-bound);
// 2 s timed both out, and 15 s still races a cold Antigravity fetch.
const timeoutMs = 30_000
const codexOutput = z.object({ models: z.array(z.unknown()) })
const codexModel = z.object({
  visibility: z.literal('list'),
  slug: modelNameSchema,
  display_name: z.string(),
  supported_reasoning_levels: z.array(z.object({ effort: z.string() })).optional(),
})

function supportedEfforts(values: readonly string[]): ReasoningEffort[] {
  return [...new Set(values)].filter((value): value is ReasoningEffort => effortSchema.safeParse(value).success)
}

function uniqueModels(models: CatalogModel[]): CatalogModel[] {
  return [...new Map(models.map(model => [model.id, model])).values()]
}

export function parseCodexModels(stdout: string): CatalogModel[] {
  const { models } = codexOutput.parse(JSON.parse(stdout))
  const entries = models.flatMap((entry) => {
    const parsed = codexModel.safeParse(entry)
    if (!parsed.success) return []
    const { slug: id, display_name: name, supported_reasoning_levels: levels } = parsed.data
    return [{ id, name: name.trim() || id, efforts: supportedEfforts(levels?.map(({ effort }) => effort) ?? []) }]
  })
  return uniqueModels(entries)
}

export function parseAgyModels(stdout: string): CatalogModel[] {
  const entries = stdout.split(/\r?\n/).flatMap((line) => {
    const [rawId, rawName, extra] = line.split('\t')
    const id = rawId.trim()
    const name = rawName?.trim()
    return id && id.length <= maxModelLength && name && extra === undefined ? [{ id, name }] : []
  })
  return uniqueModels(entries)
}

export function parseGrokModels(stdout: string): CatalogModel[] {
  const models = stripVTControlCharacters(stdout).split(/\r?\n/).flatMap(line => {
    const id = /^\s*[*-]\s+(grok-[\w.-]+)(?:\s+\(default\))?\s*$/.exec(line)?.[1]
    return id && id.length <= maxModelLength ? [{ id, name: id, efforts: [...grokEfforts] }] : []
  })
  return uniqueModels(models)
}

type LlmCatalog = Pick<Context['llm'], 'listProviders' | 'listModels' | 'resolveModelInfo'>

async function dsModels(ctx: Context, provider: string, signal: AbortSignal): Promise<CatalogModel[]> {
  const llm = service<LlmCatalog>(ctx, 'llm')
  if (!llm?.listProviders().some(({ id }) => id === provider)) throw new Error('DeepSeek model provider unavailable')
  const models = await llm.listModels(provider)
  signal.throwIfAborted()
  const entries = models.filter(model => model.provider === provider && modelNameSchema.safeParse(model.id).success)
    .map(({ id, name }) => ({ id, name: name.trim() || id }))
  let failures = 0
  const resolved = await Promise.all(uniqueModels(entries).map(async (model) => {
    try {
      const { reasoning } = await llm.resolveModelInfo(provider, model.id, signal)
      return { ...model, efforts: supportedEfforts(reasoning?.efforts.map(({ id }) => id) ?? []) }
    } catch {
      failures++
      return model
    }
  }))
  if (resolved.length > 0 && failures === resolved.length) throw new Error('DeepSeek model metadata unavailable')
  return resolved
}

const catalogEnvKeys = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'CODEX_HOME',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'] as const

function catalogEnv(): Record<string, string> {
  return Object.fromEntries(catalogEnvKeys.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key] as string]]))
}

async function catalogCommand(command: string, args: string[], signal: AbortSignal): Promise<string> {
  let stdout = ''
  let tooLarge = false
  const result = await runProcess(command, args, {
    // Let the outer catalog deadline decide, so a timeout reports as one.
    cwd: process.cwd(), timeoutMs: timeoutMs + 2_000, signal, env: catalogEnv(),
    onStdout: (chunk) => {
      if (tooLarge) return
      if (stdout.length + chunk.length > 8_000_000) {
        tooLarge = true
        return
      }
      stdout += chunk
    },
  }).done
  if (result.code !== 0 || tooLarge) throw new Error('Model catalog command failed')
  return stdout
}

function catalogSource(load: (signal: AbortSignal) => Promise<CatalogModel[]>) {
  let models: CatalogModel[] = []
  let status: CatalogSourceStatus = { state: 'error', updatedAt: null }
  let nextRefreshAt = 0
  let pending: Promise<void> | undefined

  async function refresh() {
    const deadline = new AbortController()
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      deadline.abort()
      timeout.reject(deadline.signal.reason)
    }, timeoutMs)
    try {
      models = await Promise.race([Promise.resolve().then(() => load(deadline.signal)), timeout.promise])
      const updatedAt = Date.now()
      status = { state: 'ok', updatedAt }
      nextRefreshAt = updatedAt + ttlMs
    } catch {
      const { updatedAt } = status
      status = {
        state: updatedAt === null ? 'error' : 'stale', updatedAt,
        error: deadline.signal.aborted ? 'Model catalog probe timed out' : 'Model catalog probe failed',
      }
      nextRefreshAt = Date.now() + retryMs
    } finally {
      clearTimeout(timer)
      pending = undefined
    }
  }

  return {
    current: () => models,
    status: () => status,
    async refresh() {
      if (Date.now() < nextRefreshAt) return
      if (status.state === 'ok') status = { ...status, state: 'stale' }
      await (pending ??= refresh())
    },
  }
}

export function createModelCatalog(ctx: Context, provider: string, command = catalogCommand, hostAgy = true) {
  const codex = catalogSource(async signal => {
    const stdout = await command('codex', ['debug', 'models'], signal)
    const models = parseCodexModels(stdout)
    if (!models.length && stdout.trim()) throw new Error('Invalid Codex model catalog output')
    return models
  })
  const agy = catalogSource(async signal => {
    if (!hostAgy) return []
    const stdout = await command('agy', ['models'], signal)
    const models = parseAgyModels(stdout)
    if (!models.length && stdout.trim()) throw new Error('Invalid Antigravity model catalog output')
    return models
  })
  const grok = catalogSource(async signal => {
    const models = parseGrokModels(await command('grok', ['models'], signal))
    if (!models.length) throw new Error('Grok model catalog unavailable')
    return models
  })
  const ds = catalogSource(signal => dsModels(ctx, provider, signal))
  return {
    current: (): ModelCatalog => ({ codex: codex.current(), agy: agy.current(), ds: ds.current(), grok: grok.current() }),
    status: (): ModelCatalogStatus => ({ codex: codex.status(), agy: agy.status(), ds: ds.status(), grok: grok.status() }),
    async refresh(kind?: keyof ModelCatalog) {
      if (kind) return { codex, agy, ds, grok }[kind].refresh()
      await Promise.all([codex.refresh(), agy.refresh(), ds.refresh(), grok.refresh()])
    },
  }
}
