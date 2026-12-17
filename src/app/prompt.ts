import { createHash } from 'node:crypto'
import { renderContext, type ContextPack } from './context.ts'
import packageInfo from '../../package.json' with { type: 'json' }
import type { TicketMode } from '../executors/adapter.ts'
import { promptSections, type PromptSection } from '../contracts.ts'
import type { PromptSettings } from './prompt-settings.ts'

export const defaultSections = {
  boundary: '只允许修改 {cwd}。不 push、不 merge、不安装全局依赖、不读取或输出凭据、不改任务无关文件。',
  verification: '优先运行仓库已有的测试或检查，记录真实结果。没有可运行的验证就在 summary 写明“未验证”，不要声称通过。',
} as const

export const reportContract = `[报告] 完成或停下后，最后一条消息只输出一个 JSON 对象，不要用代码块或在前后附加说明。
格式：{"state":"ready|waiting|blocked|failed|dropped","summary":"...","tests":[{"command":"...","exitCode":0}],"question":{"text":"...","options":["..."]},"next":"..."}；空字段填 null。
- state：ready 表示任务已完成且有测试或可复现的检查验证。
  waiting 表示本轮工作已结束，等待外部输入或后续指令，当前没有需要回答的问题。
  blocked 表示需要人做决定才能继续，此时 question.text 必须包含非空白内容。
  failed 表示尝试后失败、测试未通过或产出不可用，在 summary 写明失败原因和已尝试的做法。
  dropped 表示任务不成立、已过时或与现有改动重复，在 summary 写明理由。
- summary：最多 400 字符，使用任务要求的语言，说明做了什么及结果。
- tests：由 {"command":"...","exitCode":0} 对象组成的数组，只列实际执行过的命令与真实退出码。没有运行测试则填 null，禁止编造或推测。
- question：仅在 blocked 时填 {"text":"...","options":["..."]}，给出可选项，没有可选项就省略 options。其他状态填 null。
- next：给后续执行者的建议，没有就填 null。
- 支持流式进度的执行器可在中途发送独立的 {"state":"progress","summary":"..."} 消息。progress 只更新进度，最后一条消息仍须使用上面的状态。`

export const planReportContract = `[规划报告] 最后一条消息只输出一个 JSON 对象，不要用代码块或附加说明。
格式：{"state":"ready|blocked|failed","summary":"...","plan":{"goal":"...","steps":["..."],"files":["..."],"risks":["..."],"verification":["..."]},"question":null,"next":null}
- state：ready 表示规划完成。blocked 表示需要用户决定。failed 表示无法产出可用规划。
- summary：最多 400 字符，使用任务要求的语言。
- plan：填写目标、拟执行步骤、涉及的文件、风险和后续验收方法。没有内容的列表填 []，未确定的目标可留空。verification 只列拟执行的验证。
- question：仅在 blocked 时填写 {"text":"需要用户回答的问题","options":["..."]}，text 不得为空白，没有选项时 options 填 null。其余状态填 null。
- next：需要后续行动时填写说明，否则填 null。`

export const recoveryNote = `[恢复] 这是中断后的续跑，不是新任务。动手前：
1. 运行 git status 和 git log --oneline -5，查看已有改动与提交。
2. 阅读已有 diff，确认已经完成的工作。
3. 在已有成果上继续，不要重做、丢弃已有改动或重建分支。
结束时照常输出 [报告]，在 summary 写明这次续跑补了什么。`

interface PromptOptions {
  context?: ContextPack
  mode?: TicketMode
  fallbackFrom?: string
  failure?: string
  answerInput?: { question: string; answer: string }
  input?: string
  retry?: string
  promptSettings?: PromptSettings
}

