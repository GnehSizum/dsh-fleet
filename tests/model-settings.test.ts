import { expect, it } from 'vitest'
import { collectModelSuggestions, modelSettingsUpdateSchema, resolveExecutionConfig, sessionModelSettingsUpdateSchema } from '../src/app/model-settings.ts'
import { executionConfigFields } from '../src/client/ticket-report.tsx'
import { Config } from '../src/deployment.ts'
import { modelEffortConflict, reasoningEfforts } from '../src/contracts.ts'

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

it('accepts max and ultra in config and model settings and excludes persistent', () => {
  for (const effort of reasoningEfforts) {
    const config = Config({ stateDir: '/fleet-state', codex: { effort }, ds: { reasoningEffort: effort } })
    expect(config.codex.effort).toBe(effort)
    expect(config.ds.reasoningEffort).toBe(effort)
    const update = { codex: { effort }, ds: { effort } }
    expect(modelSettingsUpdateSchema.parse(update)).toEqual(update)
    expect(sessionModelSettingsUpdateSchema.parse({ session: 'root', ...update })).toMatchObject(update)
  }
  expect(() => Config(JSON.parse('{"stateDir":"/fleet-state","codex":{"effort":"persistent"}}'))).toThrow()
  expect(() => Config(JSON.parse('{"stateDir":"/fleet-state","ds":{"reasoningEffort":"persistent"}}'))).toThrow()
  expect(modelSettingsUpdateSchema.safeParse({ codex: { effort: 'persistent' } }).success).toBe(false)
})

it('only rejects incompatible efforts when model capabilities are known', () => {
  const catalog = [{ id: 'small', name: 'Small', efforts: ['low' as const] }, { id: 'plain', name: 'Plain' }]
  expect(modelEffortConflict(catalog, 'small', 'high')).toEqual({ model: 'small', effort: 'high', choices: ['low'] })
  expect(modelEffortConflict(catalog, 'small', 'low')).toBeUndefined()
  expect(modelEffortConflict(catalog, 'plain', 'high')).toBeUndefined()
  expect(modelEffortConflict(catalog, 'manual', 'high')).toBeUndefined()
})

it('presents distinct launch sources and omits unavailable effort and legacy metadata', () => {
  expect(executionConfigFields({ model: 'explicit', effort: 'low', modelSource: 'ticket', effortSource: 'panel' })).toEqual([
    { key: 'model', value: 'explicit', source: 'ticket' }, { key: 'effort', value: 'low', source: 'panel' },
  ])
  expect(executionConfigFields({ model: 'session-model', modelSource: 'session' })).toEqual([
    { key: 'model', value: 'session-model', source: 'session' },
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
