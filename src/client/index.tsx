import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import type { FleetControlUpdate } from '../app/control.ts'
import type { ExternalRuns } from '../app/external-runs.ts'
import type { ReviewSummary } from '../app/review.ts'
import type { RetryModel } from '../app/model-settings.ts'
import type { FleetRuntime } from '../app/runtime.ts'
import type { TraceEvent } from '../app/trace.ts'
import type { FleetHealth } from '../health.ts'
import type { FleetQuota } from '../quota.ts'
import type { AgentKind } from '../executors/adapter.ts'
import {
  judgeRouteNameMaxLength, judgeTimeLimits, unavailablePolicies,
  type JudgeSettings, type JudgeSettingsUpdate, type JudgeSettingsView,
} from '../judge-settings.ts'
import { maxPromptSectionLength, promptSections, type PromptSettingsUpdate, type PromptSettingsView } from '../prompt-settings.ts'
import {
  catalogEfforts, executorKinds, maxModelLength, type CatalogModel, type CatalogSourceStatus, type ExecutionConfig,
  type ModelOptions, type ModelSettingsUpdate,
  type ModelSettingsView, type SessionModelSettingsUpdate, type SessionModelSettingsView,
} from '../model-settings.ts'
import type { AnswerRequest, PendingAttention, TicketStage, TicketState } from '../store/db.ts'
import { maxInputLength, type AppendInputRequest, type RetryRequest } from '../ticket-input.ts'
import {
  adjacentPanelTab, batchReadBody, clearedTicketFilters, elapsed, filterStates, groupPendingTickets, groupSessionTickets, healthIssues, healthTicketFilters,
  initialTicketFilters, isComposing, kinds, limitFields, pageBounds, pageSizes, panelTabs, parseLimitDraft, ticketEmptyState, ticketFiltersForTab, ticketQueryString,
  orderedFindings, pruneSelection, shouldSubmitAnswer, ticketError, ticketOutcome, togglePage, toggleTicket, type TicketAction,
  type LimitDraft, type PanelTab, type TicketFilters, type TicketFilterState,
} from './control.ts'
import { judgeNameFields, parseJudgeDraft, type JudgeDraft } from './judge-settings.ts'
import { useNarrow } from './layout.ts'
import { ModelInput } from './model-input.tsx'
import {
  executionConfigFields, modelDraftConflict, modelEfforts, parseModelDraft, parseSessionModelDraft, retryPreview,
  type ModelDraft, type ModelParent, type SessionModelDraft,
} from './model-settings.ts'
import { AgentLogo, agentLogos } from './agent-logos.tsx'
import { statusEn, statusLabel, statusZh } from './status.ts'
import { panelStyles } from './panel-styles.ts'
import { isStalePromptOverride, parsePromptDraft } from './prompt-settings.ts'
import { decorateConversationTabs } from './conversation-tabs.ts'
import { QuotaFooter, quotaEn, quotaZh } from './quota.tsx'
import { FleetCluster, clusterEn, clusterZh } from './fleet-pulse.tsx'
import { clusterConfig, clusterElapsed, clusterStatus, clusterVisibility, historicalReport } from './fleet-pulse-state.ts'
import { PlanDetails, ticketModeLabel, ticketReportEn, ticketReportZh } from './ticket-report.tsx'

const ns = 'dshFleet'
const panelId = 'dsh-fleet' as MainPanelId
const clusterTabId = 'dsh-fleet/cluster-detail'
const clusterTabKind = 'fleetClusterDetail'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    fleetClusterDetail: { ticketId: string; sessionId: SessionId }
  }
}
const api = '/fleet/api/tickets'
const batchReadApi = '/fleet/api/batch/read'
const controlApi = '/fleet/api/control'
const judgeApi = '/fleet/api/judge'
const promptApi = '/fleet/api/prompt'
const modelsApi = '/fleet/api/models'
const sessionModelsApi = '/fleet/api/session/models'
const healthApi = '/fleet/api/health'

