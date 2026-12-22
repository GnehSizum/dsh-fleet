import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { useState, type ReactNode } from 'react'
import type { FleetRuntime } from '../app/runtime.ts'
import type { IsolationReceipt } from '../app/sandbox.ts'
import { executorKinds } from '../contracts.ts'
import { agentLogos } from './agent-logos.tsx'

type T = TranslateNS<'dshFleet'>
export type SandboxPolicyReport = Awaited<ReturnType<FleetRuntime['sandboxPolicy']>>
type Run = { ticketId: string; runId?: string }

export const sandboxZh = {
  sandboxDefaults: '沙箱策略与依赖预检', sandboxLaunch: '沙箱启动回执',
  sandboxDefaultsHint: '实现工单的部署默认启动计划与依赖预检，不能作为实际执行证据或生产验收结论。',
  sandboxLaunchHint: '启动声明（Launch declaration）仅记录启动配置，不能证明内核实际执行了隔离策略。',
  sandboxMissing: '未记录', sandboxFailure: '无法读取沙箱信息，请稍后刷新。', sandboxRun: '运行 ID',
  sandboxProbe: 'bwrap 预检', sandboxVersion: '版本', sandboxAvailable: '可用', sandboxUnavailable: '不可用',
  sandboxLayer: '执行层', sandboxTier: '等级', sandboxFs: '文件系统', sandboxNetwork: '网络',
  sandboxCredentials: '凭据', sandboxGit: 'Git 元数据', sandboxTemp: '临时目录', sandboxPath: '项目路径',
  sandboxDegraded: '降级', sandboxYes: '是', sandboxNo: '否', sandboxRuntime: '运行时', sandboxEvidence: '声明来源',
  sandboxUnverified: '未验证 (unverified)', sandboxUnsupported: '平台不支持', sandboxDisabled: '已禁用',
  sandboxUnrated: '本平台未评级', sandboxPassed: '通过 (passed)', sandboxFailed: '失败 (failed)', sandboxNotRun: '未运行 (not-run)',
  sandboxNotFound: '找不到可执行文件', sandboxNoSession: '缺少会话控制器', sandboxNoBwrap: 'bwrap 不可用',
  sandboxDependency: '缺少外笼运行依赖', sandboxUnconfigured: '工具策略需显式设置 enabled: true',
  sandboxAuthUnknown: '登录未探测，启动时检查', sandboxAuto: '自动启用（Linux x64 外笼预检通过）',
  sandboxAutoOff: '未自动启用', sandboxExplicit: '显式启用', sandboxRejected: '显式请求启用，预检未通过', sandboxExplicitOff: '显式禁用',
  sandboxDefaultCage: '默认 bwrap', sandboxExplicitCage: '显式 bwrap',
  sandboxCageRisk: '正式运行时共享宿主网络，IP 出口不受限。笼内进程可读取私有 HOME 中的 OAuth 副本。',
  sandboxWeak: '显式 tool-policy 无操作系统文件边界，不能用于生产验收。',
  sandboxVersionFailed: '版本探测失败', sandboxCageFailed: '外笼探测失败',
}

