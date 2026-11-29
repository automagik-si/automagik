import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { CHARACTERS, DEFAULT_SHAPES, FALLBACK_SHAPE, PICKER_SHAPES, SOLVER_SHAPES, bakeMarkup, bodyOf, characterMarkup, defaultShape, hasShape, lookOf, maskOf, shapeOf } from '../src/client/characters.js'

// The ids are saved with Bots, so the table only ever grows at its end.
const FIRST = ['whale', 'octopus', 'star', 'moon', 'wave', 'squircle', 'zed', 'hex', 'gumdrop', 'peanut', 'saucer', 'bunny', 'kitty', 'beacon', 'plus', 'magnet', 'acorn', 'pebbles', 'cushion', 'ring', 'gem']
const SOLVERS = ['puff', 'sprout', 'cap', 'bell', 'cloud', 'spike', 'floppy', 'antenna', 'cactus', 'bulb', 'chick', 'frog']

// Every character must draw. A table entry missing a layer or its eyes once crashed the whole
// team surface (the Main Bot's mark), and no other test renders a character.
test('every character draws its markup and mask without a missing layer', () => {
  for (const shape of Object.keys(CHARACTERS)) {
    const markup = characterMarkup(shape, 'deepseek')
    assert.equal(typeof markup, 'string', shape)
    assert.ok(!markup.includes('undefined'), `${shape} markup has an undefined value`)
    const mask = maskOf(shape)
    assert.ok(!mask.includes('undefined'), `${shape} mask has an undefined value`)
  }
})

test('the pickers offer the 33 in catalogue order, the 21 then the 12', () => {
  assert.deepEqual(Object.keys(CHARACTERS), [...FIRST, ...SOLVERS])
  assert.deepEqual(PICKER_SHAPES, [...FIRST, ...SOLVERS])
  assert.deepEqual(SOLVERS.map(id => shapeOf(id).label), ['Puff', 'Sprout', 'Cap', 'Bell', 'Cloud', 'Spike', 'Floppy', 'Antenna', 'Cactus', 'Bulb', 'Chick', 'Frog'])
  for (const id of SOLVERS) assert.ok(hasShape(id), id)
  // The twelve still supply the Solver defaults.
  assert.deepEqual(SOLVER_SHAPES, SOLVERS)
})

const bulb = JSON.parse(readFileSync(new URL('./fixtures/bulb-option-b.json', import.meta.url), 'utf8'))

test('Bulb is option B', () => {
  assert.deepEqual(CHARACTERS.bulb, bulb.optionB)
})

function headEdges(path) {
  const edges = []
  let point
  let start
  const move = (next) => {
    if (point[1] <= 55 && next[1] <= 55) edges.push([point, next])
    point = next
  }
  for (const [, command, coordinates] of path.matchAll(/([Mlz])([^Mlz]*)/g)) {
    const values = (coordinates.match(/-?\d*\.?\d+/g) ?? []).map(Number)
    if (command === 'M') start = point = values
    else if (command === 'z') move(start)
    else for (let index = 0; index < values.length; index += 2) {
      move([Math.round((point[0] + values[index]) * 10) / 10, Math.round((point[1] + values[index + 1]) * 10) / 10])
    }
  }
  return edges
}

test("Bulb's head is today's", () => {
  const { today } = bulb
  const worn = CHARACTERS.bulb
  assert.equal(worn.label, today.label)
  assert.deepEqual(worn.eyes, today.eyes)
  assert.deepEqual(worn.paints[1], today.paints[1])
  for (const layer of ['body', 'shade', 'light']) assert.deepEqual(headEdges(worn[layer]), headEdges(today[layer]), layer)
  for (const [index, [path]] of worn.paints.entries()) assert.deepEqual(headEdges(path), headEdges(today.paints[index][0]))
})