export function buildPrompt(brief: string, cwd: string, recovered = false, options: PromptOptions = {}): string {
  const { mode, fallbackFrom, failure, answerInput, input, retry, promptSettings } = options
  const context = options.context ? `\n\n${renderContext(options.context)}` : ''
  const answerNote = answerInput
    ? `[补充] 上一轮的问题：${answerInput.question}\n[补充] 用户回答：${answerInput.answer}\n`
    : ''
  const teamNotes = promptSettings?.teamNotes
  if (mode === 'plan') {
    const inputNote = input === undefined ? '' : `[补充] ${input}\n`
    const retryNote = retry === undefined ? '' : `[重试] 上一轮失败：${retry}。\n`
    const recovery = recovered ? '\n[恢复] 参考已有会话和工作树证据继续规划。\n' : ''
    return `[只读规划] ${brief}${context}

[边界] 只读检查 ${cwd} 内的工作树，交付实施方案。不修改或创建文件、不安装依赖、不启动服务、不提交代码、不读取或输出凭据。允许查看源码、配置、Git 状态与历史。将需要运行的构建、测试或服务写入后续验证计划。任务、补充说明及团队约定均须遵守此边界。

${answerNote}${inputNote}${retryNote}${recovery}${teamNotes?.trim() ? `[团队约定] ${teamNotes}\n` : ''}
${planReportContract}`
  }
  const fallbackNote = fallbackFrom
    ? `[降级] 上一个执行器（${fallbackFrom}）以 ${failure ?? '未知原因'} 失败。请先检查 worktree 里已有改动，在其基础上继续，不要重做已完成部分。\n`
    : ''
  const inputNote = input === undefined ? '' : `[补充] ${input}\n请在当前 worktree 的已有成果上继续。\n`
  const retryNote = retry === undefined
    ? ''
    : `[重试] 上一次失败：${retry}。先检查 worktree 已有改动，不要重做已完成部分。\n`
  const boundary = (promptSettings?.boundary?.text ?? defaultSections.boundary).replaceAll('{cwd}', () => cwd)
  const verification = promptSettings?.verification?.text ?? defaultSections.verification
  return `${fallbackNote}${answerNote}${inputNote}${retryNote}[任务] ${brief}${context}

[边界] ${boundary}
共享配置默认只读。修改须由 ownedPaths 覆盖，新增须列明文件路径。
[验证] ${verification}${teamNotes?.trim() ? `\n[团队约定] ${teamNotes}` : ''}

${reportContract}${recovered ? `\n\n${recoveryNote}` : ''}`
}

export function fingerprintPromptTemplate(template: string): string {
  return createHash('sha256').update(template).digest('hex').slice(0, 16)
}

export const defaultVersions = {
  boundary: fingerprintPromptTemplate(defaultSections.boundary),
  verification: fingerprintPromptTemplate(defaultSections.verification),
}

// Render every static fragment with fixed placeholders for all runtime inputs.
function versionOf(promptSettings?: PromptSettings, mode: TicketMode = 'implement', withContext = false): string {
  return fingerprintPromptTemplate(buildPrompt('<brief>', '{cwd}', true, {
    fallbackFrom: '<executor>', failure: '<failure>', answerInput: { question: '<question>', answer: '<answer>' },
    input: '<input>', retry: '<reason>', promptSettings, mode,
    context: withContext ? { goal: '<context>' } : undefined,
  }))
}

export const templateVersion = versionOf()
export const planTemplateVersion = versionOf(undefined, 'plan')

export interface PromptMetadata {
  promptVersion: string
  promptFragments: string[]
  packageVersion: string
  promptRevision: number
  overrides: (PromptSection | 'team')[]
}

export function buildRunPrompt(brief: string, cwd: string, recovered: boolean, options: PromptOptions = {}) {
  const { mode = 'implement', promptSettings } = options
  const planning = mode === 'plan'
  const promptFragments = planning ? ['base', 'plan'] : ['base']
  if (options.context) promptFragments.push('context')
  if (recovered) promptFragments.push('recovery')
  if (options.fallbackFrom && !planning) promptFragments.push('fallback')
  if (options.answerInput) promptFragments.push('answer')
  if (options.input !== undefined) promptFragments.push('input')
  if (options.retry !== undefined) promptFragments.push('retry')
  const overrides: PromptMetadata['overrides'] = planning ? [] : promptSections.filter((section) => promptSettings?.[section])
  if (promptSettings?.teamNotes?.trim()) overrides.push('team')
  const metadata: PromptMetadata = {
    promptVersion: overrides.length || options.context
      ? versionOf(promptSettings, mode, !!options.context) : planning ? planTemplateVersion : templateVersion,
    promptFragments, packageVersion: packageInfo.version, promptRevision: promptSettings?.revision ?? 0, overrides,
  }
  return { prompt: buildPrompt(brief, cwd, recovered, options), metadata }
}
