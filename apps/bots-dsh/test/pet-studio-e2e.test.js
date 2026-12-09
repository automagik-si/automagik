import assert from 'node:assert/strict'
import { File } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { PNG } from 'pngjs'
import { triskleThreeColours32, triskleThreeColours64 } from '../src/client/art/inline.js'
import { sharedBrowserPage } from './browser-guard.js'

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
    "export { SettingsDialog, SettingsPage, PAGE_ICONS, PageBoundary } from './src/client/settings.js'",
    "export { SettingsCard, setSettingsPages, settingsTarget, SETTINGS_CARD_CSS } from './src/client/settings-card.js'",
    "export { CONNECTORS_PAGE_CSS } from './src/client/connectors-page.js'",
    "export { servedPet } from './src/client/mark.js'",
    "export { call } from './src/client/api.js'",
    "export { clientErrors } from './src/client/diagnostics.js'",
    "export { CHARACTER_SELECT_CSS } from './src/client/character-select.js'",
    "export { IMAGE_CELL_CSS, LogoPaints } from './src/client/image-cell.js'",
    "export { PET_STAGE_CSS } from './src/client/pet-stage.js'",
    "export { PET_STUDIO_CSS } from './src/client/pet-studio.js'",
    "export { SHELL_CSS } from './src/client/styles.js'",
    "export { allThemes, themeCss } from './src/client/themes.js'",
    "export { markArt } from './src/client/clay-art.js'",
  ].join('\n') },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const digest = data => createHash('sha256').update(data).digest('hex')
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

async function host(t, { references = false, key = false, refuse = false, more = false, googleKey = false, nativeReaders = false, readerName = 'Test Reader', catalogReader = more, configureService } = {}) {
  const png = art()
  const calls = [], openai = [], requests = [], warnings = [], agy = [], google = [], reads = []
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
      assert.equal(digest(Buffer.from(input.image.base64, 'base64')), digest(png.second))
      return answer(png.sheet)
    },
  }
  const reader = 'acp-codex/gpt-test'
  const recolor = bytes => {
    const pixels = PNG.sync.read(bytes)
    for (let i = 0; i < pixels.data.length; i += 4) {
      if (pixels.data[i + 3] === 255 && pixels.data[i] === ink[0]) pixels.data[i] = 90
    }
    return PNG.sync.write(pixels)
  }
  if (more) Object.assign(service, {
    asideAccountGeneration: () => 7,
    asideImageSupport: async (id, purpose) => id === 'acp-codex' && purpose === 'memory' ? true : undefined,
    supportsAside: id => id === 'acp-codex',
    answerAside: async request => {
      await request.admit()
      request.check()
      reads.push({ ...await request.readPrompt(), model: request.model, effort: request.effort, untimed: request.untimed })
      return { text: JSON.stringify({ name: 'Test Pal', description: 'A small paper pet', colors: ['#443311'], features: ['Round ears'], style: 'freeform' }) }
    },
    agyImageAccess: async () => ({ ready: true, signedIn: true, accountGeneration: 9 }),
    agyGenerateImage: async input => { agy.push(['draw', input]); return { ...answer(png.second), mimeType: 'image/png' } },
    agyEditImage: async input => {
      agy.push(['edit', input])
      const result = agy.length === 1 ? png.second : agy.length === 2 ? png.sheet
        : recolor(agy.length === 3 ? png.second : png.sheet)
      return { ...answer(result), mimeType: 'image/png' }
    },
  })
  configureService?.(service)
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
  const native = [
    { provider: 'deepseek-official', providerName: 'DeepSeek', id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
    { provider: 'deepseek-official', providerName: 'DeepSeek', id: 'deepseek-pro', name: 'DeepSeek Pro' },
  ].map(model => ({ ...model, ref: model.provider + '/' + model.id }))
  const catalog = [
    ...(catalogReader ? [{ ref: reader, provider: 'acp-codex', providerName: 'Codex', id: 'gpt-test',
      name: readerName, input: ['text', 'image'] }] : []),
    ...(nativeReaders ? native : []),
  ]
  f.rt.cachedCatalog = () => catalog
  f.rt.catalog = async () => catalog
  if (nativeReaders) f.rt.readsImagesStrict = async provider => provider === 'deepseek-official'
  f.rt.images = createImageGen({
    codex: () => service, credentials: () => key || googleKey ? {
      readRecord: async id => {
        if (key && id === OPENAI_RECORD) return { kind: 'api-key', key: 'fake-openai-record' }
        if (googleKey && id === 'llm-pi-ai/google') return { kind: 'api-key', key: 'fake-google-record' }
      },
    } : undefined,
    folder: () => workspace, warn: (...args) => warnings.push(args),
    fetch: async (url, request) => {
      if (googleKey) {
        assert.match(url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/[^/]+:generateContent$/)
        assert.equal(new Headers(request.headers).get('x-goog-api-key'), 'fake-google-record')
        google.push(JSON.parse(request.body))
        return Response.json({ candidates: [{ content: { parts: [
          { inlineData: { mimeType: 'image/png', data: answer(png.second).base64 } },
        ] } }] })
      }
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
  return { ...f, calls, openai, agy, google, reads, reader, png, fetch, network, requests, warnings, workspace, acp: service }
}

function mount(t, host, { quiet = false, storage = {}, route = host.fetch } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="mount"></div></body>', { url: 'http://localhost', pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value)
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
    module, exports: module.exports, fetch: route,
    require: name => name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null } : nativeRequire(name),
    window, document, navigator: window.navigator, localStorage: window.localStorage, matchMedia: window.matchMedia,
    URL: urlApi, URLSearchParams, Blob, Image, AbortController, atob, btoa,
    CSS: { escape: key => key.replace(/:/g, '\\:') },
    HTMLInputElement: window.HTMLInputElement, HTMLSelectElement: window.HTMLSelectElement,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    setTimeout, clearTimeout, setInterval, clearInterval, console, performance,
  })
  const { CharacterSelect, CreateBot, call, clientErrors, servedPet } = module.exports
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
  const studio = () => document.querySelector('[role="dialog"][aria-label="Customized"]')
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
    const trigger = button('Customized', document)
    assert.ok(trigger, 'Customized opens the studio from the mounted view')
    trigger.focus()
    click(trigger)
    assert.ok(studio())
    return trigger
  }
  const describe = value => input(studio().querySelector('[aria-label="Describe your character"]'), value)
  return { document, choose, create, studio, button, click, input, press, upload, open, describe, storage: window.localStorage,
    created, clientErrors, servedPet, urls, exports: module.exports,
    chooserCloses: () => chooserCloses, botCloses: () => botCloses }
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
  return tiles.length === count && !ui.button('Cancel') && tiles
}, 'the concept tiles did not appear')
const picker = ui => ui.studio().querySelector('button[data-studio-picker="model"]')
const drawer = picker
const pickerMenu = ui => ui.document.querySelector('.bt-model-menu[role="dialog"][aria-label="Model"]')
const searchBox = (ui) => pickerMenu(ui).querySelector('[role="combobox"]')
const rowOf = (ui, id) => [...(pickerMenu(ui)?.querySelectorAll('[data-row-id]') ?? [])]
  .find(row => row.dataset.rowId === id)
const openSearch = (ui, query) => {
  ui.click(picker(ui))
  ui.input(searchBox(ui), query)
}
const pickStudio = async (ui, id) => {
  openSearch(ui, id)
  ui.click(await until(() => {
    const row = rowOf(ui, id)
    return row?.getAttribute('aria-disabled') !== 'true' && row
  }, 'the picker did not offer ' + id))
}
const selectedStudioRow = (ui) => {
  const trigger = picker(ui)
  ui.click(trigger)
  const selected = pickerMenu(ui).querySelector('[aria-selected="true"]')?.dataset.rowId
  ui.press('Escape')
  return selected
}
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const flashReader = 'deepseek-official/deepseek-flash'
const readyToDraw = ui => until(() => !ui.button('Draw').disabled, 'Draw did not become available')
const preview = ui => until(() => ui.button('Hatch'), 'the checked preview did not appear', 65_000)
const pet = id => ({ source: 'team', id, version: 2, sleep: true })
const pickerName = (ui) => picker(ui).querySelector('.bt-model-name').textContent
const readyAccess = { ready: true, signedIn: true, accountGeneration: 7 }

test('the Model picker shows its default as individual checks fill in', async t => {
  const quick = deferred(), draw = deferred(), agy = deferred(), read = deferred()
  const f = await host(t, { more: true, nativeReaders: true, catalogReader: false, configureService: service => {
    service.imageAccess = () => draw.promise
    service.agyImageAccess = () => agy.promise
    service.asideImageSupport = () => read.promise
  } })
  const ui = mount(t, f, { route: async (path, init) => {
    if (JSON.parse(init.body).payload?.quick) await quick.promise
    return f.fetch(path, init)
  } })
  ui.choose()
  ui.open()
  assert.equal(ui.studio().querySelector('h2').textContent, 'Customized')
  assert.equal(pickerName(ui), 'Choose a model')
  assert.match(picker(ui).querySelector('.bt-model-provider').textContent, /Checking…/)
  quick.resolve()
  await until(() => !ui.button('Add images').disabled, 'the studio did not open')
  openSearch(ui, 'Codex')
  await until(() => rowOf(ui, 'acp-codex')?.getAttribute('aria-busy') === 'true', 'the quick drawer did not appear')
  ui.input(searchBox(ui), 'deepseek-flash')
  assert.ok(!rowOf(ui, flashReader))
  assert.match(pickerMenu(ui).textContent, /No models match your search\./)
  ui.press('Escape')
  assert.equal(selectedStudioRow(ui), 'acp-codex')
  agy.resolve(readyAccess)
  await until(() => pickerName(ui) === 'Antigravity', 'the first drawable row did not become the default')
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  assert.equal(ui.button('Read').disabled, true)
  ui.describe('A test character')
  openSearch(ui, 'Codex')
  const codex = () => rowOf(ui, 'acp-codex')
  assert.equal(codex().getAttribute('aria-busy'), 'true')
  assert.match(codex().textContent, /Checking…/)
  draw.resolve(readyAccess)
  const ready = await until(() => codex()?.textContent.includes('Draws and edits') && codex(), 'the pending Codex row did not fill in')
  ui.click(ready)
  assert.equal(selectedStudioRow(ui), 'acp-codex')
  assert.equal(pickerName(ui), 'Codex')
  await readyToDraw(ui)
  read.resolve(true)
})

test('a hanging draw check and a rejected read check leave every other provider usable', async t => {
  const f = await host(t, { more: true, nativeReaders: true, readerName: 'Codex' })
  const checks = []
  let rejected = false
  const ui = mount(t, f, { route: (path, init) => {
    const { endpoint, payload } = JSON.parse(init.body)
    if (endpoint === 'pet-studio-sources' && payload?.check) {
      checks.push(payload)
      if (payload.check === 'draw' && payload.provider === 'acp-antigravity') return new Promise(() => {})
      if (payload.check === 'read' && !rejected) {
        rejected = true
        return Promise.reject(new Error('fixture failed the reader check'))
      }
    }
    return f.fetch(path, init)
  } })
  ui.choose()
  ui.open()
  ui.describe('A test character')
  await readyToDraw(ui)
  assert.equal(pickerName(ui), 'Codex')
  openSearch(ui, 'Antigravity')
  assert.equal(rowOf(ui, 'acp-antigravity').getAttribute('aria-busy'), 'true')
  ui.press('Escape')
  openSearch(ui, 'Codex')
  const codex = () => rowOf(ui, f.reader)
  const retry = await until(() => codex()?.querySelector('button'), 'the rejected provider did not offer retry')
  assert.match(codex().textContent, /Not checked here yet/)
  assert.equal(retry.textContent, 'Try again')
  assert.equal(ui.studio().querySelector('.bt-error'), null)
  const before = checks.length
  ui.click(retry)
  await until(() => codex()?.textContent.includes('Reads images'), 'retry did not restore the reader')
  assert.deepEqual(checks.slice(before), [{ check: 'read', provider: 'acp-codex' }])
})

test('a failed quick list can be retried inside the picker', async t => {
  const f = await host(t, { nativeReaders: true })
  let quick = 0
  const ui = mount(t, f, { route: (path, init) => {
    if (JSON.parse(init.body).payload?.quick && ++quick === 1) {
      return Promise.reject(new Error('fixture failed the quick list'))
    }
    return f.fetch(path, init)
  } })
  ui.choose()
  ui.open()
  ui.click(drawer(ui))
  const retry = await until(() => ui.button('Try again', pickerMenu(ui)), 'the picker did not show the quick-list error')
  assert.equal(ui.studio().querySelector('.bt-error'), null)
  ui.click(retry)
  await until(() => pickerName(ui) === 'Codex', 'retry did not reload the lists')
  assert.equal(quick, 2)
})

