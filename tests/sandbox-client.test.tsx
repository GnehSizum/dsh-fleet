import type { ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { bwrapProfile } from '../src/app/linux-bwrap.ts'
import { cliProfile } from '../src/app/sandbox.ts'
import {
  SandboxDetails, SandboxReport, sandboxEn, sandboxRun, sandboxZh, type SandboxPolicyReport,
} from '../src/client/sandbox.tsx'

const defaults: SandboxPolicyReport = {
  scope: 'implement-defaults',
  bwrap: { available: true, version: '0.9.0', usernsSeccomp: 'passed' },
  executors: {
    codex: { ...cliProfile('read-only'), available: true, reason: null, degraded: false },
    grok: { ...cliProfile('workspace-write'), tier: null, available: false, reason: 'not_found', degraded: false },
    agy: { ...bwrapProfile('worktree'), activation: 'disabled', enabled: false, isolation: 'bwrap', defaultIsolation: true, available: false, reason: 'disabled', degraded: false },
    ds: {
      enforcementLayer: 'tool-policy', tier: 'tool-policy', available: false, degraded: false,
      reason: 'session_controller_missing',
      capabilities: { ...cliProfile('workspace-write').capabilities, fsMode: 'workspace-write', pathPolicy: 'tool-policy' },
    },
  },
}

const ticket = { id: 'a & b', generation: 2, currentRunId: 'run+2' }
const detail = { ticket, usageByRun: [{ generation: 1, runId: 'old/1' }] }
const current = sandboxRun(detail, 2)

// Drive the native disclosure's toggle handler without a DOM or network.
const disclosure = vi.hoisted(() => ({ open: undefined as boolean | undefined }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: boolean) => [disclosure.open ?? initial, (open: boolean) => { disclosure.open = open }],
}))

type Props = ComponentProps<typeof SandboxDetails>
function panel(run?: Props['run'], data?: SandboxPolicyReport, error = false, dict = sandboxZh) {
  disclosure.open = undefined
  const t = (key: string) => dict[key as keyof typeof dict] ?? key
  const query = vi.fn((_path: string, launch: boolean) => <SandboxReport t={t} data={data} error={error} launch={launch} />)
  const props = { t, run, children: query }
  let element = SandboxDetails(props)
  function toggle(open: boolean) {
    element.props.onToggle({ currentTarget: { open } })
    element = SandboxDetails(props)
    return renderToStaticMarkup(element)
  }
  return { query, toggle, html: renderToStaticMarkup(element) }
}

it('keeps both disclosures closed and defers the query until expanded', () => {
  for (const run of [undefined, current]) {
    const view = panel(run)
    expect(view.html).toContain(run ? sandboxZh.sandboxLaunch : sandboxZh.sandboxDefaults)
    expect(view.html).not.toContain(' open=')
    expect(view.query).not.toHaveBeenCalled()
    expect(view.toggle(true)).toContain('role="status">loading')
    expect(view.toggle(false)).toBe(view.html)
    expect(view.query).toHaveBeenCalledOnce()
  }
})

it('shows dependency availability separately from the configured policy for every executor', () => {
  const view = panel(undefined, defaults)
  const html = view.toggle(true)
  expect(view.query).toHaveBeenCalledWith('/fleet/api/sandbox-policy', false)
  for (const label of ['部署默认启动计划', '实际执行证据', '生产验收结论', 'bwrap 预检', '0.9.0', 'usernsSeccomp · 通过 (passed)',
    'Codex', 'Grok', 'Antigravity', 'DeepSeek', '不可用', 'not_found', 'disabled', 'session_controller_missing',
    'native', 'os-enforced-fs', '本平台未评级', 'outer-cage', 'tool-policy', 'read-only', 'workspace-write',
    '未验证 (unverified)', 'runtime-store', 'unrestricted', 'oauth-copy', 'protected', 'private', 'worktree']) {
    expect(html).toContain(label)
  }
  expect(html).not.toMatch(/已验证|已隔离|cli-args|bwrap-args/)
})

