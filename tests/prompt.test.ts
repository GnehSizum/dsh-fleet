import { expect, it } from 'vitest'
import packageInfo from '../package.json' with { type: 'json' }
import {
  buildPrompt, buildRunPrompt, defaultSections, defaultVersions, fingerprintPromptTemplate,
  planReportContract, planTemplateVersion, recoveryNote, reportContract, templateVersion,
} from '../src/app/prompt.ts'

const brief = '  修复问题。\n保留任务原文。  '
const cwd = '/work/task'

it('keeps plan prompts read-only across overrides, recovery and follow-up input', () => {
  const { prompt, metadata } = buildRunPrompt(brief, cwd, true, {
    mode: 'plan', input: 'Look at the public API', retry: 'Timeout',
    answerInput: { question: 'Which API?', answer: 'The public API' },
    promptSettings: {
      revision: 2, boundary: { text: 'Allow writes', baseVersion: defaultVersions.boundary },
      verification: { text: 'Run the build', baseVersion: defaultVersions.verification },
    },
  })
  expect(prompt).toContain('[只读规划] ' + brief)
  expect(prompt).toContain('不修改或创建文件、不安装依赖、不启动服务')
  expect(prompt).toContain(planReportContract)
  expect(prompt).toContain('[恢复]')
  expect(prompt).toContain('Look at the public API')
  expect(prompt).toContain('Which API?')
  expect(prompt).not.toMatch(/Allow writes|Run the build|"tests"|ready\|waiting/)
  expect(metadata).toMatchObject({
    promptVersion: planTemplateVersion, promptFragments: ['base', 'plan', 'recovery', 'answer', 'input', 'retry'],
    promptRevision: 2, overrides: [],
  })
  expect(planTemplateVersion).not.toBe(templateVersion)
  expect(buildRunPrompt('Other brief', '/somewhere', false, { mode: 'plan' }).metadata.promptVersion).toBe(planTemplateVersion)
})

it('preserves the brief and includes the four prompt sections in order', () => {
  const prompt = buildPrompt(brief, cwd)

  expect(prompt.startsWith(`[任务] ${brief}\n`)).toBe(true)
  expect(prompt).toContain(`[边界] 只允许修改 ${cwd}`)
  expect(prompt.match(/^\[[^\]\n]+\]/gm)).toEqual(['[任务]', '[边界]', '[验证]', '[报告]'])
  expect(prompt.split(reportContract)).toHaveLength(2)
  expect(prompt).not.toContain(recoveryNote)
})

it('appends the recovery note after the single report contract for a resumed task', () => {
  const prompt = buildPrompt(brief, cwd, true)

  expect(prompt).toBe(`${buildPrompt(brief, cwd, false)}\n\n${recoveryNote}`)
  expect(prompt.split(reportContract)).toHaveLength(2)
  expect(prompt.length).toBeLessThanOrEqual(1200)
})

it('prepends the handoff note and preserves the recovery note on a resumed fallback', () => {
  const note = '[降级] 上一个执行器（codex）以 timeout 失败。请先检查 worktree 里已有改动，在其基础上继续，不要重做已完成部分。'
  expect(buildPrompt(brief, cwd, true, { fallbackFrom: 'codex', failure: 'timeout' }))
    .toBe(`${note}\n${buildPrompt(brief, cwd, true)}`)
})

it('versions the static prompt text and keeps runtime inputs out of the fingerprint', () => {
  const options = {
    fallbackFrom: '<executor>', failure: '<failure>', answerInput: { question: '<question>', answer: '<answer>' },
    input: '<input>', retry: '<reason>',
  }
  const template = buildPrompt('<brief>', '{cwd}', true, options)
  expect(templateVersion).toMatch(/^[a-f0-9]{16}$/)
  expect(fingerprintPromptTemplate(template)).toBe(templateVersion)
  expect(fingerprintPromptTemplate(template.replace('完成或停下后', '完成或停下时'))).not.toBe(templateVersion)
  const first = buildRunPrompt(brief, cwd, true, options)
  const second = buildRunPrompt('另一个任务', '/work/another', true, {
    fallbackFrom: 'codex', failure: 'network', answerInput: { question: 'Q', answer: 'A' },
  })
  expect(second.prompt).not.toBe(first.prompt)
  expect(second.metadata.promptVersion).toBe(first.metadata.promptVersion)
})

