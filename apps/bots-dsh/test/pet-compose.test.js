import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PNG } from 'pngjs'
import { BODY, FLOOR, POSES, ROWS } from '../src/client/pet-poses.js'
import { character, driftingChroma, nearKeyDetail, side } from './fixtures/drifting-chroma.js'

async function optionalModule(path) {
  const url = new URL(path, import.meta.url)
  return import(url).catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === url.href) return {}
    throw error
  })
}

const compose = await optionalModule('../src/host/pet-studio/compose.js')
const prompts = await optionalModule('../src/host/pet-studio/prompts.js')
const studio = await optionalModule('../src/host/pet-studio/studio.js')
const width = 192
const height = 208
const magenta = { name: 'magenta', hex: '#FF00FF', rgb: [255, 0, 255] }
const ink = [48, 35, 25, 255]
const clear = [0, 0, 0, 0]
const rgba = (w, h) => ({ width: w, height: h, data: Buffer.alloc(w * h * 4) })

function rectangle(image, x, y, w, h, color = ink) {
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) image.data.set(color, (row * image.width + col) * 4)
  }
}

function ellipse(image, cx, cy, rx, ry) {
  for (let y = cy - ry; y < cy + ry; y++) {
    const halfWidth = rx * Math.sqrt(1 - ((y + 0.5 - cy) / ry) ** 2)
    const left = Math.ceil(cx - halfWidth - 0.5)
    const right = Math.ceil(cx + halfWidth - 0.5)
    rectangle(image, left, y, right - left, 1)
  }
}

function drawings() {
  const base = rgba(200, 200)
  const poses = rgba(400, 400)
  const pose = (image, x, y, asleep = false, extraWidth = 0) => {
    rectangle(image, x + 81 - extraWidth, y + 35, 38 + 2 * extraWidth, 125)
    rectangle(image, x + 69, y + 41, 21, 37)
    rectangle(image, x + 95, y + 159, 13, 8)
    rectangle(image, x + 102, y + 62, 9, 3, asleep ? [219, 177, 98, 255] : [250, 230, 174, 255])
  }
  pose(base, 0, 0)
  pose(poses, 0, 0)
  rectangle(poses, 117, 83, 34, 13)
  pose(poses, 200, 0)
  rectangle(poses, 272, 83, 13, 13)
  pose(poses, 0, 200, false, 2)
  pose(poses, 200, 200, true)
  return { base, poses }
}

function cell(image, row, col) {
  const tile = rgba(width, height)
  for (let y = 0; y < height; y++) {
    const start = ((row * height + y) * image.width + col * width) * 4
    tile.data.set(image.data.subarray(start, start + width * 4), y * width * 4)
  }
  return tile
}

function bounds(image) {
  let left = image.width, right = -1, top = image.height, bottom = -1
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      if (image.data[(y * image.width + x) * 4 + 3] <= 16) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
    }
  }
  return { left, right, top, bottom }
}

function masksIoU(a, b) {
  let same = 0, either = 0
  for (let i = 3; i < a.data.length; i += 4) {
    const left = a.data[i] > 16
    const right = b.data[i] > 16
    same += Number(left && right)
    either += Number(left || right)
  }
  return same / either
}

function refusalOf(call) {
  try { call() } catch (error) { return error.message }
  return undefined
}

test('the chroma key avoids colors in art and in the English, Portuguese and Chinese description', () => {
  assert.equal(prompts.chooseChroma?.('a fox')?.hex, '#FF00FF')
  for (const description of ['a magenta fox', 'uma raposa magenta', '洋红色狐狸', '#f0f', '#FF16EE']) {
    assert.notEqual(prompts.chooseChroma(description).name, 'magenta', description)
  }
  const art = rgba(16, 16)
  rectangle(art, 0, 0, 16, 16, magenta.rgb.concat(255))
  assert.notEqual(prompts.chooseChroma('a fox', art).name, 'magenta')
  assert.deepEqual(prompts.CHROMA_KEYS.map(key => key.name), ['magenta', 'cyan', 'yellow', 'blue', 'orange', 'green'])
})

