import { z } from 'zod'

const usageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  model: z.string().optional(),
})

const testSchema = z.object({ command: z.string(), exitCode: z.number().int() })
const questionSchema = z.object({ text: z.string(), options: z.array(z.string()).optional() })
const planSchema = z.strictObject({
  goal: z.string(),
  steps: z.array(z.string()),
  files: z.array(z.string()),
  risks: z.array(z.string()),
  verification: z.array(z.string()),
})

export const reportSchema = z.object({
  state: z.enum(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']),
  summary: z.string().max(400),
  body: z.string().optional(),
  plan: planSchema.optional(),
  artifacts: z.array(z.object({
    path: z.string(), kind: z.enum(['diff', 'file', 'log']),
    diff: z.object({ commits: z.string().nullable(), staged: z.string(), unstaged: z.string(), untracked: z.string() }).optional(),
  })).optional(),
  tests: z.array(testSchema).optional(),
  question: questionSchema.optional(),
  usage: usageSchema.optional(),
  next: z.string().optional(),
})

export type Report = z.infer<typeof reportSchema>
export type Usage = z.infer<typeof usageSchema>

// Structured output requires every property to be present. Nullable fields
// carry the optional parts of the report across the CLI boundary.
const structuredQuestionSchema = z.strictObject({ text: z.string(), options: z.array(z.string()).nullable() }).nullable()

export const codexReportSchema = z.toJSONSchema(z.strictObject({
  state: z.enum(['ready', 'waiting', 'blocked', 'failed', 'dropped']),
  summary: reportSchema.shape.summary,
  body: z.string().nullable().optional(),
  tests: z.array(z.strictObject(testSchema.shape)).nullable(),
  question: structuredQuestionSchema,
  next: z.string().nullable(),
}))

export const codexPlanReport = z.strictObject({
  state: z.enum(['ready', 'blocked', 'failed']),
  summary: reportSchema.shape.summary,
  body: z.string().nullable().optional(),
  plan: planSchema,
  question: structuredQuestionSchema,
  next: z.string().nullable(),
})
export const codexPlanReportSchema = z.toJSONSchema(codexPlanReport)