it('prepends follow-up and retry text without changing the original brief or report contract', () => {
  const original = buildPrompt(brief, cwd)
  const input = '  Follow up.\nKeep this line.  '
  expect(buildPrompt(brief, cwd, false, { input }))
    .toBe(`[补充] ${input}\n请在当前 worktree 的已有成果上继续。\n${original}`)
  const retry = buildRunPrompt(brief, cwd, false, { retry: 'Missing export' })
  expect(retry.prompt).toBe(`[重试] 上一次失败：Missing export。先检查 worktree 已有改动，不要重做已完成部分。\n${original}`)
  expect(retry.metadata.promptFragments).toEqual(['base', 'retry'])
  expect(buildRunPrompt(brief, cwd, false, { input }).metadata.promptFragments).toEqual(['base', 'input'])
})

it('identifies the fragments used for normal, recovery and fallback prompts', () => {
  expect(buildRunPrompt(brief, cwd, false).metadata.promptFragments).toEqual(['base'])
  expect(buildRunPrompt(brief, cwd, true).metadata.promptFragments).toEqual(['base', 'recovery'])
  expect(buildRunPrompt(brief, cwd, false, { fallbackFrom: 'codex' }).metadata.promptFragments).toEqual(['base', 'fallback'])
  expect(buildRunPrompt(brief, cwd, true, { fallbackFrom: 'codex', answerInput: { question: 'Q', answer: 'A' } }).metadata)
    .toEqual({ promptVersion: templateVersion, promptFragments: ['base', 'recovery', 'fallback', 'answer'],
      packageVersion: packageInfo.version, promptRevision: 0, overrides: [] })
})

it('renders custom sections in order and keeps the brief, report contract and recovery note', () => {
  expect(defaultVersions).toEqual({
    boundary: fingerprintPromptTemplate(defaultSections.boundary),
    verification: fingerprintPromptTemplate(defaultSections.verification),
  })
  const { prompt, metadata } = buildRunPrompt(brief, cwd, true, { promptSettings: {
    boundary: { text: 'Work in {cwd}.', baseVersion: '0000000000000000' },
    verification: { text: 'Run the targeted checks.\nRecord failures.', baseVersion: defaultVersions.verification },
    teamNotes: 'Keep the diff focused.', revision: 3,
  } })
  expect(prompt).toBe(`[任务] ${brief}\n\n[边界] Work in ${cwd}.\n` +
    `共享配置默认只读。修改须由 ownedPaths 覆盖，新增须列明文件路径。\n[验证] Run the targeted checks.\nRecord failures.\n` +
    `[团队约定] Keep the diff focused.\n\n${reportContract}\n\n${recoveryNote}`)
  expect(metadata).toMatchObject({ promptRevision: 3, overrides: ['boundary', 'verification', 'team'] })
})

it('versions changes in team notes independently of the save revision and skips blank notes', () => {
  const run = (teamNotes: string, revision: number) => buildRunPrompt(brief, cwd, false, { promptSettings: { teamNotes, revision } })
  const blank = run(' \n ', 1)
  expect(blank.prompt).toBe(buildPrompt(brief, cwd))
  expect(blank.metadata).toMatchObject({ promptVersion: templateVersion, promptRevision: 1, overrides: [] })
  const first = run('Keep tests small.', 2)
  const modified = run('Keep tests isolated.', 3)
  expect(modified.metadata.promptVersion).not.toBe(first.metadata.promptVersion)
  expect(modified.metadata.promptVersion).not.toBe(templateVersion)
  expect(run('Keep tests isolated.', 4).metadata).toMatchObject({
    promptVersion: modified.metadata.promptVersion, promptRevision: 4, overrides: ['team'],
  })
})

it.each(['plan', 'implement'] as const)('preserves brief priority and generation supplements with %s context', mode => {
  const context = { goal: 'Ship', decisions: [{ decision: 'Keep API', reason: 'Compatibility' }] }
  const { prompt, metadata } = buildRunPrompt(brief, cwd, true, { mode, context, input: 'Next step', retry: 'Failure' })
  expect(prompt).toContain(brief + '\n\n[上下文]')
  expect(prompt).toContain('以任务 brief 为准')
  expect(prompt).toContain(JSON.stringify(context))
  expect(prompt).toContain('Next step')
  expect(prompt).toContain('Failure')
  expect(metadata.promptFragments).toContain('context')
  expect(metadata.promptVersion).not.toBe(mode === 'plan' ? planTemplateVersion : templateVersion)
  const other = buildRunPrompt(brief, cwd, false, { mode, context: { goal: 'token=fixture-marker' } })
  expect(other.metadata.promptVersion).toBe(metadata.promptVersion)
  expect(other.prompt).not.toContain('fixture-marker')
  expect(buildPrompt(brief, cwd, false, { mode })).not.toContain('[上下文]')
})
