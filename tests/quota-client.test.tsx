import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { FleetQuota } from '../src/app/quota-probe.ts'
import { agentLogos } from '../src/client/agent-logos.tsx'
import { QuotaFooter, quotaZh } from '../src/client/quota.tsx'

const resetsAt = '2026-12-26T08:27:00.000Z'
const ok = { status: 'ok', checkedAt: 100 } as const
const data: FleetQuota = {
  codex: { ...ok, plan: 'pro', credits: '42', windows: [{ label: 'week', usedPercent: 20, remainingPercent: 80 }] },
  agy: { ...ok, windows: [{ group: 'Gemini', window: '5h', remainingPercent: 50 }] },
  grok: { ...ok, plan: 'SuperGrok', windows: [{ label: 'week', remainingPercent: 99, resetsAt }] },
  ds: { ...ok, balances: [{ currency: 'CNY', total: '12.40' }] },
}

function render(snapshot?: FleetQuota) {
  const t = (key: string, params?: { time?: string }) =>
    (quotaZh[key as keyof typeof quotaZh] ?? key).replace('{time}', params?.time ?? '')
  return renderToStaticMarkup(<QuotaFooter wide t={t} data={snapshot} error={false} refresh={async () => {}} />)
}

it('pairs each popover heading with its decorative logo, status and check time in footer order', () => {
  const html = render(data)
  const names = ['Codex', 'Antigravity', 'Grok', 'DeepSeek']
  expect([...html.matchAll(/class="fleet-quota-name">([^<]+)/g)].map(match => match[1])).toEqual(names)
  expect(html).toMatch(/title="Codex 80% · Antigravity 50% · Grok 99% \(.+? 重置\) · DeepSeek [^"]*12.40"/)
  const headers = [...html.matchAll(/<section><div class="fleet-quota-header">(.+?)<\/div>/g)]
  const logos = [agentLogos.codex, agentLogos.agy, agentLogos.grok, agentLogos.ds]
  expect(headers).toHaveLength(logos.length)
  headers.forEach(([, header], i) => {
    const { src, name } = logos[i]
    expect(header).toContain(`<h3><img class="fleet-quota-logo" src="${src}" alt=""/> ${name}</h3>`)
    expect(header).toContain('正常</span>')
    expect(header).toContain('<small><time')
  })
})

it('keeps plans, credits and balances as detail rows and groups the reset with its progress bar', () => {
  const html = render(data)
  expect(html).toContain('<dt>套餐</dt><dd>pro</dd>')
  expect(html).toContain('<dt>点数</dt><dd>42</dd>')
  expect(html).toContain('<dt>套餐</dt><dd>SuperGrok</dd>')
  expect(html.match(/<dd class="fleet-quota-meter"><div class="fleet-quota-bar" role="progressbar"/g)).toHaveLength(3)
  expect(html).toContain('aria-label="每周" aria-valuemin="0" aria-valuemax="100" aria-valuenow="99"')
  expect(html).toContain(`</span></div><small><time dateTime="${resetsAt}"`)
  expect(html).toContain('<dt>CNY</dt><dd>12.40</dd>')
})

it('prioritizes the lowest Grok window in compact mode and handles pending, missing and failed probes', () => {
  const low = render({ ...data, grok: { ...ok, windows: [
    { label: 'week', remainingPercent: 99 }, { label: 'month', remainingPercent: 3, resetsAt },
  ] } })
  expect(low).toContain('Grok 低额度 3%')
  expect(low).toContain('<span data-tone="warning">低额度</span>')
  expect(low).toContain('class="fleet-quota-compact" data-tone="warning"')
  expect(low).toContain('class="fleet-quota-rail" data-tone="warning"')
  expect(render({ ...data, grok: { ...ok, status: 'error', error: 'not_found' } })).toContain(quotaZh.quotaGrokMissing)
  expect(render({ ...data, grok: { ...ok, status: 'unconfigured' } })).toContain(quotaZh.quotaGrokLogin)
  expect(render({ ...data, grok: { checkedAt: 0, refreshing: true, status: 'error' } })).toContain('Grok 正在刷新')
  expect(render({ ...data, grok: undefined } as unknown as FleetQuota)).toContain('未配置')
  expect(render()).toContain('Grok —')
})
