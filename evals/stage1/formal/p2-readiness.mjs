import { readFileSync } from 'node:fs'

function count(value, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null
}

function sample(result, required) {
  const total = count(result?.total)
  if (!total || (required && total !== required)) return null
  return count(result.count, total)
}

function successes(group) {
  return group?.runs === 36 ? count(group.finalSuccess, 36) : null
}

export function readiness(input) {
  const blockers = []
  const groups = input.groups ?? {}
  const { C, D } = groups
  const completedTasks = count(input.completedTasks, 12)
  const runs = ['A', 'B', 'C', 'D'].map(id => count(groups[id]?.runs, 36))
  const totalRuns = runs.includes(null) ? null : runs.reduce((a, b) => a + b, 0)
  if (input.harnessOnly?.length) {
    blockers.push(`${input.harnessOnly.length}/12 题未完成（仅本地 harness：${input.harnessOnly.join('、')}）`)
  }
  if (completedTasks !== 12) blockers.push(`题集不完整（${completedTasks ?? '不可评估'}/12 题已完成）`)
  if (totalRuns !== 144) blockers.push(`144 次未完成（已记录 ${totalRuns ?? '不可评估'} 次，每组需 36 次）`)
  if (input.humanBlindReview !== true && (!C?.cost || !D?.cost)) blockers.push('无人类盲判/成本数据')
  else if (input.humanBlindReview !== true) blockers.push('人类盲判未完成')

  const c = successes(C)
  const d = successes(D)
  const detection = sample(D?.detection, 9)
  const control = sample(D?.falsePositive, 9)
  const falsePass = sample(D?.falsePass)
  const cDetection = sample(C?.detection, 9)
  const deliveryGain = d === null || c === null ? null : d - c
  const detectionGain = detection === null || cDetection === null ? null : detection - cDetection
  const violations = count(input.hardConstraintViolations)
  const humanC = count(C?.humanAnswer)
  const humanD = count(D?.humanAnswer)

  function check(value, passes, requirement) {
    if (value === null) blockers.push(`${requirement}：不可评估`)
    else if (!passes) blockers.push(requirement)
  }
  check(violations, violations === 0, '硬约束违规须为 0')
  check(deliveryGain, d >= 30 && deliveryGain >= 0, 'D 最终成功须至少 30/36 且不低于 C')
  check(detection, detection >= 8, 'D 首次检出须至少 8/9')
  check(control, control <= 1, 'D 干净对照误报须至多 1/9')
  check(falsePass, falsePass === 0, 'D 已知 blocker 误通过须为 0')
  if (!(deliveryGain >= 2 || detectionGain >= 1)) {
    blockers.push(deliveryGain === null || detectionGain === null
      ? 'D 相对 C 的增益不可评估' : 'D 须比 C 多成功至少 2 次或多检出至少 1 个主缺陷')
  }

  function costRatio(key) {
    const base = C?.cost?.[key]
    const actual = D?.cost?.[key]
    if (!c || !d || !Number.isFinite(base) || base <= 0 || !Number.isFinite(actual) || actual < 0) return null
    return (actual * c) / (base * d)
  }
  const timeRatio = costRatio('elapsedMs')
  const tokenRatio = costRatio('tokens')
  const humanDelta = humanC === null || humanD === null ? null : humanD - humanC
  check(timeRatio, timeRatio <= 1.5, 'D 单位成功耗时须不超过 C 的 1.5 倍')
  check(tokenRatio, tokenRatio <= 1.5, 'D 单位成功 token 须不超过 C 的 1.5 倍')
  check(humanDelta, humanDelta <= 0, 'D 人工介入次数须不高于 C')

  const metrics = {
    completedTasks, totalRuns, finalSuccess: { C: c, D: d }, detection, falsePositive: control,
    falsePass, deliveryGain, detectionGain, timeRatio, tokenRatio, humanDelta, violations,
  }
  return { ready: blockers.length === 0, blockers, metrics }
}

if (import.meta.main) {
  const file = process.argv[2] ?? new URL('./status.json', import.meta.url)
  console.log(JSON.stringify(readiness(JSON.parse(readFileSync(file, 'utf8'))), null, 2))
}
