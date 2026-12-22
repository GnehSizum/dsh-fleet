import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { FleetControlUpdate } from '../app/control.ts'
import type { ReviewSummary } from '../app/review.ts'
import type { FleetHealth } from '../app/health.ts'
import type { ExecutionConfig, ModelDefaultsView, ModelOverrides } from '../app/model-settings.ts'
import type { AnswerRequest, AppendInputRequest, RetryRequest } from '../app/requests.ts'
import type { FleetQuota } from '../app/quota-probe.ts'
import type { FleetRuntime } from '../app/runtime.ts'
import { QuotaFooter, quotaEn, quotaZh } from './quota.tsx'
import { SandboxDetails, SandboxReport, sandboxEn, sandboxReason, sandboxRun, sandboxZh, type SandboxPolicyReport } from './sandbox.tsx'
import type { TraceEvent } from '../app/trace.ts'
import { executorKinds, grokEfforts, maxInputLength, reasoningEfforts, type AgentKind, type ReasoningEffort } from '../contracts.ts'
import type { PendingAttention, TicketStage, TicketState } from '../store/db.ts'
import {
  teamListPath, adjacentPanelTab, batchReadBody, clearedTicketFilters, elapsed, filterStates, groupPendingTickets, historicalReport, healthIssues, healthTicketFilters,
  initialTicketFilters, isComposing, limitFields, modelEffortLabel, pageBounds, pageSizes, panelTabs, parseLimitDraft, ticketEmptyState, ticketFiltersForTab, ticketQueryString,
  orderedFindings, pruneSelection, shouldSubmitAnswer, ticketError, ticketOutcome, togglePage, toggleTicket, type TicketAction,
  type LimitDraft, type PanelTab, type TicketFilters, type TicketFilterState,
} from './control.ts'
import { useNarrow } from './layout.ts'
import { AgentLogo, agentLogos } from './agent-logos.tsx'
import { statusEn, statusLabel, statusZh } from './status.ts'
import { panelStyles } from './panel-styles.ts'
import { breachColumn, createSeaMotion, seaApex, seaLayout, swimColumn } from './sea-motion.ts'
import { readWhaleFrame, swimColumns, whaleColumns, whaleRows } from './whale-frames.ts'
import { executionConfigFields, PlanDetails, ticketModeLabel, ticketReportEn, ticketReportZh } from './ticket-report.tsx'

const ns = 'dshFleet'
const panelId = 'dsh-fleet' as MainPanelId
const dispatchTabId = 'dsh-fleet:dispatch'
const dispatchTabKind = 'fleetDispatch'
const api = '/fleet/api/tickets'
const batchReadApi = '/fleet/api/batch/read'
const controlApi = '/fleet/api/control'
const healthApi = '/fleet/api/health'

