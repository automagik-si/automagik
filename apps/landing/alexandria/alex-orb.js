// The living Alex orb and the sky it floats in: one full-bleed canvas behind the overview hero.
// A multi-spectral rosette of particles on a lens-shaped shell (two counter-turning faces and a
// faster core), a halo of orbiting motes around it, and a twinkling starfield behind. The motion
// is computed here, once, in plain JavaScript (makeScene, stepScene); a WebGL2 painter draws it
// with a perspective camera, and a Canvas2D painter projects the same points when WebGL2 is not
// there. No dependency, nothing fetched.
//
// The orb is alive in five ways: its axis precesses, its shells breathe in travelling waves, it
// leans toward the pointer, its clock runs faster while Alex connects, thinks or streams (each
// token adds a spark), and it swells with the microphone's level while a voice is heard.
// The loop runs only while the hero is on screen, the tab is visible and motion is allowed; with
// reduced motion it draws one still frame per size, theme or phase change and never animates.

const TAU = Math.PI * 2
const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const smooth = (low, high, value) => {
  const t = clamp((value - low) / (high - low), 0, 1)
  return t * t * (3 - 2 * t)
}

export const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
// The camera's distance from the orb's centre, in orb radii.
export const FOCAL = 3.4
// Floats per point in a scene's `out` buffer: x, y, z, size, red, green, blue, alpha.
export const STRIDE = 8
export const MAX_PIXEL_RATIO = 2

// How fast the orb's clock runs in each chat phase (hero-chat.js sets data-phase) and while a
// voice is heard or spoken (data-voice).
export const ENERGY = Object.freeze({ ready: 0, connecting: 0.45, thinking: 1, streaming: 0.7 })
export const VOICE_ENERGY = Object.freeze({ listening: 0.24, speaking: 0.5 })

// Every colour is one of the sheet's own tokens (alexandria.css; a unit test holds them equal).
// `wheel` runs round the rosette, `stars` are the sky's specks.
export const PALETTES = Object.freeze({
  night: Object.freeze({
    blend: 'screen', glow: 2.4, crystal: 0, petal: 1, mote: 0.8, star: 0.85,
    wheel: [[255, 111, 97], [217, 180, 90], [51, 214, 168], [56, 203, 232], [90, 168, 255], [154, 133, 255]],
    stars: [[235, 230, 218], [207, 214, 230], [90, 168, 255], [154, 133, 255], [51, 214, 168], [255, 111, 97], [217, 180, 90]],
  }),
  day: Object.freeze({
    blend: 'source-over', glow: 1.3, crystal: 1, petal: 0.94, mote: 0.5, star: 0.42,
    wheel: [[155, 51, 32], [176, 136, 46], [53, 89, 60], [28, 75, 104], [20, 55, 77], [110, 78, 17]],
    stars: [[176, 136, 46], [110, 87, 66], [28, 75, 104], [53, 89, 60], [155, 51, 32], [20, 55, 77], [110, 78, 17]],
  }),
})

// How many points a canvas of this size carries. The 2D painter gets a lighter scene.
export function sceneCounts(width, height, renderer = 'webgl2') {
  const rich = renderer === 'webgl2'
  const area = Math.max(1, width * height)
  return {
    stars: clamp(Math.round(area / (rich ? 5200 : 9000)), 60, rich ? 420 : 190),
    motes: rich ? 380 : 170,
    rings: rich ? 5 : 4,
  }
}

// The rosette's rings, from the hollow middle outward: where each sits (in orb radii), how many
// petals it holds, how large they are, and how fast and which way it turns. Petals grow with the
// ring so neighbours nearly touch, and each ring turns against the next.
export function ringLayout(rings) {
  return Array.from({ length: rings }, (_, index) => {
    const along = rings > 1 ? index / (rings - 1) : 1
    const radius = 0.25 + 0.7 * along
    const size = 0.034 + 0.056 * radius
    return {
      radius,
      size,
      count: Math.floor(TAU * radius / (size * 2.24)),
      rate: (index % 2 ? -1 : 1) * (0.34 - 0.2 * along),
    }
  })
}

