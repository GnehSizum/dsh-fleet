import { expect, it } from 'vitest'
import { circuitFailure } from '../src/app/scheduler-policy.ts'
import { executorFailure, providerHint } from '../src/executors/errors.ts'

it.each([
  'HTTP/2 429', '{"status":429}', 'rate_limit_exceeded', 'rate_limit_error', 'RESOURCE_EXHAUSTED',
  'Too many requests', 'rate limit reached', 'insufficient_quota', 'quota exceeded', 'quota_exhausted',
  'You exceeded your current quota', "You've hit your usage limit", 'usage limit reached',
  'Your credit balance is too low', 'insufficient credits', 'out of credits',
])('returns safe guidance for %s without retrying', evidence => {
  const { error } = executorFailure('codex_error', 'PRIVATE_OUTPUT', evidence + ' PRIVATE_DETAILS ECONNRESET')
  expect(error).toMatchObject({ code: 'provider_unavailable', category: 'provider', retryable: false })
  expect(error.message).toMatch(/Codex.*(请求受限|额度不足).*工作树.*会话.*改动.*稍后重试.*订阅滚动窗口/)
  expect(error.message).toMatch(/自行决定.*已授权.*不自动切换.*不绕过额度/)
  expect(JSON.stringify(error)).not.toMatch(/PRIVATE|ECONNRESET|地区|认证/)
})

it('distinguishes confirmed exhaustion from an unspecified throttle', () => {
  expect(executorFailure('agy_error', 'usage_limit_reached').error.message).toContain('Antigravity 额度不足')
  expect(executorFailure('execution_error', 'HTTP 429').error.message).toContain('当前执行器 请求受限')
})

it.each(['HTTP 401', '401 Unauthorized', '403 Forbidden', 'status code: 403', 'authentication failed', 'invalid_api_key', 'FAILED_PRECONDITION',
  'unsupported_country_region_territory', 'unsupported region'])('prioritizes %s over throttling', evidence => {
  expect(executorFailure('agy_error', evidence, 'HTTP 429 insufficient_quota').error)
    .toMatchObject({ category: 'provider', message: providerHint, retryable: false })
})

it.each(['model_not_found', 'unsupported_model', 'model_unavailable'])('prioritizes Codex %s', evidence => {
  expect(executorFailure('codex_error', evidence, 'HTTP 403 rate_limit_error').error)
    .toMatchObject({ category: 'config', code: 'model_unavailable', retryable: false })
})

it.each(['quota report', 'check usage limit', 'credit balance: 42', 'line 429', 'disk quota exceeded'])(
  'does not infer a provider failure from %s', message => {
    expect(executorFailure('execution_error', message, 'ECONNRESET').error)
      .toMatchObject({ code: 'execution_error', category: 'transient', retryable: true })
  })

it('describes the circuit duration without diagnosing the cause', () => {
  expect(circuitFailure('ds')).toMatchObject({ error: { code: 'circuit_open', retryable: false,
    message: expect.stringMatching(/ds.*暂停派工约 10 分钟.*可能.*认证.*地区.*限流.*额度.*工作树.*会话.*恢复后重试.*不自动切换.*不绕过额度/) } })
})