const zh = {
  ...statusZh,
  ...quotaZh,
  ...sandboxZh,
  teams: '团队', teamId: '团队 ID', noTeams: '暂无团队', teamError: '团队信息暂不可用', teamBudget: '已知用量 / 预算上限',
  teamUnlimited: '未设 token 上限', teamMetering: '计量观测（不影响验收）',
  teamFrozen: '冻结', teamIntegration: '集成', teamProduction: '生产验收', teamCancel: '取消团队', teamConfirm: '确认取消团队',
  teamKeep: '返回', teamCancelError: '取消未完成，请刷新查看团队状态。',
  teamWaitReason: '等待原因', teamNextResponsible: '下一步责任方', teamDependencies: '依赖', teamLatestRun: '最近运行',
  teamEvidenceState: '证据状态', teamEvidenceGaps: '逐票证据缺口', teamNoRun: '尚无运行',
  teamResponsibilityHost: '宿主', teamResponsibilityScheduler: '调度器', teamResponsibilityExecutor: '执行器', teamResponsibilityGate0: 'Gate 0 宿主检查',
  teamResponsibilityVerifier: '独立 Verifier', teamResponsibilityDependency: '等待依赖', teamResponsibilityNone: '无',
  ...ticketReportZh,
  review: '审查', unreviewed: '未审查', passed: '通过', changes_requested: '需修改', insufficient_evidence: '证据不足',
  debugPass: '调试降级通过（非生产）', legacyPass: '历史通过（未核实模型）',
  needsFix: '需修复', reviewedGeneration: '审查代次 {generation}', blocker: '阻断', major: '严重', minor: '轻微',
  modelRetryConflict: '模型与推理档位不兼容，请检查工单和部署配置。',
  slots: '全局占用 {used}/{limit}，剩余 {free} 槽', queueCounts: '排队 {queued} · 退避 {backoff}',
  selected: '已选中', queuePaused: '已暂停', queueGlobal: '全局已满', queuePool: '{kind} 池已满',
  queueDispatch: '等待派工', transient: '临时错误',
  limitsHint: '默认全局 4 槽，各池最多 2 槽。例如 Codex 和 DeepSeek 各占 2 槽时，Antigravity 也要等待。暂停或调低上限不会中断在途任务，只限制后续启动。',
  repoLimitHint: '部署配置 schedule.repoConcurrency 默认为 0。设为正整数后，各仓库轮流派工，每个仓库最多同时运行该数量的工单。',
  backoffHint: '临时错误退避期间仍显示运行中，但会释放槽位，到期重新排队。熔断不终止在途任务，后续启动或重试会被拒绝，符合条件时可降级。',
  permissions: '权限摘要', scope: '派工上限', writable: '可写', readOnly: '只读', sandbox: '沙箱配置',
  toolPolicy: '工具策略（无独立沙箱保证）', tempRoots: '可写临时目录', noWrites: '不可写', executorManaged: '由执行器管理，范围未知',
  judgeRevision: '启动时审查修订号', delegateRevision: '派工时审查修订号', latestVerdict: '最近一次最终裁决',
  allow: '允许', deny: '拒绝', staleVerdict: '审查期间设置变更，原裁决失效', noVerdict: '暂无工具裁决记录',
  autoReview: 'L1 自动审查（--approve-for-me）', explicitSandbox: '显式沙箱（-s）', resumeSandbox: '续跑（approval_policy=never）',
  nativeSandboxVerdict: '执行器自行执行沙箱策略，Fleet 没有逐次裁决记录。', ruleAllowed: '通过工具规则检查', ruleDenied: '命中禁止规则',
  history: '历史报告', runTime: '本轮执行', totalTime: '累计历时', noProgress: '本轮暂无进度',
  panel: 'Agent Fleet', title: '派工台',
  refresh: '刷新', loading: '加载中…', empty: '没有需要处理的工单', emptyAll: '没有匹配的工单',
  noTickets: '还没有工单', dispatchHelp: '如何派工', dispatchSteps: '在会话中描述任务并请助手派给 Codex、Grok、Antigravity 或 DeepSeek。派出后，工单会出现在这里。',
  clearFilters: '清除筛选',
  filterRepo: '仓库', openSettings: '进入设置', copyExample: '复制只读规划示例', exampleCopyFailed: '复制失败，请选中示例手动复制。',
  planIntro: '把示例中的路径换成仓库绝对路径，再发到 DSH 根会话。仓库至少需要一次提交。',
  planExample: '请调用 fleet_delegate，指定 kind="codex"、mode="plan"、repo="/absolute/path/to/repo"、brief="只读分析项目结构，给出测试计划，不修改文件"，并返回工单 ID。',
  checkGit: '在仓库内运行 git --version 和 git rev-parse --verify HEAD，确认 Git 可用且已有提交。',
  checkExecutor: '只读规划支持 Codex 和 Grok。运行 codex --version 或 grok --version 并确认已登录。使用 GitHub 功能时再检查 gh --version 和 gh auth status。',
  checkPath: '从 macOS Finder 启动时，PATH 可能缺少 Homebrew 或 ~/.local/bin。用 command -v git codex grok 查找命令，再从能找到它们的终端启动 DSH。',
  detected: '已检测到', undetected: '未检测到', executorDisabled: '已禁用',
  emptyHelp: '新的待办会自动出现在这里。', emptyFilterHelp: '调整筛选或搜索条件后再查看。',
  backToTickets: '返回工单列表', selectTicket: '请选择一张工单', tickets: '工单', detail: '工单详情',
  loadError: '无法加载任务数据。', noReport: '暂无报告', report: '报告', audit: '审计', trace: 'Trace',
  reportRun: '代次 {generation} · 运行 {runId}', error: '错误',
  noEvents: '暂无事件', cancel: '取消任务', cancelling: '正在取消…', cancelError: '无法取消任务，请刷新后检查运行状态。',
  cancelConflict: '运行代次或取消请求已变化，请确认当前运行后再取消。',
  cancelRejected: '取消未生效。任务可能已结束或正在停止，请刷新确认状态。',
  cancelUnavailable: '当前调度器无法取消此运行，请等待停止或回到原宿主检查。',
  worktreeBusy: '工作树中仍有运行未确认结束，请等待结束或核查相关工单。',
  noRecoveryRun: '没有可自动核查的旧运行，请查看报告并人工核实执行状态或配置。',
  recheckConflict: '当前运行无法核查。请刷新详情，确认仍有待核查的旧运行。',
  recheckEnqueueFailed: '核查后入队失败，请刷新详情，在失败工单中重试。',
  recheckBlocked: '请确认旧运行结束后再核查。', recheckQueued: '已重新排队。',
  operationError: '服务端操作失败，请刷新确认是否已生效后再试。',
  accessError: '请从本机宿主页面重新打开派工。', ticketMissing: '工单已失效，请刷新工单列表。',
  queued: '排队中', running: '运行中', waiting: '等待输入', ready: '完成', blocked: '阻塞',
  open: '进行中', progress: '进度', waitingInput: '等待后续输入', appendInput: '追加说明并继续',
  input: '追加说明', continuing: '正在提交…', continuationConflict: '当前状态不允许。请刷新详情后再试。',
  continuationError: '无法提交。可以重试。', continuationSaved: '第 {generation} 代已排队。',
  recheck: '重新核查', rechecking: '正在核查…', recheckError: '无法重新核查。可以重试。',
  failed: '失败', cancelled: '已取消', done: '已完成',
  delegate: '派工', launch: '启动', started: '已启动', tool: '工具调用', retry: '重试', timeout: '超时', finished: '结束',
  unknownRevision: '版本未知', fallback: '降级', fallback_denied: '拒绝降级', stale_result: '丢弃旧代次结果', resume_fallback: '续跑回退',
  guard_violation: '执行边界拦截',
  promptVersion: '提示词版本 {version}', packageVersion: '插件版本 {version}', unknownVersion: '未知',
  attempt: '尝试 {count}', retryDelay: '{seconds} 秒后',
  pauseDispatch: '暂停派工', resumeDispatch: '恢复派工', maxConcurrent: '全局并发', applyLimits: '应用',
  healthOk: '系统正常', healthDegraded: '系统异常',
  healthMissing: '{kind} 不可用，请检查 PATH', healthTimeout: '{kind} 版本探测超时，请检查 CLI',
  healthProbeFailed: '{kind} 不可用，请检查 CLI', healthNoSession: 'DeepSeek 不可用，请检查宿主会话服务',
  healthCircuit: '{kind} 暂停派工，请检查模型配置与连接', healthCircuitUntil: '暂停派工至 {until}',
  healthQueue: '最久排队 {wait}，查看进行中的工单', healthFailure: '最近失败 · {title}',
  healthDeliveryStuck: '{count} 条通知已至少失败 3 次，仍待补发',
  healthDeliveryDropped: '{count} 条通知投递已终止',
  delivery: '结果投递', deliveryPending: '待发送', deliverySending: '发送中',
  deliveryIssues: '投递异常', deliveryNext: '下次重试', deliveryReason: '终止原因',
  deliveryWithdrawn: '通知已撤回', deliverySessionGone: '目标会话不存在或已删除', deliveryWorker: '不能向子会话投递',
  deliveryExhausted: '已用尽自动重试次数',
  deliveryRetry: '立即重投', deliveryQueued: '已重新排队，请查看投递状态。',
  deliveryConflict: '通知已失效、已在投递或无法重投。请刷新状态，必要时复制当前摘要。',
  deliveryError: '重投失败，请刷新确认投递状态后再试。', copySummary: '复制当前摘要',
  copySummaryError: '复制失败，请手动选择报告摘要复制。',
  deliveryDelivered: '已送达（宿主已接收）', deliveryDropped: '投递已终止',
  deliveryAttempts: '失败计数 {count}', deliveryLastError: '末次错误',
  controlLoadError: '无法加载派工控制。',
  controlSaveError: '无法更新派工控制。', invalidLimits: '并发上限须为大于等于 1 的整数。',
  settings: '设置', settingsIntro: '暂停和并发上限对所有会话生效。默认模型可在下方全局配置；提示词和审查策略仍通过部署配置管理。', dispatchControl: '派工控制', saved: '已保存',
  model: '模型', effort: '推理强度', modelDefault: '执行器默认', executionConfig: '执行配置', noExecutionConfig: '暂无记录',
  modelDefaultsGlobal: '全局默认模型与推理强度', modelDefaultsSession: '本会话模型默认', saveDefaults: '保存默认模型',
  modelDefaultsGlobalHelp: '留空时使用部署配置默认。此处修改全局生效；已有工单的显式覆盖仍优先。',
  modelDefaultsSessionHelp: '默认继承全局配置；填写后仅覆盖当前会话，不影响其他会话。',
  inheritGlobal: '继承全局', inheritDeployment: '继承部署默认', modelCliDefault: 'CLI 默认',
  resetModelDefaults: '恢复为继承全局', modelDefaultsSaveError: '模型默认值保存失败；请检查模型名称和推理强度。',
  agyEffortModelOnly: 'Antigravity 的推理档位由模型 ID 决定，不使用推理强度。',
  modelMenuCount: '共 {count} 个模型', modelMenuNoMatch: '没有匹配的模型，可直接使用当前输入。', modelMenuToggle: '展开模型列表',
  recommendedMode: '推荐模式（由主 agent 按任务选择）', recommendedModeShort: '推荐模式 · 主 agent 按任务选择',
  recommendedModeHelp: '此层不固定模型和推理强度。主 agent 派工时需按任务明确选择 model（和 Codex/Grok/DeepSeek 的 effort）后重试。',
  ticket: '单次', panelSource: '全局覆盖', sessionSource: '会话', config: '配置', warning: '警告', model_reported: '执行器报告模型',
  revision: '修订号 {revision}', runGeneration: '代次',
  agyTools: 'ACP 工具裁决，外笼见本轮启动回执',
  agyBoundary: 'Antigravity 仅支持可写实现工单。请核对本轮沙箱启动回执和 diff。tool-policy 无操作系统文件边界，不能用于生产验收。',
  all: '全部', filterState: '状态', filterKind: '执行器', search: '搜索 #短ID、标题或摘要', pageSize: '每页条数',
  needs: '待处理', attention: '待回答', failedUnreviewed: '待复查', readyUnreviewed: '待阅读', blockedLegacy: '待核查',
  optionHint: '选择后可编辑。', answerHint: 'Enter 提交，Shift+Enter 换行。', answerLabel: '你的回答', answerAction: '回答并继续',
  answerConflict: '该问题已处理、已撤回或回答有冲突。请刷新详情查看当前状态。',
  answerError: '无法提交回答。可以重试。',
  answerSaved: '回答已提交，第 {generation} 代已排队。', generation: '执行代次 {generation}',
  markRead: '标记已读', readError: '无法标记已读。', readConflict: '报告已更新，请查看最新报告后再标记已读。',
  ignoreFailure: '忽略失败', restoreFailure: '取消忽略', ignored: '已忽略',
  failureIgnored: '已忽略本次失败。可在「工单」中筛选「失败」查看。', failureRestored: '已取消忽略，工单已回到待复查。',
  acknowledgeError: '无法更新忽略状态，请重试。', acknowledgeConflict: '工单已不处于失败状态，请查看最新详情。',
  checkTicket: '选择工单 #{id}', checkPage: '全选当前页', checkedCount: '已选 {count} 张', clearSelection: '取消选择',
  batchReadDone: '已标记 {count} 张已读', batchMissing: '{count} 张不存在',
  branch: '分支', tests: '测试', command: '命令', exitCode: '退出码', artifacts: '产物',
  next: '下一步', reportJson: '报告原文', copyPath: '复制路径', copied: '已复制', copyError: '无法复制路径。',
  sessionFleet: '派工', sessionCount: '本会话工单 {total} 张，运行中 {running} 张', sessionScope: '当前会话 · {session}',
  dispatchTabDescription: '在右侧栏查看当前会话的工单与派工状态',
  openDispatch: '打开派工台',
  sidebarMoreTickets: '更多工单请到派工台查看',
  allSessions: '查看全部会话', sessionEmpty: '本会话还没有派工',
  diffSummary: '查看 diff 摘要', commits: '已提交', staged: '已暂存', unstaged: '未暂存', untracked: '未跟踪',
  pagination: '共 {total} 条 · 第 {page}/{pages} 页', previousPage: '上一页', nextPage: '下一页',
}
const en: Record<keyof typeof zh, string> = {
  ...statusEn,
  ...quotaEn,
  ...sandboxEn,
  teams: 'Teams', teamId: 'Team ID', noTeams: 'No teams', teamError: 'Team information unavailable', teamBudget: 'Known usage / budget',
  teamUnlimited: 'No token limit', teamMetering: 'Metering (informational only)',
  teamFrozen: 'Frozen', teamIntegration: 'Integration', teamProduction: 'Production acceptance', teamCancel: 'Cancel team',
  teamConfirm: 'Confirm cancellation', teamKeep: 'Back', teamCancelError: 'Cancellation incomplete. Refresh to check team status.',
  teamWaitReason: 'Wait reason', teamNextResponsible: 'Next responsible', teamDependencies: 'Dependencies', teamLatestRun: 'Latest run',
  teamEvidenceState: 'Evidence', teamEvidenceGaps: 'Per-task evidence gaps', teamNoRun: 'No run yet',
  teamResponsibilityHost: 'Host', teamResponsibilityScheduler: 'Scheduler', teamResponsibilityExecutor: 'Executor', teamResponsibilityGate0: 'Gate 0 host checks',
  teamResponsibilityVerifier: 'Independent verifier', teamResponsibilityDependency: 'Waiting on dependency', teamResponsibilityNone: 'None',
  ...ticketReportEn,
  review: 'Review', unreviewed: 'Not reviewed', passed: 'Passed', changes_requested: 'Changes requested', insufficient_evidence: 'Insufficient evidence',
  debugPass: 'Debug override (non-production)', legacyPass: 'Historical pass (models unverified)',
  needsFix: 'Needs fix', reviewedGeneration: 'Reviewed generation {generation}', blocker: 'Blocker', major: 'Major', minor: 'Minor',
  modelRetryConflict: 'Model and effort are incompatible. Check the ticket and deployment configuration.',
  slots: 'Global slots {used}/{limit} · {free} free', queueCounts: 'Queued {queued} · Backing off {backoff}',
  selected: 'Selected', queuePaused: 'Paused', queueGlobal: 'Global limit reached', queuePool: '{kind} pool full',
  queueDispatch: 'Awaiting dispatch', transient: 'Transient error',
  limitsHint: 'By default there are 4 shared slots and a limit of 2 per pool. If Codex and DeepSeek each use 2, Antigravity must wait. Pausing or lowering limits leaves active tasks running and limits new starts.',
  repoLimitHint: 'The deployment setting schedule.repoConcurrency defaults to 0. Set a positive integer to rotate between repositories and cap concurrent tickets per repository.',
  backoffHint: 'Backoff releases the slot while the ticket still shows as running. Retries rejoin the queue. An open circuit leaves active tasks running and rejects new starts and retries. Eligible tasks may fall back.',
  permissions: 'Permissions', scope: 'Dispatch limit', writable: 'Writable', readOnly: 'Read only', sandbox: 'Sandbox configuration',
  toolPolicy: 'Tool policy (no separate sandbox guaranteed)', tempRoots: 'Writable temporary paths', noWrites: 'None', executorManaged: 'Executor-managed, scope unknown',
  judgeRevision: 'Judge revision at launch', delegateRevision: 'Judge revision at dispatch', latestVerdict: 'Latest final verdict',
  allow: 'Allowed', deny: 'Denied', staleVerdict: 'Settings changed during review. Verdict expired.', noVerdict: 'No recorded tool verdict',
  autoReview: 'L1 auto-review (--approve-for-me)', explicitSandbox: 'Explicit sandbox (-s)', resumeSandbox: 'Resume (approval_policy=never)',
  nativeSandboxVerdict: 'The executor enforces its own sandbox. Fleet has no per-tool verdicts.', ruleAllowed: 'Passed tool policy', ruleDenied: 'Blocked by policy',
  history: 'Historical report', runTime: 'Run time', totalTime: 'Total elapsed', noProgress: 'No progress yet for this run',
  panel: 'Agent Fleet', title: 'Agent Fleet',
  refresh: 'Refresh', loading: 'Loading…', empty: 'No tickets need attention', emptyAll: 'No matching tickets',
  noTickets: 'No tickets yet', dispatchHelp: 'How to dispatch', dispatchSteps: 'Describe the task in a conversation and ask the assistant to delegate it to Codex, Grok, Antigravity, or DeepSeek. The ticket will appear here.',
  clearFilters: 'Clear filters',
  filterRepo: 'Repository', openSettings: 'Open settings', copyExample: 'Copy read-only planning example', exampleCopyFailed: 'Copy failed. Select and copy the example manually.',
  planIntro: 'Replace the path with the absolute path of a repository with at least one commit. Send the example in a root DSH conversation.',
  planExample: 'Call fleet_delegate with kind="codex", mode="plan", repo="/absolute/path/to/repo", brief="Inspect the project structure and propose a test plan without changing any files". Return the ticket ID.',
  checkGit: 'In the repository, run git --version and git rev-parse --verify HEAD to check Git and the base commit.',
  checkExecutor: 'Codex and Grok support read-only planning. Run codex --version or grok --version and confirm you are signed in. For GitHub features, also check gh --version and gh auth status.',
  checkPath: 'When launched from macOS Finder, PATH may omit Homebrew or ~/.local/bin. Run command -v git codex grok and start DSH from a terminal that finds Git and the selected executor.',
  detected: 'Detected', undetected: 'Not detected', executorDisabled: 'Disabled',
  emptyHelp: 'New items that need attention will appear here.', emptyFilterHelp: 'Try changing the filters or search terms.',
  backToTickets: 'Back to tickets', selectTicket: 'Select a ticket from the list', tickets: 'Tickets', detail: 'Ticket details',
  loadError: 'Could not load ticket data.', noReport: 'No report yet', report: 'Report', audit: 'Audit', trace: 'Trace',
  reportRun: 'Generation {generation} · Run {runId}', error: 'Error',
  noEvents: 'No events yet', cancel: 'Cancel ticket', cancelling: 'Cancelling…', cancelError: 'Cancellation failed. Refresh to check the run.',
  cancelConflict: 'The run or request changed. Confirm the current run before cancelling.',
  cancelRejected: 'Cancellation did not take effect. Refresh to see if the run has stopped or is stopping.',
  cancelUnavailable: 'This scheduler cannot cancel the run. Wait for it to stop or check the original host.',
  worktreeBusy: 'A run in this worktree may still be active. Wait for it to finish or check the related ticket.',
  noRecoveryRun: 'No run can be rechecked automatically. Review the report, run status and configuration.',
  recheckConflict: 'Refresh and confirm that the previous run still needs a recheck.',
  recheckEnqueueFailed: 'Queueing failed after recheck. Refresh and retry the failed ticket.',
  recheckBlocked: 'Recheck after the previous run stops.', recheckQueued: 'Queued again.',
  operationError: 'Server operation failed. Refresh to check the result before retrying.',
  accessError: 'Reopen Fleet from the local host page.', ticketMissing: 'Ticket unavailable. Refresh the list.',
  queued: 'Queued', running: 'Running', waiting: 'Waiting for input', ready: 'Completed', blocked: 'Blocked',
  open: 'In progress', progress: 'Progress', waitingInput: 'Waiting for follow-up input',
  appendInput: 'Add instructions and continue', input: 'Follow-up instructions', continuing: 'Submitting…',
  continuationConflict: 'The current state does not allow this action. Refresh the details and try again.',
  continuationError: 'Could not submit. You can try again.', continuationSaved: 'Generation {generation} was queued.',
  recheck: 'Recheck run', rechecking: 'Checking…', recheckError: 'Could not recheck the run. You can try again.',
  failed: 'Failed', cancelled: 'Cancelled', done: 'Done',
  delegate: 'Delegated', launch: 'Launch', started: 'Started', tool: 'Tool call', retry: 'Retry', timeout: 'Timed out', finished: 'Finished',
  unknownRevision: 'Unknown revision', fallback: 'Fallback', fallback_denied: 'Fallback denied', stale_result: 'Stale result discarded', resume_fallback: 'Resume fallback',
  guard_violation: 'Guard blocked',
  promptVersion: 'Prompt version {version}', packageVersion: 'Plugin version {version}', unknownVersion: 'unknown',
  attempt: 'Attempt {count}', retryDelay: 'in {seconds}s',
  pauseDispatch: 'Pause dispatch', resumeDispatch: 'Resume dispatch', maxConcurrent: 'Global concurrency', applyLimits: 'Apply',
  healthOk: 'System healthy', healthDegraded: 'System degraded',
  healthMissing: '{kind} unavailable. Check PATH.', healthTimeout: '{kind} version check timed out. Check the CLI.',
  healthProbeFailed: '{kind} unavailable. Check the CLI.', healthNoSession: 'DeepSeek unavailable. Check the host session service.',
  healthCircuit: '{kind} dispatch paused. Check model settings and connectivity.', healthCircuitUntil: 'Dispatch paused until {until}',
  healthQueue: 'Longest wait {wait}. View in-progress tickets.', healthFailure: 'Recent failure · {title}',
  healthDeliveryStuck: '{count} notices still awaiting delivery after at least 3 failures',
  healthDeliveryDropped: '{count} notices will no longer be delivered',
  delivery: 'Result delivery', deliveryPending: 'Pending', deliverySending: 'Sending',
  deliveryIssues: 'Delivery issues', deliveryNext: 'Next retry', deliveryReason: 'Stopped because',
  deliveryWithdrawn: 'Notice withdrawn', deliverySessionGone: 'Session missing or deleted', deliveryWorker: 'Cannot deliver to a child session',
  deliveryExhausted: 'Automatic retries exhausted',
  deliveryRetry: 'Retry delivery now', deliveryQueued: 'Queued again. Check delivery status.',
  deliveryConflict: 'This notice expired, is being sent or cannot be retried. Refresh or copy the current summary.',
  deliveryError: 'Retry failed. Refresh the delivery status before trying again.', copySummary: 'Copy current summary',
  copySummaryError: 'Copy failed. Select and copy the report summary manually.',
  deliveryDelivered: 'Delivered (accepted by host)', deliveryDropped: 'Delivery stopped',
  deliveryAttempts: '{count} recorded failures', deliveryLastError: 'Last error',
  controlLoadError: 'Could not load dispatch controls.',
  controlSaveError: 'Could not update dispatch controls.', invalidLimits: 'Limits must be whole numbers of at least 1.',
  settings: 'Settings', settingsIntro: 'Pause and concurrency limits apply to all sessions. Default models are configured below; prompts and review policies still use deployment configuration.', dispatchControl: 'Dispatch controls', saved: 'Saved',
  model: 'Model', effort: 'Reasoning effort', modelDefault: 'Executor default', executionConfig: 'Execution configuration', noExecutionConfig: 'No launch data',
  modelDefaultsGlobal: 'Global default models and reasoning effort', modelDefaultsSession: 'Session model defaults', saveDefaults: 'Save model defaults',
  modelDefaultsGlobalHelp: 'Leave blank to use deployment defaults. Changes apply globally; explicit per-ticket overrides still win.',
  modelDefaultsSessionHelp: 'Inherits global defaults by default; a value set here overrides only this session.',
  inheritGlobal: 'Inherit global', inheritDeployment: 'Inherit deployment default', modelCliDefault: 'CLI default',
  resetModelDefaults: 'Reset to inherited', modelDefaultsSaveError: 'Could not save model defaults; check the model name and reasoning effort.',
  agyEffortModelOnly: 'Antigravity selects its reasoning level through the model ID; effort is not used.',
  modelMenuCount: '{count} models', modelMenuNoMatch: 'No matching model. The current input is still usable.', modelMenuToggle: 'Open model list',
  recommendedMode: 'Recommended mode (main agent chooses per task)', recommendedModeShort: 'Recommended · chosen by main agent',
  recommendedModeHelp: 'No model or effort is fixed at this level. When delegating, the main agent must choose the best model (and effort for Codex/Grok/DeepSeek) for the task and pass them explicitly.',
  ticket: 'Dispatch', panelSource: 'Global override', sessionSource: 'Session', config: 'Configuration', warning: 'Warning', model_reported: 'Executor reported model',
  revision: 'Revision {revision}', runGeneration: 'Generation',
  agyTools: 'ACP tool decisions, see launch receipt for outer cage',
  agyBoundary: 'Antigravity supports writable implementation tickets only. Check the launch receipt and diff. Tool policy alone has no OS filesystem boundary and cannot support production acceptance.',
  all: 'All', filterState: 'State', filterKind: 'Executor', search: 'Search #ID, title or summary', pageSize: 'Tickets per page',
  needs: 'Needs attention', attention: 'Needs answer', failedUnreviewed: 'Needs review',
  readyUnreviewed: 'Unread', blockedLegacy: 'Needs investigation',
  optionHint: 'You can edit a selected answer.', answerHint: 'Enter to submit, Shift+Enter for a new line.', answerLabel: 'Your answer', answerAction: 'Answer and continue',
  answerConflict: 'The question was handled or withdrawn, or the answer conflicts. Refresh to see the current state.',
  answerError: 'Could not submit the answer. You can retry.',
  answerSaved: 'Answer submitted. Generation {generation} was queued.', generation: 'Generation {generation}',
  markRead: 'Mark as read', readError: 'Could not mark the report as read.',
  ignoreFailure: 'Ignore failure', restoreFailure: 'Undo ignore', ignored: 'Ignored',
  failureIgnored: 'Failure ignored. Filter by Failed in Tickets to find it.', failureRestored: 'Failure restored to Needs review.',
  acknowledgeError: 'Could not update the ignore status. Try again.', acknowledgeConflict: 'This ticket is no longer failed. Check the latest details.',
  checkTicket: 'Select ticket #{id}', checkPage: 'Select this page', checkedCount: '{count} selected', clearSelection: 'Clear selection',
  batchReadDone: 'Marked {count} as read', batchMissing: '{count} not found',
  readConflict: 'The report has changed. Review the latest report before marking it as read.',
  branch: 'Branch', tests: 'Tests', command: 'Command', exitCode: 'Exit code', artifacts: 'Artifacts',
  next: 'Next steps', reportJson: 'Raw report', copyPath: 'Copy path', copied: 'Copied', copyError: 'Could not copy the path.',
  sessionFleet: 'Fleet', sessionCount: '{total} session tickets, {running} running', sessionScope: 'Session · {session}',
  dispatchTabDescription: 'View this session’s tickets and dispatch status in the right sidebar',
  openDispatch: 'Open dispatch board',
  sidebarMoreTickets: 'View more tickets in the dispatch board',
  allSessions: 'Show all sessions', sessionEmpty: 'No Fleet tickets in this session',
  diffSummary: 'View diff summary', commits: 'Committed', staged: 'Staged', unstaged: 'Unstaged', untracked: 'Untracked',
  pagination: '{total} tickets · Page {page}/{pages}', previousPage: 'Previous', nextPage: 'Next',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    // The host's conversation module provides this slot via dsh.client.inject.
    'conversation.session.header.utilities': { kind: 'list'; scope: 'session' }
  }

  interface LocaleNamespaceMap {
    dshFleet: keyof typeof zh
  }
}

type T = TranslateNS<typeof ns>
type TicketList = ReturnType<FleetRuntime['status']>
type TicketRow = TicketList['tickets'][number]
type TicketDetailData = NonNullable<ReturnType<FleetRuntime['detail']>>
type TicketActionBody = AnswerRequest | RetryRequest | AppendInputRequest |
  { reportId: string } | { runKey: string } | { acknowledged: boolean }
type ControlView = ReturnType<FleetRuntime['control']>

class FleetHttpError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly reason?: string) { super(`Fleet HTTP ${status}`) }
}

