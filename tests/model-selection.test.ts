import { expect, it } from 'vitest'
import { modelSelectionSeed } from '../src/app/model-selection.ts'

const route = { provider: 'deepseek-account', model: 'deepseek-flash' }
const seed = { ...route, reasoningEffort: 'high' }

it('seeds a session without a model selection or request header', () => {
  expect(modelSelectionSeed(seed, [{ type: 'permission/preset' }], false)).toEqual(seed)
})

it('omits reasoning effort when the seed leaves it unset', () => {
  expect(modelSelectionSeed(route, [], false)).toStrictEqual(route)
})

it('preserves an existing model selection', () => {
  expect(modelSelectionSeed(seed, [{ type: 'model/selection' }], false)).toBeUndefined()
})

it('preserves the route of a session that has already made a request', () => {
  expect(modelSelectionSeed(seed, [], true)).toBeUndefined()
})
