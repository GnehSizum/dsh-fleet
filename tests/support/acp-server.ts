import { PassThrough } from 'node:stream'
import type { AcpTransport } from '../../src/executors/acp.ts'

interface Frame {
  jsonrpc?: string
  id?: string | number
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

interface MockOptions {
  rejectModel?: boolean
  currentModel?: string
  ignoreEof?: boolean
  ignoreTerm?: boolean
}

const sessionId = 'mock-session'

export class MockAcpServer {
  readonly frames: Frame[] = []
  readonly signals: NodeJS.Signals[] = []
  private readonly input = new PassThrough()
  private readonly output = new PassThrough()
  private readonly exit = Promise.withResolvers<Awaited<AcpTransport['closed']>>()
  readonly transport: AcpTransport = {
    input: this.input, output: this.output, closed: this.exit.promise,
    signal: (signal) => {
      this.signals.push(signal)
      if (signal === 'SIGKILL' || !this.options.ignoreTerm) this.close(null)
    },
  }

  constructor(onFrame: (frame: Frame, server: MockAcpServer) => void, private readonly options: MockOptions = {}) {
    let pending = ''
    this.input.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        const frame: Frame = JSON.parse(line)
        this.frames.push(frame)
        switch (frame.method) {
          case 'initialize':
            this.send({ id: frame.id, result: { protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server' },
              agentCapabilities: { resume: true, close: true, load: true, list: true, fork: true },
            } })
            break
          case 'session/new':
            this.send({ id: frame.id, result: { sessionId,
              models: { currentModelId: this.options.currentModel,
                availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini Neon High' }] },
              configOptions: [{ id: 'model' }], modes: { currentModeId: 'default', availableModes: [] }, _meta: {},
            } })
            break
          case 'session/set_model':
            this.send(this.options.rejectModel
              ? { id: frame.id, error: { code: -32602, message: 'Model unavailable' } }
              : { id: frame.id, result: {} })
            break
          default: onFrame(frame, this)
        }
      }
    })
    this.input.once('end', () => { if (!this.options.ignoreEof) this.close() })
  }

  send(...frames: Frame[]): void {
    const bytes = Buffer.from(frames.map((frame) => `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`).join(''))
    // Exercise a split UTF-8 character when possible, otherwise split the first frame.
    const multibyte = bytes.findIndex((byte) => byte >= 0xc2)
    const split = multibyte >= 0 ? multibyte + 1 : 11
    this.output.write(bytes.subarray(0, split))
    this.output.write(bytes.subarray(split))
  }

  message(text: string): Frame {
    return this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  }

  update(update: object): Frame {
    return { method: 'session/update', params: { sessionId, update } }
  }

  permission(id: number | string, toolCall: object): Frame {
    return { id, method: 'session/request_permission', params: { sessionId, toolCall, options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ] } }
  }

  close(code: number | null = 0): void {
    this.output.end()
    this.input.destroy()
    this.exit.resolve({ code, stderr: '' })
  }
}
