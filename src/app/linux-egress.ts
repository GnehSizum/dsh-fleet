import { closeSync, openSync } from 'node:fs'
import { Agent, createServer, get, type IncomingMessage } from 'node:http'
import { connect, type Socket } from 'node:net'
import { Transform } from 'node:stream'
import { signalProcessGroup } from '../executors/process.ts'
import type { LabDns } from './egress-dns.ts'
import { compileLabPolicy, type LabPolicy, type LabResolver } from './egress-policy.ts'
import { LinuxBwrapCage } from './linux-bwrap.ts'

// ADR-0004: trusted offline fixtures only. The caller must own the synthetic
// DNS and endpoint listeners for the entire run. Never target another proxy,
// a real service or a credential-bearing client, even on loopback.
interface Experiment {
  experimental: true
  policy: LabPolicy
  resolve: LabResolver | LabDns
  source: string
  timeoutMs: number
  signal?: AbortSignal
}

type Target = NonNullable<Awaited<ReturnType<ReturnType<typeof compileLabPolicy>>>>

function request(target: Target, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    // No second lookup, shared connection pool or forwarded client headers.
    get({
      hostname: target.address, port: target.port, path: target.path,
      headers: { host: target.authority }, agent: new Agent({ proxyEnv: {}, keepAlive: false }), maxHeaderSize: 8192, signal,
    }, resolve).on('error', reject)
  })
}

function validHeaders(req: IncomingMessage, relay: boolean) {
  // Never forward even the permitted hop-by-hop headers.
  return req.headersDistinct.host?.length === 1 && Object.entries(req.headersDistinct).every(([key, values]) =>
    key === 'host' || ((key === 'connection' || (relay && key === 'proxy-connection')) &&
      values?.length === 1 && /^(close|keep-alive)$/i.test(values[0])))
}

async function forward(req: IncomingMessage, check: ReturnType<typeof compileLabPolicy>,
  resolve: Experiment['resolve'], signal: AbortSignal, relay: boolean): Promise<{ status: number, body?: Buffer }> {
  const denied = { status: 403 }
  if (req.method !== 'GET' || !req.url || !validHeaders(req, relay)) return denied
  let url = req.url
  for (let hop = 0; hop <= 3; hop++) {
    const target = await check(url, req.headers.host, resolve, 'GET', signal)
    if (!target || signal.aborted) return denied
    const response = await request(target, signal)
    try {
      const status = response.statusCode!
      if ([301, 302, 303, 307, 308].includes(status)) {
        const locations = response.headersDistinct.location
        if (locations?.length !== 1) return denied
        const next = locations[0]
        url = next.startsWith('/') ? target.origin + next : next
        continue
      }
      if (status !== 200) return { status: 502 }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of response) {
        size += chunk.length
        if (size > 65536) return { status: 502 }
        chunks.push(chunk)
      }
      return { status, body: Buffer.concat(chunks) }
    } finally {
      response.destroy()
    }
  }
  return denied
}

// Standalone fixture, deliberately absent from the production planner. The
// worker gets neither a host network interface nor a filesystem socket path.
export function startEgressExperiment(options: Experiment) {
  return start(options, 'fd')
}

// Fixed bootstrap run by the pinned Node executable. No code interpolated
// from the worktree or stdin. The worker never inherits the bridge descriptor.
const relaySource = `
  import { spawn } from 'node:child_process'
  import { createServer, Socket } from 'node:net'
  const bridge = new Socket({ fd: 5, readable: true, writable: true })
  const fail = () => process.exit(1)
  bridge.on('error', fail)
  const server = createServer(client => {
    server.close()
    client.on('error', fail)
    client.on('close', () => bridge.destroy())
    bridge.on('close', () => client.end())
    client.pipe(bridge).pipe(client)
  })
  server.on('error', fail)
  server.listen(0, '127.0.0.2', () => {
    const proxy = 'http://127.0.0.2:' + server.address().port
    const worker = spawn('/node', ['--use-env-proxy', '--input-type=module', '-'], {
      stdio: 'inherit', env: { HTTP_PROXY: proxy, HTTPS_PROXY: proxy },
    })
    worker.on('error', fail)
    worker.on('exit', code => process.exit(code === 0 ? 0 : 1))
  })
`

// Bound each direction independently while retaining pipe backpressure.
function tunnelLimit(disconnect: () => void) {
  let remaining = 256 * 1024
  return new Transform({
    transform(chunk, _, callback) {
      remaining -= chunk.length
      if (remaining < 0) return callback(Error('Tunnel limit'))
      callback(null, chunk)
    },
  }).on('error', disconnect)
}

type ProxyMode = 'http' | 'connect'

export function startProxyExperiment(options: Experiment & { mode: ProxyMode, worktree?: string }) {
  const { mode, worktree } = options
  if ((mode !== 'http' && mode !== 'connect') ||
      (worktree !== undefined && (typeof worktree !== 'string' || !worktree))) throw Error('Invalid proxy experiment')
  return start(options, mode, worktree)
}

