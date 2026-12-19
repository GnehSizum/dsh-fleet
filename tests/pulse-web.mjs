import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// Run after pnpm build with Node 24+ and a local DSH 0.3.x installation.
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
const env = {
  PATH: dirs.bin + ':' + process.env.PATH, LANG: 'C.UTF-8', HOME: dirs.home, TMPDIR: dirs.tmp,
  XDG_CACHE_HOME: dirs.cache, XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data,
  XDG_RUNTIME_DIR: dirs.runtime, XDG_STATE_HOME: dirs.state, DSH_HOME: profile,
  AGENTS_HOME: join(run, 'agents'), NODE_DISABLE_COMPILE_CACHE: '1',
  FLEET_DSH_ENTRY: dsh,
}
const child = spawn(process.execPath, [dsh, '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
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
const exampleAt = Date.now()
const eventTime = minutes => exampleAt - minutes * 60_000
const polls = []
const unexpected = []
const detailRequests = []
const writes = []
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
  let teamEnabled = false
  let teamCancelled = false
  const teamRequests = []
  await context.route(url => url.pathname.startsWith('/fleet/api/'), async route => {
    const { pathname, searchParams: query } = new URL(route.request().url())
    if (teamEnabled && pathname === '/fleet/api/control') {
      const response = await route.fetch()
      return route.fulfill({ json: { ...await response.json(), team: { available: true } } })
    }
    if (pathname.startsWith('/fleet/api/teams')) {
      const request = route.request()
      assert.equal(request.headers()['x-fleet-request'], '1')
      teamRequests.push(pathname)
      const row = { teamId: 'alpha', state: teamCancelled ? 'cancelled' : 'running', succeeded: 1, total: 2 }
      if (pathname === '/fleet/api/teams') return route.fulfill({ json: { teams: [row] } })
      if (pathname === '/fleet/api/teams/alpha') return route.fulfill({ json: {
        ...row, knownTokens: 15, totalBudgetTokens: null, endedAt: teamCancelled ? 1 : null,
        metering: { status: 'unknown', reasons: ['missing_usage'] },
        tasks: [{ taskKey: 'a', budgetTokens: null, state: 'succeeded' }, { taskKey: 'b', budgetTokens: 50, dependsOn: ['a'], frozenReason: 'lease' }],
        integration: { status: 'pending' }, production: { status: 'unproven', reasons: ['team_pending'] },
      } })
      assert.equal(pathname, '/fleet/api/teams/alpha/cancel')
      assert.equal(request.method(), 'POST')
      assert.ok(request.postDataJSON().reason.trim())
      teamCancelled = true
      return route.fulfill({ json: { cancelled: true } })
    }
    if (pathname === '/fleet/api/health' || pathname === '/fleet/api/control') return route.continue()
    if (pathname !== '/fleet/api/tickets') {
      unexpected.push(pathname)
      return route.abort()
    }
    polls.push({ ...Object.fromEntries(query), header: route.request().headers()['x-fleet-request'] })
    const session = query.get('session')
    const rows = fixtures.filter(row => (!session || row.initiatorSession === session)
      && (!query.has('needs') || row.stage) && (!query.has('q') || row.title.includes(query.get('q'))))
    const limit = Number(query.get('limit'))
    await route.fulfill({ json: { total: rows.length, running: rows.filter(row => row.state === 'running').length,
      tickets: rows.slice(0, limit), repos: rows.length || query.has('q') ? ['/fixture'] : [], offset: 0, limit } })
  })
  await context.route(url => url.pathname.startsWith('/fleet/api/tickets/'), async route => {
    const request = route.request()
    const [, , , , id, action] = new URL(request.url()).pathname.split('/')
    if (request.method() === 'POST') {
      writes.push({ id, action, body: request.postDataJSON() })
      return route.fulfill({ json: { generation: 3, state: 'queued', cancelled: true } })
    }
    detailRequests.push({ id, method: request.method(), header: request.headers()['x-fleet-request'] })
    const row = fixtures.find(({ id: ticketId }) => ticketId === id)
    if (!row) return route.fulfill({ status: 503, json: { error: 'Fixture unavailable' } })
    const fallbackFrom = row.id === active.id ? 'agy' : undefined
    await route.fulfill({ json: {
      teamId: 'alpha',
      ticket: { ...row, branch: 'fleet/fixture', generation: 2, createdAt: eventTime(3), updatedAt: eventTime(1),
        fallbackFrom, currentRunId: row.stage === 'blockedLegacy' ? 'unfinished-run' : undefined },
      attention: row.stage === 'attention' ? {
        attentionId: 'time-base', question: '回放时间戳应以哪个时钟为准？', options: ['传感器时钟', '主机时钟'],
      } : null,
      elapsedMs: row.elapsedMs, runElapsedMs: row.runElapsedMs, permissions: [],
      progressSummary: row.state === 'running' ? '正在检查末段轨迹' : undefined,
      action: row.state === 'running' ? { kind: 'cancel' } : row.stage === 'blockedLegacy' ? { kind: 'recheck' }
        : row.state === 'failed' ? { kind: 'retry' } : row.stage === 'attention' ? { kind: 'answer' } : null,
      executionConfig: { model: row.model, effort: row.effort, modelSource: 'ticket' },
      review: { verdict: 'changes_requested', generation: 2, summary: '需要补充回放测试', findings: [] },
      report: {
        state: 'ready', generation: row.state === 'ready' ? 2 : 1, runId: 'fixture-run',
        artifacts: [{ path: 'fixture.diff.txt', kind: 'diff', diff: { commits: null, staged: 'map.ts | 2 ++', unstaged: '', untracked: '' } }],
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

  phase = 'session badge and scoped navigation'
  await page.goto(url)
  await page.getByRole('button', { name: '继续', exact: true }).click({ timeout: 2_000 }).catch(() => {})
  const openSession = title => page.getByText(title, { exact: true }).first().click()
  const badge = page.locator('.fleet-session-badge')
  await openSession('空闲对照会话')
  await badge.getByText('0', { exact: true }).waitFor()
  await openSession('检查地图回放')
  await badge.getByText('10', { exact: true }).waitFor()
  assert.match(await badge.getAttribute('title'), /运行中 2 张/)
  assert.deepEqual(detailRequests, [])
  assert.ok(polls.length >= 2 && polls.every(({ session, limit, header, cluster }) =>
    session && limit === '1' && header === '1' && !cluster))
  assert.equal(await page.locator('[data-fleet-tab-indicator], .fleet-quota, .fleet-cluster').count(), 0)
  await badge.click()
  const panel = page.locator('main.fleet-panel')
  await panel.getByText('当前会话 · pulse-activity').waitFor()
  await panel.getByRole('option', { name: /时间基准/ }).waitFor()
  assert.ok(polls.some(query => query.limit === '20' && query.session === 'pulse-activity'))
  assert.ok(polls.every(query => query.session))
  await panel.getByRole('tab', { name: /待处理/ }).click()
  await panel.getByRole('group', { name: '待回答' }).waitFor()
  assert.ok(polls.some(query => query.needs && query.session === 'pulse-activity' && query.limit === '20'))
  await panel.getByRole('button', { name: '查看全部会话' }).click()
  await panel.getByRole('option', { name: /保存地图/ }).click()
  await panel.getByText('需要补充回放测试').waitFor()
  await panel.getByText('查看 diff 摘要', { exact: true }).click()
  await panel.getByText(/map.ts \| 2 \+\+/).first().waitFor()
  assert.ok(polls.some(query => query.limit === '20' && !query.session))

  await panel.getByText('团队 ID · alpha').waitFor()
  phase = 'dispatch controls and health'
  await panel.getByRole('tab', { name: '设置' }).click()
  const settings = panel.getByRole('tabpanel', { name: '设置' })
  await panel.locator('.fleet-health-dot').waitFor()
  assert.equal(await settings.getByRole('spinbutton').count(), 4)
  assert.equal(await settings.getByRole('combobox').count(), 0)
  await settings.getByRole('button', { name: '暂停派工' }).click()
  await settings.getByRole('button', { name: '恢复派工' }).click()
  await settings.getByRole('spinbutton', { name: '全局并发' }).fill('3')
  await settings.getByRole('spinbutton', { name: 'Codex' }).fill('1')
  const saved = page.waitForResponse(response => response.url().endsWith('/fleet/api/control') && response.request().method() === 'POST')
  await settings.getByRole('button', { name: '应用' }).click()
  const { limits, paused } = await (await saved).json()
  assert.equal(paused, false)
  assert.equal(limits.maxConcurrent, 3)
  assert.equal(limits.pools.codex, 1)

  phase = 'optional team view'
  assert.equal(await settings.getByRole('heading', { name: '团队' }).count(), 0)
  assert.deepEqual(teamRequests, [])
  teamEnabled = true
  await settings.getByRole('button', { name: /alpha · running/ }).click()
  await settings.getByText('已知用量 / 预算上限 · 15 tokens / 未设 token 上限').waitFor()
  await settings.getByText(/← a/).waitFor()
  await settings.getByText('team_pending').waitFor()
  await settings.getByText('missing_usage').waitFor()
  assert.equal(await settings.getByText(/未设 token 上限|No token limit/).count(), 2)
  await settings.getByText(/50 tokens/).waitFor()
  await settings.getByRole('button', { name: '取消团队' }).click()
  assert.equal(teamCancelled, false)
  await settings.getByRole('button', { name: '确认取消团队' }).click()
  await settings.getByRole('button', { name: /alpha · cancelled/ }).waitFor()
  assert.equal(teamCancelled, true)
  teamEnabled = false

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
  await detailView.getByRole('button', { name: '传感器时钟' }).click()
  await answer.click()
  await panel.getByText(/回答已提交/).waitFor()
  assert.equal(writes.at(-1).body.answer, '传感器时钟')
  assert.equal(writes.at(-1).body.attentionId, 'time-base')
  await back.click()
  await filter.fill('')
  await filter.press('Enter')
  for (const [ticket, action, endpoint] of [
    [/缺少位姿/, '重新核查', 'recheck'], [/时间戳一致性/, '取消任务', 'cancel'], [/异常断点/, '重试', 'retry'],
  ]) {
    await options.getByRole('option', { name: ticket }).click()
    const target = detailView.getByRole('button', { name: action, exact: true })
    await target.waitFor()
    await firstScreen(target)
    const posted = page.waitForResponse(response => response.url().endsWith('/' + endpoint))
    await target.click()
    await posted
    assert.equal(writes.at(-1).action, endpoint)
    if (endpoint !== 'recheck') {
      assert.equal(writes.at(-1).body.expectedGeneration, 2)
      assert.ok(writes.at(-1).body.requestId)
      assert.equal(writes.at(-1).body.overrides, undefined)
    }
    await back.click()
  }
  assert.equal(await panel.evaluate(el => el.scrollWidth), 390)

  phase = 'empty session and return to the global inbox'
  await page.setViewportSize({ width: 1440, height: 900 })
  await openSession('空闲对照会话')
  await badge.getByText('0', { exact: true }).waitFor()
  await badge.click()
  await panel.getByText('本会话还没有派工').waitFor()
  await panel.getByRole('button', { name: '进入设置' }).click()
  await panel.getByText('如何派工', { exact: true }).click()
  await panel.getByText(/^在会话中描述任务/).waitFor()
  await openSession('检查地图回放')
  await badge.getByText('10', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Agent Fleet', exact: true }).click()
  await panel.getByRole('tab', { name: /待处理/, selected: true }).waitFor()
  await panel.getByRole('group', { name: '待回答' }).waitFor()
  assert.equal(await panel.locator('.fleet-scope').count(), 0)
  assert.ok(polls.some(query => query.needs && !query.session && query.limit === '20'))
  assert.deepEqual(unexpected, [])
  assert.deepEqual(writes.map(write => write.action), ['answer', 'recheck', 'cancel', 'retry'])
  assert.deepEqual(pageErrors, [])
  console.log('Isolated DSH Web verified: session badge, shared inbox, dispatch controls and ticket actions.')
} catch (error) {
  console.error(phase, redact(error))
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
