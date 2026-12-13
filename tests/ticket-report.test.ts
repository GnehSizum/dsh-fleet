import { Children, isValidElement, type ReactNode } from 'react'
import { expect, it } from 'vitest'
import { PlanDetails, ticketModeLabel, ticketReportEn, ticketReportZh } from '../src/client/ticket-report.tsx'

function translate(labels: typeof ticketReportZh): Parameters<typeof ticketModeLabel>[1] {
  return (key, values) => labels[key as keyof typeof labels].replace('{mode}', String(values?.mode ?? ''))
}

function visibleText(node: ReactNode): string {
  return Children.toArray(node).map((part) =>
    isValidElement<{ children?: ReactNode }>(part) ? visibleText(part.props.children) : String(part)).join(' ')
}

it('labels both ticket modes in Chinese and English', () => {
  expect(ticketModeLabel('plan', translate(ticketReportZh))).toBe('模式：规划')
  expect(ticketModeLabel('implement', translate(ticketReportZh))).toBe('模式：实现')
  expect(ticketModeLabel('plan', translate(ticketReportEn))).toBe('Mode: Planning')
  expect(ticketModeLabel('implement', translate(ticketReportEn))).toBe('Mode: Implementation')
})

it('shows the planning goal and nonempty sections in ticket details', () => {
  const plan = {
    goal: '简化委派', steps: ['核对调用方', '修改入口'], files: ['src/app/tools.ts'], risks: [], verification: ['pnpm check'],
  }
  expect(visibleText(PlanDetails({ plan, t: translate(ticketReportZh) })))
    .toBe('目标 简化委派 步骤 核对调用方 修改入口 涉及文件 src/app/tools.ts 后续验证 pnpm check')
})
