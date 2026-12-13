import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ExternalRuns } from '../app/external-runs.ts'
import { isComposing } from './control.ts'
import { useNarrow } from './layout.ts'
import { agentLogos } from './agent-logos.tsx'
import { clusterConfig, clusterElapsed, clusterStatus, type ClusterTicket } from './fleet-pulse-state.ts'

type T = TranslateNS<'dshFleet'>
export const clusterZh = {
  clusterTitle: 'Agent 集群', clusterCompact: '集群', clusterWorking: '工作中 {count}', clusterTotal: '累计 {count}',
  clusterExternal: '外部 {count}', clusterExternalHint: '直接调用 CLI 的运行，不在派工记录中',
  clusterExternalUnavailable: '暂时无法检查外部运行', clusterExternalUnsupported: '外部运行探测仅支持 Linux，macOS 等平台只显示派工记录。',
  clusterExternalSummary: '外部运行 {count}（Codex {codex} · Antigravity {agy}）',
  clusterDetail: 'Agent 详情', clusterSessionModel: '会话模型', clusterFleetDefault: 'Fleet 执行默认',
  clusterBack: '返回集群', clusterClose: '收起 Agent 集群', clusterTickets: '集群工单',
  clusterScope: '预览 {shown} / 共 {total} 张工单',
  clusterChoose: '从左侧选择一张工单。', clusterNoTickets: '当前会话暂无工单。',
  clusterInherited: '继承', clusterOpen: '打开派工台', clusterOpenSidebar: '在右侧栏打开',
  clusterExecutor: '执行器', clusterState: '状态', clusterElapsed: '耗时',
  clusterGeneration: '代次', clusterFallback: '降级来源', clusterEvents: '近期事件',
}
export const clusterEn: Record<keyof typeof clusterZh, string> = {
  clusterTitle: 'Agent cluster', clusterCompact: 'Fleet', clusterWorking: 'Working {count}', clusterTotal: 'Total {count}',
  clusterExternal: 'External {count}', clusterExternalHint: 'Direct CLI runs outside dispatch records',
  clusterExternalUnavailable: 'External run scan unavailable', clusterExternalUnsupported: 'External run scanning requires Linux. On macOS and other platforms, only dispatched tickets are shown.',
  clusterExternalSummary: 'External runs {count} (Codex {codex} · Antigravity {agy})',
  clusterDetail: 'Agent details', clusterSessionModel: 'Session model', clusterFleetDefault: 'Fleet execution default',
  clusterBack: 'Back to cluster', clusterClose: 'Collapse agent cluster', clusterTickets: 'Cluster tickets',
  clusterScope: 'Showing {shown} of {total} tickets',
  clusterChoose: 'Select a ticket from the list on the left.', clusterNoTickets: 'No tickets in this session.',
  clusterInherited: 'Inherited', clusterOpen: 'Open dispatch panel', clusterOpenSidebar: 'Open in right sidebar',
  clusterExecutor: 'Executor', clusterState: 'Status', clusterElapsed: 'Elapsed',
  clusterGeneration: 'Generation', clusterFallback: 'Fallback from', clusterEvents: 'Recent events',
}

function Avatar({ row }: { row: ClusterTicket }) {
  return <span className="fleet-cluster-avatar" data-kind={row.kind}
    data-running={row.state === 'running' || undefined} aria-hidden="true">
    <img className="fleet-cluster-avatar-logo" src={agentLogos[row.kind].src} alt="" />
  </span>
}

