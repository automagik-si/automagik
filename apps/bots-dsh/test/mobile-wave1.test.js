import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { sharedBrowserPage } from './browser-guard.js'

const requireHarness = createRequire(join(process.env.DSH_HARNESS, 'package.json'))
const { JSDOM } = requireHarness('jsdom')
const { outputFiles: [bundle] } = await build({
  stdin: { resolveDir: new URL('../src/client/', import.meta.url).pathname, contents: `
    export { usePaneLeft } from './overlay-hooks.js'
    export { SHELL_CSS, CONVERSATION_CSS } from './styles.js'
    export { STAGE_CSS } from './stage.js'
    export { BOT_SETTINGS_CSS } from './bot-settings.js'
    export { IM_CSS } from './im-page.js'
    export { SCHEDULE_CSS } from './schedules.js'
    export { FEEDBACK_CSS } from './feedback.js'
  ` }, bundle: true, format: 'cjs', platform: 'browser', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

function client(globals = {}, hooks = {}) {
  const module = { exports: {} }
  const react = { Component: class {}, createContext: value => ({ value }), createElement: () => ({}), ...hooks }
  runInNewContext(bundle.text, { module, exports: module.exports, require: name => name === 'react' ? react : {}, ...globals })
  return module.exports
}

test('pane left follows the drawer attribute and resizes across 768px', async t => {
  const { window } = new JSDOM('<div class="test_frame"><aside><div class="test_footArea"></div></aside></div>')
  t.after(() => window.close())
  const { document, MutationObserver, Event } = window
  const frame = document.querySelector('.test_frame')
  const sidebar = frame.querySelector('aside')
  let sidebarRight = 286.6
  sidebar.getBoundingClientRect = () => ({ right: sidebarRight })
  let left, mount
  const { usePaneLeft } = client({ window, document, MutationObserver }, {
    useState: initial => { left = initial; return [left, value => { left = value }] },
    useLayoutEffect: effect => { mount = effect },
  })
  usePaneLeft()
  const unmount = mount()
  assert.equal(left, 287)
  frame.setAttribute('data-sidebar-drawer', '')
  await Promise.resolve()
  assert.equal(left, 0)
  frame.removeAttribute('data-sidebar-drawer')
  await Promise.resolve()
  assert.equal(left, 287)
  window.innerWidth = 767
  window.dispatchEvent(new Event('resize'))
  assert.equal(left, 0)
  sidebarRight = 56
  window.innerWidth = 768
  window.dispatchEvent(new Event('resize'))
  assert.equal(left, 56)
  unmount()
  frame.setAttribute('data-sidebar-drawer', '')
  window.dispatchEvent(new Event('resize'))
  await Promise.resolve()
  assert.equal(left, 56)
})

test('account dismisses on pointerdown and seats the measured menu inside both viewport edges', () => {
  const sidebar = readFileSync(new URL('../src/client/sidebar.js', import.meta.url), 'utf8')
  const launcher = sidebar.slice(sidebar.indexOf('export function AccountLauncher'), sidebar.indexOf('export function staysInView'))
  assert.match(launcher, /addEventListener\('pointerdown', onDown\)/)
  assert.match(launcher, /removeEventListener\('pointerdown', onDown\)/)
  assert.match(launcher, /offsetWidth: menuWidth/)
  assert.match(launcher, /Math\.max\(8, Math\.min\(rect\.left, window\.innerWidth - menuWidth - 8\)\)/)
  assert.match(launcher, /Math\.max\(viewportTop \+ 12, Math\.min\(rect\.top - menuHeight - 5, bottom - menuHeight - 12\)\)/)
})

const browserPage = sharedBrowserPage()
const { SHELL_CSS, CONVERSATION_CSS, STAGE_CSS, BOT_SETTINGS_CSS, IM_CSS, SCHEDULE_CSS, FEEDBACK_CSS } = client()
const css = [SHELL_CSS, CONVERSATION_CSS, BOT_SETTINGS_CSS, IM_CSS, SCHEDULE_CSS, FEEDBACK_CSS, STAGE_CSS].join('\n')

test('the drawer stays below full panes, dialogs and their portaled menus', async t => {
  const page = await browserPage(t, { viewport: { width: 360, height: 400 }, hasTouch: true })
  if (!page) return
  await page.setContent(`<!doctype html><style>${css}
    .drawerMask,.sidebarCol{position:fixed;inset:0}.drawerMask{z-index:70}.sidebarCol{z-index:71}
    .bt-account-menu{top:12px;left:8px}*{animation:none!important}
    </style><div class="drawerMask"></div><aside class="sidebarCol"></aside>
    <div class="bt-pane"></div><div class="bt-settings-layer"></div><div class="bt-mem-layer"></div>
    <div class="bt-palette-layer"></div><div class="bt-menu bt-account-menu">${'<button>Account item</button>'.repeat(12)}</div>
    <div class="bt-menu bt-model-menu"></div><div class="bt-menu bt-context-menu"></div>
    <div class="bt-menu bt-plus-menu"></div><div class="bt-react-strip"></div><div class="bt-avedit"></div><div class="bt-toast"></div>`)
  const { layers, accountClickable, accountHeight, scrolls, buttonHeight } = await page.evaluate(() => {
    const selectors = ['.drawerMask', '.sidebarCol', '.bt-pane', '.bt-settings-layer', '.bt-mem-layer', '.bt-palette-layer',
      '.bt-account-menu', '.bt-model-menu', '.bt-context-menu', '.bt-plus-menu', '.bt-react-strip', '.bt-avedit', '.bt-toast']
    const account = document.querySelector('.bt-account-menu')
    return {
      layers: selectors.map(selector => Number(getComputedStyle(document.querySelector(selector)).zIndex)),
      accountClickable: Boolean(document.elementFromPoint(30, 30)?.closest('.bt-account-menu')),
      accountHeight: account.getBoundingClientRect().height,
      scrolls: account.scrollHeight > account.clientHeight,
      buttonHeight: account.querySelector('button').getBoundingClientRect().height,
    }
  })
  assert.ok(layers.slice(2).every(layer => layer > layers[1]))
  assert.ok(layers.every((layer, index) => index === 0 || layer >= layers[index - 1]))
  assert.ok(layers.at(-1) > Math.max(...layers.slice(0, -1)))
  assert.equal(accountClickable, true)
  assert.equal(accountHeight, 376)
  assert.equal(scrolls, true)
  assert.equal(buttonHeight, 44)
})

test('narrow dialogs and form fields fit while a mouse keeps compact controls', async t => {
  const page = await browserPage(t, { viewport: { width: 360, height: 400 } })
  if (!page) return
  await page.setContent(`<!doctype html><style>${css}*{animation:none!important}body{margin:0;--bt-msg-w:1}</style>
    <div class="bt-settings"></div><div class="bt-mem"></div>
    <div class="bt-menu bt-plus-menu" style="left:12px"><button>Schedule</button></div>
    <div class="bt-set-row bt-bs-row"><input class="bt-bs-input"><button class="bt-model-trigger">Model</button></div>
    <div class="bt-set-row bt-im-field"><span class="bt-set-control bt-im-control"><input class="bt-input"></span></div>
    <div class="bt-set-row"><select class="bt-select bt-task-bot"></select><div class="bt-task-days"></div></div>
    <div class="bt-msg"><div class="bt-msg-line"><div class="bt-bubble">Message</div><div class="bt-tools"><button class="bt-tool"></button></div></div></div>`)
  const inspect = () => page.evaluate(() => {
    const element = selector => document.querySelector(selector)
    const style = selector => getComputedStyle(element(selector))
    const size = selector => element(selector).getBoundingClientRect().toJSON()
    return {
      dialogs: ['.bt-settings', '.bt-mem'].map(selector => [size(selector).width, size(selector).height, style(selector).borderWidth, style(selector).borderRadius]),
      settingsHeight: style('.bt-settings').getPropertyValue('--bt-set-h').trim(),
      plus: size('.bt-plus-menu').width,
      plusButton: size('.bt-plus-menu button').height,
      bot: [style('.bt-bs-input').flex, size('.bt-bs-input').height, size('.bt-bs-input').width, size('.bt-model-trigger').width],
      im: [style('.bt-im-control').flex, size('.bt-im-control').width, size('.bt-im-control > .bt-input').width],
      task: [size('.bt-task-bot').width, style('.bt-task-days').flexWrap],
      message: [size('.bt-msg').width, style('.bt-tool').width],
    }
  })
  const narrow = await inspect()
  assert.deepEqual(narrow.dialogs, [[360, 400, '0px', '0px'], [360, 400, '0px', '0px']])
  assert.equal(narrow.settingsHeight, '100dvh')
  assert.equal(narrow.plus, 336)
  assert.equal(narrow.plusButton, 30)
  assert.deepEqual(narrow.bot, ['0 0 auto', 30, 336, 336])
  assert.deepEqual(narrow.im, ['0 0 auto', 336, 336])
  assert.deepEqual(narrow.task, [336, 'wrap'])
  assert.deepEqual(narrow.message, [360, '24px'])

  await page.setViewportSize({ width: 720, height: 400 })
  const desktop = await inspect()
  assert.ok(desktop.dialogs.every(([width, height, border, radius]) => width < 720 && height < 400 && border !== '0px' && radius !== '0px'))
  assert.equal(desktop.plus, 360)
  assert.equal(desktop.plusButton, 30)
  assert.deepEqual(desktop.message, [638, '24px'])
})