it('shows unsupported preflight and never echoes an unknown failure reason', () => {
  const html = panel(undefined, {
    ...defaults,
    bwrap: { available: false, reason: 'unsupported_platform', version: null, usernsSeccomp: 'not-run' },
    executors: { ...defaults.executors, grok: { ...defaults.executors.grok, reason: 'private diagnostic' } },
  }, false, sandboxEn).toggle(true)
  expect(html).toContain('Unsupported platform (unsupported_platform)')
  expect(html).toContain('usernsSeccomp · not-run')
  expect(html).toContain('No execution evidence or production acceptance decision')
  expect(html).not.toContain('private diagnostic')
})

it('binds the query to the current or selected generation and displays only its launch declaration', () => {
  const data = { ...defaults, launch: {
    ...cliProfile('workspace-write'), runtime: 'codex', version: 'codex-cli 0.179.0', degraded: true,
  } } as const
  const view = panel(current, data, false, sandboxEn)
  const html = view.toggle(true)
  expect(view.query).toHaveBeenCalledWith('/fleet/api/sandbox-policy?ticketId=a+%26+b&runId=run%2B2', true)
  for (const text of ['Launch declaration', 'no kernel execution proof', 'run+2', 'codex-cli 0.179.0',
    'cli-args', 'native', 'os-enforced-fs', 'workspace-write', 'Degraded</dt><dd>Yes']) expect(html).toContain(text)
  expect(html).not.toMatch(/bwrap|Antigravity|read-only/)
  const history = panel(sandboxRun(detail, 1), { ...defaults, launch: {
    runtime: 'agy', enforcementLayer: 'outer-cage', tier: 'os-enforced-fs', evidence: 'bwrap-args', degraded: false,
    capabilities: { fsMode: 'read-only', gitMetadataPolicy: 'protected', tempDirPolicy: 'private' },
  } })
  const legacy = history.toggle(true)
  expect(history.query).toHaveBeenCalledWith('/fleet/api/sandbox-policy?ticketId=a+%26+b&runId=old%2F1', true)
  expect(legacy).toContain('不能证明内核实际执行')
  expect(legacy).toContain('bwrap-args')
  expect(legacy.match(/未记录/g)).toHaveLength(4)
  expect(legacy).not.toMatch(/oauth-copy|unrestricted|worktree|run\+2/)
})

it('distinguishes missing runs, absent receipts and failed requests without falling back to defaults', () => {
  const missing = panel(sandboxRun(detail, 3), defaults)
  expect(missing.toggle(true)).toContain('未记录')
  expect(missing.query).not.toHaveBeenCalled()
  const empty = panel(current, { ...defaults, launch: null }).toggle(true)
  expect(empty).toContain('未记录')
  expect(empty).not.toContain('Codex')
  for (const run of [current, undefined]) {
    const failed = panel(run, defaults, true).toggle(true)
    expect(failed).toContain('role="alert">' + sandboxZh.sandboxFailure)
    expect(failed).not.toMatch(/未记录|Codex|bwrap/)
  }
})

it('explains auto selection, unknown login and explicit weak isolation in both locales', () => {
  for (const dict of [sandboxZh, sandboxEn]) {
    function show(change: Partial<SandboxPolicyReport['executors']['agy']>) {
      return panel(undefined, { ...defaults, executors: { ...defaults.executors,
        agy: { ...defaults.executors.agy, ...change } } }, false, dict).toggle(true)
    }
    const auto = show({ activation: 'auto', enabled: true, reason: 'auth_probe_unavailable' })
    for (const label of [dict.sandboxAuto, dict.sandboxDefaultCage, dict.sandboxCageRisk, dict.sandboxAuthUnknown, 'auth_probe_unavailable']) {
      expect(auto).toContain(label)
    }
    expect(show({})).toContain(dict.sandboxExplicitOff)
    expect(show({ activation: 'auto', reason: 'missing_runtime_dependency' })).toContain(dict.sandboxDependency)
    const weak = show({ isolation: 'tool-policy', activation: 'auto', reason: 'unconfigured', defaultIsolation: false })
    expect(weak).not.toContain(dict.sandboxCageRisk)
    expect(show({ activation: 'explicit', enabled: true, defaultIsolation: false })).toContain(dict.sandboxCageRisk)
    for (const label of [dict.sandboxWeak, dict.sandboxUnconfigured, dict.sandboxAutoOff]) expect(weak).toContain(label)
  }
})
