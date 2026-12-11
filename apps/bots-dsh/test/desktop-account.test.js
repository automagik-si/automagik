import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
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
const frontend = readFileSync(join(assets, readdirSync(assets).find(name => /^index-.*\.js$/.test(name))), 'utf8')
const factory = /function (\w+)\(\)\{return\{react:[\s\S]*?\}\}/.exec(frontend)
assert.ok(factory, 'use the React seed supplied by DSH')
const { outputFiles: seeds } = await build({
  stdin: { contents: `${frontend.slice(0, factory.index + factory[0].length)}; globalThis.seeds = ${factory[1]}();`, resolveDir: assets },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})
const { outputFiles: account } = await build({
  stdin: {
    contents: "export { DesktopAccount } from './src/client/desktop-account.js'; export { installLocale } from './src/client/i18n.js'",
    resolveDir: plugin,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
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

async function render(t, status, { signIn, signOut, locale } = {}) {
  const dom = new JSDOM('<!doctype html><main></main><button id="outside">Outside</button>', { runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  const vm = dom.getInternalVMContext()
  Object.assign(window, { TextEncoder, TextDecoder })
  runInContext(seeds[0].text, vm)
  const { react, 'react-dom': { flushSync }, 'react-dom/client': { createRoot } } = window.seeds
  const module = { exports: {} }
  Object.assign(window, { module, exports: module.exports, require: name => window.seeds[name] })
  runInContext(account[0].text, vm)
  const { DesktopAccount, installLocale } = module.exports
  const listeners = new Set()
  const bridge = {
    status: t.mock.fn(async () => status),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    signIn: t.mock.fn(signIn ?? (async () => ({ ok: true }))),
    signOut: t.mock.fn(signOut ?? (async () => ({ ok: true }))),
  }
  if (status !== undefined) window.omniDesktop = { account: bridge }
  if (locale) installLocale(locale)
  const root = createRoot(document.querySelector('main'))
  t.after(() => {
    flushSync(() => root.unmount())
    assert.equal(listeners.size, 0)
    window.close()
  })
  flushSync(() => root.render(react.createElement(DesktopAccount)))
  if (status?.enabled) await until(() => document.querySelector('main button'))
  const fire = (node, event) => flushSync(() => node.dispatchEvent(event))
  return {
    document, bridge,
    button: () => document.querySelector('main button'),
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

test('the footer is empty when the bridge or status is absent or sign-in is disabled', async t => {
  for (const status of [undefined, null, { enabled: false, reason: 'Disabled for this app.' }]) {
    const view = await render(t, status)
    assert.equal(view.button(), null)
    assert.equal(view.document.querySelector('main').textContent, '')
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
  assert.equal(view.button().title, 'Sample Person')
  assert.equal(view.hint(), null)
  view.publish({ enabled: false })
  assert.equal(view.button(), null)
})

test('a subscription update wins over a stale status read', async t => {
  const status = Promise.withResolvers()
  const view = await render(t, status.promise)
  assert.equal(view.button(), null)
  view.publish(profile)
  status.resolve(signedOut)
  await status.promise
  await delay(20)
  assert.equal(view.button().title, profile.name)
})

test('the profile opens a keyboard-accessible menu with an external link and a busy sign-out action', async t => {
  const answer = Promise.withResolvers()
  const picture = 'https://images.example.test/avatar.png'
  const accountUrl = 'https://accounts.example.test/settings'
  const view = await render(t, {
    ...profile, picture, accountUrl, verifiedDomain: 'northwind.example', secureStore: { secure: false },
  }, { signOut: () => answer.promise })
  const trigger = view.button()
  const avatar = trigger.querySelector('.bt-desk-account-avatar')
  const img = avatar.querySelector('img')
  assert.equal(img.src, picture)
  assert.equal(img.getAttribute('referrerpolicy'), 'no-referrer')
  assert.equal(trigger.querySelector('.bt-desk-account-domain').title, 'Verified domain: northwind.example')
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu')
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  view.key(trigger, 'ArrowDown')
  const menu = view.menu()
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  assert.equal(trigger.getAttribute('aria-controls'), menu.id)
  assert.match(menu.textContent, /Sample Person.*northwind\.example.*This session ends when you close the app\./)
  const manage = menu.querySelector('a')
  const leave = menu.querySelector('button')
  assert.equal(manage.textContent, 'Manage account')
  assert.equal(manage.href, accountUrl)
  assert.equal(manage.target, '_blank')
  assert.equal(manage.rel, 'noopener noreferrer')
  assert.equal(view.document.activeElement, manage)
  view.key(manage, 'ArrowDown')
  assert.equal(view.document.activeElement, leave)
  view.key(leave, 'Escape')
  assert.equal(view.menu(), null)
  assert.equal(view.document.activeElement, trigger)
  view.click(trigger)
  view.click(view.document.querySelector('#outside'))
  assert.equal(view.menu(), null)
  view.click(trigger)
  const signOut = view.menu().querySelector('button')
  assert.equal(signOut.textContent, 'Sign out')
  view.click(signOut)
  assert.equal(view.bridge.signOut.mock.callCount(), 1)
  assert.equal(signOut.textContent, 'Signing out…')
  assert.equal(signOut.disabled, true)
  view.publish(signedOut)
  answer.resolve({ ok: true, status: signedOut })
  await until(() => !view.button()?.disabled)
  assert.equal(view.menu(), null)
  assert.equal(view.button().textContent, 'Sign in with Automagik ID')
  assert.equal(view.button().disabled, false)
})

test('only HTTPS images and links are used, with initials, a default account URL and image error recovery', async t => {
  const view = await render(t, { ...profile, picture: 'https://images.example.test/missing.png' })
  const avatar = () => view.button().querySelector('.bt-desk-account-avatar')
  view.imageError(avatar().querySelector('img'))
  assert.equal(avatar().textContent, 'SP')
  const next = 'https://images.example.test/replacement.png'
  view.publish({ ...profile, picture: next })
  assert.equal(avatar().querySelector('img').src, next)
  for (const unsafe of [undefined, 'javascript:void(0)', 'data:text/plain,example', 'http://example.test', '//example.test', 'https://[invalid']) {
    view.publish({ ...profile, picture: unsafe, accountUrl: unsafe })
    assert.equal(avatar().querySelector('img'), null)
    assert.equal(avatar().textContent, 'SP')
    view.click(view.button())
    assert.equal(view.menu().querySelector('a').href, defaultAccount)
    assert.doesNotMatch(view.menu().textContent, /This session ends/)
    view.key(view.menu(), 'Escape')
  }
  view.publish({ enabled: true, signedIn: true })
  assert.equal(view.button().title, 'Automagik ID')
  assert.equal(avatar().textContent, 'A')
})

test('Brazilian Portuguese labels fall back locally while the existing locale pack can override copy', async t => {
  const view = await render(t, signedOut, {
    locale: {
      register: () => () => {},
      bind: () => key => key === 'Sign out' ? 'Sair da conta' : key,
      getLocale: () => ({ active: 'pt-BR' }),
    },
  })
  assert.equal(view.button().textContent, 'Entrar com Automagik ID')
  view.publish({ ...profile, secureStore: { secure: false } })
  view.click(view.button())
  assert.equal(view.menu().querySelector('a').textContent, 'Gerenciar conta')
  assert.equal(view.menu().querySelector('button').textContent, 'Sair da conta')
  assert.match(view.menu().textContent, /Esta sessão termina quando você fecha o aplicativo\./)
})
