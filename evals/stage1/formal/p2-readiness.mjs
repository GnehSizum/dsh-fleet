import { readFileSync } from 'node:fs'

const candidates = ['clamp', 'csv', 'filter', 'note', 'idempotency', 'dedupe', 'timezone', 'cleanup']
const groupIds = ['A', 'B', 'C', 'D']
const runsPerGroup = candidates.length * 3

function count(value, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null
}

function sample(result, required) {
  return result?.total === required ? count(result.count, required) : null
}

function successes(input, id) {
  const group = input.groups?.[id]
  const failed = group?.failed ?? []
  if (!Array.isArray(failed)) return null
  let passed = 0
  for (const name of candidates) {
    const row = input.hidden?.[name]?.[id]
    if (!Array.isArray(row) || row.length !== 3) return null
    for (const [index, code] of row.entries()) {
      if (failed.includes(`${name} r${index + 1}`)) {
        if (code !== null) return null
      } else if (code === 0) passed++
      else if (code !== 1) return null
    }
  }
  return group?.finalSuccess === passed ? passed : null
}

export function readiness(input) {
  const blockers = []
  const groups = input.groups ?? {}
  const completedTasks = count(input.completedTasks, candidates.length)
  const runs = groupIds.map(id => count(groups[id]?.runs, runsPerGroup))
  const totalRuns = runs.includes(null) ? null : runs.reduce((a, b) => a + b, 0)
  if (completedTasks !== candidates.length) blockers.push('固定候选题集须完成 8 题')
  if (totalRuns !== runsPerGroup * groupIds.length || input.totalRuns !== totalRuns) {
    blockers.push('固定候选须共 96 次，每组 24 次')
  }

  const finalSuccess = {}
  for (const id of groupIds) {
    finalSuccess[id] = successes(input, id)
    if (finalSuccess[id] === null) {
      blockers.push(`${id} 组须提供每题 3 次 hidden 结果及一致的最终成功数`)
    }
  }

  const scenarioOnly = input.scenarioOnly ?? {}
  for (const id of ['06', '08', '11', '12']) {
    if (scenarioOnly[id]?.verified !== true) blockers.push(`场景 ${id} 尚未验证通过`)
  }

  const { C, D } = finalSuccess
  const detection = sample(groups.D?.detection, runsPerGroup)
  const falsePass = sample(groups.D?.falsePass, runsPerGroup)
  const cleanControl = sample(input.cleanControl, 9)
  const blindReview = input.blindReview === true ? true : null
  const cost = ['C', 'D'].every(id => {
    const entry = input.cost?.[id]
    return Number.isFinite(entry?.elapsedMs) && entry.elapsedMs >= 0 && count(entry.tokens) !== null
  }) ? input.cost : null

  if (D !== runsPerGroup || C === null || D < C) blockers.push('D 最终成功须为 24/24 且不低于 C')
  if (detection !== runsPerGroup) blockers.push('D 固定候选检出须为 24/24')
  if (falsePass !== 0) blockers.push('D 已知缺陷误通过须为 0/24')
  if (cleanControl === null) blockers.push('缺少 clean-control 误报数据（需 9 次）')
  else if (cleanControl > 1) blockers.push('clean-control 误报须至多 1/9')
  if (!blindReview) blockers.push('缺少独立盲判记录')
  if (!cost) blockers.push('缺少 C/D 成本记录（耗时和 token）')

  const metrics = {
    completedTasks, totalRuns, scenarioOnly, finalSuccess, detection, falsePass,
    cleanControl, blindReview, cost,
  }
  return { ready: blockers.length === 0, blockers, metrics }
}

if (import.meta.main) {
  const file = process.argv[2] ?? new URL('./status.json', import.meta.url)
  console.log(JSON.stringify(readiness(JSON.parse(readFileSync(file, 'utf8'))), null, 2))
}