// The three shells the rings are laid on: the face toward the viewer, the face behind it (turning
// the other way, in the colours across the wheel) and a small quick core. Each has its direction
// and rate of turn, where it sits along the axis, its size, its hue offset and its light.
export const SHELLS = Object.freeze([
  Object.freeze({ spin: 1, depth: 1, scale: 1, hue: 0, alpha: 1, rings: Infinity }),
  Object.freeze({ spin: -0.7, depth: -1, scale: 0.96, hue: Math.PI, alpha: 0.46, rings: Infinity }),
  Object.freeze({ spin: 1.7, depth: 0.2, scale: 0.42, hue: Math.PI * 0.5, alpha: 0.75, rings: 3 }),
])
// Floats per petal: ring radius, angle, shell, seed, size, rate of turn, how much a spark lights it.
const PETAL = 7

// The colour at `angle` round a wheel, written as three 0..1 channels at out[offset].
export function wheelColor(wheel, angle, out, offset = 0) {
  const turn = (((angle / TAU) % 1) + 1) % 1 * wheel.length
  const index = Math.floor(turn) % wheel.length
  const next = (index + 1) % wheel.length
  const mix = turn - Math.floor(turn)
  const ease = mix * mix * (3 - 2 * mix)
  for (let channel = 0; channel < 3; channel += 1) {
    out[offset + channel] = (wheel[index][channel] + (wheel[next][channel] - wheel[index][channel]) * ease) / 255
  }
  return out
}

// Rx(pitch) · Ry(yaw) · Rz(roll), column by column, as WebGL's uniformMatrix3fv wants it.
export function rotation(yaw, pitch, roll, out = new Float32Array(9)) {
  const cx = Math.cos(pitch), sx = Math.sin(pitch)
  const cy = Math.cos(yaw), sy = Math.sin(yaw)
  const cz = Math.cos(roll), sz = Math.sin(roll)
  out[0] = cy * cz
  out[1] = cx * sz + sx * sy * cz
  out[2] = sx * sz - cx * sy * cz
  out[3] = -cy * sz
  out[4] = cx * cz - sx * sy * sz
  out[5] = sx * cz + cx * sy * sz
  out[6] = sy
  out[7] = -sx * cy
  out[8] = cx * cy
  return out
}

// One orb-space point through the camera: where it lands on the canvas (CSS pixels), how much
// perspective scaled it, how far toward the viewer it is, and how much depth dims it. The vertex
// shader below does the same sum.
export function project(x, y, z, rot, centerX, centerY, radius, out = {}) {
  const px = rot[0] * x + rot[3] * y + rot[6] * z
  const py = rot[1] * x + rot[4] * y + rot[7] * z
  const pz = rot[2] * x + rot[5] * y + rot[8] * z
  const scale = FOCAL / (FOCAL - pz)
  out.x = centerX + radius * scale * px
  out.y = centerY - radius * scale * py
  out.scale = scale
  out.depth = pz
  out.fade = 0.5 + 0.5 * smooth(-1.4, 1.2, pz)
  return out
}

// The scene's fixed parts. `random` is injectable so a test gets the same scene twice.
// Points are laid out stars first, then motes, then petals (back face, core, front face), which is
// also the order they are painted in: far to near.
export function makeScene(counts, random = Math.random) {
  const { stars, motes, rings } = counts
  const layout = ringLayout(rings)
  const star = new Float32Array(stars * 8)
  for (let index = 0; index < stars; index += 1) {
    const at = index * 8
    const depth = 0.25 + random() * 0.75
    star[at] = random() * 2 - 1
    star[at + 1] = random() * 2 - 1
    star[at + 2] = depth
    star[at + 3] = 1 + random() ** 3 * 2.3
    star[at + 4] = random() < 0.5 ? Math.floor(random() * 2) : 2 + Math.floor(random() * 5)
    star[at + 5] = random() * TAU
    star[at + 6] = 0.4 + random() * 1.5
    star[at + 7] = (random() - 0.5) * 2
  }
  const mote = new Float32Array(motes * 8)
  for (let index = 0; index < motes; index += 1) {
    const at = index * 8
    const reach = 1.12 + random() ** 1.7 * 0.82
    mote[at] = reach
    mote[at + 1] = (random() - 0.5) * Math.PI * 0.9
    mote[at + 2] = random() * TAU
    mote[at + 3] = random() * TAU
    mote[at + 4] = (random() < 0.5 ? -1 : 1) * 0.42 * reach ** -1.5
    mote[at + 5] = 0.009 + random() ** 2 * 0.02
    mote[at + 6] = random() * TAU
    mote[at + 7] = 0.5 + random() * 1.6
  }
  // Painted far to near: shell 1 is the back face, 2 the core, 0 the front face.
  const rows = []
  for (const shell of [1, 2, 0]) {
    for (const [ringIndex, ring] of layout.slice(0, SHELLS[shell].rings).entries()) {
      const offset = ringIndex * GOLDEN_ANGLE + shell * 0.7
      for (let index = 0; index < ring.count; index += 1) {
        rows.push(ring.radius, offset + (index / ring.count) * TAU, shell, random() * TAU, ring.size, ring.rate, random())
      }
    }
  }
  const petal = Float32Array.from(rows)
  const petals = petal.length / PETAL
  const total = stars + motes + petals
  return {
    counts: { stars, motes, rings, petals },
    total,
    star, mote, petal,
    out: new Float32Array(total * STRIDE),
    rot: rotation(0, 0, 0),
    // The eased state: two clocks, the energies and the lean toward the pointer.
    turn: 0, clock: 0, energy: 0, level: 0, spark: 0, calm: 0, yaw: 0, pitch: 0,
  }
}

