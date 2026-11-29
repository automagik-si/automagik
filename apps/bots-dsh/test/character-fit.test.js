import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CHARACTERS } from '../src/client/characters.js'

function cubic(p0, p1, p2, p3, t) {
  const s = 1 - t
  return s ** 3 * p0 + 3 * s ** 2 * t * p1 + 3 * s * t ** 2 * p2 + t ** 3 * p3
}

function extrema(p0, p1, p2, p3) {
  const a = -p0 + 3 * p1 - 3 * p2 + p3
  const b = 2 * (p0 - 2 * p1 + p2)
  const c = p1 - p0
  if (Math.abs(a) < 1e-9) return Math.abs(b) < 1e-9 ? [] : [-c / b]
  const d = b * b - 4 * a * c
  return d < 0 ? [] : [(-b - Math.sqrt(d)) / (2 * a), (-b + Math.sqrt(d)) / (2 * a)]
}

// The catalogue uses relative polylines and the octopus uses absolute Bézier curves.
function pathPoints(path) {
  const points = []
  let point
  let start
  for (const [, command, coordinates] of path.matchAll(/([a-z])([^a-z]*)/ig)) {
    const values = (coordinates.match(/-?\d*\.?\d+/g) ?? []).map(Number)
    if (command === 'M') {
      assert.equal(values.length, 2)
      points.push(start = point = values)
    } else if (command === 'l') {
      // The polygon coordinates are written in tenths. Keep decimal addition exact.
      for (let index = 0; index < values.length; index += 2) {
        points.push(point = [
          Math.round((point[0] + values[index]) * 10) / 10,
          Math.round((point[1] + values[index + 1]) * 10) / 10,
        ])
      }
    } else if (command === 'C') {
      for (let index = 0; index < values.length; index += 6) {
        const [x, y] = point
        const [x1, y1, x2, y2, x3, y3] = values.slice(index, index + 6)
        const roots = [...extrema(x, x1, x2, x3), ...extrema(y, y1, y2, y3)]
        for (const t of roots.filter(t => t > 0 && t < 1)) {
          points.push([cubic(x, x1, x2, x3, t), cubic(y, y1, y2, y3, t)])
        }
        points.push(point = [x3, y3])
      }
    } else {
      assert.match(command, /^[zZ]$/)
      points.push(point = start)
    }
  }
  return points
}

function bounds(art) {
  const points = [art.body, art.shade, art.light, ...(art.paints ?? []).map(([path]) => path)].flatMap(pathPoints)
  // Each cheek is an ellipse rotated around its own centre, as in blushMarkup.
  for (const [x, y, width, height, tilt] of art.eyes) {
    const angle = tilt * Math.PI / 180
    const rx = width * .78
    const ry = width * .4
    const dx = Math.hypot(rx * Math.cos(angle), ry * Math.sin(angle))
    const dy = Math.hypot(rx * Math.sin(angle), ry * Math.cos(angle))
    points.push([x - dx, y + height * .56 - dy], [x + dx, y + height * .56 + dy])
  }
  const [xs, ys] = [0, 1].map(index => points.map(point => point[index]))
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

test('picker fit follows Opção 3 and centres the painted outlines of all 33 characters', async () => {
  const { CHARACTER_FIT, fitTransform } = await import('../src/client/character-fit.js')
  assert.deepEqual(Object.keys(CHARACTER_FIT), Object.keys(CHARACTERS))
  assert.equal(fitTransform('registered-character'), '')
  for (const [id, art] of Object.entries(CHARACTERS)) {
    const [rawLeft, rawTop, rawRight, rawBottom] = bounds(art)
    const exactScale = 96 / Math.max(rawRight - rawLeft, rawBottom - rawTop)
    const exactX = 50 - exactScale * (rawLeft + rawRight) / 2
    const exactY = 50 - exactScale * (rawTop + rawBottom) / 2
    assert.deepEqual(CHARACTER_FIT[id], [exactScale, exactX, exactY], id)
    assert.equal(fitTransform(id), `translate(${exactX} ${exactY}) scale(${exactScale})`, id)
    const [scale, x, y] = CHARACTER_FIT[id]
    const [left, top, right, bottom] = [rawLeft, rawTop, rawRight, rawBottom].map((edge, index) => scale * edge + (index % 2 ? y : x))
    assert.ok(Math.abs(Math.max(right - left, bottom - top) - 96) <= .1, `${id}: ${[left, top, right, bottom]}`)
    assert.ok(Math.abs((left + right) / 2 - 50) <= .1, id)
    assert.ok(Math.abs((top + bottom) / 2 - 50) <= .1, id)
    assert.ok(Math.min(left, top, 100 - right, 100 - bottom) >= 1.9, id)
  }
})
