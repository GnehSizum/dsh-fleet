import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// Run after pnpm build with Node 24 and a local DSH 0.2.2-rc.5 installation.
// FLEET_DSH=/path/to/dsh FLEET_PLAYWRIGHT=/path/to/playwright FLEET_BROWSER=/path/to/chromium node tests/pulse-web.mjs
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const { chromium } = createRequire(import.meta.url)(process.env.FLEET_PLAYWRIGHT)
const dsh = await realpath(process.env.FLEET_DSH)
const testRoot = join(root, '.local-check/pulse-web')
await mkdir(testRoot, { recursive: true })
const run = await mkdtemp(join(testRoot, 'profile-'))
const profile = join(run, 'dsh')
const web = join(profile, 'profiles/web')
const dirs = Object.fromEntries(['tmp', 'home', 'cache', 'config', 'data', 'runtime', 'state', 'workspace', 'bin']
  .map(name => [name, join(run, name)]))
await Promise.all([mkdir(join(web, 'node_modules'), { recursive: true }),
  ...Object.values(dirs).map(dir => mkdir(dir, { mode: 0o700 }))])
await symlink(root, join(web, 'node_modules/dsh-fleet'), 'dir')
await symlink(fileURLToPath(new URL('./support/pulse-web-sessions.mjs', import.meta.url)), join(web, 'sessions.mjs'))
await writeFile(join(dirs.workspace, 'exec'), 'read -r\n')
await writeFile(join(web, 'package.json'), JSON.stringify({
  name: 'dsh-profile-web', private: true, dependencies: { 'dsh-fleet': 'file:' + root },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-fleet'] } },
}))
await writeFile(join(web, 'cordis.patch.yml'), JSON.stringify([
  { id: 'agent-default-model', config: { provider: 'fleet-pulse-fixture', model: 'fixture' } },
  { id: 'session-title-llm', disabled: true },
  { id: 'deepseek-account', disabled: true },
  { id: 'llm-deepseek-account', disabled: true },
  { id: 'dsh-fleet', config: { stateDir: dirs.state, deliver: { enabled: false } } },
  { insert: [{ id: 'fleet-pulse-fixture', name: './sessions.mjs' }] },
]))
for (const name of ['codex', 'agy']) await writeFile(join(dirs.bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
const preload = fileURLToPath(new URL('./support/quota-web-fetch.mjs', import.meta.url))
const env = {
  PATH: dirs.bin + ':' + process.env.PATH, LANG: 'C.UTF-8', HOME: dirs.home, TMPDIR: dirs.tmp,
  XDG_CACHE_HOME: dirs.cache, XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data,
  XDG_RUNTIME_DIR: dirs.runtime, XDG_STATE_HOME: dirs.state, DSH_HOME: profile,
  AGENTS_HOME: join(run, 'agents'), NODE_DISABLE_COMPILE_CACHE: '1',
  FLEET_DSH_ENTRY: dsh, FLEET_QUOTA_SCENARIO: 'unconfigured', NODE_OPTIONS: `--import=${JSON.stringify(preload)}`,
}
const child = spawn(dsh, ['--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
  { cwd: dirs.workspace, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], detached: true })
const exited = new Promise(resolve => child.once('close', resolve))
const redact = value => String(value).replace(/([?&]token=)[^\s&"'<>]+/gi, '$1[redacted]')
const diagnostics = []
const address = new Promise((resolve, reject) => {
  const deadline = setTimeout(() => reject(new Error('DSH startup timed out')), 18_000)
  child.once('error', error => { clearTimeout(deadline); reject(error) })
  child.once('close', code => { clearTimeout(deadline); reject(new Error('DSH exited: ' + code)) })
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on('line', line => {
      const match = line.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)/)
      if (match) { clearTimeout(deadline); resolve(match[1]) }
      else if (/error|fail|warn/i.test(line)) diagnostics.push(redact(line).slice(0, 300))
    })
  }
})

function fixtureOperation(operation, response = operation) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Fixture timed out: ' + operation)), 12_000)
    child.once('message', ({ type, error }) => {
      clearTimeout(timeout)
      if (type !== response || error) reject(new Error(error ?? 'Unexpected fixture response'))
      else resolve()
    })
    child.send(operation)
  })
}


