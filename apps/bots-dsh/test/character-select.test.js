import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { CHARACTERS, defaultColor } from '../src/client/characters.js'
import { SOLVER_DESCRIPTION, solverInstructions } from '../src/shared/solver-method.js'

const bundle = await build({
  stdin: { contents: "export * from './src/client/character-select.js'\nexport { lookOf } from './src/client/mark.js'\nexport { registerShape } from './src/client/themes.js'", resolveDir: dirname(dirname(fileURLToPath(import.meta.url))) },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent', external: ['react', 'react-dom'],
})
const select = { exports: {} }
const react = { createElement: () => null, useEffect: () => {}, useLayoutEffect: () => {}, useMemo: f => f(), useRef: () => ({}), useState: v => [v, () => {}], Fragment: 'f' }
runInNewContext(bundle.outputFiles[0].text, { module: select, exports: select.exports, URLSearchParams, require: name => (name === 'react' ? react : { createPortal: x => x }) })
const { automagikRoster, currentKey, lookOf, solverTiles, tileBeyond } = select.exports

test('Automagik\'s own come first: Genie, Omni, the logo pet, Wisp, then every character but the octopus Omni wears', () => {
  const roster = automagikRoster()
  assert.deepEqual([...roster.slice(0, 2).map(entry => entry.key)], ['pet:builtin:genie-clay', 'omni'])
  assert.equal(roster[2].key, 'pet:builtin:automagik')
  assert.equal(roster[2].name, 'Automagik')
  assert.equal(roster[2].kind, 'pet')
  assert.deepEqual(JSON.parse(JSON.stringify(roster[2].pet)), { source: 'builtin', id: 'automagik', name: 'Automagik', version: 2, sleep: true })
  assert.equal(new Set(roster.map(entry => entry.key)).size, roster.length)
  assert.ok(!roster.some(entry => entry.key === 'pet:builtin:unfold'))
  assert.equal(roster[3].key, 'pet:builtin:wisp')
  assert.ok(roster.slice(4).every(entry => entry.kind === 'shape'))
  assert.ok(!roster.some(entry => entry.key === 'shape:octopus'))
  assert.equal(roster.find(entry => entry.key === 'shape:gumdrop').name, 'Gumdrop')
})

const SOLVERS = ['puff', 'sprout', 'cap', 'bell', 'cloud', 'spike', 'floppy', 'antenna', 'cactus', 'bulb', 'chick', 'frog']

const CATALOGUE = Object.keys(CHARACTERS)
const SHAPES = CATALOGUE.filter(shape => shape !== 'octopus')
const SHAPE_KEYS = SHAPES.map(shape => `shape:${shape}`)
const CATALOGUE_KEYS = CATALOGUE.map(shape => `shape:${shape}`)

test('the twelve join the other characters in the Automagik roster', () => {
  const ours = [...automagikRoster()].filter(entry => entry.kind === 'shape')
  assert.deepEqual(ours.map(entry => entry.shape), SHAPES)
  assert.deepEqual(ours.slice(0, 3).map(entry => entry.shape), ['whale', 'star', 'moon'])
  assert.deepEqual(ours.slice(-12).map(entry => entry.shape), SOLVERS)
  const keys = [...automagikRoster({ unfold: true })].map(entry => entry.key)
  assert.equal(new Set(keys).size, keys.length)
})

// The roster as the chooser lays it out: sections of tiles in rows of `columns`, each section
// starting a row under its heading.
function layout(sections, columns) {
  const boxes = []
  let top = 0
  for (const count of sections) {
    top += 26
    for (let index = 0; index < count; index += 1) boxes.push({ top: top + Math.floor(index / columns) * 96, left: (index % columns) * 96 })
    top += Math.ceil(count / columns) * 96 + 20
  }
  return boxes
}