// Moves the scene by `dt` seconds and writes every point into scene.out. `input` is what the
// world says right now: the energy to ease toward (0 to 1), the voice level (0 to 1), where the
// pointer is (-1 to 1 each way), the canvas size and the orb's place on it in CSS pixels, and
// the palette.
export function stepScene(scene, dt, input) {
  const step = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.05)
  const goal = clamp(input.energy ?? 0, 0, 1)
  const heard = clamp(input.level ?? 0, 0, 1)
  scene.energy += (goal - scene.energy) * (1 - Math.exp(-step * 2.4))
  // The level rises fast and falls slower, like a meter.
  scene.level += (heard - scene.level) * (1 - Math.exp(-step * (heard > scene.level ? 20 : 6)))
  scene.spark *= Math.exp(-step * 3.2)
  // Once a conversation is on the page the sky steps back, so no speck crowds the words.
  scene.calm += (clamp(input.calm ?? 0, 0, 1) - scene.calm) * (1 - Math.exp(-step * 2.2))
  scene.yaw += (clamp(input.pointerX ?? 0, -1, 1) * 0.44 - scene.yaw) * (1 - Math.exp(-step * 3.2))
  scene.pitch += (clamp(input.pointerY ?? 0, -1, 1) * 0.34 - scene.pitch) * (1 - Math.exp(-step * 3.2))
  // The orbital clock runs faster the harder Alex works; the wall clock never does.
  scene.turn += step * (1 + scene.energy * 2.1 + scene.level * 0.9 + scene.spark * 0.7)
  scene.clock += step

  const { energy, level, spark, turn, clock, out } = scene
  const starLight = 1 - 0.5 * scene.calm
  const moteLight = 1 - 0.35 * scene.calm
  const palette = input.palette ?? PALETTES.night
  const width = input.width ?? 0
  const height = input.height ?? 0
  const orbX = input.orbX ?? width / 2
  const orbY = input.orbY ?? height / 2

  // The axis precesses: a slow circle, wider and quicker with energy, plus the lean to the pointer.
  const sweep = clock * 0.21 + turn * 0.05
  const tilt = 0.2 + energy * 0.07
  rotation(scene.yaw + tilt * Math.cos(sweep), scene.pitch + tilt * Math.sin(sweep) * 0.8, 0.12 * Math.sin(clock * 0.11), scene.rot)

  let at = 0
  // Stars: flat on the canvas, in CSS pixels. Near ones slide against the pointer, all of them
  // drift, twinkle, and lean a little toward the orb while Alex works.
  const { star, mote, petal } = scene
  for (let index = 0; index < scene.counts.stars; index += 1) {
    const from = index * 8
    const depth = star[from + 2]
    const u = ((star[from] + star[from + 7] * clock * 0.0035 + 3) % 2) - 1
    let x = (u * 0.5 + 0.5) * width - scene.yaw * depth * 38
    let y = (star[from + 1] * 0.5 + 0.5) * height + scene.pitch * depth * 30
    const pull = 0.045 * energy * depth
    x += (orbX - x) * pull
    y += (orbY - y) * pull
    const twinkle = 0.5 + 0.5 * Math.sin(star[from + 5] + clock * star[from + 6] * (1 + energy * 1.6))
    const tone = palette.stars[star[from + 4] % palette.stars.length]
    out[at] = x
    out[at + 1] = y
    out[at + 2] = 0
    out[at + 3] = star[from + 3] * (0.65 + 0.6 * depth)
    out[at + 4] = tone[0] / 255
    out[at + 5] = tone[1] / 255
    out[at + 6] = tone[2] / 255
    out[at + 7] = clamp(palette.star * starLight * (0.2 + 0.8 * twinkle * twinkle) * (0.4 + 0.6 * depth) * (1 + energy * 0.5), 0, 1)
    at += STRIDE
  }

  // Motes: each on its own tilted orbit round the orb. Energy draws them in and speeds them up, a
  // voice pushes them out, a spark sends a ripple through them.
  for (let index = 0; index < scene.counts.motes; index += 1) {
    const from = index * 8
    const phase = mote[from + 6]
    const reach = mote[from] * (1 - 0.15 * energy + 0.24 * level + 0.09 * spark * Math.sin(phase * 3 + clock * 9))
    const angle = mote[from + 3] + mote[from + 4] * turn
    const flatX = reach * Math.cos(angle)
    const flatY = reach * Math.sin(angle)
    const ci = Math.cos(mote[from + 1]), si = Math.sin(mote[from + 1])
    const cn = Math.cos(mote[from + 2]), sn = Math.sin(mote[from + 2])
    const liftedY = flatY * ci
    const liftedZ = flatY * si
    const x = flatX * cn + liftedZ * sn
    const z = -flatX * sn + liftedZ * cn
    const twinkle = 0.5 + 0.5 * Math.sin(phase + clock * mote[from + 7])
    out[at] = x
    out[at + 1] = liftedY
    out[at + 2] = z
    out[at + 3] = mote[from + 5] * (1 + 0.5 * level + 0.35 * spark)
    wheelColor(palette.wheel, Math.atan2(liftedY, x) + clock * 0.05, out, at + 4)
    out[at + 7] = clamp(palette.mote * moteLight * (0.22 + 0.78 * twinkle) * (0.7 + 0.5 * energy + 0.5 * level), 0, 1)
    at += STRIDE
  }

  // Petals: rings laid on each face of a lens, and once more on a small core. Each ring turns
  // whole, against its neighbours, and the two faces turn against each other; a wave of breath
  // runs outward ring by ring; a voice opens the whole rosette. A petal takes its colour from
  // where it is on the wheel, so the colours stay put while the petals travel through them.
  const breathRate = 0.95 + 1.5 * energy
  const breathDepth = 0.034 + 0.05 * energy
  for (let index = 0; index < scene.counts.petals; index += 1) {
    const from = index * PETAL
    const ring = petal[from]
    const shell = SHELLS[petal[from + 2]]
    const seed = petal[from + 3]
    const theta = petal[from + 1] + shell.spin * petal[from + 5] * turn
    const breath = 1
      + breathDepth * Math.sin(clock * breathRate - ring * 4.2)
      + level * (0.16 + 0.3 * ring) * (0.62 + 0.38 * Math.sin(clock * 11 + ring * 9))
      + spark * 0.07
    const reach = ring * breath * shell.scale
    out[at] = reach * Math.cos(theta)
    out[at + 1] = reach * Math.sin(theta)
    out[at + 2] = shell.depth * Math.sqrt(Math.max(0, 1 - ring * ring)) * 0.55 * shell.scale + 0.04 * Math.sin(clock * 0.7 + seed)
    out[at + 3] = petal[from + 4] * shell.scale
      * (1 + 0.34 * level + 0.2 * energy * (0.5 + 0.5 * Math.sin(clock * 6 - ring * 9)) + 0.3 * spark * petal[from + 6])
    wheelColor(palette.wheel, theta + shell.hue + clock * 0.05 - 0.17, out, at + 4)
    out[at + 7] = clamp(palette.petal * shell.alpha * (0.84 + 0.16 * Math.sin(seed + clock * 1.3)) * (1 + 0.25 * energy), 0, 1)
    at += STRIDE
  }
  return scene
}

