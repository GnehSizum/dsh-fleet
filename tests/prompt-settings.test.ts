import { expect, it } from 'vitest'
import { promptResetSchema, promptUpdateSchema } from '../src/app/prompt-settings.ts'

const boundary = { text: '  Work in {cwd}.\n', baseVersion: '0123456789abcdef' }

it('keeps partial API overrides, explicit restores and revision guards', () => {
  const update = { boundary, verification: null, teamNotes: 'Team guidance\n', expectedRevision: 2 }
  expect(promptUpdateSchema.parse(update)).toEqual(update)
  expect(promptResetSchema.parse({ expectedRevision: 2 })).toEqual({ expectedRevision: 2 })
  expect(promptResetSchema.safeParse(update).success).toBe(false)
})

it.each([
  { boundary: { ...boundary, text: ' ' } },
  { verification: { ...boundary, text: 'x'.repeat(4_001) } },
  { teamNotes: 'x'.repeat(4_001) },
  { expectedRevision: -1 },
])('rejects invalid prompt update %#', update => {
  expect(promptUpdateSchema.safeParse(update).success).toBe(false)
})
