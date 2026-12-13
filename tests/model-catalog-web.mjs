import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// Run after pnpm build with local DSH, Playwright, and Chromium binaries.
// FLEET_DSH=/path/to/dsh FLEET_PLAYWRIGHT=/path/to/playwright FLEET_BROWSER=/path/to/chromium node tests/model-catalog-web.mjs
// Supply FLEET_CODEX_CATALOG and FLEET_AGY_CATALOG to replay captured CLI output. --screenshots captures the catalogs. --conflict-screenshot captures revision recovery.
const root = fileURLToPath(new URL('..', import.meta.url))
const fixture = name => fileURLToPath(new URL(name, import.meta.url))
const { chromium } = createRequire(import.meta.url)(process.env.FLEET_PLAYWRIGHT)
const dsh = await realpath(process.env.FLEET_DSH)
const codexFile = resolve(process.env.FLEET_CODEX_CATALOG ?? fixture('./fixtures/codex-models.json'))
const agyFile = resolve(process.env.FLEET_AGY_CATALOG ?? fixture('./fixtures/agy-models.tsv'))
const codexEntries = JSON.parse(await readFile(codexFile, 'utf8')).models.filter(model => model.visibility === 'list')
const agyEntries = (await readFile(agyFile, 'utf8')).trimEnd().split(/\r?\n/).map(line => line.split('\t'))
const effortIds = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const codexExpected = codexEntries.map(model => ({ id: model.slug, name: model.display_name,
  efforts: model.supported_reasoning_levels.map(({ effort }) => effort).filter(effort => effortIds.includes(effort)),
}))
const agyExpected = agyEntries.map(([id, name]) => ({ id, name }))
const testRoot = join(root, '.local-check/model-catalog-web')
await mkdir(testRoot, { recursive: true })
const run = await mkdtemp(join(testRoot, 'profile-'))
const profile = join(run, 'dsh')
const web = join(profile, 'profiles/web')
const dirs = Object.fromEntries(['tmp', 'home', 'cache', 'config', 'data', 'runtime', 'state', 'workspace', 'bin']
  .map(name => [name, join(run, name)]))
await Promise.all([mkdir(join(web, 'node_modules'), { recursive: true }),
  ...Object.values(dirs).map(dir => mkdir(dir, { mode: 0o700 }))])
await symlink(root, join(web, 'node_modules/dsh-fleet'), 'dir')
await symlink(fixture('./support/pulse-web-sessions.mjs'), join(web, 'sessions.mjs'))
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
await copyFile(codexFile, join(dirs.bin, 'codex.json'))
await copyFile(agyFile, join(dirs.bin, 'agy.tsv'))
await writeFile(join(dirs.bin, 'codex'), '#!/bin/sh\n[ "$*" = "debug models" ] && exec cat "${0%/*}/codex.json"\n', { mode: 0o700 })
await writeFile(join(dirs.bin, 'agy'), '#!/bin/sh\n[ "$*" = "models" ] && exec cat "${0%/*}/agy.tsv"\n', { mode: 0o700 })
const preload = fixture('./support/quota-web-fetch.mjs')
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
let browserTmp
let context, page
let phase = 'isolated DSH startup'

function kill(signal) {
  if (!child.pid) return
  try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
}

