import { BODY, CELL, DIRECTIONS, FLOOR, LOOK_ROW, POSES, ROWS, SLEEP, rest, sleepPose, sleepZ } from '../../client/pet-poses.js'
import { isSleepStrip, sheetVersion, validStudioManifest } from '../pets.js'
import { distanceSquared } from './prompts.js'
import { DRAWING_BYTES, refuse } from './references.js'

const { width: CELL_WIDTH, height: CELL_HEIGHT, columns: COLUMNS } = CELL
const SHEET_SIZE = [COLUMNS * CELL_WIDTH, (LOOK_ROW + DIRECTIONS / COLUMNS) * CELL_HEIGHT]
const SLEEP_SIZE = [SLEEP.ms.length * CELL_WIDTH, CELL_HEIGHT]
const CENTER = CELL_WIDTH / 2
const MIN_ALPHA = 8
const BODY_ALPHA = 16
const BORDER = 4
const BORDER_KEY_DISTANCE = 60
const FRINGE_RADIUS = 5
const FILTER_SUPPORT = 2
const CELL_MARGIN = 1 + FILTER_SUPPORT
const MIN_FIT = 0.85
// Minimum overlap for V10 to accept the sleeping pose.
const BLINK = 0.70
// Try the wider fit below this overlap.
const BLINK_FIT = 0.80
const SLEEPER_SHIFTS = Array.from({ length: 17 }, (_, i) => (i % 2 ? -1 : 1) * Math.ceil(i / 2))
const POSES_TOUCH = 'The poses touch each other. Draw the poses again.'
const POSES_MISSING = 'Draw the poses again with one full body in each quarter.'
const POSES_SCALE = 'The poses came out at different sizes.'
const BLINK_REFUSAL = "The sleeping pose doesn't line up for a blink. Draw the poses again."
export const BAD_BACKGROUND = 'The background is not flat. Draw it again.'
const makeImage = (width, height) => ({ width, height, data: Buffer.alloc(width * height * 4) })
const median = values => {
  const sorted = values.toSorted((a, b) => a - b)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}
const clamp = (n, min, max) => Math.min(max, Math.max(min, n))

function borderStats({ width, height, data }) {
  let transparent = 0, ring = 0, transparentRing = 0
  const histogram = Array.from({ length: 3 }, () => new Uint32Array(256))
  let samples = 0
  const add = i => {
    for (let c = 0; c < 3; c++) histogram[c][data[i + c]]++
    samples++
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const clear = data[i + 3] < MIN_ALPHA
      if (clear) transparent++
      if (x < BORDER || x >= width - BORDER || y < BORDER || y >= height - BORDER) {
        ring++
        if (clear) transparentRing++
        else add(i)
      }
    }
  }
  const native = transparentRing >= 0.8 * ring && transparent >= 0.15 * width * height
  // A transparent frame can surround an otherwise opaque field. Inspect its first visible ring.
  for (let inset = BORDER; !native && !samples && inset <= (Math.min(width, height) - 1) / 2; inset++) {
    const right = width - 1 - inset, bottom = height - 1 - inset
    for (let x = inset; x <= right; x++) {
      for (const y of [inset, bottom]) {
        const i = (y * width + x) * 4
        if (data[i + 3] >= MIN_ALPHA) add(i)
      }
    }
    for (let y = inset + 1; y < bottom; y++) {
      for (const x of [inset, right]) {
        const i = (y * width + x) * 4
        if (data[i + 3] >= MIN_ALPHA) add(i)
      }
    }
  }
  const border = samples ? histogram.map(bins => {
    let sum = 0
    let lower
    for (let channel = 0; channel < bins.length; channel++) {
      sum += bins[channel]
      if (sum >= Math.ceil(samples / 2)) lower ??= channel
      if (sum > samples / 2) return (lower + channel) / 2
    }
  }) : undefined
  return { native, border }
}

function nearTransparency({ width, data }, x, y, radius, left, top, right, bottom, connected) {
  for (let ny = Math.max(top, y - radius); ny <= Math.min(bottom, y + radius); ny++) {
    for (let nx = Math.max(left, x - radius); nx <= Math.min(right, x + radius); nx++) {
      const pixel = ny * width + nx
      if (connected ? connected[pixel] : data[pixel * 4 + 3] === 0) return true
    }
  }
  return false
}

const linear = Float64Array.from({ length: 256 }, (_, value) => {
  const x = value / 255
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
})
const srgb = x => Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055))
const centered = values => {
  const mean = (values[0] + values[1] + values[2]) / 3
  return values.map(value => value - mean)
}