async function request<T>(path: string, signal: AbortSignal, method = 'GET',
  body?: { reason: string } | FleetControlUpdate | TicketActionBody | { ticketIds: string[] } | ModelOverrides,
): Promise<T> {
  const headers: Record<string, string> = { 'x-fleet-request': '1' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(path, { method, signal, headers, body: JSON.stringify(body) })
  if (!response.ok) {
    const payload = await response.json().catch(() => undefined)
    const code = payload?.code ?? payload?.error
    const reason = code === 'recheck_conflict' ? payload.reason ?? payload.error : undefined
    throw new FleetHttpError(response.status, typeof code === 'string' && /^[a-z_]+$/.test(code) ? code : undefined,
      typeof reason === 'string' ? reason : undefined)
  }
  return response.json() as Promise<T>
}

function usePolling<T>(path: string | undefined, revision: number, intervalMs = 3_000) {
  const [result, setResult] = useState<{ path: string; data?: T; error: boolean }>()
  const pending = useRef<AbortController | undefined>(undefined)

  const refresh = useCallback(async () => {
    if (!path || document.visibilityState !== 'visible') return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    try {
      const data = await request<T>(path, controller.signal)
      if (!controller.signal.aborted) {
        setResult({ path, data, error: false })
      }
    } catch {
      if (!controller.signal.aborted) {
        setResult((previous) => ({ path, data: previous?.path === path ? previous.data : undefined, error: true }))
      }
    } finally {
      if (pending.current === controller) pending.current = undefined
    }
  }, [path])

  useEffect(() => {
    if (!path) return
    let timer: ReturnType<typeof setInterval> | undefined
    function stop() {
      clearInterval(timer)
      pending.current?.abort()
    }
    function update() {
      stop()
      if (document.visibilityState !== 'visible') return
      void refresh()
      if (intervalMs > 0) timer = setInterval(() => { if (!pending.current) void refresh() }, intervalMs)
    }
    update()
    document.addEventListener('visibilitychange', update)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', update)
    }
  }, [path, refresh, revision, intervalMs])

  function replaceData(data: T) {
    if (!path) return
    pending.current?.abort()
    setResult({ path, data, error: false })
  }

  const current = result?.path === path ? result : undefined
  return { data: current?.data, error: current?.error ?? false, refresh, replaceData }
}

function useQuotaPolling() {
  const [result, setResult] = useState<{ data?: FleetQuota; error: boolean }>({ error: false })
  const pending = useRef<AbortController | undefined>(undefined)
  const refresh = useCallback(async (method: 'GET' | 'POST' = 'GET') => {
    if (document.visibilityState !== 'visible') return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    try {
      const data = await request<FleetQuota>('/fleet/api/quota', controller.signal, method)
      if (!controller.signal.aborted) setResult({ data, error: false })
    } catch {
      if (!controller.signal.aborted) setResult(previous => ({ data: previous.data, error: true }))
    } finally {
      if (pending.current === controller) pending.current = undefined
    }
  }, [])
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    function stop() { clearInterval(timer); pending.current?.abort() }
    function update() {
      stop()
      if (document.visibilityState !== 'visible') return
      void refresh()
      timer = setInterval(() => { if (!pending.current) void refresh() }, 60_000)
    }
    update()
    document.addEventListener('visibilitychange', update)
    return () => { stop(); document.removeEventListener('visibilitychange', update) }
  }, [refresh])
  useEffect(() => {
    if (!result.data?.grok?.refreshing) return
    const timer = setTimeout(() => { if (!pending.current) void refresh() }, 2_000)
    return () => clearTimeout(timer)
  }, [result.data, refresh])
  return { ...result, refresh }
}

const stateTones: Record<TicketState, string> = {
  queued: 'neutral', running: 'accent', waiting: 'warning', ready: 'positive',
  blocked: 'warning', failed: 'danger', cancelled: 'neutral', done: 'positive',
}

const stageTones = {
  attention: 'warning', failedUnreviewed: 'danger', readyUnreviewed: 'positive', blockedLegacy: 'neutral',
} as const

const iconPaths = {
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  pause: 'M9 5v14M15 5v14',
  play: 'm9 5 11 7-11 7z',
  search: 'M16 16l4 4m-2-9a7 7 0 1 1-14 0 7 7 0 0 1 14 0z',
  question: 'M9 9a3 3 0 1 1 4.5 2.6c-1 .6-1.5 1.1-1.5 2.4m0 3h.01',
  check: 'm5 12 4 4 10-10',
  inbox: 'M4 13l2-7h12l2 7v5H4z M4 13h5l1 2h4l1-2h5',
  chevron: 'm9 6 6 6-6 6',
  back: 'm14 6-6 6 6 6',
} as const

function Icon({ name }: { name: keyof typeof iconPaths }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={iconPaths[name]} /></svg>
}

function Pill({ tone, children }: { tone: string; children: ReactNode }) {
  return <span className="fleet-pill" data-tone={tone}>{children}</span>
}

function ErrorBanner({ t, onRetry }: { t: T; onRetry: () => void }) {
  return <div className="fleet-error-banner" role="alert">
    <span>{t('loadError')}</span>
    <button type="button" onClick={onRetry}>{t('retry')}</button>
  </div>
}

function EmptyState({ icon, title, hint, children }: { icon: 'inbox' | 'agents'; title: string; hint?: string; children?: ReactNode }) {
  return <div className="fleet-empty">
    {icon === 'agents' ? <span className="fleet-empty-agents" aria-hidden="true">
      {executorKinds.map((kind) => <AgentLogo key={kind} kind={kind} empty />)}
    </span> : <span className="fleet-empty-icon"><Icon name={icon} /></span>}
    <strong>{title}</strong>
    {hint && <p>{hint}</p>}
    {children}
  </div>
}

function DispatchHelp({ t }: { t: T }) {
  return <details className="fleet-usage-notes">
    <summary>{t('dispatchHelp')}</summary>
    <p>{t('dispatchSteps')}</p>
  </details>
}

function FirstTicket({ t, health, onSettings }: { t: T; health?: FleetHealth; onSettings: () => void }) {
  const [result, setResult] = useState<'copied' | 'exampleCopyFailed'>()
  const example = t('planExample')
  async function copyExample() {
    try {
      await navigator.clipboard.writeText(example)
      setResult('copied')
    } catch {
      setResult('exampleCopyFailed')
    }
  }
  return <div className="fleet-usage-notes fleet-wrap">
    <p>{t('planIntro')}</p>
    <p><code>{example}</code></p>
    <button type="button" onClick={() => void copyExample()}>{t('copyExample')}</button>
    <div role="status">{result && t(result)}</div>
    {health && <p>{executorKinds.map(kind => {
      const { reason, available } = health.executors[kind]
      if (kind === 'agy' && sandboxReason(t, reason)) return `Antigravity · ${sandboxReason(t, reason)}`
      return `${agentLogos[kind].name} · ${t(reason === 'disabled' ? 'executorDisabled' : available ? 'detected' : 'undetected')}`
    }).join(' / ')}</p>}
    <p>{t('checkGit')}</p>
    <p>{t('checkExecutor')}</p>
    <p>{t('checkPath')}</p>
    <button type="button" onClick={onSettings}>{t('openSettings')}</button>
  </div>
}

function useSavedNotice() {
  const [saved, setSaved] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return [saved, () => {
    clearTimeout(timer.current)
    setSaved(true)
    timer.current = setTimeout(() => setSaved(false), 2_000)
  }] as const
}

function time(at: number) {
  const date = new Date(at)
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
}

function promptMetadataLabel(t: T, metadata: {
  promptVersion?: string | null; promptFragments?: string[] | null; packageVersion?: string | null
}): string {
  const details = [t('promptVersion', { version: metadata.promptVersion ?? t('unknownVersion') })]
  if (metadata.promptFragments?.length) details.push(metadata.promptFragments.join(', '))
  if (metadata.packageVersion) details.push(t('packageVersion', { version: metadata.packageVersion }))
  return details.join(' · ')
}

function executionConfigLabel(t: T, config: Partial<ExecutionConfig>): string {
  return executionConfigFields(config).map(({ key, value, source }) =>
    `${t(key)} ${value ?? t('modelDefault')}（${t(source === 'panel' ? 'panelSource' : source === 'session' ? 'sessionSource' : source)}）`).join(' · ')
}

function traceMetadata(event: TraceEvent, t: T): string {
  const details: string[] = [agentLogos[event.kind].name]
  if (event.attempt) details.push(t('attempt', { count: String(event.attempt) }))
  if (event.event === 'launch') details.push(promptMetadataLabel(t, event))
  if (event.event === 'warning') details.push(statusLabel(event.message, t))
  if (event.event === 'launch' || event.event === 'warning' || event.event === 'model_reported') {
    const config = executionConfigLabel(t, event)
    if (config) details.push(config)
  }
  if (event.event === 'retry' && 'delayMs' in event) details.push(statusLabel(event.code, t), t('retryDelay', { seconds: String(event.delayMs / 1_000) }))
  if (event.event === 'error') details.push(statusLabel(event.code, t), reportRunLabel(t, event))
  else if ('generation' in event) details.push(t('generation', { generation: String(event.generation) }))
  if (event.event === 'fallback' || event.event === 'fallback_denied') details.push(`${agentLogos[event.from].name} → ${agentLogos[event.to].name}`, statusLabel(event.code, t))
  if (event.event === 'fallback' && event.message) details.push(statusLabel(event.message, t))
  if (event.event === 'fallback_denied') details.push(statusLabel(event.reason, t))
  if (event.event === 'stale_result') details.push(event.phase)
  if (event.event === 'resume_fallback') details.push(event.message)
  if (event.event === 'guard_violation') {
    details.push(event.rule)
    if (event.tool) details.push(event.tool)
  }
  if (event.event === 'progress') details.push(event.summary)
  if (event.event === 'tool') {
    if (event.name) details.push(event.name)
    if (event.status) details.push(statusLabel(event.status, t))
  }
  if (event.event === 'finished' || event.event === 'report') details.push(t(event.state))
  return details.join(' · ')
}

function useDispatchControl(revision: number, onChange: () => void) {
  const { data, error, replaceData } = usePolling<ControlView>(controlApi, revision)
  const [draft, setDraft] = useState<LimitDraft>({})
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<'pause' | 'limits' | 'invalidLimits'>()
  const [saved, showSaved] = useSavedNotice()
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])

  async function save(update: FleetControlUpdate, clearDraft = false) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setSaving(true)
    setSaveError(undefined)
    try {
      const result = await request<ControlView>(controlApi, controller.signal, 'POST', update)
      if (!controller.signal.aborted) {
        replaceData(result)
        if (clearDraft) {
          setDraft({})
          showSaved()
        }
        onChange()
      }
    } catch {
      if (!controller.signal.aborted) setSaveError(clearDraft ? 'limits' : 'pause')
    } finally {
      pending.current = undefined
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  return { data, error, draft, setDraft, saving, saveError, setSaveError, saved, save }
}

function SavedNotice({ saved, t }: { saved: boolean; t: T }) {
  return <span className="fleet-saved" data-saved={saved} aria-live="polite">
    {saved && <span className="fleet-visually-hidden">{t('saved')}</span>}
    <span className="fleet-saved-visual" aria-hidden="true"><Icon name="check" />{t('saved')}</span>
  </span>
}

function DispatchLoad({ t, data: { load, pressure, limits } }: { t: T; data: ControlView }) {
  if (!pressure) return null
  const { reasons, backoff, remaining, circuit } = pressure
  const queue = [
    [t('queuePaused'), reasons.paused], [t('queueGlobal'), reasons.global],
    ...executorKinds.map(kind => [t('queuePool', { kind: agentLogos[kind].name }), reasons[kind]]), [t('queueDispatch'), reasons.dispatch],
  ]
  return <div className="fleet-wrap">
    <p>{t('slots', { used: load.active, limit: limits.maxConcurrent, free: remaining })}
      {' · '}{executorKinds.map(kind => `${agentLogos[kind].name} ${load.byKind[kind]}/${limits.pools[kind]}`).join(' · ')}</p>
    <p>{t('queueCounts', { queued: load.queued, backoff: backoff.reduce((sum, item) => sum + item.count, 0) })}
      {queue.filter(([, count]) => count).map(([label, count]) => ` · ${label} ×${count}`)}
      {backoff.map(({ code, count }) => ` · ${t('transient')} ${statusLabel(code, t)} ×${count}`)}</p>
    {executorKinds.map(kind => circuit[kind].open && <p key={kind}>{agentLogos[kind].name} · {t('healthCircuitUntil', {
      until: new Date(circuit[kind].until!).toLocaleString(),
    })}</p>)}
    <p className="fleet-muted">{t('limitsHint')}</p>
    <p className="fleet-muted">{t('repoLimitHint')}</p>
    <p className="fleet-muted">{t('backoffHint')}</p>
  </div>
}

type HostTeamResult = Awaited<ReturnType<FleetRuntime['hostTeams']>>

function TeamDetail({ path, revision, t, onChange }: { path: string; revision: number; t: T; onChange: () => void }) {
  const { data, error } = usePolling<Extract<HostTeamResult, { tasks: unknown }>>(path, revision)
  const [action, setAction] = useState<'confirm' | 'pending' | 'failed'>()
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => pending.current?.abort(), [])

  async function cancelTeam() {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setAction('pending')
    try {
      await request(path + '/cancel', controller.signal, 'POST', { reason: 'Cancelled from Fleet panel' })
      if (!controller.signal.aborted) setAction(undefined)
    } catch {
      if (!controller.signal.aborted) setAction('failed')
    } finally {
      pending.current = undefined
      if (!controller.signal.aborted) onChange()
    }
  }

  if (error || !data) return <p>{t(error ? 'teamError' : 'loading')}</p>
  return <div className="fleet-team-detail">
    <p>{data.repo} · {data.state}</p>
    <p>{t('teamBudget')} · {data.knownTokens ?? '—'} tokens / {data.totalBudgetTokens ?? t('teamUnlimited')}</p>
    {data.tasks.map(task => {
      const lastAttempt = task.attempts.at(-1)
      const responsibility = task.nextResponsible === 'host' ? t('teamResponsibilityHost')
        : task.nextResponsible === 'scheduler' ? t('teamResponsibilityScheduler')
          : task.nextResponsible === 'executor' ? t('teamResponsibilityExecutor')
            : task.nextResponsible === 'gate0' ? t('teamResponsibilityGate0')
              : task.nextResponsible === 'verifier' ? t('teamResponsibilityVerifier')
                : task.nextResponsible === 'dependency' ? t('teamResponsibilityDependency') : t('teamResponsibilityNone')
      const states = new Map(data.tasks.map(item => [item.taskKey, item.state]))
      return <div key={task.taskKey}>
        <strong>{task.taskKey}</strong> · {task.title} · {task.state}
        {task.budgetTokens !== undefined && <> · {task.budgetTokens === null ? t('teamUnlimited') : `${task.budgetTokens} tokens`}</>}
        {task.frozenReason && <span className="fleet-error"> · {t('teamFrozen')} · {task.frozenReason}</span>}
        {!!task.dependsOn?.length && <div className="fleet-muted">{t('teamDependencies')}: {task.dependsOn.map(key => `${key}=[${states.get(key) ?? '?'}]`).join(', ')}</div>}
        <div className="fleet-muted">{t('teamNextResponsible')}: {responsibility}{task.waitReason && ` · ${t('teamWaitReason')}: ${task.waitReason}`}</div>
        {lastAttempt
          ? <div className="fleet-muted">{t('teamLatestRun')}: {lastAttempt.runId ?? '—'} · {lastAttempt.state}{lastAttempt.generation !== null ? ` · gen ${lastAttempt.generation}` : ''}{lastAttempt.reportId ? ` · report ${lastAttempt.reportId}` : ''}</div>
          : <div className="fleet-muted">{t('teamNoRun')}</div>}
        <div className="fleet-muted">{t('teamEvidenceState')}: {task.evidenceDigest ? task.evidenceDigest.slice(0, 12) : '—'}{task.verificationLevel ? ` · ${task.verificationLevel}` : ''}{task.reviewVerdict ? ` · ${task.reviewVerdict}` : ''}{lastAttempt?.gate0Passed !== undefined ? ` · Gate 0 ${lastAttempt.gate0Passed ? '✓' : '✗'}` : ''}{task.agyIsolationConfirmed !== null ? ` · Agy receipt ${task.agyIsolationConfirmed ? '✓' : '✗'}` : ''}</div>
        {task.productionReasons.length > 0 && <div className="fleet-muted">{t('teamEvidenceGaps')}: {task.productionReasons.join(', ')}</div>}
      </div>
    })}
    <p>{t('teamIntegration')} · {data.integration.status} {data.integration.reason}</p>
    <p>{t('teamProduction')} · {data.production.status}</p>
    <p className="fleet-muted">{data.production.reasons.join(', ')}</p>
    <p>{t('teamMetering')} · {data.metering.status}</p>
    <p className="fleet-muted">{data.metering.reasons.join(', ')}</p>
    {action === 'failed' && <p role="alert" className="fleet-error">{t('teamCancelError')}</p>}
    {data.endedAt === null && <div className="fleet-form-actions">
      {action === 'confirm' && <button type="button" onClick={() => setAction(undefined)}>{t('teamKeep')}</button>}
      <button type="button" className="fleet-danger-button" disabled={action === 'pending'}
        onClick={() => action === 'confirm' ? void cancelTeam() : setAction('confirm')}>
        {t(action === 'confirm' ? 'teamConfirm' : action === 'pending' ? 'cancelling' : 'teamCancel')}
      </button>
    </div>}
  </div>
}

