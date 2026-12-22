import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { agySandbox, planSandbox, type IsolationReceipt } from '../app/sandbox.ts'
import type { ProcessIdentity } from './adapter.ts'
import { processIdentity, signalProcessGroup } from './process.ts'

type RpcId = number | string
type RpcRequest = { id: RpcId; method: string; params?: unknown }
type RpcNotification = { method: string; params?: unknown }
type RpcResponse = { id: RpcId; result?: unknown; error?: { code?: number; message?: string; data?: unknown } }

export interface AcpTransport {
  sandboxReceipt?: IsolationReceipt
  isolation?: 'bwrap-worktree'
  identity?: ProcessIdentity
  input: Writable
  output: Readable
  closed: Promise<{ code: number | null; stderr: string; error?: Error; cleanupFailed?: boolean }>
  signal(signal: 'SIGTERM' | 'SIGKILL'): void
}

const forwardedEnv = ['PATH', 'HOME', 'LANG', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const

export function spawnAcp(cwd: string): AcpTransport {
  const env = Object.fromEntries(forwardedEnv.map((key) => [key, process.env[key]]))
  env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
  const plan = planSandbox({ fsMode: 'workspace-write', requiredTier: 'tool-policy' }, agySandbox)
  const child = spawn('agy', plan.args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const identity = processIdentity(child.pid)
  let stderr = ''
  let error: Error | undefined
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4_000) })
  child.on('error', (cause) => { error ??= cause })
  // Descendants can keep the stdio pipes open after the ACP server exits.
  child.once('exit', () => signalProcessGroup(child, 'SIGKILL'))
  const closed = new Promise<{ code: number | null; stderr: string; error?: Error }>((resolve) => {
    child.once('close', (code) => resolve({ code, stderr, error }))
  })
  return { sandboxReceipt: plan.receipt, input: child.stdin, output: child.stdout, identity, closed,
    signal: (signal) => signalProcessGroup(child, signal) }
}

export class AcpError extends Error {
  constructor(message: string, readonly details = '', readonly rpc?: RpcResponse['error']) {
    super(message)
  }
}

export class AcpClient {
  private nextId = 1
  private readonly requests = new Map<RpcId, ReturnType<typeof Promise.withResolvers<unknown>>>()
  private error?: Error

  constructor(private readonly transport: AcpTransport, onCall: (frame: RpcRequest | RpcNotification) => void | Promise<void>) {
    let pending = ''
    transport.output.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (this.error) return
        let frame: (RpcRequest | RpcNotification | RpcResponse) & { jsonrpc?: string }
        try { frame = JSON.parse(line) } catch { continue }
        if (!frame || frame.jsonrpc !== '2.0') continue
        try {
          if ('method' in frame) {
            void onCall(frame)?.catch((error: unknown) => this.fail(error instanceof Error ? error : new Error(String(error))))
          } else {
            this.receive(frame)
          }
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)))
        }
      }
    })
    transport.output.on('error', (error) => this.fail(error))
    transport.input.on('error', (error) => this.fail(error))
    void transport.closed.then(({ code, stderr, error }) => {
      this.fail(new AcpError(error?.message ?? `Antigravity ACP exited (code ${code})`, stderr))
    })
  }

  request(method: string, params: object): Promise<unknown> {
    if (this.error) return Promise.reject(this.error)
    const id = this.nextId++
    const request = Promise.withResolvers<unknown>()
    this.requests.set(id, request)
    this.send({ id, method, params })
    return request.promise
  }

  notify(method: string, params: object): void {
    this.send({ method, params })
  }

  respond(id: RpcId, response: Pick<RpcResponse, 'result' | 'error'>): void {
    this.send({ id, ...response })
  }

  private send(frame: RpcRequest | RpcNotification | RpcResponse): void {
    if (this.transport.input.writable) this.transport.input.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)
  }

  private receive(frame: RpcResponse): void {
    const request = this.requests.get(frame.id)
    if (!request) return
    if (frame.error) {
      const { code, message, data } = frame.error
      const details = `${typeof code === 'number' && code >= 100 && code <= 599 ? `HTTP ${code}\n` : ''}${JSON.stringify(data) ?? ''}`
      request.reject(new AcpError(typeof message === 'string' ? message : 'Antigravity ACP request failed', details, frame.error))
    } else {
      request.resolve(frame.result)
    }
    this.requests.delete(frame.id)
  }

  private fail(error: Error): void {
    this.error ??= error
    for (const request of this.requests.values()) request.reject(this.error)
    this.requests.clear()
  }
}