test('native alpha requires a clear 4-pixel border and at least 15% transparency', () => {
  const art = rgba(200, 200)
  rectangle(art, 4, 4, 192, 192, [...magenta.rgb, 255])
  assert.equal(compose.matteImage?.(art, magenta)?.mode, 'chroma')
  const open = rgba(40, 40)
  rectangle(open, 10, 10, 20, 20)
  assert.equal(compose.matteImage(open, magenta).mode, 'native-alpha')
  const blockedBorder = rgba(40, 40)
  rectangle(blockedBorder, 0, 0, 40, 4)
  rectangle(blockedBorder, 0, 36, 40, 4)
  assert.match(refusalOf(() => compose.matteImage(blockedBorder, magenta)), /background is not flat/i)
})

test('chroma despill removes edge contamination and clears transparent RGB', () => {
  const art = rgba(64, 64)
  rectangle(art, 0, 0, 64, 64, [...magenta.rgb, 255])
  rectangle(art, 14, 14, 36, 36, [197, 45, 197, 255])
  rectangle(art, 15, 15, 34, 34)
  const matte = compose.matteImage?.(art, magenta)
  assert.equal(matte?.mode, 'chroma')
  assert.deepEqual([...matte.data.subarray(0, 4)], clear)
  const fringe = (14 * art.width + 25) * 4
  const color = [...matte.data.subarray(fringe, fringe + 4)]
  assert.ok(color[3] < 16 || Math.hypot(color[0] - 255, color[1], color[2] - 255) > 96)
})

test('the connected matte clears a drifting key while retaining soft edges and enclosed color', () => {
  const art = driftingChroma()
  const original = compose.matteImage(art, magenta)
  const keyed = { ...magenta, borderConnected: true }
  const matte = compose.matteImage(art, keyed)
  const pixel = (image, x, y) => [...image.data.subarray((y * side + x) * 4, (y * side + x) * 4 + 4)]
  assert.equal(original.mode, 'chroma')
  assert.equal(matte.mode, 'chroma')
  for (const [x, y, alpha] of [[0, 0, 18], [side - 1, 0, 0], [0, side - 1, 59], [side - 1, side - 1, 57]]) {
    assert.equal(pixel(original, x, y)[3], alpha)
  }
  let clearBackground = true
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (Math.min(x, y, side - 1 - x, side - 1 - y) < 28) {
        clearBackground &&= pixel(matte, x, y).every(channel => channel === 0)
      }
    }
  }
  assert.equal(clearBackground, true)
  const outer = pixel(matte, 28, 64), inner = pixel(matte, 29, 64)
  assert.ok(outer[3] > 0 && inner[3] > outer[3] && inner[3] < 255)
  assert.deepEqual(outer.slice(0, 3), character)
  assert.deepEqual(inner.slice(0, 3), character)
  assert.deepEqual(pixel(matte, 30, 64), [...character, 255])
  assert.deepEqual(pixel(matte, 64, 64), nearKeyDetail)

  rectangle(art, 0, 0, side, 4, [36, 35, 32, 255])
  rectangle(art, 0, side - 4, side, 4, [36, 35, 32, 255])
  assert.equal(refusalOf(() => compose.matteImage(art, keyed)), compose.BAD_BACKGROUND)
})

function split(art) {
  return compose.splitSheet?.(compose.matteImage?.(art))
}

test('separated poses and a detached prop are kept in quadrant order', () => {
  const { poses } = drawings()
  rectangle(poses, 153, 85, 5, 6, [31, 79, 117, 255])
  const found = split(poses)
  assert.equal(found?.length, 4)
  assert.equal(found[0].data.includes(117), true)
  assert.ok(found.slice(1).every(pose => !pose.data.includes(117)))
})

test('seam search cuts a narrow neck and a bridging ground shadow', () => {
  const { poses } = drawings()
  rectangle(poses, 145, 88, 138, 2)
  assert.equal(split(poses)?.length, 4)
  const shadow = drawings().poses
  rectangle(shadow, 100, 166, 204, 2)
  assert.equal(split(shadow).length, 4)
})