export const sandboxEn: Record<keyof typeof sandboxZh, string> = {
  sandboxDefaults: 'Sandbox policy and preflight', sandboxLaunch: 'Sandbox launch receipt',
  sandboxDefaultsHint: 'Deployment defaults for implementation tickets and dependency preflight only. No execution evidence or production acceptance decision.',
  sandboxLaunchHint: 'Launch declaration only. This records the launch configuration and provides no kernel execution proof.',
  sandboxMissing: 'Not recorded', sandboxFailure: 'Could not load sandbox information. Try refreshing later.', sandboxRun: 'Run ID',
  sandboxProbe: 'bwrap preflight', sandboxVersion: 'Version', sandboxAvailable: 'Available', sandboxUnavailable: 'Unavailable',
  sandboxLayer: 'Enforcement layer', sandboxTier: 'Tier', sandboxFs: 'Filesystem', sandboxNetwork: 'Network',
  sandboxCredentials: 'Credentials', sandboxGit: 'Git metadata', sandboxTemp: 'Temporary directory', sandboxPath: 'Project path',
  sandboxDegraded: 'Degraded', sandboxYes: 'Yes', sandboxNo: 'No', sandboxRuntime: 'Runtime', sandboxEvidence: 'Declaration source',
  sandboxUnverified: 'unverified', sandboxUnsupported: 'Unsupported platform', sandboxDisabled: 'Disabled',
  sandboxUnrated: 'Unrated on this platform', sandboxPassed: 'passed', sandboxFailed: 'failed', sandboxNotRun: 'not-run',
  sandboxNotFound: 'Executable missing', sandboxNoSession: 'Session controller missing', sandboxNoBwrap: 'bwrap unavailable',
  sandboxDependency: 'Missing cage runtime dependency', sandboxUnconfigured: 'Tool policy requires explicit enabled: true',
  sandboxAuthUnknown: 'Login unverified until launch', sandboxAuto: 'Auto-enabled (Linux x64 cage preflight passed)',
  sandboxAutoOff: 'Not auto-enabled', sandboxExplicit: 'Explicitly enabled', sandboxRejected: 'Explicit enablement blocked by preflight', sandboxExplicitOff: 'Explicitly disabled',
  sandboxDefaultCage: 'Default bwrap', sandboxExplicitCage: 'Explicit bwrap',
  sandboxCageRisk: 'Runs share the host network with unrestricted IP egress. Processes inside the cage can read the OAuth copy in the private HOME.',
  sandboxWeak: 'Explicit tool-policy has no OS filesystem boundary and cannot support production acceptance.',
  sandboxVersionFailed: 'Version probe failed', sandboxCageFailed: 'Cage probe failed',
}

const reasons = {
  missing_runtime_dependency: 'sandboxDependency', unconfigured: 'sandboxUnconfigured', auth_probe_unavailable: 'sandboxAuthUnknown',
  disabled: 'sandboxDisabled', not_found: 'sandboxNotFound', session_controller_missing: 'sandboxNoSession',
  unsupported_platform: 'sandboxUnsupported', bwrap_unavailable: 'sandboxNoBwrap',
  version_probe_failed: 'sandboxVersionFailed', cage_probe_failed: 'sandboxCageFailed',
} as const

// Permission snapshots have no run ID. The detail's usage query includes runs even without token samples.
export function sandboxRun({ ticket, usageByRun }: {
  ticket: { id: string; generation: number; currentRunId?: string }
  usageByRun?: readonly { generation: number; runId: string }[]
}, generation: number): Run {
  const current = generation === ticket.generation ? ticket.currentRunId : undefined
  return { ticketId: ticket.id, runId: current ?? usageByRun?.find(row => row.generation === generation)?.runId }
}

export function SandboxDetails({ t, run, children }: {
  t: T; run?: Run; children: (path: string, launch: boolean) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const api = '/fleet/api/sandbox-policy'
  const path = !run ? api : run.runId && api + '?' + new URLSearchParams({ ticketId: run.ticketId, runId: run.runId })
  return <details className="fleet-sandbox" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t(run ? 'sandboxLaunch' : 'sandboxDefaults')}</summary>
    {open && <div className="fleet-sandbox-body">
      <p className="fleet-muted">{t(run ? 'sandboxLaunchHint' : 'sandboxDefaultsHint')}</p>
      {run?.runId && <p>{t('sandboxRun')} · {run.runId}</p>}
      {path ? children(path, !!run) : <p role="status">{t('sandboxMissing')}</p>}
    </div>}
  </details>
}

export function sandboxReason(t: T, reason?: string | null) {
  return reason && Object.hasOwn(reasons, reason) ? `${t(reasons[reason as keyof typeof reasons])} (${reason})` : ''
}

function Availability({ t, status }: { t: T; status: { available: boolean; reason?: string | null } }) {
  const { available, reason } = status
  const detail = sandboxReason(t, reason)
  if (reason === 'auth_probe_unavailable') return <span className="fleet-muted">{detail}</span>
  return <span className={available ? 'fleet-muted' : 'fleet-sandbox-warning'}>
    {t(available ? 'sandboxAvailable' : 'sandboxUnavailable')}
    {detail && ` · ${detail}`}
  </span>
}

