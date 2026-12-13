import { createHash } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { contextSchema, renderContext } from '../src/app/context.ts'
import { allowedCommand, runVerification, summarizeVerification } from '../src/app/verification.ts'
import { Config } from '../src/deployment.ts'
import { checkScope } from '../src/worktree/evidence.ts'
import { tempDir } from './support.ts'

it('bounds and sanitizes owned paths and non-goals in the rendered context', () => {
  expect(contextSchema.parse({ ownedPaths: ['./src/'] }).ownedPaths).toEqual(['src/'])
  for (const path of ['..', '../src', 'src/../a', 'token=fixture/../a', '/absolute', 'C:/absolute', '\\\\host\\share', 'x\\..\\y',
    'src\n', '\tsrc', 'a\0b', 'a\u007fb', 'tool: raw', 'x'.repeat(301)]) {
    expect(contextSchema.safeParse({ ownedPaths: [path] }).success, path).toBe(false)
  }
  for (const context of [{ ownedPaths: Array(51).fill('src') }, { nonGoals: Array(21).fill('x') },
    { nonGoals: ['x'.repeat(501)] }, { nonGoals: ['user: raw'] }, { nonGoals: ['x\ny'] },
    { nonGoals: Array(12).fill('x'.repeat(500)) }]) {
    expect(contextSchema.safeParse(context).success).toBe(false)
  }
  const rendered = renderContext({ ownedPaths: ['x'.repeat(300), ...Array(49).fill('src/')], nonGoals: ['secret=fixture-marker'] })
  expect(rendered).toContain('不授予写权限')
  expect(rendered).toContain('"nonGoals":["secret=[REDACTED]"]')
  expect(rendered).toContain('"ownedPaths":')
})

it('only matches whole path segments before redaction', () => {
  const files = ['src/a', 'src/nested/b', 'src-old/x', 'README', 'README.bak']
  expect(checkScope(files)).toEqual({ status: 'skipped', unowned: [], violations: [] })
  expect(checkScope(files, ['src/', 'README']).unowned).toEqual(['src-old/x', 'README.bak'])
  expect(checkScope(['src/nested/b'], ['src']).status).toBe('passed')
  expect(checkScope(['secret=fixture-marker'], ['secret=[REDACTED]']).unowned).toEqual(['secret=[REDACTED]'])
})

const defaults = Config({ stateDir: '/fleet' }).verification
it('defaults old deployments to exact test commands and refuses shell syntax even if configured', () => {
  expect(defaults).toMatchObject({ enabled: true, maxCommands: 5, timeoutMs: 300_000, maxOutputBytes: 65_536 })
  for (const command of ['pnpm test', 'npm run check', 'yarn check', 'bun test', 'pytest', 'go test ./...', 'cargo test', 'make test']) {
    expect(allowedCommand(command, defaults.allowedCommands), command).toBe(true)
  }
  for (const command of ['npm install', 'pnpm test --config other', 'make test-other', 'go test -exec other']) {
    expect(allowedCommand(command, defaults.allowedCommands)).toBe(false)
  }
  for (const suffix of ['; echo x', ' && echo x', ' | cat', ' > out', ' <in', ' $(echo x)', ' `echo x`',
    '\nother', ' "arg"', ' &', ' || true', ' \\test', '\targ']) {
    const command = 'pnpm test' + suffix
    expect(allowedCommand(command, [command]), command).toBe(false)
  }
  expect(() => Config({ stateDir: '/fleet', verification: { maxCommands: 6 } })).toThrow()
})

it('executes argv offline with bounded redacted output, real exit status, command limit and timeout', async () => {
  const cwd = await tempDir('verification')
  try {
    const command = 'node verify.cjs'
    const content = 'secret=fixture-marker\n' + 'x'.repeat(1000)
    await writeFile(join(cwd, 'verify.cjs'), [
      "if (!process.env.CI || process.env.npm_config_offline !== 'true' || process.env.HTTPS_PROXY) process.exit(1)",
      'process.stderr.write(' + JSON.stringify(content) + ')',
      'process.exitCode = 7',
    ].join('\n'))
    const signal = new AbortController().signal
    const settings = { ...defaults, allowedCommands: [command], maxOutputBytes: 64, maxCommands: 2 }
    const run = (commands: string[], options = settings) => runVerification(cwd, commands, options, signal, async () => {})
    const tests = await run([command, 'node verify.cjs; echo bad', command])
    expect(tests[0]).toMatchObject({ status: 'completed', command, exitCode: 7, truncated: true,
      outputHash: createHash('sha256').update(content).digest('hex') })
    expect(tests[0].durationMs).toBeGreaterThan(0)
    expect(Buffer.byteLength(tests[0].output)).toBeLessThanOrEqual(64)
    expect(tests[0].output).toContain('[REDACTED]')
    expect(tests[1]).toMatchObject({ status: 'rejected', exitCode: null })
    expect(tests[2]).toMatchObject({ status: 'limit', exitCode: null })
    vi.useFakeTimers({ toFake: ['performance'] })
    try {
      const batch = await runVerification(cwd, [command, command], settings, signal, async () => {
        vi.advanceTimersByTime(600_000)
      })
      expect(batch).toMatchObject([{ status: 'completed' }, { status: 'limit', exitCode: null }])
    } finally {
      vi.useRealTimers()
    }
    expect(summarizeVerification(true, tests, [{ command, exitCode: 7 }])).toMatchObject({
      integrityMismatch: false, gate0: { status: 'failed' },
    })
    await writeFile(join(cwd, 'verify.cjs'), 'setInterval(() => {}, 1000)')
    expect(await run([command], { ...settings, timeoutMs: 50 })).toMatchObject([{ status: 'timeout', exitCode: null }])
    expect(await run([command], { ...settings, enabled: false })).toEqual([])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it('distinguishes missing tests, differing exits and command sets from skipped verification', () => {
  const host = [{ command: 'pytest', exitCode: 0, status: 'completed' as const, output: '', outputHash: '',
    durationMs: 5, truncated: false }]
  const reported = [{ command: 'pytest', exitCode: 0 }]
  expect(summarizeVerification(true, host, reported).gate0.status).toBe('passed')
  for (const tests of [[], [{ command: 'pytest', exitCode: 1 }]]) {
    expect(summarizeVerification(true, host, tests)).toMatchObject({ integrityMismatch: true, gate0: { status: 'failed' } })
  }
  // Extra worker commands are unverified, not contradictory, and must not fail a passing host test.
  expect(summarizeVerification(true, host, [...reported, { command: 'go test', exitCode: 0 }])).toMatchObject({
    integrityMismatch: false, unverifiedCommands: ['go test'], gate0: { status: 'passed' },
  })
  for (const enabled of [true, false]) {
    expect(summarizeVerification(enabled, [], reported)).toMatchObject({
      integrityMismatch: false, gate0: { status: 'skipped', reason: enabled ? 'no_commands' : 'disabled' },
    })
  }
})
