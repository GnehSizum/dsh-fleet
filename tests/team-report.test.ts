import { expect, it } from 'vitest'
import { TicketStore } from '../src/store/db.ts'
import { teamReport } from '../src/team/report.ts'
import { teamSchema } from '../src/team/state.ts'

it.each(['succeeded', 'failed', 'waiting'] as const)('keeps legacy %s distinct from production acceptance', state => {
  const team = teamSchema.parse({ teamId: 'old', repo: '/repo', schemaVersion: 1, state, createdAt: 1, updatedAt: 2,
    tasks: [{ taskKey: 'a', title: 'a', brief: 'a', executor: 'codex', ownedPaths: ['a'], state, attempts: [] }] })
  const store = new TicketStore(':memory:')
  try {
    expect(teamReport(team, store)).toMatchObject({
      status: 200, state, verificationPolicy: null, knownTokens: null, lateUsage: 0,
      integration: { status: 'skipped', reason: 'not_configured' },
      tasks: [{ productionAccepted: null, review: null, attempts: [] }],
      metering: { status: 'unknown', reasons: ['missing_usage'] },
      production: { status: state === 'failed' ? 'rejected' : 'unproven', reasons: expect.arrayContaining([
        'missing_approval', 'missing_verification_policy', 'verifier_not_required', 'integration_not_configured',
      ]) },
    })
  } finally { store.close() }
})

it('derives nextResponsible from task state and unmet dependencies', () => {
  const parsed = teamSchema.parse({ teamId: 'next', repo: '/repo', schemaVersion: 1, state: 'running', createdAt: 1, updatedAt: 2,
    tasks: [{ taskKey: 'live', title: 'live', brief: 'live', executor: 'codex', ownedPaths: ['live'], state: 'running', attempts: [] }] })
  const template = parsed.tasks[0]!
  const task = (taskKey: string, state: typeof template.state, dependsOn?: string[]) => ({
    ...template, taskKey, title: taskKey, ownedPaths: [taskKey], state, ...(dependsOn ? { dependsOn } : {}),
  })
  const team = { ...parsed, tasks: [
    task('done', 'succeeded'), task('live', 'running'), task('blocked', 'queued', ['live']),
    task('scheduled', 'queued', ['done']), task('failed', 'failed'),
  ] }
  const store = new TicketStore(':memory:')
  try {
    const report = teamReport(team, store)
    expect(Object.fromEntries(report.tasks.map(task => [task.taskKey, task.nextResponsible]))).toEqual({
      done: 'none', live: 'executor', blocked: 'dependency', scheduled: 'scheduler', failed: 'host',
    })
  } finally { store.close() }
})

it('finds an Agy isolation receipt by exact run even beyond a 1000-row audit window', () => {
  const store = new TicketStore(':memory:')
  try {
    store.createTicket({ id: 'agy-receipt', kind: 'agy', repo: '/repo', cwd: '/repo', branch: 'b', title: 'a', brief: 'a' })
    store.appendAudit('agy-receipt', 'agy', 'bwrap-worktree', 'run-exact')
    expect(store.hasAgyIsolationReceipt('agy-receipt', 'run-exact')).toBe(true)
    expect(store.hasAgyIsolationReceipt('agy-receipt', 'other-run')).toBe(false)
    for (let i = 0; i < 1001; i++) store.appendAudit('agy-receipt', 'host', 'noise', String(i))
    expect(store.listAudit('agy-receipt', 1000).some(entry => entry.actor === 'agy' && entry.action === 'bwrap-worktree')).toBe(false)
    expect(store.hasAgyIsolationReceipt('agy-receipt', 'run-exact')).toBe(true)
  } finally { store.close() }
})
