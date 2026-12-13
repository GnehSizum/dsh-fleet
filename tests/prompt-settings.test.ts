import { expect, it } from 'vitest'
import { isStalePromptOverride, parsePromptDraft } from '../src/client/prompt-settings.ts'

const baseVersion = '0123456789abcdef'
const boundary = { text: '  Work in {cwd}.\n', baseVersion }

it('keeps a partial draft, including an explicit restore and the expected revision', () => {
  const draft = { boundary, verification: null, teamNotes: ' \n', expectedRevision: 2 }
  expect(parsePromptDraft(draft)).toEqual({ update: { ...draft, teamNotes: null } })
  expect(parsePromptDraft({ teamNotes: 'Team guidance\n' })).toEqual({ update: { teamNotes: 'Team guidance\n' } })
})

it('identifies blank overrides and oversized text before submission', () => {
  expect(parsePromptDraft({
    boundary: { ...boundary, text: ' ' }, verification: { ...boundary, text: 'x'.repeat(4_001) }, teamNotes: 'x'.repeat(4_001),
  })).toEqual({ invalidFields: ['boundary', 'verification', 'teamNotes'] })
})

it('shows the upgrade badge only while an override is based on a different default', () => {
  expect(isStalePromptOverride(undefined, baseVersion)).toBe(false)
  expect(isStalePromptOverride(boundary, baseVersion)).toBe(false)
  const latest = 'f'.repeat(16)
  expect(isStalePromptOverride(boundary, latest)).toBe(true)
  expect(isStalePromptOverride({ ...boundary, baseVersion: latest }, latest)).toBe(false)
  expect(isStalePromptOverride(null, latest)).toBe(false)
})
