import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

// Run against the built plugin with Node.js 24, DSH 0.2.2-rc.5, Playwright, and Chromium.
// FLEET_PLAYWRIGHT=/path/to/playwright FLEET_BROWSER=/path/to/chromium node tests/quota-web.mjs normal|warning|unconfigured
const scenario = process.argv[2]
assert.ok(['normal', 'warning', 'unconfigured'].includes(scenario), 'Choose a Web quota scenario')
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const testRoot = join(root, '.local-check/quota-web')
await mkdir(testRoot, { recursive: true })
const run = await mkdtemp(join(testRoot, scenario + '-'))
const initialSize = { width: scenario === 'unconfigured' ? 390 : 1440, height: 900 }
const profile = join(run, 'profile')
const web = join(profile, 'profiles/web')
const dirs = Object.fromEntries(['tmp', 'home', 'cache', 'config', 'data', 'runtime', 'state', 'workspace', 'bin']
  .map(name => [name, join(run, name)]))
await Promise.all([mkdir(join(web, 'node_modules'), { recursive: true }),
  ...Object.values(dirs).map(dir => mkdir(dir, { mode: 0o700 }))])
await symlink(root, join(web, 'node_modules/dsh-fleet'), 'dir')
await writeFile(join(web, 'package.json'), JSON.stringify({
  name: 'dsh-profile-web', private: true, dependencies: { 'dsh-fleet': 'file:' + root },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-fleet'] } },
}))
await writeFile(join(web, 'cordis.patch.yml'), JSON.stringify([
  { id: 'session-title-llm', disabled: true },
  { id: 'deepseek-account', disabled: true },
  { id: 'llm-deepseek-account', disabled: true },
  { id: 'dsh-fleet', config: { stateDir: dirs.state, deliver: { enabled: false } } },
]))
await writeFile(join(dirs.bin, 'agy'), `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args === '--version') process.stdout.write('1.1.11\\n')
else if (args === '-p /usage') {
  const rows = [
    ['Gemini Models', 'Weekly Limit Remaining', '100%', '2026-12-15T15:00:00Z'],
    ['Gemini Models', 'Five Hour Limit Remaining', '99%', '2026-12-11T11:00:00Z'],
    ['Claude and GPT models', 'Weekly Limit Remaining', '100%', '2026-12-14T21:00:00Z'],
    ['Claude and GPT models', 'Five Hour Limit Remaining', '100%', '1970-01-01T00:00:00Z'],
  ]
  process.stdout.write(rows.map(row => row.join('\\t')).join('\\n'))
} else process.exitCode = 1
`, { mode: 0o700 })
await mkdir(join(dirs.home, '.codex'))
await writeFile(join(dirs.home, '.codex/auth.json'), JSON.stringify({
  tokens: { access_token: 'isolated-fixture', account_id: 'isolated-fixture' },
}), { mode: 0o600 })
if (scenario !== 'unconfigured') {
  await writeFile(join(profile, 'fleet-secrets.env'), 'DEEPSEEK_API_KEY=isolated-fixture\n', { mode: 0o600 })
}
const preload = fileURLToPath(new URL('./support/quota-web-fetch.mjs', import.meta.url))
const env = {
  PATH: dirs.bin + ':' + process.env.PATH, LANG: 'C.UTF-8', HOME: dirs.home, TMPDIR: dirs.tmp,
  XDG_CACHE_HOME: dirs.cache, XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data,
  XDG_RUNTIME_DIR: dirs.runtime, XDG_STATE_HOME: dirs.state, DSH_HOME: profile,
  AGENTS_HOME: join(run, 'agents'), NODE_DISABLE_COMPILE_CACHE: '1', FLEET_QUOTA_SCENARIO: scenario,
  NODE_OPTIONS: `--import=${JSON.stringify(preload)}`,
}
delete process.env.DEBUG
delete process.env.PWDEBUG
const require = createRequire(import.meta.url)
const { chromium } = require(process.env.FLEET_PLAYWRIGHT)
const child = spawn('dsh', ['--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
  cwd: dirs.workspace, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
})
const exited = new Promise(resolve => child.once('close', resolve))
function kill(signal) {
  if (!child.pid) return
  try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
}
let phase = 'DSH startup'
let browserTmp
let context
let page
try {
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('startup timeout')), 18_000)
    child.once('error', () => { clearTimeout(timeout); reject(new Error('startup error')) })
    child.once('close', () => { clearTimeout(timeout); reject(new Error('startup exit')) })
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', line => {
        const match = line.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)/)
        if (match) { clearTimeout(timeout); resolve(match[1]) }
      })
    }
  })
  const origin = new URL(url).origin
  phase = 'Edge startup'
  browserTmp = await mkdtemp(join(tmpdir(), 'fleet-'))
  context = await chromium.launchPersistentContext(join(run, 'browser'), {
    executablePath: process.env.FLEET_BROWSER, headless: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    viewport: initialSize, colorScheme: scenario === 'warning' ? 'dark' : 'light', reducedMotion: 'reduce',
    env: { ...env, NODE_OPTIONS: '', TMPDIR: browserTmp },
    args: ['--disable-crash-reporter', '--disable-breakpad', '--disable-dev-shm-usage', '--disable-sync', '--no-first-run'],
  })
  await context.route(url => url.origin !== origin, route => route.abort())
  page = context.pages()[0]
  page.setDefaultTimeout(7000)
  let pageErrors = 0
  page.on('pageerror', () => ++pageErrors)
  phase = 'Navigate isolated profile'
  await page.goto(url)
  await page.getByRole('button', { name: '继续', exact: true }).click({ timeout: 1800 }).catch(() => {})
  const trigger = page.getByRole('button', { name: /^执行器额度 ·/ })
  const openSidebar = page.getByRole('button', { name: '打开侧边栏', exact: true })
  if (initialSize.width < 500) await openSidebar.click()
  const popover = page.getByRole('dialog', { name: '执行器额度' })
  const api = origin + '/fleet/api/quota'
  const statusResponse = await page.request.get(api, { headers: { 'x-fleet-request': '1', origin } })
  assert.equal(statusResponse.status(), 200)
  const view = await statusResponse.json()

  phase = 'Sidebar summary and host layout'
  const full = trigger.locator('.fleet-quota-full')
  phase = 'Three quota rows in the expanded sidebar'
  await full.getByText('Codex', { exact: true }).waitFor()
  await full.getByText('Antigravity', { exact: true }).waitFor()
  await full.getByText('DeepSeek', { exact: true }).waitFor()
  const hostGeometry = () => trigger.evaluate(el => {
    const actions = el.closest('[class*="footerActions"]')
    const settings = actions.nextElementSibling
    return {
      width: settings.clientWidth,
      settingsTop: settings.getBoundingClientRect().top,
      actionsBottom: actions.getBoundingClientRect().bottom,
      labelsFit: [...el.querySelectorAll('.fleet-quota-item')].every(item => item.scrollWidth <= item.clientWidth),
    }
  })
  phase = 'Expanded sidebar geometry'
  const before = await hostGeometry()
  assert.ok(before.labelsFit)
  assert.ok(before.actionsBottom <= before.settingsTop + 1)
  phase = 'Summary values and statuses'
  const codex = full.locator('.fleet-quota-item').first()
  const tone = scenario === 'normal' ? 'muted' : scenario === 'warning' ? 'warning' : 'danger'
  assert.equal(await codex.getAttribute('data-tone'), tone)
  await codex.getByText('Codex', { exact: true }).waitFor()
  await codex.getByText(scenario === 'normal' ? '98%' : scenario === 'warning' ? '6%' : '登录已过期',
    { exact: true }).waitFor()
  if (scenario !== 'unconfigured') await full.getByText('¥12.40', { exact: true }).waitFor()
  assert.equal(view.codex.status, scenario === 'unconfigured' ? 'expired' : 'ok')
  assert.equal(view.agy.status, 'ok')
  assert.equal(view.ds.status, scenario === 'unconfigured' ? 'unconfigured' : 'ok')

  phase = 'Open and validate quota popover'
  await trigger.click()
  await popover.waitFor()
  phase = 'Popover viewport and footer geometry'
  assert.deepEqual(await hostGeometry(), before)
  const box = await popover.boundingBox()
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= initialSize.width && box.y + box.height <= initialSize.height)
  assert.equal(await popover.evaluate(el => getComputedStyle(el).borderRadius), '8px')
  phase = 'Popover detail values'
  await popover.getByText('Claude + GPT · 5 小时', { exact: true }).waitFor()
  if (scenario === 'unconfigured') {
    await popover.getByText('未配置 · 设置 DEEPSEEK_API_KEY', { exact: true }).waitFor()
    await popover.getByText('登录已过期', { exact: true }).waitFor()
  } else {
    for (const text of ['plus', '3.40', '12.40', '0.00', 'CNY', 'USD']) await popover.getByText(text, { exact: true }).waitFor()
  }
  if (scenario === 'warning') {
    phase = 'Warning theme and reduced motion'
    assert.equal(await codex.locator('.fleet-quota-value').evaluate(el => {
      const reference = document.createElement('span')
      reference.style.color = 'var(--fleet-warning)'
      el.append(reference)
      const matches = getComputedStyle(el).color === getComputedStyle(reference).color
      reference.remove()
      return matches && matchMedia('(prefers-reduced-motion: reduce)').matches &&
        getComputedStyle(el).colorScheme.includes('dark')
    }), true)
  }
  const times = popover.locator('.fleet-quota-status time')
  assert.deepEqual(await times.evaluateAll(nodes => nodes.map(node => Date.parse(node.dateTime))),
    ['codex', 'agy', 'ds'].map(kind => view[kind].checkedAt))
  phase = 'Refresh and capture'
  const manual = url => url.href === api
  let release
  const gate = new Promise(resolve => { release = resolve })
  const holdRefresh = async route => {
    if (route.request().method() === 'POST') await gate
    await route.continue()
  }
  await page.route(manual, holdRefresh)
  const reply = page.waitForResponse(response => response.url() === api && response.request().method() === 'POST')
  await popover.getByRole('button', { name: '刷新', exact: true }).click()
  const pending = popover.getByRole('button', { name: '正在刷新…', exact: true })
  await pending.waitFor()
  assert.equal(await pending.isDisabled(), true)
  release()
  const forced = await (await reply).json()
  await page.unroute(manual, holdRefresh)
  assert.ok(['codex', 'agy', 'ds'].every(kind => forced[kind].checkedAt > view[kind].checkedAt))
  const throttled = await page.request.post(api, { headers: { 'x-fleet-request': '1', origin } })
  assert.deepEqual(await throttled.json(), forced)

  phase = 'Keyboard dismissal and narrow sidebar rail'
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'hidden' })
  if (scenario === 'warning') {
    await page.getByRole('button', { name: '收起侧边栏', exact: true }).click()
    const rail = trigger.locator('.fleet-quota-rail')
    await rail.waitFor()
    assert.match(await rail.innerText(), /低额度\s*6%/)
    assert.ok(await rail.evaluate(el => el.scrollWidth <= el.clientWidth))
    assert.equal(await rail.getAttribute('data-tone'), 'warning')
    assert.equal(await full.isVisible(), false)
    await trigger.press('Enter')
    await popover.waitFor()
    if (process.argv.includes('--screenshots')) {
      await page.mouse.move(600, 75)
      await page.screenshot({ path: join(root, 'docs/screenshots/p2-quota-narrow.png'), animations: 'disabled' })
    }
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' })
    assert.equal(await rail.evaluate(el => getComputedStyle(el).outlineStyle), 'solid')
    await popover.getByText('低额度', { exact: true }).waitFor()
    await page.mouse.click(600, 75)
    await popover.waitFor({ state: 'hidden' })
  }
  assert.equal(pageErrors, 0)
  console.log('Isolated Web quota verified: ' + scenario)
} catch {
  console.error('Isolated web verification failed at ' + phase)
  if (page) await page.screenshot({ path: join(testRoot, 'debug-' + scenario + '.png'), animations: 'disabled', timeout: 3000 }).catch(() => {})
  process.exitCode = 1
} finally {
  try {
    await context?.close()
  } finally {
    kill('SIGTERM')
    await Promise.race([exited, delay(2_000, undefined, { ref: false })])
    kill('SIGKILL')
    await exited
    if (browserTmp) await rm(browserTmp, { recursive: true, force: true })
    await rm(run, { recursive: true, force: true })
  }
}
