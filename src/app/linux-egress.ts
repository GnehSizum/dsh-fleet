import { closeSync, openSync } from 'node:fs'
import { Agent, createServer, get, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { signalProcessGroup } from '../executors/process.ts'
import { compileLabPolicy, type LabPolicy, type LabResolver } from './egress-policy.ts'
import { LinuxBwrapCage } from './linux-bwrap.ts'

interface Experiment {
  experimental: true
  policy: LabPolicy
  resolve: LabResolver
  source: string
  timeoutMs: number
  signal?: AbortSignal
}

type Target = NonNullable<ReturnType<ReturnType<typeof compileLabPolicy>>>

function request(target: Target, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    // No second lookup, shared connection pool or forwarded client headers.
    get({
      hostname: target.address, port: target.port, path: target.path,
      headers: { host: target.authority }, agent: new Agent({ proxyEnv: {} }), signal,
    }, resolve).on('error', reject)
  })
}

async function forward(req: IncomingMessage, check: ReturnType<typeof compileLabPolicy>,
  resolve: LabResolver, signal: AbortSignal): Promise<{ status: number, body?: Buffer }> {
  // Only an absolute GET with a single Host and optional keep-alive metadata.
  // This also excludes client auth, cookies, request bodies and upgrade headers.
  const denied = { status: 403 }
  if (req.method !== 'GET' || !req.url || req.headersDistinct.host?.length !== 1 ||
      Object.keys(req.headersDistinct).some(k => k !== 'host' && k !== 'connection')) return denied
  let url = req.url
  for (let hop = 0; hop <= 3; hop++) {
    const target = check(url, req.headers.host, resolve)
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
  const { resolve, source, signal, timeoutMs } = options
  if (options.experimental !== true || typeof resolve !== 'function' || typeof source !== 'string' ||
      (signal !== undefined && !(signal instanceof AbortSignal)) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw Error('Invalid experiment')
  const check = compileLabPolicy(options.policy)
  if (signal?.aborted) throw Error('Experiment cancelled')
  const cage = new LinuxBwrapCage({
    binaryPath: '/node', command: ['--input-type=module', '-'], directories: [], emptyCwd: '/tmp', probe: true,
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
  const timer = setTimeout(() => stop('timeout'), timeoutMs)
  function stop(outcome: Outcome) {
    if (reason) return
    reason = outcome
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    controller.abort()
    bridge.destroy()
    if (child.exitCode === null && child.signalCode === null) signalProcessGroup(child, 'SIGKILL')
  }

  // Feed one preconnected socket to the HTTP parser. No listen(), per-ticket
  // port, temporary pathname or helper process. Reject concurrent pipelining.
  let busy = false
  const proxy = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    if (busy || reason) return stop('disconnected')
    busy = true
    try {
      const reply = await forward(req, check, resolve, controller.signal)
      if (!reason) res.writeHead(reply.status).end(reply.body)
    } catch {
      if (!reason) res.writeHead(502).end()
    } finally {
      busy = false
    }
  })
  const disconnect = () => stop('disconnected')
  proxy.on('error', disconnect)
  proxy.on('clientError', disconnect).on('connect', disconnect).on('upgrade', disconnect)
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