const zh = {
  ...statusZh,
  ...quotaZh,
  ...clusterZh,
  ...ticketReportZh,
  review: '审查', unreviewed: '未审查', passed: '通过', changes_requested: '需修改', insufficient_evidence: '证据不足',
  debugPass: '调试降级通过（非生产）', legacyPass: '历史通过（未核实模型）',
  needsFix: '需修复', reviewedGeneration: '审查代次 {generation}', blocker: '阻断', major: '严重', minor: '轻微',
  retryUnchanged: '按原覆盖重试', retryModel: '修正本票模型后重试', clearOverride: '清除单次覆盖', nextConfig: '下一轮预览（继承值以启动时为准）',
  noCatalogModel: '能力未知，目录未收录此模型。', noCatalogEffort: '能力未知，目录未提供推理档位。',
  noCatalogData: '能力未知，尚无可用目录。', noModelId: '能力未知，执行器将在启动时选择模型。',
  modelRetryConflict: '模型与推理档位不兼容，请按最新目录调整。',
  slots: '全局占用 {used}/{limit}，剩余 {free} 槽', queueCounts: '排队 {queued} · 退避 {backoff}',
  selected: '已选中', queuePaused: '已暂停', queueCatalog: '等待模型目录', queueGlobal: '全局已满', queuePool: '{kind} 池已满',
  queueDispatch: '等待派工', transient: '临时错误',
  limitsHint: '默认全局 4 槽，各池最多 2 槽。例如 Codex 和 DeepSeek 各占 2 槽时，Antigravity 也要等待。暂停或调低上限不会中断在途任务，只限制后续启动。',
  repoLimitHint: '部署配置 schedule.repoConcurrency 默认为 0。设为正整数后，各仓库轮流派工，每个仓库最多同时运行该数量的工单。',
  backoffHint: '临时错误退避期间仍显示运行中，但会释放槽位，到期重新排队。熔断不终止在途任务，后续启动或重试会被拒绝，符合条件时可降级。',
  permissions: '权限摘要', scope: '派工上限', writable: '可写', readOnly: '只读', sandbox: '实际沙箱',
  toolPolicy: '工具策略（无独立沙箱保证）', tempRoots: '可写临时目录', noWrites: '不可写', executorManaged: '由执行器管理，范围未知',
  judgeRevision: '启动时审查修订号', delegateRevision: '派工时审查修订号', latestVerdict: '最近一次最终裁决',
  allow: '允许', deny: '拒绝', staleVerdict: '审查期间设置变更，原裁决失效', noVerdict: '暂无工具裁决记录',
  autoReview: 'L1 自动审查（--approve-for-me）', explicitSandbox: '显式沙箱（-s）', resumeSandbox: '续跑（approval_policy=never）',
  codexVerdict: 'Codex 自行执行沙箱策略，Fleet 没有逐次裁决记录。', ruleAllowed: '通过工具规则检查', ruleDenied: '命中禁止规则',
  history: '历史报告', runTime: '本轮执行', totalTime: '累计历时', noProgress: '本轮暂无进度',
  panel: 'Agent Fleet', title: '派工台',
  refresh: '刷新', loading: '加载中…', empty: '没有需要处理的工单', emptyAll: '没有匹配的工单',
  noTickets: '还没有工单', dispatchHelp: '如何派工', dispatchSteps: '在会话中描述任务并请助手派给 Codex、Antigravity 或 DeepSeek。派出后，工单会出现在这里。',
  clearFilters: '清除筛选', usageNotes: '使用说明',
  filterRepo: '仓库', openSettings: '进入设置', copyExample: '复制只读规划示例', exampleCopyFailed: '复制失败，请选中示例手动复制。',
  planIntro: '把示例中的路径换成仓库绝对路径，再发到 DSH 根会话。仓库至少需要一次提交。',
  planExample: '请调用 fleet_delegate，指定 kind="codex"、mode="plan"、repo="/absolute/path/to/repo"、brief="只读分析项目结构，给出测试计划，不修改文件"，并返回工单 ID。',
  checkGit: '在仓库内运行 git --version 和 git rev-parse --verify HEAD，确认 Git 可用且已有提交。',
  checkExecutor: '只读规划仅支持 Codex。运行 codex --version 并确认已登录。使用 GitHub 功能时再检查 gh --version 和 gh auth status。',
  checkPath: '从 macOS Finder 启动时，PATH 可能缺少 Homebrew 或 ~/.local/bin。用 command -v git codex 查找命令，再从能找到它们的终端启动 DSH。',
  detected: '已检测到', undetected: '未检测到',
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
  queued: '排队中', running: '运行中', waiting: '等待输入', ready: '就绪', blocked: '阻塞',
  open: '进行中', progress: '进度', waitingInput: '等待后续输入', appendInput: '追加说明并继续',
  input: '追加说明', continuing: '正在提交…', continuationConflict: '当前状态不允许。请刷新详情后再试。',
  continuationError: '无法提交。可以重试。', continuationSaved: '第 {generation} 代已排队。',
  recheck: '重新核查', rechecking: '正在核查…', recheckError: '无法重新核查。可以重试。',
  failed: '失败', cancelled: '已取消', done: '已完成',
  delegate: '派工', launch: '启动', started: '已启动', tool: '工具调用', retry: '重试', timeout: '超时', finished: '结束',
  unknownRevision: '版本未知', fallback: '降级', fallback_denied: '拒绝降级', stale_result: '丢弃旧代次结果', resume_fallback: '续跑回退',
  guard_violation: '执行边界拦截',
  promptVersion: '提示词版本 {version}', packageVersion: '插件版本 {version}', unknownVersion: '未知',
  modelEmptyHint: '没有匹配的模型，可直接输入模型 ID',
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
  settings: '设置', settingsIntro: '设置影响所有执行器。', dispatchControl: '派工控制', saved: '已保存',
  judgeSettings: '审查设置', judgeSave: '保存', judgeReset: '恢复默认',
  judgeSource: '生效来源：{source}', judgeFromSettings: '设置', judgeFromDefaults: '默认',
  judgeLoadError: '无法加载审查设置。', judgeSaveError: '无法更新审查设置。',
  judgeEnabled: '启用', provider: 'Provider', model: '模型', onUnavailable: '不可用策略',
  timeoutMs: '超时（ms）', cacheTtlMs: '缓存（ms）',
  judgeNameError: '请输入 1–{max} 个字符。', judgeTimeError: '请输入 {min}–{max} 之间的整数。',
  judgePolicyError: '请选择有效的不可用策略。',
  modelSettings: '模型默认值', effort: '推理强度', modelInherit: '继承（{value}）', modelDefault: '执行器默认',
  catalogOk: '目录已更新', catalogStale: '使用缓存目录', catalogError: '目录暂不可用', catalogUpdatedAt: '上次更新 {time}',
  modelEffortUnavailable: '当前档位不可用（{value}）',
  modelEffortInheritUnavailable: '继承（{value}，不兼容）',
  modelEffortInheritCompatible: '继承（{value}，兼容）',
  modelEffortInheritUnknown: '继承（{value}，兼容性未知）',
  modelEffortConflict: '模型 {model} 不支持档位 {value}。可用档位 {choices}。',
  modelEffortCleared: '已清除不兼容的档位 {value}，改用继承档位。',
  modelEffortChanged: '档位 {value} 与新模型不兼容，已改为 {next}。',
  sessionModels: '本会话模型', sessionSource: '会话',
  sessionModelsHint: '留空或选择继承时使用面板默认值。保存后从本会话的下一次执行启动生效。',
  sessionModelsLoadError: '无法加载本会话模型。', sessionModelsSaveError: '无法保存本会话模型。',
  sessionModelsConflict: '本会话模型已在别处更新。加载最新值后可继续。',
  modelsHint: '留空或选择继承时使用配置。保存后从下一次启动生效。',
  modelsLoadError: '无法加载模型默认值。', modelsSaveError: '无法保存模型默认值。',
  modelsConflict: '模型默认值已在别处更新。加载最新值后可继续。',
  modelsReload: '加载最新值', modelsReloadError: '无法加载最新值，请重试。', modelLengthError: '模型最多 {max} 字符。',
  effortError: '请选择有效的推理强度。', executionConfig: '执行配置', noExecutionConfig: '暂无记录',
  ticket: '单次', panelSource: '面板', config: '配置', warning: '警告', model_reported: '执行器报告模型',
  promptSettings: '提示词', promptRevision: '修订号 {revision}', promptTeam: '团队约定',
  promptBoundary: '边界', promptVerification: '验证', promptOverride: '覆盖',
  promptHint: '覆盖会影响所有执行器，从下一次启动生效。任务和报告契约不可覆盖。',
  agyBoundary: 'Antigravity 在独立 worktree 中运行，但没有可验证的强制只读隔离；越界写入告警可能晚于落盘。合并或采纳前请检查 diff。',
  promptRestoreSection: '恢复默认', promptReset: '重置全部',
  promptStale: '默认内容已更新', promptStaleHint: '已保存的覆盖仍然生效。请查看新默认内容，再选择恢复默认或保留文本。',
  promptShowDefault: '查看新默认内容', promptUseDefault: '使用新默认', promptKeepText: '保留我的文本',
  promptLoadError: '无法加载提示词设置。', promptSaveError: '无法保存提示词设置。',
  promptStaleError: '默认内容已更新。请处理带提示的覆盖后再保存。',
  promptConflict: '提示词设置已在另一个窗口更新。请确认草稿后使用最新修订号。',
  promptUseRevision: '使用最新修订号', promptOverrideError: '请输入非空白文本，最多 {max} 字符。',
  promptTeamError: '团队约定最多 {max} 字符。',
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
  'view.fleet': '派工', sessionFleet: '本会话的派工', sessionEmpty: '本会话还没有派工',
  openPanel: '打开 Agent Fleet 面板', otherTickets: '其他工单',
  pagination: '共 {total} 条 · 第 {page}/{pages} 页', previousPage: '上一页', nextPage: '下一页',
}
const en: Record<keyof typeof zh, string> = {
  ...statusEn,
  ...quotaEn,
  ...clusterEn,
  ...ticketReportEn,
  review: 'Review', unreviewed: 'Not reviewed', passed: 'Passed', changes_requested: 'Changes requested', insufficient_evidence: 'Insufficient evidence',
  debugPass: 'Debug override (non-production)', legacyPass: 'Historical pass (models unverified)',
  needsFix: 'Needs fix', reviewedGeneration: 'Reviewed generation {generation}', blocker: 'Blocker', major: 'Major', minor: 'Minor',
  retryUnchanged: 'Retry with unchanged overrides', retryModel: 'Correct ticket model and retry', clearOverride: 'Clear ticket overrides', nextConfig: 'Next run preview (defaults resolve at launch)',
  noCatalogModel: 'Capabilities unknown. Model missing from catalog.', noCatalogEffort: 'Capabilities unknown. No effort levels listed.',
  noCatalogData: 'Capabilities unknown. No catalog available.', noModelId: 'Capabilities unknown. The executor chooses the model at launch.',
  modelRetryConflict: 'Model and effort are incompatible. Check the latest catalog.',
  slots: 'Global slots {used}/{limit} · {free} free', queueCounts: 'Queued {queued} · Backing off {backoff}',
  selected: 'Selected', queuePaused: 'Paused', queueCatalog: 'Waiting for catalog', queueGlobal: 'Global limit reached', queuePool: '{kind} pool full',
  queueDispatch: 'Awaiting dispatch', transient: 'Transient error',
  limitsHint: 'By default there are 4 shared slots and a limit of 2 per pool. If Codex and DeepSeek each use 2, Antigravity must wait. Pausing or lowering limits leaves active tasks running and limits new starts.',
  repoLimitHint: 'The deployment setting schedule.repoConcurrency defaults to 0. Set a positive integer to rotate between repositories and cap concurrent tickets per repository.',
  backoffHint: 'Backoff releases the slot while the ticket still shows as running. Retries rejoin the queue. An open circuit leaves active tasks running and rejects new starts and retries. Eligible tasks may fall back.',
  permissions: 'Permissions', scope: 'Dispatch limit', writable: 'Writable', readOnly: 'Read only', sandbox: 'Effective sandbox',
  toolPolicy: 'Tool policy (no separate sandbox guaranteed)', tempRoots: 'Writable temporary paths', noWrites: 'None', executorManaged: 'Executor-managed, scope unknown',
  judgeRevision: 'Judge revision at launch', delegateRevision: 'Judge revision at dispatch', latestVerdict: 'Latest final verdict',
  allow: 'Allowed', deny: 'Denied', staleVerdict: 'Settings changed during review. Verdict expired.', noVerdict: 'No recorded tool verdict',
  autoReview: 'L1 auto-review (--approve-for-me)', explicitSandbox: 'Explicit sandbox (-s)', resumeSandbox: 'Resume (approval_policy=never)',
  codexVerdict: 'Codex enforces its own sandbox. Fleet has no per-tool verdicts.', ruleAllowed: 'Passed tool policy', ruleDenied: 'Blocked by policy',
  history: 'Historical report', runTime: 'Run time', totalTime: 'Total elapsed', noProgress: 'No progress yet for this run',
  panel: 'Agent Fleet', title: 'Agent Fleet',
  refresh: 'Refresh', loading: 'Loading…', empty: 'No tickets need attention', emptyAll: 'No matching tickets',
  noTickets: 'No tickets yet', dispatchHelp: 'How to dispatch', dispatchSteps: 'Describe the task in a conversation and ask the assistant to delegate it to Codex, Antigravity, or DeepSeek. The ticket will appear here.',
  clearFilters: 'Clear filters', usageNotes: 'Usage notes',
  filterRepo: 'Repository', openSettings: 'Open settings', copyExample: 'Copy read-only planning example', exampleCopyFailed: 'Copy failed. Select and copy the example manually.',
  planIntro: 'Replace the path with the absolute path of a repository with at least one commit. Send the example in a root DSH conversation.',
  planExample: 'Call fleet_delegate with kind="codex", mode="plan", repo="/absolute/path/to/repo", brief="Inspect the project structure and propose a test plan without changing any files". Return the ticket ID.',
  checkGit: 'In the repository, run git --version and git rev-parse --verify HEAD to check Git and the base commit.',
  checkExecutor: 'Only Codex supports read-only planning. Run codex --version and confirm you are signed in. For GitHub features, also check gh --version and gh auth status.',
  checkPath: 'When launched from macOS Finder, PATH may omit Homebrew or ~/.local/bin. Run command -v git codex and start DSH from a terminal that finds both commands.',
  detected: 'Detected', undetected: 'Not detected',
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
  queued: 'Queued', running: 'Running', waiting: 'Waiting for input', ready: 'Ready', blocked: 'Blocked',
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
  modelEmptyHint: 'No matching models. Enter a model ID.',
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
  settings: 'Settings', settingsIntro: 'Settings apply to all executors.', dispatchControl: 'Dispatch controls', saved: 'Saved',
  judgeSettings: 'Review settings', judgeSave: 'Save', judgeReset: 'Restore defaults',
  judgeSource: 'Active source: {source}', judgeFromSettings: 'Saved settings', judgeFromDefaults: 'Defaults',
  judgeLoadError: 'Could not load review settings.', judgeSaveError: 'Could not update review settings.',
  judgeEnabled: 'Enabled', provider: 'Provider', model: 'Model', onUnavailable: 'When unavailable',
  timeoutMs: 'Timeout (ms)', cacheTtlMs: 'Cache (ms)',
  judgeNameError: 'Enter 1–{max} characters.', judgeTimeError: 'Enter a whole number between {min} and {max}.',
  judgePolicyError: 'Choose a valid policy.',
  modelSettings: 'Model defaults', effort: 'Reasoning effort', modelInherit: 'Inherit ({value})', modelDefault: 'Executor default',
  catalogOk: 'Catalog up to date', catalogStale: 'Using cached catalog', catalogError: 'Catalog unavailable',
  catalogUpdatedAt: 'Last updated {time}',
  modelEffortUnavailable: 'Current effort unavailable ({value})',
  modelEffortInheritUnavailable: 'Inherit ({value}, incompatible)',
  modelEffortInheritCompatible: 'Inherit ({value}, compatible)',
  modelEffortInheritUnknown: 'Inherit ({value}, compatibility unknown)',
  modelEffortConflict: '{model} does not support {value}. Available efforts are {choices}.',
  modelEffortCleared: 'Cleared incompatible effort {value} and switched to the inherited effort.',
  modelEffortChanged: '{value} is incompatible with the new model. Switched to {next}.',
  sessionModels: 'Session models', sessionSource: 'Session',
  sessionModelsHint: 'Leave a field blank or select Inherit to use the panel defaults. Changes apply on the next launch for this session.',
  sessionModelsLoadError: 'Could not load session models.', sessionModelsSaveError: 'Could not save session models.',
  sessionModelsConflict: 'Session models changed elsewhere. Load the latest values to continue.',
  modelsHint: 'Leave a field blank or select Inherit to use the configuration. Changes apply on the next launch.',
  modelsLoadError: 'Could not load model defaults.', modelsSaveError: 'Could not save model defaults.',
  modelsConflict: 'Model defaults changed elsewhere. Load the latest values to continue.',
  modelsReload: 'Load latest values', modelsReloadError: 'Could not load the latest values. Try again.', modelLengthError: 'Enter up to {max} characters.',
  effortError: 'Choose a valid reasoning effort.', executionConfig: 'Execution configuration', noExecutionConfig: 'No launch data',
  ticket: 'Dispatch', panelSource: 'Panel', config: 'Configuration', warning: 'Warning', model_reported: 'Executor reported model',
  promptSettings: 'Prompts', promptRevision: 'Revision {revision}', promptTeam: 'Team notes',
  promptBoundary: 'Boundary', promptVerification: 'Verification', promptOverride: 'Override',
  promptHint: 'Overrides apply to all executors from their next launch. The task and report contract are fixed.',
  agyBoundary: 'Antigravity runs in an isolated worktree but has no enforced read-only sandbox. Out-of-scope writes can land before the warning; inspect the diff before merging.',
  promptRestoreSection: 'Restore default', promptReset: 'Reset all',
  promptStale: 'Default updated', promptStaleHint: 'The saved override stays active. Review the new default before choosing what to keep.',
  promptShowDefault: 'View new default', promptUseDefault: 'Use new default', promptKeepText: 'Keep my text',
  promptLoadError: 'Could not load prompt settings.', promptSaveError: 'Could not save prompt settings.',
  promptStaleError: 'A default has changed. Review the flagged overrides before saving.',
  promptConflict: 'Prompt settings changed in another window. Review your draft before using the latest revision.',
  promptUseRevision: 'Use latest revision', promptOverrideError: 'Enter nonblank text of up to {max} characters.',
  promptTeamError: 'Team notes can contain up to {max} characters.',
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
  'view.fleet': 'Fleet', sessionFleet: 'Fleet tickets for this session', sessionEmpty: 'No Fleet tickets in this session',
  openPanel: 'Open Agent Fleet panel',
  otherTickets: 'Other tickets',
  pagination: '{total} tickets · Page {page}/{pages}', previousPage: 'Previous', nextPage: 'Next',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    // The host's conversation module provides this slot via dsh.client.inject.
    'conversation.view': { kind: 'list'; scope: 'session' }
    'conversation.session.header.utilities': { kind: 'list'; scope: 'session' }
  }

  interface SessionStandardProps {
    // DSH's model selection projection is provided at runtime by the session renderer.
    useProjection(key: 'modelSelection'): ModelSelectionProjection | undefined
  }

  interface LocaleNamespaceMap {
    dshFleet: keyof typeof zh
  }
}