function start(options: Experiment, mode: ProxyMode | 'fd', worktree?: string) {
  const { resolve, source, signal, timeoutMs } = options
  if (options.experimental !== true || typeof source !== 'string' ||
      (typeof resolve !== 'function' && typeof resolve?.query !== 'function') ||
      (signal !== undefined && !(signal instanceof AbortSignal)) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw Error('Invalid experiment')
  const check = compileLabPolicy(options.policy)
  if (signal?.aborted) throw Error('Experiment cancelled')
  const relay = mode !== 'fd'
  const command = relay ? ['--disable-sigusr1', '--input-type=module', '-e', relaySource] : ['--input-type=module', '-']
  const cage = new LinuxBwrapCage({
    binaryPath: '/node', command, directories: [], emptyCwd: '/tmp', probe: true, worktree,
  })
  if (!cage.probeCapabilities()) throw Error('Experiment unavailable')
  const args = cage.buildCageArgs()
  if (!args.includes('--unshare-all') || args.includes('--share-net')) throw Error('Expected isolated network')
  const libs = ['libatomic.so.1', 'libstdc++.so.6', 'libgcc_s.so.1'].map(n => '/lib/x86_64-linux-gnu/' + n)
  args.splice(args.indexOf('--remount-ro'), 0, ...libs.flatMap(path => ['--ro-bind', path, path]))
  const binary = openSync(process.execPath, 'r')
  let child: ReturnType<typeof cage.spawn>
  try {
    child = cage.spawn(args, binary, undefined, {}, () => stop('failed'), 'pipe')
  } finally {
    closeSync(binary)
  }

  type Outcome = 'completed' | 'failed' | 'cancelled' | 'timeout' | 'disconnected'
  let reason: Outcome | undefined
  const bridge = child.stdio.at(5) as Socket
  const controller = new AbortController()
  const cancel = () => stop('cancelled')
  const headerTimer = setTimeout(() => stop('timeout'), 3000)
  const timer = setTimeout(() => stop('timeout'), timeoutMs)
  function stop(outcome: Outcome) {
    if (reason) return
    reason = outcome
    clearTimeout(headerTimer)
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    controller.abort()
    bridge.destroy()
    if (child.exitCode === null && child.signalCode === null) signalProcessGroup(child, 'SIGKILL')
  }

  // One stream per job. The host enforces the grant even if the relay is
  // compromised. Never let a GET grant turn into a raw TCP tunnel.
  let busy = false
  let requests = 0
  const proxy = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    clearTimeout(headerTimer)
    if (busy || reason || ++requests > (relay ? 1 : 32)) return stop('disconnected')
    busy = true
    res.once('finish', () => { busy = false })
    try {
      if (relay) res.setHeader('Connection', 'close')
      const reply = mode === 'connect' ? { status: 403 } : await forward(req, check, resolve, controller.signal, relay)
      if (!reason) res.writeHead(reply.status).end(reply.body)
    } catch {
      if (!reason) res.writeHead(502).end()
    }
  })
  const disconnect = () => stop('disconnected')
  const idleMs = 2500
  proxy.timeout = idleMs
  proxy.on('timeout', () => stop('timeout'))
  proxy.on('error', disconnect)
  proxy.on('clientError', disconnect).on('upgrade', disconnect)
  proxy.on('connect', async (req, socket, head) => {
    clearTimeout(headerTimer)
    if (mode === 'fd' || busy || reason) return disconnect()
    busy = true
    const refuse = (status: string) => {
      busy = false
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
    try {
      const target = mode === 'connect' && !head.length && validHeaders(req, true) && req.url &&
        await check(req.url, req.headers.host, resolve, 'CONNECT', controller.signal)
      if (reason || socket.destroyed) return
      if (!target) return refuse('403 Forbidden')
      const peer = connect({ host: target.address, port: target.port, signal: controller.signal })
      socket.once('close', () => peer.destroy())
      peer.once('error', disconnect)
      peer.once('connect', () => {
        busy = false
        bridge.setTimeout(idleMs, () => stop('timeout'))
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        socket.pipe(tunnelLimit(disconnect)).pipe(peer)
        peer.pipe(tunnelLimit(disconnect)).pipe(socket)
      })
    } catch {
      if (!reason) refuse('502 Bad Gateway')
    }
  })
  proxy.on('checkContinue', disconnect).on('checkExpectation', disconnect)
  bridge.on('error', disconnect).on('close', () => {
    if (busy) disconnect()
  })
  proxy.emit('connection', bridge)
  const done = new Promise<Outcome>(finish => {
    child.once('error', () => stop('failed'))
    child.once('exit', code => stop(code === 0 ? 'completed' : 'failed'))
    child.once('close', () => {
      stop('failed')
      finish(reason!)
    })
  })
  signal?.addEventListener('abort', cancel, { once: true })
  child.stdout!.resume()
  child.stderr!.resume()
  child.stdin!.on('error', () => stop('failed')).end(source)
  return { pid: child.pid, done, disconnect }
}