const ticket = (id, kind, state, title, elapsedMs, stage = null, model = null, effort = null) => ({
  generation: 2, runElapsedMs: state === 'queued' ? null : elapsedMs - 5_000,
  id: id + '-a3d1-49c9-9000-000000000001', kind, state, title, elapsedMs, stage, model, effort, mode: 'implement', initiatorSession: 'pulse-activity',
})
// The preview fixture follows the endpoint's priority and recency order.
const fixtures = [
  ticket('c4d6', 'agy', 'ready', '保存地图回放比对结果', 78_000, 'readyUnreviewed'),
  ticket('3f2a', 'codex', 'running', '检查地图回放日志与时间戳一致性', 124_000, null, 'gpt-5.4', 'high'),
  ticket('d59a', 'ds', 'waiting', '等待补充现场回放数据', 56_000),
  ticket('1a7e', 'ds', 'queued', '核对点云坐标系与采样频率', 7_000, null, 'deepseek-pro', 'max'),
  ticket('7aa1', 'agy', 'blocked', '确认回放数据的时间基准', 38_000, 'attention'),
  ticket('817b', 'agy', 'running', '对比前后端轨迹平滑程度', 96_000, null, 'gemini-3.1-pro'),
  ticket('b89f', 'codex', 'failed', '检查历史回放的异常断点', 76_000, 'failedUnreviewed'),
  ticket('11ca', 'codex', 'queued', '汇总异常时间段和对应传感器', 12_000),
  ticket('8d3b', 'ds', 'done', '归档原始采样记录', 130_000),
  ticket('e882', 'codex', 'blocked', '检查缺少位姿的历史片段', 39_000, 'blockedLegacy'),
]
const active = fixtures[1]
const sorted = ['3f2a', '817b', 'd59a', '7aa1', 'e882', '1a7e', '11ca', 'c4d6', 'b89f', '8d3b']
const preview = [...sorted.map(short => fixtures.find(row => row.id.startsWith(short))),
  ...Array.from({ length: 40 }, (_, i) => ticket(`idle-${i}`, 'ds', 'done', `已归档的历史回放 ${i + 1}`, 300_000))]
let panelRows = []
let outsideCurrentPage = false
const exampleAt = Date.now()
const eventTime = minutes => exampleAt - minutes * 60_000
let tickets = []
let failExternal = false
const polls = []
const externalRequests = []
const detailRequests = []
const modelRequests = []
const pageErrors = []
let browserTmp
let context, page
let phase = 'isolated DSH startup'