function spillColor(data, i, keyChroma) {
  const color = [linear[data[i]], linear[data[i + 1]], linear[data[i + 2]]]
  const maximum = Math.max(...color)
  if (!maximum || (maximum - Math.min(...color)) / maximum < 0.1) return false
  const chroma = centered(color)
  const length = Math.hypot(...chroma) * Math.hypot(...keyChroma)
  return length > 1e-6 && chroma.reduce((sum, component, c) => sum + component * keyChroma[c], 0) >= 0.85 * length
}

// Replace key spill with the neighboring interior color in linear light, from the
// body toward the boundary. An edge with no suitable neighbor is desaturated.
function despill(image, key, softened) {
  const { data, width, height } = image
  const radius = FRINGE_RADIUS
  const keyChroma = centered(key.map(value => linear[value]))
  const pending = softened ?? new Set()
  if (!softened) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const pixel = y * width + x
        const i = pixel * 4
        if (data[i + 3] === 0 || !nearTransparency(image, x, y, radius, 0, 0, width - 1, height - 1)) continue
        if (data[i + 3] < 250 || spillColor(data, i, keyChroma)) pending.add(pixel)
      }
    }
  }
  for (let step = 0; step < 2 * radius + 1 && pending.size; step++) {
    const updates = []
    for (const pixel of pending) {
      const x = pixel % width, y = Math.floor(pixel / width)
      const sums = [0, 0, 0]
      let count = 0
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const neighbor = ny * width + nx
          const i = neighbor * 4
          if (!data[i + 3] || pending.has(neighbor)) continue
          for (let c = 0; c < 3; c++) sums[c] += linear[data[i + c]]
          count++
        }
      }
      if (count) updates.push([pixel, sums.map(sum => srgb(sum / count))])
    }
    if (!updates.length) break
    for (const [pixel, color] of updates) {
      data.set(color, pixel * 4)
      pending.delete(pixel)
    }
  }
  for (const pixel of pending) {
    const i = pixel * 4
    const gray = srgb((linear[data[i]] + linear[data[i + 1]] + linear[data[i + 2]]) / 3)
    data.fill(gray, i, i + 3)
  }
}

function connectedMatte(image, key) {
  const { width, height, data } = image
  const connected = new Uint8Array(width * height)
  const queue = new Uint32Array(connected.length)
  const cutoff = BORDER_KEY_DISTANCE ** 2
  let size = 0
  const colorDistance = i => distanceSquared(data[i], data[i + 1], data[i + 2], key)
  const visit = pixel => {
    const i = pixel * 4
    if (connected[pixel] || (data[i + 3] >= MIN_ALPHA && colorDistance(i) > cutoff)) return
    connected[pixel] = 1
    queue[size++] = pixel
    data.fill(0, i, i + 4)
  }
  for (let x = 0; x < width; x++) {
    visit(x)
    visit((height - 1) * width + x)
  }
  for (let y = 1; y < height - 1; y++) {
    visit(y * width)
    visit(y * width + width - 1)
  }
  for (let head = 0; head < size; head++) {
    const pixel = queue[head], x = pixel % width
    if (x > 0) visit(pixel - 1)
    if (x < width - 1) visit(pixel + 1)
    if (pixel >= width) visit(pixel - width)
    if (pixel < connected.length - width) visit(pixel + width)
  }

  // Apply the soft transition at the cleared boundary, preserving enclosed key colors.
  const softened = new Set()
  for (let pixel = 0; pixel < connected.length; pixel++) {
    const i = pixel * 4
    if (data[i + 3] >= MIN_ALPHA) {
      const distance = colorDistance(i)
      if (distance > cutoff && distance < 110 ** 2 && nearTransparency(image, pixel % width,
        Math.floor(pixel / width), FRINGE_RADIUS, 0, 0, width - 1, height - 1, connected)) {
        data[i + 3] = Math.round(data[i + 3] * (Math.sqrt(distance) - BORDER_KEY_DISTANCE) / (110 - BORDER_KEY_DISTANCE))
        if (data[i + 3] >= MIN_ALPHA) softened.add(pixel)
      }
    }
    if (data[i + 3] < MIN_ALPHA) data.fill(0, i, i + 4)
  }
  despill(image, key, softened)
}

export function matteImage(image, key) {
  const { native, border } = borderStats(image)
  if (!native && (!key || !border || distanceSquared(...border, key.rgb) > BORDER_KEY_DISTANCE ** 2)) throw refuse(BAD_BACKGROUND)
  const data = Buffer.from(image.data)
  const result = { width: image.width, height: image.height, data, mode: native ? 'native-alpha' : 'chroma', key: native ? undefined : key }
  if (!native && key.borderConnected === true) {
    connectedMatte(result, key.rgb)
    return result
  }
  for (let i = 0; i < data.length; i += 4) {
    if (!native) {
      const distance = Math.sqrt(distanceSquared(data[i], data[i + 1], data[i + 2], key.rgb))
      data[i + 3] = Math.round(data[i + 3] * clamp((distance - 40) / 70, 0, 1))
    }
    if (data[i + 3] < MIN_ALPHA) data.fill(0, i, i + 4)
  }
  if (!native) despill(result, key.rgb)
  return result
}