function TeamPanel({ tab, team, revision, t, onChange }: {
  tab: PanelTab; team: ControlView['team']; revision: number; t: T; onChange: () => void
}) {
  const path = teamListPath(tab, team)
  const { data, error } = usePolling<Extract<HostTeamResult, { teams: unknown }>>(path, revision)
  const [selected, select] = useState<string>()
  if (!team) return null
  return <section className="fleet-settings-section">
    <h2>{t('teams')}</h2>
    {!team.available || error ? <p role="alert">{t('teamError')}</p> : !data?.teams.length
      ? <p>{t(data ? 'noTeams' : 'loading')}</p>
      : data.teams.map(row => <div key={row.teamId} className="fleet-team-row">
        <button type="button" aria-expanded={selected === row.teamId}
          onClick={() => select(selected === row.teamId ? undefined : row.teamId)}>
          {row.teamId} · {row.state} · {row.succeeded}/{row.total}
          {!!row.frozen && <> · {t('teamFrozen')} {row.frozen}</>}
        </button>
        {selected === row.teamId && <TeamDetail path={path + '/' + encodeURIComponent(row.teamId)}
          revision={revision} t={t} onChange={onChange} />}
      </div>)}
  </section>
}

function DispatchSettings({ t, control }: { t: T; control: ReturnType<typeof useDispatchControl> }) {
  const { data, error, draft, setDraft, saving, saveError, setSaveError, saved, save } = control
  const paused = data?.paused
  const pauseLabel = t(paused ? 'resumeDispatch' : 'pauseDispatch')
  return <section className="fleet-settings-section">
    <h2>{t('dispatchControl')}</h2>
    <p className="fleet-muted">{t('settingsIntro')}</p>
    {data && <DispatchLoad t={t} data={data} />}
    {error && <p className="fleet-error" role="alert">{t('controlLoadError')}</p>}
    {!data && !error && <p role="status">{t('loading')}</p>}
    {saveError === 'pause' && <p className="fleet-error" role="alert">{t('controlSaveError')}</p>}
    {data && <form noValidate onSubmit={(event) => {
      event.preventDefault()
      const update = parseLimitDraft(draft)
      if (!update) setSaveError('invalidLimits')
      else void save(update, true)
    }}>
      <div className="fleet-fields">
        {limitFields.map((field) => <label key={field} className="fleet-field">
          {field === 'maxConcurrent' ? t('maxConcurrent') : agentLogos[field].name}
          <input type="number" min={1} step={1} disabled={saving}
            value={draft[field] ?? (field === 'maxConcurrent' ? data.limits.maxConcurrent : data.limits.pools[field])}
            onChange={(event) => {
              setDraft({ ...draft, [field]: event.currentTarget.value })
              setSaveError(undefined)
            }} />
        </label>)}
      </div>
      {saveError && saveError !== 'pause' && <p className="fleet-error" role="alert">
        {t(saveError === 'limits' ? 'controlSaveError' : 'invalidLimits')}
      </p>}
      <div className="fleet-form-actions">
        <button className="fleet-primary" type="submit" disabled={saving || !Object.keys(draft).length}>{t('applyLimits')}</button>
        <button type="button" className="fleet-pause" data-paused={paused || undefined}
          disabled={saving} onClick={() => void save({ paused: !paused })}>
          <Icon name={paused ? 'play' : 'pause'} />{pauseLabel}
          {paused && <span className="fleet-contrast-label">{t('queuePaused')}</span>}
        </button>
        <SavedNotice saved={saved} t={t} />
      </div>
    </form>}
  </section>
}

function actorLabel(actor: string) {
  return Object.hasOwn(agentLogos, actor) ? agentLogos[actor as AgentKind].name : actor
}

function executorLabel({ kind, fallbackFrom }: Pick<TicketRow, 'kind' | 'fallbackFrom'>) {
  return fallbackFrom ? `${agentLogos[kind].name} ← ${agentLogos[fallbackFrom].name}` : agentLogos[kind].name
}

function modelEffortText(t: T, config: { model?: string | null; effort?: string | null }) {
  return modelEffortLabel(config) ?? t('modelDefault')
}

function reportRunLabel(t: T, { generation, runId }: { generation: number | null; runId: string | null }): string {
  return t('reportRun', { generation: generation == null ? t('unknownVersion') : String(generation), runId: runId ?? t('unknownVersion') })
}

function reviewLabel(review: ReviewSummary | null, t: T) {
  if (!review) return t('unreviewed')
  if (review.degraded) return t('debugPass')
  if (review.verdict === 'passed' && !review.productionAccepted) return t('legacyPass')
  return t(review.verdict)
}

function ReviewCard({ data: { review, ticket }, t }: { data: TicketDetailData; t: T }) {
  const current = review?.generation === ticket.generation
  return <section className="fleet-review fleet-report-section">
    <h3>{t('review')} · {reviewLabel(current ? review : null, t)}</h3>
    {review && <>
      <p className="fleet-muted">{t('reviewedGeneration', { generation: String(review.generation) })}
        {!current && ` · ${reviewLabel(review, t)}`}
        {review.verdict === 'changes_requested' && <> <Pill tone="warning">{t('needsFix')}</Pill></>}
      </p>
      <p className="fleet-wrap">{review.summary}</p>
      {!!review.findings.length && <ol>
        {orderedFindings(review.findings).map(({ severity, file, line, message, evidence }, index) => <li key={index}>
          <strong>{t(severity)}</strong> {file && <code>{file}</code>}{line && `:${line}`}
          <p className="fleet-wrap">{message}</p>
          {evidence && <code className="fleet-wrap fleet-muted">{evidence}</code>}
        </li>)}
      </ol>}
    </>}
  </section>
}

function ReportCard({ report, t, historical }: { report: TicketDetailData['report']; t: T; historical?: boolean }) {
  const [copyResult, setCopyResult] = useState<'copied' | 'copyError'>()

  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path)
      setCopyResult('copied')
    } catch {
      setCopyResult('copyError')
    }
  }

  return <section className="fleet-report">
    <div className="fleet-report-summary">
      <h3>{t('report')}</h3>
      {report ? <>
        <p className="fleet-muted fleet-wrap">{reportRunLabel(t, report)}</p>
        {historical && <p className="fleet-wrap">{report.summary}</p>}
      </> : <p className="fleet-muted">{t('noReport')}</p>}
    </div>
    {report && <>
      {report.plan && <PlanDetails plan={report.plan} t={t} />}
      {!!report.tests?.length && <section className="fleet-report-section">
        <h4>{t('tests')}</h4>
        <table>
          <thead><tr><th scope="col">{t('command')}</th><th scope="col">{t('exitCode')}</th></tr></thead>
          <tbody>{report.tests.map(({ command, exitCode }, index) => <tr key={index}>
            <td><code className="fleet-wrap">{command}</code></td>
            <td><Pill tone={exitCode === 0 ? 'positive' : 'danger'}>{exitCode}</Pill></td>
          </tr>)}</tbody>
        </table>
      </section>}
      {!!report.artifacts?.length && <section className="fleet-report-section">
        <h4>{t('artifacts')}</h4>
        <ul className="fleet-artifacts">
          {report.artifacts.map(({ path, kind, diff }, index) => {
            const url = URL.canParse(path) ? new URL(path) : undefined
            return <li key={index}>
              <span className="fleet-tag">{kind}</span>
              {url && (url.protocol === 'https:' || url.protocol === 'http:')
                ? <a href={url.href} target="_blank" rel="noreferrer">{path}</a>
                : <><code>{path}</code><button type="button" onClick={() => void copyPath(path)}>{t('copyPath')}</button></>}
              {diff && Object.values(diff).some(Boolean) && <details className="fleet-diff">
                <summary><Icon name="chevron" />{t('diffSummary')}</summary>
                {(['commits', 'staged', 'unstaged', 'untracked'] as const).map(section => diff[section] &&
                  <pre className="fleet-wrap" key={section}>{t(section)}{'\n'}{diff[section]}</pre>)}
              </details>}
            </li>
          })}
        </ul>
        <div className={copyResult === 'copyError' ? 'fleet-error' : 'fleet-muted'} aria-live="polite">
          {copyResult && t(copyResult)}
        </div>
      </section>}
      {historical && report.next && <section className="fleet-report-section"><h4>{t('next')}</h4><p className="fleet-wrap">{report.next}</p></section>}
      <details className="fleet-raw-report">
        <summary><Icon name="chevron" />{t('reportJson')}</summary>
        <pre className="fleet-wrap">{JSON.stringify(report, null, 2)}</pre>
      </details>
    </>}
  </section>
}

function Events({ title, count, t, children }: { title: string; count: number; t: T; children: ReactNode }) {
  return <details className="fleet-events">
    <summary><Icon name="chevron" />{title}<span className="fleet-count">{count}</span></summary>
    {count ? <ul>{children}</ul> : <p className="fleet-muted">{t('noEvents')}</p>}
  </details>
}

type QueuedNotice = { generation: number; continuation: boolean }

const deliveryLabels = {
  pending: 'deliveryPending', sending: 'deliverySending', delivered: 'deliveryDelivered', dropped: 'deliveryDropped',
} as const

function AnswerCard({ attention, answer, saving, actionError, onEdit, onSubmit, t }: {
  attention: PendingAttention; answer: string; saving: boolean; actionError?: string
  onEdit: (answer: string) => void; onSubmit: () => void; t: T
}) {
  const field = useRef<HTMLTextAreaElement>(null)
  const hint = useId()
  return <form className="fleet-question" data-tone="warning" onSubmit={(event) => {
    event.preventDefault()
    onSubmit()
  }}>
    <div className="fleet-question-heading">
      <span className="fleet-question-icon"><Icon name="question" /></span>
      <p className="fleet-wrap">{attention.question}</p>
    </div>
    {!!attention.options?.length && <ul>{attention.options.map((option, index) => <li key={index}>
      <button type="button" disabled={saving} onClick={() => {
        onEdit(option)
        field.current?.focus()
      }}>{option}</button>
    </li>)}</ul>}
    <label className="fleet-field">
      {t('answerLabel')}
      <textarea ref={field} aria-describedby={hint} rows={3} value={answer} disabled={saving}
        onChange={(event) => onEdit(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (shouldSubmitAnswer(event.nativeEvent)) {
            event.preventDefault()
            onSubmit()
          }
        }} />
    </label>
    <p id={hint} className="fleet-muted">{!!attention.options?.length && t('optionHint') + ' '}{t('answerHint')}</p>
    <div className="fleet-error" aria-live="polite">{actionError}</div>
    <div className="fleet-form-actions">
      <button className="fleet-primary" type="submit" disabled={saving || !answer.trim()}>{t('answerAction')}</button>
    </div>
  </form>
}

function SandboxQuery({ t, path, launch }: { t: T; path: string; launch: boolean }) {
  // Both queries run the deployment preflight. Refresh on demand instead of repeatedly spawning probes.
  const { data, error, refresh } = usePolling<SandboxPolicyReport>(path, 0, 0)
  return <>
    <SandboxReport t={t} data={data} error={error} launch={launch} />
    <button type="button" onClick={() => void refresh()}>{t('refresh')}</button>
  </>
}

function PermissionSummary({ t, data }: { t: T; data: TicketDetailData }) {
  const { ticket, permissions } = data
  const [selected, setSelected] = useState<number>()
  const generation = selected ?? ticket.generation
  const run = permissions.find(entry => entry.generation === generation)
  const snapshot = run?.snapshot
  const verdict = run?.verdict
  const scope = snapshot?.writeScope ?? (generation === ticket.generation ? ticket.writeScope : undefined)
  const roots = snapshot?.temporaryRoots
  const mode = snapshot?.codexMode
  const modeLabels = { 'auto-review': 'autoReview', explicit: 'explicitSandbox', resume: 'resumeSandbox' } as const
  return <section className="fleet-report">
    <div className="fleet-report-summary fleet-wrap">
      <h3>{t('permissions')}</h3>
      <label className="fleet-field">{t('runGeneration')}
        <select value={generation} onChange={event => {
          const value = Number(event.currentTarget.value)
          setSelected(value === ticket.generation ? undefined : value)
        }}>
          {[...new Set([ticket.generation, ...permissions.map(entry => entry.generation)])].map(value =>
            <option key={value} value={value}>{t('generation', { generation: String(value) })}</option>)}
        </select>
      </label>
      <p>{agentLogos[run?.kind ?? ticket.kind].name} · {t('scope')} · {scope ? t(scope === 'read-only' ? 'readOnly' : 'writable') : t('noExecutionConfig')}</p>
      <p>{t('sandbox')} · {snapshot?.sandbox === 'tool-policy' ? t(run?.kind === 'agy' ? 'agyTools' : 'toolPolicy') : snapshot?.sandbox ?? t('noExecutionConfig')}
        {mode && ` · Codex ${t(modeLabels[mode])}`}</p>
      <p>{t('tempRoots')} · {roots === null ? t('executorManaged') : roots ? roots.join(' · ') || t('noWrites') : t('noExecutionConfig')}</p>
      <p>{t('delegateRevision')} · {ticket.policyRevision ?? t('unknownRevision')}
        {' · '}{t('judgeRevision')} · {snapshot?.judgeRevision ?? t('unknownRevision')}</p>
      <p>{t('latestVerdict')} · {verdict ? <>
        {verdict.tier} · {verdict.tool} · <strong>{t(verdict.decision)}</strong>
        {verdict.revision != null && ` · ${t('revision', { revision: String(verdict.revision) })}`}
        {verdict.tier === 'L0' && ` · ${t(verdict.decision === 'allow' ? 'ruleAllowed' : 'ruleDenied')}`}
        {' · '}{verdict.reason === 'stale_verdict' ? t('staleVerdict') : verdict.reason}
      </> : t(mode || run?.kind === 'grok' ? 'nativeSandboxVerdict' : 'noVerdict')}</p>
    </div>
    <SandboxDetails t={t} run={sandboxRun(data, generation)}>
      {(path, launch) => <SandboxQuery t={t} path={path} launch={launch} />}
    </SandboxDetails>
  </section>
}