// What a painted frame holds, from its RGBA pixels: how many are lit, how many of those are in
// the orb's box, and how many of the six hue families the orb shows. `box` is in device pixels
// from the top-left; `bottomUp` is true for WebGL's readPixels rows.
export function analyzeFrame(pixels, width, height, box, bottomUp = false) {
  let lit = 0, orb = 0
  const hues = new Uint32Array(6)
  for (let row = 0; row < height; row += 1) {
    const y = bottomUp ? height - 1 - row : row
    for (let x = 0; x < width; x += 1) {
      const at = (row * width + x) * 4
      const alpha = pixels[at + 3]
      if (alpha < 10) continue
      lit += 1
      if (!box || x < box.left || x >= box.right || y < box.top || y >= box.bottom) continue
      orb += 1
      // Un-premultiplying is not needed for a hue: it is a ratio of the channels.
      const red = pixels[at], green = pixels[at + 1], blue = pixels[at + 2]
      const high = Math.max(red, green, blue), low = Math.min(red, green, blue)
      if (alpha < 60 || high - low < high * 0.22) continue
      const span = high - low
      const hue = high === red ? ((green - blue) / span + 6) % 6 : high === green ? (blue - red) / span + 2 : (red - green) / span + 4
      hues[Math.floor(hue) % 6] += 1
    }
  }
  const floor = Math.max(4, orb * 0.004)
  return { lit, orb, hues: [...hues].filter(count => count >= floor).length }
}

