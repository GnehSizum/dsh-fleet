import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'

export const statusZh = {
  dropped: '已放弃', pending: '待执行', in_progress: '执行中', completed: '已完成', escalate: '升级审查',
  network_error: '网络连接失败', revision_conflict: '版本冲突', invalid_continuation: '续跑请求无效',
  catalogTimeout: '模型目录探测超时', catalogFailed: '模型目录探测失败',
  codex_error: 'Codex 执行失败', agy_error: 'Antigravity 执行失败', ds_error: 'DeepSeek 执行失败',
  agy_resume_failed: 'Antigravity 续跑失败', agy_stop: 'Antigravity 提前停止',
  ds_binding_error: 'DeepSeek 会话绑定失败', ds_no_output: 'DeepSeek 未返回内容',
  provider_unavailable: '服务商不可用', model_unavailable: '模型不可用', resume_unavailable: '无法恢复原会话',
  circuit_open: '熔断中', low_quota: '额度不足', attempt_limit: '已达尝试次数上限', ticket_token_limit: '已达工单词元上限',
  policy_violation: '违反执行策略', invalid_report: '报告格式无效', report_failed: '报告标记为失败',
  execution_error: '执行失败', unsupported_kind: '不支持此执行器', worktree_checkpoint: '工作树检查点失败',
  scheduler_closed: '调度器已关闭', recovery_error: '恢复失败', probe_error: '运行探测失败',
  dispatch_error: '派工失败', handoff_error: '执行器交接失败', settlement_error: '记录执行结果失败',
  deliveryFailed: '通知投递失败', sessionUnavailable: '会话服务不可用', sessionBusy: '会话繁忙',
  previousAlive: '上一轮仍在运行。', previousUnknown: '无法确认上一轮是否结束。',
  modelReset: '降级时已清除模型指定', modelSelectionFailed: '模型选择失败，使用执行器默认值',
  keepAnswerExecutor: '回答续跑及其自动重试须保留原执行器', keepResumeExecutor: '原会话恢复失败，保留原执行器',
  fallbackScope: '降级会放宽写权限',
}

export const statusEn: Record<keyof typeof statusZh, string> = {
  dropped: 'Dropped', pending: 'Pending', in_progress: 'In progress', completed: 'Completed', escalate: 'Escalate',
  network_error: 'Network request failed', revision_conflict: 'Revision conflict', invalid_continuation: 'Invalid continuation request',
  catalogTimeout: 'Model catalog probe timed out', catalogFailed: 'Model catalog probe failed',
  codex_error: 'Codex execution failed', agy_error: 'Antigravity execution failed', ds_error: 'DeepSeek execution failed',
  agy_resume_failed: 'Antigravity could not resume', agy_stop: 'Antigravity stopped early',
  ds_binding_error: 'DeepSeek session binding failed', ds_no_output: 'DeepSeek returned no output',
  provider_unavailable: 'Provider unavailable', model_unavailable: 'Model unavailable', resume_unavailable: 'Cannot resume the original session',
  circuit_open: 'Circuit open', low_quota: 'Insufficient quota', attempt_limit: 'Attempt limit reached', ticket_token_limit: 'Ticket token limit reached',
  policy_violation: 'Policy violation', invalid_report: 'Invalid report', report_failed: 'Report marked as failed',
  execution_error: 'Execution failed', unsupported_kind: 'Unsupported executor', worktree_checkpoint: 'Worktree checkpoint failed',
  scheduler_closed: 'Scheduler closed', recovery_error: 'Recovery failed', probe_error: 'Run check failed',
  dispatch_error: 'Dispatch failed', handoff_error: 'Executor handoff failed', settlement_error: 'Failed to record execution result',
  deliveryFailed: 'Notification delivery failed', sessionUnavailable: 'Session service unavailable', sessionBusy: 'Session busy',
  previousAlive: 'The previous run is still active.', previousUnknown: 'Could not confirm the previous run has ended.',
  modelReset: 'Model override cleared on fallback', modelSelectionFailed: 'Model selection failed. Using the executor default.',
  keepAnswerExecutor: 'Answer continuations and automatic retries require the original executor',
  keepResumeExecutor: 'Session recovery failed. Keeping the original executor.',
  fallbackScope: 'Fallback would broaden write access',
}

const labels = new Map<string, Parameters<TranslateNS<'dshFleet'>>[0]>([
  ['Model catalog probe timed out', 'catalogTimeout'], ['Model catalog probe failed', 'catalogFailed'],
  ['model selection failed; using executor default', 'modelSelectionFailed'], ['model dropped on fallback', 'modelReset'],
  ['回答续跑及其自动重试须保留原执行器', 'keepAnswerExecutor'], ['原会话恢复失败，保留原执行器', 'keepResumeExecutor'],
  ['降级会放宽写权限', 'fallbackScope'], ['Scheduler is closed', 'scheduler_closed'],
  ['Ticket has no unfinished recovery run', 'noRecoveryRun'],
  ['Ticket must be blocked without pending attention', 'recheckConflict'],
  ['Ticket state or current run changed during recheck', 'recheckConflict'],
  ['session/controller-unavailable', 'sessionUnavailable'], ['session/agent-unavailable', 'sessionUnavailable'],
  ['session/agent-busy', 'sessionBusy'], ['session/resolve-timeout', 'timeout'], ['delivery-failed', 'deliveryFailed'],
  ['ready', 'ready'], ['done', 'done'], ['waiting', 'waiting'], ['blocked', 'blocked'], ['queued', 'queued'],
  ['progress', 'progress'], ['delegate', 'delegate'], ['retry', 'retry'], ['input', 'input'], ['fallback', 'fallback'],
  ['fallback_denied', 'fallback_denied'], ['resume_fallback', 'resume_fallback'], ['answer', 'answerAction'],
  ['timeout', 'timeout'], ['cancelled', 'cancelled'], ['failed', 'failed'], ['running', 'running'],
  ['stale_result', 'stale_result'], ['model_effort_unsupported', 'modelRetryConflict'],
  ['recheck_enqueue_failed', 'recheckEnqueueFailed'], ['internal_error', 'operationError'],
])

// Only translate structured codes and known service diagnostics, never report or user text.
export function statusLabel(value: string, t: TranslateNS<'dshFleet'>) {
  if (Object.hasOwn(statusZh, value)) return t(value as keyof typeof statusZh)
  const key = labels.get(value)
  return key ? t(key) : value
}
