import { spawn } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnWorktreeAgy, worktreeGuard } from '../../src/app/agy-cage.ts'
import { deliveryForResult } from '../../src/app/delivery.ts'
import { bwrapProfile, LinuxBwrapCage } from '../../src/app/linux-bwrap.ts'
import { Scheduler } from '../../src/app/scheduler.ts'
import type { AgentAdapter, ProcessIdentity, RunProbe } from '../../src/executors/adapter.ts'
import type { AcpTransport } from '../../src/executors/acp.ts'
import { AgyAdapter } from '../../src/executors/agy.ts'
import { processIdentity } from '../../src/executors/process.ts'
import { TicketStore } from '../../src/store/db.ts'
import { WorktreeManager } from '../../src/worktree/manager.ts'
import { makeRepo } from '../support.ts'

const [, , root, mode, phase] = process.argv
export type HostEvent =
  | { stage: 'home'; fd: number; dev: number; ino: number }
  | ({ stage: 'spawned'; pinsClosed: boolean } & Partial<ProcessIdentity>)
  | ({ stage: 'running'; ticketId: string; runId: string; state: string } & ProcessIdentity)
  | { stage: 'closed'; result: string; state: string; pipesClosed: boolean }
  | { stage: 'recovered'; state: string; count: number; launched: boolean; probe?: RunProbe }

function send(event: HostEvent) {
  if (process.connected) process.send!(event)
}

const live = mode === 'live' && phase === 'start'
const cage = live || mode === 'cage' && phase === 'start'
const id = 'agy-restart'
const model = 'gemini-4-neon-high'
const command = `node -e "require('fs').writeFileSync('running','1');setTimeout(()=>{},30000)"`

// The observer never opens the token. Give the parent a short-lived directory
// descriptor to resolve via procfs, so no path crosses the status channel.
let observer: number | undefined
const pins: number[] = []
function observe(home: number, binary?: number) {
  pins.push(home)
  if (binary !== undefined) pins.push(binary)
  observer = openSync('/proc/self/fd/' + home, constants.O_RDONLY | constants.O_DIRECTORY)
  const { dev, ino } = fstatSync(observer)
  send({ stage: 'home', fd: observer, dev, ino })
}

function closed(fd: number) {
  try { fstatSync(fd); return false }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EBADF' }
}

function pipes() {
  const links = new Set<string>()
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      const link = readlinkSync('/proc/self/fd/' + fd)
      if (/^(socket|pipe):/.test(link)) links.add(link)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return links
}

function caged(cwd: string) {
  // Only intercept the synchronous spawn in this isolated host. Keep the
  // production guard, descriptors, transport and cleanup unchanged.
  const original = LinuxBwrapCage.prototype.spawn
  LinuxBwrapCage.prototype.spawn = function (...args) {
    observe(args[2]!, args[1])
    return original.apply(this, args)
  }
  try { return live ? spawnWorktreeAgy(cwd) : spawnWorktreeAgy(cwd, () => Buffer.from('fixture')) }
  finally { LinuxBwrapCage.prototype.spawn = original }
}

const mockScript = `
  const lines = require('node:readline').createInterface({ input: process.stdin })
  const timer = setTimeout(() => process.exit(1), 60000)
  lines.on('close', () => { if (process.argv[1] === 'gone') clearTimeout(timer) })
  lines.on('line', line => {
    const { id, method, result: response } = JSON.parse(line)
    if (method === 'session/cancel') process.exit(0)
    if (method === 'session/prompt') return console.log(JSON.stringify({
      jsonrpc: '2.0', id: 'permission', method: 'session/request_permission',
      params: { sessionId: 'offline', options: [{ optionId: 'yes', kind: 'allow_once' }],
        toolCall: { toolCallId: 'marker', name: 'run_command', args: { command: ${JSON.stringify(command)} } } }
    }))
    if (id === 'permission') {
      if (response?.outcome?.optionId !== 'yes') process.exit(1)
      return require('node:fs').writeFileSync('running', '1')
    }
    const result = method === 'initialize'
      ? { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' } }
      : { sessionId: 'offline', models: { currentModelId: '${model}' } }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
`

// Exercise the actual bwrap fd observer on hosts with the test toolchain.
// Both the executable and the token provider are local fixtures.
function installFake() {
  if (process.env.HOME !== root) throw Error()
  mkdirSync(join(root, '.local/bin'), { recursive: true })
  writeFileSync(join(root, '.local/bin/agy'), `#!/bin/sh
case "$*" in
  --version) echo fake; exit 0 ;;
  'acp --help') echo --stdio; exit 0 ;;
esac
exec /tools/node -e '${mockScript.replaceAll("'", "'\\''")}' gone
`, { flag: 'wx', mode: 0o700 })
}