test('Arrow Down and Up cross the section break by column, a short last row included', () => {
  // Automagik's 24 tiles then the twelve Solvers, seven to a row: Automagik's last row holds three.
  const boxes = layout([24, 12], 7)
  const down = at => tileBeyond(boxes, at, 1)
  const up = at => tileBeyond(boxes, at, -1)
  // Inside a section: one row down, same column.
  assert.equal(down(0), 7)
  assert.equal(up(7), 0)
  // Above the short row: the nearest tile of that row, not a tile of the next section.
  assert.equal(down(14), 21)
  assert.equal(down(15), 22)
  assert.equal(down(16), 23)
  assert.equal(down(19), 23)
  // From the short row into the Solvers: their first row, same column.
  assert.equal(down(21), 24)
  assert.equal(down(23), 26)
  // And back: the Solvers' first row goes up to the short row; a column past it takes its last tile.
  assert.equal(up(24), 21)
  assert.equal(up(26), 23)
  assert.equal(up(30), 23)
  // The Solvers' own rows: seven, then five.
  assert.equal(down(24), 31)
  assert.equal(down(30), 35)
  assert.equal(up(35), 28)
  // No row beyond: the cursor stays.
  assert.equal(up(3), -1)
  assert.equal(down(33), -1)
  assert.equal(tileBeyond(boxes, -1, 1), -1)
  // Six to a row, Automagik's 24 fill their rows: the Solvers start right under them.
  const even = layout([24, 12], 6)
  assert.equal(tileBeyond(even, 20, 1), 26)
  assert.equal(tileBeyond(even, 26, -1), 20)
})

test('the cursor starts on what the Bot wears now', () => {
  const key = bot => currentKey(bot, lookOf(bot))
  assert.equal(key({ id: 'b', avatar: { shape: 'star' } }), 'shape:star')
  assert.equal(key({ id: 'b', avatar: { shape: 'cactus' } }), 'shape:cactus')
  assert.equal(key({ id: 'b', color: 'deepseek', avatar: { shape: 'octopus' } }), 'omni')
  assert.equal(key({ id: 'g', kind: 'genie' }), 'pet:builtin:genie-clay')
  const saved = JSON.parse(JSON.stringify({ id: 'g', kind: 'genie', avatar: { pet: automagikRoster()[2].pet } }))
  assert.equal(key(saved), 'pet:builtin:automagik')
  assert.equal(key({ id: 'b', avatar: { pet: { source: 'team', id: 'sayo', version: 2 } } }), 'pet:team:sayo')
  assert.equal(key({ id: 'b', avatar: { image: 'data:image/png;base64,AA==' } }), 'photo')
})

test('the merged Solver chooser keeps the catalogue characters in order', () => {
  assert.deepEqual([...solverTiles()].map(entry => entry.shape), CATALOGUE)
  assert.ok([...solverTiles()].every(entry => entry.kind === 'shape' && entry.key === `shape:${entry.shape}` && entry.line === 'Automagik character'))
})

