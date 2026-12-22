import { expect, it, vi } from 'vitest'
import { modelDefaultsView, parseModelOverrides, recommendedMode, resolveExecutionConfig, retryModelSchema, ticketOverrides } from '../src/app/model-settings.ts'
import { executionConfigFields } from '../src/client/ticket-report.tsx'
import { Config } from '../src/deployment.ts'
import { reasoningEfforts } from '../src/contracts.ts'
import { FleetRuntime } from '../src/app/runtime.ts'

it('uses the same effort choices in deployment profiles and ticket retries', () => {
  for (const effort of reasoningEfforts) {
    const config = Config({ stateDir: '/fleet-state', codex: { effort }, ds: { reasoningEffort: effort } })
    expect(config.codex.effort).toBe(effort)
    expect(config.ds.reasoningEffort).toBe(effort)
    expect(retryModelSchema.safeParse({ model: null, effort }).success).toBe(true)
  }
  expect(() => Config(JSON.parse('{"stateDir":"/fleet-state","codex":{"effort":"persistent"}}'))).toThrow()
  expect(() => Config(JSON.parse('{"stateDir":"/fleet-state","ds":{"reasoningEffort":"persistent"}}'))).toThrow()
  expect(retryModelSchema.safeParse({ model: null, effort: 'persistent' }).success).toBe(false)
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

it('resolves model and effort independently from the ticket and deployment defaults', () => {
  const defaults = { model: 'config', effort: 'medium' } as const
  expect(resolveExecutionConfig('codex', defaults, undefined, undefined, { model: ' explicit ' })).toEqual({
    model: 'explicit', effort: 'medium', modelSource: 'ticket', effortSource: 'config',
  })
  expect(resolveExecutionConfig('ds', defaults, undefined, undefined, { effort: 'xhigh' })).toEqual({
    model: 'config', effort: 'xhigh', modelSource: 'config', effortSource: 'ticket',
  })
  expect(resolveExecutionConfig('codex', {}, undefined, undefined, { model: '  ' })).toEqual({
    model: null, effort: null, modelSource: 'config', effortSource: null,
  })
  const handedOff = { kind: 'agy', fallbackFrom: 'codex', model: 'codex-only', effort: 'high' } as const
  expect(resolveExecutionConfig('agy', defaults, undefined, undefined, ticketOverrides(handedOff))).toEqual({
    model: 'config', effort: null, modelSource: 'config', effortSource: null,
  })
  expect(resolveExecutionConfig('agy', defaults, undefined, undefined, ticketOverrides({ ...handedOff, modelKind: 'agy', model: 'corrected' })))
    .toEqual({ model: 'corrected', effort: null, modelSource: 'ticket', effortSource: null })
})

it('applies ticket > session > global > deployment model defaults with their sources', () => {
  const defaults = { model: 'deploy', effort: 'low' } as const
  const global = { model: 'global', effort: 'high' } as const
  const session = { model: 'session', effort: 'medium' } as const
  expect(resolveExecutionConfig('codex', defaults, global, session, { model: 'ticket' })).toEqual({
    model: 'ticket', effort: 'medium', modelSource: 'ticket', effortSource: 'session',
  })
  expect(resolveExecutionConfig('codex', defaults, global, session)).toEqual({
    model: 'session', effort: 'medium', modelSource: 'session', effortSource: 'session',
  })
  expect(resolveExecutionConfig('ds', defaults, global)).toEqual({
    model: 'global', effort: 'high', modelSource: 'panel', effortSource: 'panel',
  })
  expect(resolveExecutionConfig('codex', defaults)).toEqual({
    model: 'deploy', effort: 'low', modelSource: 'config', effortSource: 'config',
  })
  expect(resolveExecutionConfig('agy', defaults, global, session, { model: 'ticket', effort: 'high' })).toEqual({
    model: 'ticket', effort: null, modelSource: 'ticket', effortSource: null,
  })
})

it('reads overrides and exposes the effective session model settings', () => {
  const defaults = {
    codex: { model: 'codex-default', effort: 'medium' },
    grok: { model: null, effort: 'high' },
    agy: { model: 'agy-default' },
    ds: { model: 'ds-default', effort: 'high' },
  } as const
  expect(parseModelOverrides(undefined)).toEqual({})
  expect(parseModelOverrides('not json')).toEqual({})
  expect(parseModelOverrides('{"codex":{"model":"global","effort":"xhigh"}}')).toEqual({ codex: { model: 'global', effort: 'xhigh' } })
  const global = { codex: { model: 'global', effort: 'xhigh' } } as const
  const session = { codex: { model: 'session' } } as const
  const view = modelDefaultsView(defaults, global, session)
  expect(view.effective.codex).toEqual({ model: 'session', effort: 'xhigh', modelSource: 'session', effortSource: 'panel' })
  expect(view.effective.ds).toEqual({ model: 'ds-default', effort: 'high', modelSource: 'config', effortSource: 'config' })
  expect(view.effective.agy).toEqual({ model: 'agy-default', effort: null, modelSource: 'config', effortSource: null })
  expect(view.session).toEqual(session)
  expect('session' in modelDefaultsView(defaults, global)).toBe(false)
})

it('inherits recommended mode unless a session override supplies a concrete choice', () => {
  const global = { codex: { recommended: true }, ds: { model: 'global', effort: 'high' } } as const
  expect(recommendedMode('codex', global)).toBe(true)
  expect(recommendedMode('codex', global, {})).toBe(true)
  expect(recommendedMode('codex', global, { codex: { model: 'chosen' } })).toBe(false)
  expect(recommendedMode('codex', global, { codex: { recommended: true } })).toBe(true)
  expect(recommendedMode('ds', global, { ds: { effort: 'max' } })).toBe(false)
  expect(recommendedMode('agy', global)).toBe(false)
  const view = modelDefaultsView({ codex: { model: null, effort: 'medium' }, agy: { model: 'agy' }, grok: { model: null, effort: 'high' }, ds: { model: 'flash', effort: 'high' } }, global)
  expect(view.recommended).toEqual({ codex: true, agy: false, ds: false, grok: false })
})

it('asks the main agent for explicit model/effort in recommended mode and allows a complete choice', async () => {
  const refresh = vi.fn(async () => {})
  const catalog = { codex: [{ id: 'gpt-x', name: 'GPT X', efforts: ['high'] }], agy: [], ds: [], grok: [] }
  const fake = {
    modelDefaultsView: () => ({ recommended: { codex: true, agy: false, ds: false, grok: false } }),
    modelCatalog: { refresh, current: () => catalog },
  } as unknown as FleetRuntime
  const input = { kind: 'codex' as const, brief: 'x', repo: '/x' }
  const gate = FleetRuntime.prototype.recommendationGate
  const result = await gate.call(fake, input, 's1')
  expect(result).toMatchObject({ status: 409, code: 'recommendation_required', kind: 'codex', missing: ['model', 'effort'], candidates: [{ model: 'gpt-x' }] })
  expect(refresh).toHaveBeenCalledOnce()
  expect(await gate.call(fake, { ...input, model: 'gpt-x', effort: 'high' }, 's1')).toBeUndefined()
  expect(await gate.call(fake, { ...input, mode: 'plan', model: 'gpt-x' }, 's1')).toMatchObject({ missing: ['effort'] })
})