test('solid contact and four bodies in three quadrants refuse the sheet', () => {
  const solid = drawings().poses
  rectangle(solid, 115, 100, 170, 45)
  assert.match(refusalOf(() => split(solid)) ?? '', /poses touch each other/i)
  const misplaced = drawings().poses
  rectangle(misplaced, 200, 200, 200, 200, clear)
  rectangle(misplaced, 25, 240, 35, 120)
  assert.match(refusalOf(() => split(misplaced)), /poses/i)
})

test('registration sizes by body area when the arms move and the sheet is drawn at another resolution', () => {
  const base = rgba(300, 300)
  rectangle(base, 135, 65, 30, 125)
  rectangle(base, 165, 116, 14, 40)
  for (const scale of [1, 1.6]) {
    const sheet = rgba(600, 600)
    for (const [x, y, raised] of [[100, 80, true], [400, 80, true], [100, 380, false], [400, 380, false]]) {
      const bodyWidth = Math.round(30 * scale)
      const armWidth = Math.round(14 * scale)
      rectangle(sheet, x, y, bodyWidth, Math.round(125 * scale))
      rectangle(sheet, x + bodyWidth, y + Math.round((raised ? 5 : 51) * scale), armWidth, Math.round(40 * scale))
    }
    const registered = compose.registerPoses(compose.extractPose(compose.matteImage(base)), split(sheet))
    assert.equal(registered.base.scale, 1.2)
    for (const pose of [registered.waving, registered.jumping, registered.failed, registered.asleep]) {
      assert.ok(Math.abs(pose.scale - 1.2 / scale) < 0.01, String(pose.scale))
    }
    if (scale === 1) assert.equal(compose.composeFrames(base, sheet).blink, 1)
  }
})

test('registration shares scale and keeps feet and filter support inside the cell', () => {
  const { base: art, poses: sheet } = drawings()
  const result = compose.composeFrames(art, sheet)
  assert.equal(bounds(cell(result.sheet, 0, 0)).bottom + 1, 196)
  assert.equal(bounds(cell(result.sheet, 4, 2)).bottom + 1, 158)
  assert.ok(result.sheetFrames.every(({ image }) => {
    const b = bounds(image)
    return b.left >= 1 && b.right < width - 1 && b.top >= 1 && b.bottom < height - 1
  }))
  rectangle(sheet, 50, 230, 87, 130)
  assert.match(refusalOf(() => compose.composeFrames(art, sheet)), /different sizes/i)
})

function drawingsWithSleeper(scale) {
  const { base, poses } = drawings()
  rectangle(poses, 200, 200, 200, 200, clear)
  const x = value => Math.round(300 + (value - 300) * scale)
  const y = value => Math.round(367 + (value - 367) * scale)
  for (const [left, top, w, h, color] of [
    [281, 235, 38, 125], [269, 241, 21, 37], [295, 359, 13, 8], [302, 262, 9, 3, [219, 177, 98, 255]],
  ]) {
    rectangle(poses, x(left), y(top), x(left + w) - x(left), y(top + h) - y(top), color)
  }
  return { base, poses }
}

test('a sleeper drawn at another size lines up for a blink within the sheet limits', () => {
  for (const scale of [0.84, 0.90, 1.10, 1.20, 1.30, 0.78, 1.40]) {
    const { base, poses } = drawingsWithSleeper(scale)
    if (scale === 0.78 || scale === 1.40) {
      assert.throws(() => compose.composeFrames(base, poses), scale === 0.78 ? /different sizes/i : /poses touch each other/i)
      continue
    }
    const result = compose.composeFrames(base, poses)
    assert.ok(result.blink > 0.98, `${scale}: ${result.blink}`)
    const blink = bounds(cell(result.sheet, 0, 3))
    assert.equal(blink.bottom - blink.top + 1, 151, String(scale))
  }
})

test('a much larger waving pose still refuses registration', () => {
  const { base, poses } = drawings()
  rectangle(poses, 51, 26, 80, 150)
  assert.throws(() => compose.composeFrames(base, poses), /different sizes/i)
})

test('a sleeper with a cap can use the sheet scale when it lines up better', () => {
  for (const [w, h] of [[16, 10], [16, 20], [16, 30], [38, 20]]) {
    const { base, poses } = drawings()
    rectangle(poses, 300 - Math.floor(w / 2), 235 - h, w, h)
    const result = compose.composeFrames(base, poses)
    assert.ok(result.blink >= 0.80, `${w}×${h}: ${result.blink}`)
  }
})