const VERTEX = `#version 300 es
layout(location = 0) in vec4 a_point;
layout(location = 1) in vec4 a_color;
uniform mat3 u_rot;
uniform vec2 u_view;
uniform vec2 u_center;
uniform float u_radius;
uniform float u_ratio;
uniform float u_flat;
uniform float u_glow;
out vec4 v_color;
out float v_px;
void main() {
  vec2 screen = a_point.xy;
  float diameter = a_point.w;
  float fade = 1.0;
  if (u_flat < 0.5) {
    vec3 p = u_rot * a_point.xyz;
    float scale = ${FOCAL.toFixed(1)} / (${FOCAL.toFixed(1)} - p.z);
    screen = u_center + u_radius * scale * vec2(p.x, -p.y);
    diameter = a_point.w * u_radius * scale * 2.0;
    fade = 0.5 + 0.5 * smoothstep(-1.4, 1.2, p.z);
  }
  gl_Position = vec4(screen.x / u_view.x * 2.0 - 1.0, 1.0 - screen.y / u_view.y * 2.0, 0.0, 1.0);
  v_px = max(diameter * u_ratio, 1.0);
  gl_PointSize = v_px * u_glow;
  v_color = vec4(a_color.rgb, a_color.a * fade);
}`

const FRAGMENT = `#version 300 es
precision highp float;
in vec4 v_color;
in float v_px;
uniform float u_glow;
uniform float u_crystal;
out vec4 color;
void main() {
  vec2 q = (gl_PointCoord * 2.0 - 1.0) * u_glow;
  float disc = length(q);
  float hex = max(abs(q.x) * 0.866 + abs(q.y) * 0.5, abs(q.y));
  float faceted = u_crystal * step(5.0, v_px);
  float d = mix(disc, hex, faceted);
  float edge = clamp(2.4 / v_px, 0.03, 0.9);
  float core = 1.0 - smoothstep(1.0 - edge, 1.0, d);
  float halo = (1.0 - u_crystal) * 0.4 * exp(-2.2 * disc * disc);
  float nucleus = 1.0 + (1.0 - u_crystal) * 0.38 * (1.0 - smoothstep(0.0, 0.85, disc));
  float facet = mix(1.0, 0.82 + 0.5 * (1.0 - smoothstep(-0.75, 0.55, q.y - q.x * 0.4)), faceted);
  float rim = mix(1.0, 0.72 + 0.28 * (1.0 - smoothstep(0.62, 1.0, d)), faceted);
  float alpha = v_color.a * clamp(core + halo, 0.0, 1.0);
  color = vec4(min(v_color.rgb * nucleus * facet * rim, vec3(1.0)) * alpha, alpha);
}`

