import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { assertBefore, assertNavOrder, navRowsOf } from './fixtures/settings-nav.mjs'

const harness = process.env.DSH_HARNESS
const { JSDOM } = createRequire(join(harness, 'package.json'))('jsdom')
const assets = join(harness, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/assets')
const frontend = readFileSync(join(assets, readdirSync(assets).find(name => /^index-.*\.js$/.test(name))), 'utf8')
const seed = /function (\w+)\(\)\{return\{react:[\s\S]*?\}\}/.exec(frontend)
assert.ok(seed, 'use the React seed that DSH supplies in the app')
const seeds = await build({
  stdin: { contents: `${frontend.slice(0, seed.index + seed[0].length)}; globalThis.nativeSeeds = ${seed[1]}();`, resolveDir: assets },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})
const compiled = await build({
  entryPoints: [new URL('../src/client/settings.js', import.meta.url).pathname], bundle: true, format: 'cjs', platform: 'browser', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

async function until(check, description) {
  const deadline = Date.now() + 5000
  while (!check()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// The real dialog under DSH's React in a JSDOM window. JSDOM lays nothing out, so each row
// reports a 28px slot by its place among its siblings, and motion is reduced so the thumb
// jumps: where it sits can be read at once. JSDOM has no scrollIntoView; a stand-in records
// which nav row asked to be shown, and how.
function mount(t, props) {
  const { window } = new JSDOM('<!doctype html><body><div id="root"></div></body>', { pretendToBeVisual: true, url: 'http://localhost' })
  const { document } = window
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  Object.defineProperty(window.HTMLElement.prototype, 'offsetTop', { configurable: true, get() { return this.parentElement ? [...this.parentElement.children].indexOf(this) * 28 : 0 } })
  Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { return 28 } })
  const scrolled = []
  window.HTMLElement.prototype.scrollIntoView = function (options) {
    if (this.closest('nav.bt-settings-nav')) scrolled.push([this.textContent, { ...options }])
  }
  const sandbox = {
    window, document, navigator: window.navigator, MutationObserver: window.MutationObserver, console,
    getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window), AbortController, setTimeout, clearTimeout, performance, TextEncoder, TextDecoder,
  }
  runInNewContext(seeds.outputFiles[0].text, sandbox)
  const native = sandbox.nativeSeeds
  const module = { exports: {} }
  // The nav makes no call; a page that asks gets no answer.
  runInNewContext(compiled.outputFiles[0].text, { ...sandbox, module, exports: module.exports, require: name => native[name], fetch: () => new Promise(() => {}) })
  const { SettingsDialog } = module.exports
  const h = native.react.createElement
  const { flushSync } = native['react-dom']
  const root = native['react-dom/client'].createRoot(document.querySelector('#root'))
  const render = next => flushSync(() => root.render(h(SettingsDialog, next)))
  render(props)
  t.after(() => { flushSync(() => root.unmount()); window.close() })
  const nav = document.querySelector('nav.bt-settings-nav')
  return { render, scrolled, rows: () => navRowsOf(document), chosen: () => nav.querySelector('[aria-current="page"]'), thumb: () => nav.querySelector('.bt-thumb').style.transform }
}

const roster = { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {} }
const props = label => ({ page: 'general', roster, actions: { openSettings() {}, closeSettings() {}, folders: async () => ({}), pluginSettings: () => [{ id: 'moving', label, Component: () => null }] } })
const NEAREST = { block: 'nearest', inline: 'nearest' }

test('the open page row is scrolled into view and keeps the thumb when the rows move on the same page', async t => {
  const view = mount(t, props('Zulu'))
  assertNavOrder(view.rows(), 'en', ['About Automagik'])
  assert.equal(view.chosen().textContent, 'General')
  assert.equal(view.thumb(), `translateY(${view.chosen().offsetTop}px)`)
  await until(() => view.scrolled.length === 1, 'the open page row scrolled into view')
  assert.deepEqual(view.scrolled, [['General', NEAREST]])
  const before = view.chosen().offsetTop
  // A plugin's label changes while General stays open: its row moves above General.
  view.render(props('Aardvark'))
  assertBefore(assertNavOrder(view.rows(), 'en', ['About Automagik']), 'Aardvark', 'General')
  assert.equal(view.chosen().textContent, 'General')
  assert.equal(view.chosen().offsetTop, before + 28)
  assert.equal(view.thumb(), `translateY(${view.chosen().offsetTop}px)`)
  await until(() => view.scrolled.length === 2, 'the moved row scrolled into view')
  assert.deepEqual(view.scrolled[1], ['General', NEAREST])
})
