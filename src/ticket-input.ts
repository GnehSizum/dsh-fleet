export const maxInputLength = 4_000

export interface RetryRequest {
  requestId: string
}

export interface AppendInputRequest extends RetryRequest {
  text: string
}