// The WebGL2 painter, or null when the browser has no WebGL2 or refuses the shaders.
export function createGLPainter(canvas) {
  let gl = null
  try {
    gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true })
  } catch {
    gl = null
  }
  if (!gl) return null
  const compile = (type, source) => {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null
  }
  const vertex = compile(gl.VERTEX_SHADER, VERTEX)
  const fragment = compile(gl.FRAGMENT_SHADER, FRAGMENT)
  const program = gl.createProgram()
  if (vertex && fragment) {
    gl.attachShader(program, vertex)
    gl.attachShader(program, fragment)
    gl.linkProgram(program)
  }
  if (!vertex || !fragment || !gl.getProgramParameter(program, gl.LINK_STATUS)) return null
  const uniform = Object.fromEntries(['u_rot', 'u_view', 'u_center', 'u_radius', 'u_ratio', 'u_flat', 'u_glow', 'u_crystal']
    .map(name => [name, gl.getUniformLocation(program, name)]))
  const buffer = gl.createBuffer()
  const vao = gl.createVertexArray()
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, STRIDE * 4, 0)
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, STRIDE * 4, 16)
  let capacity = 0

  return {
    kind: 'webgl2',
    lost: () => gl.isContextLost(),
    draw(scene, view) {
      if (gl.isContextLost()) return
      const { palette } = view
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.useProgram(program)
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      if (capacity !== scene.out.length) {
        gl.bufferData(gl.ARRAY_BUFFER, scene.out, gl.DYNAMIC_DRAW)
        capacity = scene.out.length
      } else {
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, scene.out)
      }
      gl.enable(gl.BLEND)
      // Night adds light (a screen blend, so colours stay themselves where points overlap);
      // Day lays crisp facets over the stone, far to near.
      if (palette.blend === 'screen') gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.uniformMatrix3fv(uniform.u_rot, false, scene.rot)
      gl.uniform2f(uniform.u_view, view.width, view.height)
      gl.uniform2f(uniform.u_center, view.orbX, view.orbY)
      gl.uniform1f(uniform.u_radius, view.radius)
      gl.uniform1f(uniform.u_ratio, view.ratio)
      gl.uniform1f(uniform.u_glow, palette.glow)
      gl.uniform1f(uniform.u_crystal, palette.crystal)
      gl.uniform1f(uniform.u_flat, 1)
      gl.drawArrays(gl.POINTS, 0, scene.counts.stars)
      gl.uniform1f(uniform.u_flat, 0)
      gl.drawArrays(gl.POINTS, scene.counts.stars, scene.total - scene.counts.stars)
    },
    // Read straight after a draw, in the same task, so the buffer is still there.
    pixels() {
      const data = new Uint8Array(canvas.width * canvas.height * 4)
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, data)
      return { data, bottomUp: true }
    },
  }
}

const rgba = (out, at, alpha) =>
  `rgba(${Math.round(out[at + 4] * 255)}, ${Math.round(out[at + 5] * 255)}, ${Math.round(out[at + 6] * 255)}, ${clamp(alpha, 0, 1).toFixed(3)})`

// Paints a scene on a 2D context: the same points through the same camera, far to near.
export function paintScene(context, scene, view) {
  const { palette, width, height } = view
  const { out, rot } = scene
  context.clearRect(0, 0, width, height)
  context.globalCompositeOperation = palette.blend
  const spot = {}
  for (let index = 0; index < scene.total; index += 1) {
    const at = index * STRIDE
    let x = out[at], y = out[at + 1], diameter = out[at + 3], alpha = out[at + 7]
    if (index >= scene.counts.stars) {
      project(out[at], out[at + 1], out[at + 2], rot, view.orbX, view.orbY, view.radius, spot)
      x = spot.x
      y = spot.y
      diameter = out[at + 3] * view.radius * spot.scale * 2
      alpha *= spot.fade
    }
    const radius = Math.max(diameter / 2, 0.5)
    context.fillStyle = rgba(out, at, alpha)
    context.beginPath()
    if (palette.crystal && radius >= 2.5) {
      for (let corner = 0; corner < 6; corner += 1) {
        const angle = Math.PI / 6 + corner * Math.PI / 3
        const cornerX = x + Math.cos(angle) * radius * 1.12
        const cornerY = y + Math.sin(angle) * radius * 1.12
        if (corner) context.lineTo(cornerX, cornerY)
        else context.moveTo(cornerX, cornerY)
      }
      context.closePath()
    } else {
      context.arc(x, y, radius, 0, TAU)
    }
    context.fill()
    if (!palette.crystal && radius >= 1.6) {
      // The larger points carry a soft halo, so the orb glows without a blur filter.
      context.fillStyle = rgba(out, at, alpha * 0.16)
      context.beginPath()
      context.arc(x, y, radius * 2.2, 0, TAU)
      context.fill()
    }
  }
  context.globalCompositeOperation = 'source-over'
}

