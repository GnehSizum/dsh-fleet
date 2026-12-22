import { failure, type RunResult } from './adapter.ts'
import type { ProcessStop } from './process.ts'

const transient = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed)\b/i
const authentication = /\b(?:UNAUTHENTICATED|401 unauthorized|403 forbidden|invalid_api_key|auth(?:entication)?[ _-](?:failed|failure|required|error)|invalid (?:api key|credentials)|not (?:authenticated|logged in)|login required)\b/i
const modelUnavailable = /\b(?:model_unavailable|model_not_found|unsupported_model)\b|\bThe ['"][^'"\r\n]+['"] model is not supported\b/i
const region = /\b(?:FAILED_PRECONDITION|unsupported_country_region_territory|unsupported[ _-](?:region|location)|region[ _-]not[ _-]supported)\b/i
const rateLimit = /\b(?:rate[ _-]limit[ _-](?:exceeded|error|reached)|RESOURCE_EXHAUSTED|too many requests)\b/i
// Balance reports and local disk errors alone must not open a provider circuit.
const quotaLimit = /\b(?<!disk[ -])(?:quota|usage[ _-]limit)[ _-](?:has been |is )?(?:exceeded|reached|exhausted|depleted)\b/i
const quotaExceeded = /\b(?:exceeded|reached|hit|exceeding) (?:your |the )?(?:current |monthly |weekly |daily )?(?:quota|usage limit)\b/i
const lowBalance = /\b(?:out of credits|insufficient[ _-](?:quota|credits?|credit[ _-]balance)|credit[ _-]balance[ _-](?:is )?(?:too low|exhausted|insufficient))\b/i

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
  if (region.test(evidence) || authentication.test(evidence) ||
      statuses.some((status) => status === 401 || status === 403)) {
    return failure(providerUnavailable, providerHint, 'provider')
  }
  const quota = quotaLimit.test(evidence) || quotaExceeded.test(evidence) || lowBalance.test(evidence)
  if (quota || rateLimit.test(evidence) || statuses.includes(429)) {
    const executor = code === 'codex_error' ? 'Codex' : code === 'agy_error' ? 'Antigravity' : code === 'grok_error' ? 'Grok' : '当前执行器'
    const reason = quota ? '额度不足或已达使用上限' : '请求受限，可能触发了限流或额度上限'
    return failure(providerUnavailable, `${executor} ${reason}。已保留工作树、已有会话和改动。` +
      '请稍后重试，或等待订阅滚动窗口恢复。您可自行决定是否切换到其他已授权执行器。默认不自动切换，也不绕过额度限制。', 'provider')
  }
  const result = failure(code, message)
  result.error.retryable = transient.test(evidence) ||
    statuses.some((status) => status === 408 || (status >= 500 && status < 600))
  if (result.error.retryable) result.error.category = 'transient'
  return result
}