function components({ width, height, data }) {
  const pixels = width * height
  const queue = new Uint32Array(pixels)
  const labels = new Uint32Array(pixels)
  const bodies = []
  const midX = width / 2, midY = height / 2
  let id = 0
  for (let i = 0; i < pixels; i++) {
    if (labels[i] || data[i * 4 + 3] <= BODY_ALPHA) continue
    labels[i] = ++id
    queue[0] = i
    let head = 0, size = 1
    let left = width, top = height, right = 0, bottom = 0, sumX = 0, sumY = 0
    const quarters = [0, 0, 0, 0]
    while (head < size) {
      const p = queue[head++]
      const x = p % width, y = (p - x) / width
      if (x < left) left = x
      if (x > right) right = x
      if (y < top) top = y
      if (y > bottom) bottom = y
      sumX += x
      sumY += y
      quarters[Number(x >= midX) + 2 * Number(y >= midY)]++
      if (x > 0 && !labels[p - 1] && data[(p - 1) * 4 + 3] > BODY_ALPHA) {
        labels[p - 1] = id
        queue[size++] = p - 1
      }
      if (x < width - 1 && !labels[p + 1] && data[(p + 1) * 4 + 3] > BODY_ALPHA) {
        labels[p + 1] = id
        queue[size++] = p + 1
      }
      if (y > 0 && !labels[p - width] && data[(p - width) * 4 + 3] > BODY_ALPHA) {
        labels[p - width] = id
        queue[size++] = p - width
      }
      if (y < height - 1 && !labels[p + width] && data[(p + width) * 4 + 3] > BODY_ALPHA) {
        labels[p + width] = id
        queue[size++] = p + width
      }
    }
    if (size >= 12) {
      const quarter = Number(sumX >= size * midX) + 2 * Number(sumY >= size * midY)
      bodies.push({ id, size, left, top, right, bottom, quarter, quarters })
    }
  }
  return { labels, bodies: bodies.sort((a, b) => b.size - a.size) }
}

function spanning(body, axis) {
  const first = axis === 'x' ? body.quarters[0] + body.quarters[2] : body.quarters[0] + body.quarters[1]
  return Math.min(first, body.size - first) >= 0.1 * body.size
}

function findSeam({ width, height }, { labels, bodies }, body, axis) {
  const vertical = axis === 'x'
  const side = vertical ? width : height
  const extent = median(bodies.slice(0, 4).map(part => vertical ? part.bottom - part.top + 1 : part.right - part.left + 1))
  const sections = new Uint32Array(side)
  for (let y = body.top; y <= body.bottom; y++) {
    for (let x = body.left; x <= body.right; x++) {
      if (labels[y * width + x] === body.id) sections[vertical ? x : y]++
    }
  }
  const maxNeck = Math.min(4, Math.floor(extent * 0.03))
  let sum = 0
  let best
  for (let i = 0; i < side; i++) {
    const mass = sections[i]
    if (i >= Math.ceil(side * 0.35) && i <= Math.floor(side * 0.65) &&
        mass <= maxNeck && Math.min(sum, body.size - sum - mass) >= 0.1 * body.size) {
      const score = mass * side + Math.abs(i - side / 2)
      if (!best || score < best.score) best = { at: i, score }
    }
    sum += mass
  }
  if (!best) return undefined
  let left = best.at, right = best.at
  while (left > side * 0.35 && sections[left - 1] <= maxNeck) left--
  while (right < side * 0.65 && sections[right + 1] <= maxNeck) right++
  return { left, right, vertical }
}

function removeSeam(image, labels, body, seam) {
  for (let y = body.top; y <= body.bottom; y++) {
    for (let x = body.left; x <= body.right; x++) {
      const axis = seam.vertical ? x : y
      const p = y * image.width + x
      if (axis >= seam.left && axis <= seam.right && labels[p] === body.id) image.data.fill(0, p * 4, p * 4 + 4)
    }
  }
}

const gap = (a, b) => Math.hypot(Math.max(a.left - b.right - 1, b.left - a.right - 1, 0),
  Math.max(a.top - b.bottom - 1, b.top - a.bottom - 1, 0))

function neighbors(image, labels, keep, x, y) {
  for (let ny = Math.max(0, y - 1); ny <= Math.min(image.height - 1, y + 1); ny++) {
    for (let nx = Math.max(0, x - 1); nx <= Math.min(image.width - 1, x + 1); nx++) {
      if (keep.has(labels[ny * image.width + nx])) return true
    }
  }
  return false
}

