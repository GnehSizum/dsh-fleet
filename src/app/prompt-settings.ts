import { z } from 'zod'
import { maxPromptSectionLength, type PromptSection } from '../contracts.ts'

const text = z.string().max(maxPromptSectionLength)
const override = z.strictObject({
  text: text.refine((value) => value.trim().length > 0),
  baseVersion: z.string(),
})
const revision = z.int().nonnegative()

export const savedPromptSchema = z.strictObject({
  boundary: override.optional(), verification: override.optional(), teamNotes: text.optional(), revision,
})

export const promptResetSchema = z.strictObject({ expectedRevision: revision.optional() })
export const promptUpdateSchema = promptResetSchema.extend({
  boundary: override.nullish(), verification: override.nullish(), teamNotes: text.nullish(),
})

export type PromptSettings = z.output<typeof savedPromptSchema>
export type PromptOverride = z.output<typeof override>
export type PromptSettingsUpdate = z.output<typeof promptUpdateSchema>

export interface PromptSettingsView {
  settings: PromptSettings
  defaults: Record<PromptSection | 'teamNotes', string>
  defaultVersions: Record<PromptSection, string>
  from: 'settings' | 'defaults'
}

export type PromptSettingsConflict =
  | { error: 'stale_base'; defaultVersion: string }
  | { error: 'revision_conflict'; revision: number }
