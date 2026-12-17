import { z } from 'zod'
import { executorKinds, maxInputLength } from '../contracts.ts'
import { retryModelSchema } from './model-settings.ts'

export const maxBodyBytes = 128 * 1024
export const executorKind = z.enum(executorKinds)
export const ticketIdSchema = z.string().min(1)
export const trimmedText = z.string().trim().min(1)
export const nonblank = (text: string) => text.trim().length > 0

const expectedRun = z.strictObject({
  expectedGeneration: z.int().nonnegative().optional(),
  expectedRunId: trimmedText.nullable().optional(),
})
export const cancelBody = expectedRun.extend({ requestId: trimmedText.optional(), reason: trimmedText.optional() })
export const retryBody = expectedRun.extend({ requestId: trimmedText, overrides: retryModelSchema.optional() })
  .refine(body => !body.overrides || body.expectedGeneration !== undefined)
export const inputBody = expectedRun.extend({
  requestId: trimmedText,
  text: z.string().max(maxInputLength).refine(nonblank),
})

// Count the same JSON fields as HTTP before trimming IDs. The tool also carries the URL's ticket ID.
const answerId = z.string().min(1).refine(nonblank)
export const answerBody = z.strictObject({
  attentionId: answerId,
  requestId: answerId,
  answer: z.string().refine(nonblank),
}).refine(({ attentionId, requestId, answer }) =>
  Buffer.byteLength(JSON.stringify({ attentionId, requestId, answer })) <= maxBodyBytes)
  .overwrite(body => ({ ...body, attentionId: body.attentionId.trim(), requestId: body.requestId.trim() }))
export const answerArgs = answerBody.safeExtend({ ticketId: trimmedText })

export type AnswerRequest = z.output<typeof answerBody>
export type ExpectedRun = z.output<typeof expectedRun>
export type CancelRequest = Omit<z.output<typeof cancelBody>, 'reason'>
export type RetryRequest = z.output<typeof retryBody>
export type AppendInputRequest = z.output<typeof inputBody>
