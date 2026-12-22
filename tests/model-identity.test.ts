import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import { agentIdentity, builderIdentity, compareModels, modelIdentity } from '../src/app/model-identity.ts'

it.each([
  ['grok', 'grok-4.7-build', 'grok-4.7-build-fast'],
  ['gpt', 'openai/gpt-5.3-codex', 'GPT-6.2 Astra (High)', 'codex-mini-latest', 'o3-mini', 'chatgpt-4o-latest'],
  ['gemini', 'google/gemini-3.5-flash', 'Gemini 4 Neon (High)', 'gemini-4-neon-high'],
  ['claude', 'anthropic/claude-3-5-sonnet', 'Claude Opus 4.6', 'sonnet-4-6'],
  ['deepseek', 'deepseek-chat', 'DeepSeek-R1', 'deepseek/deepseek-v3.2', 'deepseek-flash'],
])('groups versions, aliases and efforts in %s', (family, ...models) => {
  for (const model of models) expect(modelIdentity('gateway', model).family).toBe(family)
})

it('requires both provider and unambiguous model, with no inference from provider alone', () => {
  for (const model of ['', null, 'latest', 'custom-gpt-4', 'notgemini', 'gpt-5/claude-4', 'deepseek/claude',
    'deepseek-gemini', 'deepseek/auto', 'codex-unknown', 'grok', 'grok-4.7-gpt-5']) {
    expect(modelIdentity('codex', model).family).toBe('unknown')
  }
  expect(modelIdentity(undefined, 'gpt-5').family).toBe('unknown')
  expect(compareModels(modelIdentity('gateway', 'gpt-5'), modelIdentity('Gateway', 'claude-4')))
    .toMatchObject({ crossFamily: true, crossProvider: false })
})

it('uses the bound run model before ticket and defaults and never restores a dropped model on fallback', () => {
  const ticket = { kind: 'agy' as const, model: 'claude-4' }
  const run = { kind: ticket.kind, model: null, modelSource: null }
  const fallback = 'gemini-4-neon'
  expect(builderIdentity(ticket, { ...run, model: 'gpt-5' }, fallback, 'ds').family).toBe('gpt')
  expect(builderIdentity(ticket, run, fallback, 'ds').family).toBe('claude')
  expect(builderIdentity({ ...ticket, fallbackFrom: 'codex' }, run, fallback, 'ds').family).toBe('gemini')
  expect(builderIdentity(ticket, { ...run, modelSource: 'config' }, fallback, 'ds').family).toBe('unknown')
  expect(builderIdentity({ kind: 'codex' }, { ...run, kind: 'codex' }, null, 'ds').family).toBe('unknown')
  expect(builderIdentity({ kind: 'ds' }, { ...run, kind: 'ds' }, 'deepseek-flash', 'account'))
    .toMatchObject({ family: 'deepseek', provider: 'account' })
})

it('reads the last actual request before a pending model switch and treats missing agents as unknown', () => {
  const agent = { session: { requestHeader: () => ({ config: { provider: 'router', model: 'gpt-5' } }) },
    model: { current: () => ({ provider: 'router', model: 'claude-4' }) } } as unknown as Agent
  const ctx = { agents: { get: (id: string) => id === 'child' ? agent : undefined } } as unknown as Context
  expect(agentIdentity(ctx, 'child').family).toBe('gpt')
  expect(agentIdentity(ctx, 'missing').family).toBe('unknown')
})

it('distinguishes an executor name from an explicit Codex model', () => {
  for (const model of ['codex', 'openai/codex', 'codex-route', 'codex/auto', 'codex/claude-4']) {
    expect(modelIdentity('codex', model).family).toBe('unknown')
  }
  expect(modelIdentity('codex', 'codex/gpt-5.3-codex').family).toBe('gpt')
})