test('the picker searches across tabs and keeps keyboard focus inside the studio', async t => {
  const f = await host(t, { key: true })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  await until(() => picker(ui).querySelector('.bt-model-provider')?.textContent === 'Codex', 'Codex did not become the default')
  const trigger = drawer(ui)
  trigger.focus()
  assert.equal(ui.press('Enter').defaultPrevented, true)
  const menu = pickerMenu(ui), search = searchBox(ui)
  assert.ok(ui.studio().closest('.bt-cs-layer').contains(menu))
  assert.ok(ui.document.activeElement === search, 'unexpected keyboard focus')
  assert.equal(menu.querySelector('.bt-mp-tab[aria-pressed="true"]').getAttribute('aria-label'), 'Codex')
  ui.press('Tab', { shiftKey: true })
  assert.equal(ui.document.activeElement.getAttribute('aria-label'), 'Codex')
  ui.press('ArrowDown')
  assert.notEqual(ui.document.activeElement.getAttribute('aria-label'), 'Codex')
  ui.press('ArrowRight')
  assert.ok(ui.document.activeElement === search, 'unexpected keyboard focus')
  ui.input(search, 'Claude')
  ui.press('ArrowDown')
  ui.press('Enter')
  assert.equal(search.hasAttribute('aria-activedescendant'), false)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  ui.input(search, 'openai')
  ui.press('ArrowDown')
  assert.equal(ui.document.getElementById(search.getAttribute('aria-activedescendant')).dataset.rowId, 'openai')
  ui.press('Enter')
  assert.equal(selectedStudioRow(ui), 'openai')
  assert.ok(ui.document.activeElement === trigger, 'unexpected keyboard focus')
  assert.ok(ui.studio())
  ui.press('ArrowDown')
  assert.ok(ui.document.activeElement === searchBox(ui), 'unexpected keyboard focus')
  assert.equal(ui.press('Tab').defaultPrevented, true)
  assert.ok(ui.document.activeElement === trigger, 'unexpected keyboard focus')
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  ui.press(' ')
  ui.press('Escape')
  assert.ok(ui.document.activeElement === trigger, 'unexpected keyboard focus')
  assert.ok(ui.studio())
  ui.press('Escape')
  await until(() => !ui.studio(), 'the second Escape did not close the studio')
})

test('a remembered reader-only model is skipped and a later check leaves a manual pick alone', async t => {
  const read = deferred(), draw = deferred()
  const f = await host(t, { more: true, key: true, nativeReaders: true, configureService: service => {
    service.imageAccess = () => draw.promise
    service.asideImageSupport = () => read.promise
  } })
  const ui = mount(t, f, { storage: { 'bt-pet-studio-reader': flashReader } })
  ui.choose()
  ui.open()
  await until(() => pickerName(ui) === 'Antigravity', 'the first drawer was not selected')
  assert.equal(selectedStudioRow(ui), 'acp-antigravity')
  await pickStudio(ui, 'openai')
  read.resolve(true)
  draw.resolve(readyAccess)
  openSearch(ui, 'Codex')
  await until(() => rowOf(ui, f.reader)?.textContent.includes('Reads images'), 'the late reader did not fill in')
  ui.press('Escape')
  openSearch(ui, 'Codex')
  await until(() => rowOf(ui, f.reader)?.textContent.includes('Draws and edits'), 'the late drawer did not fill in')
  ui.press('Escape')
  assert.equal(selectedStudioRow(ui), 'openai')
})

test('Flow A draws from one reference, checks and hatches the chosen concept, then wears it', { timeout: 75_000 }, async t => {
  const f = await host(t, { references: true })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  ui.describe('A small asymmetric test character')
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  await readyToDraw(ui)
  assert.equal(selectedStudioRow(ui), 'acp-codex')
  openSearch(ui, 'acp-claude')
  assert.equal(rowOf(ui, 'acp-claude'), undefined)
  ui.input(searchBox(ui), 'acp-antigravity')
  const unchecked = await until(() => {
    const row = rowOf(ui, 'acp-antigravity')
    return row?.getAttribute('aria-disabled') === 'true' && !row.hasAttribute('aria-busy') && row
  }, 'Antigravity did not finish checking')
  assert.match(unchecked.textContent, /Not checked here yet/)
  ui.press('Escape')
  ui.click(ui.button('Draw'))
  const concepts = await drawn(ui, 2)
  ui.click(concepts[1])
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  assert.deepEqual(f.calls.map(([kind]) => kind), ['edit', 'edit', 'edit'])
  assert.equal(f.calls[0][1].accountGeneration, 7)
  assert.equal(digest(PNG.sync.read(Buffer.from(f.calls[0][1].image.base64, 'base64')).data),
    digest(PNG.sync.read(f.png.ref).data))
  assert.equal(digest(f.calls[0][1].image.base64), digest(f.calls[1][1].image.base64))
  assert.equal(digest(Buffer.from(f.calls[2][1].image.base64, 'base64')), digest(f.png.second))
  for (const label of ['On light', 'On dark']) {
    const card = [...ui.studio().querySelectorAll('h3')].find(node => node.textContent === label).parentElement
    assert.deepEqual([...card.querySelectorAll('.bt-pet')].map(sprite => sprite.style.height), ['48px', '138px'])
  }
  for (const pose of ['Idle', 'Waving', 'Jumping', 'Failed', 'Running', 'Sleep', 'Look']) assert.ok(ui.button(pose), pose)
  ui.input(ui.studio().querySelector('input[aria-label="Name"]'), 'Test Pal')
  ui.click(ui.button('Hatch'))
  const tile = await until(() => ui.document.querySelector('[data-key="pet:team:test-pal"]'), 'the saved pet did not appear')
  assert.match(tile.textContent, /Test Pal.*Made by you/)
  await until(() => ui.document.activeElement === tile, 'focus did not move to the hatched tile')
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
  assert.equal(digest(Buffer.from(f.calls[1][1].image.base64, 'base64')), digest(f.png.second))
  ui.input(ui.studio().querySelector('input[aria-label="Name"]'), 'Test Friend')
  ui.click(ui.button('Hatch'))
  const wearing = () => ui.document.querySelector('.bt-create-preview .bt-pet-cell')?.style.backgroundImage.includes('test-friend')
  await until(() => !ui.studio() && wearing(), 'Create Bot did not preview the new pet')
  ui.click(ui.button('Create'))
  const first = await until(() => ui.created[0], 'the first Bot was not created')
  assert.deepEqual(f.saved().bots[first.id].avatar.pet, pet('test-friend'))
  ui.create('Test Bot Three')
  await until(() => ui.button('Test Friend'), 'the saved pet is not listed in Create Bot')
  assert.equal(ui.button('Your pets'), undefined)
  assert.ok([...ui.document.querySelectorAll('.bt-create-step')].some(node => node.textContent === 'Your pets'))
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
  const focusable = [...ui.studio().querySelectorAll('button, input, select, textarea, [tabindex]')]
    .filter(node => !node.disabled && node.tabIndex >= 0 && !node.closest('[hidden]'))
  const first = focusable[0], last = focusable.at(-1)
  first.focus()
  assert.equal(ui.press('Tab', { shiftKey: true }).defaultPrevented, true)
  assert.ok(ui.document.activeElement === last, 'unexpected keyboard focus')
  assert.equal(ui.press('Tab').defaultPrevented, true)
  assert.ok(ui.document.activeElement === first, 'unexpected keyboard focus')
  const current = ui.document.querySelector('.bt-cs-tile[data-focus="true"]')
  const field = ui.studio().querySelector('textarea')
  field.focus()
  assert.equal(ui.press('Enter').defaultPrevented, false)
  ui.press('ArrowRight')
  assert.ok(ui.document.querySelector('.bt-cs-tile[data-focus="true"]') === current, 'the stage tile changed')
  ui.press('Escape')
  await until(() => !ui.studio(), 'Escape did not close the studio')
  assert.ok(ui.document.activeElement === trigger, 'unexpected keyboard focus')
  assert.equal(ui.chooserCloses(), 0)
  const add = ui.document.querySelector('button.bt-cs-new[aria-label="Customized"]')
  assert.equal(add.title, 'Customized')
  add.focus()
  ui.press('Enter')
  assert.ok(ui.studio())
  ui.press('Escape')
  await until(() => !ui.studio(), 'Escape did not close the studio from the plus tile')
  ui.create()
  const createTrigger = ui.open()
  ui.press('Escape')
  await until(() => !ui.studio(), 'Escape did not close the studio in Create Bot')
  assert.ok(ui.document.activeElement === createTrigger, 'unexpected keyboard focus')
  assert.equal(ui.botCloses(), 0)
  assert.ok(ui.document.querySelector('[aria-label="Create Bot"]'))
})

test('Solvers can open Customized and reduced motion keeps the preview on one frame', { timeout: 75_000 }, async t => {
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
  assert.equal(sprite.style.height, '138px')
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
  const sections = [...ui.document.querySelectorAll('.bt-cs-scroll h3')].map(node => node.textContent)
  assert.deepEqual(sections, ['Your pets', 'Automagik'])
  const tile = ui.document.querySelector('.bt-cs-new[aria-label="Customized"]')
  assert.ok(tile)
  assert.equal(ui.button('Add photos'), undefined)
  tile.focus()
  ui.press('Enter')
  await until(() => ui.studio(), 'the Solver could not open the studio from the library')
})

test('The Model picker binds the selected fake and private text stays out of client diagnostics', async t => {
  const f = await host(t, { key: true, refuse: true, references: true })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  ui.describe('A small ' + canary + ' character')
  await readyToDraw(ui)
  await until(() => drawer(ui).querySelector('.bt-model-name')?.textContent === 'Codex', 'Codex did not become the default')
  assert.equal(selectedStudioRow(ui), 'acp-codex')
  await pickStudio(ui, 'openai')
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  await until(() => ui.studio().textContent.includes('The OpenAI key was refused.'), 'the source refusal did not appear')
  assert.equal(f.openai.length, 1)
  assert.match(f.openai[0].prompt, new RegExp(canary))
  assert.deepEqual(f.calls, [])
  ui.upload(canary + '.png')
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the canary reference did not upload')
  assert.ok(f.requests.some(request => request.endpoint === 'pet-studio-reference' && request.payload.name.includes(canary)))
  await pickStudio(ui, 'acp-codex')
  ui.click(ui.button('Draw'))
  await drawn(ui, 1)
  assert.equal(f.openai.length, 1)
  assert.deepEqual(f.calls.map(([kind]) => kind), ['edit'])
  assert.doesNotMatch(JSON.stringify(ui.clientErrors()), new RegExp(canary))
  assert.doesNotMatch(JSON.stringify(f.warnings), new RegExp(canary))
  assert.equal(f.network.mock.callCount(), 0)
})