// Keep hook state between draws and connect tile focus to the chooser's DOM handlers.
function chooser(bot, { importAvatars, avatarImage = async () => '' } = {}) {
  const slots = []
  let at = 0
  const layoutEffects = []
  const focusedSwatches = []
  let pending
  let closed = 0
  const slot = (make) => { const index = at; at += 1; if (!(index in slots)) slots[index] = make(); return index }
  const stub = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState: (initial) => {
      const index = slot(() => (typeof initial === 'function' ? initial() : initial))
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef: current => slots[slot(() => ({ current }))],
    useMemo: make => make(), useEffect() {},
    useLayoutEffect: (effect, deps) => {
      const index = slot(() => ({}))
      const previous = slots[index]
      if (!deps || !previous.deps || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        layoutEffects.push(() => {
          previous.cleanup?.()
          slots[index] = { deps, cleanup: effect() }
        })
      }
    },
    Fragment: 'fragment',
  }
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, URLSearchParams, document: { body: {} }, setTimeout: () => 0,
    CSS: { escape: value => value }, HTMLInputElement: class {}, HTMLSelectElement: class {},
    require: name => (name === 'react' ? stub : { createPortal: node => node }),
  })
  const saved = []
  const used = []
  const never = () => new Promise(() => {})
  const actions = {
    pets: never, avatarLibrary: never, petsBrowse: never, importAvatars,
    updateBot: async (id, patch) => { saved.push(JSON.parse(JSON.stringify([id, patch]))) },
    petUse: (...args) => { used.push(JSON.parse(JSON.stringify(args))); return never() },
  }
  const walk = (node, found = []) => {
    if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
    if (node === null || node === undefined || typeof node !== 'object') return found
    found.push(node)
    walk(node.props?.children, found)
    return found
  }
  const draw = (next = bot) => {
    bot = next
    at = 0
    const nodes = walk(module.exports.CharacterSelect({
      bot, actions, avatarImage, run: promise => (pending = promise), onClose: () => { closed += 1 },
    }))
    const renderedTiles = tiles(nodes).map(tile => ({
      dataset: { key: tile.props['data-key'] },
      focus: () => tile.props.onFocus({ currentTarget: { matches: selector => selector === ':focus-visible' } }),
    }))
    nodes.find(node => node.props.className === 'bt-cs-scroll').props.ref.current = {
      querySelectorAll: () => renderedTiles,
      querySelector: selector => renderedTiles.find(tile => selector === `[data-key="${tile.dataset.key}"]`),
    }
    const colors = nodes.find(node => node.props.className === 'bt-cs-colors')
    if (colors?.props.ref) {
      colors.props.ref.current = {
        lastElementChild: { focus: () => focusedSwatches.push(colors.props.children.at(-1).props['aria-label']) },
      }
    }
    for (const effect of layoutEffects.splice(0)) effect()
    return nodes
  }
  const key = (nodes, key, target = {}, modifiers = {}) => {
    let prevented = false
    nodes[0].props.onKeyDown({ key, target, ...modifiers, preventDefault() { prevented = true }, stopPropagation() {} })
    return prevented
  }
  const upload = (nodes) => {
    const file = nodes.find(node => node.type === 'input' && node.props.type === 'file')
    file.props.onChange({ target: { files: [{ name: 'avatar.png' }] } })
    return pending
  }
  return { draw, key, saved, used, upload, focusedSwatches, registerShape: module.exports.registerShape, get closed() { return closed } }
}
const headings = nodes => nodes.filter(node => node.type === 'h3').map(node => node.props.children[0])
const tiles = nodes => nodes.filter(node => node.type === 'button' && node.props.className === 'bt-cs-tile')
const keysOf = nodes => tiles(nodes).map(tile => tile.props['data-key'])
const SOLVER_KEYS = SOLVERS.map(shape => `shape:${shape}`)
const stageName = nodes => nodes.find(node => node.props?.className === 'bt-cs-name').props.children[0]
const solverBot = { id: 'b', name: 'Fixture', role: SOLVER_DESCRIPTION, instructions: solverInstructions(), avatar: { shape: 'frog' }, color: 'red' }
const chooseButton = nodes => nodes.find(node => node.props.className === 'bt-cs-go')
const tileOf = (nodes, shape) => tiles(nodes).find(tile => tile.props['data-key'] === `shape:${shape}`)
const focusTile = (nodes, shape) => tileOf(nodes, shape).props.onFocus({ currentTarget: { matches: selector => selector === ':focus-visible' } })

test('a regular Bot\'s chooser draws the shared catalogue in its Automagik section', () => {
  const nodes = chooser({ id: 'b', name: 'W', role: 'Writer', avatar: { shape: 'moon' }, color: 'red' }).draw()
  assert.deepEqual(headings(nodes), ['Your pets', 'Automagik', 'codex-pets.net'])
  assert.deepEqual(keysOf(nodes), ['pet:builtin:genie-clay', 'omni', 'pet:builtin:automagik', 'pet:builtin:wisp', ...SHAPE_KEYS])
  assert.deepEqual(tiles(nodes).filter(tile => tile.props['aria-pressed']).map(tile => tile.props['data-key']), ['shape:moon'])
  assert.equal(stageName(nodes), 'Moon')
})