function TicketDetail({ row, t, onChange, revision }: {
  row: TicketRow; t: T; onChange: (notice?: QueuedNotice, keepDetail?: boolean) => void; revision: number
}) {
  const path = `${api}/${encodeURIComponent(row.id)}`
  const { data, error, refresh } = usePolling<TicketDetailData>(path, revision)
  const [saving, setSaving] = useState<TicketAction>()
  const [feedback, setFeedback] = useState<{ action: TicketAction; text: string; error?: boolean }>()
  const [draft, setDraft] = useState<{ attentionId: string; answer: string }>()
  const [inputDraft, setInputDraft] = useState<{ generation: number; text: string }>()
  const [continuedGeneration, setContinuedGeneration] = useState<number>()
  const lastAnswer = useRef<AnswerRequest | undefined>(undefined)
  const lastContinuation = useRef<{ action: 'retry' | 'input'; generation: number; requestId: string; text?: string } | undefined>(undefined)
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])

  async function mutate(action: TicketAction, body?: TicketActionBody) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setSaving(action)
    setFeedback(undefined)
    const continuation = action === 'retry' || action === 'input'
    try {
      const result = await request<{
        generation?: number; cancelled?: boolean; acknowledged?: boolean; state?: string; probe?: 'alive' | 'gone' | 'unknown'
      }>(`${path}/${action}`, controller.signal, 'POST', body)
      if (!controller.signal.aborted) {
        const outcome = ticketOutcome(action, result)
        if (outcome) {
          const reason = result.probe === 'alive' ? t('previousAlive') : result.probe === 'unknown' ? t('previousUnknown') : undefined
          setFeedback({ action, text: [reason, t(outcome)].filter(Boolean).join(' ') })
        }
        if (action === 'answer') setDraft(undefined)
        if (continuation) {
          setInputDraft(undefined)
          setContinuedGeneration(result.generation)
        }
        onChange(result.generation === undefined ? undefined : { generation: result.generation, continuation }, !!outcome)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const http = error instanceof FleetHttpError ? error : undefined
        const hint = ticketError(action, http?.status, http?.code)
        const detail = !http ? t('network_error') : http.reason && statusLabel(http.reason, t)
        setFeedback({ action, error: true, text: detail && detail !== t(hint) ? `${detail} · ${t(hint)}` : t(hint) })
        if (http?.status === 409 || http?.code === 'recheck_enqueue_failed') onChange(undefined, true)
      }
    } finally {
      pending.current = undefined
      if (!controller.signal.aborted) setSaving(undefined)
    }
  }

  function submitAnswer() {
    if (pending.current || disabled || !attention || !answer.trim()) return
    const previous = lastAnswer.current
    const requestId = previous?.attentionId === attention.attentionId && previous.answer === answer
      ? previous.requestId : crypto.randomUUID()
    const body = { attentionId: attention.attentionId, requestId, answer }
    lastAnswer.current = body
    void mutate('answer', body)
  }

  function submitContinuation(action: 'retry' | 'input', text?: string) {
    if (pending.current || continuationDisabled || !data) return
    if (action === 'input' && (!text?.trim() || text.length > maxInputLength)) return
    const { generation } = data.ticket
    const previous = lastContinuation.current
    const requestId = previous?.action === action && previous.generation === generation && previous.text === text
      ? previous.requestId : crypto.randomUUID()
    lastContinuation.current = { action, generation, requestId, text }
    void mutate(action, { ...expectedRun, requestId, text })
  }

  const current = data?.ticket ?? row
  const expectedRun = { expectedGeneration: current.generation, expectedRunId: current.currentRunId ?? null }
  const latestState = current.state
  const attention = latestState === 'blocked' ? data?.attention : undefined
  const stage = latestState === 'failed' ? current.acknowledged ? null : 'failedUnreviewed'
    : data && latestState === 'blocked' ? attention ? 'attention' : 'blockedLegacy'
    : latestState === row.state ? row.stage : null
  const acknowledgeLabel = t(current.acknowledged ? 'restoreFailure' : 'ignoreFailure')
  const answer = draft && draft.attentionId === attention?.attentionId ? draft.answer : ''
  const action = data?.action
  const disabled = !!saving || !!action?.disabledReason
  const reportIdToRead = latestState === 'ready' && stage === 'readyUnreviewed' ? data?.reportId : undefined
  const input = inputDraft && inputDraft.generation === data?.ticket.generation ? inputDraft.text : ''
  const continuationDisabled = disabled || (continuedGeneration !== undefined && (data?.ticket.generation ?? -1) < continuedGeneration)

  const delivery = data?.delivery
  const historical = data && historicalReport(current, data.report)
  const summary = historical ? undefined : data?.report?.summary
  const stopReason = delivery?.lastError === 'withdrawn' ? 'deliveryWithdrawn'
    : delivery?.lastError === 'session/worker' ? 'deliveryWorker'
    : delivery?.lastError === 'session/deleted' || delivery?.lastError === 'session/not-found' ? 'deliverySessionGone'
    : 'deliveryExhausted'
  const message = feedback && <p className={feedback.error ? 'fleet-error fleet-wrap' : 'fleet-wrap'} role="status">{feedback.text}</p>
  const answerFeedback = attention && feedback?.action === 'answer'
  const deliveryFeedback = delivery && feedback?.action === 'redeliver'

  async function copySummary(summary: string) {
    setFeedback(undefined)
    try {
      await navigator.clipboard.writeText(summary)
      setFeedback({ action: 'redeliver', text: t('copied') })
    } catch {
      setFeedback({ action: 'redeliver', error: true, text: t('copySummaryError') })
    }
  }

  return <div className="fleet-detail-body">
    <header className="fleet-detail-header">
      <div className="fleet-detail-identity">
        <AgentLogo kind={data?.ticket.kind ?? row.kind} detail />
        <div className="fleet-detail-title">
          <h2>{data?.ticket.title ?? row.title}</h2>
          <div className="fleet-meta">
            {data?.teamId && <span>{t('teamId')} · {data.teamId}</span>}
            {stage && <Pill tone={stageTones[stage]}>{t(stage)}</Pill>}
            {current.acknowledged && <Pill tone="neutral">{t('ignored')}</Pill>}
            <Pill tone={stateTones[latestState]}>{t(latestState)}</Pill>
            <span className="fleet-executor fleet-model-tag" title={executorLabel(data?.ticket ?? row)}>
              {modelEffortText(t, {
                model: data?.executionConfig?.model ?? row.model,
                effort: data?.executionConfig?.effort ?? row.effort,
              })}
            </span>
          </div>
        </div>
      </div>
      {action?.kind === 'cancel' && <button className="fleet-danger-button" type="button"
        onClick={() => void mutate('cancel', { ...expectedRun, requestId: crypto.randomUUID() })} disabled={disabled}>
        {saving === 'cancel' ? t('cancelling') : t('cancel')}
      </button>}
      {reportIdToRead && <button type="button" disabled={!!saving} onClick={() => void mutate('read', { reportId: reportIdToRead })}>
        <Icon name="check" />{t('markRead')}
      </button>}
      {data && latestState === 'failed' && <button type="button" aria-label={acknowledgeLabel}
        aria-busy={saving === 'acknowledge'} disabled={!!saving}
        onClick={() => void mutate('acknowledge', { acknowledged: !current.acknowledged })}>
        {saving === 'acknowledge' ? t('loading') : acknowledgeLabel}
      </button>}
    </header>
    <div className="fleet-detail-content">
      {!answerFeedback && !deliveryFeedback && message}
      {action?.disabledReason && <p className="fleet-missing" data-tone="warning">{t(action.disabledReason)}</p>}
      {error && <ErrorBanner t={t} onRetry={() => void refresh()} />}
      {!data && !error && <p role="status">{t('loading')}</p>}
      {data && <>
        <div className="fleet-detail-context">
          <span>{t('generation', { generation: String(data.ticket.generation) })}</span>
          <span>{t('runTime')} {data.runElapsedMs == null ? '—' : elapsed(data.runElapsedMs)}</span>
          <span>{t('totalTime')} {elapsed(data.elapsedMs)}</span>
        </div>
        {(latestState === 'running' || latestState === 'queued') && <p className="fleet-wrap">
          {t('progress')} · {data.progressSummary || (latestState === 'queued' ? t('queued') : t('noProgress'))}
        </p>}
        {summary && <p className="fleet-wrap">{summary}</p>}
        {!historical && data.report?.next && <p className="fleet-wrap">{t('next')} · {data.report.next}</p>}
        {action?.kind === 'recheck' && <div className="fleet-form-actions">
          <button type="button" disabled={disabled} onClick={() => void mutate('recheck')}>
            {saving === 'recheck' ? t('rechecking') : t('recheck')}
          </button>
        </div>}
        {action?.kind === 'retry' && <div className="fleet-form-actions">
          <button className="fleet-primary" type="button" disabled={continuationDisabled} onClick={() => submitContinuation('retry')}>
            {saving === 'retry' ? t('continuing') : t('retry')}
          </button>
        </div>}
        {action?.kind === 'input' && <form className="fleet-follow-up" data-tone={latestState === 'waiting' ? 'warning' : 'neutral'}
          onSubmit={(event) => { event.preventDefault(); submitContinuation('input', input) }}>
          {latestState === 'waiting' && <p>{t('waitingInput')}</p>}
          <label className="fleet-field">
            {t('input')}
            <textarea rows={3} maxLength={maxInputLength} value={input} disabled={continuationDisabled}
              onChange={(event) => setInputDraft({ generation: data.ticket.generation, text: event.currentTarget.value })} />
          </label>
          <div className="fleet-form-actions">
            <button className="fleet-primary" type="submit" disabled={continuationDisabled || !input.trim()}>
              {saving === 'input' ? t('continuing') : t('appendInput')}
            </button>
          </div>
        </form>}
        {attention && <AnswerCard attention={attention} answer={answer} saving={disabled} actionError={answerFeedback ? feedback.text : undefined}
          onEdit={(text) => setDraft({ attentionId: attention.attentionId, answer: text })} onSubmit={submitAnswer} t={t} />}
        <div className="fleet-detail-context">
          <code>#{row.id.slice(0, 8)}</code>
          <span>{ticketModeLabel(data.ticket.mode, t)}</span>
          {data.ticket.branch && <span>{t('branch')} <code>{data.ticket.branch}</code></span>}
          <p className="fleet-execution-config">{t('executionConfig')} · {data.executionConfig
            ? executionConfigLabel(t, data.executionConfig) : t('noExecutionConfig')}</p>
          {data.promptVersion && <p className="fleet-prompt">{promptMetadataLabel(t, data)}</p>}
        </div>
        {data.ticket.kind === 'agy' && <p className="fleet-missing" data-tone="warning">{t('agyBoundary')}</p>}
        <ReviewCard data={data} t={t} />
        {!historical && data.report && <ReportCard report={data.report} t={t} />}
        {historical && data.report && <details className="fleet-events">
          <summary>{t('history')} · {reportRunLabel(t, data.report)}</summary>
          <ReportCard report={data.report} t={t} historical />
        </details>}
        {delivery && <section className="fleet-report">
          <div className="fleet-report-summary">
            <h3>{t('delivery')}</h3>
            <p>{t(deliveryLabels[delivery.state])} · {t('deliveryAttempts', { count: delivery.attempts })}</p>
            {delivery.generation != null && <p>{t('generation', { generation: String(delivery.generation) })}</p>}
            {delivery.state === 'pending' && <p>{t('deliveryNext')} · {time(delivery.nextAt)}</p>}
            {delivery.lastError && <p className="fleet-wrap">
              {delivery.state === 'dropped' ? `${t('deliveryReason')} · ${t(stopReason)}` : t('deliveryLastError')}
              {(delivery.state !== 'dropped' || stopReason === 'deliveryExhausted') && <> · {statusLabel(delivery.lastError, t)}</>}
            </p>}
            {delivery.canRetry ? <button type="button" disabled={!!saving}
              onClick={() => void mutate('redeliver', { runKey: delivery.runKey })}>{t('deliveryRetry')}</button>
              : delivery.state === 'dropped' && summary && <button type="button"
                disabled={!!saving} onClick={() => void copySummary(summary)}>{t('copySummary')}</button>}
            {deliveryFeedback && message}
          </div>
        </section>}
        <PermissionSummary t={t} data={data} />
        <Events title={t('audit')} count={data.audit.length} t={t}>
          {data.audit.map((entry, index) => <li key={`${entry.createdAt}-${data.audit.length - index}`} className="fleet-wrap">
            {time(entry.createdAt)} · {actorLabel(entry.actor)} · {statusLabel(entry.action, t)}{entry.revision === 'unknown' && ` · ${t('unknownRevision')}`}{entry.detail && ` · ${entry.detail}`}
          </li>)}
        </Events>
        <Events title={t('trace')} count={data.trace.length} t={t}>
          {data.trace.map((event, index) => <li key={`${event.at}-${data.trace.length - index}`} className="fleet-wrap">
            {time(event.at)} · <strong>{t(event.event)}</strong> · {traceMetadata(event, t)}
          </li>)}
        </Events>
      </>}
    </div>
  </div>
}

function TicketRows({ tickets = [], groups, selectedId, onSelect, batch, narrow, t }: {
  tickets?: readonly TicketRow[]; groups?: readonly { stage: TicketStage; tickets: readonly TicketRow[] }[]
  batch: { checked: ReadonlySet<string>; disabled: boolean; toggle: (id: string) => void }
  selectedId?: string; onSelect: (id: string | undefined, listbox: HTMLElement | null) => void; narrow: boolean; t: T
}) {
  const listId = useId()
  const [cursorId, setCursorId] = useState<string>()
  const rows = groups ? groups.flatMap((group) => group.tickets) : tickets

  const cursor = cursorId && !rows.some(row => row.id === cursorId) ? rows[0]?.id : cursorId
  const activeId = narrow ? selectedId ?? cursor : selectedId
  const listRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    return () => {
      if (document.activeElement === node) node.closest<HTMLElement>('.fleet-list')?.focus({ preventScroll: true })
    }
  }, [])

  function optionId(id: string) {
    return `${listId}-${id}`
  }

  function navigateList(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || !rows.length) return
    const current = rows.findIndex((row) => row.id === activeId)
    let next: TicketRow | undefined
    switch (event.key) {
      case 'ArrowDown': next = rows[Math.min(current + 1, rows.length - 1)]; break
      case 'ArrowUp': next = current < 0 ? rows.at(-1) : rows[Math.max(current - 1, 0)]; break
      case 'Home': next = rows[0]; break
      case 'End': next = rows.at(-1); break
      case 'Enter':
      case ' ': next = rows[current < 0 ? 0 : current]; break
      default: return
    }
    event.preventDefault()
    if (next) {
      setCursorId(next.id)
      if (!narrow || event.key === 'Enter' || event.key === ' ') onSelect(next.id, event.currentTarget)
      document.getElementById(optionId(next.id))?.scrollIntoView({ block: 'nearest' })
    }
  }

  function ticketOption(row: TicketRow) {
    const { id, title, state, stage, elapsedMs, runElapsedMs, summary } = row
    const next = stage === 'attention' ? t('answerAction') : state === 'failed' ? t('retry')
      : state === 'waiting' ? t('appendInput') : state === 'blocked' ? t('recheck') : undefined
    const description = [next, summary || (state === 'running' ? t('noProgress') : undefined)].filter(Boolean).join(' · ')
    const selected = selectedId === id
    const option = <div key={id} id={optionId(id)} role="option" aria-selected={selected} className="fleet-ticket"
      data-cursor={narrow && id === activeId || undefined}
      data-tone={stage ? stageTones[stage] : stateTones[state]} title={title} onClick={(event) => {
        const listbox = event.currentTarget.closest<HTMLElement>('[role="listbox"]')
        listbox?.focus({ preventScroll: true })
        setCursorId(id)
        onSelect(selected ? undefined : id, listbox)
      }}>
      <AgentLogo kind={row.kind} />
      <div className="fleet-ticket-top">
        <strong className="fleet-ellipsis">{title}</strong>
        {stage && <Pill tone={stageTones[stage]}>{t(stage)}</Pill>}
        {row.acknowledged && <Pill tone="neutral">{t('ignored')}</Pill>}
      </div>
      <div className="fleet-ticket-meta">
        {selected && <span className="fleet-contrast-label">{t('selected')}</span>}
        <span className="fleet-state fleet-pill" data-tone={stateTones[state]}>{t(state)}</span>
        <span className="fleet-executor fleet-model-tag" title={executorLabel(row)}>{modelEffortText(t, row)}</span>
        <span>#{id.slice(0, 8)}</span>
        <span>{t('runGeneration')} {row.generation}</span>
        <span className="fleet-elapsed">{t('runTime')} {runElapsedMs == null ? '—' : elapsed(runElapsedMs)}</span>
        <span className="fleet-elapsed">{t('totalTime')} {elapsed(elapsedMs)}</span>
      </div>
      <span className="fleet-ticket-summary fleet-wrap fleet-muted">{row.repo}</span>
      {(row.review || state === 'ready') && <span className="fleet-ticket-summary fleet-review-status">
        {row.review ? <>
          {t('reviewedGeneration', { generation: String(row.review.generation) })} · {reviewLabel(row.review, t)}
          {row.review.verdict === 'changes_requested' && <> <Pill tone="warning">{t('needsFix')}</Pill></>}
        </> : t('unreviewed')}
      </span>}
      {description && <span className="fleet-ticket-summary fleet-ellipsis" title={description}>{description}</span>}
    </div>
    return <div key={id} className="fleet-ticket-row" role="presentation">
      <label>
        <input type="checkbox" aria-label={t('checkTicket', { id: id.slice(0, 8) })}
          checked={batch.checked.has(id)} disabled={batch.disabled} onChange={() => batch.toggle(id)} />
      </label>
      {option}
    </div>
  }

  if (!rows.length) return null
  return <div ref={listRef} role="listbox" tabIndex={0} aria-label={t('tickets')}
    aria-activedescendant={rows.some(row => row.id === activeId) && activeId ? optionId(activeId) : undefined} onKeyDown={navigateList}>
    {groups ? groups.map(({ stage, tickets }) => <div key={stage} role="group" aria-label={t(stage)}>
      <div className="fleet-group-heading" aria-hidden="true">
        <span className="fleet-group-dot" data-tone={stageTones[stage]} />
        {t(stage)} <span className="fleet-count">{tickets.length}</span>
      </div>
      {tickets.map(ticketOption)}
    </div>) : rows.map(ticketOption)}
  </div>
}

function TicketListLoading({ t }: { t: T }) {
  return <div role="status" aria-label={t('loading')} className="fleet-skeletons">
    {[0, 1, 2].map((index) => <div className="fleet-skeleton" aria-hidden="true" key={index}><span /><span /></div>)}
  </div>
}

function TicketPagination({ total, offset, limit, onPage, t }: {
  total: number; offset: number; limit: number; onPage: (offset: number) => void; t: T
}) {
  const { page, pages } = pageBounds(offset, limit, total)
  return <footer className="fleet-pagination">
    <span>{t('pagination', { total: String(total), page: String(page), pages: String(pages) })}</span>
    <div>
      <button type="button" disabled={page === 1} onClick={() => onPage(offset - limit)}>{t('previousPage')}</button>
      <button type="button" disabled={page === pages} onClick={() => onPage(offset + limit)}>{t('nextPage')}</button>
    </div>
  </footer>
}

function QueueNotice({ notice, t }: { notice?: QueuedNotice; t: T }) {
  return <div className="fleet-answer-notice" aria-live="polite">
    {notice && <p><Icon name="check" />{t(notice.continuation ? 'continuationSaved' : 'answerSaved', { generation: String(notice.generation) })}</p>}
  </div>
}

