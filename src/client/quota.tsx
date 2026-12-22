import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { quotaSources } from '../contracts.ts'
import type { FleetQuota, QuotaIssueCode, QuotaSource, QuotaState } from '../app/quota-probe.ts'
import { agentLogos } from './agent-logos.tsx'

type T = TranslateNS<'dshFleet'>
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 })
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const warningThreshold = 10

export const quotaZh = {
  quotaTitle: '执行器额度', quotaPlan: '套餐', quotaCredits: '点数', quotaWeek: '每周', quotaFiveHours: '5 小时',
  quotaDay: '每日', quotaMonth: '每月', quotaGrokLogin: '请先登录 Grok Build。',
  quotaGrokMissing: '请检查 PATH 中的 grok 和 python3。', quotaGrokFailed: '无法读取 Grok Build 的 /usage。',
  quotaPrimary: '主窗口', quotaSecondary: '次窗口', quotaReset: '{time} 重置', quotaUpdated: '检测于 {time}', quota_ok: '正常', quotaLow: '低额度', quotaRailLow: '低额度',
  quota_expired: '登录已过期', quota_unconfigured: '未配置', quota_error: '读取失败',
  quotaDeepSeekKey: '设置 DEEPSEEK_API_KEY', quotaAgyOld: '需要 Antigravity CLI 1.1.11 或更新版本。',
  quotaAgyVersion: '无法识别 Antigravity CLI 版本。', quotaAgyMissing: '未在 PATH 中找到 Antigravity CLI。',
  quotaTimeout: '额度查询超时。', quotaAgyFailed: 'Antigravity CLI 额度命令执行失败。', quotaOutput: '未收到可用的额度数据。',
  quotaInvalidKey: '请检查 DeepSeek API Key。', quotaRequestFailed: '额度请求失败。', quotaLoadError: '无法加载额度。', quotaRefreshPending: '正在刷新…',
}

export const quotaEn: Record<keyof typeof quotaZh, string> = {
  quotaTitle: 'Executor quota', quotaPlan: 'Plan', quotaCredits: 'Credits', quotaWeek: 'Weekly', quotaFiveHours: '5 hours',
  quotaDay: 'Daily', quotaMonth: 'Monthly', quotaGrokLogin: 'Sign in to Grok Build first.',
  quotaGrokMissing: 'Check that grok and python3 are on PATH.', quotaGrokFailed: 'Could not read Grok Build /usage.',
  quotaPrimary: 'Primary window', quotaSecondary: 'Secondary window', quotaReset: 'Resets {time}', quotaUpdated: 'Checked {time}', quota_ok: 'Available', quotaLow: 'Low quota', quotaRailLow: 'Low',
  quota_expired: 'Login expired', quota_unconfigured: 'Not configured', quota_error: 'Unavailable',
  quotaDeepSeekKey: 'Set DEEPSEEK_API_KEY', quotaAgyOld: 'Requires Antigravity CLI 1.1.11 or newer.',
  quotaAgyVersion: 'Could not identify the Antigravity CLI version.', quotaAgyMissing: 'Antigravity CLI was not found on PATH.',
  quotaTimeout: 'The quota check timed out.', quotaAgyFailed: 'The Antigravity CLI quota command failed.', quotaOutput: 'No usable quota data was returned.',
  quotaInvalidKey: 'Check the DeepSeek API key.', quotaRequestFailed: 'The quota request failed.', quotaLoadError: 'Could not load quota.', quotaRefreshPending: 'Refreshing…',
}

function tone(state: QuotaState | undefined, remaining?: number) {
  if (state?.status === 'expired' || state?.status === 'error') return 'danger'
  if ((!state || state.status === 'ok') && remaining !== undefined && remaining < warningThreshold) return 'warning'
  return 'muted'
}

function minimum(windows: { remainingPercent: number }[] | undefined): number | undefined {
  return windows?.length ? Math.min(...windows.map(({ remainingPercent }) => remainingPercent)) : undefined
}

function displayPercent(remaining: number) {
  return percent.format(remaining / 100)
}

function displayBalance(balance: NonNullable<FleetQuota['ds']['balances']>[number]) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: balance.currency, currencyDisplay: 'narrowSymbol' })
    .format(Number(balance.total))
}