function cropPose(image, labels, [body, ...pieces]) {
  const parts = [body, ...pieces]
  const keep = new Set(parts.map(part => part.id))
  const left = Math.min(...parts.map(part => part.left)) - 2, top = Math.min(...parts.map(part => part.top)) - 2
  const right = Math.max(...parts.map(part => part.right)) + 2, bottom = Math.max(...parts.map(part => part.bottom)) + 2
  const crop = makeImage(right - left + 1, bottom - top + 1)
  const bodyHeight = body.bottom - body.top + 1
  const coreRows = []
  let lowerX = 0, lowerPixels = 0
  for (let y = Math.max(top, 0); y <= Math.min(bottom, image.height - 1); y++) {
    let rowLeft = Infinity, rowRight = -1
    for (let x = Math.max(left, 0); x <= Math.min(right, image.width - 1); x++) {
      const p = y * image.width + x
      const id = labels[p]
      if (id === body.id) {
        rowLeft = Math.min(rowLeft, x)
        rowRight = x
        if (y >= body.bottom - (bodyHeight - 1) * 0.28) {
          lowerPixels++
          lowerX += x + 0.5
        }
      }
      const i = p * 4
      if (keep.has(id) || (image.data[i + 3] && !id && neighbors(image, labels, keep, x, y))) {
        crop.data.set(image.data.subarray(i, i + 4), ((y - top) * crop.width + x - left) * 4)
      }
    }
    const fraction = (y - body.top + 0.5) / bodyHeight
    if (fraction >= 0.35 && fraction <= 0.75 && rowRight >= 0) coreRows.push(rowRight - rowLeft + 1)
  }
  return {
    ...crop, mode: image.mode, key: image.key, bodyHeight, bodyArea: body.size,
    coreWidth: coreRows.length ? median(coreRows) : body.right - body.left + 1,
    anchorX: lowerX / lowerPixels - left, anchorY: body.bottom + 1.5 - top,
  }
}

function partsOf(bodies, mains, maxGap) {
  const largest = bodies[0].size
  const groups = mains.map(body => [body])
  for (const piece of bodies) {
    if (mains.includes(piece) || piece.size < Math.max(12, 0.002 * largest)) continue
    const ranked = mains.map((body, i) => ({ body, i, distance: gap(piece, body) })).sort((a, b) => a.distance - b.distance)
    const [first, second] = ranked
    if (first.distance > maxGap) continue
    if (second && second.distance <= maxGap && piece.size >= 0.15 * first.body.size &&
        (second.distance === 0 || second.distance - first.distance < 0.1 * second.distance)) throw refuse(POSES_TOUCH)
    groups[first.i].push(piece)
  }
  return groups
}

export function extractPose(image) {
  const { labels, bodies } = components(image)
  if (!bodies.length) throw refuse('The concept needs a clear full-body pose. Draw it again.')
  return cropPose(image, labels, partsOf(bodies, [bodies[0]], 0.08 * Math.max(image.width, image.height))[0])
}

export function splitSheet(matte) {
  const image = { ...matte, data: Buffer.from(matte.data) }
  let found = components(image)
  for (let cut = 0; cut < 3; cut++) {
    const largest = found.bodies[0]?.size ?? 0
    const crossing = found.bodies.find(body => body.size >= 0.15 * largest && (spanning(body, 'x') || spanning(body, 'y')))
    if (!crossing) break
    const seam = ['x', 'y'].filter(axis => spanning(crossing, axis)).map(axis => findSeam(image, found, crossing, axis)).find(Boolean)
    if (!seam) throw refuse(POSES_TOUCH)
    removeSeam(image, found.labels, crossing, seam)
    found = components(image)
  }
  const { labels, bodies } = found
  if (!bodies.length) throw refuse(POSES_MISSING)
  const mains = []
  for (let quarter = 0; quarter < 4; quarter++) {
    const [main, secondary] = bodies.filter(body => body.quarter === quarter)
    if (!main || main.size < 0.15 * bodies[0].size || secondary?.size >= 0.5 * main.size) throw refuse(POSES_MISSING)
    if (spanning(main, 'x') || spanning(main, 'y')) throw refuse(POSES_TOUCH)
    mains.push(main)
  }
  return partsOf(bodies, mains, 0.08 * Math.max(image.width, image.height)).map(parts => cropPose(image, labels, parts))
}

const RASTER_LOOK = Object.freeze({ shear: 0.05, dx: 2, sy: 0.06, sx: 0.02 })
const look = direction => {
  const angle = direction * 2 * Math.PI / DIRECTIONS
  const gx = Math.sin(angle), gy = -Math.cos(angle)
  return { ...rest, dx: RASTER_LOOK.dx * gx, sx: 1 + RASTER_LOOK.sx * Math.abs(gx), sy: 1 - RASTER_LOOK.sy * gy,
    shear: -RASTER_LOOK.shear * gx }
}

