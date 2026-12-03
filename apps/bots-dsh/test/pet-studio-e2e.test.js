import assert from 'node:assert/strict'
import { File } from 'node:buffer'
import { readFileSync, readdirSync } from 'node:fs'
import { mkdir, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { PNG } from 'pngjs'

async function optionalModule(path) {
  const url = new URL(path, import.meta.url)
  return import(url).catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === url.href) return {}
    throw error
  })
}

const { fixture } = await optionalModule('./caller-fixture.js')
const { createImageGen, OPENAI_RECORD, OPENAI_IMAGES } = await optionalModule('../src/host/imagegen.js')
const { SOLVER_DESCRIPTION, solverInstructions } = await optionalModule('../src/shared/solver-method.js')

// Bundle the existing public views against the React instance supplied by DSH's module loader.
const plugin = dirname(dirname(fileURLToPath(import.meta.url)))
const harness = process.env.DSH_HARNESS
const require = createRequire(join(harness, 'package.json'))
const { JSDOM } = require('jsdom')
const assets = join(harness, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/assets')
const frontend = readFileSync(join(assets, readdirSync(assets).find(name => /^index-.*\.js$/.test(name))), 'utf8')
const seed = /function (\w+)\(\)\{return\{react:[\s\S]*?\}\}/.exec(frontend)
assert.ok(seed, 'the declared native harness supplies its React seed factory')
const seedsBuild = await build({
  stdin: { contents: `${frontend.slice(0, seed.index + seed[0].length)}; globalThis.nativeSeeds = ${seed[1]}();`, resolveDir: assets },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})
const seedDom = new JSDOM('<!doctype html><body></body>')
const denyFetch = () => { throw new Error('Unexpected network access') }
const seedContext = {
  window: seedDom.window, document: seedDom.window.document, navigator: seedDom.window.navigator,
  MutationObserver: seedDom.window.MutationObserver, fetch: denyFetch, console, setTimeout, clearTimeout,
  performance, TextEncoder, TextDecoder,
}
runInNewContext(seedsBuild.outputFiles[0].text, seedContext)
const nativeRequire = name => seedContext.nativeSeeds[name] ?? require(name)
const React = nativeRequire('react')
const { createRoot } = nativeRequire('react-dom/client')
const { flushSync } = nativeRequire('react-dom')
const { outputFiles } = await build({
  stdin: { resolveDir: plugin, contents: [
    "export { CharacterSelect } from './src/client/character-select.js'",
    "export { CreateBot } from './src/client/create-bot.js'",
    "export { call } from './src/client/api.js'",
    "export { clientErrors } from './src/client/diagnostics.js'",
  ].join('\n') },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const canary = 'CANARY-PRIVATE-7741'
const ink = [48, 35, 25, 255]
function rectangle(image, x, y, width, height, color = ink) {
  for (let row = y; row < y + height; row++) {
    for (let col = x; col < x + width; col++) image.data.set(color, (row * image.width + col) * 4)
  }
}

function art() {
  const first = new PNG({ width: 200, height: 200 })
  const second = new PNG({ width: 200, height: 200 })
  const sheet = new PNG({ width: 400, height: 400 })
  const pose = (image, x, y, asleep = false, extraWidth = 0) => {
    rectangle(image, x + 81 - extraWidth, y + 35, 38 + 2 * extraWidth, 125)
    rectangle(image, x + 69, y + 41, 21, 37)
    rectangle(image, x + 95, y + 159, 13, 8)
    rectangle(image, x + 102, y + 62, 9, 3, asleep ? [219, 177, 98, 255] : [250, 230, 174, 255])
  }
  pose(first, 0, 0, false, 2)
  pose(second, 0, 0)
  pose(sheet, 0, 0)
  rectangle(sheet, 117, 83, 34, 13)
  pose(sheet, 200, 0)
  rectangle(sheet, 272, 83, 13, 13)
  pose(sheet, 0, 200, false, 2)
  pose(sheet, 200, 200, true)
  const ref = new PNG({ width: 24, height: 24 })
  rectangle(ref, 0, 0, 24, 24)
  return Object.fromEntries(Object.entries({ first, second, sheet, ref }).map(([id, image]) => [id, PNG.sync.write(image)]))
}

async function host(t, { references = false, key = false, refuse = false } = {}) {
  const png = art()
  const calls = [], openai = [], requests = [], warnings = []
  const network = t.mock.method(globalThis, 'fetch', denyFetch)
  const answer = image => ({ base64: image.toString('base64') })
  const service = {
    imageAccess: async () => ({ ready: true, signedIn: true, accountGeneration: 7 }),
    status: async () => ({ agents: [
      { id: 'acp-codex', installed: true, signedIn: true },
      { id: 'acp-claude', installed: true, signedIn: true },
      { id: 'acp-antigravity', installed: true, signedIn: true },
    ] }),
    generateImage: async input => { calls.push(['draw', input]); return answer(png.second) },
    editImage: async input => {
      calls.push(['edit', input])
      if (references && calls.length === 1) return answer(png.first)
      if (references && calls.length === 2) return answer(png.second)
      assert.deepEqual(Buffer.from(input.image.base64, 'base64'), png.second)
      return answer(png.sheet)
    },
  }
  const f = fixture(t, {
    seed: team => {
      team.bots.a.name = 'Test Bot'
      delete team.bots.b
    },
    beforeLoad: rt => { rt.codexHome = join(rt.home, 'codex') },
  })
  const workspace = join(f.rt.home, 'workspace')
  await Promise.all([mkdir(workspace), mkdir(f.rt.codexHome)])
  const get = f.ctx.get
  f.ctx.get = name => name === 'acpAgents' ? service : get.call(f.ctx, name)
  f.rt.catalog = async () => []
  f.rt.images = createImageGen({
    codex: () => service, credentials: () => key ? {
      readRecord: async id => id === OPENAI_RECORD ? { kind: 'api-key', key: 'fake-openai-record' } : undefined,
    } : undefined,
    folder: () => workspace, warn: (...args) => warnings.push(args),
    fetch: async (url, request) => {
      assert.equal(url, OPENAI_IMAGES)
      openai.push(JSON.parse(request.body))
      return refuse ? Response.json({ error: { message: canary } }, { status: 401 })
        : Response.json({ data: [{ b64_json: answer(png.second).base64 }] })
    },
  })
  await f.start()
  const fetch = (path, init) => {
    assert.equal(path, 'api/omni-ui')
    requests.push(JSON.parse(init.body))
    return f.routes.get('/api/omni-ui').fetch(new Request('http://localhost/' + path, init))
  }
  return { ...f, calls, openai, png, fetch, network, requests, warnings, workspace }
}

function mount(t, host, { quiet = false } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="mount"></div></body>', { url: 'http://localhost', pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  window.matchMedia = () => ({ matches: quiet, addEventListener() {}, removeEventListener() {} })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  // jsdom has no image decoder or canvas surface. Keep the real intake code and provide
  // those browser operations for the small synthetic PNG, plus track the lifetime of URLs.
  const urls = new Map()
  let nextUrl = 0
  const urlApi = class extends URL {
    static createObjectURL(blob) {
      const url = 'blob:http://localhost/studio-test-' + (++nextUrl)
      urls.set(url, blob)
      return url
    }
    static revokeObjectURL(url) { urls.delete(url) }
  }
  class Image {
    set src(url) {
      this.blob = urls.get(url)
      this.blob.arrayBuffer().then(bytes => {
        const { width, height } = PNG.sync.read(Buffer.from(bytes))
        this.naturalWidth = width
        this.naturalHeight = height
        this.onload?.()
      }, () => this.onerror?.())
    }
  }
  window.HTMLCanvasElement.prototype.getContext = function () {
    return { drawImage: image => { this.raster = image.blob } }
  }
  window.HTMLCanvasElement.prototype.toBlob = function (callback) {
    callback(new Blob([this.raster], { type: 'image/png' }))
  }
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, fetch: host.fetch,
    require: name => name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null } : nativeRequire(name),
    window, document, navigator: window.navigator, localStorage: window.localStorage, matchMedia: window.matchMedia,
    URL: urlApi, URLSearchParams, Blob, Image, AbortController, atob, btoa,
    CSS: { escape: key => key.replace(/:/g, '\\:') },
    HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    setTimeout, clearTimeout, setInterval, clearInterval, console, performance,
  })
  const { CharacterSelect, CreateBot, call, clientErrors } = module.exports
  const actions = {
    pets: () => call('pets'),
    petUse: (botId, source, id) => call('pet-use', { botId, source, id }),
    createBot: payload => call('create-bot', payload),
    avatarLibrary: async () => ({ items: [] }),
  }
  const root = createRoot(document.querySelector('#mount'))
  t.after(() => { flushSync(() => root.unmount()); dom.window.close() })
  const h = React.createElement
  let chooserCloses = 0, botCloses = 0
  const created = []
  const choose = (bot = host.rt.botOf('a')) => flushSync(() => root.render(h(CharacterSelect, {
    bot, actions, onClose: () => { chooserCloses++ }, run: promise => promise,
  })))
  const create = (name = 'Test Bot Two') => flushSync(() => root.render(h(CreateBot, {
    key: name, actions, roster: { bots: Object.values(host.rt.state.bots), rooms: [], prefs: {} },
    start: { name }, onBack: () => { botCloses++ }, onCreated: bot => created.push(bot),
  })))
  const studio = () => document.querySelector('[role="dialog"][aria-label="Create a character"]')
  const button = (label, node = studio() ?? document) => [...node.querySelectorAll('button')]
    .find(item => item.textContent.trim() === label || item.getAttribute('aria-label') === label)
  const click = node => {
    assert.ok(node, 'expected an action to be rendered')
    flushSync(() => node.click())
  }
  const input = (node, value) => flushSync(() => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set
    setter.call(node, value)
    node.dispatchEvent(new window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  const press = (key, { shiftKey = false, target = document.activeElement } = {}) => {
    const event = new window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
    flushSync(() => target.dispatchEvent(event))
    return event
  }
  const upload = (name = 'reference.png') => {
    const field = studio().querySelector('input[type="file"]')
    Object.defineProperty(field, 'files', { value: [new File([host.png.ref], name, { type: 'image/png' })] })
    flushSync(() => field.dispatchEvent(new window.Event('change', { bubbles: true })))
  }
  const open = () => {
    const trigger = button('Create with AI', document)
    assert.ok(trigger, 'Create with AI opens the studio from the mounted view')
    trigger.focus()
    click(trigger)
    assert.ok(studio())
    return trigger
  }
  const describe = value => input(studio().querySelector('[aria-label="Describe your character"]'), value)
  return { document, choose, create, studio, button, click, input, press, upload, open, describe,
    created, clientErrors, urls, chooserCloses: () => chooserCloses, botCloses: () => botCloses }
}

async function until(find, label, timeout = 5_000) {
  const end = Date.now() + timeout
  do {
    const found = find()
    if (found) return found
    await delay(15)
  } while (Date.now() < end)
  assert.fail(label)
}
const drawn = (ui, count) => until(() => {
  const tiles = [...ui.studio().querySelectorAll('.bt-cs-tile[aria-pressed]')]
  return tiles.length === count && !ui.button('Stop') && tiles
}, 'the concept tiles did not appear')
const drawer = ui => ui.studio().querySelector('select[aria-label="Draw with"]')
const readyToDraw = ui => until(() => !ui.button('Draw').disabled, 'Draw did not become available')
const preview = ui => until(() => ui.button('Hatch'), 'the checked preview did not appear', 65_000)
const pet = id => ({ source: 'team', id, version: 2, sleep: true })

test('Flow A draws from one reference, checks and hatches the chosen concept, then wears it', { timeout: 75_000 }, async t => {
  const f = await host(t, { references: true })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  ui.describe('A small asymmetric test character')
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  await readyToDraw(ui)
  assert.equal(drawer(ui).value, 'acp-codex')
  assert.match(drawer(ui).querySelector('option[value="acp-claude"]:disabled').textContent, /Claude Code.*Can't draw/)
  assert.match(drawer(ui).querySelector('option[value="acp-antigravity"]:disabled').textContent, /Not checked here yet/)
  ui.click(ui.button('Draw'))
  const concepts = await drawn(ui, 2)
  ui.click(concepts[1])
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  assert.deepEqual(f.calls.map(([kind]) => kind), ['edit', 'edit', 'edit'])
  assert.equal(f.calls[0][1].accountGeneration, 7)
  assert.deepEqual(PNG.sync.read(Buffer.from(f.calls[0][1].image.base64, 'base64')).data, PNG.sync.read(f.png.ref).data)
  assert.equal(f.calls[0][1].image.base64, f.calls[1][1].image.base64)
  assert.deepEqual(Buffer.from(f.calls[2][1].image.base64, 'base64'), f.png.second)
  for (const label of ['On light', 'On dark']) {
    const card = [...ui.studio().querySelectorAll('h3')].find(node => node.textContent === label).parentElement
    assert.deepEqual([...card.querySelectorAll('.bt-pet')].map(sprite => sprite.style.height), ['48px', '256px'])
  }
  for (const pose of ['Idle', 'Waving', 'Jumping', 'Failed', 'Running', 'Sleep', 'Look']) assert.ok(ui.button(pose), pose)
  ui.input(ui.studio().querySelector('input[aria-label="Name"]'), 'Test Pal')
  ui.click(ui.button('Hatch'))
  const tile = await until(() => ui.document.querySelector('[data-key="pet:team:test-pal"]'), 'the saved pet did not appear')
  assert.match(tile.textContent, /Test Pal.*Made by you/)
  assert.equal(ui.document.activeElement, tile)
  assert.equal(tile.getAttribute('data-focus'), 'true')
  await until(() => ui.urls.size === 0, 'the preview kept object URLs after Hatch')
  ui.click(ui.button('Choose'))
  await until(() => f.saved().bots.a.avatar?.pet, 'Choose did not wear the pet')
  assert.deepEqual(f.saved().bots.a.avatar.pet, pet('test-pal'))
  assert.deepEqual((await readdir(join(f.rt.home, 'pets', 'test-pal'))).sort(), ['pet.json', 'sleep.webp', 'spritesheet.webp', 'studio'])
  assert.deepEqual(await readdir(f.workspace), [])
  assert.deepEqual(await readdir(f.rt.codexHome), [])
  assert.equal(f.network.mock.callCount(), 0)
})

test('Flow B hatches from Create Bot and a second new Bot can wear the saved pet', { timeout: 75_000 }, async t => {
  const f = await host(t)
  const ui = mount(t, f)
  ui.create()
  ui.open()
  ui.describe('A small test character')
  await readyToDraw(ui)
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  const [concept] = await drawn(ui, 1)
  ui.click(concept)
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  assert.deepEqual(f.calls.map(([kind]) => kind), ['draw', 'edit'])
  assert.equal(f.calls[0][1].image, undefined)
  assert.deepEqual(Buffer.from(f.calls[1][1].image.base64, 'base64'), f.png.second)
  ui.input(ui.studio().querySelector('input[aria-label="Name"]'), 'Test Friend')
  ui.click(ui.button('Hatch'))
  const wearing = () => ui.document.querySelector('.bt-create-preview .bt-pet-cell')?.style.backgroundImage.includes('test-friend')
  await until(() => !ui.studio() && wearing(), 'Create Bot did not preview the new pet')
  ui.click(ui.button('Create'))
  const first = await until(() => ui.created[0], 'the first Bot was not created')
  assert.deepEqual(f.saved().bots[first.id].avatar.pet, pet('test-friend'))
  ui.create('Test Bot Three')
  ui.click(await until(() => ui.button('Your pets'), 'Your pets did not open from the look bar'))
  ui.click(ui.button('Test Friend'))
  assert.ok(wearing())
  ui.click(ui.button('Create'))
  const next = await until(() => ui.created[1], 'the second Bot was not created')
  assert.deepEqual(f.saved().bots[next.id].avatar.pet, pet('test-friend'))
})

test('the studio traps focus and keys, returns focus, and leaves both parent views open', async t => {
  const f = await host(t)
  const ui = mount(t, f)
  ui.choose()
  const trigger = ui.open()
  // Filter after querying because jsdom groups these selectors by type when using :not().
  const last = [...ui.studio().querySelectorAll('button, textarea, select')]
    .filter(node => !node.hidden && !node.matches(':disabled')).at(-1)
  const first = ui.button('Close')
  first.focus()
  assert.equal(ui.press('Tab', { shiftKey: true }).defaultPrevented, true)
  assert.equal(ui.document.activeElement, last)
  assert.equal(ui.press('Tab').defaultPrevented, true)
  assert.equal(ui.document.activeElement, first)
  const current = ui.document.querySelector('.bt-cs-tile[data-focus="true"]')
  const field = ui.studio().querySelector('textarea')
  field.focus()
  assert.equal(ui.press('Enter').defaultPrevented, false)
  ui.press('ArrowRight')
  assert.equal(ui.document.querySelector('.bt-cs-tile[data-focus="true"]'), current)
  ui.press('Escape')
  await until(() => !ui.studio(), 'Escape did not close the studio')
  assert.equal(ui.document.activeElement, trigger)
  assert.equal(ui.chooserCloses(), 0)
  const add = ui.button('Create a character', ui.document)
  add.focus()
  ui.press('Enter')
  assert.ok(ui.studio())
  ui.press('Escape')
  await until(() => !ui.studio(), 'Escape did not close the studio from the plus tile')
  ui.create()
  const createTrigger = ui.open()
  ui.press('Escape')
  await until(() => !ui.studio(), 'Escape did not close the studio in Create Bot')
  assert.equal(ui.document.activeElement, createTrigger)
  assert.equal(ui.botCloses(), 0)
  assert.ok(ui.document.querySelector('[aria-label="Create Bot"]'))
})

test('a Solver has no studio, and reduced motion keeps the preview on one frame', { timeout: 75_000 }, async t => {
  const f = await host(t)
  const ui = mount(t, f, { quiet: true })
  ui.create()
  ui.open()
  ui.describe('A test character')
  await readyToDraw(ui)
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  const [concept] = await drawn(ui, 1)
  ui.click(concept)
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  assert.ok(ui.button('Hatch'))
  ui.click(ui.button('Running'))
  const sprite = ui.studio().querySelector('.bt-cs-fighter .bt-pet-cell')
  const position = sprite.style.backgroundPosition
  await delay(350)
  assert.equal(sprite.style.backgroundPosition, position)
  ui.press('Escape')
  assert.match(ui.studio().textContent, /Discard this character\?/)
  ui.click(ui.button('Keep editing'))
  assert.ok(ui.button('Hatch'))
  ui.press('Escape')
  ui.click(ui.button('Discard'))
  await until(() => !ui.studio(), 'Discard did not close the studio')
  ui.choose({ ...f.rt.botOf('a'), role: SOLVER_DESCRIPTION, instructions: solverInstructions() })
  assert.equal(ui.button('Create with AI'), undefined)
  assert.equal(ui.button('Create a character'), undefined)
  assert.ok(![...ui.document.querySelectorAll('h3')].some(node => node.textContent === 'Your pets'))
})

test('Draw with binds the selected fake and private text stays out of client diagnostics', async t => {
  const f = await host(t, { key: true, refuse: true, references: true })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  ui.describe('A small ' + canary + ' character')
  await readyToDraw(ui)
  assert.equal(drawer(ui).value, 'acp-codex')
  ui.input(drawer(ui), 'openai')
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  await until(() => ui.studio().textContent.includes('The OpenAI key was refused.'), 'the source refusal did not appear')
  assert.equal(f.openai.length, 1)
  assert.match(f.openai[0].prompt, new RegExp(canary))
  assert.deepEqual(f.calls, [])
  ui.upload(canary + '.png')
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the canary reference did not upload')
  assert.ok(f.requests.some(request => request.endpoint === 'pet-studio-reference' && request.payload.name.includes(canary)))
  ui.input(drawer(ui), 'acp-codex')
  ui.click(ui.button('Draw'))
  await drawn(ui, 1)
  assert.equal(f.openai.length, 1)
  assert.deepEqual(f.calls.map(([kind]) => kind), ['edit'])
  assert.doesNotMatch(JSON.stringify(ui.clientErrors()), new RegExp(canary))
  assert.doesNotMatch(JSON.stringify(f.warnings), new RegExp(canary))
  assert.equal(f.network.mock.callCount(), 0)
})