export function create2DPainter(canvas) {
  let context = null
  try {
    context = canvas.getContext('2d')
  } catch {
    context = null
  }
  if (!context) return null
  return {
    kind: 'canvas2d',
    lost: () => false,
    draw(scene, view) {
      context.setTransform(view.ratio, 0, 0, view.ratio, 0, 0)
      paintScene(context, scene, view)
    },
    pixels: () => ({ data: context.getImageData(0, 0, canvas.width, canvas.height).data, bottomUp: false }),
  }
}

const INERT = Object.freeze({ kind: 'none', pulse() {}, setLevel() {}, peek: () => null, sample: () => null, stop() {} })

// Starts the orb on `canvas`. `anchor` is the element the orb stands in (its box is the rosette),
// and `chat` the element whose data-phase and data-voice say what Alex is doing. Returns the
// controller: pulse() for each token, setLevel(fn) for a voice meter, sample() for a browser
// check, stop().
export function mountOrb(canvas, { anchor, chat } = {}) {
  if (!canvas || !anchor || typeof matchMedia !== 'function') return INERT
  let painter = createGLPainter(canvas)
  if (!painter) {
    // A canvas that was asked for WebGL cannot give a 2D context, so the 2D painter gets a copy.
    if (canvas.isConnected && canvas.getContext('webgl2')) {
      const copy = canvas.cloneNode(false)
      canvas.replaceWith(copy)
      canvas = copy
    }
    painter = create2DPainter(canvas)
  }
  if (!painter) return INERT

  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const root = document.documentElement
  const pointer = { x: 0, y: 0 }
  const view = { width: 0, height: 0, ratio: 1, orbX: 0, orbY: 0, radius: 60, palette: PALETTES.night }
  let scene = null, frame = 0, last = 0, onScreen = true, level = null
  let ratioCap = MAX_PIXEL_RATIO, slow = 0, frames = 0

  const goal = () => Math.max(ENERGY[chat?.dataset.phase] ?? 0, VOICE_ENERGY[chat?.dataset.voice] ?? 0)
  const calm = () => (chat?.hasAttribute('data-started') ? 1 : 0)

  function place() {
    const box = canvas.getBoundingClientRect()
    const orb = anchor.getBoundingClientRect()
    view.orbX = orb.left + orb.width / 2 - box.left
    view.orbY = orb.top + orb.height / 2 - box.top
    view.radius = Math.max(orb.width, 24) / 2
    view.palette = PALETTES[root.dataset.theme === 'day' ? 'day' : 'night']
  }

  function advance(dt) {
    if (!scene) return
    place()
    let heard = 0
    try {
      heard = level ? Number(level()) || 0 : 0
    } catch {
      heard = 0
    }
    stepScene(scene, dt, {
      energy: goal(), level: heard, calm: calm(), pointerX: pointer.x, pointerY: pointer.y,
      width: view.width, height: view.height, orbX: view.orbX, orbY: view.orbY, palette: view.palette,
    })
    painter.draw(scene, view)
    frames += 1
  }

  // A still frame: the scene as it stands, at a settled energy, with the clocks where they are.
  function drawStill() {
    if (!scene) return
    scene.energy = goal()
    if (still.matches) scene.calm = calm()
    advance(0)
  }

  function resize() {
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return
    view.ratio = Math.min(devicePixelRatio || 1, ratioCap)
    view.width = box.width
    view.height = box.height
    canvas.width = Math.round(box.width * view.ratio)
    canvas.height = Math.round(box.height * view.ratio)
    const counts = sceneCounts(box.width, box.height, painter.kind)
    if (!scene || scene.counts.stars !== counts.stars) {
      const next = makeScene(counts)
      // A new size keeps the orb where it was in its motion.
      if (scene) for (const key of ['turn', 'clock', 'energy', 'level', 'spark', 'calm', 'yaw', 'pitch']) next[key] = scene[key]
      else next.clock = next.turn = 40
      scene = next
    }
    drawStill()
  }

  function tick(now) {
    frame = 0
    const dt = last ? (now - last) / 1000 : 0
    last = now
    // A machine that cannot hold the frame rate at a sharp pixel ratio gets a softer canvas.
    if (dt > 0.03 && view.ratio > 1) slow += 1
    else if (slow > 0) slow -= 1
    if (slow > 45) {
      slow = 0
      ratioCap = 1
      resize()
    }
    advance(dt)
    schedule()
  }

  function schedule() {
    const running = !still.matches && onScreen && !document.hidden && !painter.lost()
    canvas.dataset.motion = still.matches ? 'still' : running ? 'running' : 'paused'
    if (frame || !running) return
    frame = requestAnimationFrame(tick)
  }

  function pause() {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    last = 0
  }

  const refresh = () => { pause(); drawStill(); schedule() }
  const onPointer = event => {
    pointer.x = clamp((event.clientX / Math.max(innerWidth, 1)) * 2 - 1, -1, 1)
    pointer.y = clamp((event.clientY / Math.max(innerHeight, 1)) * 2 - 1, -1, 1)
    if (still.matches) drawStill()
  }
  const onRelease = event => {
    if (event.type === 'pointerup' && event.pointerType === 'mouse') return
    pointer.x = 0
    pointer.y = 0
  }
  const onLost = event => { event.preventDefault(); pause() }
  const onRestored = () => {
    const fresh = createGLPainter(canvas)
    if (fresh) painter = fresh
    refresh()
  }

  const sizes = new ResizeObserver(resize)
  sizes.observe(canvas)
  const sight = new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting
    if (onScreen) schedule()
    else { pause(); schedule() }
  })
  sight.observe(canvas)
  // The theme, the phase and the voice change the still frame too.
  const themes = new MutationObserver(() => { if (still.matches || document.hidden || !onScreen) drawStill() })
  themes.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
  if (chat) themes.observe(chat, { attributes: true, attributeFilter: ['data-phase', 'data-voice', 'data-started'] })
  addEventListener('pointermove', onPointer, { passive: true })
  addEventListener('pointerdown', onPointer, { passive: true })
  addEventListener('pointerup', onRelease, { passive: true })
  addEventListener('pointercancel', onRelease, { passive: true })
  root.addEventListener('mouseleave', onRelease)
  document.addEventListener('visibilitychange', refresh)
  still.addEventListener('change', refresh)
  canvas.addEventListener('webglcontextlost', onLost)
  canvas.addEventListener('webglcontextrestored', onRestored)
  canvas.dataset.renderer = painter.kind
  resize()
  schedule()

  const api = {
    get kind() { return painter.kind },
    // One token arrived: a spark that fades in a third of a second.
    pulse(amount = 0.35) {
      if (scene) scene.spark = clamp(scene.spark + amount, 0, 1)
    },
    // `fn` returns the voice level now, 0 to 1; null stops listening to it.
    setLevel(fn) {
      level = typeof fn === 'function' ? fn : null
    },
    // The eased state alone, with nothing painted: cheap enough to read every frame.
    peek() {
      if (!scene) return null
      const { energy, level: heard, spark, turn, clock, yaw, pitch } = scene
      return { energy, level: heard, spark, turn, clock, yaw, pitch, frames, ratio: view.ratio }
    },
    // Paints one frame and reports what is in it, for the browser check.
    sample() {
      if (!scene) return null
      advance(0)
      const { data, bottomUp } = painter.pixels()
      const half = view.radius * 1.15 * view.ratio
      const box = {
        left: Math.floor(view.orbX * view.ratio - half), right: Math.ceil(view.orbX * view.ratio + half),
        top: Math.floor(view.orbY * view.ratio - half), bottom: Math.ceil(view.orbY * view.ratio + half),
      }
      return {
        ...analyzeFrame(data, canvas.width, canvas.height, box, bottomUp),
        renderer: painter.kind, points: scene.total, frames,
        ratio: view.ratio, radius: view.radius, orbX: view.orbX, orbY: view.orbY,
        energy: scene.energy, level: scene.level, spark: scene.spark, turn: scene.turn, yaw: scene.yaw, pitch: scene.pitch,
      }
    },
    stop() {
      pause()
      sizes.disconnect()
      sight.disconnect()
      themes.disconnect()
      removeEventListener('pointermove', onPointer)
      removeEventListener('pointerdown', onPointer)
      removeEventListener('pointerup', onRelease)
      removeEventListener('pointercancel', onRelease)
      root.removeEventListener('mouseleave', onRelease)
      document.removeEventListener('visibilitychange', refresh)
      still.removeEventListener('change', refresh)
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onRestored)
    },
  }
  // The canvas carries its controller, so the browser check can sample a frame.
  canvas.alexOrb = api
  return api
}