function atlasFrames() {
  const entries = Object.entries(ROWS).flatMap(([name, { row, ms }]) => ms.map((_, col) => {
    const part = name === 'idle' && col === 3 ? 'asleep'
      : name === 'jumping' && col > 0 && col < 4 ? 'jumping'
      : name === 'waving' || name === 'failed' ? name : 'base'
    return { row, col, part, motion: POSES[name](col) }
  }))
  for (let d = 0; d < DIRECTIONS; d++) {
    entries.push({ row: LOOK_ROW + Math.floor(d / COLUMNS), col: d % COLUMNS, part: 'base', motion: look(d) })
  }
  return entries
}

const SHEET_FRAMES = atlasFrames()
const SLEEP_FRAMES = SLEEP.ms.map((_, col) => ({ row: 0, col, part: 'asleep', motion: sleepPose(col), glyph: sleepZ(col) }))

function matrix(pose, motion, factor) {
  const scale = pose.scale * factor
  const angle = motion.rot * Math.PI / 180
  const cos = Math.cos(angle), sin = Math.sin(angle)
  const a = scale * cos * motion.sx, b = scale * sin * motion.sx
  const c = scale * ((motion.shear ?? 0) - sin * motion.sy), d = scale * cos * motion.sy
  return [a, b, c, d, CENTER + motion.dx - a * pose.anchorX - c * pose.anchorY,
    FLOOR + motion.dy - b * pose.anchorX - d * pose.anchorY]
}

function cropExtent(pose, [a, b, c, d, e, f]) {
  const corners = [[0, 0], [pose.width, 0], [0, pose.height], [pose.width, pose.height]]
  const xs = corners.map(([x, y]) => a * x + c * y + e)
  const ys = corners.map(([x, y]) => b * x + d * y + f)
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) }
}

function alphaRows({ width, height, data }) {
  const rows = []
  for (let y = 0; y < height; y++) {
    const start = y * width * 4 + 3
    let left = 0, right = width - 1
    while (left < width && !data[start + left * 4]) left++
    if (left === width) continue
    while (!data[start + right * 4]) right--
    rows.push([left + 0.5, right + 0.5, y + 0.5])
  }
  return rows
}

function drawnExtent(rows, [a, b, c, d, e, f]) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  // Along a source row, the two outermost alpha samples give both affine extrema.
  for (const [x0, x1, y] of rows) {
    const xOffset = c * y + e, yOffset = d * y + f
    left = Math.min(left, a * x0 + xOffset, a * x1 + xOffset)
    right = Math.max(right, a * x0 + xOffset, a * x1 + xOffset)
    top = Math.min(top, b * x0 + yOffset, b * x1 + yOffset)
    bottom = Math.max(bottom, b * x0 + yOffset, b * x1 + yOffset)
  }
  // Project each half-pixel footprint. Under strong magnification, also include any
  // bilinear reach beyond the 2 px of output space already reserved for filtering.
  const reachX = Math.abs(a) + Math.abs(c), reachY = Math.abs(b) + Math.abs(d)
  const padX = Math.max(reachX / 2, reachX - FILTER_SUPPORT)
  const padY = Math.max(reachY / 2, reachY - FILTER_SUPPORT)
  return { left: left - padX, right: right + padX, top: top - padY, bottom: bottom + padY }
}

function fit(poses) {
  const rows = Object.fromEntries(Object.entries(poses).map(([part, pose]) => [part, alphaRows(pose)]))
  const rightLimit = CELL_WIDTH - CELL_MARGIN, bottomLimit = CELL_HEIGHT - CELL_MARGIN
  const failedBottoms = new Map()
  let factor = 1
  for (const frame of [...SHEET_FRAMES, ...SLEEP_FRAMES]) {
    const { part, motion } = frame
    const { left, top, right, bottom } = drawnExtent(rows[part], matrix(poses[part], motion, 1))
    const x = CENTER + motion.dx, y = FLOOR + motion.dy
    if (left < CELL_MARGIN) factor = Math.min(factor, (x - CELL_MARGIN) / (x - left))
    if (right > rightLimit) factor = Math.min(factor, (rightLimit - x) / (right - x))
    if (top < CELL_MARGIN) factor = Math.min(factor, (y - CELL_MARGIN) / (y - top))
    // The failed pose can give up some of its downward travel to keep its tilt and the shared scale.
    const lowestOffset = bottom - y
    const minY = part === 'failed' ? FLOOR : y
    if (minY + lowestOffset > bottomLimit) factor = Math.min(factor, (bottomLimit - minY) / lowestOffset)
    if (part === 'failed') {
      // Moving the foot anchor up must still leave room for the entire silhouette above it.
      factor = Math.min(factor, (bottomLimit - CELL_MARGIN) / (bottom - top))
      failedBottoms.set(frame, lowestOffset)
    }
  }
  if (factor < MIN_FIT) throw refuse('The poses are too large to fit together. Draw the poses again.')
  const sheetFrames = SHEET_FRAMES.map(frame => {
    const lowestOffset = failedBottoms.get(frame)
    if (lowestOffset === undefined) return frame
    const dy = Math.min(frame.motion.dy, bottomLimit - FLOOR - factor * lowestOffset)
    return { ...frame, motion: { ...frame.motion, dy } }
  })
  return { factor, sheetFrames }
}

