export type { ContextPack } from './app/context.ts'
export type { ReviewRequest, ReviewSummary } from './app/review.ts'

export const maxInputLength = 4_000
export const maxBatchReadSize = 100

export interface ExpectedRun {
  expectedGeneration?: number
  expectedRunId?: string | null
}

export interface CancelRequest extends ExpectedRun {
  requestId?: string
}

export interface RetryRequest extends ExpectedRun {
  requestId: string
}

export interface AppendInputRequest extends RetryRequest {
  text: string
}
