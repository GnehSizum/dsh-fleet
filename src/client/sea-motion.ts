export const seaApex = 3.1

export function seaLayout(width: number, gap: number) {
  const scene = gap / 0.8
  // The breach extends 20 rows above the surface and spans columns 0..84.
  const cell = Math.min(scene / 49, width / 90)
  // Stay inside the opaque strip of the canvas mask. At phone widths
  // tighten only the outlying foam, keeping the body's original scale.
  const inset = Math.min(width * 0.08, 52)
  const half = width / 2 - inset
  const range = Math.min(width * 0.22, Math.max(width * 0.02, half - 40 * cell))
  // Keep 32 cells on either side at full size, then fit the last
  // 10 columns of foam with 1.5 cells to spare for glyph edges.
  const foamScale = Math.min(1, ((half - range) / cell - 33.5) / 10)
  // Keep the two swimmers and their flukes clear of the tabs even at full pitch.
  const swimCell = Math.min(scene / 59, width / 106)
  return { width, scene, inset, range, foamScale, surface: scene * 0.58, cell, row: cell * 1.38, steps: [0.35 * swimCell, 0.31 * swimCell] }
}

function fade(u: number) {
  const x = Math.max(0, Math.min(1, u))
  return x * x * (3 - 2 * x)
}

// The atlas faces left. Only the spray beyond columns 10..74 needs
// squeezing on narrow canvases. The body and crossing points stay aligned.
export function breachColumn(column: number, foamScale: number) {
  const offset = column - 42
  return offset - Math.sign(offset) * Math.max(0, Math.abs(offset) - 32) * (1 - foamScale)
}

// Undo the arch of the airborne poses and propagate a stroke from the
// snout to the flukes. All distances here are in local character cells.
export function swimBend(column: number, stroke: number, pitch: number) {
  const rear = fade((column + 6) / 29)
  const arch = 4 * fade(-column / 22) + 8 * rear
  const wave = Math.sin(stroke - (column + 24) * 0.052)
  return pitch * column - arch + (1.4 + 7.1 * rear) * wave
}

// A pass owns its direction until every member has faded out. Sample once
// on mount so repainting at the same time (resize, theme) is deterministic.
export function createSeaMotion(random = Math.random) {
  const breaches = Array.from({ length: 12 }, (_, index) => ({
    mirror: random() < 0.5 ? -1 : 1,
    apex: index === 0 ? seaApex : seaApex + random() * 0.9,
    offset: 2 * random() - 1,
    fps: 15 + random() * 2,
  }))
  // Avoid near repeats in the same direction, including at the loop seam.
  // Three equally spaced candidates suffice for at most two neighbours.
  for (let i = 1; i < breaches.length; i++) {
    const jump = breaches[i]
    const near = (other: typeof jump) => jump.mirror === other.mirror && Math.abs(jump.offset - other.offset) < 0.32
    while (near(breaches[i - 1]) || (i === breaches.length - 1 && near(breaches[0]))) {
      jump.offset += jump.offset < 1 / 3 ? 2 / 3 : -4 / 3
    }
  }
  const schools = [0, 1].map(side => ({
    period: 9 + side * 1.5 + random() * 1.5,
    start: side ? 0.43 + random() * 0.04 : 0.1 + random() * 0.08,
    passes: Array.from({ length: 12 }, () => ({
      direction: random() < 0.5 ? -1 : 1,
      beat: 2.6 + random() * 1.1,
      phase: random() * Math.PI * 2,
      arrival: 0.04 + random() * 0.04,
      departure: 0.9 + random() * 0.04,
    })),
  }))

  function breach(t: number) {
    // Even the slowest complete atlas and its wake fit inside nine seconds.
    const { mirror, offset, apex, fps } = breaches[Math.floor(t / 9) % breaches.length]
    return { mirror, offset, position: 51 + (t % 9 - apex) * fps, fps }
  }

  function school(t: number, side: number, layout: ReturnType<typeof seaLayout>) {
    const { width, scene } = layout
    const { period, start, passes } = schools[side]
    const clock = t / period + start
    const { direction, beat, phase, arrival, departure } = passes[Math.floor(clock) % passes.length]
    const u = clock % 1
    const stroke = u * period * beat + phase
    const wave = stroke * 0.32
    const flukes = stroke - 2.4
    // Reserve the whole formation, including its trailing fish, in one half.
    const gap = Math.min(40, width * 0.041)
    const edge = Math.min(52, width * 0.05)
    const radius = 26 * layout.steps[side]
    const trail = 1.8 * gap + Math.min(16, width * 0.045)
    const travel = width / 2 - 2 * edge - 2 * radius - trail
    // Push as the flukes sweep through neutral, coast at each reversal.
    // Even with a delayed beat the glide derivative stays at least 0.32.
    function forward(lag: number) {
      const glide = u + 0.68 * Math.sin(2 * flukes - lag) / (2 * period * beat)
      const distance = edge + radius + trail + travel * (0.58 * fade(u) + 0.42 * glide)
      return side * width / 2 + (direction > 0 ? distance : width / 2 - distance)
    }
    const depth = scene * (0.09 + 0.014 * Math.sin(wave) + 0.003 * Math.sin(stroke))
    const opacity = (delay: number) => fade((u - arrival - delay) / 0.12) * fade((departure + delay - u) / 0.12)
    return {
      x: forward(0), depth, direction, alpha: opacity(0),
      // Later atlas poses lift the flukes (negative canvas y).
      pose: 0.5 - 0.5 * Math.sin(flukes),
      stroke, pitch: -0.055 * Math.cos(wave),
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