function HealthNotice({ health, t, onFilter }: {
  health: FleetHealth; t: T; onFilter: (filters: ReturnType<typeof healthTicketFilters>) => void
}) {
  const issues = healthIssues(health)
  if (!issues.length) return null
  const labels = { not_found: 'healthMissing', timeout: 'healthTimeout', probe_failed: 'healthProbeFailed',
    session_controller_missing: 'healthNoSession' } as const
  return <section className="fleet-health-notice" aria-label={t('healthDegraded')}>
    {issues.map((issue) => {
      let label: string
      let title: string | undefined
      switch (issue.type) {
        case 'executor':
          label = issue.kind === 'agy' && sandboxReason(t, issue.reason)
            ? `Antigravity · ${sandboxReason(t, issue.reason)}`
            : t(labels[issue.reason as keyof typeof labels] ?? 'healthProbeFailed', { kind: agentLogos[issue.kind].name })
          break
        case 'circuit':
          label = t('healthCircuit', { kind: agentLogos[issue.kind].name })
          if (issue.until !== undefined) title = `${label} · ${t('healthCircuitUntil', { until: time(issue.until) })}`
          break
        case 'queue':
          label = t('healthQueue', { wait: elapsed(issue.wait) })
          break
        case 'failure':
          label = t('healthFailure', { title: issue.failure.title })
          if (issue.failure.summary) label += ` · ${issue.failure.summary}`
          break
        case 'delivery':
          label = [
            issue.dropped > 0 && t('healthDeliveryDropped', { count: issue.dropped }),
            issue.stuck > 0 && t('healthDeliveryStuck', { count: issue.stuck }),
          ].filter(Boolean).join(' · ')
          break
      }
      return <button key={'kind' in issue ? `${issue.type}-${issue.kind}` : issue.type} className="fleet-health-issue"
        type="button" title={title ?? label} onClick={() => onFilter(healthTicketFilters(issue))}>
        <span className="fleet-ellipsis">{label}</span>
      </button>
    })}
  </section>
}

function useTicketFocus(open: boolean, detailId?: string) {
  const list = useRef<HTMLElement>(null)
  const detail = useRef<HTMLElement>(null)
  const last = useRef<{ open: boolean; detailId?: string }>({ open: false })
  const back = useRef<HTMLButtonElement>(null)
  const previous = useRef<{ listbox: HTMLElement; scroll: { element: HTMLElement; top: number }[] } | undefined>(undefined)
  function rememberList(listbox: HTMLElement | null) {
    if (!listbox) return
    const scroll = [listbox, listbox.closest<HTMLElement>('.fleet-panel')]
      .flatMap(element => element ? [{ element, top: element.scrollTop }] : [])
    previous.current = { listbox, scroll }
  }

  useLayoutEffect(() => {
    const before = last.current
    last.current = { open, detailId }
    if (open) {
      if (detail.current?.querySelector(':focus') && detailId === before.detailId) return
      const panel = back.current?.closest<HTMLElement>('.fleet-panel')
      if (panel) panel.scrollTop = 0
      back.current?.focus({ preventScroll: true })
    } else if (detailId) {
      if (before.open && document.activeElement === document.body) detail.current?.focus()
    } else if (before.open || (before.detailId && document.activeElement === document.body)) {
      const saved = previous.current
      previous.current = undefined
      if (!list.current || list.current.closest('[hidden]')) return
      for (const { element, top } of saved?.scroll ?? []) element.scrollTop = top
      const target = list.current.querySelector<HTMLElement>('[role="listbox"]') ?? list.current
      target.focus({ preventScroll: target === saved?.listbox })
    }
  }, [open, detailId])

  return { back, rememberList, list, detail }
}

function Panel({ t, initialSession }: { t: T; initialSession?: string }) {
  const [sessionId, setSessionId] = useState(initialSession)
  const firstTab = initialSession ? 'tickets' : 'needs'
  const [revision, setRevision] = useState(0)
  const tabsId = useId()
  const [activeTab, setActiveTab] = useState<PanelTab>(firstTab)
  const [listTab, setListTab] = useState<'needs' | 'tickets'>(firstTab)
  const [filters, setFilters] = useState<TicketFilters>(() => initialSession ? clearedTicketFilters(initialTicketFilters) : initialTicketFilters)
  const [needsOffset, setNeedsOffset] = useState(0)
  const [search, setSearch] = useState('')
  const [composing, setComposing] = useState(false)
  const pendingView = listTab === 'needs'
  const query = ticketFiltersForTab(listTab, filters, needsOffset)
  const queryString = ticketQueryString(query, sessionId)
  const { data, error, refresh: refreshTickets } = usePolling<TicketList>(`${api}?${queryString}&includeRepos=true`, revision)
  const unfilteredNeeds = pendingView && filters.kind === 'all' && !filters.repo && !filters.q
  const { data: needs } = usePolling<Pick<TicketList, 'total'>>(unfilteredNeeds ? undefined : ticketCountPath(sessionId, true), revision)
  const needsCount = (unfilteredNeeds ? data : needs)?.total
  const [selected, setSelected] = useState<string>()
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchFeedback, setBatchFeedback] = useState<{ text: string; error?: boolean; read?: number }>()
  const batchRequest = useRef<AbortController | undefined>(undefined)
  const emptyState = ticketEmptyState(query, data?.repos, !!batchFeedback?.read)
  const [continuedRow, setContinuedRow] = useState<TicketRow>()
  const control = useDispatchControl(revision, refresh)
  const { data: health, refresh: refreshHealth } = usePolling<FleetHealth>(healthApi, 0, 30_000)
  const [queuedNotice, setQueuedNotice] = useState<QueuedNotice>()
  const { offset: queryOffset } = query
  const { offset } = pageBounds(queryOffset, filters.limit, data?.total ?? 0)

  useLayoutEffect(() => {
    setChecked(new Set())
    setBatchFeedback(undefined)
    setBatchBusy(false)
    // A completed write still refreshes the panel, but belongs to the old page.
    return () => { batchRequest.current = undefined }
  }, [activeTab, queryString, search])

  useLayoutEffect(() => {
    if (data) setChecked(current => pruneSelection(current, data.tickets.map(row => row.id)))
  }, [data])

  const applySearch = useCallback((value: string) => {
    const q = value.trim()
    setContinuedRow(undefined)
    if (q === filters.q) return
    setNeedsOffset(0)
    setFilters((current) => ({ ...current, q, offset: 0 }))
  }, [filters.q])

  useEffect(() => {
    if (composing || search.trim() === filters.q) return
    const timer = setTimeout(() => applySearch(search), 300)
    return () => clearTimeout(timer)
  }, [applySearch, composing, filters.q, search])

  useEffect(() => {
    if (!data) return
    if (offset !== queryOffset) {
      if (pendingView) setNeedsOffset(offset)
      else setFilters((current) => current === filters ? { ...current, offset } : current)
    }
    setSelected((id) => continuedRow?.id === id || data.tickets.some((ticket) => ticket.id === id) ? id : undefined)
  }, [continuedRow, data, filters, offset, pendingView, queryOffset])

  function selectTab(tab: PanelTab) {
    setActiveTab(tab)
    if (tab !== 'settings') {
      if (tab !== listTab) setContinuedRow(undefined)
      setListTab(tab)
    }
  }

  function changeFilters(update: Partial<Pick<TicketFilters, 'kind' | 'repo' | 'limit'> & { state: TicketFilterState }>) {
    setContinuedRow(undefined)
    if (update.state === undefined) setNeedsOffset(0)
    setFilters((current) => ({ ...current, ...update, offset: 0 }))
  }

  function clearFilters() {
    selectTab('tickets')
    setSearch('')
    setFilters(clearedTicketFilters)
    setNeedsOffset(0)
    setContinuedRow(undefined)
    setSelected(undefined)
  }

  function changePage(nextOffset: number) {
    setContinuedRow(undefined)
    if (pendingView) setNeedsOffset(nextOffset)
    else setFilters((current) => ({ ...current, offset: nextOffset }))
  }

  function applyHealthFilter({ tab, ...update }: ReturnType<typeof healthTicketFilters>) {
    selectTab(tab)
    setSessionId(undefined)
    setContinuedRow(undefined)
    setSelected(undefined)
    setSearch('')
    if (sessionId || filters.kind !== update.kind || filters.repo || filters.q !== update.q) setNeedsOffset(0)
    setFilters((current) => ({ ...current, repo: '', ...update }))
  }

  function refresh(notice?: QueuedNotice, keepDetail = false) {
    setQueuedNotice(notice)
    if (keepDetail || notice?.continuation || mobileDetail) setContinuedRow(selectedRow)
    if (keepDetail && filters.state === 'deliveryIssues') void refreshHealth()
    setRevision((value) => value + 1)
  }

  const tickets = data?.tickets ?? []
  const pageIds = tickets.map(row => row.id)
  const batchDisabled = batchBusy || composing || search.trim() !== filters.q

  function changeSelection(next: ReadonlySet<string>) {
    setChecked(next)
    setBatchFeedback(undefined)
  }

  async function markCheckedRead() {
    const body = batchReadBody(checked, pageIds)
    if (!body || batchDisabled || batchRequest.current) return
    const controller = new AbortController()
    batchRequest.current = controller
    setBatchBusy(true)
    setBatchFeedback(undefined)
    try {
      const { read, missing } = await request<ReturnType<FleetRuntime['markBatchRead']>>(batchReadApi, controller.signal, 'POST', body)
      setRevision(value => value + 1)
      if (batchRequest.current !== controller) return
      setChecked(new Set())
      const done = t('batchReadDone', { count: String(read) })
      setBatchFeedback({ read, text: missing.length ? `${done} · ${t('batchMissing', { count: String(missing.length) })}` : done })
    } catch (error) {
      if (batchRequest.current !== controller) return
      const text = error instanceof FleetHttpError ? t(ticketError('read', error.status, error.code)) : t('network_error')
      setBatchFeedback({ text, error: true })
    } finally {
      if (batchRequest.current === controller) {
        batchRequest.current = undefined
        setBatchBusy(false)
      }
    }
  }

  const groups = pendingView ? groupPendingTickets(tickets) : undefined
  const listedRow = tickets.find((row) => row.id === selected)
  const selectedRow = listedRow ?? (continuedRow?.id === selected ? continuedRow : undefined)
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const narrow = useNarrow(panel)
  const mobileDetail = narrow && activeTab !== 'settings' && !!selectedRow
  const { back, rememberList, list, detail } = useTicketFocus(mobileDetail, selectedRow?.id)

  const load = control.data?.load
  const paused = control.data?.paused
  const pauseLabel = t(paused ? 'resumeDispatch' : 'pauseDispatch')
  const inactiveListTab = pendingView ? 'tickets' : 'needs'
  const tabId = (tab: PanelTab) => `${tabsId}-tab-${tab}`
  const tabPanelId = (tab: PanelTab) => `${tabsId}-panel-${tab}`

  return <main className="fleet-panel" ref={setPanel} data-narrow={narrow || undefined} data-mobile-detail={mobileDetail || undefined}>
    <div className="fleet-shell">
      <div className="fleet-chrome">
        <header className="fleet-header">
          <div className="fleet-header-main">
            <div className="fleet-heading">
              {t('title') !== t('panel') && <p className="fleet-eyebrow">{t('panel')}</p>}
              <h1 className="fleet-ellipsis" title={t('title')}>{t('title')}</h1>
            </div>
            <div className="fleet-header-actions">
            {load && <div className="fleet-load" title={executorKinds.map((kind) => `${agentLogos[kind].name} ${load.byKind[kind]}`).join(' · ')}>
              <span>{t('running')} <b>{load.active}</b></span>
              <span>{t('queued')} <b>{load.queued}</b></span>
            </div>}
            {health && <span className="fleet-health-dot" data-tone={health.status === 'ok' ? 'positive' : 'warning'}
              role="img" aria-label={t(health.status === 'ok' ? 'healthOk' : 'healthDegraded')}
              title={t(health.status === 'ok' ? 'healthOk' : 'healthDegraded')} />}
            {health?.status === 'degraded' && <span className="fleet-contrast-label">{t('healthDegraded')}</span>}
            <button type="button" className="fleet-icon-button" aria-label={t('refresh')} title={t('refresh')} onClick={() => {
              refresh()
              void refreshHealth()
            }}>
              <Icon name="refresh" />
            </button>
            {paused !== undefined && <button type="button" className="fleet-icon-button fleet-pause" data-paused={paused || undefined}
              aria-label={pauseLabel} title={pauseLabel} disabled={control.saving} onClick={() => void control.save({ paused: !paused })}>
              <Icon name={paused ? 'play' : 'pause'} />
              {paused && <span className="fleet-contrast-label">{t('queuePaused')}</span>}
            </button>}
            </div>
          </div>
          <FleetSeaArt />
          <div className="fleet-tabs" data-tab={activeTab} role="tablist" aria-label={t('panel')}
            onKeyDown={(event) => {
              const next = adjacentPanelTab(activeTab, event.key, getComputedStyle(event.currentTarget).direction === 'rtl')
              if (!next) return
              event.preventDefault()
              selectTab(next)
              event.currentTarget.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus()
            }}>
            {panelTabs.map((tab) => <button key={tab} type="button" role="tab" data-tab={tab}
              id={tabId(tab)} aria-controls={tabPanelId(tab)} aria-selected={activeTab === tab}
              tabIndex={activeTab === tab ? 0 : -1} onClick={() => selectTab(tab)}>
              {t(tab)}
              {tab === 'needs' && needsCount !== undefined && <span className="fleet-count">{needsCount}</span>}
            </button>)}
          </div>
        </header>
        {control.error && activeTab !== 'settings' && <p className="fleet-error" role="alert">{t('controlLoadError')}</p>}
        {control.saveError === 'pause' && activeTab !== 'settings' && <p className="fleet-error" role="alert">{t('controlSaveError')}</p>}
        {health && <HealthNotice health={health} t={t} onFilter={applyHealthFilter} />}
      </div>
      <div id={tabPanelId(listTab)} className="fleet-tabpanel" role="tabpanel"
        aria-labelledby={tabId(listTab)} hidden={activeTab === 'settings'} tabIndex={0}>
        <form className="fleet-filters" role="search" onSubmit={(event) => {
          event.preventDefault()
          if (!composing) applySearch(search)
        }}>
          {sessionId && <div className="fleet-scope">
            <span className="fleet-ellipsis" title={sessionId}>{t('sessionScope', { session: sessionId })}</span>
            <button type="button" onClick={() => { setSessionId(undefined); clearFilters() }}>{t('allSessions')}</button>
          </div>}
          <label className="fleet-search">
            <Icon name="search" />
            <input type="search" aria-label={t('search')} placeholder={t('search')} maxLength={200} value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
              onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || composing || isComposing(event.nativeEvent)) return
                event.preventDefault()
                applySearch(event.currentTarget.value)
              }} />
          </label>
          <label className="fleet-select">
            <span>{t('filterKind')}</span>
            <select aria-label={t('filterKind')} value={filters.kind} onChange={(event) => changeFilters({ kind: event.currentTarget.value as TicketFilters['kind'] })}>
              <option value="all">{t('all')}</option>
              {executorKinds.map((kind) => <option key={kind} value={kind}>{agentLogos[kind].name}</option>)}
            </select>
          </label>
          <label className="fleet-select">
            <span>{t('filterRepo')}</span>
            <select aria-label={t('filterRepo')} title={filters.repo} value={filters.repo}
              onChange={(event) => changeFilters({ repo: event.currentTarget.value })}>
              <option value="">{t('all')}</option>
              {filters.repo && !data?.repos?.includes(filters.repo) && <option value={filters.repo}>{filters.repo}</option>}
              {data?.repos?.map(repo => <option key={repo} value={repo}>{repo}</option>)}
            </select>
          </label>
          <label className="fleet-select">
            <span>{t('pageSize')}</span>
            <select aria-label={t('pageSize')} value={filters.limit} onChange={(event) => changeFilters({ limit: Number(event.currentTarget.value) as TicketFilters['limit'] })}>
              {pageSizes.map((size) => <option key={size} value={size}>{size}</option>)}
            </select>
          </label>
          {!pendingView && <label className="fleet-select">
            <span>{t('filterState')}</span>
            <select aria-label={t('filterState')} value={filters.state}
              onChange={(event) => changeFilters({ state: event.currentTarget.value as TicketFilterState })}>
              {filterStates.map((state) => <option key={state} value={state}>{t(state)}</option>)}
            </select>
          </label>}
        </form>
        <QueueNotice notice={queuedNotice} t={t} />
        {!selectedRow && tickets.length > 0 && <p className="fleet-selection-hint">{t('selectTicket')}</p>}
        <div className="fleet-grid">
          <section ref={list} tabIndex={-1} className="fleet-list" aria-label={t('tickets')}>
            {error && <ErrorBanner t={t} onRetry={() => void refreshTickets()} />}
            {pageIds.length > 0 && <div className="fleet-batch" aria-busy={batchBusy}>
              <label>
                <input type="checkbox" checked={checked.size === pageIds.length} disabled={batchDisabled}
                  ref={node => { if (node) node.indeterminate = checked.size > 0 && checked.size < pageIds.length }}
                  onChange={() => changeSelection(togglePage(checked, pageIds))} />
                {t('checkPage')}
              </label>
              {checked.size > 0 && <>
                <span>{t('checkedCount', { count: String(checked.size) })}</span>
                <button type="button" className="fleet-primary" disabled={batchDisabled} onClick={markCheckedRead}>
                  {t(batchBusy ? 'loading' : 'markRead')}
                </button>
                <button type="button" disabled={batchDisabled} onClick={() => changeSelection(new Set())}>{t('clearSelection')}</button>
              </>}
            </div>}
            {batchFeedback && <p role={batchFeedback.error ? 'alert' : 'status'}
              className={batchFeedback.error ? 'fleet-error' : 'fleet-muted'}>{batchFeedback.text}</p>}
            {!data && !error && <TicketListLoading t={t} />}
            {data && data.total === 0 && !error && <EmptyState icon={emptyState === 'noTickets' ? 'agents' : 'inbox'}
              title={t(sessionId && emptyState === 'noTickets' ? 'sessionEmpty' : emptyState)} hint={emptyState === 'noTickets' ? undefined : t(emptyState === 'emptyAll' ? 'emptyFilterHelp' : 'emptyHelp')}>
              {emptyState === 'noTickets' ? <FirstTicket t={t} health={health} onSettings={() => selectTab('settings')} />
                : emptyState === 'emptyAll' && <button type="button" onClick={clearFilters}>{t('clearFilters')}</button>}
            </EmptyState>}
            <TicketRows tickets={tickets} groups={groups} selectedId={listedRow?.id} narrow={narrow}
              batch={{ checked, disabled: batchDisabled, toggle: id => changeSelection(toggleTicket(checked, id)) }}
              onSelect={(id, listbox) => {
                if (id) rememberList(listbox)
                setContinuedRow(narrow ? tickets.find(row => row.id === id) : undefined)
                setSelected(id)
              }} t={t} />
            {data && data.total > filters.limit && <TicketPagination total={data.total} offset={offset} limit={filters.limit} onPage={changePage} t={t} />}
          </section>
          {selectedRow && <section ref={detail} tabIndex={-1} className="fleet-detail" aria-label={t('detail')}>
            {mobileDetail && <button className="fleet-detail-back" ref={back} type="button"
              onClick={() => { setSelected(undefined); setContinuedRow(undefined) }}><Icon name="back" />{t('backToTickets')}</button>}
            <TicketDetail key={selectedRow.id} row={selectedRow} t={t} onChange={refresh} revision={revision} />
          </section>}
        </div>
      </div>
      <div id={tabPanelId(inactiveListTab)} role="tabpanel" aria-labelledby={tabId(inactiveListTab)} hidden />
      <div id={tabPanelId('settings')} className="fleet-tabpanel fleet-settings-page" role="tabpanel"
        aria-labelledby={tabId('settings')} hidden={activeTab !== 'settings'} tabIndex={0}>
        <TeamPanel tab={activeTab} team={control.data?.team} revision={revision} t={t} onChange={refresh} />
        <DispatchSettings t={t} control={control} />
        <GlobalModelDefaults t={t} />
        {activeTab === 'settings' && <section className="fleet-settings-section">
          <SandboxDetails t={t}>
            {(path, launch) => <SandboxQuery t={t} path={path} launch={launch} />}
          </SandboxDetails>
        </section>}
        <DispatchHelp t={t} />
      </div>
    </div>
  </main>
}