// The side of a square holding the main body's pixels. Raising an arm can shrink
// the middle-band width without changing the body's size (#2431).
const sizeOf = pose => Math.sqrt(pose.bodyArea)

export function registerPoses(base, [waving, jumping, failed, asleep]) {
  const baseScale = BODY / base.bodyHeight
  const ratios = [waving, jumping, asleep].map(pose => sizeOf(base) / sizeOf(pose))
  const ratio = median(ratios)
  if ([...ratios, sizeOf(base) / sizeOf(failed)].some(value => Math.abs(value / ratio - 1) > 0.25)) {
    throw refuse(POSES_SCALE)
  }
  const scale = baseScale * ratio
  return { base: { ...base, scale: baseScale }, waving: { ...waving, scale }, jumping: { ...jumping, scale },
    failed: { ...failed, scale },
    asleep: { ...asleep, scale: BODY / asleep.bodyHeight, shared: scale, area: baseScale * ratios[2] } }
}

export function resample(source, width, height, transform) {
  const [a, b, c, d, e, f] = transform
  const determinant = a * d - b * c
  const inverse = [d / determinant, -b / determinant, -c / determinant, a / determinant]
  const [ix, iy, jx, jy] = inverse
  const { width: sw, height: sh, data } = source
  const output = makeImage(width, height)
  const { left, right, top, bottom } = cropExtent(source, transform)
  const x0 = Math.max(0, Math.floor(left)), x1 = Math.min(width, Math.ceil(right))
  const y0 = Math.max(0, Math.floor(top)), y1 = Math.min(height, Math.ceil(bottom))
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      let red = 0, green = 0, blue = 0, alpha = 0
      for (let j = 0; j < 4; j++) {
        const yd = y + (j + 0.5) / 4 - f
        for (let i = 0; i < 4; i++) {
          const xd = x + (i + 0.5) / 4 - e
          const sx = ix * xd + jx * yd, sy = iy * xd + jy * yd
          if (sx < 0 || sy < 0 || sx >= sw || sy >= sh) continue
          const px = clamp(sx - 0.5, 0, sw - 1), py = clamp(sy - 0.5, 0, sh - 1)
          const left = Math.floor(px), top = Math.floor(py)
          const fx = px - left, fy = py - top
          for (let dy = 0; dy <= 1; dy++) {
            const row = Math.min(sh - 1, top + dy) * sw
            for (let dx = 0; dx <= 1; dx++) {
              const at = (row + Math.min(sw - 1, left + dx)) * 4
              const weight = data[at + 3] * (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy)
              alpha += weight
              red += weight * data[at]
              green += weight * data[at + 1]
              blue += weight * data[at + 2]
            }
          }
        }
      }
      const a8 = Math.round(alpha / 16)
      if (a8 < MIN_ALPHA) continue
      const at = (y * width + x) * 4
      output.data[at] = Math.round(red / alpha)
      output.data[at + 1] = Math.round(green / alpha)
      output.data[at + 2] = Math.round(blue / alpha)
      output.data[at + 3] = a8
    }
  }
  return output
}

function polygonContains(polygon, x, y) {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i], [xj, yj] = polygon[j]
    if ((yi > y) !== (yj > y) && x < xi + (xj - xi) * (y - yi) / (yj - yi)) inside = !inside
  }
  return inside
}