test('a Solver is a table entry like any other: body, shade, light and two eyes, in the catalogue\'s fixed tones', () => {
  for (const id of SOLVERS) {
    const character = CHARACTERS[id]
    assert.deepEqual(Object.keys(character).filter(key => key !== 'paints'), ['label', 'body', 'shade', 'light', 'eyes'], id)
    for (const layer of ['body', 'shade', 'light']) assert.match(character[layer], /^M[\d. \-lMz]+z$/, `${id} ${layer}`)
    assert.equal(character.eyes.length, 2, id)
    for (const eye of character.eyes) assert.ok(eye.length === 5 && eye.every(Number.isFinite), id)
    // A decal is black or white at an opacity: no new color.
    for (const [d, fill, opacity] of character.paints ?? []) {
      assert.match(d, /^M/, id)
      assert.ok(['#000', '#fff'].includes(fill), `${id} paints ${fill}`)
      assert.ok(opacity > 0 && opacity < 1, id)
    }
  }
  // Every Solver wears fur: its last decal is the lock layer, black at .15.
  for (const id of SOLVERS) {
    const lock = CHARACTERS[id].paints.at(-1)
    assert.match(lock[0], /^M/, id)
    assert.deepEqual(lock.slice(1), ['#000', 0.15], id)
  }
  // Only Cap, Bulb and Chick have a decal of their own, first, in the tones they had.
  assert.deepEqual(SOLVERS.filter(id => CHARACTERS[id].paints.length > 1), ['cap', 'bulb', 'chick'])
  assert.deepEqual(SOLVERS.map(id => CHARACTERS[id].paints.length), [1, 1, 2, 1, 1, 1, 1, 1, 1, 2, 2, 1])
  assert.deepEqual(['cap', 'bulb', 'chick'].map(id => CHARACTERS[id].paints[0].slice(1)), [['#fff', 0.5], ['#000', 0.22], ['#000', 0.2]])
})

test('a Solver draws as a mark and bakes into a pet through the same code as the others', () => {
  for (const id of SOLVERS) {
    const markup = characterMarkup(id, 'red')
    assert.ok(markup.includes(CHARACTERS[id].body), id)
    assert.ok(maskOf(id).startsWith('url("data:image/svg+xml,'), id)
    const parts = bakeMarkup(id, 'red')
    assert.equal(parts.box, 100, id)
    assert.deepEqual(Object.keys(parts.faces), Object.keys(bakeMarkup('gumdrop', 'red').faces), id)
    for (const svg of [parts.body, ...Object.values(parts.faces)]) assert.ok(svg.startsWith('<svg ') && !svg.includes('undefined') && !svg.includes('NaN'), id)
    // One drawing, the fur, in every place: the mark, the mask, the ring's flat silhouette and the pet.
    const { body } = CHARACTERS[id]
    const lock = CHARACTERS[id].paints.at(-1)[0]
    assert.ok(markup.includes(lock), `${id}: the mark holds the lock layer`)
    assert.ok(maskOf(id).includes(encodeURIComponent(body)), `${id}: the mask is the fur's outline`)
    const flat = bodyOf(shapeOf(id), '#000', true)
    assert.ok(flat.includes(body) && !flat.includes(lock), `${id}: the flat silhouette is the body alone`)
    assert.ok(parts.body.includes(body) && parts.body.includes(lock), `${id}: the pet bakes the fur`)
  }
})

test('no existing Bot changes its look: the id defaults and the fallback never name a Solver', () => {
  assert.deepEqual(DEFAULT_SHAPES, ['star', 'moon', 'gumdrop', 'peanut', 'bunny', 'kitty', 'acorn'])
  assert.equal(FALLBACK_SHAPE, 'gumdrop')
  // Pinned: the looks these ids had before the Solvers came.
  assert.deepEqual(['b-aaaaaaaaaa', 'b-k3m7q2zt5x', 'b-77777777ab'].map(defaultShape), ['peanut', 'star', 'moon'])
  for (let index = 0; index < 500; index += 1) assert.ok(!SOLVERS.includes(defaultShape(`bot-${index}`)))
  // A chosen Solver is kept as stored; an unknown shape still falls back to the id's own.
  assert.equal(lookOf({ id: 'b-aaaaaaaaaa', avatar: { shape: 'frog' } }).shape, 'frog')
  assert.equal(lookOf({ id: 'b-aaaaaaaaaa', avatar: { shape: 'nope' } }).shape, 'peanut')
})
