import { expect, it } from 'vitest'
import { collectModelSuggestions, resolveExecutionConfig } from '../src/app/model-settings.ts'
import { executionConfigFields, modelDraftConflict, modelEfforts, parseModelDraft, parseSessionModelDraft, retryPreview } from '../src/client/model-settings.ts'
import { Config } from '../src/deployment.ts'
import { reasoningEfforts, type CatalogModel } from '../src/model-settings.ts'

it('previews the inherited source of each cleared ticket field independently', () => {
  const inherited = resolveExecutionConfig('ds', {}, { effort: 'low' }, { model: 'session' })
  expect(retryPreview(inherited, { model: null, effort: 'high' })).toEqual({
    model: 'session', effort: 'high', modelSource: 'session', effortSource: 'ticket',
  })
  expect(retryPreview(inherited, { model: 'other', effort: null })).toEqual({
    model: 'other', effort: 'low', modelSource: 'ticket', effortSource: 'panel',
  })
  expect(retryPreview(inherited, { model: null, effort: null })).toEqual(inherited)
})

it('orders recorded models by source, deduplicates per executor and caps each list', () => {
  const result = collectModelSuggestions(
    { codex: { model: 'profile' }, ds: { model: 'deepseek-flash' } },
    { codex: { model: 'panel' }, ds: { model: 'profile' } },
    [{ codex: { model: 'session' } }, { codex: { model: 'profile' } }, { codex: { model: 'another-session' } }],
    [
      { kind: 'codex', model: null },
      { kind: 'codex', model: '  panel  ' },
      { kind: 'agy', model: 'used-agy' },
      ...Array.from({ length: 9 }, (_, index) => ({ kind: 'codex' as const, model: 'run-' + index })),
    ],
  )
  expect(result).toEqual({
    codex: ['profile', 'panel', 'session', 'another-session', 'run-0', 'run-1', 'run-2', 'run-3'],
    agy: ['used-agy'],
    ds: ['deepseek-flash', 'profile'],
  })
  expect(collectModelSuggestions({}, {}, [], [{ kind: 'codex', model: ' ' }])).toEqual({
    codex: ['gpt-6.2-sol', 'gpt-6.2-astra'], agy: ['gemini-4-neon-high'], ds: ['deepseek-flash'],
  })
})

it('parses model drafts with partial changes, inheritance and executor effort choices', () => {
  expect(parseModelDraft('codex', { model: ' model ', effort: 'xhigh' })).toEqual({ changes: { model: 'model', effort: 'xhigh' } })
  expect(parseModelDraft('ds', { model: ' \n ', effort: '' })).toEqual({ changes: { model: null, effort: null } })
  expect(parseModelDraft('ds', { effort: 'low' })).toEqual({ changes: { effort: 'low' } })
  expect(parseModelDraft('agy', { model: 'agy-model' })).toEqual({ changes: { model: 'agy-model' } })
  expect(parseModelDraft('agy', { model: 'x'.repeat(121) })).toEqual({ invalid: 'model' })
  expect(parseModelDraft('codex', { effort: 'minimal' })).toEqual({ invalid: 'effort' })
})

it('accepts max and ultra in config and model settings and excludes persistent', () => {
  for (const effort of reasoningEfforts) {
    const config = Config({ stateDir: '/fleet-state', codex: { effort }, ds: { reasoningEffort: effort } })
    expect(config.codex.effort).toBe(effort)
    expect(config.ds.reasoningEffort).toBe(effort)
    expect(parseModelDraft('codex', { effort })).toEqual({ changes: { effort } })
    expect(parseModelDraft('ds', { effort })).toEqual({ changes: { effort } })
  }
  expect(() => Config(JSON.parse('{"stateDir":"/fleet-state","codex":{"effort":"persistent"}}'))).toThrow()
  expect(() => Config(JSON.parse('{"stateDir":"/fleet-state","ds":{"reasoningEffort":"persistent"}}'))).toThrow()
  expect(parseModelDraft('codex', { effort: 'persistent' })).toEqual({ invalid: 'effort' })
})

