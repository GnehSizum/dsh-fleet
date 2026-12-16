import { failure, type RunResult } from './adapter.ts'
import type { ProcessStop } from './process.ts'

const transient = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed)\b/i
const authentication = /\b(?:UNAUTHENTICATED|auth(?:entication)? (?:failed|failure|required|error)|invalid (?:api key|credentials)|not (?:authenticated|logged in)|login required)\b/i
const modelUnavailable = /\b(?:model_not_found|unsupported_model)\b|\bThe ['"][^'"\r\n]+['"] model is not supported\b/i
const rateLimit = /\b(?:rate_limit_exceeded|rate_limit_error|RESOURCE_EXHAUSTED)\b/i

export const providerUnavailable = 'provider_unavailable'
export const resumeUnavailable = 'resume_unavailable'
export const providerHint = '地区或认证错误，请换支持地区的出口节点并检查认证。'
export type FailureCategory = 'transient' | 'provider' | 'config' | 'timeout' | 'resume-unavailable' | 'task' | 'cancelled'

export function failureFromStop(stop: ProcessStop): RunResult & { ok: false } {
  const category: FailureCategory = stop.code === 'cancelled' ? 'cancelled'
    : stop.code === 'policy_violation' ? 'task' : 'timeout'
  const result = failure(stop.code, stop.message, category)
  if (stop.evidence) result.error.evidence = stop.evidence
  return result
}

export function executorFailure(code: string, message: string, details = ''): RunResult & { ok: false } {
  const evidence = `${message}\n${details}`
  if (code === 'codex_error' && modelUnavailable.test(evidence)) {
    return failure('model_unavailable', 'Codex 模型不可用，请检查 Fleet 的 Codex 模型配置及账号权限。', 'config')
  }
  const statuses = [...evidence.matchAll(/\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+error)?|status(?:[ _-]?code)?|API Error)["\s:=]+(\d{3})\b/gi)]
    .map((match) => Number(match[1]))
  if (/\bFAILED_PRECONDITION\b/i.test(evidence) || authentication.test(evidence) ||
      statuses.some((status) => status === 401 || status === 403)) {
    return failure(providerUnavailable, providerHint, 'provider')
  }
  if (rateLimit.test(evidence) || statuses.includes(429)) {
    return failure(providerUnavailable, '供应商请求受限，请检查账户额度或稍后重试。', 'provider')
  }
  const result = failure(code, message)
  result.error.retryable = transient.test(evidence) ||
    statuses.some((status) => status === 408 || (status >= 500 && status < 600))
  if (result.error.retryable) result.error.category = 'transient'
  return result
}