type T = TranslateNS<typeof ns>
type TicketList = ReturnType<FleetRuntime['status']>
type TicketRow = TicketList['tickets'][number]
type TicketDetailData = NonNullable<ReturnType<FleetRuntime['detail']>>
type TicketActionBody = AnswerRequest | (RetryRequest & { overrides?: RetryModel }) | AppendInputRequest |
  { reportId: string } | { runKey: string } | { acknowledged: boolean }
type ControlView = ReturnType<FleetRuntime['control']>

class FleetHttpError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly reason?: string) { super(`Fleet HTTP ${status}`) }
}

async function request<T>(path: string, signal: AbortSignal, method = 'GET',
  body?: FleetControlUpdate | JudgeSettingsUpdate | PromptSettingsUpdate | ModelSettingsUpdate | SessionModelSettingsUpdate |
    TicketActionBody | { ticketIds: string[] },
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

function usePolling<T>(path: string | undefined, revision: number, visibleOnly = false, intervalMs = 3_000) {
  const [result, setResult] = useState<{ path: string; data?: T; error: boolean }>()
  const pending = useRef<AbortController | undefined>(undefined)

  const refresh = useCallback(async (method: 'GET' | 'POST' = 'GET') => {
    if (!path || (visibleOnly && document.visibilityState !== 'visible')) return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    try {
      const data = await request<T>(path, controller.signal, method)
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
  }, [path, visibleOnly])

  useEffect(() => {
    if (!path) return
    let timer: ReturnType<typeof setInterval> | undefined
    function stop() {
      clearInterval(timer)
      pending.current?.abort()
    }
    function update() {
      stop()
      if (visibleOnly && document.visibilityState !== 'visible') return
      void refresh()
      timer = setInterval(() => { if (!pending.current) void refresh() }, intervalMs)
    }
    update()
    if (visibleOnly) document.addEventListener('visibilitychange', update)
    return () => {
      stop()
      if (visibleOnly) document.removeEventListener('visibilitychange', update)
    }
  }, [path, refresh, revision, visibleOnly, intervalMs])

  function replaceData(data: T) {
    if (!path) return
    pending.current?.abort()
    setResult({ path, data, error: false })
  }

  const current = result?.path === path ? result : undefined
  return { data: current?.data, error: current?.error ?? false, refresh, replaceData }
}

const stateTones: Record<TicketState, string> = {
  queued: 'neutral', running: 'positive', waiting: 'warning', ready: 'positive',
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
  openPanel: 'M13 5h6v6m0-6-8 8m8 1v5H5V5h5',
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
      {kinds.map((kind) => <AgentLogo key={kind} kind={kind} empty />)}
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
    <p>{t('clusterExternalUnsupported')}</p>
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
    {health && <p>{kinds.map(kind => `${agentLogos[kind].name} · ${t(health.executors[kind].available ? 'detected' : 'undetected')}`).join(' / ')}</p>}
    <p>{t('checkGit')}</p>
    <p>{t('checkExecutor')}</p>
    <p>{t('checkPath')}</p>
    <p>{t('clusterExternalUnsupported')}</p>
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
    [t('queuePaused'), reasons.paused], [t('queueCatalog'), reasons.catalog], [t('queueGlobal'), reasons.global],
    ...kinds.map(kind => [t('queuePool', { kind: agentLogos[kind].name }), reasons[kind]]), [t('queueDispatch'), reasons.dispatch],
  ]
  return <div className="fleet-wrap">
    <p>{t('slots', { used: load.active, limit: limits.maxConcurrent, free: remaining })}
      {' · '}{kinds.map(kind => `${agentLogos[kind].name} ${load.byKind[kind]}/${limits.pools[kind]}`).join(' · ')}</p>
    <p>{t('queueCounts', { queued: load.queued, backoff: backoff.reduce((sum, item) => sum + item.count, 0) })}
      {queue.filter(([, count]) => count).map(([label, count]) => ` · ${label} ×${count}`)}
      {backoff.map(({ code, count }) => ` · ${t('transient')} ${statusLabel(code, t)} ×${count}`)}</p>
    {kinds.map(kind => circuit[kind].open && <p key={kind}>{agentLogos[kind].name} · {t('healthCircuitUntil', {
      until: new Date(circuit[kind].until!).toLocaleString(),
    })}</p>)}
    <p className="fleet-muted">{t('limitsHint')}</p>
    <p className="fleet-muted">{t('repoLimitHint')}</p>
    <p className="fleet-muted">{t('backoffHint')}</p>
  </div>
}

function DispatchSettings({ t, control }: { t: T; control: ReturnType<typeof useDispatchControl> }) {
  const { data, error, draft, setDraft, saving, saveError, setSaveError, saved, save } = control
  const paused = data?.paused
  const pauseLabel = t(paused ? 'resumeDispatch' : 'pauseDispatch')
  return <section className="fleet-settings-section">
    <h2>{t('dispatchControl')}</h2>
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

function JudgeControl({ t, revision }: { t: T; revision: number }) {
  const { data, error, replaceData } = usePolling<JudgeSettingsView>(judgeApi, revision)
  const [draft, setDraft] = useState<{ baseline: JudgeSettings; fields: JudgeDraft }>()
  const [invalidFields, setInvalidFields] = useState<(keyof JudgeDraft)[]>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [saved, showSaved] = useSavedNotice()
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])

  function edit<K extends keyof JudgeDraft>(field: K, value: NonNullable<JudgeDraft[K]>) {
    if (!data) return
    setDraft((current) => ({
      baseline: current?.baseline ?? data.settings,
      fields: { ...current?.fields, [field]: value },
    }))
    setInvalidFields((current) => current.filter((invalid) => invalid !== field))
    setSaveError(false)
  }

  async function save(update?: JudgeSettingsUpdate) {
    if (!data || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setSaving(true)
    setSaveError(false)
    setInvalidFields([])
    try {
      const settings = await request<JudgeSettings>(update ? judgeApi : `${judgeApi}/reset`, controller.signal, 'POST', update)
      if (!controller.signal.aborted) {
        replaceData({ settings, defaults: data.defaults, from: update ? 'settings' : 'defaults' })
        setDraft(undefined)
        showSaved()
      }
    } catch {
      if (!controller.signal.aborted) setSaveError(true)
    } finally {
      pending.current = undefined
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  const baseline = draft?.baseline ?? data?.settings
  const fields = draft?.fields ?? {}
  function timeInput(field: keyof typeof judgeTimeLimits, label: 'timeoutMs' | 'cacheTtlMs') {
    if (!baseline) return
    const { min, max } = judgeTimeLimits[field]
    const invalid = invalidFields.includes(field)
    return <label className="fleet-field">
      {t(label)}
      <input type="number" min={min} max={max} step={1}
        value={fields[field] ?? baseline[field]} aria-invalid={invalid}
        onChange={(event) => edit(field, event.currentTarget.value)} />
      {invalid && <span role="alert"> {t('judgeTimeError', { min: String(min), max: String(max) })}</span>}
    </label>
  }

  return <section className="fleet-settings-section">
    <h2>{t('judgeSettings')}</h2>
    {error && <p className="fleet-error" role="alert">{t('judgeLoadError')}</p>}
    {saveError && <p className="fleet-error" role="alert">{t('judgeSaveError')}</p>}
    {!data && !error && <p role="status">{t('loading')}</p>}
    {data && baseline && <>
      <p className="fleet-muted">{t('judgeSource', { source: t(data.from === 'settings' ? 'judgeFromSettings' : 'judgeFromDefaults') })}</p>
      <form noValidate onSubmit={(event) => {
        event.preventDefault()
        if (!draft) return
        const { update, invalidFields } = parseJudgeDraft(draft.fields)
        if (update) void save(update)
        else setInvalidFields(invalidFields)
      }}>
        <fieldset disabled={saving} className="fleet-fields">
          <legend>L2</legend>
          <label className="fleet-toggle"><input type="checkbox" role="switch" checked={fields.enabled ?? baseline.enabled}
            onChange={(event) => edit('enabled', event.currentTarget.checked)} /> {t('judgeEnabled')}</label>
          {judgeNameFields.map((field) => <label key={field} className="fleet-field">
            {t(field)}
            <input type="text" maxLength={judgeRouteNameMaxLength} value={fields[field] ?? baseline[field]}
              aria-invalid={invalidFields.includes(field)} onChange={(event) => edit(field, event.currentTarget.value)} />
            {invalidFields.includes(field) && <span role="alert"> {t('judgeNameError', { max: String(judgeRouteNameMaxLength) })}</span>}
          </label>)}
          {timeInput('timeoutMs', 'timeoutMs')}
          {timeInput('cacheTtlMs', 'cacheTtlMs')}
          <label className="fleet-field">
            {t('onUnavailable')}
            <select value={fields.onUnavailable ?? baseline.onUnavailable} aria-invalid={invalidFields.includes('onUnavailable')}
              onChange={(event) => edit('onUnavailable', event.currentTarget.value)}>
              {unavailablePolicies.map((policy) => <option key={policy} value={policy}>{t(policy)}</option>)}
            </select>
            {invalidFields.includes('onUnavailable') && <span role="alert"> {t('judgePolicyError')}</span>}
          </label>
        </fieldset>
        <fieldset disabled={saving} className="fleet-fields">
          <legend>L3</legend>
          <label className="fleet-toggle"><input type="checkbox" role="switch" checked={fields.l3Enabled ?? baseline.l3Enabled}
            onChange={(event) => edit('l3Enabled', event.currentTarget.checked)} /> {t('judgeEnabled')}</label>
          {timeInput('l3TimeoutMs', 'timeoutMs')}
        </fieldset>
        <div className="fleet-form-actions">
          <button className="fleet-primary" type="submit" disabled={saving || !draft}>{t('judgeSave')}</button>
          <button type="button" disabled={saving || (!draft && data.from === 'defaults')}
            onClick={() => void save()}>{t('judgeReset')}</button>
          <SavedNotice saved={saved} t={t} />
        </div>
      </form>
    </>}
  </section>
}

function ModelFields({ t, settings, draft, inherited, hasEffort, invalid, edit, catalog, suggestions }: {
  t: T; settings?: ModelOptions; draft?: ModelDraft; inherited: ModelParent
  catalog?: readonly CatalogModel[]; suggestions?: readonly string[]; hasEffort: boolean; invalid?: 'model' | 'effort'
  edit: (changes: ModelDraft) => void
}) {
  const id = useId()
  const [adjustment, setAdjustment] = useState<{ value: string; next: string }>()
  const adjustmentNotice = draft?.effort !== undefined && adjustment
  const model = draft?.model ?? settings?.model ?? ''
  const effort = draft?.effort ?? settings?.effort ?? ''
  const effectiveModel = model.trim() || inherited.model
  const efforts = modelEfforts(catalog, effectiveModel)
  const unknown = !effectiveModel ? 'noModelId' : !catalog?.length ? 'noCatalogData'
    : !catalog.some(entry => entry.id === effectiveModel) ? 'noCatalogModel'
    : !catalogEfforts(catalog, effectiveModel) ? 'noCatalogEffort' : null
  const conflict = hasEffort && modelDraftConflict(catalog, inherited, settings, draft)
  const inheritUnavailable = modelDraftConflict(catalog, inherited, settings, { ...draft, effort: '' })
  const inheritLabel = inheritUnavailable ? 'modelEffortInheritUnavailable'
    : catalogEfforts(catalog, effectiveModel) ? 'modelEffortInheritCompatible' : 'modelEffortInheritUnknown'

  function editModel(next: string) {
    const changed = (next.trim() || inherited.model) !== effectiveModel
    const nextConflict = hasEffort && changed && modelDraftConflict(catalog, inherited, settings, { ...draft, model: next })
    if (nextConflict) {
      setAdjustment({ value: nextConflict.effort, next: '' })
      edit({ model: next, effort: '' })
    } else {
      if (changed) setAdjustment(undefined)
      edit({ model: next })
    }
  }

  return <>
    <ModelInput id={id} label={t('model')} value={model}
      placeholder={t('modelInherit', { value: inherited.model ?? t('modelDefault') })}
      emptyLabel={t('modelEmptyHint')}
      invalid={invalid === 'model'} onChange={editModel} catalog={catalog} suggestions={suggestions} />
    {hasEffort && <div className="fleet-field">
      <label htmlFor={`${id}-effort`}>{t('effort')}</label>
      <select id={`${id}-effort`} value={effort} aria-invalid={invalid === 'effort' || !!conflict}
        aria-describedby={conflict || adjustmentNotice ? `${id}-effort-note` : undefined}
        onChange={(event) => { setAdjustment(undefined); edit({ effort: event.currentTarget.value }) }}>
        {effort && conflict && <option value={effort} disabled hidden>{t('modelEffortUnavailable', { value: effort })}</option>}
        <option value="">{inherited.effort ? t(inheritLabel, { value: inherited.effort }) : t('modelDefault')}</option>
        {efforts.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
      </select>
      {unknown && <small className="fleet-muted">{t(unknown)}</small>}
      {conflict ? <p id={`${id}-effort-note`} className="fleet-error" role="alert">{t('modelEffortConflict', {
        model: conflict.model, value: conflict.effort, choices: conflict.choices.join(', '),
      })}</p> : adjustmentNotice && <p id={`${id}-effort-note`} className="fleet-muted" role="status">
        {t(adjustmentNotice.next ? 'modelEffortChanged' : 'modelEffortCleared', adjustmentNotice)}
      </p>}
    </div>}
  </>
}

function CatalogStatusNote({ t, status }: { t: T; status?: CatalogSourceStatus }) {
  if (!status) return null
  const label = status.state === 'ok' ? 'catalogOk' : status.state === 'stale' ? 'catalogStale' : 'catalogError'
  const updated = status.updatedAt === null ? undefined
    : t('catalogUpdatedAt', { time: new Date(status.updatedAt).toLocaleString() })
  return <small className="fleet-catalog-status fleet-wrap" data-stale={status.state !== 'ok' || undefined}>
    {[t(label), updated, status.error && statusLabel(status.error, t)].filter(Boolean).join(' · ')}
  </small>
}

function httpCode(cause: unknown) {
  return cause instanceof FleetHttpError ? cause.code ?? `HTTP ${cause.status}` : 'network_error'
}

function ModelSettingsGroup({ t, kind, data, replaceData }: {
  t: T; kind: AgentKind; data: ModelSettingsView; replaceData: (data: ModelSettingsView) => void
}) {
  const [draft, setDraft] = useState<{ revision: number; fields: ModelDraft }>()
  const [error, setError] = useState<'modelsConflict' | 'modelsReloadError' | 'modelsSaveError' | 'modelLengthError' | 'effortError'>()
  const [saving, setSaving] = useState(false)
  const [saved, showSaved] = useSavedNotice()
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => pending.current?.abort(), [])
  const settings = data.settings[kind]
  const defaults = data.defaults[kind]
  const hasEffort = 'effort' in defaults
  const [code, setCode] = useState<string>()
  const revisionConflict = error === 'modelsConflict' || error === 'modelsReloadError'
  const conflict = hasEffort && modelDraftConflict(data.catalog?.[kind], defaults, settings, draft?.fields)

  function edit(changes: ModelDraft) {
    setDraft((current) => ({ revision: current?.revision ?? data.revision, fields: { ...current?.fields, ...changes } }))
    if (!revisionConflict) {
      setCode(undefined)
      setError(undefined)
    }
  }

  async function update(changes?: NonNullable<ModelSettingsUpdate[AgentKind]> | null) {
    if (pending.current || (revisionConflict && changes !== undefined)) return
    const controller = new AbortController()
    pending.current = controller
    setSaving(true)
    try {
      const view = changes === undefined
        ? await request<ModelSettingsView>(modelsApi, controller.signal)
        : await request<ModelSettingsView>(modelsApi, controller.signal, 'POST', {
          [kind]: changes, expectedRevision: draft?.revision ?? data.revision,
        })
      if (!controller.signal.aborted) {
        replaceData(view)
        setDraft(undefined)
        setError(undefined)
        if (changes !== undefined) showSaved()
      }
    } catch (cause) {
      if (controller.signal.aborted) return
      setCode(httpCode(cause))
      if (changes === undefined) setError('modelsReloadError')
      else if (cause instanceof FleetHttpError && cause.status === 409) setError('modelsConflict')
      else setError('modelsSaveError')
    } finally {
      pending.current = undefined
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  return <form onSubmit={(event) => {
    event.preventDefault()
    if (!draft || revisionConflict || conflict) return
    const parsed = parseModelDraft(kind, draft.fields)
    if (parsed.changes) void update(parsed.changes)
    else setError(parsed.invalid === 'model' ? 'modelLengthError' : 'effortError')
  }}>
    <fieldset className="fleet-fields fleet-model-group" disabled={saving}>
      <legend>{agentLogos[kind].name}</legend>
      <CatalogStatusNote t={t} status={data.catalogStatus?.[kind]} />
      <ModelFields t={t} settings={settings} draft={draft?.fields} inherited={defaults} hasEffort={hasEffort}
        catalog={data.catalog?.[kind]} suggestions={data.suggestions?.[kind]}
        invalid={error === 'modelLengthError' ? 'model' : error === 'effortError' ? 'effort' : undefined} edit={edit} />
      {error && <p className="fleet-error" role="alert">{error === 'modelLengthError' ? t(error, { max: String(maxModelLength) }) : t(error)} {code && statusLabel(code, t)}</p>}
      <div className="fleet-form-actions">
        <button className="fleet-primary" type="submit" disabled={!draft || revisionConflict || !!conflict}>{t('judgeSave')}</button>
        <button type="button" disabled={revisionConflict || (!settings && !draft)}
          onClick={() => void update(null)}>{t('judgeReset')}</button>
        {revisionConflict && <button type="button" onClick={() => void update()}>{t('modelsReload')}</button>}
        <SavedNotice saved={saved && !revisionConflict} t={t} />
      </div>
    </fieldset>
  </form>
}

function ModelSettingsControl({ t, revision }: { t: T; revision: number }) {
  const { data, error, replaceData } = usePolling<ModelSettingsView>(modelsApi, revision)
  const titleId = useId()
  return <section className="fleet-settings-section" aria-labelledby={titleId}>
    <h2 id={titleId}>{t('modelSettings')}</h2>
    {error && <p className="fleet-error" role="alert">{t('modelsLoadError')}</p>}
    {!data && !error && <p role="status">{t('loading')}</p>}
    {data && <>
      <div className="fleet-model-groups">
        {executorKinds.map((kind) => <ModelSettingsGroup key={kind} {...{ t, kind, data, replaceData }} />)}
      </div>
    </>}
  </section>
}

function sessionModelParent(data: SessionModelSettingsView, kind: AgentKind): ModelParent {
  const defaults = data.defaults[kind]
  const panel: ModelOptions | undefined = data.panel[kind]
  return { model: panel?.model ?? defaults.model, effort: panel?.effort ?? ('effort' in defaults ? defaults.effort : null) }
}

function SessionModelSettingsControl({ t, sessionId, revision }: { t: T; sessionId: string; revision: number }) {
  const [opened, setOpened] = useState(false)
  const query = new URLSearchParams({ session: sessionId })
  const { data, error, replaceData } = usePolling<SessionModelSettingsView>(
    opened ? `${sessionModelsApi}?${query}` : undefined, revision, true,
  )
  const [draft, setDraft] = useState<{ revision: number; groups: SessionModelDraft }>()
  const [code, setCode] = useState<string>()
  const [saveError, setSaveError] = useState<'sessionModelsConflict' | 'modelsReloadError' | 'sessionModelsSaveError' | 'modelLengthError' | 'effortError'>()
  const [invalidKind, setInvalidKind] = useState<AgentKind>()
  const [saving, setSaving] = useState(false)
  const [saved, showSaved] = useSavedNotice()
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => pending.current?.abort(), [])

  function edit(kind: AgentKind, changes: ModelDraft) {
    if (!data) return
    setDraft((current) => ({
      revision: current?.revision ?? data.revision,
      groups: { ...current?.groups, [kind]: { ...current?.groups[kind], ...changes } },
    }))
    if (!conflict) {
      setCode(undefined)
      setSaveError(undefined)
    }
    setInvalidKind(undefined)
  }

  async function update(changes?: ModelSettingsUpdate | null) {
    if (!data || pending.current || (conflict && changes !== undefined)) return
    const controller = new AbortController()
    pending.current = controller
    setSaving(true)
    try {
      const expectedRevision = draft?.revision ?? data.revision
      const path = changes === null ? `${sessionModelsApi}/reset?${query}` : sessionModelsApi
      const body = changes === null ? { expectedRevision } : { session: sessionId, ...changes, expectedRevision }
      const view = changes === undefined
        ? await request<SessionModelSettingsView>(`${sessionModelsApi}?${query}`, controller.signal)
        : await request<SessionModelSettingsView>(path, controller.signal, 'POST', body)
      if (!controller.signal.aborted) {
        replaceData(view)
        setDraft(undefined)
        setSaveError(undefined)
        setInvalidKind(undefined)
        if (changes !== undefined) showSaved()
      }
    } catch (cause) {
      if (controller.signal.aborted) return
      setCode(httpCode(cause))
      if (changes === undefined) setSaveError('modelsReloadError')
      else if (cause instanceof FleetHttpError && cause.status === 409) setSaveError('sessionModelsConflict')
      else setSaveError('sessionModelsSaveError')
    } finally {
      pending.current = undefined
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  const conflict = saveError === 'sessionModelsConflict' || saveError === 'modelsReloadError'
  const incompatibleDraft = data && draft && executorKinds.some(kind => kind !== 'agy' && draft.groups[kind] &&
    modelDraftConflict(data.catalog?.[kind], sessionModelParent(data, kind), data.settings[kind], draft.groups[kind]))
  const invalid = saveError === 'modelLengthError' ? 'model' : saveError === 'effortError' ? 'effort' : undefined
  return <details className="fleet-session-models" onToggle={(event) => {
    if (event.currentTarget.open) setOpened(true)
  }}>
    <summary><Icon name="chevron" />{t('sessionModels')}</summary>
    {error && <p className="fleet-error" role="alert">{t('sessionModelsLoadError')}</p>}
    {opened && !data && !error && <p role="status">{t('loading')}</p>}
    {data && <form onSubmit={(event) => {
      event.preventDefault()
      if (!draft || conflict || incompatibleDraft) return
      const parsed = parseSessionModelDraft(draft.groups)
      if (parsed.changes) void update(parsed.changes)
      else {
        setInvalidKind(parsed.kind)
        setSaveError(parsed.invalid === 'model' ? 'modelLengthError' : 'effortError')
      }
    }}>
      <p className="fleet-muted">{t('sessionModelsHint')}</p>
      <div className="fleet-model-groups">
        {executorKinds.map((kind) =>
          <fieldset key={kind} className="fleet-fields fleet-model-group" disabled={saving}>
            <legend>{agentLogos[kind].name}</legend>
            <CatalogStatusNote t={t} status={data.catalogStatus?.[kind]} />
            <ModelFields t={t} settings={data.settings[kind]} draft={draft?.groups[kind]}
              inherited={sessionModelParent(data, kind)}
              hasEffort={kind !== 'agy'}
              catalog={data.catalog?.[kind]} suggestions={data.suggestions?.[kind]}
              invalid={invalidKind === kind ? invalid : undefined}
              edit={(changes) => edit(kind, changes)} />
            <p className="fleet-muted fleet-model-source">{executionConfigLabel(t, data.effective[kind])}</p>
          </fieldset>)}
      </div>
      {saveError && <p className="fleet-error" role="alert">{saveError === 'modelLengthError'
        ? t(saveError, { max: String(maxModelLength) }) : t(saveError)} {code && statusLabel(code, t)}</p>}
      <div className="fleet-form-actions">
        <button className="fleet-primary" type="submit" disabled={!draft || saving || conflict || incompatibleDraft}>{t('judgeSave')}</button>
        <button type="button" disabled={saving || conflict || (!draft && !Object.keys(data.settings).length)}
          onClick={() => void update(null)}>{t('judgeReset')}</button>
        {conflict && <button type="button" disabled={saving} onClick={() => void update()}>{t('modelsReload')}</button>}
        <SavedNotice saved={saved && !conflict} t={t} />
      </div>
    </form>}
  </details>
}

function PromptSettingsControl({ t, revision }: { t: T; revision: number }) {
  const { data, error, refresh, replaceData } = usePolling<PromptSettingsView>(promptApi, revision)
  const titleId = useId()
  const [draft, setDraft] = useState<PromptSettingsUpdate>()
  const [invalidFields, setInvalidFields] = useState<NonNullable<ReturnType<typeof parsePromptDraft>['invalidFields']>>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<'promptSaveError' | 'promptStaleError' | 'promptConflict'>()
  const [saved, showSaved] = useSavedNotice()
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])

  function edit<K extends 'boundary' | 'verification' | 'teamNotes'>(field: K, value: PromptSettingsUpdate[K]) {
    if (!data) return
    setDraft((current) => ({ expectedRevision: data.settings.revision, ...current, [field]: value }))
    setInvalidFields((current) => current.filter((invalid) => invalid !== field))
    if (saveError !== 'promptConflict') setSaveError(undefined)
  }

  async function save(update: PromptSettingsUpdate, reset = false) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setSaving(true)
    setSaveError(undefined)
    setInvalidFields([])
    try {
      const view = await request<PromptSettingsView>(reset ? `${promptApi}/reset` : promptApi, controller.signal, 'POST', update)
      if (!controller.signal.aborted) {
        replaceData(view)
        setDraft(undefined)
        showSaved()
      }
    } catch (error) {
      if (controller.signal.aborted) return
      const code = error instanceof FleetHttpError ? error.code : undefined
      if (code === 'stale_base' || code === 'revision_conflict') {
        setSaveError(code === 'stale_base' ? 'promptStaleError' : 'promptConflict')
        await refresh()
      } else setSaveError('promptSaveError')
    } finally {
      pending.current = undefined
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  const max = String(maxPromptSectionLength)
  const expectedRevision = draft?.expectedRevision ?? data?.settings.revision
  return <section className="fleet-settings-section fleet-prompt-settings" aria-labelledby={titleId}>
    <h2 id={titleId}>{t('promptSettings')}</h2>
    {error && <p className="fleet-error" role="alert">{t('promptLoadError')}</p>}
    {!data && !error && <p role="status">{t('loading')}</p>}
    {data && <>
      <p className="fleet-muted">
        {t('promptRevision', { revision: String(data.settings.revision) })} · {t('judgeSource', {
          source: t(data.from === 'settings' ? 'judgeFromSettings' : 'judgeFromDefaults'),
        })}
      </p>
      <p className="fleet-muted">{t('promptHint')}</p>
      <form noValidate onSubmit={(event) => {
        event.preventDefault()
        if (!draft) return
        const parsed = parsePromptDraft(draft)
        if (parsed.update) void save(parsed.update)
        else setInvalidFields(parsed.invalidFields)
      }}>
        <label className="fleet-field fleet-prompt-team">
          {t('promptTeam')}
          <textarea rows={3} maxLength={maxPromptSectionLength} disabled={saving}
            value={draft?.teamNotes === null ? '' : draft?.teamNotes ?? data.settings.teamNotes ?? ''}
            aria-invalid={invalidFields.includes('teamNotes')} onChange={(event) => edit('teamNotes', event.currentTarget.value)} />
          {invalidFields.includes('teamNotes') && <span role="alert">{t('promptTeamError', { max })}</span>}
        </label>
        {promptSections.map((section) => {
          const label = t(section === 'boundary' ? 'promptBoundary' : 'promptVerification')
          const override = draft?.[section] === undefined ? data.settings[section] : draft[section]
          const baseVersion = data.defaultVersions[section]
          const stale = isStalePromptOverride(override, baseVersion)
          const invalid = invalidFields.includes(section)
          return <fieldset key={section} className="fleet-fields fleet-prompt-section" disabled={saving}>
            <legend>{label}</legend>
            <label className="fleet-toggle">
              <input type="checkbox" role="switch" checked={!!override}
                onChange={(event) => edit(section, event.currentTarget.checked ? { text: data.defaults[section], baseVersion } : null)} />
              {t('promptOverride')}
            </label>
            {override && <>
              <textarea rows={3} maxLength={maxPromptSectionLength} aria-label={label}
                aria-invalid={invalid} value={override.text}
                onChange={(event) => edit(section, { ...override, text: event.currentTarget.value })} />
              {invalid && <p className="fleet-error" role="alert">{t('promptOverrideError', { max })}</p>}
              {stale && <div className="fleet-prompt-update">
                <span className="fleet-pill" data-tone="warning">{t('promptStale')}</span>
                <p className="fleet-muted">{t('promptStaleHint')}</p>
                <details>
                  <summary>{t('promptShowDefault')}</summary>
                  <p className="fleet-prompt-default">{data.defaults[section]}</p>
                </details>
              </div>}
              <div className="fleet-prompt-actions">
                <button type="button" onClick={() => edit(section, null)}>
                  {t(stale ? 'promptUseDefault' : 'promptRestoreSection')}
                </button>
                {stale && <button type="button" onClick={() => edit(section, { ...override, baseVersion })}>
                  {t('promptKeepText')}
                </button>}
              </div>
            </>}
          </fieldset>
        })}
        {saveError && <p className="fleet-error" role="alert">{t(saveError)}</p>}
        <div className="fleet-form-actions">
          <button className="fleet-primary" type="submit" disabled={saving || !draft}>{t('judgeSave')}</button>
          <button type="button" disabled={saving || (!draft && data.from === 'defaults')}
            onClick={() => void save({ expectedRevision }, true)}>{t('promptReset')}</button>
          {saveError === 'promptConflict' && draft && expectedRevision !== data.settings.revision &&
            <button type="button" disabled={saving} onClick={() => {
              setDraft({ ...draft, expectedRevision: data.settings.revision })
              setSaveError(undefined)
            }}>{t('promptUseRevision')}</button>}
          <SavedNotice saved={saved} t={t} />
        </div>
      </form>
    </>}
  </section>
}

function actorLabel(actor: string) {
  return Object.hasOwn(agentLogos, actor) ? agentLogos[actor as AgentKind].name : actor
}

function executorLabel({ kind, fallbackFrom }: Pick<TicketRow, 'kind' | 'fallbackFrom'>) {
  return fallbackFrom ? `${agentLogos[kind].name} ← ${agentLogos[fallbackFrom].name}` : agentLogos[kind].name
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
  return <section className="fleet-review fleet-report-section fleet-cluster-card">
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
          {report.artifacts.map(({ path, kind }, index) => {
            const url = URL.canParse(path) ? new URL(path) : undefined
            return <li key={index}>
              <span className="fleet-tag">{kind}</span>
              {url && (url.protocol === 'https:' || url.protocol === 'http:')
                ? <a href={url.href} target="_blank" rel="noreferrer">{path}</a>
                : <><code>{path}</code><button type="button" onClick={() => void copyPath(path)}>{t('copyPath')}</button></>}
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

function RetryModelForm({ t, kind, config, disabled, submit }: {
  t: T; kind: AgentKind; config: NonNullable<TicketDetailData['retryModel']>; disabled: boolean
  submit: (overrides: RetryModel) => void
}) {
  const { settings, inherited, catalog, status } = config
  const [draft, setDraft] = useState<ModelDraft>({ model: settings.model ?? '', effort: settings.effort ?? '' })
  const [open, setOpen] = useState(() => !!modelDraftConflict(catalog, inherited, settings))
  const { changes, invalid } = parseModelDraft(kind, draft)
  const overrides = changes && { model: changes.model ?? null, effort: changes.effort }
  const conflict = kind !== 'agy' && modelDraftConflict(catalog, inherited, settings, draft)
  return <details className="fleet-follow-up" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('retryModel')}</summary>
    <form onSubmit={event => {
      event.preventDefault()
      if (overrides && !conflict && !disabled) submit(overrides)
    }}>
      <fieldset className="fleet-fields fleet-model-group" disabled={disabled}>
        <legend>{agentLogos[kind].name}</legend>
        <CatalogStatusNote t={t} status={status} />
        <ModelFields t={t} draft={draft} inherited={inherited} catalog={catalog} hasEffort={kind !== 'agy'}
          invalid={invalid} edit={changes => setDraft({ ...draft, ...changes })} />
        {overrides && <p className="fleet-wrap">{t('nextConfig')} · {executionConfigLabel(t, retryPreview(inherited, overrides))}</p>}
        <div className="fleet-form-actions">
          <button type="button" onClick={() => setDraft({ model: '', effort: '' })}>{t('clearOverride')}</button>
          <button type="submit" className="fleet-primary" disabled={!overrides || !!conflict}>{t('retryModel')}</button>
        </div>
      </fieldset>
    </form>
  </details>
}

function PermissionSummary({ t, data: { ticket, permissions } }: { t: T; data: TicketDetailData }) {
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
      <label className="fleet-field">{t('clusterGeneration')}
        <select value={generation} onChange={event => {
          const value = Number(event.currentTarget.value)
          setSelected(value === ticket.generation ? undefined : value)
        }}>
          {[...new Set([ticket.generation, ...permissions.map(entry => entry.generation)])].map(value =>
            <option key={value} value={value}>{t('generation', { generation: String(value) })}</option>)}
        </select>
      </label>
      <p>{agentLogos[run?.kind ?? ticket.kind].name} · {t('scope')} · {scope ? t(scope === 'read-only' ? 'readOnly' : 'writable') : t('noExecutionConfig')}</p>
      <p>{t('sandbox')} · {snapshot?.sandbox === 'tool-policy' ? t('toolPolicy') : snapshot?.sandbox ?? t('noExecutionConfig')}
        {mode && ` · Codex ${t(modeLabels[mode])}`}</p>
      <p>{t('tempRoots')} · {roots === null ? t('executorManaged') : roots ? roots.join(' · ') || t('noWrites') : t('noExecutionConfig')}</p>
      <p>{t('delegateRevision')} · {ticket.policyRevision ?? t('unknownRevision')}
        {' · '}{t('judgeRevision')} · {snapshot?.judgeRevision ?? t('unknownRevision')}</p>
      <p>{t('latestVerdict')} · {verdict ? <>
        {verdict.tier} · {verdict.tool} · <strong>{t(verdict.decision)}</strong>
        {verdict.revision != null && ` · ${t('promptRevision', { revision: String(verdict.revision) })}`}
        {verdict.tier === 'L0' && ` · ${t(verdict.decision === 'allow' ? 'ruleAllowed' : 'ruleDenied')}`}
        {' · '}{verdict.reason === 'stale_verdict' ? t('staleVerdict') : verdict.reason}
      </> : t(mode ? 'codexVerdict' : 'noVerdict')}</p>
    </div>
  </section>
}

function TicketDetail({ row, t, onChange, revision, visibleOnly = false }: {
  row: TicketRow; t: T; onChange: (notice?: QueuedNotice, keepDetail?: boolean) => void; revision: number; visibleOnly?: boolean
}) {
  const path = `${api}/${encodeURIComponent(row.id)}`
  const { data, error, refresh } = usePolling<TicketDetailData>(path, revision, visibleOnly)
  const [saving, setSaving] = useState<TicketAction>()
  const [feedback, setFeedback] = useState<{ action: TicketAction; text: string; error?: boolean }>()
  const [draft, setDraft] = useState<{ attentionId: string; answer: string }>()
  const [inputDraft, setInputDraft] = useState<{ generation: number; text: string }>()
  const [continuedGeneration, setContinuedGeneration] = useState<number>()
  const lastAnswer = useRef<AnswerRequest | undefined>(undefined)
  const lastContinuation = useRef<{ action: 'retry' | 'input'; generation: number; requestId: string; payload: string } | undefined>(undefined)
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

  function submitContinuation(action: 'retry' | 'input', text?: string, overrides?: RetryModel) {
    if (pending.current || continuationDisabled || !data) return
    if (action === 'input' && (!text?.trim() || text.length > maxInputLength)) return
    const { generation } = data.ticket
    const previous = lastContinuation.current
    const payload = JSON.stringify({ text, overrides })
    const requestId = previous?.action === action && previous.generation === generation && previous.payload === payload
      ? previous.requestId : crypto.randomUUID()
    lastContinuation.current = { action, generation, requestId, payload }
    void mutate(action, { ...expectedRun, requestId, text, overrides })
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
            {stage && <Pill tone={stageTones[stage]}>{t(stage)}</Pill>}
            {current.acknowledged && <Pill tone="neutral">{t('ignored')}</Pill>}
            <Pill tone={stateTones[latestState]}>{t(latestState)}</Pill>
            <span className="fleet-executor">{executorLabel(data?.ticket ?? row)}</span>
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
            {saving === 'retry' ? t('continuing') : t('retryUnchanged')}
          </button>
        </div>}
        {action?.kind === 'retry' && data.retryModel && <RetryModelForm key={data.ticket.generation}
          t={t} kind={data.ticket.kind} config={data.retryModel} disabled={continuationDisabled}
          submit={overrides => submitContinuation('retry', undefined, overrides)} />}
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
  tickets?: readonly TicketRow[]; groups?: readonly { stage: TicketStage | null; tickets: readonly TicketRow[] }[]
  batch?: { checked: ReadonlySet<string>; disabled: boolean; toggle: (id: string) => void }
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
        <span className={state === 'waiting' ? 'fleet-state fleet-pill' : 'fleet-state'} data-tone={stateTones[state]}>
          {t(state)}{row.fallbackFrom && <span className="fleet-fallback">{executorLabel(row)}</span>}
        </span>
        <span>#{id.slice(0, 8)}</span>
        <span>{t('clusterGeneration')} {row.generation}</span>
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
    if (!batch) return option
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
    {groups ? groups.map(({ stage, tickets }) => <div key={stage ?? 'other'} role="group" aria-label={t(stage ?? 'otherTickets')}>
      <div className="fleet-group-heading" aria-hidden="true">
        <span className="fleet-group-dot" data-tone={stage ? stageTones[stage] : 'neutral'} />
        {t(stage ?? 'otherTickets')} <span className="fleet-count">{tickets.length}</span>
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
          label = t(labels[issue.reason ?? 'probe_failed'], { kind: agentLogos[issue.kind].name })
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

function useTicketFocus(open: boolean, detailId?: string, directId?: string) {
  const list = useRef<HTMLElement>(null)
  const detail = useRef<HTMLElement>(null)
  const last = useRef<{ open: boolean; detailId?: string; directId?: string }>({ open: false })
  const back = useRef<HTMLButtonElement>(null)
  const previous = useRef<{ listbox: HTMLElement; scroll: { element: HTMLElement; top: number }[] } | undefined>(undefined)
  function rememberList(listbox: HTMLElement | null) {
    if (!listbox) return
    const scroll = [listbox, listbox.closest<HTMLElement>('.fleet-panel'), listbox.closest<HTMLElement>('[data-conversation-scroll]')]
      .flatMap(element => element ? [{ element, top: element.scrollTop }] : [])
    previous.current = { listbox, scroll }
  }

  useLayoutEffect(() => {
    const before = last.current
    last.current = { open, detailId, directId }
    if (open) {
      if (detail.current?.querySelector(':focus') && detailId === before.detailId) return
      const panel = back.current?.closest<HTMLElement>('.fleet-panel')
      const conversation = panel?.closest<HTMLElement>('[data-conversation-scroll]')
      if (panel) panel.scrollTop = 0
      if (conversation) conversation.scrollTop = 0
      back.current?.focus({ preventScroll: true })
    } else if (detailId) {
      const direct = directId && (directId !== before.directId || detailId !== before.detailId)
      if (direct || (before.open && document.activeElement === document.body)) detail.current?.focus()
    } else if (before.open || (before.detailId && document.activeElement === document.body)) {
      const saved = previous.current
      previous.current = undefined
      if (!list.current || list.current.closest('[hidden]')) return
      for (const { element, top } of saved?.scroll ?? []) element.scrollTop = top
      const target = list.current.querySelector<HTMLElement>('[role="listbox"]') ?? list.current
      target.focus({ preventScroll: target === saved?.listbox })
    }
  }, [open, detailId, directId])

  return { back, rememberList, list, detail }
}

function Panel({ t, ticketTarget }: { t: T; ticketTarget?: { id: string } }) {
  const [revision, setRevision] = useState(0)
  const tabsId = useId()
  const [activeTab, setActiveTab] = useState<PanelTab>('needs')
  const [listTab, setListTab] = useState<'needs' | 'tickets'>('needs')
  const [filters, setFilters] = useState<TicketFilters>(initialTicketFilters)
  const [needsOffset, setNeedsOffset] = useState(0)
  const [search, setSearch] = useState('')
  const [composing, setComposing] = useState(false)
  const pendingView = listTab === 'needs'
  const query = ticketFiltersForTab(listTab, filters, needsOffset)
  const queryString = ticketQueryString(query)
  const { data, error, refresh: refreshTickets } = usePolling<TicketList>(`${api}?${queryString}&includeRepos=true`, revision)
  const unfilteredNeeds = pendingView && filters.kind === 'all' && !filters.repo && !filters.q
  const { data: needs } = usePolling<TicketList>(unfilteredNeeds ? undefined : `${api}?needs=true&limit=1`, revision)
  const needsCount = (unfilteredNeeds ? data : needs)?.total
  const [selected, setSelected] = useState<string>()
  const [directId, setDirectId] = useState<string>()
  const direct = usePolling<TicketList>(directId ? `${api}?ticketId=${encodeURIComponent(directId)}&limit=1` : undefined, revision)
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchFeedback, setBatchFeedback] = useState<{ text: string; error?: boolean; read?: number }>()
  const batchRequest = useRef<AbortController | undefined>(undefined)
  const emptyState = ticketEmptyState(query, data?.repos, !!batchFeedback?.read)
  const [continuedRow, setContinuedRow] = useState<TicketRow>()
  const control = useDispatchControl(revision, refresh)
  const { data: health, refresh: refreshHealth } = usePolling<FleetHealth>(healthApi, 0, true, 30_000)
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
    setDirectId(undefined)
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

  useEffect(() => {
    if (!ticketTarget) return
    setDirectId(ticketTarget.id)
    setActiveTab('tickets')
    setListTab('tickets')
    setSelected(undefined)
    setContinuedRow(undefined)
  }, [ticketTarget])

  function selectTab(tab: PanelTab) {
    setActiveTab(tab)
    if (tab !== 'settings') {
      if (tab !== listTab) {
        setContinuedRow(undefined)
        setDirectId(undefined)
      }
      setListTab(tab)
    }
  }

  function changeFilters(update: Partial<Pick<TicketFilters, 'kind' | 'repo' | 'limit'> & { state: TicketFilterState }>) {
    setContinuedRow(undefined)
    setDirectId(undefined)
    if (update.state === undefined) setNeedsOffset(0)
    setFilters((current) => ({ ...current, ...update, offset: 0 }))
  }

  function clearFilters() {
    selectTab('tickets')
    setSearch('')
    setFilters(clearedTicketFilters)
    setNeedsOffset(0)
    setDirectId(undefined)
    setContinuedRow(undefined)
    setSelected(undefined)
  }

  function changePage(nextOffset: number) {
    setDirectId(undefined)
    setContinuedRow(undefined)
    if (pendingView) setNeedsOffset(nextOffset)
    else setFilters((current) => ({ ...current, offset: nextOffset }))
  }

  function applyHealthFilter({ tab, ...update }: ReturnType<typeof healthTicketFilters>) {
    selectTab(tab)
    setDirectId(undefined)
    setContinuedRow(undefined)
    setSelected(undefined)
    setSearch('')
    if (filters.kind !== update.kind || filters.repo || filters.q !== update.q) setNeedsOffset(0)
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
  const listedRow = tickets.find((row) => row.id === (directId ?? selected))
  const selectedRow = direct.data?.tickets[0] ?? listedRow ?? (continuedRow?.id === selected ? continuedRow : undefined)
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const narrow = useNarrow('panel', panel)
  const mobileDetail = narrow && activeTab !== 'settings' && !!selectedRow
  const { back, rememberList, list, detail } = useTicketFocus(mobileDetail, selectedRow?.id, directId)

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
          <div>
            {t('title') !== t('panel') && <p className="fleet-eyebrow">{t('panel')}</p>}
            <h1>{t('title')}</h1>
          </div>
          <div className="fleet-header-actions">
            {load && <div className="fleet-load" title={kinds.map((kind) => `${agentLogos[kind].name} ${load.byKind[kind]}`).join(' · ')}>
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
        </header>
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
              {kinds.map((kind) => <option key={kind} value={kind}>{agentLogos[kind].name}</option>)}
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
        {directId && (direct.error || (direct.data && !direct.data.total)) && <ErrorBanner t={t} onRetry={() => void direct.refresh()} />}
        {directId && !direct.data && !direct.error && <p role="status">{t('loading')}</p>}
        {!directId && !selectedRow && tickets.length > 0 && <p className="fleet-selection-hint">{t('selectTicket')}</p>}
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
            {data && data.total === 0 && !error && !directId && <EmptyState icon={emptyState === 'noTickets' ? 'agents' : 'inbox'}
              title={t(emptyState)} hint={emptyState === 'noTickets' ? undefined : t(emptyState === 'emptyAll' ? 'emptyFilterHelp' : 'emptyHelp')}>
              {emptyState === 'noTickets' ? <FirstTicket t={t} health={health} onSettings={() => selectTab('settings')} />
                : emptyState === 'emptyAll' && <button type="button" onClick={clearFilters}>{t('clearFilters')}</button>}
            </EmptyState>}
            <TicketRows tickets={tickets} groups={groups} selectedId={listedRow?.id} narrow={narrow}
              batch={{ checked, disabled: batchDisabled, toggle: id => changeSelection(toggleTicket(checked, id)) }}
              onSelect={(id, listbox) => {
                if (id) rememberList(listbox)
                setDirectId(undefined)
                setContinuedRow(narrow ? tickets.find(row => row.id === id) : undefined)
                setSelected(id)
              }} t={t} />
            {data && data.total > filters.limit && <TicketPagination total={data.total} offset={offset} limit={filters.limit} onPage={changePage} t={t} />}
          </section>
          {selectedRow && <section ref={detail} tabIndex={-1} className="fleet-detail" aria-label={t('detail')}>
            {mobileDetail && <button className="fleet-detail-back" ref={back} type="button"
              onClick={() => { setSelected(undefined); setDirectId(undefined); setContinuedRow(undefined) }}><Icon name="back" />{t('backToTickets')}</button>}
            <TicketDetail key={selectedRow.id} row={selectedRow} t={t} onChange={refresh} revision={revision} />
          </section>}
        </div>
      </div>
      <div id={tabPanelId(inactiveListTab)} role="tabpanel" aria-labelledby={tabId(inactiveListTab)} hidden />
      <div id={tabPanelId('settings')} className="fleet-tabpanel fleet-settings-page" role="tabpanel"
        aria-labelledby={tabId('settings')} hidden={activeTab !== 'settings'} tabIndex={0}>
        <details className="fleet-usage-notes">
          <summary>{t('usageNotes')}</summary>
          <p className="fleet-muted">{t('settingsIntro')}</p>
          <p className="fleet-muted">{t('clusterExternalUnsupported')}</p>
          <p className="fleet-muted">{t('modelsHint')}</p>
        </details>
        <DispatchSettings t={t} control={control} />
        <ModelSettingsControl t={t} revision={revision} />
        <PromptSettingsControl t={t} revision={revision} />
        <JudgeControl t={t} revision={revision} />
      </div>
    </div>
  </main>
}

function SessionFleetView({ sessionId, openPanel, t }: { sessionId: string; openPanel: () => void; t: T }) {
  const [revision, setRevision] = useState(0)
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState<string>()
  const [queuedNotice, setQueuedNotice] = useState<QueuedNotice>()
  const session = new URLSearchParams({ session: sessionId }).toString()
  const limit = 20
  const { data, error, refresh: refreshTickets } = usePolling<TicketList>(
    `${api}?${session}&offset=${offset}&limit=${limit}`, revision, true,
  )
  const needs = usePolling<TicketList>(`${api}?${session}&needs=true&limit=1`, revision, true)
  const groups = groupSessionTickets(data?.tickets ?? [], sessionId)
  const rows = groups.flatMap((group) => group.tickets)
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const narrow = useNarrow('panel', panel)
  const [mobileRow, setMobileRow] = useState<TicketRow>()
  const listedRow = rows.find(row => row.id === selected)
  const selectedRow = listedRow ?? (narrow ? mobileRow : undefined)
  const mobileDetail = narrow && !!selectedRow
  const { back, rememberList, list, detail } = useTicketFocus(mobileDetail, selectedRow?.id)

  function refresh(notice?: QueuedNotice) {
    setQueuedNotice(notice)
    setRevision((value) => value + 1)
  }

  return <section className="fleet-panel fleet-session" ref={setPanel} data-narrow={narrow || undefined} data-mobile-detail={mobileDetail || undefined} aria-label={t('sessionFleet')}>
    <div className="fleet-shell">
      <header className="fleet-header fleet-chrome">
        <h2>{t('sessionFleet')}</h2>
        <div className="fleet-header-actions">
          {needs.data && <Pill tone={needs.data.total ? 'warning' : 'neutral'}>{t('needs')} {needs.data.total}</Pill>}
          <button type="button" className="fleet-icon-button" aria-label={t('refresh')} title={t('refresh')} onClick={() => refresh()}>
            <Icon name="refresh" />
          </button>
          <button type="button" className="fleet-open-panel" onClick={openPanel} title={t('openPanel')} aria-label={t('openPanel')}>
            <span>{t('openPanel')}</span><Icon name="openPanel" />
          </button>
        </div>
      </header>
      <SessionModelSettingsControl {...{ t, sessionId, revision }} />
      <QueueNotice notice={queuedNotice} t={t} />
      <div className="fleet-grid">
        <section ref={list} tabIndex={-1} className="fleet-list" aria-label={t('tickets')}>
          {error && <ErrorBanner t={t} onRetry={() => void refreshTickets()} />}
          {!data && !error && <TicketListLoading t={t} />}
          {data && data.total === 0 && !error && <EmptyState icon="agents" title={t('sessionEmpty')}>
            <DispatchHelp t={t} />
          </EmptyState>}
          <TicketRows groups={groups} selectedId={listedRow?.id} narrow={narrow} onSelect={(id, listbox) => {
            if (id) rememberList(listbox)
            setMobileRow(narrow ? rows.find(row => row.id === id) : undefined)
            setSelected(id)
          }} t={t} />
          {data && data.total > limit && <TicketPagination total={data.total} offset={offset} limit={limit} t={t}
            onPage={(nextOffset) => {
              setSelected(undefined)
              setOffset(nextOffset)
            }} />}
        </section>
        {selectedRow && <section ref={detail} tabIndex={-1} className="fleet-detail" aria-label={t('detail')}>
          {mobileDetail && <button className="fleet-detail-back" ref={back} type="button"
            onClick={() => { setSelected(undefined); setMobileRow(undefined) }}><Icon name="back" />{t('backToTickets')}</button>}
          <TicketDetail key={selectedRow.id} row={selectedRow} t={t} onChange={refresh} revision={revision} visibleOnly />
        </section>}
      </div>
    </div>
  </section>
}

function FleetIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinejoin="round" aria-hidden>
    <path d="M12 3l4 7-4 2-4-2 4-7ZM5 12l4 7-4 2-3-2 3-7Zm14 0 3 7-3 2-4-2 4-7Z" />
  </svg>
}

export const inject = ['slots', 'locale', 'layout', 'sidebarRight', 'sidebarRightTabs']

function ClusterTicketDetails({ useTabInfo, sessionId, openPanel, hideDetail, t }: PropsRuntime<'sidebar.right.pane.tab'> & {
  sessionId: string; openPanel: (ticketId: string) => void; hideDetail: (tabId: TabId) => void; t: T
}) {
  const { tab } = useTabInfo()
  const section = useRef<HTMLElement>(null)
  const params = tab.navigation.params
  const ticketId = params && 'ticketId' in params && params.sessionId === sessionId ? params.ticketId : undefined
  useEffect(() => {
    if (tab.visible && ticketId) section.current?.focus({ preventScroll: true })
  }, [tab.visible, tab.navigation.revision, ticketId])
  return <section ref={section} className="fleet-cluster-detail" aria-label={t('clusterDetail')} tabIndex={-1}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposing(event.nativeEvent) || !tab.visible) return
      event.preventDefault()
      event.stopPropagation()
      hideDetail(tab.id)
      document.querySelector<HTMLButtonElement>('.fleet-cluster-toggle')?.focus({ preventScroll: true })
    }}>
    <ClusterTicketContent key={ticketId} ticketId={tab.visible ? ticketId : undefined} openPanel={openPanel} t={t} />
  </section>
}

function ClusterTicketContent({ ticketId, openPanel, openSidebar, t }: {
  ticketId?: string; openPanel: (ticketId: string) => void; openSidebar?: () => void; t: T
}) {
  const { data, error, refresh } = usePolling<TicketDetailData>(
    ticketId ? `${api}/${encodeURIComponent(ticketId)}` : undefined, 0, true)
  const historical = data && historicalReport(data.ticket, data.report)
  const report = historical ? null : data?.report
  const recent = data ? [
    ...data.trace.slice(0, 5).map((event, index) => ({
      at: event.at, key: `trace-${event.at}-${index}`, label: t(event.event), detail: traceMetadata(event, t),
    })),
    ...data.audit.slice(0, 5).map((entry, index) => ({
      at: entry.createdAt, key: `audit-${entry.createdAt}-${index}`, label: statusLabel(entry.action, t),
      detail: [actorLabel(entry.actor), entry.detail].filter(Boolean).join(' · '),
    })),
  ].sort((a, b) => b.at - a.at).slice(0, 5) : []
  const ticket = data?.ticket
  const nextAction = data?.action && data.action.kind !== 'cancel'
    ? data.action.disabledReason ?? (data.action.kind === 'input' ? 'appendInput'
      : data.action.kind === 'answer' ? 'answerAction' : data.action.kind) : null
  const status = ticket ? clusterStatus({ state: ticket.state, stage: data?.attention ? 'attention' : null }) : undefined
  const facts = ticket && data ? [
    { label: t('clusterGeneration'), value: String(ticket.generation) },
    { label: t('runTime'), value: data.runElapsedMs == null ? '—' : clusterElapsed(data.runElapsedMs) },
    { label: t('totalTime'), value: clusterElapsed(data.elapsedMs) },
    ...(ticket.fallbackFrom ? [{ label: t('clusterFallback'), value: agentLogos[ticket.fallbackFrom].name }] : []),
  ] : []

  return <>
    <div className="fleet-cluster-detail-content" tabIndex={ticketId ? 0 : undefined}>
      {error && <div className="fleet-cluster-error" role="alert">
        <span>{t('loadError')}</span><button type="button" onClick={() => void refresh()}>{t('retry')}</button>
      </div>}
      {ticketId && !data && !error && <div className="fleet-cluster-skeleton" role="status" aria-label={t('loading')}>
        <span /><span /><span />
      </div>}
      {data && ticket && <>
        <header className="fleet-cluster-detail-hero">
          <span className="fleet-cluster-avatar fleet-cluster-avatar-lg" data-kind={ticket.kind}
            data-running={ticket.state === 'running' || undefined} aria-hidden="true">
            <img className="fleet-cluster-avatar-logo" src={agentLogos[ticket.kind].src} alt="" />
          </span>
          <div className="fleet-cluster-detail-title">
            <code>{ticket.id}</code>
            <h2>{ticket.title}</h2>
            <p>{ticketModeLabel(ticket.mode, t)} · {agentLogos[ticket.kind].name} · {clusterConfig(data.executionConfig, t('clusterInherited'))}</p>
          </div>
          {status && <span className="fleet-cluster-detail-status" data-status={status}>
            <span className="fleet-cluster-status" data-status={status} aria-hidden="true" />
            {t(status)}
          </span>}
        </header>
        <div className="fleet-cluster-facts">
          {facts.map(fact => <div key={fact.label}>
            <span>{fact.label}</span><strong>{fact.value}</strong>
          </div>)}
        </div>
        {(ticket.state === 'running' || ticket.state === 'queued') && <section className="fleet-cluster-card">
          <h3>{t('progress')}</h3>
          <p className="fleet-cluster-summary">{data.progressSummary || (ticket.state === 'queued' ? t('queued') : t('noProgress'))}</p>
        </section>}
        {(nextAction || report?.next) && <section className="fleet-cluster-card">
          <h3>{t('next')}{nextAction && ` · ${t(nextAction)}`}</h3>
          {data.attention && <p className="fleet-cluster-summary">{data.attention.question}</p>}
          {report?.next && <p className="fleet-cluster-summary">{report.next}</p>}
        </section>}
        <ReviewCard data={data} t={t} />
        {historical && data.report && <details className="fleet-cluster-card">
          <summary>{t('history')} · {reportRunLabel(t, data.report)}</summary>
          <p className="fleet-cluster-summary">{data.report.summary}</p>
        </details>}
        {report && <section className="fleet-cluster-card">
          <h3>{t('report')}</h3>
          <p className="fleet-muted fleet-wrap">{reportRunLabel(t, report)}</p>
          <p className="fleet-cluster-summary">{report.summary}</p>
          {report.plan && <PlanDetails plan={report.plan} t={t} />}
        </section>}
        {!!report?.tests?.length && <section className="fleet-cluster-card">
          <h3>{t('tests')}</h3>
          <ul className="fleet-cluster-tests">
            {report.tests.map(({ command, exitCode }, index) => <li key={index}>
              <code>{command}</code>
              <span data-passed={exitCode === 0} aria-label={`${t('exitCode')} ${exitCode}`}>{exitCode}</span>
            </li>)}
          </ul>
        </section>}
        {!!recent.length && <section className="fleet-cluster-card">
          <h3>{t('clusterEvents')}</h3>
          <ul className="fleet-cluster-events">
            {recent.map(({ at, key, label, detail }) => {
              const date = new Date(at)
              return <li key={key}>
                <time dateTime={date.toISOString()} title={date.toLocaleString()}>
                  {date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                </time>{' '}<strong>{label}</strong>{detail && ` · ${detail}`}
              </li>
            })}
          </ul>
        </section>}
      </>}
    </div>
    {ticketId && <footer>
      <button type="button" onClick={() => openPanel(ticketId)}>{t('clusterOpen')}</button>
      {openSidebar && <button type="button" onClick={openSidebar}>{t('clusterOpenSidebar')}</button>}
    </footer>}
  </>
}

function SessionCluster({ sessionId, useProjection, openDetail, closeDetail, openPanel, t }:
  PropsRuntime<'conversation.session.header.utilities'> & {
    sessionId: string; openDetail: (id: string) => void; closeDetail: () => void; openPanel: (ticketId: string) => void; t: T
  }) {
  const selection = useProjection('modelSelection')
  const model = selection?.next ?? selection?.lastUsed
  const params = new URLSearchParams({ session: sessionId })
  const query = new URLSearchParams(params)
  query.set('limit', '50')
  query.set('cluster', 'true')
  const { data } = usePolling<TicketList>(`${api}?${query}`, 0, true)
  const { data: external, error: externalError, refresh: retryExternal } = usePolling<ExternalRuns>('/fleet/api/external', 0, true)
  const { visible: showCluster, showExternal, unavailable } = clusterVisibility(data?.tickets.length ?? 0, external, externalError)
  const models = usePolling<SessionModelSettingsView>(showCluster && !model ? `${sessionModelsApi}?${params}` : undefined, 0, true)
  if (!showCluster) return null
  const sessionModel = model ? [model.model, model.reasoningEffort].filter(Boolean).join(' · ') : undefined
  return <FleetCluster tickets={data?.tickets ?? []} total={data?.total ?? 0} working={data?.running}
    external={showExternal ? external : undefined} externalIssue={unavailable ? t('clusterExternalUnavailable') : undefined}
    retryExternal={() => void retryExternal()} sessionModel={sessionModel} fleetDefault={models.data?.effective.ds}
    t={t} closeDetail={closeDetail}
    renderDetail={(ticketId, narrow) => <ClusterTicketContent key={ticketId} ticketId={ticketId} openPanel={openPanel}
      openSidebar={narrow ? undefined : () => openDetail(ticketId)} t={t} />} />
}

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(ns, { zh, en }), 'dsh-fleet: dictionaries')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = panelStyles
    document.head.append(style)
    const cleanTabs = decorateConversationTabs()
    return () => {
      cleanTabs()
      style.remove()
    }
  }, 'dsh-fleet: panel styles')
  const t = ctx.locale.bind(ns)
  const panelNavigation = new EventTarget()
  let ticketTarget: { id: string } | undefined
  const subscribe = (change: () => void) => {
    panelNavigation.addEventListener('change', change)
    return () => panelNavigation.removeEventListener('change', change)
  }
  const getTicketTarget = () => ticketTarget
  function openPanel(id: string) {
    ticketTarget = { id }
    panelNavigation.dispatchEvent(new Event('change'))
    ctx.layout.selectPanel(panelId)
  }
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: clusterTabId, kind: clusterTabKind, priority: 'builtin', title: () => t('clusterDetail'),
  }), 'dsh-fleet: cluster detail tab')
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: clusterTabId, locale: ns,
    inject: (sessionId) => ({ sessionId, openPanel, hideDetail: (tabId: TabId) => ctx.sidebarRight.hide(tabId) }),
  }, ClusterTicketDetails))
  ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: clusterTabId, locale: ns,
  }, ({ t }) => <>{t('clusterDetail')}</>))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panelId, locale: ns, inject: () => ({}) },
    function FleetPanel({ t }) {
      const target = useSyncExternalStore(subscribe, getTicketTarget)
      useEffect(() => {
        if (target && ticketTarget === target) {
          ticketTarget = undefined
          panelNavigation.dispatchEvent(new Event('change'))
        }
      }, [target])
      return <Panel t={t} ticketTarget={target} />
    }))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'fleet-quota', locale: ns,
  }, function SidebarQuota({ wide, t }) {
    const quota = usePolling<FleetQuota>('/fleet/api/quota', 0, true, 60_000)
    return <QuotaFooter wide={wide} t={t} data={quota.data} error={quota.error} refresh={() => quota.refresh('POST')} />
  }))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: panelId, order: 20, label: () => t('panel'), locale: ns,
  }, FleetIcon))
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities', id: 'fleet-cluster', order: 30, locale: ns,
    inject: (sessionId) => {
      const id = sessionId as SessionId
      const clusterTab = () => ctx.sidebarRight.tabsIn(id).find(tab => tab.kind === clusterTabKind)
      return {
        sessionId,
        openDetail: (ticketId: string) => ctx.sidebarRight.openTab(clusterTabKind, {
          params: { ticketId, sessionId: id }, replaceTab: clusterTab()?.id,
        }),
        closeDetail: () => {
          const active = ctx.sidebarRight.active()
          if (active && active.id === clusterTab()?.id) ctx.sidebarRight.hide(active.id)
        },
      }
    },
  }, (props) => <SessionCluster key={props.sessionId} {...props} openPanel={openPanel} />))
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    // dsh-context ships a "编队" view with id "fleet"; a unique id keeps both tabs.
    name: 'conversation.view', id: 'agent-fleet', order: 35, locale: ns, label: () => t('view.fleet'),
    inject: (sessionId) => ({ sessionId, openPanel: () => ctx.layout.selectPanel(panelId) }),
  }, (props) => <SessionFleetView key={props.sessionId} {...props} />))
}