it('filters efforts only when the model has a nonempty capability list', () => {
  const catalog: CatalogModel[] = [{ id: 'large', name: 'Large', efforts: ['high', 'max', 'ultra'] },
    { id: 'small', name: 'Small', efforts: ['low'] }, { id: 'plain', name: 'Plain' }]
  expect(modelEfforts(catalog, 'large')).toEqual(['high', 'max', 'ultra'])
  expect(modelEfforts(catalog, 'small')).toEqual(['low'])
  expect(modelEfforts(catalog, 'plain')).toEqual(reasoningEfforts)
  expect(modelEfforts(catalog, 'custom')).toEqual(reasoningEfforts)
  expect(modelEfforts([], 'large')).toEqual(reasoningEfforts)
})

it('checks the actual inherited model and effort in settings drafts', () => {
  const catalog: CatalogModel[] = [{ id: 'small', name: 'Small', efforts: ['low'] }]
  const inherited = { model: 'small', effort: 'high' }
  expect(modelDraftConflict(catalog, inherited, { model: 'custom', effort: 'medium' }, { model: '', effort: '' }))
    .toEqual({ model: 'small', effort: 'high', choices: ['low'] })
  expect(modelDraftConflict(catalog, inherited, undefined, { effort: 'low' })).toBeUndefined()
  expect(modelDraftConflict(catalog, inherited, undefined, { model: 'manual' })).toBeUndefined()
})

it('presents distinct launch sources and omits unavailable effort and legacy metadata', () => {
  expect(executionConfigFields({ model: 'explicit', effort: 'low', modelSource: 'ticket', effortSource: 'panel' })).toEqual([
    { key: 'model', value: 'explicit', source: 'ticket' }, { key: 'effort', value: 'low', source: 'panel' },
  ])
  expect(executionConfigFields({ model: null, modelSource: 'config', effort: null })).toEqual([
    { key: 'model', value: null, source: 'config' },
  ])
  expect(executionConfigFields({ model: null, effort: null, modelSource: null, effortSource: null })).toEqual([])
})

it('resolves model and effort independently through ticket, session, panel and configuration', () => {
  const defaults = { model: 'config', effort: 'medium' } as const
  const panel = { model: 'panel', effort: 'low' } as const
  const session = { model: 'session', effort: 'high' } as const
  const ticket = { model: 'ticket', effort: 'xhigh' } as const
  expect(resolveExecutionConfig('codex', defaults, panel, session, ticket)).toEqual({
    ...ticket, modelSource: 'ticket', effortSource: 'ticket',
  })
  expect(resolveExecutionConfig('ds', defaults, panel, session, { effort: 'xhigh' })).toEqual({
    model: 'session', effort: 'xhigh', modelSource: 'session', effortSource: 'ticket',
  })
  expect(resolveExecutionConfig('codex', defaults, panel, { effort: 'high' })).toEqual({
    model: 'panel', effort: 'high', modelSource: 'panel', effortSource: 'session',
  })
  expect(resolveExecutionConfig('codex', defaults, undefined, { model: 'session' })).toEqual({
    model: 'session', effort: 'medium', modelSource: 'session', effortSource: 'config',
  })
  expect(resolveExecutionConfig('agy', defaults, panel, session, { effort: 'xhigh' })).toEqual({
    model: 'session', effort: null, modelSource: 'session', effortSource: null,
  })
  expect(resolveExecutionConfig('codex', defaults, panel, { model: '' }, { model: '  ' })).toEqual({
    model: 'panel', effort: 'low', modelSource: 'panel', effortSource: 'panel',
  })
})

it('builds one session update from edited groups and preserves inherited fields', () => {
  expect(parseSessionModelDraft({ codex: { model: '  ', effort: '' }, agy: { model: ' agy ', effort: 'high' } })).toEqual({
    changes: { codex: { model: null, effort: null }, agy: { model: 'agy' } },
  })
  expect(parseSessionModelDraft({ ds: { effort: 'minimal' } })).toEqual({ kind: 'ds', invalid: 'effort' })
  expect(executionConfigFields({ model: 'session-model', modelSource: 'session' })).toEqual([
    { key: 'model', value: 'session-model', source: 'session' },
  ])
})