test('Flow C reads a reference, hatches with Antigravity, then renames, replaces and deletes the worn pet', { timeout: 150_000 }, async t => {
  const f = await host(t, { more: true })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  const readWith = picker(ui)
  assert.ok(readWith, 'Model is available in the mounted studio')
  ui.upload()
  await until(() => ui.button('Read') && !ui.button('Read').disabled, 'the reference and default reader were not ready')
  openSearch(ui, f.reader)
  const reader = await until(() => rowOf(ui, f.reader), 'the reader was not listed')
  ui.click(reader)
  ui.click(await until(() => ui.button('Read') && !ui.button('Read').disabled && ui.button('Read'), 'Read was not ready'))
  const description = await until(() => ui.studio().querySelector('[aria-label="Description"]'), 'the brief did not appear')
  assert.equal(description.value, 'A small paper pet')
  assert.equal(JSON.parse(ui.storage.getItem('bt-pet-studio-model')).ref, f.reader)
  ui.input(description, 'A small fabric pet')
  assert.equal(f.reads.length, 1)
  assert.equal(f.reads[0].images.length, 1)
  await pickStudio(ui, 'acp-antigravity')
  ui.click(ui.button('1'))
  await readyToDraw(ui)
  ui.click(ui.button('Draw'))
  const [concept] = await drawn(ui, 1)
  assert.match(f.agy[0][1].prompt, /A small fabric pet/)
  assert.doesNotMatch(f.agy[0][1].prompt, /A small paper pet/)
  ui.click(concept)
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  ui.click(ui.button('Hatch'))
  const tile = () => ui.document.querySelector('[data-key="pet:team:test-pal"]')
  await until(tile, 'the first Hatch did not list the pet')
  ui.click(ui.button('Choose'))
  await until(() => f.saved().bots.a.avatar?.pet?.id === 'test-pal', 'the Bot did not wear the pet')
  await until(() => ui.chooserCloses() === 1, 'Choose did not finish')
  const before = ui.servedPet(f.rt.botOf('a').avatar.pet)
  f.rt.state.bots['solver-fixture'] = { ...f.rt.botOf('a'), id: 'solver-fixture', color: 'red',
    role: SOLVER_DESCRIPTION, instructions: solverInstructions(), avatar: { shape: 'frog' } }
  await f.rt.save()
  const response = await f.postOwner('pet-use', { botId: 'solver-fixture', id: 'test-pal', source: 'team' })
  assert.equal((await response.json()).ok, true)
  ui.choose()
  const named = await until(() => ui.button('Rename', ui.document), 'Rename did not appear')
  ui.click(named)
  ui.input(ui.document.querySelector('input[aria-label="Name"]'), 'Test Pal Two')
  ui.click(ui.button('Save', ui.document))
  await until(() => tile()?.textContent.includes('Test Pal Two'), 'Rename did not refresh the tile')

  ui.click(ui.button('Edit', ui.document))
  await until(() => ui.button('Redraw'), 'Edit did not restore the saved concept')
  await pickStudio(ui, 'acp-antigravity')
  ui.input([...ui.studio().querySelectorAll('label')].find(label => label.textContent === 'Change it').querySelector('textarea'), 'A slightly brighter coat')
  ui.click(ui.button('Redraw'))
  const concepts = await drawn(ui, 2)
  ui.click(concepts.at(-1))
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  ui.click(ui.button('Hatch'))
  const revised = await until(() => f.saved().bots.a.avatar.pet.rev, 'Hatch did not revise the worn pet')
  assert.equal(f.saved().bots.a.avatar.pet.id, 'test-pal')
  await until(() => f.saved().bots['solver-fixture'].avatar.pet.rev === revised,
    'the Solver wearer did not receive the new revision')
  const after = ui.servedPet(f.rt.botOf('a').avatar.pet)
  assert.notEqual(after.sheet, before.sheet)
  assert.notEqual(after.sleep, before.sleep)
  assert.match(after.sheet, new RegExp('[?&]r=' + revised))
  await until(() => !ui.studio(), 'replacement did not finish')
  ui.click(ui.button('Delete', ui.document))
  assert.match(ui.document.body.textContent, /Delete this pet\?/)
  assert.ok(ui.button('Keep', ui.document))
  ui.click(ui.button('Delete', ui.document))
  await until(() => !tile(), 'Delete did not update the library')
  assert.notEqual(f.saved().bots.a.avatar?.pet?.id, 'test-pal')
  assert.equal(f.saved().bots['solver-fixture'].avatar.pet, undefined)
  assert.equal(f.saved().bots['solver-fixture'].color, 'red')
  await assert.rejects(stat(join(f.rt.home, 'pets', 'test-pal')), { code: 'ENOENT' })
  const made = JSON.parse(await readFile(join(f.rt.home, 'pet-studio', 'made.json'), 'utf8'))
  assert.equal(Object.hasOwn(made, 'test-pal'), false)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.openai, [])
  assert.equal(f.network.mock.callCount(), 0)
})

test('Flow D draws and redraws only through the selected Google key', async t => {
  const f = await host(t, { googleKey: true })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  openSearch(ui, 'Google key')
  const option = await until(() => [...pickerMenu(ui).querySelectorAll('[data-row-id]')]
    .find(item => item.querySelector('.bt-mp-row-name').textContent.startsWith('Google key · ')), 'Google key was not listed')
  ui.click(option)
  ui.describe('A small test pet')
  ui.click(ui.button('1'))
  await readyToDraw(ui)
  ui.click(ui.button('Draw'))
  const [concept] = await drawn(ui, 1)
  ui.click(concept)
  ui.input([...ui.studio().querySelectorAll('label')].find(label => label.textContent === 'Change it').querySelector('textarea'), 'A brighter coat')
  ui.click(ui.button('Redraw'))
  await drawn(ui, 2)
  assert.equal(f.google.length, 2)
  assert.deepEqual(f.google[0].generationConfig.responseModalities, ['IMAGE'])
  assert.equal(f.google[0].contents[0].parts.length, 1)
  const [prompt, image] = f.google[1].contents[0].parts
  assert.match(prompt.text, /A brighter coat/)
  assert.equal(image.inlineData.mimeType, 'image/png')
  assert.equal(digest(Buffer.from(image.inlineData.data, 'base64')), digest(f.png.second))
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.agy, [])
  assert.deepEqual(f.openai, [])
  assert.equal(f.network.mock.callCount(), 0)
})

const modelKey = 'bt-pet-studio-model'
const reasoning = {
  efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
  defaultEffort: 'low',
}
const providerLine = ui => picker(ui).querySelector('.bt-model-provider')?.textContent
const plusTile = ui => ui.document.querySelector('button.bt-cs-new[aria-label="Customized"]')
const chooseHigh = async ui => {
  ui.click(picker(ui))
  await until(() => ui.button('High', pickerMenu(ui)), 'the model levels were not offered')
  ui.press('ArrowRight')
  assert.match(ui.document.activeElement.textContent, /^Low/)
  ui.press('ArrowDown')
  assert.equal(ui.document.activeElement.textContent, 'High')
  ui.press('Enter')
  assert.equal(pickerMenu(ui), null)
  assert.equal(providerLine(ui), 'Codex · High')
}

test('one Model picker lists capabilities and Reasoning levels and shows the model, provider and effort', async t => {
  const f = await host(t, { more: true, nativeReaders: true })
  f.rt.reasoningOf = async ref => ref === f.reader ? reasoning : undefined
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  await until(() => providerLine(ui) === 'Codex · Low' && pickerName(ui) === 'Test Reader', 'Codex’s default effort did not appear')
  assert.equal(ui.studio().querySelectorAll('[data-studio-picker]').length, 1)
  openSearch(ui, 'Codex')
  assert.match((await until(() => rowOf(ui, f.reader), 'Codex was not listed')).textContent, /Reads images · Draws and edits/)
  ui.input(searchBox(ui), 'deepseek')
  assert.equal(rowOf(ui, flashReader), undefined)
  assert.match(pickerMenu(ui).textContent, /No models match your search\./)
  ui.input(searchBox(ui), 'antigravity')
  assert.match(rowOf(ui, 'acp-antigravity').textContent, /Draws and edits/)
  ui.input(searchBox(ui), 'claude')
  assert.equal(rowOf(ui, 'acp-claude'), undefined)
  ui.press('Escape')
  await chooseHigh(ui)
  assert.equal(pickerName(ui), 'Test Reader')
  ui.click(picker(ui))
  assert.match(pickerMenu(ui).querySelector('[data-effort-level="Low"]').textContent, /Default/)
})

test('missing fields and unsupported reads disable actions with their respective hints', async t => {
  const f = await host(t, { key: true, nativeReaders: true })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  await until(() => pickerName(ui) === 'Codex', 'the drawing source did not load')
  assert.equal(ui.button('Draw').disabled, true)
  assert.equal(ui.button('Draw').title, 'Describe your character')
  assert.equal(ui.button('Read').title, 'Add a reference image before reading.')
  assert.equal(ui.studio().querySelector('.bt-cs-go + .bt-cs-note').textContent, 'Describe your character')
  ui.describe('A test pet')
  await readyToDraw(ui)
  assert.equal(ui.button('Draw').title, '')
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  await pickStudio(ui, 'openai')
  assert.equal(ui.button('Read').disabled, true)
  assert.equal(ui.button('Read').title, "Can't read images here")
  assert.ok(ui.studio().textContent.includes("Can't read images here"))
})

test('the choice is remembered only after an action finishes', async t => {
  const f = await host(t, { key: true, refuse: true, more: true, nativeReaders: true })
  const levels = deferred()
  f.rt.reasoningOf = async ref => ref === f.reader ? levels.promise : undefined
  const ui = mount(t, f, { storage: { 'bt-pet-studio-reader': flashReader } })
  ui.choose()
  ui.open()
  await until(() => pickerName(ui) === 'Test Reader', 'the reader-only preference did not fall back')
  ui.describe('A test pet')
  ui.click(ui.button('1'))
  await pickStudio(ui, 'openai')
  ui.click(ui.button('Draw'))
  await until(() => ui.studio().textContent.includes('The OpenAI key was refused.'), 'the refusal did not appear')
  assert.equal(ui.storage.getItem(modelKey), null)
  await pickStudio(ui, f.reader)
  assert.match(pickerMenu(ui).querySelector('.bt-mp-effort-rows').textContent, /Checking…/)
  levels.resolve(reasoning)
  ui.click(await until(() => pickerMenu(ui) && ui.button('High', pickerMenu(ui)), 'the model levels were not offered'))
  assert.equal(ui.storage.getItem(modelKey), null)
  ui.click(ui.button('Draw'))
  await drawn(ui, 1)
  assert.deepEqual(JSON.parse(ui.storage.getItem(modelKey)), { ref: f.reader, effort: 'high' })
})