test('a smaller sleeper with a tuft lines up by its own body area', () => {
  const { base, poses } = drawingsWithSleeper(0.84)
  rectangle(poses, 296, 236, 8, 20)
  const result = compose.composeFrames(base, poses)
  assert.ok(result.blink >= 0.85, String(result.blink))
  assert.ok(!cell(result.sheet, 0, 3).data.equals(cell(result.sheet, 0, 0).data))
})

test('a sleeper whose feet centre moved slides sideways onto the resting pose', () => {
  const { base, poses } = drawings()
  rectangle(poses, 319, 336, 24, 14)
  const result = compose.composeFrames(base, poses)
  assert.ok(result.blink >= 0.85, String(result.blink))
  const idle = cell(result.sheet, 0, 0), blink = cell(result.sheet, 0, 3)
  assert.ok(!blink.data.equals(idle.data))
  assert.ok(Math.abs(bounds(blink).left - bounds(idle).left) <= 1, `${bounds(blink).left} against ${bounds(idle).left}`)
})

test('4×4 premultiplied filtering keeps half-covered white white', () => {
  const edge = rgba(2, 1)
  edge.data.set([255, 255, 255, 255])
  const tiny = compose.resample?.(edge, 1, 1, [0.5, 0, 0, 1, 0, 0])
  assert.deepEqual(tiny && [...tiny.data], [255, 255, 255, 128])
})

test('idle uses the asleep drawing, look cells differ, and running-left leans left', () => {
  const { base, poses } = drawings()
  const result = compose.composeFrames?.(base, poses)
  const idle = result && cell(result.sheet, 0, 0)
  const asleep = result && cell(result.sheet, 0, 3)
  assert.ok(idle && asleep && !idle.data.equals(asleep.data) && masksIoU(idle, asleep) >= 0.80)
  // Recolor only the asleep drawing's eye to match the base and compare the rendered frames.
  rectangle(poses, 302, 262, 9, 3, [250, 230, 174, 255])
  const openEyes = compose.composeFrames(base, poses).sheet
  assert.deepEqual(cell(openEyes, 0, 0).data, idle.data)
  assert.deepEqual(cell(openEyes, 0, 3).data, idle.data)
  const looks = Array.from({ length: 16 }, (_, d) => cell(result.sheet, 9 + Math.floor(d / 8), d % 8))
  const extents = looks.map(bounds)
  assert.equal(extents[0].top, Math.min(...extents.map(box => box.top)))
  assert.equal(extents[8].top, Math.max(...extents.map(box => box.top)))
  assert.ok(extents[4].left > extents[12].left)
  for (let left = 0; left < looks.length; left++) {
    for (let right = left + 1; right < looks.length; right++) {
      assert.ok(masksIoU(looks[left], looks[right]) < 0.98, [left, right].join(', '))
    }
  }
  assert.ok(bounds(cell(result.sheet, 2, 0)).left < bounds(cell(result.sheet, 1, 0)).left)
})

function webpHeader(w, h) {
  const bytes = Buffer.alloc(40)
  bytes.write('RIFF', 0)
  bytes.write('WEBPVP8X', 8)
  bytes.writeUIntLE(w - 1, 24, 3)
  bytes.writeUIntLE(h - 1, 27, 3)
  return bytes
}

const manifest = { id: 'test-pal', displayName: 'Test Pal', description: '', spriteVersionNumber: 2, spritesheetPath: 'spritesheet.webp' }

