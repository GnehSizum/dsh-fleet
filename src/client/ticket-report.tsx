import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ExecutionConfig, ModelSource } from '../app/model-settings.ts'
import type { TicketMode } from '../executors/adapter.ts'
import type { Report } from '../reports/schema.ts'

export const ticketReportZh = {
  ticketMode: '模式：{mode}', modePlan: '规划', modeImplement: '实现',
  planGoal: '目标', planSteps: '步骤', planFiles: '涉及文件', planRisks: '风险', planVerification: '后续验证',
}

export const ticketReportEn: Record<keyof typeof ticketReportZh, string> = {
  ticketMode: 'Mode: {mode}', modePlan: 'Planning', modeImplement: 'Implementation',
  planGoal: 'Goal', planSteps: 'Steps', planFiles: 'Files', planRisks: 'Risks', planVerification: 'Verification',
}

type T = TranslateNS<'dshFleet'>

export function ticketModeLabel(mode: TicketMode, t: T): string {
  return t('ticketMode', { mode: t(mode === 'plan' ? 'modePlan' : 'modeImplement') })
}

export function PlanDetails({ plan, t }: { plan: NonNullable<Report['plan']>; t: T }) {
  const groups = [
    { label: 'planSteps', items: plan.steps, List: 'ol' },
    { label: 'planFiles', items: plan.files, List: 'ul' },
    { label: 'planRisks', items: plan.risks, List: 'ul' },
    { label: 'planVerification', items: plan.verification, List: 'ul' },
  ] as const
  return <div className="fleet-plan">
    {plan.goal && <div><h4>{t('planGoal')}</h4><p>{plan.goal}</p></div>}
    {groups.map(({ label, items, List }) => items.length > 0 && <div key={label}>
      <h4>{t(label)}</h4>
      <List>{items.map((item, index) => <li key={index}>{item}</li>)}</List>
    </div>)}
  </div>
}

export function executionConfigFields({ model, effort, modelSource, effortSource }: Partial<ExecutionConfig>) {
  const fields: { key: 'model' | 'effort'; value: string | null; source: ModelSource }[] = []
  if (modelSource) fields.push({ key: 'model', value: model ?? null, source: modelSource })
  if (effort && effortSource) fields.push({ key: 'effort', value: effort, source: effortSource })
  return fields
}
