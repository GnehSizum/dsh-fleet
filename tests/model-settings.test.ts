import { expect, it } from 'vitest'
import { resolveExecutionConfig, retryModelSchema, ticketOverrides } from '../src/app/model-settings.ts'
import { executionConfigFields } from '../src/client/ticket-report.tsx'
import { Config } from '../src/deployment.ts'
import { reasoningEfforts } from '../src/contracts.ts'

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
  expect(resolveExecutionConfig('codex', defaults, { model: ' explicit ' })).toEqual({
    model: 'explicit', effort: 'medium', modelSource: 'ticket', effortSource: 'config',
  })
  expect(resolveExecutionConfig('ds', defaults, { effort: 'xhigh' })).toEqual({
    model: 'config', effort: 'xhigh', modelSource: 'config', effortSource: 'ticket',
  })
  expect(resolveExecutionConfig('codex', {}, { model: '  ' })).toEqual({
    model: null, effort: null, modelSource: 'config', effortSource: null,
  })
  const handedOff = { kind: 'agy', fallbackFrom: 'codex', model: 'codex-only', effort: 'high' } as const
  expect(resolveExecutionConfig('agy', defaults, ticketOverrides(handedOff))).toEqual({
    model: 'config', effort: null, modelSource: 'config', effortSource: null,
  })
  expect(resolveExecutionConfig('agy', defaults, ticketOverrides({ ...handedOff, modelKind: 'agy', model: 'corrected' })))
    .toEqual({ model: 'corrected', effort: null, modelSource: 'ticket', effortSource: null })
})
