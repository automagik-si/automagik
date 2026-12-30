import { reactSource } from './fixtures/react-source.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInContext } from 'node:vm'
import { build } from 'esbuild'

const plugin = fileURLToPath(new URL('../', import.meta.url))
const harness = process.env.DSH_HARNESS ?? join(plugin, 'dev/harness')
const require = createRequire(join(harness, 'package.json'))
const { JSDOM } = require('jsdom')
const assets = join(harness, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/assets')
const { outputFiles: seeds } = await build({
  stdin: { contents: `globalThis.seeds = ${reactSource};`, resolveDir: assets },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})
const { outputFiles: account } = await build({
  stdin: {
    contents: "export { DesktopAccount, personOf } from './src/client/desktop-account.js'; export { AccountLauncher } from './src/client/sidebar.js'; export { installLocale } from './src/client/i18n.js'",
    resolveDir: plugin,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'], loader: { '.css': 'text', '.svg': 'dataurl' },
})

const signedOut = { enabled: true, signedIn: false }
const profile = { enabled: true, signedIn: true, name: 'Sample Person' }
const defaultAccount = 'https://id.automagik.si/account'

async function until(check) {
  const deadline = Date.now() + 5000
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the account to render')
    await delay(10)
  }
}

// The two places of the bar's foot: the sign-in button, there only while signed out, and the one
// settings row, which the signed-in person names.
async function render(t, status, { signIn, signOut, locale } = {}) {
  const dom = new JSDOM('<!doctype html><main></main><button id="outside">Outside</button>', { runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  const vm = dom.getInternalVMContext()
  Object.assign(window, { TextEncoder, TextDecoder })
  window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  runInContext(seeds[0].text, vm)
  const { react, 'react-dom': { flushSync }, 'react-dom/client': { createRoot } } = window.seeds
  const module = { exports: {} }
  Object.assign(window, { module, exports: module.exports, require: name => window.seeds[name] ?? {} })
  runInContext(account[0].text, vm)
  const { DesktopAccount, AccountLauncher, installLocale } = module.exports
  const listeners = new Set()
  const bridge = {
    status: t.mock.fn(async () => status),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    signIn: t.mock.fn(signIn ?? (async () => ({ ok: true }))),
    signOut: t.mock.fn(signOut ?? (async () => ({ ok: true }))),
  }
  if (status !== undefined) window.omniDesktop = { account: bridge }
  if (locale) installLocale(locale)
  const opened = []
  window.open = (...args) => { opened.push(args) }
  const actions = { seatAccount() {}, openSettings: page => opened.push(['settings', page]), reportError(error) { throw error } }
  const root = createRoot(document.querySelector('main'))
  t.after(() => {
    flushSync(() => root.unmount())
    assert.equal(listeners.size, 0)
    window.close()
  })
  flushSync(() => root.render(react.createElement('div', null,
    react.createElement('section', null, react.createElement(DesktopAccount)), react.createElement(AccountLauncher, { actions }))))
  if (status?.enabled) await until(() => document.querySelector(status.signedIn ? '.bt-account[title]' : 'section button'))
  const fire = (node, event) => flushSync(() => node.dispatchEvent(event))
  return {
    document, bridge, opened,
    button: () => document.querySelector('section button'),
    row: () => document.querySelector('main .bt-account'),
    item: label => [...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent === label),
    menu: () => document.querySelector('[role="menu"]'),
    hint: () => document.querySelector('[role="status"]'),
    click: node => flushSync(() => node.click()),
    key: (node, key) => fire(node, new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
    imageError: node => fire(node, new window.Event('error')),
    publish: next => flushSync(() => { for (const listener of listeners) listener(next) }),
  }
}

test('the Automagik ID control mounts immediately below the Desktop update in the sidebar footer', () => {
  const entry = readFileSync(join(plugin, 'src/client/index.js'), 'utf8')
  assert.match(entry, /installCompiledStyles\(DESKTOP_ACCOUNT_CSS, 'desktop-account'\)/)
  assert.match(entry, /'bot-desktop-update', order: -300 \}, DesktopUpdate\),\s*\(\) => shadow\('sidebar\.footer\.action', \{ id: 'bot-desktop-account', order: -250 \}, DesktopAccount\)/)
})

test('there is no sign-in button when the bridge or status is absent or sign-in is disabled', async t => {
  for (const status of [undefined, null, { enabled: false, reason: 'Disabled for this app.' }]) {
    const view = await render(t, status)
    assert.equal(view.button(), null)
    assert.equal(view.document.querySelector('section').textContent, '')
    assert.equal(view.row().textContent, 'Settings', 'with nobody signed in the row is the settings')
    assert.equal(view.row().getAttribute('aria-label'), 'Settings')
  }
})

test('sign-in invokes the bridge within the click, displays progress and reasons, and follows pushed status', async t => {
  let active = false
  let answer = Promise.withResolvers()
  const view = await render(t, { ...signedOut, reason: 'Your saved sign-in expired.' }, {
    signIn: () => {
      assert.equal(active, true, 'the preload requires user activation at invocation')
      return answer.promise
    },
  })
  assert.equal(view.button().textContent, 'Sign in with Automagik ID')
  assert.equal(view.hint().title, 'Your saved sign-in expired.')
  const click = () => {
    active = true
    view.click(view.button())
    active = false
  }
  click()
  assert.equal(view.bridge.signIn.mock.callCount(), 1)
  assert.equal(view.button().textContent, 'Signing in…')
  assert.equal(view.button().disabled, true)
  assert.equal(view.button().getAttribute('aria-busy'), 'true')
  view.click(view.button())
  assert.equal(view.bridge.signIn.mock.callCount(), 1)
  answer.resolve({ ok: false, reason: 'Sign-in timed out.' })
  await until(() => view.hint()?.textContent === 'Sign-in timed out.')
  assert.equal(view.hint().textContent, 'Sign-in timed out.')
  assert.equal(view.hint().title, 'Sign-in timed out.')
  assert.equal(view.button().disabled, false)
  answer = Promise.withResolvers()
  click()
  answer.reject({ reason: 'The browser could not open.' })
  await until(() => view.hint()?.textContent === 'The browser could not open.')
  assert.equal(view.hint().textContent, 'The browser could not open.')
  answer = Promise.withResolvers()
  click()
  view.publish(profile)
  answer.resolve({ ok: true, status: profile })
  await answer.promise
  assert.equal(view.button(), null, 'signed in, the sign-in button is gone')
  assert.equal(view.row().title, 'Sample Person')
  assert.equal(view.hint(), null)
  view.publish({ enabled: false })
  assert.equal(view.button(), null)
  assert.equal(view.row().textContent, 'Settings')
})

test('a subscription update wins over a stale status read', async t => {
  const status = Promise.withResolvers()
  const view = await render(t, status.promise)
  assert.equal(view.button(), null)
  view.publish(profile)
  status.resolve(signedOut)
  await status.promise
  await delay(20)
  assert.equal(view.row().title, profile.name)
  assert.equal(view.button(), null)
})

test('the person names the settings row, and its menu holds the settings, the account and a busy sign-out', async t => {
  const answer = Promise.withResolvers()
  const picture = 'https://images.example.test/avatar.png'
  const accountUrl = 'https://accounts.example.test/settings'
  const view = await render(t, {
    ...profile, picture, accountUrl, verifiedDomain: 'northwind.example', secureStore: { secure: false },
  }, { signOut: () => answer.promise })
  const row = view.row()
  const img = row.querySelector('.bt-desk-account-avatar img')
  assert.equal(img.src, picture)
  assert.equal(img.getAttribute('referrerpolicy'), 'no-referrer')
  assert.equal(row.querySelector('.bt-account-name').textContent, 'Sample Personnorthwind.example')
  assert.equal(row.getAttribute('aria-label'), 'Sample Person, Account')
  assert.equal(row.getAttribute('aria-haspopup'), 'menu')
  assert.equal(row.getAttribute('aria-expanded'), 'false')
  view.click(row)
  await until(() => view.document.activeElement === view.item('Bot settings'))
  assert.equal(row.getAttribute('aria-expanded'), 'true')
  assert.match(view.menu().textContent, /^Sample Personnorthwind\.exampleThis session ends when you close the app\./)
  // The arrows walk every item and wrap; Escape closes and gives the row its focus back.
  view.key(view.document.activeElement, 'ArrowUp')
  assert.equal(view.document.activeElement, view.item('Sign out of Automagik ID'))
  view.key(view.document.activeElement, 'ArrowDown')
  assert.equal(view.document.activeElement, view.item('Bot settings'))
  view.key(view.document.activeElement, 'Escape')
  assert.equal(view.menu(), null)
  assert.equal(view.document.activeElement, row)
  view.click(row)
  view.click(view.item('Manage account'))
  assert.deepEqual(structuredClone(view.opened), [[accountUrl, '_blank', 'noopener,noreferrer']])
  assert.equal(view.menu(), null)
  view.click(row)
  view.click(view.item('Sign out of Automagik ID'))
  assert.equal(view.bridge.signOut.mock.callCount(), 1)
  view.click(view.item('Signing out…'))
  assert.equal(view.bridge.signOut.mock.callCount(), 1, 'one sign-out at a time')
  view.publish(signedOut)
  answer.resolve({ ok: true, status: signedOut })
  await until(() => view.button())
  assert.equal(view.button().textContent, 'Sign in with Automagik ID')
  assert.equal(view.row().querySelector('.bt-account-name').textContent, 'Settings')
})

test('a sign-out that fails says why in the menu', async t => {
  const view = await render(t, profile, { signOut: async () => ({ ok: false, reason: 'The server did not answer.' }) })
  view.click(view.row())
  view.click(view.item('Sign out of Automagik ID'))
  await until(() => view.document.querySelector('[role="alert"]'))
  assert.equal(view.document.querySelector('[role="alert"]').textContent, 'The server did not answer.')
})

test('a person with no name of their own is shown by address, never by the placeholder name', async t => {
  const view = await render(t, { ...profile, name: 'Automagik user', email: 'person@northwind.example', verifiedDomain: 'northwind.example' })
  const shown = () => [...view.row().querySelectorAll('.bt-account-line')].map(node => node.textContent)
  assert.deepEqual(shown(), ['person@northwind.example'], 'the address already says the domain')
  view.publish({ ...profile, name: 'Automagik user', verifiedDomain: 'northwind.example' })
  assert.deepEqual(shown(), ['My account', 'northwind.example'])
  view.publish({ ...profile, name: '  ', email: null })
  assert.deepEqual(shown(), ['My account'])
  view.publish({ ...profile, email: 'person@northwind.example' })
  assert.deepEqual(shown(), ['Sample Person', 'person@northwind.example'])
})

test('only HTTPS images and links are used, with initials, a default account URL and image error recovery', async t => {
  const view = await render(t, { ...profile, picture: 'https://images.example.test/missing.png' })
  const avatar = () => view.row().querySelector('.bt-desk-account-avatar')
  view.imageError(avatar().querySelector('img'))
  assert.equal(avatar().textContent, 'SP')
  const next = 'https://images.example.test/replacement.png'
  view.publish({ ...profile, picture: next })
  assert.equal(avatar().querySelector('img').src, next)
  for (const unsafe of [undefined, 'javascript:void(0)', 'data:text/plain,example', 'http://example.test', '//example.test', 'https://[invalid']) {
    view.publish({ ...profile, picture: unsafe, accountUrl: unsafe })
    assert.equal(avatar().querySelector('img'), null)
    assert.equal(avatar().textContent, 'SP')
    view.click(view.row())
    assert.doesNotMatch(view.menu().textContent, /This session ends/)
    view.click(view.item('Manage account'))
    assert.equal(view.opened.pop()[0], defaultAccount)
  }
})

test('Brazilian Portuguese labels fall back locally while the existing locale pack can override copy', async t => {
  const view = await render(t, signedOut, {
    locale: {
      register: () => () => {},
      bind: () => key => key === 'Sign out of Automagik ID' ? 'Sair do Automagik ID' : key,
      getLocale: () => ({ active: 'pt-BR' }),
    },
  })
  assert.equal(view.button().textContent, 'Entrar com Automagik ID')
  view.publish({ ...profile, secureStore: { secure: false } })
  view.click(view.row())
  assert.ok(view.item('Gerenciar conta'))
  assert.ok(view.item('Sair do Automagik ID'))
  assert.match(view.menu().textContent, /Esta sessão termina quando você fecha o aplicativo\./)
})