test('a Solver Bot\'s chooser draws the shared shapes under Automagik without Omni, photos or pets', () => {
  const nodes = chooser({ ...solverBot, avatar: { shape: 'moon' } }).draw()
  assert.deepEqual(headings(nodes), ['Your pets', 'Automagik'])
  const section = nodes.find(node => node.type === 'section' && node.props.children[0]?.type === 'h3' && node.props.children[0].props.children[0] === 'Automagik')
  const [heading, grid] = section.props.children
  assert.equal(heading.props.className, 'bt-cs-label')
  assert.equal(grid.props.className, 'bt-cs-grid')
  assert.deepEqual(grid.props.children.map(tile => tile.props['data-key']), CATALOGUE_KEYS)
  assert.deepEqual(keysOf(nodes).slice(0, 2), ['shape:whale', 'shape:octopus'])
  assert.deepEqual(keysOf(nodes).filter(key => SOLVER_KEYS.includes(key)), SOLVER_KEYS)
  assert.equal(keysOf(nodes).length, 33)
  assert.deepEqual(tiles(nodes).filter(tile => tile.props['aria-pressed']).map(tile => tile.props['data-key']), ['shape:moon'])
  assert.equal(stageName(nodes), 'Moon')
  // It wears one: that tile is the pressed one, and the stage shows it.
  const worn = chooser({ ...solverBot, avatar: { shape: 'octopus' } }).draw()
  assert.deepEqual(tiles(worn).filter(tile => tile.props['aria-pressed']).map(tile => tile.props['data-key']), ['shape:octopus'])
  assert.equal(stageName(worn), 'Octopus')
})

test('a Solver choosing the octopus previews and saves a catalogue color instead of legacy DeepSeek', () => {
  for (const [storedColor, expectedColor] of [['deepseek', defaultColor(solverBot.id)], ['red', 'red']]) {
    const { draw, saved } = chooser({ ...solverBot, color: storedColor })
    const opening = draw()
    assert.equal(tileOf(opening, 'octopus').props.children[0].props.children[0].props.color, expectedColor)
    tileOf(opening, 'octopus').props.onClick()
    const nodes = draw()
    assert.equal(stageName(nodes), 'Octopus')
    const fighter = nodes.find(node => node.props.className === 'bt-cs-fighter').props.children[0]
    assert.equal(fighter.props.color, expectedColor)
    chooseButton(nodes).props.onClick()
    assert.deepEqual(saved, [['b', { avatar: { shape: 'octopus' }, color: expectedColor }]])
  }
})

test('a regular Bot that wears a shared character has its tile pressed', () => {
  const nodes = chooser({ id: 'b', name: 'W', role: 'Writer', avatar: { shape: 'cactus' }, color: 'red' }).draw()
  assert.deepEqual(tiles(nodes).filter(tile => tile.props['aria-pressed'] === true).map(tile => tile.props['data-key']), ['shape:cactus'])
  assert.deepEqual(headings(nodes), ['Your pets', 'Automagik', 'codex-pets.net'])
  assert.deepEqual(keysOf(nodes).filter(key => SOLVER_KEYS.includes(key)), SOLVER_KEYS)
})