function summary(data: FleetQuota | undefined, t: T) {
  const remaining = { codex: minimum(data?.codex.windows), agy: minimum(data?.agy.windows), grok: minimum(data?.grok?.windows), ds: undefined }
  const balance = data?.ds.balances?.[0]
  return quotaSources.map((kind) => {
    const state = data?.[kind]
    if (state?.refreshing && !state.checkedAt) return { kind, text: t('quotaRefreshPending'), color: 'muted', priority: Infinity }
    const value = remaining[kind]
    const text = data && !state ? t('quota_unconfigured') : state && state.status !== 'ok' ? t(`quota_${state.status}`)
      : value !== undefined ? displayPercent(value) : kind === 'ds' && balance ? displayBalance(balance) : '—'
    const color = kind === 'ds' && state?.status === 'ok' && balance ? 'accent' : tone(state, value)
    const priority = color === 'danger' ? -2 : state?.status === 'unconfigured' ? warningThreshold : value ?? Infinity
    return { kind, text, color, priority }
  })
}

function windowName(label: string, t: T) {
  const name = label.toLowerCase()
  if (['week', 'weekly', 'weekly limit remaining'].includes(name)) return t('quotaWeek')
  if (['5h', 'five hour', 'five hour limit remaining'].includes(name)) return t('quotaFiveHours')
  if (name === 'day') return t('quotaDay')
  if (name === 'month') return t('quotaMonth')
  if (name === 'primary') return t('quotaPrimary')
  if (name === 'secondary') return t('quotaSecondary')
  return label
}

const issueLabels: Record<QuotaIssueCode, keyof typeof quotaZh> = {
  version_old: 'quotaAgyOld', version_unknown: 'quotaAgyVersion', not_found: 'quotaAgyMissing',
  timeout: 'quotaTimeout', command_failed: 'quotaAgyFailed', output_invalid: 'quotaOutput', invalid_key: 'quotaInvalidKey', request_failed: 'quotaRequestFailed',
}

function QuotaHeader({ state, kind, remaining, t }: {
  state?: FleetQuota[QuotaSource]; kind: QuotaSource; remaining?: number; t: T
}) {
  const logo = agentLogos[kind]
  const pending = state?.refreshing && !state.checkedAt
  const level = pending ? 'muted' : tone(state, remaining)
  const status = pending ? t('quotaRefreshPending') : level === 'warning' ? t('quotaLow')
    : t(`quota_${state?.status ?? 'unconfigured'}`)
  const checked = state && !pending ? new Date(state.checkedAt) : undefined
  const cause = kind === 'grok' && state?.error === 'not_found' ? 'quotaGrokMissing'
    : kind === 'grok' && state?.error === 'command_failed' ? 'quotaGrokFailed'
    : state?.error ? issueLabels[state.error] : undefined
  return <>
    <div className="fleet-quota-header">
      <h3><img className="fleet-quota-logo" src={logo.src} alt="" /> {logo.name}</h3>
      <span data-tone={level}>{status}</span>
      {checked && <small><time dateTime={checked.toISOString()} title={checked.toLocaleString()}>
        {t('quotaUpdated', { time: date.format(checked) })}
      </time></small>}
    </div>
    {!pending && state?.status === 'unconfigured' && kind === 'ds' && <p>{t('quotaDeepSeekKey')}</p>}
    {!pending && state?.status === 'unconfigured' && kind === 'grok' && <p>{t('quotaGrokLogin')}</p>}
    {!pending && cause && <p data-tone={level}>{t(cause)}</p>}
  </>
}

function WindowLine({ label, remaining, resetsAt, t }: { label: string; remaining: number; resetsAt?: string; t: T }) {
  const value = Math.max(0, Math.min(100, remaining))
  const level = tone(undefined, remaining)
  return <div className="fleet-quota-window" data-tone={level}>
    <dt>{label}</dt>
    <dd data-tone={level}>{displayPercent(remaining)}</dd>
    <dd className="fleet-quota-meter">
      <div className="fleet-quota-bar" role="progressbar" aria-label={label}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)}>
        <span style={{ inlineSize: `${value}%` }} />
      </div>
      {resetsAt && <small><time dateTime={resetsAt}>{t('quotaReset', { time: date.format(new Date(resetsAt)) })}</time></small>}
    </dd>
  </div>
}