try {
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('DSH startup timed out')), 18_000)
    child.once('error', error => { clearTimeout(timeout); reject(error) })
    child.once('close', code => { clearTimeout(timeout); reject(new Error('DSH exited: ' + code)) })
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', line => {
        const match = line.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)/)
        if (match) { clearTimeout(timeout); resolve(match[1]) }
        else if (/error|fail|warn/i.test(line)) diagnostics.push(redact(line).slice(0, 300))
      })
    }
  })
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Fixture sessions timed out')), 12_000)
    child.once('message', ({ type, error }) => {
      clearTimeout(timeout)
      if (type === 'sessions-created' && !error) resolve()
      else reject(new Error(error ?? 'Fixture sessions unavailable'))
    })
    child.send('create-sessions')
  })
  const origin = new URL(url).origin
  phase = 'browser startup'
  browserTmp = await mkdtemp(join(tmpdir(), 'fleet-'))
  context = await chromium.launchPersistentContext(join(run, 'browser'), {
    executablePath: process.env.FLEET_BROWSER, chromiumSandbox: false, headless: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    viewport: { width: 1500, height: 1560 }, colorScheme: 'light', reducedMotion: 'reduce',
    env: { ...env, NODE_OPTIONS: '', TMPDIR: browserTmp },
    args: ['--disable-crash-reporter', '--disable-breakpad', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
  await context.route(url => url.origin !== origin, route => route.abort())
  page = context.pages()[0]
  page.setDefaultTimeout(7_000)
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(redact(error.message)))

  async function capture(name, target) {
    if (!process.argv.includes('--screenshots')) return
    await target.screenshot({ path: join(root, 'docs/screenshots', `model-catalog-${name}.png`), animations: 'disabled' })
  }

  phase = 'panel catalog and API'
  await page.goto(url)
  await page.getByRole('button', { name: '继续', exact: true }).click({ timeout: 1_800 }).catch(() => {})
  await page.getByRole('button', { name: 'Agent Fleet', exact: true }).click()
  const panel = page.locator('main.fleet-panel')
  await panel.getByRole('tab', { name: '设置' }).click()
  const settings = panel.getByRole('region', { name: '模型默认值' })
  const names = { codex: 'Codex', agy: 'Antigravity', ds: 'DeepSeek' }
  const group = (editor, name) => editor.getByRole('group', { name: names[name], exact: true })
  const model = (editor, kind) => group(editor, kind).getByRole('combobox', { name: '模型', exact: true })
  const efforts = (editor, kind) => group(editor, kind).getByLabel('推理强度', { exact: true })
  const effortValues = input => input.locator('option:not([hidden])').evaluateAll(options => options.map(option => option.value))
  const api = await page.request.get(origin + '/fleet/api/models', { headers: { 'x-fleet-request': '1' } })
  assert.equal(api.status(), 200)
  const view = await api.json()
  assert.deepEqual(view.catalog, { codex: codexExpected, agy: agyExpected, ds: [] })
  assert.ok(view.suggestions.ds.includes('deepseek-flash'))
  const codex = model(settings, 'codex')
  const agy = model(settings, 'agy')
  const list = name => group(settings, name).getByRole('listbox')
  const labels = entries => entries.map(({ id, name }) => id === name ? id : `${name} · ${id}`)

  for (const [name, input, expected] of [['codex', codex, codexExpected], ['agy', agy, agyExpected]]) {
    await input.click()
    const popup = list(name)
    await popup.waitFor()
    assert.deepEqual(await popup.getByRole('option').allTextContents(), labels(expected))
    // Expand the scroll area for the evidence image so every row is legible in a single capture.
    if (process.argv.includes('--screenshots')) {
      const style = await page.addStyleTag({ content: '.fleet-panel .fleet-combo-list { max-block-size: none }' })
      await capture(name, popup)
      await style.evaluate(element => element.remove())
    }
    await input.press('ArrowUp')
    await input.press('Enter')
    assert.equal(await input.inputValue(), expected.at(-1).id)
  }
  assert.equal(await efforts(settings, 'agy').count(), 0)

  phase = '320px and 200% zoom, forced colors and keyboard navigation'
  const usage = panel.getByText('使用说明', { exact: true })
  assert.equal(await usage.evaluate(el => el.parentElement.open), false)
  await usage.press('Enter')
  assert.equal(await usage.evaluate(el => el.parentElement.open), true)
  await usage.press('Enter')
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' })
  for (const [width, zoom] of [[320, 1], [640, 2]]) {
    await page.setViewportSize({ width, height: 700 })
    await panel.evaluate((el, factor) => { el.style.zoom = factor }, zoom)
    await agy.evaluate(el => el.scrollIntoView({ block: 'end' }))
    await agy.focus()
    await agy.press('ArrowDown')
    const popup = list('agy')
    await popup.waitFor()
    const [inputBox, listBox] = await Promise.all([agy.boundingBox(), popup.boundingBox()])
    assert.ok(listBox && inputBox && listBox.y >= inputBox.y + inputBox.height - 1 &&
      listBox.x >= 0 && listBox.x + listBox.width <= width + 1 && listBox.y + listBox.height <= 701,
    JSON.stringify({ width, zoom, inputBox, listBox }))
    const active = popup.locator('.is-active')
    assert.equal(await active.evaluate(el => getComputedStyle(el).outlineStyle), 'solid')
    assert.equal(await active.evaluate(el => el.getAnimations().length), 0)
    await agy.press('Escape')
    assert.equal(await agy.getAttribute('aria-expanded'), 'false')
    assert.equal(await agy.evaluate(el => el === document.activeElement), true)
    await agy.press('ArrowUp')
    await agy.press('Enter')
    assert.equal(await agy.inputValue(), agyExpected.at(-1).id)
    await agy.press('ArrowDown')
    await agy.press('Tab')
    assert.equal(await agy.getAttribute('aria-expanded'), 'false')
  }
  await panel.evaluate(el => el.style.removeProperty('zoom'))
  await page.setViewportSize({ width: 1500, height: 1560 })
  await page.emulateMedia({ forcedColors: 'none', reducedMotion: 'reduce' })

  phase = 'search and model-specific effort choices'
  const wide = codexExpected.find(entry => entry.efforts.includes('max') && entry.efforts.includes('ultra'))
  const inheritedEffort = view.defaults.codex.effort
  const narrow = codexExpected.find(entry => entry.efforts.includes(inheritedEffort) && !entry.efforts.includes('ultra'))
  const incompatible = codexExpected.find(entry => entry.efforts.length && !entry.efforts.includes(inheritedEffort))
  assert.ok(wide && narrow && incompatible)
  await codex.fill(wide.name.toUpperCase())
  await list('codex').getByRole('option', { name: labels([wide])[0], exact: true }).click()
  assert.equal(await codex.inputValue(), wide.id)
  const select = efforts(settings, 'codex')
  assert.deepEqual(await effortValues(select), ['', ...wide.efforts])
  await select.selectOption('ultra')
  if (process.argv.includes('--screenshots')) {
    // Render the native options inline because headless browser screenshots omit native popups.
    await select.evaluate(element => { element.size = element.options.length })
    await capture('codex-efforts', group(settings, 'codex'))
    await select.evaluate(element => element.removeAttribute('size'))
  }
  await codex.fill(narrow.id)
  await list('codex').getByRole('option', { name: labels([narrow])[0], exact: true }).click()
  assert.deepEqual(await effortValues(select), ['', ...narrow.efforts])
  assert.equal(await select.inputValue(), '')
  assert.match(await select.locator('option[value=""]').textContent(), /继承.*，兼容/)
  await group(settings, 'codex').getByRole('status').filter({ hasText: /已清除.*ultra/ }).waitFor()
  const headers = { 'x-fleet-request': '1', origin }
  const panelPath = '/fleet/api/models'
  const sessionPath = '/fleet/api/session/models'
  const session = 'pulse-activity'
  const sessionQuery = `${sessionPath}?session=${session}`
  const resetPath = `${sessionPath}/reset`
  const dsGroup = group(settings, 'ds')
  const dsModel = model(settings, 'ds')
  const saveButton = target => target.getByRole('button', { name: '保存', exact: true })

  phase = 'saving while the model suggestions are open'
  await dsModel.click()
  assert.deepEqual(await list('ds').getByRole('option').allTextContents(), ['deepseek-flash'])
  const dsChanges = { model: 'manual-ds-model', effort: 'ultra' }
  await dsModel.fill(dsChanges.model)
  assert.equal(await dsModel.inputValue(), dsChanges.model)
  await efforts(settings, 'ds').selectOption(dsChanges.effort)
  await list('ds').waitFor()
  const save = saveButton(dsGroup)
  await save.scrollIntoViewIfNeeded()
  const box = await save.boundingBox()
  assert.ok(box, 'Save must be visible with the suggestions open')
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const hitsSave = () => save.evaluate((button, { x, y }) => button.contains(document.elementFromPoint(x, y)), point)
  assert.equal(await hitsSave(), true, 'The initial pointer position must hit Save')
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  assert.equal(await dsModel.evaluate(input => input === document.activeElement), false)
  assert.equal(await hitsSave(), true, 'Closing suggestions must not move Save before pointer release')
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.url() === origin + panelPath && response.request().method() === 'POST'),
    page.mouse.up(),
  ])
  assert.equal(saved.status(), 200)
  assert.deepEqual(saved.request().postDataJSON(), { ds: dsChanges, expectedRevision: view.revision })
  const savedView = await saved.json()
  assert.deepEqual(savedView.settings.ds, dsChanges)
  await list('ds').waitFor({ state: 'hidden' })
  await dsGroup.locator('.fleet-saved[data-saved="true"][aria-live="polite"]').waitFor()
  const persisted = await page.request.get(origin + panelPath, { headers })
  assert.equal(persisted.status(), 200)
  assert.deepEqual((await persisted.json()).settings.ds, dsChanges)

  const resetButton = target => target.getByRole('button', { name: '恢复默认', exact: true })
  const latestButton = target => target.getByRole('button', { name: '加载最新值', exact: true })
  async function writeElsewhere(path, data) {
    const response = await page.request.post(origin + path, { headers, data })
    assert.equal(response.status(), 200)
    return response.json()
  }
  async function clickAndCheck(button, path, method, status) {
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method),
      button.click(),
    ])
    assert.equal(response.status(), status)
    return response.json()
  }
  async function assertConflict(target) {
    await target.getByRole('alert').filter({ hasText: /已在别处更新/ }).waitFor()
    assert.equal(await saveButton(target).isDisabled(), true)
    assert.equal(await resetButton(target).isDisabled(), true)
    assert.equal(await latestButton(target).isEnabled(), true)
  }
  async function freezeView(view, getPath, writePath) {
    // Keep the editor's revision stale through the first write, even if a polling tick arrives.
    let stale = true
    const handler = async route => {
      const url = new URL(route.request().url())
      if (stale && route.request().method() === 'GET' && url.pathname + url.search === getPath) {
        return route.fulfill({ json: view })
      }
      if (route.request().method() === 'POST' && url.pathname === writePath) stale = false
      await route.continue()
    }
    const match = url => url.pathname + url.search === getPath || url.pathname === writePath
    await page.route(match, handler)
    return () => page.unroute(match, handler)
  }

  phase = 'panel reset 409 without a draft and retry after loading latest'
  const unfreezePanel = await freezeView(savedView, panelPath, panelPath)
  await writeElsewhere(panelPath, { ds: { model: 'updated-in-another-window' } })
  assert.equal(await saveButton(dsGroup).isDisabled(), true)
  await dsModel.click()
  await list('ds').waitFor()
  await clickAndCheck(resetButton(dsGroup), panelPath, 'POST', 409)
  await list('ds').waitFor({ state: 'hidden' })
  await assertConflict(dsGroup)
  if (process.argv.includes('--conflict-screenshot')) {
    await settings.screenshot({ path: join(root, 'docs/screenshots', 'model-reset-conflict.png'), animations: 'disabled' })
  }
  await clickAndCheck(latestButton(dsGroup), panelPath, 'GET', 200)
  assert.equal(await dsModel.inputValue(), 'updated-in-another-window')
  assert.equal(await latestButton(dsGroup).count(), 0)
  const panelReset = await clickAndCheck(resetButton(dsGroup), panelPath, 'POST', 200)
  assert.equal(panelReset.settings.ds, undefined)
  await unfreezePanel()

  phase = 'panel save 409 with a draft and fresh save'
  await dsModel.fill('my-stale-draft')
  const panelRemote = await writeElsewhere(panelPath, { ds: { model: 'latest-panel-model' } })
  await clickAndCheck(saveButton(dsGroup), panelPath, 'POST', 409)
  await assertConflict(dsGroup)
  assert.equal(await dsModel.inputValue(), 'my-stale-draft')
  await clickAndCheck(latestButton(dsGroup), panelPath, 'GET', 200)
  assert.equal(await dsModel.inputValue(), 'latest-panel-model')
  assert.equal(await saveButton(dsGroup).isDisabled(), true)
  await dsModel.fill('new-panel-draft')
  const panelSaved = await clickAndCheck(saveButton(dsGroup), panelPath, 'POST', 200)
  assert.equal(panelSaved.revision, panelRemote.revision + 1)
  assert.equal(panelSaved.settings.ds.model, 'new-panel-draft')

  phase = 'session model catalog'
  await page.getByText('检查地图回放', { exact: true }).first().click()
  await page.getByRole('tab', { name: /^派工/ }).click()
  const editor = page.locator('.fleet-session-models')
  await editor.locator('summary').click()
  const sessionModel = model(editor, 'codex')
  await sessionModel.click()
  const sessionList = group(editor, 'codex').getByRole('listbox')
  assert.deepEqual(await sessionList.getByRole('option').allTextContents(), labels(codexExpected))
  await sessionList.getByRole('option', { name: labels([wide])[0], exact: true }).click()
  assert.deepEqual(await effortValues(efforts(editor, 'codex')), ['', ...wide.efforts])
  await sessionModel.fill(incompatible.id)
  await sessionList.getByRole('option', { name: labels([incompatible])[0], exact: true }).click()
  const sessionEffort = efforts(editor, 'codex')
  assert.equal(await sessionEffort.inputValue(), '')
  assert.match(await sessionEffort.locator('option[value=""]').textContent(), /继承.*不兼容/)
  const warning = await group(editor, 'codex').getByRole('alert').textContent()
  assert.ok(warning.includes(incompatible.id) && warning.includes(inheritedEffort) && warning.includes('可用档位'))
  assert.equal(await editor.getByRole('button', { name: '保存', exact: true }).isDisabled(), true)
  await sessionEffort.selectOption(incompatible.efforts[0])
  assert.equal(await editor.getByRole('button', { name: '保存', exact: true }).isEnabled(), true)
  assert.equal(await efforts(editor, 'agy').count(), 0)
  phase = 'session draft conflict, restoring defaults, and fresh save'
  await writeElsewhere(sessionPath, { session, codex: { model: narrow.id } })
  await clickAndCheck(saveButton(editor), sessionPath, 'POST', 409)
  await assertConflict(editor)
  assert.equal(await sessionModel.inputValue(), incompatible.id)
  const sessionLatest = await clickAndCheck(latestButton(editor), sessionPath, 'GET', 200)
  assert.equal(await sessionModel.inputValue(), narrow.id)
  assert.equal(await latestButton(editor).count(), 0)
  assert.equal(await saveButton(editor).isDisabled(), true)
  const unfreezeSession = await freezeView(sessionLatest, sessionQuery, resetPath)
  await writeElsewhere(sessionPath, { session, agy: { model: agyExpected[0].id } })
  await clickAndCheck(resetButton(editor), resetPath, 'POST', 409)
  await assertConflict(editor)
  await clickAndCheck(latestButton(editor), sessionPath, 'GET', 200)
  assert.equal(await model(editor, 'agy').inputValue(), agyExpected[0].id)
  const sessionReset = await clickAndCheck(resetButton(editor), resetPath, 'POST', 200)
  assert.deepEqual(sessionReset.settings, {})
  await unfreezeSession()
  await model(editor, 'agy').fill(agyExpected.at(-1).id)
  const sessionSaved = await clickAndCheck(saveButton(editor), sessionPath, 'POST', 200)
  assert.equal(sessionSaved.revision, sessionReset.revision + 1)
  assert.equal(sessionSaved.settings.agy.model, agyExpected.at(-1).id)
  assert.deepEqual(pageErrors, [])
  console.log(`Model catalog Web checks passed (${codexExpected.length} Codex, ${agyExpected.length} Antigravity).`)
} catch (error) {
  console.error(phase, redact(error), diagnostics)
  await page?.screenshot({ path: join(testRoot, 'debug.png'), timeout: 3_000 }).catch(() => {})
  process.exitCode = 1
} finally {
  try {
    await context?.close()
  } finally {
    kill('SIGTERM')
    if (await Promise.race([exited.then(() => false), delay(2_000, true, { ref: false })])) kill('SIGKILL')
    await exited
    if (browserTmp) await rm(browserTmp, { recursive: true, force: true })
    await rm(run, { recursive: true, force: true })
  }
}