test('a regular Bot wearing a Solver character previews the stored character and Choose saves only the new color', () => {
  const { draw, saved } = chooser({ id: 'b', name: 'W', role: 'Writer', avatar: { shape: 'cactus' }, color: 'red' })
  let nodes = draw()
  assert.equal(stageName(nodes), 'Cactus')
  const colors = () => nodes.filter(node => node.type === 'button' && node.props.className === 'bt-cs-color')
  assert.deepEqual(colors().filter(button => button.props['aria-pressed']).map(button => button.props['aria-label']), ['Red'])
  colors().find(button => button.props['aria-label'] === 'Blue').props.onClick()
  nodes = draw()
  assert.equal(stageName(nodes), 'Cactus')
  assert.deepEqual(colors().filter(button => button.props['aria-pressed']).map(button => button.props['aria-label']), ['Blue'])
  assert.deepEqual(keysOf(nodes).filter(key => SOLVER_KEYS.includes(key)), SOLVER_KEYS)
  assert.deepEqual(saved, [])
  const choose = nodes.find(node => node.type === 'button' && node.props.className === 'bt-cs-go')
  assert.ok(!choose.props.disabled)
  choose.props.onClick()
  assert.deepEqual(saved, [['b', { color: 'blue' }]])
})

test('an Unfold Bot wears no character: while its pet list loads the stage is not given its id\'s shape', () => {
  // The Unfold pet joins the roster only once the pet list answers; here it never does.
  const { draw, saved, used } = chooser({ id: 'u', name: 'U', kind: 'unfold' })
  const nodes = draw()
  assert.equal(stageName(nodes), 'Genie')
  assert.deepEqual(nodes.filter(node => node.type === 'button' && node.props.className === 'bt-cs-color'), [])
  assert.deepEqual(tiles(nodes).filter(tile => tile.props['aria-pressed'] === true), [])
  nodes.find(node => node.type === 'button' && node.props.className === 'bt-cs-go').props.onClick()
  // An untouched Choose keeps the Unfold look.
  assert.deepEqual(saved, [])
  assert.deepEqual(used, [])
  // The same with a shape stored under it.
  const stored = chooser({ id: 'u', name: 'U', kind: 'unfold', avatar: { shape: 'moon' } })
  assert.equal(stageName(stored.draw()), 'Genie')
})

test('the octopus in a color other than Omni\'s stays on stage without a tile', () => {
  const { draw, saved, used } = chooser({ id: 'b', name: 'O', avatar: { shape: 'octopus' }, color: 'red' })
  const nodes = draw()
  assert.equal(stageName(nodes), 'Octopus')
  assert.deepEqual(tiles(nodes).filter(tile => tile.props['aria-pressed'] === true), [])
  assert.ok(!keysOf(nodes).includes('shape:octopus'))
  nodes.find(node => node.type === 'button' && node.props.className === 'bt-cs-go').props.onClick()
  assert.deepEqual(saved, [])
  assert.deepEqual(used, [])
})

test('D2 G1 a Solver pin makes the Solvers available without the Solver description', () => {
  const nodes = chooser({ id: 'b', name: 'Research', role: 'Researcher',
    roles: [{ id: 'solver', version: '3.1.2', attachedAt: '2026-11-24T00:00:00Z', grants: [] }] }).draw()
  assert.deepEqual(headings(nodes), ['Your pets', 'Automagik'])
  assert.ok(SOLVER_KEYS.every(key => keysOf(nodes).includes(key)))
})

test('a Solver wearing a photo gets only catalogue tiles and Default look replaces the complete avatar', () => {
  const ui = chooser({ ...solverBot, avatar: { shape: 'moon', image: 'data:image/png;base64,AA==' } })
  const nodes = ui.draw()
  assert.deepEqual(headings(nodes), ['Your pets', 'Automagik'])
  assert.deepEqual(keysOf(nodes), CATALOGUE_KEYS)
  assert.ok(!nodes.some(node => node.type === 'button' && node.props.children.includes('Add photos')))
  nodes.find(node => node.type === 'button' && node.props.children.includes('Default look')).props.onClick()
  assert.deepEqual(ui.saved, [['b', { avatar: { shape: 'antenna' } }]])
})

