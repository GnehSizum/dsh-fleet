import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { createModelCatalog, parseAgyModels, parseCodexModels, parseGrokModels } from '../src/app/model-catalog.ts'

const codex = readFileSync(new URL('./fixtures/codex-models.json', import.meta.url), 'utf8')
const agy = readFileSync(new URL('./fixtures/agy-models.tsv', import.meta.url), 'utf8')
const grok = 'Default model: grok-4.7\n  * grok-4.7 (default)\n  - grok-4.7-build-fast\r\n- grok-4.6\n- grok-4.7'
const empty = { codex: [], agy: [], ds: [], grok: [] }
const ctx = { get: vi.fn() } as unknown as Context

afterEach(() => vi.useRealTimers())

it('parses the Codex CLI directory in order and exposes only listed models and Fleet efforts', () => {
  expect(parseCodexModels(codex)).toEqual([
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', efforts: ['high', 'max', 'ultra'] },
    { id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['medium', 'high'] },
    { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', efforts: ['low'] },
    { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', efforts: ['medium', 'high', 'xhigh'] },
  ])
})

it('parses the Antigravity TSV catalog without efforts and skips malformed lines', () => {
  expect(parseAgyModels(`Warning\r\n\tNo ID\r\nno-name\t\r\n${agy.replaceAll('\n', '\r\n')}`)).toEqual([
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
  ])
})

it('recognizes listed Grok models, deduplicates them and keeps login diagnostics private', async () => {
  expect(parseGrokModels(grok + '\n- Sign in\n- unknown')).toEqual(
    ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6'].map(id => ({
      id, name: id, efforts: ['low', 'medium', 'high', 'xhigh'],
    })))
  const source = createModelCatalog(ctx, 'ds', async () => 'Login required: private message')
  await source.refresh('grok')
  expect(source.current().grok).toEqual([])
  expect(source.status().grok).toEqual({ state: 'error', updatedAt: null, error: 'Model catalog probe failed' })
})

it('uses host metadata only for the configured DeepSeek provider', async () => {
  const llm = {
    listProviders: vi.fn(() => [{ id: 'other' }, { id: 'private-route' }]),
    listModels: vi.fn(async () => [
      { provider: 'other', id: 'other-model', name: 'Other model' },
      { provider: 'private-route', id: 'ds-pro', name: 'DeepSeek Pro' },
      { provider: 'private-route', id: 'ds-plain', name: 'DeepSeek Plain' },
    ]),
    resolveModelInfo: vi.fn(async (_provider: string, model: string) => model === 'ds-pro'
      ? { reasoning: { efforts: [{ id: 'high' }, { id: 'max' }, { id: 'persistent' }] } } : {}),
  }
  const get = vi.fn(() => llm)
  const host = { get } as unknown as Context
  const command = vi.fn(async () => '')
  const catalog = createModelCatalog(host, 'private-route', command)
  await catalog.refresh()
  expect(get).toHaveBeenCalledWith('llm')
  expect(llm.listProviders).toHaveBeenCalledOnce()
  expect(llm.listModels).toHaveBeenCalledExactlyOnceWith('private-route')
  expect(llm.resolveModelInfo.mock.calls).toEqual([
    ['private-route', 'ds-pro', expect.any(AbortSignal)], ['private-route', 'ds-plain', expect.any(AbortSignal)],
  ])
  expect(catalog.current().ds).toEqual([
    { id: 'ds-pro', name: 'DeepSeek Pro', efforts: ['high', 'max'] },
    { id: 'ds-plain', name: 'DeepSeek Plain', efforts: [] },
  ])
  const missing = createModelCatalog(host, 'unregistered', command)
  await missing.refresh()
  expect(missing.current()).toEqual(empty)
  expect(missing.status().ds).toMatchObject({ state: 'error', updatedAt: null })
  expect(llm.listModels).toHaveBeenCalledOnce()
})

