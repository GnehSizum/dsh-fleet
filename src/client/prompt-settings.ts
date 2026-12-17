import type { PromptOverride, PromptSettingsUpdate } from '../app/prompt-settings.ts'
import { maxPromptSectionLength, promptSections } from '../contracts.ts'

export function isStalePromptOverride(override: PromptOverride | null | undefined, defaultVersion: string): boolean {
  return !!override && override.baseVersion !== defaultVersion
}

export function parsePromptDraft(draft: PromptSettingsUpdate) {
  const invalidFields: (typeof promptSections[number] | 'teamNotes')[] = []
  for (const section of promptSections) {
    const override = draft[section]
    if (override && (!override.text.trim() || override.text.length > maxPromptSectionLength)) invalidFields.push(section)
  }
  if (draft.teamNotes && draft.teamNotes.length > maxPromptSectionLength) invalidFields.push('teamNotes')
  if (invalidFields.length) return { invalidFields }
  const update = { ...draft }
  if (update.teamNotes !== undefined && !update.teamNotes?.trim()) update.teamNotes = null
  return { update }
}