type Policy = SandboxPolicyReport['executors'][keyof SandboxPolicyReport['executors']] | IsolationReceipt

function PolicyFields({ t, policy }: { t: T; policy: Policy }) {
  const { capabilities: caps } = policy
  function value(text?: string) {
    return text === 'unverified' ? <span className="fleet-sandbox-warning">{t('sandboxUnverified')}</span>
      : text ?? t('sandboxMissing')
  }
  const cageRisk = 'activation' in policy ? policy.isolation === 'bwrap'
    : 'runtime' in policy && policy.runtime === 'agy' && policy.enforcementLayer === 'outer-cage' &&
      caps.networkPolicy === 'unrestricted' && caps.credentialPolicy === 'oauth-copy'
  return <>
    {cageRisk && <p className="fleet-sandbox-warning">{t('sandboxCageRisk')}</p>}
    <dl>
      {'activation' in policy && <>
        <dt>Antigravity</dt><dd>{t(policy.activation === 'auto' ? policy.enabled ? 'sandboxAuto' : 'sandboxAutoOff'
          : policy.activation === 'disabled' ? 'sandboxExplicitOff' : policy.enabled ? 'sandboxExplicit' : 'sandboxRejected')}</dd>
        <dt>{t('sandbox')}</dt><dd>{policy.isolation === 'tool-policy'
          ? <span className="fleet-sandbox-warning">{t('sandboxWeak')}</span>
          : t(policy.defaultIsolation ? 'sandboxDefaultCage' : 'sandboxExplicitCage')}</dd>
      </>}
      {'runtime' in policy && <>
        <dt>{t('sandboxRuntime')}</dt><dd>{policy.runtime}</dd>
        <dt>{t('sandboxVersion')}</dt><dd>{value(policy.version)}</dd>
        <dt>{t('sandboxEvidence')}</dt><dd>{policy.evidence}</dd>
      </>}
      <dt>{t('sandboxLayer')}</dt><dd>{policy.enforcementLayer}</dd>
      <dt>{t('sandboxTier')}</dt><dd>{policy.tier ?? t('sandboxUnrated')}</dd>
      <dt>{t('sandboxFs')}</dt><dd>{caps.fsMode}</dd>
      <dt>{t('sandboxNetwork')}</dt><dd>{value(caps.networkPolicy)}</dd>
      <dt>{t('sandboxCredentials')}</dt><dd>{value(caps.credentialPolicy)}</dd>
      <dt>{t('sandboxGit')}</dt><dd>{value(caps.gitMetadataPolicy)}</dd>
      <dt>{t('sandboxTemp')}</dt><dd>{caps.tempDirPolicy}</dd>
      <dt>{t('sandboxPath')}</dt><dd>{value(caps.pathPolicy)}</dd>
      <dt>{t('sandboxDegraded')}</dt><dd>{t(policy.degraded ? 'sandboxYes' : 'sandboxNo')}</dd>
    </dl>
  </>
}

export function SandboxReport({ t, data, error, launch }: {
  t: T; data?: SandboxPolicyReport; error: boolean; launch: boolean
}) {
  if (error) return <p className="fleet-error" role="alert">{t('sandboxFailure')}</p>
  if (!data) return <p role="status">{t('loading')}</p>
  if (launch) return data.launch ? <PolicyFields policy={data.launch} t={t} /> : <p role="status">{t('sandboxMissing')}</p>
  const { bwrap, executors } = data
  const probe = { passed: 'sandboxPassed', failed: 'sandboxFailed', 'not-run': 'sandboxNotRun' } as const
  return <>
    <section>
      <h3>{t('sandboxProbe')} · <Availability t={t} status={bwrap} /></h3>
      <p>{t('sandboxVersion')} · {bwrap.version ?? t('unknownVersion')} · usernsSeccomp · {t(probe[bwrap.usernsSeccomp])}</p>
    </section>
    <div className="fleet-sandbox-executors">
      {executorKinds.map(kind => <section key={kind}>
        <h3>{agentLogos[kind].name} · <Availability t={t} status={executors[kind]} /></h3>
        <PolicyFields t={t} policy={executors[kind]} />
      </section>)}
    </div>
  </>
}
