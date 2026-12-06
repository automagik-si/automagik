// The holographic dust behind the overview hero: fine gold and ice-cyan grains that drift, and
// gather a little toward Alex's orb while it thinks or streams. One 2D canvas, no dependency.
// The loop runs only while the hero is on screen, the tab is visible and motion is allowed; with
// reduced motion it draws one still frame per size or theme change and never animates.

// How strongly the field gathers in each chat phase (hero-chat.js sets data-phase).
export const ENERGY = Object.freeze({ ready: 0, connecting: 0.45, thinking: 1, streaming: 0.7 })

// rgb triples per theme: the first two are the warm grains, the last two the cool ones.
export const PALETTES = Object.freeze({
  night: Object.freeze({ blend: 'lighter', alpha: 1, tones: ['240, 222, 170', '217, 180, 90', '170, 232, 255', '56, 203, 232'] }),
  day: Object.freeze({ blend: 'source-over', alpha: 0.5, tones: ['176, 136, 46', '200, 160, 70', '90, 160, 200', '120, 180, 215'] }),
})

export const grainCount = (width, height) => Math.max(28, Math.min(170, Math.round((width * height) / 9000)))

// Grains in a unit square. `random` is injectable so a test gets the same field twice.
export function makeGrains(count, random = Math.random) {
  return Array.from({ length: count }, () => {
    const depth = 0.45 + random() * 1.1
    const angle = random() * Math.PI * 2
    return {
      hx: random(), hy: random(), ox: 0, oy: 0,
      vx: Math.cos(angle) * 0.004 * depth, vy: Math.sin(angle) * 0.003 * depth - 0.0016,
      depth,
      size: 0.4 + random() ** 2.6 * 1.1,
      tone: random() < 0.56 ? (random() < 0.5 ? 0 : 1) : (random() < 0.5 ? 2 : 3),
      phase: random() * Math.PI * 2,
      twinkle: 0.35 + random() * 0.9,
      pull: 0.12 + random() * 0.3,
    }
  })
}

// Moves the field by `dt` seconds. Each grain drifts along its own slow heading and wraps at the
// edges; `energy` (0 to 1) eases it a part of the way toward `focus`, and back when it falls.
export function stepGrains(grains, dt, energy, focus) {
  const step = Math.min(Math.max(dt, 0), 0.05)
  const ease = 1 - Math.exp(-step * 1.6)
  for (const grain of grains) {
    const speed = 1 + energy * 1.4
    grain.hx = (grain.hx + grain.vx * step * speed + 1) % 1
    grain.hy = (grain.hy + grain.vy * step * speed + 1) % 1
    grain.phase += step * grain.twinkle * (1 + energy * 2.2)
    const tx = (focus.x - grain.hx) * grain.pull * energy
    const ty = (focus.y - grain.hy) * grain.pull * energy
    grain.ox += (tx - grain.ox) * ease
    grain.oy += (ty - grain.oy) * ease
  }
  return grains
}

export function drawGrains(context, grains, width, height, palette, energy) {
  context.clearRect(0, 0, width, height)
  context.globalCompositeOperation = palette.blend
  for (const grain of grains) {
    const x = (grain.hx + grain.ox) * width
    const y = (grain.hy + grain.oy) * height
    const glow = 0.5 + 0.5 * Math.sin(grain.phase)
    const alpha = palette.alpha * Math.min(1, (0.1 + 0.5 * glow) * (0.55 + grain.depth * 0.4) * (1 + energy * 0.7))
    const radius = grain.size * grain.depth * (1 + energy * 0.25)
    context.fillStyle = `rgba(${palette.tones[grain.tone]}, ${alpha.toFixed(3)})`
    context.beginPath()
    context.arc(x, y, radius, 0, Math.PI * 2)
    context.fill()
    if (grain.depth > 1.25) {
      // The nearest grains carry a soft halo, so the field has depth without a blur filter.
      context.fillStyle = `rgba(${palette.tones[grain.tone]}, ${(alpha * 0.12).toFixed(3)})`
      context.beginPath()
      context.arc(x, y, radius * 3.4, 0, Math.PI * 2)
      context.fill()
    }
  }
  context.globalCompositeOperation = 'source-over'
}

// Starts the field on `canvas`. `chat` is the element whose data-phase says what Alex is doing,
// and `orb` the point the grains gather toward. Returns a stop function.
export function mountDust(canvas, chat, orb) {
  const context = canvas?.getContext?.('2d')
  if (!context) return () => {}
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const root = document.documentElement
  let width = 0, height = 0, grains = [], frame = 0, last = 0, energy = 0, onScreen = true
  const focus = { x: 0.3, y: 0.5 }

  const palette = () => PALETTES[root.dataset.theme === 'day' ? 'day' : 'night']
  const draw = () => drawGrains(context, grains, width, height, palette(), energy)

  function resize() {
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return
    const ratio = Math.min(devicePixelRatio || 1, 2)
    width = box.width
    height = box.height
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    context.setTransform(ratio, 0, 0, ratio, 0, 0)
    const count = grainCount(width, height)
    if (grains.length !== count) grains = makeGrains(count)
    const target = orb?.getBoundingClientRect()
    if (target?.width) {
      focus.x = (target.left + target.width / 2 - box.left) / width
      focus.y = (target.top + target.height / 2 - box.top) / height
    }
    draw()
  }

  function tick(now) {
    frame = 0
    const dt = last ? (now - last) / 1000 : 0
    last = now
    const goal = ENERGY[chat?.dataset.phase] ?? 0
    energy += (goal - energy) * (1 - Math.exp(-dt * 2.4))
    stepGrains(grains, dt, energy, focus)
    draw()
    schedule()
  }

  function schedule() {
    if (frame || still.matches || !onScreen || document.hidden) return
    frame = requestAnimationFrame(tick)
  }

  function pause() {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    last = 0
  }

  const refresh = () => { pause(); draw(); schedule() }
  const sizes = new ResizeObserver(resize)
  sizes.observe(canvas)
  const sight = new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting
    if (onScreen) schedule()
    else pause()
  })
  sight.observe(canvas)
  const themes = new MutationObserver(draw)
  themes.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
  document.addEventListener('visibilitychange', refresh)
  still.addEventListener('change', refresh)
  resize()
  schedule()

  return () => {
    pause()
    sizes.disconnect()
    sight.disconnect()
    themes.disconnect()
    document.removeEventListener('visibilitychange', refresh)
    still.removeEventListener('change', refresh)
  }
}