test('Description Solver by itself gives the ordinary chooser', () => {
  const nodes = chooser({ ...solverBot, instructions: '', avatar: { shape: 'moon' } }).draw()
  assert.deepEqual(headings(nodes), ['Your pets', 'Automagik', 'codex-pets.net'])
  assert.deepEqual(keysOf(nodes).filter(key => SOLVER_KEYS.includes(key)), SOLVER_KEYS)
})

test('a tile choice is discarded when identity changes and does not revive on restoration', () => {
  const ui = chooser(solverBot)
  tileOf(ui.draw(), 'cactus').props.onClick()
  const ordinary = ui.draw({ ...solverBot, instructions: '', reviewerId: undefined })
  assert.equal(stageName(ordinary), 'Cactus')
  chooseButton(ordinary).props.onClick()
  chooseButton(ui.draw(solverBot)).props.onClick()
  assert.deepEqual(ui.saved, [])
})

test('mount focus alone saves nothing and an arrow move chooses a character', () => {
  const ui = chooser({ ...solverBot, avatar: { shape: 'cactus' } })
  const nodes = ui.draw()
  chooseButton(nodes).props.onClick()
  assert.deepEqual(ui.saved, [])
  ui.key(nodes, 'ArrowRight')
  chooseButton(ui.draw()).props.onClick()
  assert.deepEqual(ui.saved, [['b', { avatar: { shape: 'bulb' }, color: 'red' }]])
})

test('Shift+Tab over earlier tiles to a swatch recolors without choosing a tile', () => {
  const ui = chooser(solverBot)
  let nodes = ui.draw()
  const buttons = () => nodes.filter(node => node.type === 'button' && !node.props.disabled)
  const from = buttons().findIndex(node => node.props['data-key'] === 'shape:frog')
  const to = buttons().findIndex(node => node.props.className === 'bt-cs-color' && node.props['aria-label'] === 'Blue')
  assert.ok(to >= 0 && from > to)
  // The stage precedes the roster. Walk the browser's backwards focus order.
  for (let index = from; index > to; index -= 1) {
    ui.key(nodes, 'Tab', { dataset: { key: buttons()[index].props['data-key'] } }, { shiftKey: true })
    buttons()[index - 1].props.onFocus?.({ currentTarget: { matches: selector => selector === ':focus-visible' } })
    nodes = ui.draw()
  }
  assert.equal(stageName(nodes), 'Whale') // Revisit when the NQ1 Solver chooser tile is built.
  buttons()[to].props.onClick()
  chooseButton(ui.draw()).props.onClick()
  assert.deepEqual(ui.saved, [['b', { color: 'blue' }]])
})

test('Enter saves its target tile and Space explicitly chooses one before focus moves', () => {
  const direct = chooser(solverBot)
  direct.key(direct.draw(), 'Enter', { dataset: { key: 'shape:cactus' } })
  assert.deepEqual(direct.saved, [['b', { avatar: { shape: 'cactus' }, color: 'red' }]])
  const staged = chooser(solverBot)
  staged.key(staged.draw(), ' ', { dataset: { key: 'shape:cactus' } })
  focusTile(staged.draw(), 'bulb')
  staged.key(staged.draw(), 'Enter')
  assert.deepEqual(staged.saved, [['b', { avatar: { shape: 'cactus' }, color: 'red' }]])
})

test('the chooser stages the stored character before and after Solver identity returns', () => {
  const ui = chooser({ ...solverBot, instructions: '' })
  const ordinary = ui.draw()
  assert.equal(stageName(ordinary), 'Frog')
  assert.deepEqual(tiles(ordinary).filter(tile => tile.props['aria-pressed']).map(tile => tile.props['data-key']), ['shape:frog'])
  chooseButton(ordinary).props.onClick()
  assert.deepEqual(ui.saved, [])
  const restored = ui.draw(solverBot)
  assert.equal(stageName(restored), 'Frog')
  assert.equal(tileOf(restored, 'frog').props['aria-pressed'], true)
})