try {
  const url = await address
  await fixtureOperation('create-sessions', 'sessions-created')
  const origin = new URL(url).origin
  phase = 'isolated browser startup'
  browserTmp = await mkdtemp(join(tmpdir(), 'fleet-'))
  context = await chromium.launchPersistentContext(join(run, 'browser'), {
    executablePath: process.env.FLEET_BROWSER, chromiumSandbox: false, headless: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'no-preference',
    env: { ...env, NODE_OPTIONS: '', TMPDIR: browserTmp },
    args: ['--disable-crash-reporter', '--disable-breakpad', '--disable-dev-shm-usage', '--disable-sync', '--no-first-run'],
  })
  await context.route(url => url.origin !== origin, route => route.abort())
  await context.route(url => url.pathname === '/fleet/api/external', async route => {
    const request = route.request()
    externalRequests.push({ search: new URL(request.url()).search, method: request.method(), header: request.headers()['x-fleet-request'] })
    if (failExternal) await route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } })
    else await route.continue()
  })
  await context.route(url => url.pathname === '/fleet/api/tickets' && url.searchParams.get('cluster') === 'true' && url.searchParams.get('limit') === '50', async route => {
    const request = route.request()
    const session = new URL(request.url()).searchParams.get('session')
    polls.push({ session, method: request.method(), header: request.headers()['x-fleet-request'] })
    const rows = session === 'pulse-activity' ? tickets : []
    await route.fulfill({ json: { total: rows.length ? 73 : 0, running: rows.length ? 2 : 0, tickets: rows, offset: 0, limit: 50 } })
  })
  await context.route(url => url.pathname === '/fleet/api/tickets' && url.searchParams.get('cluster') !== 'true', async route => {
    const query = new URL(route.request().url()).searchParams
    const q = query.get('q')
    const id = query.get('ticketId')
    const rows = id ? fixtures.filter(row => row.id === id) : panelRows.filter(row =>
      (!outsideCurrentPage || row.id !== active.id) && (!q || row.title.includes(q)))
    await route.fulfill({ json: { total: rows.length, running: 2, tickets: rows.slice(0, +query.get('limit')), offset: 0, limit: +query.get('limit') } })
  })
  await context.route(url => url.pathname === '/fleet/api/session/models', async route => {
    const url = new URL(route.request().url())
    modelRequests.push(url.searchParams.get('session'))
    await route.fulfill({ json: { effective: { ds: { model: 'deepseek-flash', effort: 'high' } } } })
  })
  await context.route(url => url.pathname.startsWith('/fleet/api/tickets/'), async route => {
    const request = route.request()
    const id = new URL(request.url()).pathname.split('/').at(-1)
    detailRequests.push({ id, method: request.method(), header: request.headers()['x-fleet-request'] })
    const row = fixtures.find(({ id: ticketId }) => ticketId === id)
    if (!row) return route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } })
    const fallbackFrom = row.id === active.id ? 'agy' : undefined
    await route.fulfill({ json: {
      ticket: { ...row, branch: 'fleet/fixture', generation: 2, createdAt: eventTime(3), updatedAt: eventTime(1),
        fallbackFrom, currentRunId: row.stage === 'blockedLegacy' ? 'unfinished-run' : undefined },
      attention: row.stage === 'attention' ? {
        attentionId: 'time-base', question: '回放时间戳应以哪个时钟为准？', options: ['传感器时钟', '主机时钟'],
      } : null,
      elapsedMs: row.elapsedMs, runElapsedMs: row.runElapsedMs, permissions: [],
      progressSummary: row.state === 'running' ? '正在检查末段轨迹' : undefined,
      action: row.state === 'running' ? { kind: 'cancel' } : row.stage === 'blockedLegacy' ? { kind: 'recheck' } : null,
      executionConfig: { model: row.model, effort: row.effort, modelSource: 'ticket' },
      report: {
        state: 'ready', generation: 1, runId: 'previous',
        summary: '已完成首轮地图回放，时间戳检查通过，继续检查末段轨迹。',
        tests: [{ command: 'pnpm check', exitCode: 0 }, { command: 'pnpm build', exitCode: 0 }],
      },
      trace: [
        { at: eventTime(0), event: 'progress', kind: row.kind, attempt: 1, summary: '已同步轨迹检查进度' },
        { at: eventTime(2), event: 'started', kind: row.kind, attempt: 1 },
        { at: eventTime(4), event: 'queued', kind: row.kind, attempt: 0 },
        { at: eventTime(6), event: 'delegate', kind: row.kind, attempt: 0 },
      ],
      audit: [
        { createdAt: eventTime(1), actor: 'main', action: '确认回放参数', detail: '使用同一份采样记录' },
        { createdAt: eventTime(3), actor: 'system', action: '切换执行器', detail: 'Antigravity → Codex' },
        { createdAt: eventTime(5), actor: 'main', action: '创建任务', detail: '' },
      ],
    } })
  })
  page = context.pages()[0]
  page.setDefaultTimeout(7_000)
  page.on('pageerror', error => pageErrors.push(redact(error.message)))

  const cluster = page.locator('.fleet-cluster')
  const sidebar = page.locator('[data-sidebar-right-panel][data-sidebar-right-session="pulse-activity"]')
  const expandedSidebar = sidebar.locator('xpath=self::*[@data-sidebar-right-open]')
  const sidebarDetail = sidebar.getByRole('region', { name: 'Agent 详情' })
  const detail = cluster.getByRole('region', { name: 'Agent 详情' })
  const master = cluster.locator('.fleet-cluster-master')
  const list = cluster.locator('.fleet-cluster-rows')
  const row = short => list.locator(`button[data-row^="${short}"]`)
  const toggle = page.locator('.fleet-cluster-toggle')
  const external = cluster.locator('.fleet-cluster-external')
  const externalSummary = cluster.locator('.fleet-cluster-external-summary')
  const composer = page.locator('[data-composer-card]:visible')
  const openSession = title => page.getByText(title, { exact: true }).first().click()
  const waitForPoll = session => page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === '/fleet/api/tickets' && url.searchParams.get('session') === session
      && url.searchParams.get('cluster') === 'true' && url.searchParams.get('limit') === '50'
  })
  const capture = async name => {
    if (!process.argv.includes('--screenshots')) return
    await page.mouse.move(4, 80)
    await page.screenshot({ path: join(root, 'docs/screenshots', name + '.png'), animations: 'disabled' })
  }
  const firstMessage = page.getByText('请检查地图回放日志和传感器的时间戳。', { exact: true })
  async function fillsHeader() {
    const layout = await cluster.evaluate(el => {
      const header = el.parentElement
      const style = getComputedStyle(header)
      const box = el.getBoundingClientRect()
      const leading = header.getBoundingClientRect().left + header.clientLeft + parseFloat(style.paddingLeft)
      const trailing = leading + header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      return { left: box.left, right: box.right, height: box.height, leading, trailing, viewportHeight: innerHeight,
        inFlow: header.matches('header') && getComputedStyle(el).position === 'static' }
    })
    assert.ok(layout.inFlow && Math.abs(layout.left - layout.leading) <= 1 && Math.abs(layout.right - layout.trailing) <= 1,
      JSON.stringify(layout))
    assert.ok(layout.height <= Math.min(layout.viewportHeight * .48, 480) + 1, JSON.stringify(layout))
  }

  async function columns() {
    const left = await master.boundingBox()
    const right = await detail.boundingBox()
    assert.ok(left && right && left.width >= 320 && left.width <= 380 && right.width > 0)
    assert.ok(Math.abs(left.x + left.width - right.x) <= 1 && Math.abs(left.y - right.y) <= 1)
    const card = await cluster.boundingBox()
    assert.ok(Math.abs(card.x + card.width - right.x - right.width) <= 1)
  }

  async function clearsConversation(surface = toggle) {
    await firstMessage.waitFor()
    const composerLayout = await composer.evaluate(el => {
      const scrolled = []
      for (let node = el; node; node = node.parentElement) {
        if (node.scrollLeft) scrolled.push({
          name: node.className, phase: node.dataset.phase, left: node.scrollLeft,
          overflow: getComputedStyle(node).overflow, width: node.clientWidth, scrollWidth: node.scrollWidth,
        })
      }
      const { left, right } = el.getBoundingClientRect()
      return { left, right, width: window.innerWidth, scrolled }
    })
    assert.ok(composerLayout.left >= 0 && composerLayout.right <= composerLayout.width && !composerLayout.scrolled.length,
      JSON.stringify(composerLayout))
    for (const item of [firstMessage, composer]) {
      const card = await surface.boundingBox()
      const box = await item.boundingBox()
      assert.ok(card && box, 'The cluster and the conversation region are visible')
      assert.ok(card.y + card.height <= box.y,
        `The cluster reserves space above the conversation (card bottom ${card.y + card.height}, target top ${box.y})`)
      const hit = await item.evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect()
        const target = document.elementFromPoint(x + width / 2, y + height / 2)
        return { reachable: el.contains(target) || !!target?.contains(el), target: target?.className }
      })
      assert.ok(hit.reachable, `The conversation remains hit-testable (hit ${hit.target})`)
    }
  }

  phase = 'empty conversation and session GET contract'
  await page.goto(url)
  await page.getByRole('button', { name: '继续', exact: true }).click({ timeout: 2_000 }).catch(() => {})
  await page.getByRole('button', { name: 'Agent Fleet', exact: true }).click()
  const panel = page.locator('main.fleet-panel')
  await page.setViewportSize({ width: 390, height: 844 })
  await panel.getByText('还没有工单', { exact: true }).waitFor()
  assert.equal(await panel.locator('.fleet-pagination').count(), 0)
  const help = panel.getByText('如何派工', { exact: true })
  await help.press('Enter')
  await panel.getByText(/^在会话中描述任务/).waitFor()
  await capture('p2-empty-390')
  await page.setViewportSize({ width: 1440, height: 900 })
  await Promise.all([waitForPoll('pulse-activity'), openSession('检查地图回放')])
  await composer.waitFor()
  assert.equal(await toggle.count(), 0)
  assert.ok(polls.some(item => item.session === 'pulse-activity' && item.method === 'GET' && item.header === '1'))
  assert.deepEqual(detailRequests, [])

  phase = 'live external CLI with no tickets and protected API'
  assert.equal((await context.request.get(origin + '/fleet/api/external')).status(), 403)
  await fixtureOperation('start-codex')
  await toggle.waitFor({ timeout: 10_000 })
  await toggle.click()
  await external.getByText('外部 1', { exact: true }).waitFor({ timeout: 10_000 })
  assert.equal(await external.getAttribute('title'), '直接调用 CLI 的运行，不在派工记录中')
  await cluster.getByText('工作中 0', { exact: true }).waitFor()
  assert.equal(await list.count(), 0)
  await externalSummary.getByText('外部运行 1（Codex 1 · Antigravity 0）', { exact: true }).waitFor()
  await toggle.click()
  const response = await context.request.get(origin + '/fleet/api/external', { headers: { 'x-fleet-request': '1' } })
  assert.equal(response.status(), 200)
  const payload = await response.json()
  assert.ok(Number.isFinite(payload.checkedAt))
  assert.deepEqual(payload, { count: 1, byKind: { codex: 1, agy: 0 }, checkedAt: payload.checkedAt, state: 'ok' })

  phase = 'compact toolbar entry and expanded ticket list'
  tickets = preview
  panelRows = fixtures
  await fixtureOperation('start-agy')
  await page.waitForFunction(() => document.querySelector('.fleet-cluster-count')?.textContent === '73')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(await toggle.evaluate(el => document.getElementById(el.getAttribute('aria-controls')).hidden), true)
  assert.equal(await toggle.evaluate(el => !!el.closest('header')), true)
  await clearsConversation()

  await toggle.focus()
  await page.keyboard.press('Enter')
  await row('3f2a').waitFor()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  assert.deepEqual(await cluster.evaluate(el => {
    const style = getComputedStyle(el)
    return [style.animationDuration, style.animationTimingFunction]
  }), ['0.18s', 'ease-out'])
  await cluster.getByText('会话模型', { exact: true }).waitFor()
  await cluster.getByText('fixture', { exact: true }).waitFor()
  assert.equal(await cluster.getByText('Fleet 执行默认', { exact: true }).count(), 0)
  await external.getByText('外部 2', { exact: true }).waitFor({ timeout: 10_000 })
  assert.equal((await cluster.locator('.fleet-cluster-stats > span').allTextContents()).join(' '), '工作中 2 外部 2')
  assert.equal(await list.locator('button[data-row]').count(), 50)
  assert.deepEqual(await list.locator('button[data-row]').evaluateAll(elements => elements.slice(0, 10).map(el => el.dataset.row.slice(0, 4))), sorted)
  await cluster.getByText('预览 50 / 共 73 张工单', { exact: true }).waitFor()
  assert.equal(await toggle.locator('.fleet-cluster-count').count(), 0)
  assert.ok(await list.evaluate(el => el.clientHeight < el.scrollHeight))
  await externalSummary.getByText('外部运行 2（Codex 1 · Antigravity 1）', { exact: true }).waitFor()
  await row('3f2a').getByText('gpt-5.4 · high', { exact: true }).waitFor()
  await row('817b').getByText('gemini-3.1-pro · 继承', { exact: true }).waitFor()
  await row('11ca').getByText('继承', { exact: true }).waitFor()
  assert.equal(await row('3f2a').locator('.fleet-cluster-row-title').innerText(), active.title)
  assert.equal(await row('7aa1').getByText('待回答', { exact: true }).count(), 1)
  assert.equal(await row('d59a').getByText('等待输入', { exact: true }).count(), 1)
  await cluster.getByRole('list', { name: '集群工单' }).waitFor()
  await detail.getByText('从左侧选择一张工单。', { exact: true }).waitFor()
  assert.equal(await detail.getAttribute('aria-live'), 'polite')
  assert.deepEqual(detailRequests, [])
  await page.waitForFunction(() => !document.querySelector('.fleet-cluster').getAnimations().length)
  await fillsHeader()
  await columns()
  await clearsConversation(cluster)
  await row('8d3b').scrollIntoViewIfNeeded()
  assert.ok(await list.evaluate(el => el.scrollTop > 0))
  await list.evaluate(el => { el.scrollTop = 0 })

  phase = 'inline detail, keyboard selection and independent scroll'
  await row('3f2a').click()
  await detail.getByRole('heading', { name: active.title }).waitFor()
  await detail.getByText(/Codex · gpt-5.4 · high/).waitFor()
  await detail.getByText('正在检查末段轨迹', { exact: true }).waitFor()
  await detail.getByText(/历史报告/).waitFor()
  assert.equal(await detail.getByText('pnpm check', { exact: true }).isVisible(), false)
  await detail.getByText('Antigravity', { exact: true }).waitFor()
  assert.deepEqual(detailRequests[0], { id: active.id, method: 'GET', header: '1' })
  assert.equal(await row('3f2a').getAttribute('aria-current'), 'true')
  assert.equal(await row('3f2a').getAttribute('aria-controls'), await detail.getAttribute('id'))
  assert.equal(await expandedSidebar.count(), 0)
  assert.equal(await detail.locator('.fleet-cluster-events li').count(), 5)
  assert.match(await detail.locator('.fleet-cluster-events li').first().innerText(), /已同步轨迹检查进度/)
  assert.match(await detail.locator('.fleet-cluster-events li').nth(1).innerText(), /确认回放参数/)
  await page.keyboard.press('ArrowDown')
  await detail.getByRole('heading', { name: fixtures[5].title }).waitFor()
  assert.equal(await row('817b').getAttribute('aria-current'), 'true')
  assert.equal(await row('817b').evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true)
  assert.equal(await row('3f2a').getAttribute('tabindex'), '-1')
  await page.keyboard.press('ArrowUp')
  await detail.getByRole('heading', { name: active.title }).waitFor()
  await columns()
  await page.setViewportSize({ width: 1440, height: 650 })
  const detailContent = detail.locator('.fleet-cluster-detail-content')
  await page.keyboard.press('Tab')
  assert.equal(await detailContent.evaluate(el => el === document.activeElement), true)
  await page.keyboard.press('End')
  await page.waitForFunction(() => {
    const el = document.querySelector('.fleet-cluster-detail-content')
    return el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop <= 1
  })
  assert.equal(await list.evaluate(el => el.scrollTop), 0, 'Scrolling details leaves the list in place')
  await detailContent.evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }))
  await row('8d3b').scrollIntoViewIfNeeded()
  assert.ok(await list.evaluate(el => el.scrollTop > 0))
  assert.equal(await detailContent.evaluate(el => el.scrollTop), 0, 'Scrolling the list leaves details in place')
  await list.evaluate(el => { el.scrollTop = 0 })
  await page.setViewportSize({ width: 1440, height: 900 })
  await row('3f2a').focus()
  await clearsConversation(cluster)
  await capture('p2-cluster-scope')

  phase = 'optional native sidebar, Escape and close-button focus restoration'
  await detail.getByRole('button', { name: '在右侧栏打开' }).click()
  await sidebarDetail.getByRole('heading', { name: active.title }).waitFor()
  await page.waitForFunction(() => document.activeElement?.matches('.fleet-cluster-detail'))
  await page.keyboard.press('Escape')
  await expandedSidebar.waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.activeElement?.matches('.fleet-cluster-toggle'))
  await page.keyboard.press('Escape')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  await clearsConversation()
  await toggle.click()
  await row('3f2a').focus()
  await page.keyboard.press('Escape')
  await cluster.waitFor({ state: 'hidden' })
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true)
  await toggle.click()
  await cluster.getByRole('button', { name: '收起 Agent 集群' }).click()
  await cluster.waitFor({ state: 'hidden' })
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true)

  phase = 'desktop/mobile breakpoint and 390px reduced-motion single column'
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark', contrast: 'more' })
  await page.setViewportSize({ width: 1440, height: 844 })
  await toggle.click()
  await detail.getByRole('heading', { name: active.title }).waitFor()
  await columns()
  await fillsHeader()
  // Shrink just the component, leaving the browser at desktop width.
  await cluster.evaluate(el => { el.style.inlineSize = '700px' })
  await detail.waitFor({ state: 'hidden' })
  await list.waitFor()
  assert.equal(await cluster.evaluate(el => el.hasAttribute('data-narrow') && el.scrollWidth <= el.clientWidth), true)
  await cluster.evaluate(el => { el.style.removeProperty('inline-size') })
  await cluster.getByRole('button', { name: '收起 Agent 集群' }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await clearsConversation()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
  await toggle.click()
  await externalSummary.waitFor()
  assert.equal(await cluster.evaluate(el => el.getAnimations({ subtree: true }).length), 0)
  await fillsHeader()
  assert.equal(await detail.isVisible(), false)
  await clearsConversation(cluster)
  await row('7aa1').getByText('待回答', { exact: true }).waitFor()
  assert.equal(await row('3f2a').locator('.fleet-cluster-task').isVisible(), false)
  await row('817b').focus()
  await page.keyboard.press('ArrowUp')
  assert.equal(await row('3f2a').evaluate(el => el === document.activeElement), true)
  assert.equal(await detail.isVisible(), false)
  await page.keyboard.press('Enter')
  await detail.getByText('正在检查末段轨迹', { exact: true }).waitFor()
  assert.equal(await list.isVisible(), false)
  assert.equal(await detail.getByRole('button', { name: '在右侧栏打开' }).count(), 0)
  const card = await cluster.boundingBox()
  const mobile = await detail.boundingBox()
  assert.ok(mobile && Math.abs(card.width - mobile.width - 2) <= 1)
  assert.ok(await detailContent.evaluate(el => el.scrollWidth === el.clientWidth))
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
  assert.equal(await expandedSidebar.count(), 0)
  await clearsConversation(cluster)
  await cluster.getByRole('button', { name: '返回集群' }).click()
  await page.waitForFunction(() => document.activeElement?.matches('button[data-row^="3f2a"]'))

  phase = 'hidden polling, resuming, and switching sessions'
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const before = [polls.length, modelRequests.length, detailRequests.length, externalRequests.length]
  await delay(3200)
  assert.deepEqual([polls.length, modelRequests.length, detailRequests.length, externalRequests.length], before)
  await Promise.all([waitForPoll('pulse-activity'), page.evaluate(() => {
    Reflect.deleteProperty(document, 'visibilityState')
    document.dispatchEvent(new Event('visibilitychange'))
  })])
  phase = 'external polling failure marks the count unavailable and keeps the ticket list'
  failExternal = true
  await page.waitForResponse(response => new URL(response.url()).pathname === '/fleet/api/external' && response.status() === 503)
  await external.getByText('外部 ?', { exact: true }).waitFor()
  assert.equal(await external.getAttribute('title'), '暂时无法检查外部运行')
  await row('3f2a').waitFor()
  failExternal = false
  await cluster.getByRole('button', { name: '重试', exact: true }).click()
  await external.getByText('外部 2', { exact: true }).waitFor()

  phase = 'external counts across sessions and back to zero'
  await page.setViewportSize({ width: 1440, height: 900 })
  await Promise.all([waitForPoll('pulse-empty'), openSession('空闲对照会话')])
  await toggle.click()
  await external.getByText('外部 2', { exact: true }).waitFor({ timeout: 10_000 })
  await cluster.getByText('工作中 0', { exact: true }).waitFor()
  await cluster.getByText('Fleet 执行默认', { exact: true }).waitFor()
  await cluster.getByText('deepseek-flash · high', { exact: true }).waitFor()
  assert.ok(modelRequests.includes('pulse-empty'))
  await fixtureOperation('stop-external')
  await toggle.waitFor({ state: 'hidden' })
  await Promise.all([waitForPoll('pulse-activity'), openSession('检查地图回放')])
  await toggle.waitFor()
  await external.waitFor({ state: 'detached' })
  await externalSummary.waitFor({ state: 'detached' })
  assert.ok(externalRequests.length > 1)
  assert.ok(externalRequests.every(item => item.search === '' && item.method === 'GET' && item.header === '1'))
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click()
  await row('3f2a').click()
  await detail.getByRole('button', { name: '在右侧栏打开' }).click()
  const jump = sidebarDetail.getByRole('button', { name: '打开派工台' })
  await jump.waitFor()
  outsideCurrentPage = true
  const directRequest = page.waitForRequest(request => new URL(request.url()).searchParams.get('ticketId') === active.id)
  await jump.click()
  await directRequest
  await panel.waitFor()
  await panel.getByRole('region', { name: '工单详情' }).getByRole('heading', { name: active.title }).waitFor()
  assert.equal(await panel.getByRole('option', { name: /时间戳一致性/ }).count(), 0)
  await page.waitForFunction(() => document.activeElement?.matches('.fleet-detail'))
  await panel.evaluate(el => { el.style.inlineSize = '660px' })
  const directBack = panel.getByRole('button', { name: '返回工单列表' })
  await directBack.waitFor()
  assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth), true)
  await directBack.click()
  await page.waitForFunction(() => document.activeElement?.matches('.fleet-list [role="listbox"], .fleet-list'))
  await panel.evaluate(el => { el.style.removeProperty('inline-size') })
  outsideCurrentPage = false
  await toggle.waitFor({ state: 'hidden' })

  phase = 'desktop split view and 390px detail navigation'
  await panel.getByRole('tab', { name: '工单', exact: true }).click()
  const options = panel.getByRole('listbox', { name: '工单' })
  const detailView = panel.getByRole('region', { name: '工单详情' })
  await options.getByRole('option', { name: /时间基准/ }).click()
  await detailView.waitFor()
  assert.ok(await options.isVisible())
  assert.ok((await detailView.boundingBox()).x > (await options.boundingBox()).x)
  await options.getByRole('option', { name: /时间基准/ }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light', contrast: 'no-preference' })
  const filter = panel.getByRole('searchbox')
  assert.equal(await panel.locator('.fleet-pagination').count(), 0)
  await filter.fill('没有匹配记录')
  await filter.press('Enter')
  const clear = panel.getByRole('button', { name: '清除筛选' })
  await panel.getByText('没有匹配的工单', { exact: true }).waitFor()
  await clear.click()
  assert.equal(await filter.inputValue(), '')
  await options.waitFor()
  await filter.fill('回放')
  await filter.press('Enter')
  await options.getByRole('option', { name: /时间基准/ }).waitFor()
  await page.waitForFunction(() => document.querySelectorAll('main.fleet-panel [role=option]').length === 5)
  const back = detailView.getByRole('button', { name: '返回工单列表' })
  const answer = detailView.getByRole('button', { name: '回答并继续' })
  async function firstScreen(target) {
    const box = await target.boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844)
  }
  const questionTicket = options.getByRole('option', { name: /时间基准/ })
  await questionTicket.scrollIntoViewIfNeeded()
  const scrollPosition = () => options.evaluate(el => [el.scrollTop, el.closest('.fleet-panel').scrollTop])
  const beforeDetail = await scrollPosition()
  assert.ok(beforeDetail.some(top => top > 0), 'The list uses a nonzero scroll position')
  await questionTicket.click()
  await answer.waitFor()
  assert.equal(await options.isVisible(), false)
  assert.equal(await panel.getByRole('button', { name: '下一页' }).isVisible(), false)
  await page.waitForFunction(() => document.activeElement?.matches('.fleet-detail-back'))
  await firstScreen(back)
  await firstScreen(answer)
  const field = detailView.getByRole('textbox', { name: '你的回答' })
  await detailView.getByRole('button', { name: '传感器时钟' }).press('Enter')
  assert.equal(await field.evaluate(el => el === document.activeElement), true)
  assert.equal(await field.inputValue(), '传感器时钟')
  await field.press('End')
  await field.press('Shift+Enter')
  await field.pressSequentially('UTC')
  assert.equal(await field.inputValue(), '传感器时钟\nUTC')
  assert.equal(await answer.isEnabled(), true)
  await back.click()
  assert.equal(await filter.inputValue(), '回放')
  assert.deepEqual(await scrollPosition(), beforeDetail)
  assert.equal(await options.evaluate(el => document.activeElement === el), true)
  assert.equal(await options.getAttribute('aria-activedescendant'), await questionTicket.getAttribute('id'))
  await options.press('Enter')
  await answer.waitFor()
  await back.click()
  await filter.fill('')
  await filter.press('Enter')
  for (const [ticket, action] of [[/缺少位姿/, '重新核查'], [/时间戳一致性/, '取消任务']]) {
    await options.getByRole('option', { name: ticket }).click()
    const target = detailView.getByRole('button', { name: action, exact: true })
    await target.waitFor()
    await firstScreen(target)
    await back.click()
  }
  assert.equal(await panel.evaluate(el => el.scrollWidth), 390)
  phase = '390px session Fleet detail navigation'
  await page.setViewportSize({ width: 1440, height: 900 })
  await openSession('检查地图回放')
  await page.getByRole('tab', { name: '派工', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  const sessionFleet = page.getByRole('region', { name: '本会话的派工' })
  const sessionOptions = sessionFleet.getByRole('listbox', { name: '工单' })
  await sessionOptions.getByRole('option', { name: /时间基准/ }).click()
  const sessionAnswer = sessionFleet.getByRole('button', { name: '回答并继续' })
  await sessionAnswer.waitFor()
  assert.equal(await sessionOptions.isVisible(), false)
  await firstScreen(sessionAnswer)
  await sessionFleet.getByRole('button', { name: '返回工单列表' }).click()
  assert.equal(await sessionOptions.evaluate(el => el === document.activeElement), true)
  assert.deepEqual(pageErrors, [])
  console.log('Isolated DSH Web verified: cluster layout, native and inline details, and mobile ticket navigation.')
} catch (error) {
  console.error(phase, redact(error))
  if (page) await page.screenshot({ path: join(testRoot, 'debug.png'), timeout: 3000 }).catch(() => {})
  console.error(diagnostics, pageErrors)
  process.exitCode = 1
} finally {
  try {
    await context?.close()
  } finally {
    function stop(signal) {
      if (!child.pid) return
      try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    stop('SIGTERM')
    if (await Promise.race([exited.then(() => false), delay(2_000, true, { ref: false })])) stop('SIGKILL')
    await exited
    if (browserTmp) await rm(browserTmp, { recursive: true, force: true })
    await rm(run, { recursive: true, force: true })
  }
}
