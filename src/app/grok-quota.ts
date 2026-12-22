import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { QuotaState } from './quota-probe.ts'

export type GrokWindow = { label: string; remainingPercent: number; resetsAt?: string }
export type GrokQuota = QuotaState & { plan?: string; windows?: GrokWindow[] }

const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

// Grok prints the next reset in the CLI host's local time, usually without a year.
function resetDate(text: string, now: number) {
  const match = /^(?:([a-z]+)\s+(\d{1,2})|(\d{1,2})月\s*(\d{1,2})日)[,，]?\s*(\d{1,2}):(\d\d)$/i.exec(text)
  if (!match) return
  const name = match[1]?.toLowerCase()
  const month = name ? months.findIndex(value => name === value || name === value.slice(0, 3)) : Number(match[3]) - 1
  const day = Number(match[2] ?? match[4])
  const current = new Date(now)
  const year = current.getFullYear() + Number(current.getMonth() === 11 && month === 0)
  const date = new Date(year, month, day, Number(match[5]), Number(match[6]))
  if (date.getMonth() === month && date.getDate() === day && date.getHours() === Number(match[5])) return date.toISOString()
}

function terminalText(output: string) {
  // The modal positions each row with CUP instead of emitting line breaks.
  return stripVTControlCharacters(output.replace(/\x1b\[\d+;\d+H/g, '\n')).replace(/[│┃]/g, ' ')
}

const login = /not (?:signed|logged) in|sign in to Grok|paste your token here|未登录|请先登录/i
const expired = /login expired|session expired|登录已过期/i
const header = /^(weekly limit|monthly limit|daily limit|5[- ]hour limit|每?[周月日](?:限额|额度|上限|限制)|5\s*小时限额)\s*(?:[（(]([^()（）]+)[）)])?\s*[:：]?\s*(.*)$/i

export function parseGrokQuota(output: string, now = Date.now()): GrokQuota {
  const text = terminalText(output)
  if (expired.test(text)) return { status: 'expired' }
  if (login.test(text)) return { status: 'unconfigured' }
  const windows = new Map<string, GrokWindow>()
  let plan: string | undefined
  let label: string | undefined
  let window: GrokWindow | undefined
  for (let line of text.split(/[\r\n]+/).map(row => row.trim()).filter(Boolean)) {
    const title = header.exec(line)
    if (title) {
      label = /week|周/i.test(title[1]) ? 'week' : /month|月/i.test(title[1]) ? 'month' : /daily|日/i.test(title[1]) ? 'day' : '5h'
      if (/^(?:SuperGrok(?: Heavy| Lite)?|Free|Premium\+?)$/i.test(title[2])) plan = title[2]
      window = undefined
      line = title[3]
      if (!line) continue
    }
    if (label) {
      line = line.replace(/^[█▓▒░▏▎▍▌▋▊▉━─\s]+/, '')
      if (!line) continue
      const percent = /^(?:已用|已使用|剩余|used|remaining)?\s*(\d{1,3}(?:\.\d+)?)\s*[%％]\s*(?:used|remaining|已用|剩余)?$/i.exec(line)
      if (percent && Number(percent[1]) <= 100) {
        const value = Number(percent[1])
        // Grok's /usage bar shows usage consumed (1% filled means 99% left).
        const remainingPercent = /remaining|剩余/i.test(line) ? value : Number((100 - value).toFixed(6))
        window = { label, remainingPercent }
        windows.set(label, window)
      }
      label = undefined
    } else if (window) {
      const reset = /^(?:Resets|Next reset|重置时间|重置|下次重置)\s*[:：]\s*(.+)$/i.exec(line)
      const resetsAt = reset && resetDate(reset[1], now)
      if (resetsAt) window.resetsAt = resetsAt
      window = undefined
    }
  }
  return windows.size ? { status: 'ok', ...(plan && { plan }), windows: [...windows.values()] }
    : { status: 'error', error: 'output_invalid' }
}

// Grok Build 1.0.116's shell route has no plan JSON. Use the standard Python PTY
// API on Linux/macOS; script(1) differs across platforms and may record a transcript.
// Closing stdin (including parent exit) releases the terminal and its process group.
const bridge = String.raw`
import fcntl, os, pty, select, shutil, signal, struct, subprocess, sys, tempfile, termios

cli = shutil.which("grok")
if not cli:
    sys.exit(127)
# Check existence only, to avoid launching a browser on a fresh installation.
if not os.path.isfile(os.environ["GROK_AUTH_PATH"]):
    sys.exit(3)
with tempfile.TemporaryDirectory(prefix="fleet-grok-") as root:
    os.environ.update(HOME=root, GROK_HOME=os.path.join(root, ".grok"))
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 42, 130, 0, 0))
    child = subprocess.Popen([cli, "--no-alt-screen", "--no-memory", "--no-subagents", "--disable-web-search"],
        cwd=root, start_new_session=True, stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    try:
        while True:
            ready, _, _ = select.select([0, master], [], [], 30)
            if not ready:
                break
            if 0 in ready:
                data = os.read(0, 1024)
                if not data:
                    break
                os.write(master, data)
            if master in ready:
                try:
                    data = os.read(master, 16384)
                except OSError:
                    break
                if not data:
                    break
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
    finally:
        os.close(master)
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()
`

export function runGrokUsage(env: NodeJS.ProcessEnv, home: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const childEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH, TERM: 'xterm-256color', BROWSER: '/usr/bin/false',
    GROK_AUTH_PATH: env.GROK_AUTH_PATH || join(env.GROK_HOME || join(home, '.grok'), 'auth.json'),
    GROK_DISABLE_AUTOUPDATER: '1', GROK_SHARED_DAEMON: '0',
  }
  for (const key of ['LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    for (const name of [key, key.toLowerCase()]) if (env[name]) childEnv[name] = env[name]
  }
  return new Promise((resolve, reject) => {
    // Keep the relay alive to reap Grok on stdin EOF if Fleet receives a group signal.
    const child = spawn('python3', ['-I', '-c', bridge], { detached: true, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] })
    let phase: 'start' | 'menu' | 'usage' = 'start'
    let output = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    let done = false
    function stop() {
      done = true
      clearTimeout(timer)
      child.stdin.end()
    }
    signal.addEventListener('abort', stop, { once: true })
    child.on('error', reject)
    child.stdin.on('error', stop)
    child.on('close', code => {
      signal.removeEventListener('abort', stop)
      clearTimeout(timer)
      if (signal.aborted) reject(signal.reason)
      else if (code === 127) reject(Object.assign(new Error(), { code: 'ENOENT' }))
      else if (code === 3) resolve('Not signed in')
      else if (code !== 0 || !done) reject(new Error('Grok PTY failed'))
      else resolve(output)
    })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (done) return
      output += chunk
      if (output.length > 128 * 1024) { output = ''; stop(); return }
      if (output.includes('\x1b[6n')) {
        output = output.replaceAll('\x1b[6n', '')
        child.stdin.write('\x1b[1;1R')
      }
      const text = terminalText(output)
      if (login.test(text) || expired.test(text)) return stop()
      if (phase === 'start' && text.includes('Grok Build') && text.includes('❯')) {
        phase = 'menu'
        output = ''
        child.stdin.write('/usage')
      } else if (phase === 'menu' && /❯\s*\/usage\s*(?:View usage|查看用量|查看使用情况)/i.test(text)) {
        // Never send Enter to an unconfirmed prompt, onboarding or consent dialog.
        phase = 'usage'
        output = ''
        child.stdin.write('\r')
      } else if (phase === 'usage') {
        if (/no billing data|couldn.t load usage|usage limits are managed|暂无额度/i.test(text)) return stop()
        if (!timer && parseGrokQuota(output).status === 'ok') timer = setTimeout(stop, 400)
      }
    })
  })
}