function QuotaDetails({ data, t }: { data: FleetQuota; t: T }) {
  return <>
    <section>
      <QuotaHeader state={data.codex} kind="codex" remaining={minimum(data.codex.windows)} t={t} />
      {data.codex.status === 'ok' && <dl>
        {data.codex.plan && <div><dt>{t('quotaPlan')}</dt><dd>{data.codex.plan}</dd></div>}
        {data.codex.windows?.map((window, i) => <WindowLine key={i} label={windowName(window.label, t)}
          remaining={window.remainingPercent} resetsAt={window.resetsAt} t={t} />)}
        {data.codex.credits !== undefined && <div><dt>{t('quotaCredits')}</dt><dd>{data.codex.credits}</dd></div>}
      </dl>}
    </section>
    <section>
      <QuotaHeader state={data.agy} kind="agy" remaining={minimum(data.agy.windows)} t={t} />
      {data.agy.windows && <dl>{data.agy.windows.map((window, i) => <WindowLine key={i}
        label={`${/^Gemini/i.test(window.group) ? 'Gemini' : 'Claude + GPT'} · ${windowName(window.window, t)}`}
        remaining={window.remainingPercent} resetsAt={window.resetsAt} t={t} />)}</dl>}
    </section>
    <section>
      <QuotaHeader state={data.grok} kind="grok" remaining={minimum(data.grok?.windows)} t={t} />
      {data.grok?.status === 'ok' && <dl>
        {data.grok.plan && <div><dt>{t('quotaPlan')}</dt><dd>{data.grok.plan}</dd></div>}
        {data.grok.windows?.map((window, i) => <WindowLine key={i} label={windowName(window.label, t)}
          remaining={window.remainingPercent} resetsAt={window.resetsAt} t={t} />)}
      </dl>}
    </section>
    <section>
      <QuotaHeader state={data.ds} kind="ds" t={t} />
      {data.ds.balances && <dl>{data.ds.balances.map(({ currency, total }, i) =>
        <div key={i}><dt>{currency}</dt><dd>{total}</dd></div>)}</dl>}
    </section>
  </>
}

export function QuotaFooter({ wide, t, data, error, refresh }: {
  wide: boolean; t: T; data?: FleetQuota; error: boolean; refresh: () => Promise<void>
}) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const [refreshing, setRefreshing] = useState(false)
  const items = summary(data, t)
  const warnings = items.filter(item => item.color === 'warning')
  const compact = (warnings.length ? warnings : items)
    .reduce((lowest, item) => item.priority < lowest.priority ? item : lowest)
  const grokWindows = data?.grok?.status === 'ok' ? data.grok.windows : undefined
  const grokMinimum = minimum(grokWindows)
  const tooltip = items.map(({ kind, text, color }) => {
    const reset = kind === 'grok' ? grokWindows?.find(window => window.remainingPercent === grokMinimum)?.resetsAt : undefined
    const suffix = reset ? ` (${t('quotaReset', { time: date.format(new Date(reset)) })})` : ''
    return `${agentLogos[kind].name} ${color === 'warning' ? t('quotaLow') + ' ' : ''}${text}${suffix}`
  }).join(' · ')

  const position = useCallback(() => {
    const rect = button.current?.getBoundingClientRect()
    if (!rect) return
    dialog.current?.style.setProperty('--quota-left', `${rect.left}px`)
    dialog.current?.style.setProperty('--quota-bottom', `${window.innerHeight - rect.top + 6}px`)
  }, [])

  useEffect(() => {
    position()
    window.addEventListener('resize', position)
    return () => window.removeEventListener('resize', position)
  }, [position, wide])

  async function refreshDetails() {
    if (refreshing) return
    setRefreshing(true)
    try { await refresh() } finally { setRefreshing(false) }
  }

  return <div className="fleet-quota" data-wide={wide}>
    <button ref={button} type="button" className="fleet-quota-trigger" onClick={position} popoverTarget={id}
      aria-label={`${t('quotaTitle')} · ${tooltip}`} title={tooltip}>
      <span className="fleet-quota-full" aria-hidden="true">
        {items.map(({ kind, text, color }) => <span key={kind} className="fleet-quota-item" data-tone={color}>
          <img className="fleet-quota-logo" src={agentLogos[kind].src} alt="" />
          <span className="fleet-quota-name">{agentLogos[kind].name}</span>
          <span className="fleet-quota-value">{text}</span>
        </span>)}
      </span>
      <span className="fleet-quota-compact" data-tone={compact.color} aria-hidden="true">
        <img className="fleet-quota-logo" src={agentLogos[compact.kind].src} alt="" />{' '}
        {agentLogos[compact.kind].name} {compact.color === 'warning' && t('quotaLow') + ' '}{compact.text}
      </span>
      <span className="fleet-quota-rail" data-tone={compact.color} aria-hidden="true">
        {compact.color === 'warning' && <span>{t('quotaRailLow')}</span>}{compact.text}
      </span>
    </button>
    <div ref={dialog} id={id} className="fleet-quota-popover" role="dialog" aria-label={t('quotaTitle')} {...{ popover: 'auto' }}>
      {error && <p role="status" data-tone="danger">{t('quotaLoadError')}</p>}
      {!data && !error && <p role="status">{t('loading')}</p>}
      {data && <QuotaDetails data={data} t={t} />}
      <footer aria-live="polite">
        <button type="button" onClick={() => void refreshDetails()} disabled={refreshing}>
          {t(refreshing ? 'quotaRefreshPending' : 'refresh')}
        </button>
      </footer>
    </div>
  </div>
}
