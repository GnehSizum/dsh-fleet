export const seaApex = 3.1

export function seaLayout(width: number, gap: number) {
  const scene = gap / 0.8
  // The breach extends 20 rows above the surface and spans columns 0..84.
  const cell = Math.min(scene / 49, width / 90)
  // Keep the two swimmers and their flukes clear of the tabs even at full pitch.
  const swimCell = Math.min(scene / 59, width / 106)
  return { width, scene, surface: scene * 0.58, cell, row: cell * 1.38, steps: [0.35 * swimCell, 0.31 * swimCell] }
}

function fade(u: number) {
  const x = Math.max(0, Math.min(1, u))
  return x * x * (3 - 2 * x)
}

// A pass owns its direction until every member has faded out. Sample once
// on mount so repainting at the same time (resize, theme) is deterministic.
export function createSeaMotion(random = Math.random) {
  const breaches = Array.from({ length: 12 }, (_, index) => ({
    mirror: random() < 0.5 ? -1 : 1,
    apex: index === 0 ? seaApex : seaApex + random() * 0.9,
    fps: 15 + random() * 2,
  }))
  const schools = [0, 1].map(side => ({
    period: 9 + side * 1.5 + random() * 1.5,
    start: side ? 0.43 + random() * 0.04 : 0.1 + random() * 0.08,
    passes: Array.from({ length: 12 }, () => ({
      direction: random() < 0.5 ? -1 : 1,
      beat: 1.8 + random() * 0.9,
      phase: random() * Math.PI * 2,
      arrival: 0.04 + random() * 0.04,
      departure: 0.9 + random() * 0.04,
    })),
  }))

  function breach(t: number) {
    // Even the slowest complete atlas and its wake fit inside nine seconds.
    const { mirror, apex, fps } = breaches[Math.floor(t / 9) % breaches.length]
    return { mirror, position: 51 + (t % 9 - apex) * fps, fps }
  }

  function school(t: number, side: number, layout: ReturnType<typeof seaLayout>) {
    const { width, scene } = layout
    const step = layout.steps[side]
    const { period, start, passes } = schools[side]
    const clock = t / period + start
    const { direction, beat, phase, arrival, departure } = passes[Math.floor(clock) % passes.length]
    const u = clock % 1
    const stroke = u * period * beat + phase
    const wave = stroke * 0.4
    // Reserve the whole formation, including its trailing fish, in one half.
    const gap = Math.min(40, width * 0.041)
    const edge = Math.min(52, width * 0.05)
    const radius = 26 * step
    const trail = 1.8 * gap + Math.min(16, width * 0.045)
    const travel = width / 2 - 2 * edge - 2 * radius - trail
    // The derivative of the glide with respect to u is 1 - 0.55 cos(...),
    // always positive. A delayed stroke can never send a follower backwards.
    function forward(lag: number) {
      const glide = u - 0.55 * Math.sin(stroke - lag) / (period * beat)
      const distance = edge + radius + trail + travel * (0.72 * fade(u) + 0.28 * glide)
      return side * width / 2 + (direction > 0 ? distance : width / 2 - distance)
    }
    const depth = scene * (0.098 + 0.009 * Math.sin(wave) + 0.002 * Math.sin(stroke))
    const opacity = (delay: number) => fade((u - arrival - delay) / 0.12) * fade((departure + delay - u) / 0.12)
    return {
      x: forward(0), depth, direction, alpha: opacity(0),
      pose: 0.5 + 0.5 * Math.sin(stroke + 0.22 * Math.sin(wave)),
      tail: step * 2.25 * Math.sin(stroke - 1.1),
      pitch: -step * 0.035 * Math.cos(wave),
      fish: [0, 1, 2].map(j => ({
        glyph: direction > 0 ? '><>' : '<><',
        x: forward(j + 1) - direction * (radius + gap * (j === 1 ? 1.15 : 1.8)),
        depth: depth + scene * ((j - 1) * 0.052 + 0.005 * Math.sin(stroke * 1.15 - j)),
        alpha: opacity(0.006 * (j + 1)) * (0.84 + 0.1 * Math.sin(stroke - j)),
      })),
    }
  }

  return { breach, school }
}
