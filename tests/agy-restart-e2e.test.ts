import { fork } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { it } from 'vitest'
import { hasAgyCage } from '../src/app/agy-cage.ts'
import type { ProcessIdentity } from '../src/executors/adapter.ts'
import { processIdentity, processStatus, readLinuxProcess } from '../src/executors/process.ts'
import { TicketStore } from '../src/store/db.ts'
import { tempDir } from './support.ts'
import type { HostEvent } from './support/agy-host-child.ts'

type Mode = 'live' | 'cage' | 'alive' | 'unknown' | 'gone'
type Running = Extract<HostEvent, { stage: 'running' }>
class Diagnostic extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Diagnostic(message)
}

async function until(condition: () => boolean, ms: number, phase: string) {
  const deadline = Date.now() + ms
  while (!condition()) {
    check(Date.now() < deadline, phase + ' timeout')
    await delay(25)
  }
}

function status({ pid, pidStart }: ProcessIdentity) {
  return processStatus(readLinuxProcess(pid), pidStart)
}

// bwrap uses --new-session. Inspect descendants as well as the detached group.
function family(identity: ProcessIdentity): ProcessIdentity[] {
  const tasks = '/proc/' + identity.pid + '/task'
  const children = readdirSync(tasks).flatMap(tid => {
    const list = readFileSync(join(tasks, tid, 'children'), 'utf8').trim()
    return list ? list.split(/\s+/).map(Number) : []
  })
  return [identity, ...children.flatMap(pid => {
    const child = processIdentity(pid)
    check(child, 'unverified descendant')
    return family(child)
  })]
}

function groupGone(pid: number) {
  try { process.kill(-pid, 0); return false }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}

interface Home { path: string; dev: number; ino: number }
function presence({ path, dev, ino }: Home) {
  const dir = lstatSync(path, { throwIfNoEntry: false })
  if (!dir) return { home: false, copy: false }
  check(dir.isDirectory() && dir.dev === dev && dir.ino === ino && dir.uid === process.getuid!() &&
    (dir.mode & 0o777) === 0o700, 'HOME ownership or mode changed')
  for (const name of ['.gemini', 'antigravity-cli']) {
    path = join(path, name)
    const sub = lstatSync(path, { throwIfNoEntry: false })
    if (!sub) return { home: true, copy: false }
    check(sub.isDirectory() && sub.uid === dir.uid, 'unverified HOME entry')
  }
  const copy = lstatSync(join(path, 'antigravity-oauth-token'), { throwIfNoEntry: false })
  if (copy) check(copy.isFile() && copy.nlink === 1 && copy.uid === dir.uid && (copy.mode & 0o777) === 0o600,
    'copy ownership or mode changed')
  return { home: true, copy: !!copy }
}

