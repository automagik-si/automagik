import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { botLookOf } from '../src/client/bot-look.js'
import { CHARACTERS, fnv1a as characterHash, SOLVER_SHAPES } from '../src/client/characters.js'
import { isSolverLooks, solverDefaultShape } from '../src/client/solver-looks.js'
import { solverInstructions } from '../src/shared/solver-method.js'

test('Solver looks require the description and reviewer or method on an ordinary Bot', () => {
  const method = solverInstructions()
  const cases = [
    [{ role: 'Solver' }, false],
    [{ role: 'Solver', kind: 'dsh', reviewerId: 'r' }, false],
    [{ role: 'Solver', kind: null, reviewerId: 'r' }, false],
    [{ role: 'Writer', instructions: method }, false],
    [{ role: 'Solver', reviewerId: 'r' }, true],
    [{ role: 'Solver', instructions: method }, true],
    [{ role: 'Solver', instructions: solverInstructions({ reviewer: 'R' }) }, true],
  ]
  for (const [bot, expected] of cases) assert.equal(isSolverLooks(bot), expected)
})

test('the Solver default is stable and belongs to the twelve', () => {
  assert.equal(solverDefaultShape('b'), 'antenna')
  for (let index = 0; index < 500; index += 1) {
    const id = `b-${index}`
    const shape = solverDefaultShape(id)
    assert.ok(SOLVER_SHAPES.includes(shape))
    assert.equal(solverDefaultShape(id), shape)
  }
})

test('botLookOf shows a stored Solver character on an ordinary Bot', () => {
  const bot = { id: 'b-aaaaaaaaaa', role: 'Writer', avatar: { shape: 'frog' }, color: 'red' }
  const before = structuredClone(bot)
  assert.deepEqual(botLookOf(bot), { shape: 'frog', color: 'red', image: undefined, pet: undefined })
  assert.deepEqual(bot, before)
  assert.equal(botLookOf({ ...bot, role: 'Solver', reviewerId: 'r' }).shape, 'frog')
  assert.equal(botLookOf({ ...bot, kind: 'dsh' }).shape, 'frog')
  const image = 'data:image/png;base64,AA=='
  assert.equal(botLookOf({ ...bot, avatar: { ...bot.avatar, image } }).image, image)
})

test('the shared shapes, hash and default agree with delivery 1', async () => {
  const { SOLVER_LOOK_SHAPES, fnv1a, solverDefaultShape: sharedDefault } = await import('../src/shared/solver-looks.js')
  assert.deepEqual(SOLVER_LOOK_SHAPES, SOLVER_SHAPES)
  for (let index = 0; index < 500; index += 1) {
    const id = `id-${index}`
    assert.equal(fnv1a(id), characterHash(id))
  }
  const defaults = {
    'id-0': 'bell', 'id-1': 'sprout', 'id-2': 'antenna', 'id-3': 'chick',
    'id-5': 'bulb', 'id-6': 'cap', 'id-13': 'puff', 'id-14': 'frog',
    'id-19': 'spike', 'id-27': 'cloud', 'id-28': 'floppy', 'id-61': 'cactus',
  }
  for (const [id, shape] of Object.entries(defaults)) assert.equal(sharedDefault(id), shape, id)
})

test('the shared look module has only the dependency-free Solver method import', () => {
  const source = name => readFileSync(new URL(`../src/shared/${name}.js`, import.meta.url), 'utf8')
  const looks = source('solver-looks')
  assert.equal([...looks.matchAll(/\bimport\b/g)].length, 1)
  assert.match(looks, /^import \{ SOLVER_DESCRIPTION, solverInstructions \} from '\.\/solver-method\.js'$/m)
  assert.doesNotMatch(source('solver-method'), /(?:^|\s)import\s/m)
})

test('the avatar rule shares all 33 characters and preserves the Solver look restrictions', async () => {
  const { LOOK_INVALID, avatarProblem } = await import('../src/shared/solver-looks.js')
  const solver = { role: 'Solver', reviewerId: 'reviewer' }
  const frog = { shape: 'frog' }
  const image = 'data:image/png;base64,AA=='
  const pet = { source: 'team', id: 'fixture', version: 1 }
  for (const shape of Object.keys(CHARACTERS)) {
    assert.equal(avatarProblem(solver, { shape }, 'red'), undefined, shape)
    assert.equal(avatarProblem({}, { shape }, 'red'), undefined, shape)
  }
  for (const [avatar, color] of [
    [{ ...frog, image }, 'red'], [{ ...frog, pet }, 'red'], [{ shape: 'octopus' }, 'deepseek'],
    [undefined, 'red'], [{ shape: 'theme-shape' }, 'red'],
  ]) assert.equal(avatarProblem(solver, avatar, color), LOOK_INVALID)
  assert.equal(avatarProblem({}, { ...frog, image }, 'red'), undefined)
  assert.equal(avatarProblem({}, { pet }, 'red'), undefined)
})

test('the shared catalogue and refusal exports match the client and existing copy', async () => {
  const { LOOK_SHAPES, LOOK_INVALID, SOLVER_WEARS, SOLVER_ONLY, SOLVER_BY_PERSON } = await import('../src/shared/solver-looks.js')
  assert.deepEqual(LOOK_SHAPES, Object.keys(CHARACTERS))
  assert.equal(LOOK_INVALID, 'That look is not valid. Choose another character.')
  assert.equal(SOLVER_WEARS, LOOK_INVALID)
  assert.equal(SOLVER_ONLY, 'Only a Solver wears the Solver characters. Choose another character.')
  assert.equal(SOLVER_BY_PERSON, 'Only the person can make a Bot a Solver.')
})