it('keeps the last successful data and retries only the failed source after one minute', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000)
  const command = vi.fn(async (tool: string) => tool === 'codex' ? codex : tool === 'grok' ? grok : agy)
  const catalog = createModelCatalog(ctx, 'deepseek-account', command)
  expect(catalog.current()).toEqual(empty)
  await Promise.all([catalog.refresh(), catalog.refresh()])
  expect(command.mock.calls).toEqual([
    ['codex', ['debug', 'models'], expect.any(AbortSignal)], ['agy', ['models'], expect.any(AbortSignal)],
    ['grok', ['models'], expect.any(AbortSignal)],
  ])
  const previous = { ...empty, codex: parseCodexModels(codex), agy: parseAgyModels(agy), grok: parseGrokModels(grok) }
  expect(catalog.current()).toEqual(previous)
  expect(catalog.status().agy).toEqual({ state: 'ok', updatedAt: 1_000 })
  command.mockImplementation(async tool => tool === 'codex' ? codex : tool === 'grok' ? grok : 'Invalid catalog output')
  await vi.advanceTimersByTimeAsync(599_999)
  await catalog.refresh()
  expect(command).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(1)
  await catalog.refresh()
  expect(command).toHaveBeenCalledTimes(6)
  expect(catalog.current()).toEqual(previous)
  expect(catalog.status()).toMatchObject({
    codex: { state: 'ok', updatedAt: 601_000 },
    agy: { state: 'stale', updatedAt: 1_000, error: 'Model catalog probe failed' },
    ds: { state: 'error', updatedAt: null },
  })
  await vi.advanceTimersByTimeAsync(59_999)
  await catalog.refresh()
  expect(command).toHaveBeenCalledTimes(6)
  const recovered = Promise.withResolvers<string>()
  command.mockImplementation(() => recovered.promise)
  await vi.advanceTimersByTimeAsync(1)
  const overlapping = [catalog.refresh(), catalog.refresh()]
  await vi.advanceTimersByTimeAsync(0)
  expect(command).toHaveBeenCalledTimes(7)
  expect(command).toHaveBeenLastCalledWith('agy', ['models'], expect.any(AbortSignal))
  recovered.resolve('new-model\tNew model\n')
  await Promise.all(overlapping)
  expect(catalog.current()).toEqual({ ...previous, agy: [{ id: 'new-model', name: 'New model' }] })
  expect(catalog.status().agy).toEqual({ state: 'ok', updatedAt: 661_000 })
})

it('retains all catalogs when all sources fail and accepts a successful empty catalog on retry', async () => {
  vi.useFakeTimers()
  const provider = 'deepseek-account'
  const llm = {
    listProviders: () => [{ id: provider }],
    listModels: vi.fn(async () => [{ provider, id: 'ds-model', name: 'DS model' }]),
    resolveModelInfo: async () => ({}),
  }
  const command = vi.fn(async (tool: string) => tool === 'codex' ? codex : tool === 'grok' ? grok : agy)
  const catalog = createModelCatalog({ get: () => llm } as unknown as Context, provider, command)
  await catalog.refresh()
  const previous = catalog.current()
  const updatedAt = Date.now()
  command.mockRejectedValue(new Error('CLI failed'))
  llm.listModels.mockRejectedValue(new Error('Host failed'))
  await vi.advanceTimersByTimeAsync(600_000)
  await catalog.refresh()
  expect(catalog.current()).toEqual(previous)
  expect(Object.values(catalog.status())).toEqual(Array(4).fill({
    state: 'stale', updatedAt, error: 'Model catalog probe failed',
  }))
  llm.listModels.mockResolvedValue([])
  await vi.advanceTimersByTimeAsync(60_000)
  await catalog.refresh()
  expect(catalog.current()).toEqual({ ...previous, ds: [] })
  expect(catalog.status().ds).toEqual({ state: 'ok', updatedAt: Date.now() })
})

it('returns partial results at the deadline and ignores a late response', async () => {
  vi.useFakeTimers()
  const late = Promise.withResolvers<string>()
  const command = vi.fn(async (tool: string, _args: string[], _signal: AbortSignal) => tool === 'codex' ? late.promise : agy)
  const get = () => ({ listProviders: () => [{ id: 'slow' }], listModels: () => new Promise(() => {}) })
  const catalog = createModelCatalog({ get } as unknown as Context, 'slow', command)
  const refresh = catalog.refresh()
  await vi.advanceTimersByTimeAsync(35_000)
  await refresh
  expect(command.mock.calls[0][2].aborted).toBe(true)
  expect(catalog.current()).toEqual({ ...empty, agy: parseAgyModels(agy) })
  expect(catalog.status().codex).toEqual({ state: 'error', updatedAt: null, error: 'Model catalog probe timed out' })
  late.resolve(codex)
  await vi.advanceTimersByTimeAsync(0)
  expect(catalog.current()).toEqual({ ...empty, agy: parseAgyModels(agy) })
})

it('refreshes just the selected executor and marks expired data stale until the replacement arrives', async () => {
  vi.useFakeTimers()
  const late = Promise.withResolvers<string>()
  const command = vi.fn(async () => codex)
  const get = vi.fn()
  const catalog = createModelCatalog({ get } as unknown as Context, 'ds', command)
  await catalog.refresh('codex')
  expect(command).toHaveBeenCalledExactlyOnceWith('codex', ['debug', 'models'], expect.any(AbortSignal))
  expect(get).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(600_000)
  command.mockReturnValueOnce(late.promise)
  const pending = catalog.refresh('codex')
  expect(catalog.status().codex.state).toBe('stale')
  expect(catalog.current().codex).toEqual(parseCodexModels(codex))
  late.resolve(codex)
  await pending
  expect(catalog.status().codex.state).toBe('ok')
})