function host(root: string, mode: Mode, phase: 'start' | 'recover') {
  const live = mode === 'live' && phase === 'start'
  const { PATH, HOME, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, RUN_E2E_AGY } = process.env
  const child = fork(join(import.meta.dirname, 'support/agy-host-child.ts'), [root, mode, phase], {
    execArgv: process.allowedNodeEnvironmentFlags.has('--experimental-transform-types')
      ? ['--experimental-transform-types'] : ['--import', new URL('./support/register-ts.mjs', import.meta.url).href],
    env: live ? { PATH, HOME, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, RUN_E2E_AGY } : { PATH, HOME: root },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const info: {
    home?: Home; spawned?: ProcessIdentity; running?: Running; error?: string
    closed?: Extract<HostEvent, { stage: 'closed' }>
    recovered?: Extract<HostEvent, { stage: 'recovered' }>
    exit?: { code: number | null; signal: NodeJS.Signals | null }
  } = {}
  child.on('error', () => { info.error = 'host IPC failure' })
  child.on('close', (code, signal) => { info.exit = { code, signal } })
  child.on('message', (m: HostEvent) => {
    try {
      if (m.stage === 'home') {
        const path = readlinkSync(`/proc/${child.pid}/fd/${m.fd}`)
        check(live || mode === 'cage' ? /^\/tmp\/fleet-agy-home-[\w-]+$/.test(path) : path === join(root, 'dummy-home'), 'unexpected HOME')
        info.home = { path, dev: m.dev, ino: m.ino }
        check(presence(info.home).copy, 'missing private copy')
        child.send('observed')
      } else if (m.stage === 'spawned') {
        check(m.pid && m.pid > 1 && m.pidStart && processIdentity(m.pid)?.pidStart === m.pidStart, 'unverified worker')
        info.spawned = { pid: m.pid, pidStart: m.pidStart }
        check(m.pinsClosed, 'spawn descriptor leak')
      } else if (m.stage === 'running') info.running = m
      else if (m.stage === 'closed') info.closed = m
      else if (m.stage === 'recovered') info.recovered = m
    } catch (error) { info.error = error instanceof Diagnostic ? error.message : 'observer failure' }
  })
  async function exit(signal: NodeJS.Signals | null) {
    await until(() => !!info.exit, 20_000, phase + ' exit')
    check(!info.error && info.exit?.signal === signal && info.exit?.code === (signal ? null : 0),
      info.error ?? phase + ' unexpected exit')
  }
  async function dispose() {
    if (info.exit) return
    child.kill('SIGTERM')
    try { await until(() => !!info.exit, 15_000, 'host shutdown') }
    catch {
      child.kill('SIGKILL')
      await until(() => !!info.exit, 3_000, 'host kill')
    }
  }
  return { child, info, exit, dispose }
}

async function recover(root: string, mode: Mode) {
  const next = host(root, mode, 'recover')
  try {
    await next.exit(null)
    const result = next.info.recovered
    check(result && !result.launched, 'recovery missing or redispatched')
    return result
  } finally { await next.dispose() }
}

function verify(root: string, running: Running, state: string, outcome: string | null, rechecked = false) {
  const { ticketId: id, runId, pid, pidStart } = running
  const store = new TicketStore(join(root, 'fleet.sqlite'))
  try {
    const ticket = store.getTicket(id)
    const run = store.getRun(runId)
    const active = state === 'blocked' || state === 'running'
    check(ticket?.state === state && ticket.generation === (rechecked ? 2 : 1) &&
      ticket.currentRunId === (rechecked ? undefined : runId) && ticket.attempts === 1, 'ticket binding ' + state)
    check(run?.ticketId === id && run.generation === 1 && run.pid === pid && run.pidStart === pidStart &&
      !!run.externalId && run.kind === 'agy' && run.outcome === outcome && (run.finishedAt === null) === active,
      'run binding or outcome ' + outcome)
    const leases = store.listPathLeases()
    check(store.hasRunInWorktree(ticket) === active && (active
      ? leases.length === 1 && leases[0].ticketId === id && leases[0].runId === runId && leases[0].path === 'running'
      : !leases.length), 'lease mismatch')
    const receipt = store.sandboxReceipt(id, runId)
    check(store.hasAgyIsolationReceipt(id, runId) && receipt?.enforcementLayer === 'outer-cage' &&
      receipt.evidence === 'bwrap-args' && !receipt.degraded, 'missing bwrap receipts')
    const audit = store.listAudit(id, -1)
    const count = (action: string) => audit.filter(row => row.action === action).length
    check(count('cleanup_failed') === 0 && count('recovery_error') === 0, 'cleanup_failed or recovery_error')
    check(count('bwrap-worktree') === 1 && count('sandbox_launch') === 1 && count('fallback') === 0 &&
      count('cancelled') === Number(state === 'cancelled') && count('recovered') === Number(state === 'queued') &&
      count('recovery_blocked') === Number(state === 'blocked' || rechecked), 'unexpected audit counts')
    const reports = store.listReports(id, -1).filter(report => report.state !== 'progress')
    const blocked = state === 'blocked' || rechecked
    const report = blocked ? 'blocked' : state === 'cancelled' ? 'dropped' : undefined
    check(reports.length === Number(!!report) && reports[0]?.state === report, 'unexpected terminal reports')
    const delivery = store.latestDelivery(id)
    check(blocked ? delivery?.runKey === runId && delivery.state === (rechecked ? 'dropped' : 'pending') : !delivery,
      'delivery mismatch')
    store.teamTransaction(db => {
      check(db.prepare('SELECT count(*) AS n FROM runs').get()?.n === 1 &&
        db.prepare('SELECT count(*) AS n FROM deliveries').get()?.n === Number(blocked), 'duplicate run or delivery')
    }, 'read')
  } finally { store.close() }
}

async function scenario(mode: Mode, signal: 'SIGTERM' | 'SIGKILL') {
  const root = await tempDir('agy-restart')
  const first = host(root, mode, 'start')
  const { child, info } = first
  let members: ProcessIdentity[] = []
  const failures: string[] = []
  let phase = 'waiting for ACP and marker'
  const gone = () => members.every(member => status(member) === 'gone') &&
    (!info.spawned || status(info.spawned) === 'gone' && groupGone(info.spawned.pid))
  async function cleanupWorker() {
    const leader = info.spawned
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (!leader || status(leader) !== 'alive') break
      try { process.kill(leader.pid, signal) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      if (signal === 'SIGTERM') await delay(250)
    }
    await until(gone, 5_000, 'worker/group cleanup')
  }
  try {
    await until(() => !!(info.running || info.error || info.exit || info.closed), mode === 'live' ? 110_000 : 15_000, phase)
    const run = info.running
    check(!info.error && info.home && info.spawned && run && run.state === 'running' &&
      run.pid === info.spawned.pid && run.pidStart === info.spawned.pidStart,
      info.error ?? 'early stop ' + (info.closed?.result ?? 'before marker'))
    verify(root, run, 'running', null)
    check(presence(info.home).copy, 'copy missing at interruption')
    members = family(run)
    check((mode !== 'live' && mode !== 'cage' || members.length > 1) && status(run) === 'alive' && !groupGone(run.pid), 'worker not running')
    phase = signal
    check(child.kill(signal), 'host signal failed')
    await first.exit(signal === 'SIGTERM' ? null : signal)
    if (signal === 'SIGTERM') {
      check(info.closed?.result === 'cancelled' && info.closed.state === 'cancelled' && info.closed.pipesClosed,
        'shutdown result or ACP pipe leak')
      verify(root, run, 'cancelled', 'cancelled')
      await until(gone, 5_000, 'normal worker exit')
      check(!presence(info.home).home, 'normal HOME leftover')
    } else if (mode === 'gone') await until(gone, 5_000, 'offline EOF')
    phase = 'recover'
    const result = await recover(root, mode)
    if (mode === 'live') console.info({ ticketId: run.ticketId, runId: run.runId, pid: run.pid,
      pidStart: run.pidStart, signal, recovery: result.state, probe: result.probe })
    if (signal === 'SIGTERM') {
      check(result.count === 0 && result.state === 'cancelled', 'cancelled run recovered')
      verify(root, run, 'cancelled', 'cancelled')
    } else {
      check(result.count === 1 && result.probe && (mode === 'live' || mode === result.probe), 'unexpected recovery probe')
      if (result.probe === 'gone') {
        check(gone() && result.state === 'queued', 'unsafe requeue')
        verify(root, run, 'queued', 'recovered')
      } else {
        check(result.state === 'blocked', 'unverified run released')
        verify(root, run, 'blocked', result.probe)
        if (mode === 'unknown') {
          const recheck = await recover(root, mode)
          check(recheck.state === 'blocked' && recheck.probe === 'unknown', 'unknown identity released')
          verify(root, run, 'blocked', 'unknown')
        }
        if (mode === 'alive') {
          await cleanupWorker()
          const recheck = await recover(root, mode)
          check(recheck.probe === 'gone' && recheck.state === 'queued', 'recheck did not release')
          verify(root, run, 'queued', 'recovered', true)
        }
      }
      if (mode === 'live') await until(gone, 5_000, 'crash worker exit')
      else check(presence(info.home).copy, 'missed simulated crash leftover')
    }
  } catch (error) {
    failures.push(phase + ': ' + (error instanceof Diagnostic ? error.message : 'host or evidence check failed'))
  } finally {
    // Keep the original failure even if cleanup independently fails. Never
    // remove a real private HOME, or discard the state directory on uncertainty.
    try { await first.dispose() } catch { failures.push('host exit unconfirmed') }
    try { await cleanupWorker() } catch { failures.push('worker/group exit unconfirmed') }
    let remaining
    try {
      remaining = info.home && presence(info.home)
      if (remaining?.home && (mode === 'live' || mode === 'cage')) failures.push('owned HOME leftover')
    } catch { failures.push('HOME ownership or cleanup unconfirmed') }
    if (!failures.length) {
      try { await rm(root, { recursive: true, force: true }) }
      catch { failures.push('fixture cleanup failed') }
    }
    if (failures.length) {
      console.info({ fixture: basename(root), runId: info.running?.runId, pid: info.spawned?.pid,
        pidStart: info.spawned?.pidStart, homeInode: info.home?.ino, ...remaining })
      throw new Diagnostic(failures.join(', ') + ' (evidence retained for inspection)')
    }
  }
}

it.runIf(hasAgyCage())('offline bwrap host closes fake ACP and releases pinned fds', () => scenario('cage', 'SIGTERM'), 60_000)
it.runIf(process.platform === 'linux')('offline ACP host closes and restarts once', () => scenario('alive', 'SIGTERM'), 60_000)
it.runIf(process.platform === 'linux').each(['alive', 'unknown', 'gone'] as const)(
  'offline ACP crash reconciles a %s worker', mode => scenario(mode, 'SIGKILL'), 60_000)

it.skipIf(process.env.RUN_E2E_AGY !== '1').each(['SIGTERM', 'SIGKILL'] as const)(
  'real bwrap Agy isolated host restart after %s', signal => scenario('live', signal), 200_000)
