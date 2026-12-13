import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { access, copyFile, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const { PRESET: preset, PROFILE_DIR, STATE_DIR, DSH_BIN, LIVE_DS, DSH_CREDENTIALS_FILE } = process.env
const live = LIVE_DS === '1'
const prefix = live ? 'PTC_WORKER_ACCEPTANCE' : 'PRESET_ACCEPTANCE'

async function emptyDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  assert.equal((await readdir(path)).length, 0, `Use an empty directory: ${path}`)
  return realpath(path)
}

async function run() {
  assert.ok(['standard', 'ptc', 'minimal'].includes(preset), 'Set PRESET to standard, ptc or minimal')
  assert.ok(!live || preset === 'ptc', 'LIVE_DS=1 requires PRESET=ptc')
  await access(join(repo, 'lib/index.js'))
  const dsh = await realpath(DSH_BIN ?? execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim())
  const profileDir = PROFILE_DIR ? await emptyDir(resolve(PROFILE_DIR)) : await mkdtemp('/tmp/dsh-fleet-presets-')
  const stateDir = await emptyDir(resolve(STATE_DIR ?? join(profileDir, 'state')))
  assert.notEqual(stateDir, profileDir, 'PROFILE_DIR and STATE_DIR must be separate')
  const web = join(profileDir, 'profiles/web')
  const workspace = join(profileDir, 'workspace')
  const temp = join(profileDir, 'tmp')
  await Promise.all([mkdir(join(web, 'node_modules'), { recursive: true }), mkdir(workspace), mkdir(temp)])
  await symlink(repo, join(web, 'node_modules/dsh-fleet'), 'dir')
  await symlink(fileURLToPath(new URL('support/presets-driver.mjs', import.meta.url)), join(web, 'presets-driver.mjs'))
  await writeFile(join(web, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: { 'dsh-fleet': `file:${repo}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-fleet'] } },
  }))

  const provider = live && !DSH_CREDENTIALS_FILE && process.env.DEEPSEEK_API_KEY ? 'deepseek-official' : 'deepseek-account'
  const model = process.env.DS_MODEL ?? (provider === 'deepseek-account' ? 'deepseek-flash' : 'deepseek-chat')
  const patch = [
    { id: 'agent-preset-registry', config: { default: 'standard', selectedDefault: preset } },
    { id: 'agent-default-model', config: { provider: 'fleet-preset-fixture', model: 'fixture' } },
    { id: 'session-title-llm', disabled: true },
    { id: 'deepseek-account', disabled: !live || provider !== 'deepseek-account' },
    { id: 'llm-deepseek-account', disabled: !live || provider !== 'deepseek-account' },
    { id: 'dsh-fleet', config: { stateDir, timeoutMs: 90_000, ds: { provider, model } } },
    { insert: [{ id: 'fleet-presets-driver', name: './presets-driver.mjs' }] },
  ]
  await writeFile(join(web, 'cordis.patch.yml'), JSON.stringify(patch, null, 2))

  const env = { ...process.env, DSH_HOME: profileDir, AGENTS_HOME: join(profileDir, 'agents'),
    DSH_PERMISSION_MODE: 'workspace-write', TMPDIR: temp, NODE_DISABLE_COMPILE_CACHE: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    FLEET_ACCEPTANCE_DSH_ENTRY: dsh, FLEET_ACCEPTANCE_STATE: stateDir }
  if (!live) delete env.DEEPSEEK_API_KEY
  if (live) {
    const git = (...args) => execFileSync('git', args, { cwd: workspace, env, stdio: 'pipe' })
    git('init', '--quiet')
    git('-c', 'user.name=Fleet Acceptance', '-c', 'user.email=fleet-acceptance@example.invalid',
      'commit', '--quiet', '--allow-empty', '-m', 'Fixture base')
  }
  const credentials = join(profileDir, '.credentials.yaml')
  try {
    if (live && DSH_CREDENTIALS_FILE) {
      // The source account profile stays read-only. The destination lives in the private test home.
      await writeFile(credentials, '', { mode: 0o600, flag: 'wx' })
      await copyFile(DSH_CREDENTIALS_FILE, credentials)
    }
    console.log(`Profile ${profileDir} | state ${stateDir}`)
    return await runWeb(dsh, workspace, env)
  } finally {
    if (live && DSH_CREDENTIALS_FILE) await rm(credentials, { force: true })
  }
}

async function runWeb(dsh, cwd, env) {
  const child = spawn(process.execPath, [dsh, '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const stop = (signal) => {
    if (!child.pid) return
    try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  let result
  let startupError
  let halt
  let webReady = false
  let driverReady = false
  let started = false
  function start() {
    if (webReady && driverReady && !started && !result && child.connected) {
      started = true
      child.send('fleet-acceptance-start', () => {})
    }
  }
  function finish(outcome) {
    if (result) return
    result = outcome
    stop('SIGTERM')
    halt = setTimeout(() => stop('SIGKILL'), 5_000)
  }
  const interrupt = () => finish({ reason: 'Interrupted' })
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const timeout = setTimeout(() => {
    const stage = started ? 'acceptance result' : driverReady ? 'Web listener' : 'acceptance driver startup'
    finish({ reason: `Timed out waiting for ${stage}${startupError ? `: ${startupError}` : ''}` })
  }, live ? 130_000 : 35_000)
  child.on('message', (message) => {
    if (message?.type === 'fleet-acceptance-ready') {
      driverReady = true
      start()
    }
    if (message?.type === 'fleet-acceptance-result') finish(message.result)
  })
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (line) => {
      const webUrl = line.match(/dsh web: http:\/\/127\.0\.0\.1:(\d+)/)
      if (webUrl) {
        console.log(`DSH Web listening on loopback port ${webUrl[1]}`)
        webReady = true
        start()
      } else if (!live && /error|failed|import|missing/i.test(line)) {
        startupError = line.replace(/([?&]token=)[^\s&]+/gi, '$1[redacted]').slice(0, 300)
      }
    })
  }
  try {
    const exit = await new Promise((done, fail) => {
      child.once('error', fail)
      child.once('close', (code, signal) => done(signal ?? code))
    })
    return result ?? { reason: `Web host exited before reporting (${exit})${startupError ? `: ${startupError}` : ''}` }
  } finally {
    clearTimeout(timeout)
    clearTimeout(halt)
    stop('SIGKILL')
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

try {
  const { reason, skipped, detail } = await run()
  if (skipped) console.log(`${prefix}_SKIPPED ${preset} ${reason}`)
  else if (reason) throw new Error(reason)
  else console.log(`${prefix}_PASSED ${preset}${detail ? ` ${detail}` : ''}`)
} catch (error) {
  console.error(`${prefix}_FAILED ${preset ?? '(unset)'} ${error.message}`)
  process.exitCode = 1
}
