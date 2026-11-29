import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { CHARACTERS, characterMarkup, MASK_ID, SOLVER_SHAPES } from '../src/client/characters.js'
import { BODY, CELL, FLOOR } from '../src/client/pet-poses.js'

const bundle = await build({
  stdin: { contents: "export { botState, BotAvatar, BotMark, petOf } from './src/client/mark.js'\nexport { SHELL_CSS } from './src/client/styles.js'", resolveDir: dirname(dirname(fileURLToPath(import.meta.url))) },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
// A test can queue the values the next useState calls return, and read what was set.
const states = []
const sets = []
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => 'dv-id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: initial => [states.length > 0 ? states.shift() : initial, value => sets.push(value)], useEffect: () => {}, useRef: current => ({ current }), useLayoutEffect: () => {}, Fragment: 'fragment',
}
runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, URLSearchParams, require: name => (name === 'react' ? react : {}) })
const { botState, BotAvatar, BotMark: markOf, petOf, SHELL_CSS } = module.exports
// A mark hands over to the mark that draws it (a pet, or the character itself): render through.
const BotMark = (props) => {
  let element = markOf(props)
  while (typeof element?.type === 'function') element = element.type(element.props)
  return element
}

test('a Bot that waits for work it handed on has a mark of its own, behind an approval', () => {
  assert.equal(botState(false, 'waiting', false), 'waiting')
  // A turn of its own runs, and no approval waits: the turn shows, not the wait.
  assert.equal(botState(true, 'waiting', false), 'working')
  assert.equal(botState(true, 'searching', false), 'searching')
  // An approval waits: the Bot is blocked on the user, so it shows the alert even while a
  // turn of it is still marked running.
  assert.equal(botState(true, undefined, true), 'alert')
  assert.equal(botState(true, 'searching', true), 'alert')
  assert.equal(botState(false, 'waiting', true), 'alert')
  assert.equal(botState(false, undefined, false), 'idle')
  // It moves like a Bot coordinating its teammates.
  assert.match(SHELL_CSS, /\.bt-mark:is\(\[data-state=orbit\],\[data-state=waiting\]\) \.bt-b\{animation:bt-sway/)
})

test('a waiting Bot does not wear the working badge, since no turn of it runs', () => {
  const badges = state => BotAvatar({ bot: { id: 'b', name: 'Writer' }, size: 36, state }).children.slice(1).filter(Boolean).map(child => child.props.className)
  assert.deepEqual(badges('waiting'), [])
  assert.deepEqual(badges('working'), ['bt-badge bt-badge-working'])
  // An approval is the one thing the user must act on: it takes the alert badge.
  assert.deepEqual(badges('alert'), ['bt-badge bt-badge-alert'])
})

test('a photo that does not load shows the Bot\'s character instead', () => {
  const photo = 'data:image/png;base64,iVBORw0KGgo='
  const bot = { id: 'b', name: 'Writer', avatar: { shape: 'fox', image: photo } }
  const img = BotMark({ bot }).children[0]
  assert.equal(img.type, 'img')
  sets.length = 0
  img.props.onError()
  assert.deepEqual(sets, [photo])
  // Rendered again with that photo marked broken: the character, not an empty image.
  states.push(null, false, photo)
  const mark = BotMark({ bot })
  assert.equal(mark.children[0].type, 'svg')
  assert.notEqual(mark.props['data-shape'], 'image')
  // A new photo is tried again.
  states.push(false, photo)
  assert.equal(BotMark({ bot: { ...bot, avatar: { ...bot.avatar, image: `${photo}AA` } } }).children[0].type, 'img')
})

// Clay characters (clay-art.js): Omni's own look and a Genie Bot draw as their clay art, and
// their face follows the state the mark already shows.
test('Omni\'s own look draws as clay Omni; a recoloured octopus and a photo stay what was chosen', () => {
  const omni = BotMark({ bot: { id: 'o', name: 'Omni', kind: 'omni', color: 'deepseek', avatar: { shape: 'octopus' } }, state: 'working' })
  assert.equal(omni.props['data-shape'], 'clay-omni')
  assert.equal(omni.props['data-face'], 'focused')
  const [art] = omni.children
  assert.match(art.props.className, /\bbt-b\b/, 'the state motions move the clay art whole')
  assert.equal(art.props.style['--bt-face-at'], 3)
  // The plugin's own mark (MAIN_LOOK) is Omni too.
  assert.equal(BotMark({ look: { shape: 'octopus', color: 'deepseek' } }).props['data-shape'], 'clay-omni')
  assert.equal(BotMark({ bot: { id: 'r', name: 'Red', color: 'red', avatar: { shape: 'octopus' } } }).props['data-shape'], 'octopus')
  const photo = 'data:image/png;base64,iVBORw0KGgo='
  assert.equal(BotMark({ bot: { id: 'p', name: 'Omni', kind: 'omni', color: 'deepseek', avatar: { shape: 'octopus', image: photo } } }).props['data-shape'], 'image')
  assert.match(SHELL_CSS, /\.bt-clay-omni\{[^}]*url\("data:image\/webp;base64,/)
})

test('a Genie Bot wears its pet, and its clay face where a mark is too small for one', () => {
  const face = (state, extra = {}) => BotMark({ bot: { id: 'g', name: 'Genie', kind: 'genie', ...extra }, state, size: 24 })
  const faces = Object.fromEntries(['idle', 'thinking', 'searching', 'working', 'sending', 'orbit', 'waiting', 'alert', 'done'].map(state => [state, face(state).props['data-face']]))
  assert.deepEqual(faces, { idle: 'calm', thinking: 'focused', searching: 'focused', working: 'focused', sending: 'focused', orbit: 'focused', waiting: 'calm', alert: 'curious', done: 'delighted' })
  const mark = face('alert')
  assert.equal(mark.props['data-shape'], 'clay-genie')
  // One cell of the row per face, in its order: calm, pleased, delighted, focused, curious, asleep, sad.
  assert.equal(mark.children[0].props.style['--bt-face-at'], 4)
  // A poke is a greeting (the first state is the baked pet's, none here).
  states.push(null, true)
  assert.equal(face('idle').props['data-face'], 'pleased')
  // Small marks frame its head; a photo still wins.
  assert.equal(face('idle').props['data-frame'], 'head')
  assert.equal(face('idle', { avatar: { image: 'data:image/png;base64,iVBORw0KGgo=' } }).props['data-shape'], 'image')
  // Larger, it is the pet Genie ships with, in the Codex format, playing its state's row.
  const pet = BotMark({ bot: { id: 'g', name: 'Genie', kind: 'genie' }, state: 'alert', size: 36 })
  assert.equal(pet.props['data-shape'], 'pet')
  assert.equal(pet.props['data-state'], 'alert')
  assert.equal(pet.children[0].props.state, 'alert')
  // Its address carries the pet's version: the v1 sheet a browser still holds is not this one.
  assert.equal(pet.children[0].props.pet.sheet, 'api/omni-ui/pet?source=builtin&id=genie-clay&v=2')
  assert.equal(pet.children[0].props.pet.sleep, 'api/omni-ui/pet?source=builtin&id=genie-clay&part=sleep&v=2')
  // Genie is a v2 atlas (eleven rows); a look kept from the v1 atlas before it draws as v2 too.
  assert.equal(pet.children[0].props.pet.version, 2)
  const kept = BotMark({ bot: { id: 'k', name: 'Kept', avatar: { pet: { source: 'builtin', id: 'genie-clay', version: 1 } } }, size: 36 })
  assert.equal(kept.children[0].props.pet.version, 2)
  assert.equal(kept.children[0].props.pet.sheet, 'api/omni-ui/pet?source=builtin&id=genie-clay&v=2')
  assert.equal(kept.children[0].props.pet.sleep, 'api/omni-ui/pet?source=builtin&id=genie-clay&part=sleep&v=2')
  const team = BotMark({ bot: { id: 't', name: 'Team', avatar: { pet: { source: 'team', id: 'genie-clay', version: 1 } } }, size: 36 })
  assert.equal(team.children[0].props.pet.version, 1)
  assert.match(SHELL_CSS, /\.bt-clay-genie\{[^}]*url\("data:image\/webp;base64,/)
})

test('a Bot whose plugin is not installed does not look idle or working', () => {
  // A crew Bot with no plugin cannot run at all: no activity and no approval make it idle.
  assert.equal(botState(false, undefined, false, { notInstalled: true }), 'not-installed')
  assert.equal(botState(true, 'searching', true, { notInstalled: true }), 'not-installed')
  // It is not the failed state either: a missing plugin is not a failed turn.
  assert.equal(botState(false, undefined, false, { failed: true, notInstalled: true }), 'not-installed')
  const badges = state => BotAvatar({ bot: { id: 'b', name: 'Writer', installed: false }, size: 36, state }).children.slice(1).filter(Boolean).map(child => child.props.className)
  assert.deepEqual(badges('not-installed'), ['bt-badge bt-badge-missing'])
  assert.match(SHELL_CSS, /\.bt-mark\[data-state=not-installed\]\{[^}]*grayscale/)
})

test('a Bot whose last turn failed looks sad, and one whose reply waits to be read looks it over', () => {
  assert.equal(botState(false, undefined, false, { failed: true }), 'failed')
  assert.equal(botState(false, undefined, false, { unread: true }), 'review')
  // An approval outranks everything, also the turn that waits on it: nothing can go on
  // until the user answers.
  assert.equal(botState(false, undefined, true, { failed: true, unread: true }), 'alert')
  assert.equal(botState(true, 'searching', true, { failed: true, unread: true }), 'alert')
  // Without one, a turn running again outranks a failed turn.
  assert.equal(botState(true, 'searching', false, { failed: true }), 'searching')
  const badges = state => BotAvatar({ bot: { id: 'b', name: 'Writer' }, size: 36, state }).children.slice(1).filter(Boolean).map(child => child.props.className)
  assert.deepEqual(badges('failed'), [])
  assert.deepEqual(badges('review'), [])
})

test('a Solver wears its fur at the smallest marks too, and the bar\'s live pet bakes the same entry', () => {
  for (const shape of SOLVER_SHAPES) {
    const { body } = CHARACTERS[shape]
    const lock = CHARACTERS[shape].paints.at(-1)[0]
    const look = { shape, color: 'red' }
    // The chat's and the bar's small marks: 16, 24 and 28 px.
    for (const size of [16, 24, 28]) {
      const mark = BotMark({ look, size })
      assert.equal(mark.props['data-shape'], shape, `${shape} ${size}`)
      const svg = mark.children.find(child => child.type === 'svg')
      const html = svg.props.dangerouslySetInnerHTML.__html
      assert.ok(html.includes(body), `${shape} at ${size}: the fur body`)
      assert.ok(html.includes(lock), `${shape} at ${size}: the lock layer`)
    }
    assert.deepEqual(JSON.parse(JSON.stringify(petOf({ id: 'b' }, look, { live: true, size: 28 }))), { bake: { shape, color: 'red' } })
  }
})

test('useBaked clears the old sprite while a different look is baking', async () => {
  const code = await build({
    stdin: {
      contents: "export { useBaked } from './src/client/mark.js'",
      resolveDir: dirname(dirname(fileURLToPath(import.meta.url))),
    },
    bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    plugins: [{
      name: 'held-bake',
      setup(plugin) {
        plugin.onResolve({ filter: /^\.\/pet-bake\.js$/ }, () => ({ path: 'pet-bake', namespace: 'fixture' }))
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: 'export const canBake = () => true; export const bakedPet = globalThis.heldBake',
        }))
      },
    }],
  })
  const pending = new Map()
  const module = { exports: {} }
  let state = null
  let key
  let cleanup
  let effect
  const hooks = {
    ...react,
    useState: () => [state, next => { state = next }],
    useEffect(run, [next]) {
      if (key === next) return
      key = next
      effect = run
    },
  }
  runInNewContext(code.outputFiles[0].text, {
    module, exports: module.exports,
    require: name => (name === 'react' ? hooks : {}),
    heldBake: ({ color }) => new Promise(resolve => pending.set(color, resolve)),
  })
  const draw = (color) => {
    const shown = module.exports.useBaked({ shape: 'frog', color })
    if (effect) {
      cleanup?.()
      cleanup = effect()
      effect = undefined
    }
    return shown
  }
  assert.equal(draw('red'), null)
  const red = { sheet: 'fixture-red' }
  pending.get('red')(red)
  await Promise.resolve()
  assert.equal(draw('red'), red)
  assert.equal(draw('blue'), null)
  const blue = { sheet: 'fixture-blue' }
  pending.get('blue')(blue)
  await Promise.resolve()
  assert.equal(draw('blue'), blue)
})

test('fitted character previews match Proposta in the vector and baked paths', async t => {
  const options = JSON.parse(readFileSync(new URL('./fixtures/character-fit-opcao3.json', import.meta.url), 'utf8'))
  const size = 88
  const color = 'red'
  // On the base this is the ungrouped vector preview.
  const still = shape => BotMark({ look: { shape, color }, size, fit: true }).children[0].props.dangerouslySetInnerHTML.__html
  assert.match(still('whale'), /^<g transform="translate\([^)]*\) scale\([^)]*\)">/)
  const { bakedPlacement, fitTransform } = await import('../src/client/character-fit.js')
  const placement = bakedPlacement(size)
  assert.deepEqual(placement, { drawn: 128, left: -20, top: -30 })
  const close = (expected, actual, tolerance, shape) => {
    for (let index = 0; index < expected.length; index += 1) {
      assert.ok(Math.abs(expected[index] - actual[index]) <= tolerance, `${shape} edge ${index}: ${actual[index]} vs ${expected[index]}`)
    }
  }
  for (const shape of Object.keys(CHARACTERS)) {
    const markup = still(shape)
    const transform = fitTransform(shape)
    const normalized = markup.replace(/bt-mark-\d+/g, MASK_ID)
    assert.equal(normalized, `<g transform="${transform}">${characterMarkup(shape, color)}</g>`)
    const [, tx, ty, scale] = transform.match(/^translate\(([^ ]+) ([^)]+)\) scale\(([^)]+)\)$/).map(Number)
    const offsets = [tx, ty]
    const option = options[shape]
    // Bulb's approved option B outline replaces the old Bulb measured by sizes.json.
    const raw = option
      ? [option.emptyLeft, option.emptyTop, 100 - option.emptyRight, 100 - option.emptyBottom]
        .map((edge, index) => (edge - option.translate[index % 2]) / option.scale)
      : [18, 4, 83, 97.1]
    const reference = option
      ? [option.emptyLeft, option.emptyTop, 100 - option.emptyRight, 100 - option.emptyBottom].map(edge => edge * .88)
      : raw.map((edge, index) => (50 + 96 / 93.1 * (edge - (index % 2 ? 50.55 : 50.5))) * .88)
    close(reference, raw.map((edge, index) => (edge * scale + offsets[index % 2]) * .88), .5, shape)

    const pet = { sheet: 'fixture', version: 2 }
    states.push({ key: `|${shape}|${color}`, pet })
    const mark = BotMark({ look: { shape, color }, size, fit: true, live: true, gaze: true, pokeable: true })
    const [positioned] = mark.children
    assert.equal(mark.props.style.width, size)
    assert.equal(mark.props.style.height, size)
    assert.equal(mark.props.style.overflow, undefined)
    assert.equal(typeof mark.props.onClick, 'function')
    assert.equal(positioned.props.style.position, 'absolute')
    assert.equal(positioned.props.style.left, placement.left)
    assert.equal(positioned.props.style.top, placement.top)
    const [sprite] = positioned.children
    assert.equal(sprite.props.size, placement.drawn)
    assert.equal(sprite.props.pet, pet)
    assert.equal(sprite.props.live, true)
    assert.equal(sprite.props.gaze, true)
    assert.equal(sprite.props.state, 'idle')
    const unit = placement.drawn / CELL.height
    const origin = [placement.left + (placement.drawn - BODY * unit) / 2, placement.top + (FLOOR - BODY) * unit]
    const baked = raw.map((edge, index) => origin[index % 2] + edge * BODY * unit / 100)
    close(reference, baked, 2.5, shape)
    if (['whale', 'octopus', 'bulb'].includes(shape)) t.diagnostic(`${shape} reference=${reference} baked=${baked}`)
  }
})

test('without fit a mark keeps its original markup and size', () => {
  const shape = 'whale'
  const color = 'red'
  const mark = BotMark({ look: { shape, color }, size: 36 })
  const [svg] = mark.children
  assert.equal(mark.props.style.width, 36)
  assert.equal(mark.props.style.height, 36)
  assert.equal(svg.props.dangerouslySetInnerHTML.__html.replace(/bt-mark-\d+/g, MASK_ID), characterMarkup(shape, color))
})