function ticketCountPath(sessionId?: string, needs = false) {
  const query = new URLSearchParams({ limit: '1' })
  if (sessionId) query.set('session', sessionId)
  if (needs) query.set('needs', 'true')
  return `${api}?${query}`
}

type ModelDraft = Record<AgentKind, { model: string; effort: string; recommended: boolean }>
type ModelPlaceholderData = ModelDefaultsView

function modelDefaultsPath(sessionId?: string) {
  return '/fleet/api/model-defaults' + (sessionId === undefined ? '' : '?session=' + encodeURIComponent(sessionId))
}

function draftFromModelOverrides(overrides?: ModelOverrides): ModelDraft {
  return {
    codex: { model: overrides?.codex?.model ?? '', effort: overrides?.codex?.effort ?? '', recommended: overrides?.codex?.recommended === true },
    grok: { model: overrides?.grok?.model ?? '', effort: overrides?.grok?.effort ?? '', recommended: overrides?.grok?.recommended === true },
    agy: { model: overrides?.agy?.model ?? '', effort: '', recommended: overrides?.agy?.recommended === true },
    ds: { model: overrides?.ds?.model ?? '', effort: overrides?.ds?.effort ?? '', recommended: overrides?.ds?.recommended === true },
  }
}

function modelOverridesFromDraft(draft: ModelDraft): ModelOverrides {
  const result: ModelOverrides = {}
  const codexModel = draft.codex.model.trim()
  const dsModel = draft.ds.model.trim()
  const grokModel = draft.grok.model.trim()
  const grokEffort = grokEfforts.find(value => value === draft.grok.effort)
  const agyModel = draft.agy.model.trim()
  const codexEffort = draft.codex.effort as ReasoningEffort | ''
  const dsEffort = draft.ds.effort as ReasoningEffort | ''
  if (draft.codex.recommended) result.codex = { recommended: true }
  else if (codexModel || codexEffort) result.codex = { ...(codexModel ? { model: codexModel } : {}), ...(codexEffort ? { effort: codexEffort } : {}) }
  if (draft.grok.recommended) result.grok = { recommended: true }
  else if (grokModel || grokEffort) result.grok = { ...(grokModel && { model: grokModel }), ...(grokEffort && { effort: grokEffort }) }
  if (draft.agy.recommended) result.agy = { recommended: true }
  else if (agyModel) result.agy = { model: agyModel }
  if (draft.ds.recommended) result.ds = { recommended: true }
  else if (dsModel || dsEffort) result.ds = { ...(dsModel ? { model: dsModel } : {}), ...(dsEffort ? { effort: dsEffort } : {}) }
  return result
}

function modelPlaceholder(data: ModelPlaceholderData, kind: AgentKind, t: T, inheritedRecommended = false) {
  if (inheritedRecommended) return t('recommendedModeShort')
  const value = data.global[kind]?.model ?? data.defaults[kind].model
  return value || (kind === 'codex' || kind === 'grok' ? t('modelCliDefault') : '')
}

function effortPlaceholder(data: ModelPlaceholderData, kind: AgentKind, t: T, inheritedRecommended = false): string {
  if (kind === 'agy') return ''
  if (inheritedRecommended) return t('recommendedModeShort')
  const global = data.global[kind] as { effort?: string } | undefined
  const fallback = data.defaults[kind].effort
  return global?.effort ?? fallback ?? ''
}

type ModelChoice = { id: string; name: string }
type ModelMenuStyle = { left: number; width: number; top?: number; bottom?: number; maxHeight: number }

function ModelField({ t, value, options, placeholder, disabled, onChange }: {
  t: T; value: string; options: readonly ModelChoice[]; placeholder: string; disabled?: boolean; onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState<string | undefined>(undefined)
  const [active, setActive] = useState(-1)
  const [menuStyle, setMenuStyle] = useState<ModelMenuStyle>()
  const inputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const pickerRef = useRef<HTMLDivElement>(null)
  const listboxId = useId()
  const filtered = query ? options.filter(option => option.id.toLowerCase().includes(query.toLowerCase()) || option.name.toLowerCase().includes(query.toLowerCase())) : options

  function placeMenu() {
    const rect = inputRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(window.innerWidth - 16, Math.max(rect.width, 240))
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const below = window.innerHeight - rect.bottom
    if (below >= 160 || below >= rect.top) {
      setMenuStyle({ left, width, top: rect.bottom + 4, maxHeight: Math.max(120, Math.min(300, below - 8)) })
    } else {
      setMenuStyle({ left, width, bottom: window.innerHeight - rect.top + 4, maxHeight: Math.max(120, Math.min(300, rect.top - 8)) })
    }
  }

  function openMenu(resetFilter: boolean) {
    placeMenu()
    if (resetFilter) setQuery(undefined)
    setActive(-1)
    setOpen(true)
  }

  function choose(id: string) {
    onChange(id)
    setQuery(undefined)
    setOpen(false)
  }

  useEffect(() => {
    if (!open) return
    function onPointerDown(event: PointerEvent) {
      if (!pickerRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) setOpen(false)
    }
    function onResize() { setOpen(false) }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) openMenu(true)
      else setActive(current => Math.min(current + 1, filtered.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (open) setActive(current => Math.max(current - 1, 0))
    } else if (event.key === 'Enter' && open && active >= 0 && filtered[active]) {
      event.preventDefault()
      choose(filtered[active].id)
    } else if (event.key === 'Escape' && open) {
      event.stopPropagation()
      setOpen(false)
    } else if (event.key === 'Tab') {
      setOpen(false)
    }
  }

  return <div ref={pickerRef} className="fleet-model-picker">
    <input ref={inputRef} value={value} disabled={disabled} autoComplete="off" placeholder={placeholder}
      role="combobox" aria-label={t('model')} aria-expanded={open} aria-controls={listboxId} aria-autocomplete="list" aria-haspopup="listbox"
      onFocus={() => { if (!open) openMenu(true) }}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null
        if (!next || (!pickerRef.current?.contains(next) && !menuRef.current?.contains(next))) setOpen(false)
      }}
      onClick={() => { if (!open) openMenu(true) }}
      onChange={(event) => { onChange(event.currentTarget.value); setQuery(event.currentTarget.value); setActive(0); setOpen(true) }}
      onKeyDown={onKeyDown} />
    <button type="button" className="fleet-model-picker-toggle" disabled={disabled} aria-label={t('modelMenuToggle')} aria-expanded={open}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => { if (open) setOpen(false); else { inputRef.current?.focus(); openMenu(true) } }}>
      <Icon name="chevron" />
    </button>
    {open && menuStyle && createPortal(<div ref={menuRef} id={listboxId} className="fleet-model-menu" style={{ position: 'fixed', zIndex: 1000, ...menuStyle }}>
      <div className="fleet-model-menu-head">{t('modelMenuCount', { count: filtered.length })}</div>
      <div className="fleet-model-menu-scroll" role="listbox" aria-label={t('model')}>
        {filtered.map((option, index) => <button key={option.id} type="button" role="option" className="fleet-model-option"
          aria-selected={option.id === value} data-active={index === active || undefined}
          onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(index)} onClick={() => choose(option.id)}>
          <span className="fleet-model-option-name">{option.name}</span>
          <span className="fleet-model-option-id">{option.id}</span>
          {option.id === value && <Icon name="check" />}
        </button>)}
        {filtered.length === 0 && <p className="fleet-model-menu-empty">{t('modelMenuNoMatch')}</p>}
      </div>
    </div>, document.body)}
  </div>
}

function ModelDefaultsForm({ t, data, sessionId, onSaved }: {
  t: T; data: ModelDefaultsView; sessionId?: string; onSaved: (view: ModelDefaultsView) => void
}) {
  const [draft, setDraft] = useState<ModelDraft>(() => draftFromModelOverrides(sessionId === undefined ? data.global : data.session))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const [saved, showSaved] = useSavedNotice()
  const modelOptions = usePolling<{ models: Record<AgentKind, ModelChoice[]> }>('/fleet/api/model-options', 0, 600_000)
  const path = modelDefaultsPath(sessionId)

  async function persist(value: ModelOverrides) {
    if (saving) return
    setSaving(true); setError(false)
    try {
      const view = await request<ModelDefaultsView>(path, new AbortController().signal, 'POST', value)
      setDraft(draftFromModelOverrides(sessionId === undefined ? view.global : view.session))
      onSaved(view)
      showSaved()
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }

  return <form className="fleet-model-defaults" onSubmit={(event) => { event.preventDefault(); void persist(modelOverridesFromDraft(draft)) }}>
    <div className="fleet-model-grid">
      {executorKinds.map(kind => <fieldset key={kind} className="fleet-model-group" disabled={saving}>
        <legend><img className="fleet-model-group-logo" src={agentLogos[kind].src} alt="" aria-hidden="true" />{agentLogos[kind].name}</legend>
        <label className="fleet-model-recommended">
          <input type="checkbox" checked={draft[kind].recommended} disabled={saving}
            onChange={(event) => { const recommended = event.currentTarget.checked; setDraft(current => ({ ...current, [kind]: { ...current[kind], recommended } })) }} />
          {t('recommendedMode')}
        </label>
        {draft[kind].recommended
          ? <p className="fleet-muted fleet-model-note">{t('recommendedModeHelp')}</p>
          : <>
              <label className="fleet-field">{t('model')}
                <ModelField t={t} value={draft[kind].model} options={modelOptions.data?.models[kind] ?? []}
                  placeholder={modelPlaceholder(data, kind, t, sessionId !== undefined && data.recommended?.[kind] === true)} disabled={saving}
                  onChange={(model) => setDraft(current => ({ ...current, [kind]: { ...current[kind], model } }))} />
              </label>
              {kind === 'agy'
                ? <p className="fleet-muted fleet-model-note">{t('agyEffortModelOnly')}</p>
                : <label className="fleet-field">{t('effort')}
                    <select value={draft[kind].effort} onChange={(event) => { const effort = event.currentTarget.value; setDraft(current => ({ ...current, [kind]: { ...current[kind], effort } })) }}>
                      <option value="">{t(sessionId === undefined ? 'inheritDeployment' : 'inheritGlobal')}{' · ' + effortPlaceholder(data, kind, t, sessionId !== undefined && data.recommended?.[kind] === true)}</option>
                      {(kind === 'grok' ? grokEfforts : reasoningEfforts).map(effort => <option key={effort} value={effort}>{effort}</option>)}
                    </select>
                  </label>}
            </>}
      </fieldset>)}
    </div>
    <div className="fleet-form-actions">
      <div className="fleet-model-actions">
        <button className="fleet-primary" type="submit" disabled={saving}>{t('saveDefaults')}</button>
        {sessionId !== undefined && <button className="fleet-secondary" type="button" disabled={saving} onClick={() => { setDraft(draftFromModelOverrides(undefined)); void persist({}) }}>{t('resetModelDefaults')}</button>}
      </div>
      <SavedNotice saved={saved} t={t} />
    </div>
    {error && <p className="fleet-error" role="alert">{t('modelDefaultsSaveError')}</p>}
  </form>
}

function GlobalModelDefaults({ t }: { t: T }) {
  const [open, setOpen] = useState(true)
  const { data, error, replaceData } = usePolling<ModelDefaultsView>('/fleet/api/model-defaults', 0, 30_000)
  return <section className="fleet-settings-section">
    <details className="fleet-model-defaults-details" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t('modelDefaultsGlobal')}</summary>
      <p className="fleet-muted">{t('modelDefaultsGlobalHelp')}</p>
      {error ? <p className="fleet-error" role="alert">{t('loadError')}</p> : !data ? <p role="status">{t('loading')}</p>
        : <ModelDefaultsForm t={t} data={data} onSaved={replaceData} />}
    </details>
  </section>
}

function SessionModelDefaults({ sessionId, t }: { sessionId: string; t: T }) {
  const [open, setOpen] = useState(false)
  const { data, error, replaceData } = usePolling<ModelDefaultsView>(modelDefaultsPath(sessionId), 0, 30_000)
  return <details className="fleet-sidebar-model-defaults" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{t('modelDefaultsSession')}</summary>
    <p className="fleet-sidebar-model-help">{t('modelDefaultsSessionHelp')}</p>
    {error ? <p role="alert">{t('loadError')}</p> : !data ? <p role="status">{t('loading')}</p>
      : <ModelDefaultsForm t={t} data={data} sessionId={sessionId} onSaved={replaceData} />}
  </details>
}

function SidebarDispatch({ sessionId, openPanel, t }: { sessionId: string; openPanel: () => void; t: T }) {
  const path = `${api}?${new URLSearchParams({ session: sessionId, limit: '20' })}`
  const { data, error, refresh } = usePolling<TicketList>(path, 0, 15_000)
  const status = error ? t('loadError') : data ? t('sessionCount', { total: data.total, running: data.running ?? 0 }) : t('loading')
  return <div className="fleet-sidebar-shell"><section className="fleet-sidebar-dispatch" aria-label={t('sessionFleet')}>
    <SessionModelDefaults sessionId={sessionId} t={t} />
    <header className="fleet-sidebar-head">
      <div>
        <h2>{t('sessionFleet')}</h2>
        <p className="fleet-sidebar-status" title={sessionId}>{status}</p>
      </div>
      <button type="button" className="fleet-sidebar-open" onClick={openPanel}>{t('openDispatch')}</button>
    </header>
    {error && <button type="button" className="fleet-sidebar-retry" onClick={() => void refresh()}>{t('refresh')}</button>}
    {data?.tickets.length === 0 && <p className="fleet-sidebar-empty">{t('sessionEmpty')}</p>}
    {data && data.tickets.length > 0 && <ul className="fleet-sidebar-tickets">
      {data.tickets.map((ticket) => <li key={ticket.id}>
        <button type="button" className="fleet-sidebar-ticket" data-tone={stateTones[ticket.state]} onClick={openPanel} title={ticket.title}>
          <img className="fleet-sidebar-ticket-logo" src={agentLogos[ticket.kind].src} alt="" aria-hidden="true" />
          <span className="fleet-sidebar-ticket-copy">
            <span className="fleet-sidebar-ticket-title">{ticket.title}</span>
            <span className="fleet-sidebar-ticket-meta">
              <span className="fleet-sidebar-ticket-state" data-tone={stateTones[ticket.state]}>{t(ticket.state)}</span>
              <span className="fleet-sidebar-ticket-model" title={executorLabel(ticket)}>{modelEffortText(t, ticket)}</span>
            </span>
          </span>
        </button>
      </li>)}
    </ul>}
    {data && data.tickets.length > 0 && <p className="fleet-sidebar-more">{t('sidebarMoreTickets')}</p>}
  </section></div>
}