test('rounded feet in the failed row keep the atlas near its registered body height', async () => {
  const poses = rgba(400, 400)
  const base = rgba(200, 200)
  const draw = (image, x, y) => {
    ellipse(image, x + 100, y + 93, 42, 60)
    ellipse(image, x + 82, y + 146, 13, 21)
    ellipse(image, x + 118, y + 146, 13, 21)
  }
  draw(base, 0, 0)
  for (const [x, y] of [[0, 0], [200, 0], [0, 200], [200, 200]]) draw(poses, x, y)

  const frames = compose.composeFrames(base, poses)
  const idle = bounds(cell(frames.sheet, ROWS.idle.row, 0))
  const idleHeight = idle.bottom - idle.top + 1
  const minimumHeight = Math.ceil(0.85 * BODY)
  assert.ok(idleHeight >= minimumHeight, `idle height ${idleHeight}px, expected at least ${minimumHeight}px`)
  assert.equal(idle.bottom + 1, FLOOR)
  const jump = bounds(cell(frames.sheet, ROWS.jumping.row, 2))
  assert.equal(jump.bottom + 1, FLOOR + POSES.jumping(2).dy)
  const failed = bounds(cell(frames.sheet, ROWS.failed.row, 6))
  assert.ok(failed.bottom > idle.bottom && failed.bottom < height - 1)
  assert.ok(failed.bottom - failed.top + 1 >= minimumHeight * POSES.failed(6).sy)

  const encoded = await studio.composeInWorker({ base: PNG.sync.write(base), sheet: PNG.sync.write(poses) })
  const checks = compose.validateComposition(frames, {
    sheetBytes: Buffer.from(encoded.sheet), sleepBytes: Buffer.from(encoded.sleep),
    decodedSheet: frames.sheet, decodedSleep: frames.sleep, manifest, petId: manifest.id,
  })
  assert.deepEqual(checks.map(({ id, ok }) => [id, ok]),
    Object.keys(broken).map(id => [id, true]))
  assert.deepEqual(encoded.report, checks.filter(({ id }) => id !== 'V8'))
})

const broken = {
  V1: frames => { frames.sheet.width-- },
  V2: frames => { cellOffset(frames.sheet, 0, 6, 3, 255) },
  V3: frames => { frames.sheet.data[0] = 1 },
  V4: frames => { cellOffset(frames.sheet, 0, 0, 3, 255) },
  V5: frames => {
    frames.sheetFrames[0].key = magenta
    rectangle(frames.sheet, 89, 77, 20, 42, [...magenta.rgb, 255])
  },
  V6: (_frames, encoded) => { encoded.sheetBytes = Buffer.alloc(32) },
  V7: (_frames, encoded) => { encoded.decodedSheet = rgba(1536, 2288) },
  V8: (_frames, encoded) => { encoded.manifest = { ...manifest, id: 'other' } },
  V9: frames => { frames.sleepBodyPixels[0] = 0; frames.sleep.data.fill(0) },
  V10: frames => { frames.blink = 0.69 },
}

function cellOffset(image, row, col, channel, value) {
  image.data[((row * height) * image.width + col * width) * 4 + channel] = value
}

for (const [id, breakRule] of Object.entries(broken)) {
  test('validation refuses a crafted ' + id + ' failure', () => {
    const { base, poses } = drawings()
    const frames = compose.composeFrames?.(base, poses)
    const encoded = frames && {
      sheetBytes: webpHeader(1536, 2288), sleepBytes: webpHeader(1152, 208),
      decodedSheet: frames.sheet, decodedSleep: frames.sleep, manifest, petId: manifest.id,
    }
    if (frames) breakRule(frames, encoded)
    assert.equal(frames && compose.validateComposition(frames, encoded).find(check => check.id === id)?.ok, false)
    if (id === 'V10') {
      const accepted = [0.75, 0.70].map(blink => {
        const report = compose.validateComposition({ ...frames, blink }, encoded)
        return report.find(check => check.id === id)?.ok
      })
      assert.deepEqual(accepted, [true, true])
    }
  })
}

test('the worker encodes a bit-exact lossless atlas and strip deterministically', async () => {
  const { base, poses } = drawings()
  const input = { base: PNG.sync.write(base), sheet: PNG.sync.write(poses) }
  const first = await studio.composeInWorker?.(input)
  assert.deepEqual(first?.report.map(({ id, ok }) => [id, ok]),
    Object.keys(broken).filter(id => id !== 'V8').map(id => [id, true]))
  const second = await studio.composeInWorker(input)
  assert.deepEqual(first.sheet, second.sheet)
  assert.deepEqual(first.sleep, second.sleep)
})
