import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const batchId = 'M25-B-v1'
export const tasks = ['01', '02', '03', '04', '05', '07', '09', '10']
export const groups = ['A', 'B', 'C', 'D']
export const reps = ['r1', 'r2', 'r3']

export const frozen = {
  revision: 2,
  supersedes: 'M25-B-v1',
  subjectCommit: 'b563aee',
  worker: { executor: 'codex', provider: 'openai', model: 'gpt-6.3-astra', effort: 'xhigh', family: 'gpt' },
  reviewer: { executor: 'ds', provider: 'deepseek-account', model: 'deepseek-flash', effort: 'max', family: 'deepseek', preset: 'minimal' },
  requireCrossFamily: true,
  degradation: false,
  agy: false,
  concurrency: 1,
  maxReworks: 2,
  perRun: { elapsedMs: 45 * 60 * 1000, tokens: 600_000 },
  batch: { tokens: 30_000_000, elapsedMs: 36 * 60 * 60 * 1000 },
  approvedAt: '2026-12-16',
  approvedBy: 'host',
}

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

export function buildManifest() {
  const pairs = tasks.flatMap(task => reps.map(rep => `${task}/${rep}`))
  pairs.sort((a, b) => sha256(`${batchId}/${a}`).localeCompare(sha256(`${batchId}/${b}`)))
  const order = pairs.flatMap(pair =>
    [...groups].sort((a, b) => sha256(`${batchId}/${pair}/${a}`).localeCompare(sha256(`${batchId}/${pair}/${b}`)))
      .map(group => `${pair}/${group}`))
  return { batchId, ...frozen, sequenceHash: sha256(order.join('\n')), order }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(buildManifest(), null, 2))
}