function drawZ(image, glyph, pose, motion, factor) {
  const { size, fill } = glyph
  const heightRatio = pose.bodyHeight * pose.scale * factor * motion.sy / BODY
  const anchorY = FLOOR + motion.dy
  const glyphHeight = size * 0.71
  const x = clamp(Math.round(CENTER + (glyph.x - CENTER) * heightRatio), 1, image.width - size - 1)
  const y = clamp(anchorY + (glyph.y - anchorY) * heightRatio, Math.ceil(glyphHeight) + 1, image.height - 1)
  const [r, g, b, opacity] = fill.match(/[\d.]+/g).map(Number)
  const polygon = [[0, 0], [0.65, 0], [0.65, 0.14], [0.20, 0.55], [0.65, 0.55],
    [0.65, 0.71], [0, 0.71], [0, 0.57], [0.45, 0.16], [0, 0.16]]
  const mask = new Uint8Array(image.width * image.height)
  for (let py = Math.floor(y - glyphHeight); py < y; py++) {
    for (let px = x; px < x + size; px++) {
      let covered = 0
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          if (polygonContains(polygon, (px + (sx + 0.5) / 4 - x) / size, (py + (sy + 0.5) / 4 - y) / size + 0.71)) covered++
        }
      }
      const over = opacity * covered / 16
      if (!over) continue
      const p = py * image.width + px, i = p * 4
      mask[p] = 1
      const under = (1 - over) * image.data[i + 3] / 255
      const alpha = over + under
      image.data[i] = Math.round((r * over + image.data[i] * under) / alpha)
      image.data[i + 1] = Math.round((g * over + image.data[i + 1] * under) / alpha)
      image.data[i + 2] = Math.round((b * over + image.data[i + 2] * under) / alpha)
      image.data[i + 3] = Math.round(255 * alpha)
    }
  }
  return mask
}

function pasteCell(atlas, cell, row, col) {
  for (let y = 0; y < CELL_HEIGHT; y++) {
    const start = y * CELL_WIDTH * 4
    atlas.data.set(cell.data.subarray(start, start + CELL_WIDTH * 4),
      ((row * CELL_HEIGHT + y) * atlas.width + col * CELL_WIDTH) * 4)
  }
}

function render(pose, motion, factor) {
  return resample(pose, CELL_WIDTH, CELL_HEIGHT, matrix(pose, motion, factor))
}

function placeFrames(target, frames, poses, factor) {
  return frames.map(({ row, col, part, motion, glyph }) => {
    const pose = poses[part]
    const image = render(pose, motion, factor)
    const mask = glyph ? drawZ(image, glyph, pose, motion, factor) : undefined
    pasteCell(target, image, row, col)
    return { row, col, image, mask, mode: pose.mode, key: pose.key }
  })
}

// `shift` slides b that many whole pixels to the right before comparing.
function silhouetteIoU(a, b, shift = 0) {
  const { width } = a
  let both = 0, either = 0
  for (let pixel = 0; pixel < a.data.length / 4; pixel++) {
    const from = pixel % width - shift
    const aa = a.data[pixel * 4 + 3] > BODY_ALPHA
    const ab = from >= 0 && from < width && b.data[(pixel - shift) * 4 + 3] > BODY_ALPHA
    if (aa || ab) either++
    if (aa && ab) both++
  }
  return either ? both / either : 0
}

export function composeFrames(base, sheet, { baseKey, sheetKey, onPhase = () => {} } = {}) {
  onPhase('cutting-out')
  const poses = registerPoses(extractPose(matteImage(base, baseKey)), splitSheet(matteImage(sheet, sheetKey)))
  // A nightcap or a mark joined to the body can make the sleeper's height misleading.
  const resting = render(poses.base, rest, 1)
  const { asleep } = poses
  const shared = { ...asleep, scale: asleep.shared }
  let overlap = silhouetteIoU(resting, render(asleep, rest, 1))
  const sharedOverlap = silhouetteIoU(resting, render(shared, rest, 1))
  if (sharedOverlap > overlap) {
    poses.asleep = shared
    overlap = sharedOverlap
  }
  // Still short of a blink. A quarter drawn at another size with a tuft or drooping ears misleads both
  // rulers: try the sleeper's own body area. A tail or a turned foot moves the feet centre it stands on:
  // slide it sideways. Keep what covers the resting pose best (#2431).
  if (overlap < BLINK_FIT) {
    for (const scale of [asleep.scale, asleep.shared, asleep.area]) {
      const cell = render({ ...asleep, scale }, rest, 1)
      for (const shift of SLEEPER_SHIFTS) {
        const moved = silhouetteIoU(resting, cell, shift)
        if (moved > overlap) {
          overlap = moved
          poses.asleep = { ...asleep, scale, anchorX: asleep.anchorX - shift / scale }
        }
      }
    }
  }
  const { factor, sheetFrames: fittedSheetFrames } = fit(poses)
  onPhase('animating')
  const atlas = makeImage(...SHEET_SIZE), sleep = makeImage(...SLEEP_SIZE)
  const blink = silhouetteIoU(render(poses.base, rest, factor), render(poses.asleep, rest, factor))
  const sheetFrames = placeFrames(atlas, fittedSheetFrames, poses, factor)
  const sleepFrames = placeFrames(sleep, SLEEP_FRAMES, poses, factor)
  const sleepBodyPixels = sleepFrames.map(frame => inspectCell(sleep, frame.row, frame.col, frame).body)
  return { sheet: atlas, sleep, sheetFrames, sleepFrames, sleepBodyPixels, blink }
}