// A real detached PID and pipes, synthetic receipts and an empty placeholder.
// The survivor ignores EOF so recovery must hold the lease until it exits.
function offline(cwd: string): AcpTransport {
  const home = join(root, 'dummy-home')
  mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true, mode: 0o700 })
  writeFileSync(join(home, '.gemini/antigravity-cli/antigravity-oauth-token'), '', { mode: 0o600 })
  const fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY)
  observe(fd)
  const worker = spawn(process.execPath, ['-e', mockScript, mode], { cwd, detached: true, env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
  closeSync(fd)
  return {
    identity: processIdentity(worker.pid), input: worker.stdin, output: worker.stdout,
    sandboxReceipt: { ...bwrapProfile('worktree'), runtime: 'agy', degraded: false }, isolation: 'bwrap-worktree',
    signal: signal => worker.kill(signal),
    closed: new Promise(resolve => worker.once('close', code => {
      rmSync(home, { recursive: true })
      resolve({ code, stderr: '' })
    })),
  }
}

async function main() {
  if (!process.send || (live && process.env.RUN_E2E_AGY !== '1')) throw Error()
  if (cage && !live) installFake()
  const store = new TicketStore(join(root, 'fleet.sqlite'), deliveryForResult)
  const manager = new WorktreeManager(root)
  const slug = 'restart'
  let launched = false
  let channels: string[] = []
  const adapter = new AgyAdapter(store, cwd => {
    if (launched || phase !== 'start') throw Error()
    launched = true
    const before = pipes()
    const transport = cage ? caged(cwd) : offline(cwd)
    send({ stage: 'spawned', ...transport.identity, pinsClosed: pins.length === (cage ? 2 : 1) && pins.every(closed) })
    // An observation error must not strand a spawned transport outside AgyAdapter.
    try { channels = [...pipes()].filter(link => !before.has(link)) }
    catch { channels = [] }
    return transport
  }, {
    async review(request, worktree) {
      return { decision: request.command === command && resolve(request.cwd) === worktree ? 'allow' : 'deny',
        reason: 'restart fixture command only', cached: false }
    },
  }, cage ? worktreeGuard() : undefined)
  let probe: RunProbe | undefined
  const recovery: AgentAdapter = {
    kind: 'agy',
    async probe(spec) {
      probe = mode === 'unknown' ? 'unknown' : await adapter.probe(spec)
      return probe
    },
    async start() { launched = true; throw Error() },
  }
  const scheduler = new Scheduler(store, new Map([['agy', phase === 'recover' ? recovery : adapter]]), {
    agyEnabled: true, maxConcurrent: 1, deferRecovery: true,
    defaults: new Map([['agy', { sandbox: 'workspace-write', timeoutMs: 120_000 }]]),
    prepare: async ({ repo }, signal) => {
      const { dir: cwd, branch, baseCommit } = await manager.create({ repo, ticketId: id, slug }, signal)
      return { cwd, branch, baseCommit }
    },
  })
  let shutdown: Promise<void> | undefined
  const close = () => shutdown ??= scheduler.close()
  let stopping = false
  const stop = Promise.withResolvers<void>()
  process.once('SIGTERM', stop.resolve)
  process.once('disconnect', stop.resolve)
  process.once('message', () => {
    if (observer !== undefined) closeSync(observer)
    observer = undefined
  })
  try {
    const count = await scheduler.recover(AbortSignal.timeout(10_000))
    if (phase === 'recover') {
      // Reconcile only. Do not mount or dispatch the persisted queue.
      send({ stage: 'recovered', count, launched, probe, state: store.getTicket(id)!.state })
      return
    }
    const repo = await makeRepo(root)
    const { dir: cwd, branch } = manager.location({ ticketId: id, slug })
    const ticket = store.createTicket({ id, repo, cwd, branch, kind: 'agy', model, title: 'Restart',
      writeScope: 'workspace-write', context: { ownedPaths: ['running'] }, initiatorSession: 'fixture',
      brief: `Use run_command once in the worktree. Run exactly: ${command}\nWait for completion, then report ready. No other tools.` })
    const finished = scheduler.enqueue(ticket).then(value => value.ok ? 'early' : value.error.code)
    const end = Promise.race([stop.promise, finished]).then(() => { stopping = true })
    while (!stopping) {
      const current = store.getTicket(id)!
      const run = store.runForTicket(current)
      if (observer === undefined && run?.externalId && run.pid && run.pidStart && store.sandboxReceipt(id, run.runId) &&
          lstatSync(join(cwd, 'running'), { throwIfNoEntry: false })?.isFile()) {
        send({ stage: 'running', ticketId: id, runId: run.runId, pid: run.pid, pidStart: run.pidStart,
          state: current.state })
        await end
        break
      }
      await delay(50)
    }
    await close()
    const code = await finished
    const known = ['cancelled', 'agy_error', 'nested_guard_unavailable', 'policy_violation', 'timeout', 'invalid_report']
    await delay(10)
    const remaining = pipes()
    const pipesClosed = channels.length >= 2 && !channels.some(link => remaining.has(link))
    send({ stage: 'closed', pipesClosed, result: known.includes(code) ? code : 'early', state: store.getTicket(id)!.state })
  } finally {
    await close()
    if (observer !== undefined) closeSync(observer)
    store.close()
    if (process.connected) process.disconnect()
  }
}

// Never forward exceptions, raw output, session IDs or command arguments.
main().catch(() => { process.exitCode = 1; if (process.connected) process.disconnect() })
