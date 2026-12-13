import { z } from 'zod'
import { maxPromptSectionLength } from '../prompt-settings.ts'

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