test('closing during a run keeps it and reopening shows it running and then its result', async t => {
  const f = await host(t, { references: true })
  const first = deferred()
  f.acp.editImage = ({ signal }) => Promise.race([
    first.promise, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  ])
  const partial = 'data:image/png;base64,' + f.png.first.toString('base64')
  let streamPartial = false
  const ui = mount(t, f, { route: async (path, init) => {
    const { endpoint, payload } = JSON.parse(init.body)
    const response = await f.fetch(path, init)
    if (!streamPartial || endpoint !== 'pet-studio-progress' || payload.seen !== 0 || !response.ok) return response
    const reply = await response.json()
    return Response.json({ ...reply, value: { ...reply.value, partials: [{ index: 0, image: partial }] } })
  } })
  const drawingCard = () => ui.studio().querySelector('.bt-cs-grid > .bt-cs-tile > [role="status"]')?.parentElement ?? null
  const assertDrawingStatus = card => {
    assert.match(card.querySelector('[role="status"]').textContent, /^Drawing… \d+ s$/)
    assert.ok(ui.button('Cancel', card))
  }
  const assertPainter = card => {
    const painter = card.querySelector('.bt-img-paint[data-painter="logo"]')
    assert.ok(painter, 'the empty drawing card shows the mark painter')
    assert.equal(painter.getAttribute('aria-hidden'), 'true')
    assert.equal(painter.querySelectorAll('.bt-img-dab').length, 4)
    const mark = painter.querySelector('.bt-img-mark')
    assert.equal(mark.src, triskleThreeColours64)
    assert.equal(mark.width, 48)
    assert.equal(mark.height, 48)
    assert.equal(card.querySelector('img[alt="Drawing in progress"], .bt-img-caption, .bt-img-dot'), null)
    assertDrawingStatus(card)
  }
  ui.choose()
  ui.open()
  ui.describe('A small paper pet')
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  await readyToDraw(ui)
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  await until(() => ui.button('Cancel'), 'the running draw did not offer Cancel')
  assertPainter(drawingCard())
  assert.equal(ui.studio().querySelector('.bt-cs-go').title, '')
  const { draftId } = f.requests.find(request => request.endpoint === 'pet-studio-draw').payload
  ui.click(ui.button('Close'))
  assert.equal(ui.studio(), null)
  assert.ok(!f.requests.some(request => request.endpoint === 'pet-studio-discard'))
  assert.ok((await stat(join(f.rt.home, 'pet-studio', draftId))).isDirectory())
  assert.equal(plusTile(ui).getAttribute('aria-busy'), 'true')
  assert.match(plusTile(ui).textContent, /Drawing…/)
  ui.open()
  await until(() => ui.button('Cancel'), 'the resumed draw did not offer Cancel')
  assertPainter(drawingCard())

  streamPartial = true
  const poster = await until(() => drawingCard()?.querySelector('img[alt="Drawing in progress"]'),
    'the streamed partial did not replace the painter')
  streamPartial = false
  assert.equal(poster.src, partial)
  assert.equal(drawingCard().querySelector('.bt-img-paint'), null)
  assertDrawingStatus(drawingCard())

  first.resolve({ base64: f.png.second.toString('base64') })
  const [concept] = await drawn(ui, 1)
  assert.ok(concept.querySelector('img[alt="Concept 1"]'))
  assert.equal(drawingCard(), null)
  assert.equal(ui.studio().querySelector('.bt-img-paint, img[alt="Drawing in progress"]'), null)

  f.acp.editImage = ({ signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  ui.click(ui.button('Draw more'))
  ui.click(await until(() => ui.button('Cancel'), 'the second draw did not offer Cancel'))
  await until(() => ui.studio().textContent.includes('The drawing was stopped.'), 'the cancellation did not appear')
})

const TILE_PET = { source: 'team', id: 'tile-guard', name: 'Tile Guard', description: '', version: 2, sleep: true }

async function drawingFlow(t, inspect = () => {}) {
  const f = await host(t, { references: true })
  const partial = 'data:image/png;base64,' + f.png.first.toString('base64')
  let held, streamPartial = false
  const ui = mount(t, f, { route: async (path, init) => {
    const { endpoint, payload } = JSON.parse(init.body)
    if (endpoint === 'pet-studio-draw' && held) await held.promise
    const response = await f.fetch(path, init)
    if (endpoint === 'pets' && response.ok) {
      const reply = await response.json()
      return Response.json(reply.ok ? { ...reply, value: [...reply.value, TILE_PET] } : reply)
    }
    if (!streamPartial || endpoint !== 'pet-studio-progress' || payload.seen !== 0 || !response.ok) return response
    const reply = await response.json()
    return Response.json({ ...reply, value: { ...reply.value, partials: [{ index: 0, image: partial }] } })
  } })
  const html = {}
  const capture = (phase, node, markup = node.outerHTML) => {
    inspect(phase, node, ui)
    html[phase] = markup
  }

  ui.create()
  const createTile = await until(() => ui.button(TILE_PET.name), 'Create Bot did not list the test pet')
  capture('create', createTile.closest('.bt-cs-grid'))

  ui.choose()
  await until(() => ui.button(TILE_PET.name), 'the chooser did not list the test pet')
  const chooserGrids = [...ui.document.querySelectorAll('.bt-cs-layer:not(.bt-cs-studio) .bt-cs-grid')]
  capture('chooser', chooserGrids, chooserGrids.map(grid => grid.outerHTML).join(''))

  ui.open()
  ui.describe('A small paper pet')
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  capture('references', ui.studio().querySelector('.bt-cs-grid'))
  await readyToDraw(ui)
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  await drawn(ui, 1)

  f.acp.editImage = ({ signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  held = deferred()
  ui.click(ui.button('Draw more'))
  const card = await until(() => ui.studio().querySelector('.bt-cs-grid > .bt-cs-tile > [role="status"]')?.parentElement,
    'the drawing card did not appear while waiting for acceptance')
  const captureCard = phase => capture(phase, card, card.parentElement.outerHTML)
  captureCard('waiting')
  held.resolve()
  const cancel = await until(() => ui.button('Cancel', card), 'the accepted draw did not offer Cancel')
  captureCard('mark')
  streamPartial = true
  await until(() => card.querySelector('img[alt="Drawing in progress"]'), 'the streamed partial did not appear')
  streamPartial = false
  captureCard('partial')
  ui.click(cancel)
  await until(() => ui.studio().textContent.includes('The drawing was stopped.'), 'the cancellation did not appear')
  return { html, ui }
}

test('the drawing card keeps one art box for both painters and a partial, and only it takes the new rules', async t => {
  const partial = 'data:image/png;base64,' + art().first.toString('base64')
  const focusable = 'button, a, input, select, textarea, [tabindex]'
  const { ui } = await drawingFlow(t, (phase, node, view) => {
    if (phase === 'create' || phase === 'chooser' || phase === 'references') {
      const grids = phase === 'chooser' ? node : [node]
      assert.ok(grids.length > 0)
      for (const grid of grids) {
        assert.ok(grid.querySelector('.bt-cs-tile'))
        assert.equal(grid.querySelector('.bt-cs-drawing-tile, .bt-cs-drawing-art'), null)
      }
      if (phase === 'chooser') assert.ok(grids.some(grid => grid.querySelector('button.bt-cs-new')))
      if (phase === 'references') {
        const tiles = node.querySelectorAll('.bt-cs-tile')
        assert.equal(tiles.length, 1)
        assert.ok(tiles[0].matches('div.bt-cs-tile'))
      }
      return
    }

    const card = node
    assert.ok(card.classList.contains('bt-cs-tile'))
    assert.ok(card.classList.contains('bt-cs-drawing-tile'))
    const childClasses = ['bt-cs-drawing-art', 'bt-cs-tile-name']
    if (phase !== 'waiting') childClasses.push('bt-cs-link')
    assert.deepEqual([...card.children].map(child => child.className), childClasses)
    const artBox = card.firstElementChild
    if (phase === 'partial') {
      assert.equal(artBox.children.length, 1)
      const poster = artBox.firstElementChild
      assert.ok(poster.matches('img.bt-cs-poster'))
      assert.equal(poster.alt, 'Drawing in progress')
      assert.equal(poster.src, partial)
      assert.equal(card.querySelector('.bt-img-paint'), null)
      return
    }

    const painters = [...artBox.querySelectorAll(':scope > .bt-img-paint[data-painter="logo"]')]
    assert.equal(painters.length, 2)
    for (const [index, [size, src]] of [[48, triskleThreeColours64], [47, triskleThreeColours32]].entries()) {
      const painter = painters[index]
      assert.equal(painter.getAttribute('aria-hidden'), 'true')
      assert.equal(painter.querySelectorAll('.bt-img-dab').length, 4)
      const mark = painter.querySelector('.bt-img-mark')
      assert.equal(mark.src, src)
      assert.equal(mark.width, size)
      assert.equal(mark.height, size)
    }
    const controls = card.querySelectorAll(focusable)
    if (phase === 'waiting') {
      assert.equal(view.button('Cancel', card), undefined)
      assert.equal(controls.length, 0)
      const concepts = card.parentElement.querySelectorAll(':scope > button.bt-cs-tile[data-concept]')
      assert.equal(concepts.length, 1)
      assert.ok(!concepts[0].classList.contains('bt-cs-drawing-tile'))
    } else {
      assert.equal(controls.length, 1)
      assert.ok(controls[0].matches('button[type="button"]'))
      assert.equal(controls[0].textContent, 'Cancel')
    }
  })

  const { CHARACTER_SELECT_CSS, PET_STAGE_CSS, PET_STUDIO_CSS } = ui.exports
  const prefix = '.bt-cs-studio .bt-cs-drawing-'
  assert.ok(PET_STUDIO_CSS.includes('.bt-cs-studio .bt-cs-drawing-tile{box-sizing:border-box}'))
  assert.ok(PET_STUDIO_CSS.includes('@container bt-cs-drawing (height < 53px){'))
  const stageStart = PET_STUDIO_CSS.lastIndexOf(PET_STAGE_CSS)
  assert.ok(stageStart >= 0, 'PET_STUDIO_CSS includes PET_STAGE_CSS')
  const studioOwnCss = PET_STUDIO_CSS.slice(0, stageStart)
  for (const line of studioOwnCss.split('\n').filter(line => /bt-cs-drawing|cq|container/.test(line))) {
    if (line.startsWith(prefix)) continue
    assert.ok(line.startsWith('@container bt-cs-drawing '), line)
    const rules = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}'))
    for (const [, selectors] of rules.matchAll(/([^{}]+)\{/g)) {
      for (const selector of selectors.split(',')) assert.ok(selector.trim().startsWith(prefix), selector)
    }
  }
  assert.doesNotMatch(CHARACTER_SELECT_CSS.split('\n').find(line => line.startsWith('.bt-cs-tile{')), /box-sizing/)
})

const browserPage = sharedBrowserPage()

test('the drawing card is exactly as tall as a concept tile at every tile width, in every state, theme and motion', async t => {
  const page = await browserPage(t, { viewport: { width: 1200, height: 1000 } })
  if (!page) return
  const { html, ui } = await drawingFlow(t)
  const { SHELL_CSS, CHARACTER_SELECT_CSS, IMAGE_CELL_CSS, allThemes, themeCss, LogoPaints, markArt } = ui.exports
  const h = React.createElement
  const chat = ui.document.createElement('div')
  const chatRoot = createRoot(chat)
  flushSync(() => chatRoot.render(h('figure', { className: 'bt-img', 'data-state': 'drawing' },
    h('div', { className: 'bt-img-frame' }, h(LogoPaints)))))
  const chatHTML = chat.innerHTML
  flushSync(() => chatRoot.unmount())

  const css = SHELL_CSS + CHARACTER_SELECT_CSS + IMAGE_CELL_CSS + themeCss(allThemes().deepseek)
  const section = (width, content) => `<section class="bt-cs-sec" style="width:${width}px">${content}</section>`
  const problems = []
  const near = (label, actual, expected, tolerance = 0.05) => {
    if (!(Math.abs(actual - expected) <= tolerance)) problems.push(`${label}: ${actual}, expected ${expected} ± ${tolerance}`)
  }
  const show = async (content, attributes = '') => {
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body${attributes}>${content}</body></html>`)
    await page.evaluate(async () => {
      await Promise.all([...document.images].map(image => image.decode()))
      await document.fonts.ready
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
  }

  const measure = async (width, state, theme = 'light', motion = 'normal') => {
    const gridWidth = width === 181 ? 181 : 2 * width + 10
    const attributes = theme === 'dark' ? ' data-ds-dark-theme' : motion === 'quiet' ? ' data-bt-motion="quiet"' : ''
    await show(`<div class="bt-cs-layer bt-cs-studio">${section(gridWidth, html[state])}</div>`, attributes)
    const result = await page.evaluate(({ width, state, motion }) => {
      const problems = []
      const check = (condition, message) => { if (!condition) problems.push(message) }
      const near = (label, actual, expected, tolerance = 0.05) => {
        check(Math.abs(actual - expected) <= tolerance, `${label}: ${actual}, expected ${expected} ± ${tolerance}`)
      }
      const rect = node => node.getBoundingClientRect()
      const inside = (inner, outer, tolerance) =>
        inner.top >= outer.top - tolerance && inner.bottom <= outer.bottom + tolerance &&
        inner.left >= outer.left - tolerance && inner.right <= outer.right + tolerance
      const nonempty = box => box.width > 0 && box.height > 0
      const height = 1.08 * width
      const artHeight = height - 56
      const markSize = artHeight >= 53 ? 48 : Math.min(47, 0.9 * artHeight)
      const posterSize = Math.min(58, artHeight)
      const grid = document.querySelector('.bt-cs-grid')
      const card = document.querySelector('.bt-cs-grid > .bt-cs-tile:not([data-concept])')
      const concept = document.querySelector('.bt-cs-grid > .bt-cs-tile[data-concept]')
      const status = card.querySelector(':scope > [role="status"]')
      const cancel = card.querySelector(':scope > .bt-cs-link')
      const artBox = card.querySelector(':scope > .bt-cs-drawing-art')
      const cardBox = rect(card)

      const focusedHeight = parseFloat(getComputedStyle(concept).height)
      concept.style.transition = 'none'
      concept.removeAttribute('data-focus')
      const conceptBox = rect(concept)
      near('card width', cardBox.width, width)
      near('concept width', conceptBox.width, width)
      near('card height', cardBox.height, height)
      near('unfocused concept height', conceptBox.height, height)
      near('focused concept layout height', focusedHeight, height)
      near('card height against unfocused concept', cardBox.height, conceptBox.height)
      near('card height against focused concept', cardBox.height, focusedHeight)
      const gridHeight = rect(grid).height
      near('grid height', gridHeight, width === 181 ? 2 * height + 10 : height)

      const statusBox = rect(status)
      near('status height', statusBox.height, 14)
      near('status top', statusBox.top, cardBox.top + height - 46)
      if (state === 'waiting') {
        check(!cancel, 'Cancel is present before acceptance')
      } else {
        check(cancel, 'Cancel is missing after acceptance')
        if (cancel) {
          near('Cancel height', rect(cancel).height, 20)
          near('Cancel bottom', rect(cancel).bottom, cardBox.bottom - 8)
        }
      }

      const artRect = artBox && rect(artBox)
      check(artRect, 'drawing art box is missing')
      if (artRect) {
        near('art width', artRect.width, 76)
        near('art height', artRect.height, artHeight)
      }
      const painters = [...(artBox?.querySelectorAll(':scope > .bt-img-paint[data-painter="logo"]') ?? [])]
      const shown = painters.filter(painter => getComputedStyle(painter).display !== 'none' && nonempty(rect(painter)))
      const painter = shown[0]
      const mark = painter?.querySelector('.bt-img-mark')
      const usedWidth = mark ? parseFloat(getComputedStyle(mark).width) : null
      if (state === 'partial') {
        const poster = card.querySelector('img.bt-cs-poster')
        check(poster && poster.parentElement === artBox, 'poster is missing from the art box')
        if (poster) {
          const posterBox = rect(poster)
          near('poster width', posterBox.width, posterSize)
          near('poster height', posterBox.height, posterSize)
          if (artRect) near('poster bottom', posterBox.bottom, artRect.bottom)
          near('poster gap to status', statusBox.top - posterBox.bottom, 4, 0.1)
          near('poster centre', posterBox.left + posterBox.width / 2, cardBox.left + cardBox.width / 2)
        }
      } else {
        check(shown.length === 1, `${shown.length} painters visible, expected one`)
        check(painter && painter === (artHeight >= 53 ? painters[0] : painters.at(-1)), 'wrong painter is visible')
        check(mark, 'the visible painter has no mark')
        if (mark) {
          near('used mark width', usedWidth, markSize)
          check(usedWidth >= 24, `used mark width ${usedWidth} is below 24`)
          const animation = getComputedStyle(painter.querySelector('.bt-img-omni')).animationName
          if (motion === 'normal') {
            check(animation.split(',').map(name => name.trim()).includes('bt-img-sway'), 'the mark does not sway')
          } else {
            check(animation === 'none', `the mark animation is ${animation}, expected none`)
            for (const dab of painter.querySelectorAll('.bt-img-dab')) {
              check(getComputedStyle(dab).display === 'none', 'a dab is visible')
            }
            check(statusBox.top - rect(mark).bottom >= 4 - 0.05, 'static mark is too close to the status')
          }
        }
      }

      const sway = state !== 'partial' && motion === 'normal'
      const animations = sway ? card.getAnimations({ subtree: true }) : []
      for (const animation of animations) animation.pause()
      for (const time of sway ? [0, 600, 1200] : [0]) {
        for (const animation of animations) animation.currentTime = time
        check(card.scrollHeight <= card.clientHeight, `vertical card overflow at ${time} ms`)
        check(card.scrollWidth <= card.clientWidth, `horizontal card overflow at ${time} ms`)
        for (const child of card.querySelectorAll('*')) {
          const box = rect(child)
          check(!nonempty(box) || inside(box, cardBox, 0.5), `${child.className} leaves card at ${time} ms`)
        }
        if (sway && mark && artRect) {
          const markBox = rect(mark)
          const clearance = statusBox.top - markBox.bottom
          check(inside(markBox, artRect, 0.1), `mark leaves art box at ${time} ms`)
          check(clearance > 0 && clearance >= artHeight / 2 + 4 - 0.551716 * markSize - 0.1,
            `mark clearance ${clearance} is too small at ${time} ms`)
        }
      }

      const replacement = concept.cloneNode(true)
      card.replaceWith(replacement)
      near('grid height after concept replaces card', rect(grid).height, gridHeight)
      near('replacement concept top', rect(replacement).top, cardBox.top)
      return {
        problems, src: mark?.getAttribute('src'),
        layout: { cardHeight: cardBox.height, artTop: artRect?.top, artHeight: artRect?.height,
          statusTop: statusBox.top, painter: painters.indexOf(painter), usedWidth },
      }
    }, { width, state, motion })
    const label = `${width}px ${theme} ${motion} ${state}`
    problems.push(...result.problems.map(problem => `${label}: ${problem}`))
    if (result.layout.usedWidth !== null && result.src !== markArt(result.layout.usedWidth)) {
      problems.push(`${label}: the mark uses the wrong drawing for ${result.layout.usedWidth}px`)
    }
    return result.layout
  }

  for (const width of [86, 90, 100, 101, 105, 117.92, 181]) {
    const waiting = await measure(width, 'waiting')
    const mark = await measure(width, 'mark')
    await measure(width, 'partial')
    for (const metric of ['cardHeight', 'artTop', 'artHeight', 'statusTop', 'usedWidth']) {
      near(`${width}px light ${metric} before and after Cancel`, waiting[metric], mark[metric])
    }
    if (waiting.painter !== mark.painter) problems.push(`${width}px light: the painter changed when Cancel arrived`)
  }
  for (const width of [86, 101]) {
    await measure(width, 'mark', 'dark')
    await measure(width, 'partial', 'dark')
  }
  await page.emulateMedia({ reducedMotion: 'reduce' })
  try {
    for (const width of [86, 101]) await measure(width, 'mark', 'light', 'reduced')
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
  }
  for (const width of [86, 101]) await measure(width, 'mark', 'light', 'quiet')

  for (const width of [86, 101]) {
    const gridWidth = 2 * width + 10
    await show(section(gridWidth, html.create) + section(gridWidth, html.chooser) +
      `<div class="bt-cs-studio">${section(gridWidth, html.references)}</div><div style="width:440px">${chatHTML}</div>`)
    const { before, after } = await page.evaluate(() => {
      const size = node => {
        const { width, height } = getComputedStyle(node)
        return [parseFloat(width), parseFloat(height)]
      }
      const read = () => ({
        tiles: [...document.querySelectorAll('.bt-cs-tile')].map(tile => {
          const { top, left, width, height } = tile.getBoundingClientRect()
          const button = tile.matches('button')
          return { top, left, width, height, buttonHeight: button ? parseFloat(getComputedStyle(tile).height) : null }
        }),
        logo: size(document.querySelector('.bt-img-omni')),
        mark: size(document.querySelector('.bt-img-mark')),
        dabs: [...document.querySelectorAll('.bt-img-dab')].map(size),
        container: getComputedStyle(document.querySelector('.bt-img-frame')).containerType,
      })
      const before = read()
      const sheet = document.styleSheets[0]
      for (let index = sheet.cssRules.length - 1; index >= 0; index--) {
        if (sheet.cssRules[index].cssText.includes('bt-cs-drawing')) sheet.deleteRule(index)
      }
      return { before, after: read() }
    })
    for (const [index, tile] of before.tiles.entries()) {
      if (tile.buttonHeight !== null) {
        near(`${width}px control button ${index} layout height`, tile.buttonHeight, 1.08 * width)
        near(`${width}px control button ${index} layout height after rule removal`,
          after.tiles[index].buttonHeight, tile.buttonHeight, 0.01)
      }
      for (const metric of ['top', 'left', 'width', 'height']) {
        near(`${width}px control tile ${index} ${metric} after rule removal`, after.tiles[index][metric], tile[metric], 0.01)
      }
    }
    const chatParts = [
      ['logo', 132, before.logo, after.logo],
      ['mark', 126, before.mark, after.mark],
      ...before.dabs.map((dab, index) => [`dab ${index + 1}`, 18, dab, after.dabs[index]]),
    ]
    for (const [part, expected, original, updated] of chatParts) {
      for (const [index, dimension] of ['width', 'height'].entries()) {
        near(`${width}px chat ${part} ${dimension}`, original[index], expected)
        near(`${width}px chat ${part} ${dimension} after rule removal`, updated[index], original[index], 0.01)
      }
    }
    if (before.container !== 'normal' || before.container !== after.container) {
      problems.push(`${width}px chat frame container type: ${before.container} before and ${after.container} after rule removal, expected normal`)
    }
  }
  assert.deepEqual(problems, [])
})

test('closing a studio during a read keeps its brief and a resumed read still cancels', async t => {
  const f = await host(t, { more: true })
  const entered = deferred(), reply = deferred()
  const aside = f.acp.answerAside
  f.acp.answerAside = async request => { entered.resolve(); await reply.promise; return aside(request) }
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  ui.upload()
  ui.click(await until(() => !ui.button('Read')?.disabled && ui.button('Read'), 'Read was never ready'))
  await entered.promise
  ui.click(ui.button('Close'))
  assert.equal(ui.studio(), null)
  assert.ok(!f.requests.some(request => request.endpoint === 'pet-studio-discard'))
  reply.resolve()
  ui.open()
  const field = await until(() => ui.studio().querySelector('[aria-label="Description"]'), 'the saved brief did not appear')
  assert.equal(field.value, 'A small paper pet')

  const started = deferred()
  f.acp.answerAside = ({ signal }) => {
    started.resolve(signal)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  ui.click(await until(() => !ui.button('Read')?.disabled && ui.button('Read'), 'another read was never ready'))
  const signal = await started.promise
  ui.click(ui.button('Close'))
  ui.open()
  ui.click(await until(() => ui.button('Cancel'), 'the resumed read did not offer Cancel'))
  await until(() => signal.aborted, 'the host did not cancel the read')
})

test('the Model menu opens upward inside the studio card', async t => {
  const f = await host(t)
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  const rect = { top: 16, left: 160, right: 720, width: 560, bottom: 750, height: 734 }
  ui.studio().getBoundingClientRect = () => rect
  picker(ui).getBoundingClientRect = () => ({ top: 493, left: 610, right: 700, width: 90, bottom: 539 })
  ui.click(picker(ui))
  const style = pickerMenu(ui).style
  assert.notEqual(style.bottom, '')
  assert.equal(style.top, '')
  assert.equal(style.getPropertyValue('--bt-origin'), 'bottom right')
  assert.equal(parseFloat(style.left), rect.left + 8)
  assert.equal(parseFloat(style.width), rect.width - 16)
})

test('the Model picker fills in from a held snapshot while listing hangs', async t => {
  const check = deferred()
  const f = await host(t, { more: true, configureService: service => { service.imageAccess = () => check.promise } })
  f.rt.catalog = () => new Promise(() => {})
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  openSearch(ui, f.reader)
  const pending = await until(() => rowOf(ui, f.reader), 'the held drawer model was missing', 1000)
  assert.match(pending.textContent, /Checking…/)
  assert.equal(pending.getAttribute('aria-disabled'), 'true')
  check.resolve(readyAccess)
  const ready = await until(() => {
    const row = rowOf(ui, f.reader)
    return row?.textContent.includes('Draws and edits') && row
  }, 'the held drawer model never became ready')
  assert.equal(ready.getAttribute('aria-disabled'), null)
})

test('an empty snapshot fills in without taking available key routes away', async t => {
  const f = await host(t, { key: true, more: true })
  const models = f.rt.cachedCatalog()
  const listing = deferred()
  f.rt.cachedCatalog = () => []
  f.rt.catalog = () => listing.promise
  let failed = false
  const ui = mount(t, f, { route: (path, init) => {
    const { payload } = JSON.parse(init.body)
    if (payload?.check === 'catalog' && !failed) {
      failed = true
      return Promise.reject(new Error('fixture catalog failure'))
    }
    return f.fetch(path, init)
  } })
  ui.choose()
  ui.open()
  openSearch(ui, 'openai')
  await until(() => rowOf(ui, 'openai')?.getAttribute('aria-disabled') === null, 'the key route was not ready')
  const retry = await until(() => ui.button('Try again', pickerMenu(ui)), 'the catalog did not offer retry')
  ui.click(retry)
  assert.equal(rowOf(ui, 'openai').getAttribute('aria-disabled'), null)
  ui.input(searchBox(ui), f.reader)
  assert.ok(!rowOf(ui, f.reader))
  listing.resolve(models)
  await until(() => rowOf(ui, f.reader)?.textContent.includes('Draws and edits'), 'the listed drawer model never filled in')
  ui.input(searchBox(ui), 'openai')
  assert.equal(rowOf(ui, 'openai').getAttribute('aria-disabled'), null)
})

test('Whole flow: one model and effort read, draw in the background, Bring it to life, Hatch, nothing left',
  { timeout: 150_000 }, async t => {
    const f = await host(t, { more: true })
    f.rt.reasoningOf = async ref => ref === f.reader ? reasoning : undefined
    const concept = deferred(), sheet = deferred()
    f.acp.editImage = async input => {
      f.calls.push(['edit', input])
      return { base64: (await (f.calls.length === 1 ? concept.promise : sheet.promise)).toString('base64') }
    }
    const leftovers = async () => (await readdir(tmpdir())).filter(name => /^automagik-(?:agy-)?image-/.test(name))
    const before = await leftovers()
    const ui = mount(t, f)
    ui.choose()
    ui.open()
    await until(() => pickerName(ui) === 'Test Reader' && providerLine(ui) === 'Codex · Low', 'the default model and level did not appear')
    await chooseHigh(ui)
    assert.equal(ui.storage.getItem(modelKey), null)
    ui.upload()
    ui.click(await until(() => !ui.button('Read')?.disabled && ui.button('Read'), 'Read was never ready'))
    const description = await until(() => ui.studio().querySelector('[aria-label="Description"]'), 'the brief did not appear')
    assert.equal(description.value, 'A small paper pet')
    assert.deepEqual([f.reads[0].model, f.reads[0].effort, f.reads[0].untimed], ['gpt-test', 'high', true])
    assert.deepEqual(JSON.parse(ui.storage.getItem(modelKey)), { ref: f.reader, effort: 'high' })

    ui.click(ui.button('1'))
    ui.click(ui.button('Draw'))
    await until(() => ui.button('Cancel'), 'the concept was not drawing')
    const { draftId } = f.requests.find(request => request.endpoint === 'pet-studio-draw').payload
    ui.click(ui.button('Close'))
    assert.equal(ui.studio(), null)
    assert.ok(!f.requests.some(request => request.endpoint === 'pet-studio-discard'))
    assert.ok((await stat(join(f.rt.home, 'pet-studio', draftId))).isDirectory())
    assert.match(plusTile(ui).textContent, /Drawing…/)
    concept.resolve(f.png.second)
    ui.open()
    const [tile] = await drawn(ui, 1)
    assert.equal(providerLine(ui), 'Codex · High')
    assert.equal(plusTile(ui).getAttribute('aria-busy'), null)
    ui.click(tile)
    ui.click(ui.button('Bring it to life'))
    await until(() => ui.button('Cancel'), 'the poses were not drawing')
    ui.click(ui.button('Close'))
    ui.open()
    await until(() => ui.button('Cancel'), 'the poses did not resume')
    sheet.resolve(f.png.sheet)
    await preview(ui)
    assert.deepEqual(f.calls.map(([kind, { model, effort }]) => [kind, model, effort]),
      [['edit', 'gpt-test', 'high'], ['edit', 'gpt-test', 'high']])
    ui.input(ui.studio().querySelector('input[aria-label="Name"]'), 'Test Pal')
    ui.click(ui.button('Hatch'))
    await until(() => ui.document.querySelector('[data-key="pet:team:test-pal"]'), 'the new pet did not appear')
    assert.deepEqual((await readdir(join(f.rt.home, 'pets', 'test-pal'))).sort(), ['pet.json', 'sleep.webp', 'spritesheet.webp', 'studio'])
    assert.ok((await readdir(join(f.rt.home, 'pet-studio'))).every(name => !name.startsWith('d-')))
    assert.deepEqual(await readdir(f.workspace), [])
    assert.deepEqual(await readdir(f.rt.codexHome), [])
    assert.deepEqual(await leftovers(), before)
    await until(() => ui.urls.size === 0, 'the preview kept object URLs')
    assert.equal(f.network.mock.callCount(), 0)
    assert.doesNotMatch(JSON.stringify([ui.clientErrors(), f.warnings]), /A small paper pet/)
  })


test('only connected siblings inherit drawing access and a retry-only model is reachable by Tab', async t => {
  const f = await host(t, { more: true })
  const offline = { ref: 'acp-codex/offline', provider: 'acp-codex', providerName: 'Codex',
    id: 'offline', name: 'Offline', needsSignIn: true }
  f.rt.cachedCatalog().push(offline)
  const ui = mount(t, f, { route: async (path, init) => {
    const { payload, endpoint } = JSON.parse(init.body)
    if (endpoint === 'pet-studio-sources' && payload?.check === 'draw') throw new Error('Fixture check failed')
    return f.fetch(path, init)
  } })
  ui.choose()
  ui.open()
  await until(() => !ui.button('Add images').disabled, 'studio did not open')
  openSearch(ui, 'offline')
  assert.equal(rowOf(ui, offline.ref), undefined)
  ui.input(searchBox(ui), 'codex')
  const retry = await until(() => rowOf(ui, f.reader)?.querySelector('button'), 'retry did not appear')
  ui.press('Tab')
  assert.ok(ui.document.activeElement === retry, 'unexpected keyboard focus')
  assert.equal(retry.tabIndex, 0)
})

test('Antigravity and Claude read through their selected concrete model and effort', async t => {
  const f = await host(t, { more: true })
  const providers = ['acp-antigravity', 'acp-claude']
  for (const provider of providers) f.rt.cachedCatalog().push({
    provider, providerName: provider, id: 'vision-test', ref: provider + '/vision-test', name: 'Vision ' + provider,
  })
  f.rt.reasoningOf = async () => reasoning
  const probe = f.acp.asideImageSupport
  const checked = []
  f.acp.asideImageSupport = async (provider, purpose, options) => {
    checked.push([provider, purpose])
    return providers.includes(provider) || probe(provider, purpose, options)
  }
  f.acp.answerReview = f.acp.answerAside
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  for (const [index, provider] of providers.entries()) {
    await pickStudio(ui, provider + '/vision-test')
    ui.click(await until(() => pickerMenu(ui) && ui.button('High', pickerMenu(ui)), 'the model levels were not offered'))
    ui.click(await until(() => ui.button('Read') && !ui.button('Read').disabled && ui.button('Read'), 'Read was disabled'))
    await until(() => f.reads.length === index + 1 && !ui.button('Read')?.disabled, 'the read did not finish')
    assert.equal(f.reads[index].model, 'vision-test')
    assert.equal(f.reads[index].effort, 'high')
  }
  assert.deepEqual(checked.filter(([provider]) => provider === 'acp-claude'),
    [['acp-claude', 'review'], ['acp-claude', 'review']])
})

test('an empty drawer list offers the same sign-in help in the picker and the Studio', async t => {
  const f = await host(t, { configureService: service => {
    service.imageAccess = async () => ({ ready: false, signedIn: false })
    service.status = async () => ({ agents: [] })
  } })
  const ui = mount(t, f)
  ui.choose()
  ui.open()
  const hint = 'Sign in to Codex from a Bot’s chat, then try again.'
  await until(() => ui.studio().textContent.includes(hint), 'the Studio did not show the source sign-in action')
  ui.click(picker(ui))
  assert.match(pickerMenu(ui).textContent, /Sign in to Codex/)
  assert.doesNotMatch(pickerMenu(ui).textContent, /No models match your search/)
  ui.input(searchBox(ui), 'missing')
  assert.match(pickerMenu(ui).textContent, /No models match your search/)
})

test('a concrete pick that vanishes when its probe settles falls back to a drawable row', async t => {
  const f = await host(t, { more: true, key: true })
  const late = Promise.withResolvers()
  let readChecks = 0
  const ui = mount(t, f, { route: (path, init) => {
    const { endpoint, payload } = JSON.parse(init.body)
    if (endpoint === 'pet-studio-sources' && payload?.check === 'read' && payload.provider === 'acp-codex') {
      if (++readChecks === 1) throw new Error('Fixture check failed')
      return late.promise
    }
    return f.fetch(path, init)
  } })
  ui.choose()
  ui.open()
  await until(() => pickerName(ui) === 'Test Reader', 'the concrete drawer did not appear')
  await pickStudio(ui, f.reader)
  if (pickerMenu(ui)) ui.press('Escape')
  openSearch(ui, 'Test Reader')
  ui.click(await until(() => rowOf(ui, f.reader)?.querySelector('button'), 'the failed probe did not offer retry'))
  late.resolve(Response.json({ ok: true, value: { readers: [] } }))
  await until(() => pickerName(ui) === 'Codex', 'the disappeared model did not reconcile')
  assert.equal(rowOf(ui, f.reader), undefined)
})

test('opening a Solver chooser preserves scroll and shows the studio library before the catalogue', async t => {
  const f = await host(t)
  const ui = mount(t, f, { route: (path, init) => JSON.parse(init.body).endpoint === 'pets'
    ? Promise.resolve(Response.json({ ok: true, value: [
      { id: 'verified', source: 'team', version: 2, name: 'Fixture creature', made: true },
      { id: 'unverified', source: 'team', version: 1, name: 'External fixture' },
    ] })) : f.fetch(path, init) })
  const element = ui.document.defaultView.HTMLElement.prototype
  const focus = element.focus
  const initial = []
  t.mock.method(element, 'focus', function (options) {
    if (this.dataset.key) initial.push(options)
    return focus.call(this, options)
  })
  ui.choose({ ...f.rt.botOf('a'), role: SOLVER_DESCRIPTION, instructions: solverInstructions() })
  const tile = await until(() => ui.document.querySelector('[data-key="pet:team:verified"]'), 'the studio pet did not load')
  assert.ok(initial.some(options => options?.preventScroll === true))
  assert.equal(ui.document.querySelector('[data-key="pet:team:unverified"]'), null)
  const headings = [...ui.document.querySelectorAll('.bt-cs-scroll h3')].map(heading => heading.textContent)
  assert.deepEqual(headings, ['Your pets', 'Automagik'])
  ui.click(tile)
  for (const action of ['Rename', 'Edit', 'Delete']) assert.ok(ui.button(action))
})

// Settings → Pets beside mount()'s view, on the same module: the real dialog (on `pets`) and `cards`
// expanded show_settings cards of the Pets page, in a second root of the same document.
function petsUi(t, f, ui, { dialog = true, cards = 0 } = {}) {
  const { SettingsDialog, SettingsCard, settingsTarget, setSettingsPages, PAGE_ICONS, PageBoundary, SettingsPage, call } = ui.exports
  const h = React.createElement
  let closes = 0, page = 'pets', shownCards = cards, mounted = true
  const roster = () => {
    const bots = Object.values(f.rt.state.bots)
    return { bots, rooms: [], byId: Object.fromEntries(bots.map(bot => [bot.id, bot])), roomsById: {}, prefs: {} }
  }
  const actions = {
    pets: () => call('pets'),
    petUse: (botId, source, id) => call('pet-use', { botId, source, id }),
    closeSettings: () => { closes++ },
    openSettings: (next) => { page = next; draw() },
    pluginSettings: () => [],
    // General (T10 step 7) mounts LocationsSection, whose effect calls folders() at once
    // (settings.js:190-193); answered as fixtures/settings-dialog.mjs:66 answers it.
    folders: async () => ({}),
  }
  const release = setSettingsPages({ PAGE_ICONS, PageBoundary, SettingsPage })
  const box = ui.document.createElement('div')
  ui.document.body.append(box)
  const root = createRoot(box)
  const draw = () => flushSync(() => root.render(h(React.Fragment, null,
    dialog ? h(SettingsDialog, { page, roster: roster(), actions, useUpdate: () => undefined }) : null,
    Array.from({ length: shownCards }, (_, index) => h('div', { key: index, 'data-card': index },
      h(SettingsCard, { target: settingsTarget({ page: 'pets' }, roster()), roster: roster(), actions, startOpen: true }))))))
  const unmount = () => { if (mounted) { mounted = false; flushSync(() => root.unmount()); release() } }
  // mount()'s own cleanup closes the window first; each case also unmounts at its end.
  t.after(() => { try { unmount() } catch { /* the window is already closed */ } })
  draw()
  const scope = index => (index === undefined ? ui.document.querySelector('.bt-settings') : ui.document.querySelector(`[data-card="${index}"] .bt-setcard`))
  return {
    draw, scope, unmount, closes: () => closes,
    row: (id, index) => scope(index)?.querySelector(`[data-pet-row="${id}"]`),
    view: index => scope(index)?.querySelector('[data-pet-view]'),
  }
}

const ANIMATIONS = ['idle', 'running-right', 'running-left', 'waving', 'jumping', 'failed', 'waiting', 'running', 'review', 'sleep', 'look']
const LABELS = ['Idle', 'Running right', 'Running left', 'Waving', 'Jumping', 'Failed', 'Waiting', 'Running', 'Reviewing', 'Sleep', 'Look']
const SHEET_ROWS = ['idle', 'running-right', 'running-left', 'waving', 'jumping', 'failed', 'waiting', 'running', 'review', 'sleep', 'idle']

// Create → one concept → poses → Hatch, with the default drawer (two provider calls), from `where`.
async function hatchFrom(ui, where, name) {
  const create = ui.button('Create', where)
  create.focus()
  ui.click(create)
  ui.describe('A small test character')
  await readyToDraw(ui)
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  const [concept] = await drawn(ui, 1)
  ui.click(concept)
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  ui.input(ui.studio().querySelector('input[aria-label="Name"]'), name)
  ui.click(ui.button('Hatch'))
}

function wrapStudioFocus(ui) {
  const focusable = [...ui.studio().querySelectorAll('button, input, select, textarea, [tabindex]')]
    .filter(node => !node.disabled && node.tabIndex >= 0 && !node.closest('[hidden]'))
  const first = focusable[0], last = focusable.at(-1)
  last.focus()
  assert.equal(ui.press('Tab').defaultPrevented, true)
  assert.equal(ui.document.activeElement, first)
  first.focus()
  assert.equal(ui.press('Tab', { shiftKey: true }).defaultPrevented, true)
  assert.equal(ui.document.activeElement, last)
}

test('Settings → Pets creates a pet with no Bot, opens it, edits, renames and deletes it, and its wearers follow', { timeout: 180_000 }, async t => {
  const f = await host(t, { more: true })
  const ui = mount(t, f)
  const pets = petsUi(t, f, ui)
  const settings = pets.scope()
  assert.equal(settings.querySelector('header[data-title-head] h1').textContent, 'Pets')
  const nav = ui.button('Pets', settings.querySelector('.bt-settings-nav'))
  assert.ok(nav)
  assert.equal(nav.getAttribute('aria-current'), 'page')
  assert.equal(nav.querySelectorAll('svg path').length, 5)
  await until(() => settings.textContent.includes('No pets yet.'), 'the empty library did not appear')
  const create = ui.button('Create', settings)
  assert.ok(create)
  assert.ok([...settings.querySelectorAll('h3')].some(heading => heading.textContent === 'Your pets'))
  const botsBefore = Object.keys(f.saved().bots).sort()

  create.focus()
  ui.click(create)
  assert.ok(ui.studio())
  assert.equal(ui.document.activeElement, ui.button('Close'))
  wrapStudioFocus(ui)
  ui.press('Escape')
  assert.equal(ui.studio(), null)
  assert.equal(pets.closes(), 0)
  assert.ok(pets.scope())
  assert.equal(ui.document.activeElement, create)

  create.focus()
  ui.click(create)
  ui.describe('A small test character')
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  await pickStudio(ui, 'acp-antigravity')
  ui.click(ui.button('1'))
  await readyToDraw(ui)
  ui.click(ui.button('Draw'))
  const [concept] = await drawn(ui, 1)
  ui.click(concept)
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  ui.input(ui.studio().querySelector('input[aria-label="Name"]'), 'Test Pal')
  ui.click(ui.button('Hatch'))
  const row = await until(() => !ui.studio() && pets.row('test-pal'), 'Hatch did not add the pet to Settings')
  assert.equal(ui.document.activeElement, row)
  assert.equal(f.agy.length, 2)
  assert.deepEqual(Object.keys(f.saved().bots).sort(), botsBefore)
  assert.ok(Object.values(f.saved().bots).every(bot => bot.avatar?.pet?.id !== 'test-pal'))
  assert.ok(!f.requests.some(request => ['create-bot', 'pet-use'].includes(request.endpoint)))
  assert.doesNotMatch(settings.textContent, /No pets yet\./)
  assert.equal(row.querySelector('.bt-plist-name')?.textContent, 'Test Pal')

  ui.click(row)
  const view = () => pets.view()
  const viewButton = label => ui.button(label, view())
  assert.equal(view().dataset.petView, 'test-pal')
  assert.equal(view().querySelector('h3').textContent, 'Test Pal')
  assert.equal(ui.document.activeElement, viewButton('Back'))
  const animations = [...view().querySelectorAll('[data-animation]')]
  assert.deepEqual(animations.map(animation => animation.dataset.animation), ANIMATIONS)
  assert.deepEqual(animations.map(animation => animation.lastElementChild.textContent), LABELS)
  assert.deepEqual(animations.map(animation => animation.querySelector('.bt-pet').dataset.row), SHEET_ROWS)
  assert.deepEqual([...view().querySelectorAll('[role="group"][aria-label="Test Pal"] button')].map(button => button.textContent),
    ['Edit', 'Rename', 'Delete'])
  ui.press('Escape')
  assert.equal(view(), null)
  assert.equal(ui.document.activeElement, pets.row('test-pal'))
  assert.equal(pets.closes(), 0)
  ui.click(pets.row('test-pal'))

  const wear = botId => f.postOwner('pet-use', { botId, id: 'test-pal', source: 'team' })
  assert.equal((await (await wear('a')).json()).ok, true)
  f.rt.state.bots['solver-fixture'] = { ...f.rt.botOf('a'), id: 'solver-fixture', color: 'red',
    role: SOLVER_DESCRIPTION, instructions: solverInstructions(), avatar: { shape: 'frog' } }
  await f.rt.save()
  assert.equal((await (await wear('solver-fixture')).json()).ok, true)
  const before = ui.servedPet(f.rt.botOf('a').avatar.pet)
  const library = await (await f.postOwner('pets', {})).json()
  const rev1 = library.value?.find(pet => pet.id === 'test-pal' && pet.made === true)?.rev
  assert.ok(rev1)
  const petDir = join(f.rt.home, 'pets', 'test-pal')
  const sheetDigest = async () => digest(await readFile(join(petDir, 'spritesheet.webp')))
  const sheet0 = await sheetDigest()
  const diskName = async () => JSON.parse(await readFile(join(petDir, 'pet.json'), 'utf8')).displayName
  const form = () => view().querySelector('form[data-pet-library]')
  const field = () => form()?.querySelector('input[aria-label="Name"]')
  const edit = () => {
    const button = viewButton('Edit')
    button.focus()
    ui.click(button)
    return until(() => ui.button('Redraw'), 'Edit did not restore the saved concept')
  }

  await edit()
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  assert.equal(f.agy.length, 2)
  ui.click(ui.button('Hatch'))
  await until(() => !ui.studio(), 'the saved poses did not hatch')
  assert.equal(ui.document.activeElement, viewButton('Edit'))
  await until(() => f.saved().bots.a.avatar.pet.rev === rev1, 'the Bot did not receive the content revision')
  await until(() => f.saved().bots['solver-fixture'].avatar.pet.rev === rev1,
    'the Solver did not receive the content revision')
  assert.equal(await sheetDigest(), sheet0)
  assert.equal(f.agy.length, 2)
  const savedSheet = new URL(ui.servedPet(f.rt.botOf('a').avatar.pet).sheet, ui.document.baseURI)
  assert.equal(savedSheet.pathname, new URL(before.sheet, ui.document.baseURI).pathname)
  assert.equal(savedSheet.searchParams.get('r'), rev1)

  ui.click(viewButton('Rename'))
  assert.ok(field())
  assert.equal(ui.document.activeElement, field())
  ui.press('Escape')
  assert.equal(form(), null)
  assert.ok(view())
  assert.equal(pets.closes(), 0)
  assert.equal(ui.document.activeElement, viewButton('Rename'))
  ui.click(viewButton('Rename'))
  ui.input(field(), 'Test Pal Two')
  ui.click(ui.button('Save', form()))
  await until(() => view().querySelector('h3').textContent === 'Test Pal Two', 'Rename did not refresh the view')
  assert.equal(ui.document.activeElement, viewButton('Rename'))
  assert.equal(await diskName(), 'Test Pal Two')
  assert.equal(f.saved().bots.a.avatar.pet.rev, rev1)
  assert.equal(f.saved().bots['solver-fixture'].avatar.pet.rev, rev1)
  assert.equal(await sheetDigest(), sheet0)

  await edit()
  await pickStudio(ui, 'acp-antigravity')
  ui.input([...ui.studio().querySelectorAll('label')].find(label => label.textContent === 'Change it').querySelector('textarea'), 'A slightly brighter coat')
  ui.click(ui.button('Redraw'))
  const concepts = await drawn(ui, 2)
  ui.click(concepts.at(-1))
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  ui.click(ui.button('Hatch'))
  const revised = await until(() => f.saved().bots.a.avatar.pet.rev !== rev1 && f.saved().bots.a.avatar.pet.rev,
    'Hatch did not revise the worn pet')
  await until(() => f.saved().bots['solver-fixture'].avatar.pet.rev === revised, 'the Solver did not receive the revision')
  const after = ui.servedPet(f.rt.botOf('a').avatar.pet)
  assert.notEqual(after.sheet, before.sheet)
  assert.notEqual(after.sleep, before.sleep)
  assert.match(after.sheet, new RegExp('[?&]r=' + revised))
  assert.match(after.sleep, new RegExp('[?&]r=' + revised))
  const stateBots = async () => (await (await f.postOwner('state', {})).json()).value.bots
  const revisedBots = await stateBots()
  assert.equal(revisedBots.find(bot => bot.id === 'a').avatar.pet.rev, revised)
  assert.equal(revisedBots.find(bot => bot.id === 'solver-fixture').avatar.pet.rev, revised)
  assert.equal(f.agy.length, 4)
  await until(() => !ui.studio(), 'the revised pet did not hatch')
  assert.equal(ui.document.activeElement, viewButton('Edit'))

  const readOnly = t.mock.method(f.rt, 'readOnly', () => 'The team is read-only.')
  const refusal = () => form()?.querySelector('.bt-error[role="alert"]')?.textContent === 'This host can only read the team.'
  ui.click(viewButton('Rename'))
  ui.input(field(), 'Nope')
  ui.click(ui.button('Save', form()))
  await until(refusal, 'the rename refusal did not appear')
  ui.click(ui.button('Cancel', form()))
  ui.click(viewButton('Delete'))
  ui.click(ui.button('Delete', form()))
  await until(refusal, 'the delete refusal did not appear')
  ui.click(ui.button('Keep', form()))
  assert.equal(await diskName(), 'Test Pal Two')
  assert.ok((await stat(petDir)).isDirectory())
  assert.equal(f.saved().bots.a.avatar.pet.id, 'test-pal')
  assert.equal(f.saved().bots['solver-fixture'].avatar.pet.id, 'test-pal')
  readOnly.mock.restore()

  ui.click(viewButton('Delete'))
  assert.match(form().textContent, /Delete this pet\?/)
  assert.equal(ui.document.activeElement, ui.button('Keep', form()))
  ui.click(ui.button('Keep', form()))
  assert.equal(form(), null)
  assert.equal(ui.document.activeElement, viewButton('Delete'))
  ui.click(viewButton('Delete'))
  ui.click(ui.button('Delete', form()))
  await until(() => !view() && !pets.row('test-pal'), 'Delete did not remove the pet from Settings')
  assert.equal(ui.document.activeElement, ui.button('Create', settings))
  assert.match(settings.textContent, /No pets yet\./)
  await assert.rejects(stat(petDir), { code: 'ENOENT' })
  const made = JSON.parse(await readFile(join(f.rt.home, 'pet-studio', 'made.json'), 'utf8'))
  assert.equal(Object.hasOwn(made, 'test-pal'), false)
  const { solverDefaultShape } = await import('../src/shared/solver-looks.js')
  const assertReleased = (ordinary, solver) => {
    assert.equal(ordinary.avatar ?? null, null)
    assert.equal(ordinary.color ?? null, null)
    assert.equal(solver.avatar.pet, undefined)
    assert.equal(solver.avatar.shape, solverDefaultShape('solver-fixture'))
    assert.equal(solver.color, 'red')
  }
  assertReleased(f.saved().bots.a, f.saved().bots['solver-fixture'])
  const releasedBots = await stateBots()
  assertReleased(releasedBots.find(bot => bot.id === 'a'), releasedBots.find(bot => bot.id === 'solver-fixture'))

  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.openai, [])
  assert.equal(f.network.mock.callCount(), 0)
  pets.unmount()
})

test('Settings → Pets: two cards and the dialog stay right, keep their own forms and drop late replies', { timeout: 150_000 }, async t => {
  const f = await host(t)
  let failing = 0, holding = false
  const gates = []
  t.after(() => { for (const gate of gates) gate.resolve() })
  const message = 'The pet library could not be read.'
  const ui = mount(t, f, { route: async (path, init) => {
    const { endpoint } = JSON.parse(init.body)
    if (endpoint === 'pets' && failing > 0) {
      failing--
      return Response.json({ ok: false, error: { code: 'bot/error', message } })
    }
    if (endpoint === 'pets' && holding) {
      const stale = await f.fetch(path, init)
      const gate = deferred()
      gates.push(gate)
      await gate.promise
      return stale
    }
    return f.fetch(path, init)
  } })
  const pets = petsUi(t, f, ui, { cards: 2 })
  await until(() => [0, 1].every(i => pets.scope(i)?.textContent.includes('No pets yet.')) &&
    pets.scope().textContent.includes('No pets yet.'), 'the cards and dialog did not show the empty library')
  for (const i of [0, 1]) assert.equal(pets.scope(i).querySelectorAll('.bt-setcard-icon svg path').length, 5)

  const create = ui.button('Create', pets.scope(1))
  create.focus()
  ui.click(create)
  assert.equal(ui.document.activeElement, ui.button('Close'))
  wrapStudioFocus(ui)
  ui.press('Escape')
  assert.equal(ui.studio(), null)
  assert.equal(pets.closes(), 0)
  for (const i of [0, 1]) assert.equal(pets.scope(i).querySelector('.bt-setcard-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(ui.document.activeElement, create)

  const card0 = pets.scope(0)
  await hatchFrom(ui, pets.scope(1), 'Test Pal')
  const firstRow = await until(() => !ui.studio() && pets.row('test-pal', 1), 'Hatch did not refresh its card')
  assert.equal(ui.document.activeElement, firstRow)
  assert.deepEqual(f.calls.map(([kind]) => kind), ['draw', 'edit'])
  await until(() => pets.row('test-pal', 0) && pets.row('test-pal'), 'the change did not refresh the other card and dialog')
  assert.equal(pets.scope(0), card0)

  const form = index => pets.view(index)?.querySelector('form[data-pet-library]')
  const field = index => form(index)?.querySelector('input[aria-label="Name"]')
  const nameIn = index => pets.view(index)?.querySelector('h3')?.textContent
  for (const i of [0, 1]) ui.click(pets.row('test-pal', i))
  ui.click(ui.button('Rename', pets.view(0)))
  assert.ok(field(0))
  ui.click(ui.button('Delete', pets.view(1)))
  assert.match(form(1).textContent, /Delete this pet\?/)
  ui.click(ui.button('Keep', form(1)))
  assert.equal(form(1), null)
  assert.ok(field(0))
  ui.input(field(0), 'Test Pal Two')
  ui.click(ui.button('Save', form(0)))
  await until(() => nameIn(0) === 'Test Pal Two', 'the renaming card did not update')
  await until(() => nameIn(1) === 'Test Pal Two' && pets.row('test-pal').querySelector('.bt-plist-name')?.textContent === 'Test Pal Two',
    'the other card and dialog did not update after Rename')

  const window = ui.document.defaultView
  const focus = () => flushSync(() => window.dispatchEvent(new window.Event('focus')))
  holding = true
  focus()
  await until(() => gates.length === 3, 'each surface should have one in-flight Pets read')
  holding = false
  await f.postOwner('pet-rename', { id: 'test-pal', name: 'Fresh Name' })
  ui.document.dispatchEvent(new window.Event('visibilitychange'))
  const fresh = () => [nameIn(0), nameIn(1), pets.row('test-pal')?.querySelector('.bt-plist-name')?.textContent].every(name => name === 'Fresh Name')
  await until(fresh, 'the visibility refresh did not show the new name')
  for (const gate of gates) gate.resolve()
  await delay(100)
  assert.ok(fresh(), 'the late replies did not replace the new name')

  failing = 3
  focus()
  const errorIn = index => pets.scope(index).querySelector('[role="alert"]')
  await until(() => [undefined, 0, 1].every(i =>
    errorIn(i)?.textContent === message && ui.button('Try again', pets.scope(i)) && (pets.row('test-pal', i) || pets.view(i))),
  'each surface should keep its contents and offer its own retry')
  const settings = pets.scope()
  assert.ok(!settings.querySelector('.bt-settings-page').firstElementChild?.matches('.bt-error, .bt-plist-error'))
  const nav = settings.querySelector('.bt-settings-nav')
  ui.click(ui.button('General', nav))
  assert.ok(!settings.textContent.includes(message))
  ui.click(ui.button('Pets', nav))
  await until(() => pets.row('test-pal'), 'the remounted Pets page did not load the row')
  assert.equal(errorIn(), null)
  ui.click(ui.button('Try again', pets.scope(0)))
  await until(() => !errorIn(0), 'retry did not clear the first card error')
  assert.equal(errorIn(1)?.textContent, message)
  ui.click(ui.button('Try again', pets.scope(1)))
  await until(() => !errorIn(1), 'retry did not clear the second card error')
  pets.unmount()
})

test('Settings → Pets: a draw from a card keeps running after the card closes and resumes from another consumer', { timeout: 120_000 }, async t => {
  const f = await host(t, { references: true })
  const gate = deferred()
  f.acp.editImage = ({ signal }) => Promise.race([
    gate.promise, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  ])
  const ui = mount(t, f)
  const pets = petsUi(t, f, ui, { dialog: false, cards: 2 })
  const create = index => ui.button('Create', pets.scope(index))
  const drawing = index => [...pets.scope(index).querySelectorAll('[role="status"]')].some(node => node.textContent === 'Drawing…')
  ui.click(await until(() => create(1), 'the card did not offer Create'))
  ui.describe('A small paper pet')
  ui.upload()
  await until(() => ui.studio().querySelector('img[alt="Reference image"]'), 'the reference did not upload')
  await readyToDraw(ui)
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  const drawCount = () => f.requests.filter(request => request.endpoint === 'pet-studio-draw').length
  await until(() => drawCount() === 1, 'the draw did not start')
  ui.click(ui.button('Close'))
  assert.equal(ui.studio(), null)

  await until(() => [0, 1].every(i => create(i).getAttribute('aria-busy') === 'true' && drawing(i)),
    'the cards did not show the background draw')
  ui.choose()
  const chooserCreate = () => ui.document.querySelector('.bt-cs-new')
  assert.equal(chooserCreate().getAttribute('aria-busy'), 'true')

  const collapse = index => ui.click(pets.scope(index).querySelector('.bt-setcard-toggle'))
  collapse(1)
  assert.ok(drawing(0))
  create(0).focus()
  ui.click(create(0))
  await until(() => ui.studio().querySelector('.bt-cs-grid .bt-cs-drawing-tile [role="status"]'), 'the studio did not resume the running draw')
  gate.resolve({ base64: f.png.second.toString('base64') })
  await drawn(ui, 1)
  assert.equal(drawCount(), 1)
  await until(() => !drawing(0) && !chooserCreate().hasAttribute('aria-busy'), 'the background indicators did not clear')

  ui.click(ui.button('Close'))
  ui.click(ui.button('Discard'))
  assert.equal(ui.studio(), null)
  assert.equal(ui.document.activeElement, create(0))
  ui.click(create(0))
  collapse(0)
  assert.equal(ui.studio(), null)
  assert.equal(ui.document.activeElement, ui.document.body)
  pets.unmount()
})

test('Choose a character keeps its library form, and a late reply never closes a newer form', { timeout: 75_000 }, async t => {
  const f = await host(t)
  let held
  const ui = mount(t, f, { route: async (path, init) => {
    if (JSON.parse(init.body).endpoint === 'pet-rename' && held) {
      const gate = held
      held = undefined
      await gate.promise
    }
    return f.fetch(path, init)
  } })
  ui.choose()
  ui.open()
  ui.describe('A small test character')
  await readyToDraw(ui)
  ui.click(ui.button('1'))
  ui.click(ui.button('Draw'))
  const [concept] = await drawn(ui, 1)
  ui.click(concept)
  ui.click(ui.button('Bring it to life'))
  await preview(ui)
  ui.input(ui.studio().querySelector('input[aria-label="Name"]'), 'Test Pal')
  ui.click(ui.button('Hatch'))
  const tile = () => ui.document.querySelector('[data-key="pet:team:test-pal"]')
  await until(tile, 'Choose a character did not list the hatched pet')
  const form = () => ui.document.querySelector('form[data-pet-library]')
  const field = () => form()?.querySelector('input[aria-label="Name"]')
  const save = () => ui.button('Save', form())

  ui.click(ui.button('Rename'))
  assert.equal(form().children.length, 2)
  const [label, buttons] = form().children
  assert.ok(label.matches('label.bt-field'))
  assert.equal(label.querySelector('span.bt-field-label').textContent, 'Name')
  assert.ok(field().matches('input.bt-input'))
  assert.equal(field().getAttribute('aria-label'), 'Name')
  assert.equal(field().maxLength, 60)
  assert.equal(field().value, 'Test Pal')
  assert.equal(ui.document.activeElement, field())
  assert.ok(buttons.matches('div.bt-actions'))
  assert.equal(buttons.querySelector('button[type="submit"].bt-soft.bt-soft-sm').textContent, 'Save')
  assert.equal(buttons.querySelector('button[type="button"].bt-soft.bt-soft-sm').textContent, 'Cancel')
  ui.click(ui.button('Cancel', form()))
  assert.equal(form(), null)
  ui.click(ui.button('Delete'))
  assert.equal(form().querySelector('p.bt-note').textContent, 'Delete this pet?')
  assert.ok(ui.button('Delete', form()))
  const keep = ui.button('Keep', form())
  assert.ok(keep)
  assert.equal(ui.document.activeElement, keep)
  ui.click(keep)
  assert.equal(form(), null)

  const gate = held = deferred()
  t.after(() => gate.resolve())
  ui.click(ui.button('Rename'))
  ui.input(field(), 'Late Name')
  ui.click(save())
  assert.equal(save().disabled, true)
  ui.press('Escape', { target: field() })
  assert.equal(form(), null)
  ui.click(ui.button('Rename'))
  assert.equal(field().value, 'Test Pal')
  assert.equal(save().disabled, true)
  gate.resolve()
  await until(() => tile().textContent.includes('Late Name'), 'the late reply did not refresh the tile')
  await delay(50)
  assert.ok(form(), 'a late reply leaves the newer form open')
  assert.equal(save().disabled, false)
})

const petsBrowser = sharedBrowserPage()

test('Settings → Pets: the studio opens frontmost over Settings and over a card, Tab stays in it and Escape closes only it', async t => {
  const page = await petsBrowser(t, { viewport: { width: 1200, height: 900 }, reducedMotion: 'reduce' })
  if (!page) return
  const app = await build({
    entryPoints: [join(plugin, 'test/fixtures/pets-browser-app.js')],
    bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'], loader: { '.css': 'text' },
  })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text()) })
  await page.route('**/*', route => {
    const request = route.request()
    if (request.url() === 'https://automagik.test/') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>*{box-sizing:border-box}html,body,#root{height:100%;margin:0}body{background:var(--bt-main)}</style><div id="root"></div>' })
    }
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/api/omni-ui')) {
      return route.fulfill({ json: { ok: false, error: { code: 'bot/refused', message: 'Offline in this test.' } } })
    }
    return route.abort()
  })
  await page.goto('https://automagik.test/')
  await page.addScriptTag({ content: seedsBuild.outputFiles[0].text })
  await page.addScriptTag({ content: 'window.require=name=>name===\'@deepseek-ai/dsh-client-ui-primitives\'?{MarkdownText:()=>null}:window.nativeSeeds[name];' })
  await page.addScriptTag({ content: app.outputFiles[0].text })

  const studio = page.locator('.bt-cs-studio [role="dialog"]')
  const frontmost = () => studio.evaluate(node => {
    const { left, top, width, height } = node.getBoundingClientRect()
    return Boolean(document.elementFromPoint(left + width / 2, top + height / 2)?.closest('.bt-cs-studio'))
  })
  const focusInStudio = () => page.evaluate(() => Boolean(document.activeElement.closest('.bt-cs-studio')))
  const focused = button => button.evaluate(node => document.activeElement === node)
  const closes = () => page.evaluate(() => window.closes)
  const escape = () => page.keyboard.press('Escape')
  const mountView = view => page.evaluate(view => window.mount({ view }), view)
  const byName = (scope, name) => scope.getByRole('button', { name, exact: true })

  await mountView('dialog')
  const settings = page.locator('.bt-settings')
  assert.equal(await settings.locator('header[data-title-head] h1').textContent(), 'Pets')
  const create = byName(settings, 'Create')
  await create.click()
  assert.ok(await frontmost())
  assert.ok(await focusInStudio())
  const count = await studio.evaluate(node => [...node.querySelectorAll('button, input, select, textarea, [tabindex]')]
    .filter(item => !item.disabled && item.tabIndex >= 0 && !item.closest('[hidden]')).length)
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i <= count; i++) {
      await page.keyboard.press(key)
      assert.ok(await focusInStudio(), key + ' moved focus out of the studio')
    }
  }
  await escape()
  assert.equal(await studio.count(), 0)
  assert.equal(await closes(), 0)
  assert.ok(await focused(create))

  const row = settings.locator('[data-pet-row="test-pal"]')
  await row.click()
  const view = settings.locator('[data-pet-view]')
  const edit = byName(view, 'Edit')
  await edit.click()
  assert.ok(await frontmost())
  await escape()
  assert.equal(await studio.count(), 0)
  assert.equal(await closes(), 0)
  assert.ok(await focused(edit))
  await escape()
  assert.equal(await view.count(), 0)
  assert.ok(await focused(row))
  assert.equal(await closes(), 0)
  await escape()
  assert.equal(await closes(), 1)

  await mountView('card')
  const cardCreate = byName(page.locator('.bt-setcard'), 'Create')
  await cardCreate.click()
  assert.ok(await frontmost())
  await escape()
  assert.equal(await studio.count(), 0)
  assert.ok(await focused(cardCreate))
  assert.deepEqual(errors, [])
})
