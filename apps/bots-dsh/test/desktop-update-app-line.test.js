import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { DICTIONARY } from '../src/client/i18n.js'

// A copy of the desktop app installed from the deb downloads no app update, and the plugin lane
// waits for the app's line (apps/desktop src/frame.js updatePresentation: the available phase
// carries `notice: { code: 'app-line', line }`). The sidebar's pill says so, in the reader's
// language, instead of only "Automagik 3.191.0 is out".

// The pill's module as the browser gets it, with stand-ins for the platform it runs on.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/desktop-update.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  require: (name) => {
    const platform = {
      react: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }), useState: initial => [initial, () => {}], useEffect: () => {}, useRef: initial => ({ current: initial }), useLayoutEffect: () => {}, useMemo: fn => fn(), useCallback: fn => fn, useSyncExternalStore: () => undefined, Fragment: 'fragment', forwardRef: fn => fn, memo: fn => fn, createContext: () => ({}), useContext: () => undefined },
      'react-dom': { createPortal: node => node },
      '@deepseek-ai/dsh-client-ui-primitives': {},
    }
    if (!(name in platform)) throw new Error(`no platform module ${name}`)
    return platform[name]
  },
  document: undefined, window: undefined, Date, Math, JSON, Intl, setTimeout, clearTimeout,
})
// Its objects come from the bundle's own realm: compared as plain data.
const updatePill = state => JSON.parse(JSON.stringify(module.exports.updatePill(state)))

const KEY = 'Plugins {line} wait for the app {line}. Install the package to update.'
const TEXT = 'Plugins 3.191 wait for the app 3.191. Install the package to update.'
const notice = { code: 'app-line', line: '3.191', app: '3.189' }

test('from the deb, the pill of an app update that is out says the plugins wait for it', () => {
  assert.deepEqual(updatePill({ phase: 'available', version: '3.191.0', notice }), { label: TEXT, title: TEXT, primary: true })
})

test('the pill says it only where installing the release out moves the plugins', () => {
  const out = { label: 'Automagik 3.191.0 is out', primary: true }
  // The lane's line is older than the app's: installing helps nothing.
  assert.deepEqual(updatePill({ phase: 'available', version: '3.191.0', notice: { ...notice, line: '3.188' } }), out)
  assert.deepEqual(updatePill({ phase: 'available', version: '3.191.0', notice: { ...notice, line: '3.189' } }), out)
  // The release that is out is not on the lane's line, or not named.
  assert.deepEqual(updatePill({ phase: 'available', version: '3.190.0', notice }), { label: 'Automagik 3.190.0 is out', primary: true })
  assert.deepEqual(updatePill({ phase: 'available', version: '3.192.0', notice }), { label: 'Automagik 3.192.0 is out', primary: true })
  assert.deepEqual(updatePill({ phase: 'available', notice }), { label: 'An update is out', primary: true })
  // Lines compare as numbers: 3.10 is after 3.9.
  const ten = 'Plugins 3.10 wait for the app 3.10. Install the package to update.'
  assert.deepEqual(updatePill({ phase: 'available', version: '3.10.0', notice: { code: 'app-line', line: '3.10', app: '3.9' } }), { label: ten, title: ten, primary: true })
  assert.deepEqual(updatePill({ phase: 'available', version: '3.9.1', notice: { code: 'app-line', line: '3.9', app: '3.10' } }), { label: 'Automagik 3.9.1 is out', primary: true })
})

test('an available update without that notice, and every other phase, keep their pill exactly', () => {
  const out = { label: 'Automagik 3.191.0 is out', primary: true }
  assert.deepEqual(updatePill({ phase: 'available', version: '3.191.0' }), out)
  assert.deepEqual(updatePill({ phase: 'available' }), { label: 'An update is out', primary: true })
  for (const odd of [null, '', 'Plugins wait', { code: 'dsh-range', line: '3.191' }, { code: 'app-line' }, { code: 'app-line', line: '3.191' }, { code: 'app-line', line: '/private/x', app: '3.189' }, { code: 'app-line', line: 3.191, app: '3.189' }, { code: 'app-line', line: '3.191', app: '/x' }]) {
    assert.deepEqual(updatePill({ phase: 'available', version: '3.191.0', notice: odd }), out, JSON.stringify(odd))
  }
  assert.deepEqual(updatePill({ phase: 'ready', version: '3.191.0', notice }), { label: 'Restart to update to 3.191.0', primary: true })
  assert.deepEqual(updatePill({ phase: 'checking', notice }), { label: 'Checking for updates…', busy: true })
  assert.deepEqual(updatePill({ phase: 'installing', notice }), { label: 'Installing the update…', busy: true })
  assert.deepEqual(updatePill({ phase: 'downloading', percent: 4, notice }), { label: 'Updating · 4%', busy: true })
  assert.deepEqual(updatePill({ phase: 'error', failure: 'check', notice }), { label: 'Update check failed · Retry' })
  assert.equal(updatePill({ phase: 'idle', notice }), null)
})

const placeholders = text => (text.match(/\{\w+\}/g) ?? []).sort()
const ptBR = JSON.parse(readFileSync(new URL('../../locale-pt-br-dsh/src/client/locales/pt-BR/omni-ui.json', import.meta.url), 'utf8'))

test('the notice is translated in Chinese and Brazilian Portuguese with the same placeholders', () => {
  for (const [language, text] of [['zh', DICTIONARY.zh[KEY]], ['pt-BR', ptBR[KEY]]]) {
    assert.ok(typeof text === 'string' && text.trim() !== '', `${language} has the notice`)
    assert.notEqual(text, KEY, `${language} translates the notice`)
    assert.deepEqual(placeholders(text), placeholders(KEY), `${language} keeps {line}`)
  }
  // "Install the new package", not "install the install package".
  assert.equal(DICTIONARY.zh[KEY], '插件 {line} 正在等待应用 {line}。请安装新版安装包以更新。')
})