test('untouched Choose and Enter keep the color from the latest roster snapshot', () => {
  for (const commit of [(ui, nodes) => chooseButton(nodes).props.onClick(), (ui, nodes) => ui.key(nodes, 'Enter')]) {
    const ui = chooser(solverBot)
    ui.draw()
    const nodes = ui.draw({ ...solverBot, color: 'blue' })
    commit(ui, nodes)
    assert.deepEqual(ui.saved, [])
    assert.equal(ui.closed, 1)
    assert.equal(nodes.find(node => node.props.className === 'bt-cs-color' && node.props['aria-label'] === 'Blue').props['aria-pressed'], true)
  }
})

test('Shift+Tab from a stored shape leaves earlier library tiles reachable', () => {
  const ui = chooser({ ...solverBot, instructions: '' })
  const nodes = ui.draw()
  assert.equal(stageName(nodes), 'Frog')
  const key = tileOf(nodes, 'frog').props['data-key']
  assert.equal(ui.key(nodes, 'Tab', { dataset: { key } }, { shiftKey: true }), false)
  assert.deepEqual(ui.focusedSwatches, [])
  const stage = ui.draw()
  assert.equal(stageName(stage), 'Frog')
  stage.find(node => node.props.className === 'bt-cs-color' && node.props['aria-label'] === 'Blue').props.onClick()
  chooseButton(ui.draw()).props.onClick()
  assert.deepEqual(ui.saved, [['b', { color: 'blue' }]])
})

test('a registered ordinary shape stays on stage without a chooser tile', () => {
  const ui = chooser({ id: 'b', name: 'Fixture', avatar: { shape: 'plugin-shape' } })
  const unregister = ui.registerShape('plugin-shape', {
    label: 'Plugin shape', body: paint => `<circle fill="${paint}" r="10"/>`, eyes: { at: [[36, 50], [64, 50]] },
  })
  try {
    const nodes = ui.draw()
    assert.equal(stageName(nodes), 'Plugin shape')
    assert.ok(!tileOf(nodes, 'plugin-shape'))
  } finally {
    unregister()
  }
})

const uploadedImage = 'data:image/png;base64,AA=='
function pendingUpload() {
  const started = Promise.withResolvers()
  const imported = Promise.withResolvers()
  const ordinary = { ...solverBot, instructions: '', avatar: { shape: 'star' } }
  const ui = chooser(ordinary, {
    avatarImage: async () => uploadedImage,
    importAvatars: () => { started.resolve(); return imported.promise },
  })
  const done = ui.upload(ui.draw())
  return { ui, ordinary, started: started.promise, finish: () => { imported.resolve({}); return done } }
}

test('a photo import in flight cannot change a Bot that became a Solver', async () => {
  const { ui, started, finish } = pendingUpload()
  await started
  assert.deepEqual(headings(ui.draw(solverBot)), ['Your pets', 'Automagik'])
  await finish()
  assert.deepEqual(ui.saved, [])
  assert.equal(ui.closed, 0)
})

test('a photo import in flight uses the latest avatar of the same ordinary Bot', async () => {
  const { ui, ordinary, started, finish } = pendingUpload()
  await started
  ui.draw({ ...ordinary, avatar: { shape: 'moon' } })
  await finish()
  assert.deepEqual(ui.saved, [['b', { avatar: { shape: 'moon', image: uploadedImage } }]])
  assert.equal(ui.closed, 1)
})

test('untouched Choose closes an ordinary photo chooser with zero writes', () => {
  const ui = chooser({ id: 'b', name: 'Fixture', avatar: { image: uploadedImage } })
  const nodes = ui.draw()
  assert.equal(stageName(nodes), 'Photo')
  const button = chooseButton(nodes)
  assert.equal(button.props.disabled, false)
  button.props.onClick()
  assert.deepEqual(ui.saved, [])
  assert.equal(ui.closed, 1)
})