function inspectCell(image, row, col, frame) {
  const top = row * CELL_HEIGHT, left = col * CELL_WIDTH
  const right = left + CELL_WIDTH - 1, bottom = top + CELL_HEIGHT - 1
  const key = frame?.key?.rgb
  let visible = 0, body = 0, any = 0, edge = 0, leak = 0
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      const i = (y * image.width + x) * 4
      const alpha = image.data[i + 3]
      if (!alpha) continue
      any++
      if (alpha > BODY_ALPHA) {
        visible++
        if (!frame?.mask?.[(y - top) * CELL_WIDTH + x - left]) body++
      }
      if (x === left || x === right || y === top || y === bottom) edge++
      else if (key && alpha >= BODY_ALPHA) {
        const distance = distanceSquared(image.data[i], image.data[i + 1], image.data[i + 2], key)
        if (alpha > BODY_ALPHA && distance <= 36 ** 2) leak++
        if (distance <= 96 ** 2 && nearTransparency(image, x, y, 2, left, top, right, bottom)) edge++
      }
    }
  }
  return { visible, body, any, edge, leak }
}

function inspectAtlas(image, frames) {
  const byCell = new Map(frames.map(frame => [frame.row * COLUMNS + frame.col, frame]))
  const columns = image.width / CELL_WIDTH, rows = image.height / CELL_HEIGHT
  const results = []
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const frame = byCell.get(row * COLUMNS + col)
      results.push({ used: !!frame, ...inspectCell(image, row, col, frame) })
    }
  }
  return results
}

function cleanTransparent({ data }) {
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3] && (data[i] || data[i + 1] || data[i + 2])) return false
  }
  return true
}

const sized = (image, [w, h]) => image?.width === w && image?.height === h && image.data?.length === w * h * 4
function samePixels(a, b) {
  if (!sized(b, [a.width, a.height])) return false
  const { buffer, byteOffset, byteLength } = b.data
  return Buffer.compare(a.data, Buffer.from(buffer, byteOffset, byteLength)) === 0
}
const reportLine = (id, ok, text) => ({ id, ok, text })

export function validateComposition(frames, { sheetBytes, sleepBytes, decodedSheet, decodedSleep, manifest, petId }) {
  const { sheet, sleep } = frames
  const sizes = sized(sheet, SHEET_SIZE) && sized(sleep, SLEEP_SIZE)
  const atlasRows = sizes ? inspectAtlas(sheet, frames.sheetFrames) : []
  const sleepRows = sizes ? inspectAtlas(sleep, frames.sleepFrames) : []
  const used = [...atlasRows, ...sleepRows].filter(row => row.used)
  const edgePixels = used.reduce((sum, row) => sum + row.edge, 0)
  const limit = 0.95 * CELL_WIDTH * CELL_HEIGHT
  return [
    reportLine('V1', sizes, 'Atlas and sleep strip dimensions'),
    reportLine('V2', sizes && atlasRows.filter(row => row.used).length === 73 &&
      atlasRows.every(row => row.used ? row.visible >= 50 : row.any === 0), 'Used and unused atlas cells'),
    reportLine('V3', cleanTransparent(sheet) && cleanTransparent(sleep), 'Transparent pixels have no color residue'),
    { ...reportLine('V4', sizes && edgePixels === 0, 'Clear cell borders and no colored fringe'), edgePixels },
    reportLine('V5', sizes && used.every(row => row.any <= limit && row.leak <= 400), 'Transparent backgrounds without interior leaks'),
    reportLine('V6', sheetBytes?.length <= DRAWING_BYTES && sleepBytes?.length <= DRAWING_BYTES &&
      sheetVersion(sheetBytes) === 2 && isSleepStrip(sleepBytes), 'WebP format and file size'),
    reportLine('V7', samePixels(sheet, decodedSheet) && samePixels(sleep, decodedSleep), 'Lossless WebP round trip'),
    ...(manifest !== undefined ? [reportLine('V8', validStudioManifest(manifest, petId), 'Pet manifest')] : []),
    reportLine('V9', sizes && sleepRows.length === SLEEP_FRAMES.length && sleepRows.every(row => row.body >= 50), 'Six sleep frames with a visible pet'),
    reportLine('V10', frames.blink >= BLINK, 'Sleep and resting poses line up for the blink'),
  ]
}

export function assertComposition(report) {
  if (report.find(check => check.id === 'V10')?.ok === false) throw refuse(BLINK_REFUSAL)
  if (report.some(check => !check.ok)) throw refuse('The pet did not pass the image checks. Draw the poses again.')
}