function FleetIcon({ size = 16, className }: { size?: number; className?: string }) {
  return <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.24} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M22.12 10.94 C21.44 3.25 13.13 -1.44 7.72 4.2 Q7.14 4.82 6.43 4.69 C4.51 4.31 2.81 5.29 2.16 6.67 Q1.8 7.42 2.7 7.39 Q5.8 7.29 7.6 9.26 Q8.14 9.84 8.56 9.18 Q9.23 8.25 8.81 6.93 Q8.64 6.41 9.31 6.27 Q11.48 5.82 12.63 7.47 Q12.95 7.94 12.51 8.31 L11.28 9.31 Q10.71 9.78 11.4 10.19 Q12.67 10.93 14.31 10.72 Q14.62 10.69 14.83 10.92 C18 14.4 22.43 14.48 22.12 10.94 Z" />
    <path d="M1.88 13.06 C2.56 20.75 10.87 25.44 16.28 19.8 Q16.86 19.18 17.57 19.31 C19.49 19.69 21.19 18.71 21.84 17.33 Q22.2 16.58 21.3 16.61 Q18.2 16.71 16.4 14.74 Q15.86 14.16 15.44 14.82 Q14.77 15.75 15.19 17.07 Q15.36 17.59 14.69 17.73 Q12.52 18.18 11.37 16.53 Q11.05 16.06 11.49 15.69 L12.72 14.69 Q13.29 14.22 12.6 13.81 Q11.33 13.07 9.69 13.28 Q9.38 13.31 9.17 13.08 C6 9.6 1.57 9.52 1.88 13.06 Z" />
  </svg>
}

const SEA_MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'
const SEA_DAY = { sky: '#147CCB', blue: '#164DC6', deep: '#123B9F', violet: '#5747CC' }
const SEA_NIGHT = { sky: '#50BFF5', blue: '#5293F8', deep: '#B7DBFF', violet: '#B19BFF' }
const SEA_AIR = '·:+.01·{}:·<>.·=;'
const SEA_WATER = ['·:·-', ':-·~', '-~:≈', '~≈-~', '≈~≋≈', '≋≈≋~']
const SEA_CODE = 'fleet.run(task)=>await:dispatch(job);async{yield*queue.next()}const:id=ticket.ready();'

const SEA_FISH_SIZES = [[13, 10, 15], [12, 11, 13]]
const SEA_SPRAY = Array.from({ length: 126 }, (_, i) => ({
  glyph: '·°+•*:·'[i % 7],
  delay: (i * 7 % 31) / 44,
  spread: (i % 2 ? 1 : -1) * (0.14 + (i * 13 % 23) / 29),
  flight: 0.48 + (i * 11 % 29) / 33,
}))

function FleetSeaArt() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const element = ref.current
    const context = element?.getContext('2d')
    if (!element || !context) return
    const canvas = element
    const ctx = context
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const dark = window.matchMedia('(prefers-color-scheme: dark)')
    const controls = canvas.previousElementSibling
    const tabs = canvas.nextElementSibling
    if (!(controls instanceof HTMLElement) || !(tabs instanceof HTMLElement)) return
    let colors = SEA_DAY
    const ink = new Uint8Array(whaleColumns * whaleRows)
    const nextInk = new Uint8Array(ink.length)
    const motion = createSeaMotion()
    let sampled = -1
    let width = 0
    let height = 0
    let layout: ReturnType<typeof seaLayout>
    let scene = 0
    let surface = 0
    let cell = 0
    let row = 0
    let fieldFont = ''
    let fieldStep = 0
    let fieldRow = 0
    let sky: string[][] = []
    let controlsBottom = 0
    let whaleFont = ''
    let school: { step: number; font: string; fish: string[] }[] = []
    let ocean: CanvasGradient
    let frame = 0
    let last = 0
    let elapsed = 0
    let visible = false
    let disposed = false

    function paintWhale(position: number, center: number, mirror: number) {
      const index = Math.floor(position)
      if (index !== sampled) {
        readWhaleFrame(index, ink)
        readWhaleFrame(index + 1, nextInk)
        sampled = index
      }
      ctx.font = whaleFont
      const mix = position - index
      let lastColor = ''
      // Mirror only the column positions. Every glyph stays upright.
      for (let j = 0; j < whaleRows; j++) {
        const depth = j + 0.5 - 22
        const baseline = surface + depth * row
        const fade = Math.min(1, Math.max(0, (5 - depth) / 9))
        if (!fade) continue
        for (let i = 0; i < whaleColumns; i++) {
          const k = j * whaleColumns + i
          if (!ink[k] && !nextInk[k]) continue
          const level = ink[k] + (nextInk[k] - ink[k]) * mix
          const opacity = Math.min(1, (level / 5.2) ** 2) * fade
          if (opacity < 0.06) continue
          const color = level >= 5 ? colors.deep : level >= 4 ? colors.blue : colors.sky
          if (color !== lastColor) {
            ctx.fillStyle = color
            lastColor = color
          }
          ctx.globalAlpha = opacity
          const dx = breachColumn(i, layout.foamScale)
          ctx.fillText(SEA_CODE[(i + j * 23) % SEA_CODE.length], center + dx * cell * mirror, baseline)
        }
      }
    }

    function surge(distance: number, age: number) {
      if (age <= 0 || age >= 2.6) return 0
      const front = (Math.abs(distance) / scene - age * 0.72) * 6
      return Math.sin(age * 1.21) * (1 - age / 2.6) * Math.exp(-front * front) * 0.18
    }

    function paintSpray(origin: number, age: number, power: number) {
      if (age <= 0 || age > 2.1) return
      ctx.font = fieldFont
      ctx.fillStyle = ocean
      const count = Math.ceil(SEA_SPRAY.length * power * Math.min(1, scene / 185))
      // Reserve half a snapped cell and half the largest spray glyph.
      const margin = layout.inset + cell / 2 + 4
      const spread = Math.max(0, Math.min(scene * power, origin - margin, width - origin - margin))
      for (let i = 0; i < count; i++) {
        const drop = SEA_SPRAY[i]
        const u = (age - drop.delay) / drop.flight
        if (u <= 0 || u >= 1) continue
        const x = origin + spread * drop.spread * (0.07 + u * 0.74)
        const y = surface - scene * power * drop.flight ** 2 * u * (1 - u)
        ctx.globalAlpha = Math.min(0.9, u * 6, (1 - u) * 1.6)
        ctx.fillText(drop.glyph, (Math.floor(x / cell) + 0.5) * cell, (Math.floor(y / row) + 0.5) * row)
      }
    }

    function paintSchool(t: number) {
      for (let side = 0; side < school.length; side++) {
        const { step, font, fish } = school[side]
        const swimmer = motion.school(t, side, layout)
        if (swimmer.alpha) {
          ctx.font = font
          let lastLevel = 0
          for (let i = 0; i < swimColumns.length; i++) {
            const { x, y, nx, ny } = swimColumn(i, swimmer)
            for (const { offset, level, glyph } of swimColumns[i]) {
              if (level !== lastLevel) {
                ctx.fillStyle = level === 5 ? colors.deep : level === 4 ? colors.blue : colors.sky
                ctx.globalAlpha = swimmer.alpha * (level / 5.2) ** 2
                lastLevel = level
              }
              ctx.fillText(SEA_CODE[glyph % SEA_CODE.length],
                swimmer.x + step * (x + offset * nx),
                surface + swimmer.depth + step * (y + offset * ny))
            }
          }
        }

        for (let j = 0; j < fish.length; j++) {
          const small = swimmer.fish[j]
          if (!small.alpha) continue
          ctx.font = fish[j]
          ctx.fillStyle = j === 2 ? colors.violet : colors.deep
          ctx.globalAlpha = small.alpha
          ctx.fillText(small.glyph, small.x, surface + small.depth)
        }
      }
    }

    function paint(t: number) {
      const { position, mirror, fps, offset } = motion.breach(t)
      const stride = cell * mirror
      const center = width / 2 + offset * layout.range
      // Surface crossings of the rostrum and flukes, in sampled columns.
      const launch = center + 9.5 * stride
      const tail = center + 26.5 * stride
      const landing = center - 16.5 * stride
      const rising = (position - 14) / fps
      const trailing = (position - 50) / fps
      const falling = (position - 62) / fps
      ctx.clearRect(0, 0, width, height)
      ctx.fillStyle = ocean
      ctx.font = fieldFont

      // Four monospaced glyphs per call keep the denser field inexpensive.
      for (let i = 0; i < sky.length; i++) {
        const x = (i + 0.5) * fieldStep
        const a = x * 0.023 - t * 1.15
        const swell = Math.sin(a) * 0.039 + Math.sin(a * 2.3 + t * 3) * 0.021
        const wake = surge(x - launch, rising) * 0.72 + surge(x - tail, trailing) * 0.45 + surge(x - landing, falling)
        const crest = surface + scene * (swell - wake)
        for (let j = 0; j < sky[i].length; j++) {
          const y = (j + 0.5) * fieldRow
          const depth = (y - crest) / fieldRow
          const light = 0.5 + 0.5 * Math.sin(x * 0.024 + j * 1.1 - t + Math.sin(j + t * 0.6))
          if (depth < -1) {
            ctx.globalAlpha = (0.055 + 0.105 * light) * (y < controlsBottom ? 0.6 : 1)
            ctx.fillText(sky[i][j], x, y)
          } else {
            const foam = Math.max(0, 1 - Math.abs(depth) * 0.62)
            const ripple = 0.5 + 0.5 * Math.sin(x * 0.052 + 2 * depth + t)
            ctx.globalAlpha = 0.17 + 0.22 * ripple + 0.6 * foam
            ctx.fillText(SEA_WATER[Math.round(light + 2 * ripple + 2 * foam)], x, y)
          }
        }
      }
      paintWhale(position, center, mirror)
      paintSpray(launch, rising, 0.72)
      paintSpray(tail, trailing, 0.5)
      paintSpray(landing, falling, 1)
      paintSchool(t)
    }

    function schedule(now: number) {
      // Allow for timestamp rounding on alternating 60 Hz frames.
      if (now - last + 0.5 >= 1000 / 30) {
        elapsed += Math.min(0.1, (now - last) / 1000)
        last = now
        paint(elapsed)
      }
      frame = requestAnimationFrame(schedule)
    }

    function resume() {
      cancelAnimationFrame(frame)
      if (disposed || !visible || document.hidden || !width || !height) return
      paint(media.matches ? seaApex : elapsed)
      if (!media.matches) {
        last = performance.now()
        frame = requestAnimationFrame(schedule)
      }
    }

    function updatePalette() {
      if (disposed || !width || !height) return
      ocean = ctx.createLinearGradient(0, 0, width, height)
      ocean.addColorStop(0, colors.sky)
      ocean.addColorStop(0.55, colors.blue)
      ocean.addColorStop(1, colors.deep)
      resume()
    }

    function syncTheme() {
      const scheme = getComputedStyle(canvas).colorScheme
      const night = scheme.includes('dark') && (!scheme.includes('light') || dark.matches)
      const next = night ? SEA_NIGHT : SEA_DAY
      if (next === colors) return
      colors = next
      updatePalette()
    }

    const resize = () => {
      if (disposed) return
      const rect = canvas.getBoundingClientRect()
      width = Math.round(rect.width)
      height = Math.round(rect.height)
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      if (!width || !height) return resume()
      ctx.scale(dpr, dpr)
      // Angle brackets are mirrored by the bidi algorithm in RTL panels.
      ctx.direction = 'ltr'
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'center'
      // Measure both rows after wrapping to keep the jump between them.
      controlsBottom = controls.offsetTop + controls.offsetHeight
      layout = seaLayout(width, tabs.offsetTop - controlsBottom)
      if (layout.scene <= 0) {
        width = 0
        return resume()
      }
      scene = layout.scene
      surface = controlsBottom + layout.surface
      cell = layout.cell
      row = layout.row
      whaleFont = `700 ${cell * 1.72}px ${SEA_MONO}`
      school = layout.steps.map((step, side) => ({
        step,
        font: `700 ${step * 2.1}px ${SEA_MONO}`,
        fish: SEA_FISH_SIZES[side].map(size => `600 ${Math.min(width < 480 ? Math.round(size * 0.8) : size, width * 0.045)}px ${SEA_MONO}`),
      }))
      const size = width < 480 ? 7 : 8
      fieldFont = `600 ${size}px ${SEA_MONO}`
      ctx.font = fieldFont
      fieldStep = ctx.measureText('0000').width
      fieldRow = size * 1.1
      // Repeatable punctuation, without a visible diagonal or per-frame noise.
      let seed = 17
      sky = Array.from({ length: Math.ceil(width / fieldStep) }, () =>
        Array.from({ length: Math.ceil(height / fieldRow) }, () => {
          let text = ''
          for (let n = 0; n < 4; n++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
            text += SEA_AIR[seed % SEA_AIR.length]
          }
          return text
        }))
      updatePalette()
    }

    const sizeObserver = new ResizeObserver(resize)
    const visibilityObserver = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false
      resume()
    })
    sizeObserver.observe(canvas)
    sizeObserver.observe(controls)
    sizeObserver.observe(tabs)
    const themeObserver = new MutationObserver(syncTheme)
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-ds-theme', 'data-ds-theme-source'] })
    syncTheme()
    visibilityObserver.observe(canvas)
    document.addEventListener('visibilitychange', resume)
    media.addEventListener('change', resume)
    dark.addEventListener('change', syncTheme)
    return () => {
      disposed = true
      cancelAnimationFrame(frame)
      sizeObserver.disconnect()
      themeObserver.disconnect()
      visibilityObserver.disconnect()
      document.removeEventListener('visibilitychange', resume)
      media.removeEventListener('change', resume)
      dark.removeEventListener('change', syncTheme)
    }
  }, [])
  return <canvas ref={ref} className="fleet-sea-canvas" aria-hidden="true" />
}

export const inject = ['slots', 'locale', 'layout', 'sidebarRightTabs']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(ns, { zh, en }), 'dsh-fleet: dictionaries')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = panelStyles
    document.head.append(style)
    return () => style.remove()
  }, 'dsh-fleet: panel styles')
  const t = ctx.locale.bind(ns)
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: dispatchTabId, kind: dispatchTabKind, title: () => t('sessionFleet'),
    guide: [{ id: 'dsh-fleet:dispatch', order: 35, title: () => t('sessionFleet'), description: () => t('dispatchTabDescription'), icon: FleetIcon }],
  }), 'dsh-fleet: dispatch sidebar tab')
  // The keyed main slot replaces the conversation. Consume its scope once so
  // a later sidebar visit opens the global inbox.
  let nextSession: string | undefined
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panelId, locale: ns, inject: () => ({}) },
    function FleetPanel({ t }) {
      useLayoutEffect(() => { nextSession = undefined }, [])
      return <Panel t={t} initialSession={nextSession} />
    }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: dispatchTabId, locale: ns,
    inject: (sessionId) => ({ sessionId, openPanel: () => { nextSession = sessionId; ctx.layout.selectPanel(panelId) } }),
  }, function FleetDispatchTab({ sessionId, openPanel, t }) {
    return <SidebarDispatch sessionId={sessionId} openPanel={openPanel} t={t} />
  }))
  ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: dispatchTabId, locale: ns,
  }, function FleetDispatchTabTitle({ useTabInfo, t }) {
    const { tab } = useTabInfo()
    return <><FleetIcon size={16} className="fleet-tab-title-icon" />{tab.title || t('sessionFleet')}</>
  }))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'fleet-quota', locale: ns,
  }, function SidebarQuota({ wide, t }) {
    const quota = useQuotaPolling()
    return <QuotaFooter wide={wide} t={t} data={quota.data} error={quota.error} refresh={() => quota.refresh('POST')} />
  }))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: panelId, order: 20, label: () => t('panel'), locale: ns,
  }, FleetIcon))
}
