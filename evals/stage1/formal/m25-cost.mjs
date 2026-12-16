import { readFileSync } from 'node:fs'
import { readiness } from './p2-readiness.mjs'

const target = 1.5

function compare(cost, metric) {
  const C = cost?.C?.[metric]
  const D = cost?.D?.[metric]
  const valid = metric === 'tokens' ? Number.isSafeInteger : Number.isFinite
  if (!valid(C) || C <= 0 || !valid(D) || D < 0) throw new Error(`Invalid C/D ${metric}: require C > 0 and D >= 0`)
  const limit = C * target
  const margin = limit - D
  return { C, D, ratio: D / C, limit, margin, requiredReductionPct: margin < 0 ? -margin / D * 100 : 0, met: margin >= 0 }
}

export function compareCost(input) {
  const { ready, blockers, metrics } = readiness(input)
  const elapsedMs = compare(input.cost, 'elapsedMs')
  const tokens = compare(input.cost, 'tokens')
  return {
    quality: { ready, blockers, finalSuccess: metrics.finalSuccess, detection: metrics.detection,
      falsePass: metrics.falsePass, cleanControl: metrics.cleanControl },
    cost: { target, elapsedMs, tokens, met: elapsedMs.met && tokens.met },
  }
}

if (import.meta.main) {
  const file = process.argv[2] ?? new URL('./status.json', import.meta.url)
  console.log(JSON.stringify(compareCost(JSON.parse(readFileSync(file, 'utf8'))), null, 2))
}
