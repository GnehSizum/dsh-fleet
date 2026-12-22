import { spawnSync } from 'node:child_process'
import { constants, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const secretTool = '/usr/bin/secret-tool'
const limit = 64 * 1024
export type TokenProvider = () => Buffer

export const cageEnv = {
  HOME: '/tmp/home', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp', ANTIGRAVITY_APP_DATA_DIR: '/tmp/data',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/no-bus', AGY_CLI_DISABLE_AUTO_UPDATE: '1',
}

function lookup() {
  const { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME } = process.env
  const result = spawnSync(secretTool, ['lookup', 'service', 'gemini', 'username', 'antigravity'], {
    cwd: '/', env: { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME, PATH: '/usr/bin:/bin' },
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, killSignal: 'SIGKILL', maxBuffer: limit,
  })
  if (result.error || result.status !== 0) {
    result.stdout?.fill(0)
    throw Error()
  }
  return result.stdout
}

export function readOAuth(provider: TokenProvider = lookup) {
  try {
    const bytes = provider()
    if (!Buffer.isBuffer(bytes)) throw Error()
    if (bytes.length > limit || !bytes.toString().trim()) {
      bytes.fill(0)
      throw Error()
    }
    // secret-tool appends a newline when writing to stdout.
    if (bytes.at(-1) !== 10) return bytes
    bytes[bytes.length - 1] = 0
    return bytes.subarray(0, -1)
  } catch {
    throw Error('Agy 个人 OAuth 不可用，请先 agy login')
  }
}

export function privateHome(provider?: TokenProvider) {
  const token = readOAuth(provider)
  let home: string | undefined
  const cleanup = () => {
    try {
      if (home) rmSync(home, { recursive: true, force: true, maxRetries: 3 })
      return true
    } catch { return false }
  }
  try {
    home = mkdtempSync('/tmp/fleet-agy-home-')
    const dir = join(home, '.gemini/antigravity-cli')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'antigravity-oauth-token'), token, { mode: 0o600, flag: 'wx' })
    const fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    return { fd, cleanup }
  } catch {
    cleanup()
    throw Error('Agy 临时 HOME 创建失败')
  } finally {
    token.fill(0)
  }
}