export function FleetCluster({ tickets: rows, total, working = 0, external, externalIssue, retryExternal, sessionModel, fleetDefault, t,
  closeDetail, renderDetail }: {
  tickets: readonly ClusterTicket[]; total: number; working?: number
  external?: ExternalRuns; externalIssue?: string; retryExternal: () => void
  sessionModel?: string; fleetDefault?: Parameters<typeof clusterConfig>[0]; t: T
  closeDetail: () => void; renderDetail: (ticketId: string, narrow: boolean) => ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const [selectedId, setSelectedId] = useState<string>()
  const [focusedId, setFocusedId] = useState<string>()
  const [showMobileDetail, setShowMobileDetail] = useState(false)
  const panelId = useId()
  const detailId = useId()
  const [header, setHeader] = useState<HTMLElement>()
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const narrow = useNarrow('cluster', expanded ? panel : header ?? null)
  const toggle = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const selected = rows.find(row => row.id === selectedId)
  const focused = rows.find(row => row.id === focusedId)
  const tabbableId = focused?.id ?? selected?.id ?? rows[0]?.id
  const mobileDetail = narrow && showMobileDetail && !!selected
  const detailTicket = narrow && !mobileDetail ? undefined : selected
  const inherited = t('clusterInherited')
  const model = sessionModel ?? clusterConfig(fleetDefault, inherited)
  const modelSource = t(sessionModel ? 'clusterSessionModel' : 'clusterFleetDefault')
  const externalCounts = external ? {
    count: String(external.count), codex: String(external.byKind.codex), agy: String(external.byKind.agy),
  } : undefined

  useLayoutEffect(() => {
    // Use a new grid row inside the host header so the transcript and composer
    // keep their own layout and click targets at every conversation width.
    setHeader(toggle.current?.closest('header') ?? undefined)
  }, [])

  useLayoutEffect(() => {
    if (!expanded) return
    if (mobileDetail) {
      if (document.activeElement === document.body || panel?.contains(document.activeElement)) {
        back.current?.focus({ preventScroll: true })
      }
    } else if (showMobileDetail && document.activeElement === document.body) focusRow()
  }, [expanded, mobileDetail, showMobileDetail, panel])

  useLayoutEffect(() => {
    if (selectedId && !selected) {
      setSelectedId(undefined)
      setShowMobileDetail(false)
    }
    if (focusedId && !focused) setFocusedId(undefined)
    if (expanded && ((selectedId && !selected) || (focusedId && !focused)) && document.activeElement === document.body) {
      focusRow()
    }
  }, [expanded, selectedId, selected, focusedId, focused])

  function focusRow() {
    const row = list.current?.querySelector<HTMLButtonElement>('[aria-current]')
      ?? list.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')
      ?? toggle.current
    row?.focus({ preventScroll: true })
  }

  function collapse() {
    setExpanded(false)
    setShowMobileDetail(false)
    closeDetail()
    toggle.current?.focus({ preventScroll: true })
  }

  function escape(event: KeyboardEvent<HTMLElement>) {
    if (!expanded || event.key !== 'Escape' || event.defaultPrevented || isComposing(event.nativeEvent)) return
    event.preventDefault()
    event.stopPropagation()
    collapse()
  }

  function backToRows() {
    setShowMobileDetail(false)
    requestAnimationFrame(focusRow)
  }

  function select(ticketId: string) {
    setSelectedId(ticketId)
    setShowMobileDetail(true)
  }

  function moveSelection(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isComposing(event.nativeEvent)) return
    event.preventDefault()
    const next = index + step
    const row = rows[next]
    if (!row) return
    list.current?.querySelectorAll<HTMLButtonElement>('.fleet-cluster-row')[next]?.focus()
    if (!narrow) select(row.id)
  }

  return <>
    <button ref={toggle} className="fleet-cluster-toggle" type="button" aria-controls={panelId}
      aria-expanded={expanded} aria-label={expanded ? t('clusterTitle') : `${t('clusterTitle')} · ${t('clusterTotal', { count: String(total) })}`}
      title={`${t('clusterTitle')} · ${modelSource} · ${model}`} onKeyDown={escape}
      onClick={() => {
        if (expanded) collapse()
        else setExpanded(true)
      }}>
      <img src={agentLogos.ds.src} alt="" width="16" height="16" />
      <span>{t(narrow ? 'clusterCompact' : 'clusterTitle')}</span>
      {!expanded && <span className="fleet-cluster-count" aria-hidden="true">{total}</span>}
    </button>
    {header && createPortal(<aside ref={setPanel} data-narrow={narrow || undefined} id={panelId} className="fleet-cluster" aria-label={t('clusterTitle')}
      hidden={!expanded} onKeyDown={escape}>
      {expanded && <>
        <div className="fleet-cluster-head">
          {mobileDetail
            ? <button ref={back} type="button" className="fleet-cluster-back" onClick={backToRows}>{t('clusterBack')}</button>
            : <div className="fleet-cluster-heading">
                <strong>{t('clusterTitle')}</strong>
                <span className="fleet-cluster-model" title={model}><span>{modelSource}</span><span>{model}</span></span>
              </div>}
          <div className="fleet-cluster-stats">
            <span>{t('clusterWorking', { count: String(working) })}</span>
            {(externalCounts || externalIssue) && <span className="fleet-cluster-external" title={externalIssue ?? t('clusterExternalHint')}>
              {externalCounts && <span className="fleet-cluster-external-dot" aria-hidden="true" />}
              {t('clusterExternal', { count: externalCounts?.count ?? '?' })}
            </span>}
            <button type="button" className="fleet-cluster-close" aria-label={t('clusterClose')} title={t('clusterClose')}
              onClick={collapse}><span aria-hidden="true">×</span></button>
          </div>
        </div>
        <div className="fleet-cluster-body">
          <div className="fleet-cluster-master" hidden={mobileDetail}>
            {rows.length > 0 && <p className="fleet-cluster-scope">{t('clusterScope', { shown: String(rows.length), total: String(total) })}</p>}
            {rows.length > 0 && <div className="fleet-cluster-rows">
              <ul ref={list} role="list" aria-label={t('clusterTickets')}>
                {rows.map((row, index) => {
                  const status = clusterStatus(row)
                  const config = clusterConfig(row, inherited)
                  return <li key={row.id}>
                    <button type="button" className="fleet-cluster-row" data-row={row.id}
                      aria-current={row.id === selected?.id || undefined} aria-controls={detailId}
                      tabIndex={row.id === tabbableId ? 0 : -1} onFocus={() => setFocusedId(row.id)}
                      onKeyDown={event => moveSelection(event, index)} onClick={() => select(row.id)}>
                      <Avatar row={row} />
                      <span className="fleet-cluster-row-main">
                        <span className="fleet-visually-hidden">{agentLogos[row.kind].name}</span>
                        <span className="fleet-cluster-row-title" title={row.title}>{row.title}</span>
                        <span className="fleet-cluster-row-meta" title={config}>
                          <span>{t('clusterGeneration')} {row.generation}</span>
                          <span>{row.summary || config}</span>
                        </span>
                      </span>
                      <span className="fleet-cluster-row-tail">
                        <span className="fleet-cluster-state" data-status={status}>
                          <span className="fleet-cluster-status" data-status={status} aria-hidden="true" />
                          {t(status)}
                        </span>
                        <span className="fleet-cluster-elapsed">{row.runElapsedMs == null ? '—' : clusterElapsed(row.runElapsedMs)}</span>
                      </span>
                    </button>
                  </li>
                })}
              </ul>
            </div>}
            {externalIssue && <div className="fleet-cluster-external-summary" role="status">
              {externalIssue} <button type="button" onClick={retryExternal}>{t('retry')}</button>
            </div>}
            {externalCounts && <p className="fleet-cluster-external-summary">{t('clusterExternalSummary', externalCounts)}</p>}
          </div>
          <section id={detailId} className="fleet-cluster-detail" aria-label={t('clusterDetail')}
            aria-live="polite" hidden={narrow && !mobileDetail}>
            {detailTicket
              ? renderDetail(detailTicket.id, narrow)
              : !narrow && <p className="fleet-cluster-empty">{t(rows.length ? 'clusterChoose' : 'clusterNoTickets')}</p>}
          </section>
        </div>
      </>}
    </aside>, header)}
  </>
}
