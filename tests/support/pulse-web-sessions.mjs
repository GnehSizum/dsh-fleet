import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const fromDsh = createRequire(process.env.FLEET_DSH_ENTRY)
const { LlmAdapter } = await import(pathToFileURL(fromDsh.resolve('@deepseek-ai/dsh-llm')))

class PulseFixtureModel extends LlmAdapter {
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, defaultMaxTokens: 4096 }
  }

  async *stream() {
    const text = '我会检查地图回放日志和传感器时间戳，并在派工台汇总结果。'
    yield { type: 'block-start', blockType: 'text', index: 0 }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const inject = ['sessionController', 'workspaceController', 'llm', 'sessions']

export function apply(ctx) {
  ctx.llm.registerAdapter(['fleet-pulse-fixture'], new PulseFixtureModel())
  const external = new Map()
  process.on('message', async (operation) => {
    const kind = operation === 'start-codex' ? 'codex' : operation === 'start-agy' ? 'agy' : undefined
    try {
      if (kind) {
        // Emulate argv and ancestry while the fixture waits on stdin without making requests.
        const cli = spawn('bash', ['-c', 'exec -a "$0" bash exec', kind], { stdio: ['pipe', 'ignore', 'ignore'] })
        await once(cli, 'spawn')
        external.set(kind, cli)
      } else if (operation === 'stop-external') {
        await Promise.all([...external.values()].map(async cli => {
          if (cli.exitCode !== null || cli.signalCode !== null) return
          const closed = once(cli, 'close')
          cli.stdin.end()
          await closed
        }))
        external.clear()
      } else {
        return
      }
      process.send({ type: operation })
    } catch (error) {
      process.send({ type: operation, error: error.message })
    }
  })
  process.once('message', async (operation) => {
    if (operation !== 'create-sessions') return
    try {
      const { workspace: { workspaceId } } = await ctx.workspaceController.create({ path: process.cwd() })
      await ctx.workspaceController.rename({ workspaceId, title: '地图回放' })
      for (const [sessionId, title, message] of [
        ['pulse-activity', '检查地图回放', '请检查地图回放日志和传感器的时间戳。'],
        ['pulse-empty', '空闲对照会话', '先保留这个会话。'],
      ]) {
        await ctx.sessionController.create({ sessionId, workspaceId })
        const { agent } = await ctx.sessionController.resolveAgent(sessionId)
        const prompt = { id: randomUUID(), role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: message }] }
        if (sessionId === 'pulse-empty') {
          // A conversation can contain messages without a recorded model request.
          ctx.sessions.get(sessionId).append([
            ['turn/start', { turn: 1 }],
            ['user/message', prompt, { surfaceOp: 'append' }],
            ['turn/end', { turn: 1, reason: { kind: 'blocked' } }],
          ])
        } else {
          agent.followup(prompt)
          await agent.whenIdle()
        }
        await ctx.sessionController.rename({ sessionId, title })
      }
      process.send({ type: 'sessions-created' })
    } catch (error) {
      process.send({ type: 'sessions-created', error: error.message })
    }
  })
}
