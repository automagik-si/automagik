import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { sharedBrowserPage } from './browser-guard.js'

const assets = join(process.env.DSH_HARNESS, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/assets')
const frontend = readFileSync(join(assets, readdirSync(assets).find(name => /^index-.*\.js$/.test(name))), 'utf8')
const seed = /function (\w+)\(\)\{return\{react:[\s\S]*?\}\}/.exec(frontend)
assert.ok(seed, 'the pinned DSH frontend provides React')
const { outputFiles: [seeds] } = await build({
  stdin: { contents: frontend.slice(0, seed.index + seed[0].length) + '; const seeds = ' + seed[1] + '(); window.require = name => seeds[name]', resolveDir: assets },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})
const { outputFiles: [fixture] } = await build({
  stdin: { resolveDir: new URL('../src/client', import.meta.url).pathname, contents: `
    import { createElement as h, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { TeamSidebar, SIDEBAR_CSS } from './sidebar.js'
    import { ContextMenu } from './context-menu.js'
    import { useNarrow } from './narrow.js'
    import { CODE_SIDE_CSS } from './code-side-pane.js'
    import { SHELL_CSS, CONVERSATION_CSS } from './styles.js'
    import { STAGE_CSS } from './stage.js'
    import { BOT_SETTINGS_CSS } from './bot-settings.js'
    import { MODEL_CSS } from './model-menu.js'
    import { PROVIDERS_CSS } from './providers-page.js'
    import { SETTINGS_SHELL_CSS } from './settings-shell.js'
    import { SETTINGS_CARD_CSS } from './settings-card.js'
    import { SECRET_CSS } from './secret-card.js'
    import { CONNECTORS_PAGE_CSS } from './connectors-page.js'
    import { NATIVE_WORKERS_CSS } from './native-workers.js'
    import { CHARACTER_SELECT_CSS } from './character-select.js'
    import { USAGE_CSS } from './usage-page.js'
    import { LEFT_BAR_CSS } from './left-bar-css.js'
    import { GOAL_CSS } from './goal.js'
    import { IMAGE_CELL_CSS } from './image-cell.js'
    import { SCHEDULE_CSS } from './schedules.js'
    import { BROWSER_CSS } from './browser-pane.js'

    window.paint = () => {
      const style = document.createElement('style')
      style.textContent = [SHELL_CSS, SIDEBAR_CSS, LEFT_BAR_CSS, SECRET_CSS, CONNECTORS_PAGE_CSS, MODEL_CSS, BOT_SETTINGS_CSS,
        PROVIDERS_CSS, SETTINGS_SHELL_CSS, USAGE_CSS, SCHEDULE_CSS, GOAL_CSS, SETTINGS_CARD_CSS, CHARACTER_SELECT_CSS,
        IMAGE_CELL_CSS, BROWSER_CSS, NATIVE_WORKERS_CSS, STAGE_CSS, CONVERSATION_CSS, CODE_SIDE_CSS].join('\\n')
      document.head.prepend(style)
    }
    window.mountSidebar = () => {
      const bot = { id: 'pip', name: 'Pip', role: 'Builder', createdAt: 1 }
      const room = { id: 'room', name: 'Planning', members: [bot.id], createdAt: 2 }
      const agent = { id: 'agent', name: 'Scout', sessions: [], createdAt: 3 }
      const roster = {
        bots: [bot], byId: { pip: bot }, rooms: [room], roomsById: { room }, agents: [agent], agentsById: { agent },
        mainBotId: bot.id, mainBotIds: [bot.id], ready: true, tasks: {},
      }
      window.opened = []
      window.menus = []
      const App = () => {
        const [menu, setMenu] = useState(null)
        const narrow = useNarrow()
        const actions = {
          openMenu: value => { window.menus.push([value.kind, value.id]); setMenu(value) },
          closeMenu: () => setMenu(null),
          openSession: id => window.opened.push(id),
          landOn() {},
          toggleSidebar() {},
        }
        return h('div', { 'data-narrow': narrow },
          h(TeamSidebar, {
            wide: true, actions, useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }),
            useRegistry: pick => pick({}), useSessions: pick => pick({ ids: [], byId: {} }),
            useUpdate: () => ({}), useSessionStatus: pick => pick(new Map()),
            useSessionRetainInfo: (_id, pick) => pick(undefined), useActivity: pick => pick({}),
          }),
          menu ? h(ContextMenu, { menu, roster, actions }) : null)
      }
      createRoot(document.querySelector('#mount')).render(h(App))
    }
  ` },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', 'react-dom/client', '@deepseek-ai/dsh-client-ui-primitives'],
  loader: { '.css': 'text' },
})

const browserPage = sharedBrowserPage()
async function render(t, html, { width = 360, touch = false } = {}) {
  const page = await browserPage(t, { viewport: { width, height: 640 }, hasTouch: touch, reducedMotion: 'reduce' })
  if (!page) return null
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(() => assert.deepEqual(errors, []))
  const url = 'https://example.test/'
  await page.route('**/*', route => route.request().url() === url
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>body{margin:0}*{animation:none!important;transition:none!important}</style>' + html })
    : route.abort())
  await page.goto(url)
  await page.addScriptTag({ content: seeds.text })
  await page.addScriptTag({ content: fixture.text })
  await page.evaluate(() => window.paint())
  return page
}

const label = 'A very long label that must fit'
const tabs = Array.from({ length: 6 }, (_, index) => '<button>Provider ' + (index + 1) + '</button>').join('')
const value = 'Version'.repeat(12)

test('narrow settings keep actions, provider tabs, and card values reachable', async (t) => {
  const page = await render(t, `
    <main style="margin:16px">
      <div class="bt-set-row"><div class="bt-set-control">${('<button>Skill action</button>').repeat(4)}</div></div>
      <div class="bt-set-row bt-set-paste"><div class="bt-seg bt-mail-seg">${tabs}</div></div>
      <div class="bt-set-row bt-provider-add"><div class="bt-seg">${tabs}</div></div>
      <div class="bt-provider-pair"><div>One</div><div>Two</div></div>
      <div class="bt-release-grid"><span class="bt-release-label">Previous and current</span><span class="bt-release-name">${value}</span><span class="bt-release-line"></span><span class="bt-release-name">${value}</span></div>
      <div class="bt-propcard-rows"><div class="bt-propcard-row"><span class="bt-propcard-field">${label}</span><span class="bt-propcard-was">${value}</span><span>→</span><span class="bt-propcard-new">${value}</span></div></div>
      <div class="bt-secret-inline"><input class="bt-input"><button>${label}</button></div>
      <div class="bt-secret-radios"><label>${label}</label><label>${label}</label></div>
      <div class="bt-secret-scope"><button class="bt-secret-seg">${label.repeat(2)}</button><button class="bt-secret-seg">${label.repeat(2)}</button></div>
      <div class="bt-app-bar"><label class="bt-app-search"><input></label><button class="bt-app-pill">Custom app</button><button class="bt-app-summary">${label}</button></div>
      <div class="bt-bs"><div style="position:relative;width:38px;height:40px;margin-left:8px"><div class="bt-avedit"></div></div></div>
    </main>
  `)
  if (!page) return
  const measured = await page.evaluate(() => {
    const get = selector => document.querySelector(selector)
    const top = selector => [...document.querySelectorAll(selector)].map(node => node.getBoundingClientRect().top)
    const fits = node => node.scrollWidth <= node.clientWidth + 1
    const segments = ['.bt-mail-seg', '.bt-provider-add .bt-seg'].map(selector => {
      const seg = get(selector)
      const last = seg.lastElementChild
      seg.scrollLeft = seg.scrollWidth
      return [seg.scrollLeft > 0, last.getBoundingClientRect().right <= seg.getBoundingClientRect().right, getComputedStyle(seg).scrollbarWidth]
    })
    const avatar = get('.bt-avedit').getBoundingClientRect()
    return {
      overflow: document.documentElement.scrollWidth > innerWidth, segments,
      wraps: ['.bt-set-control button', '.bt-provider-pair>div', '.bt-secret-inline>*', '.bt-secret-radios>*', '.bt-app-bar>*'].map(selector => new Set(top(selector)).size > 1),
      cardsFit: ['.bt-release-grid', '.bt-propcard-rows', '.bt-secret-scope'].every(selector => fits(get(selector))),
      cardLabels: ['.bt-release-label', '.bt-propcard-field'].map(selector => getComputedStyle(get(selector)).gridColumn),
      avatarFits: avatar.left >= 16 && avatar.right <= innerWidth - 16,
    }
  })
  assert.deepEqual(measured, {
    overflow: false, segments: [[true, true, 'none'], [true, true, 'none']],
    wraps: [true, true, true, true, true], cardsFit: true, cardLabels: ['1 / -1', '1 / -1'], avatarFits: true,
  })
})

test('Code stacks through 700px and leaves the 720px split intact', async (t) => {
  const page = await render(t, '<div class="cs-panes" data-count="4" style="height:300px">' + '<div class="cs-pane"></div>'.repeat(4) + '</div>', { width: 700 })
  if (!page) return
  const columns = () => page.locator('.cs-pane').evaluateAll(panes => new Set(panes.map(pane => pane.getBoundingClientRect().left)).size)
  assert.equal(await columns(), 1)
  assert.ok(await page.locator('.cs-panes').evaluate(node => node.scrollHeight > node.clientHeight))
  for (const width of [701, 720]) {
    await page.setViewportSize({ width, height: 640 })
    assert.equal(await columns(), 2, width + 'px uses two columns')
  }
})

test('phone dialogs fill the viewport, popovers are capped, and Usage stays readable', async (t) => {
  const page = await render(t, `
    <section class="bt-us">
      <div class="bt-us-stats"><div class="bt-us-stat bt-us-stat-main">Tokens</div><div class="bt-us-stat">Output</div><div class="bt-us-stat">Attempts</div></div>
      <div class="bt-us-pick-foot"><span>${label}</span><span>${label}</span></div>
      <div class="bt-us-sheet"><div class="bt-us-chart"><div class="bt-us-plot">
        <div class="bt-us-ticks" style="--n:24">${[6, 12, 18, 24].map(column => `<span style="grid-column:${column}">12:00</span>`).join('')}</div>
      </div></div></div>
    </section>
    <div class="bt-menu bt-worker-pop"></div><div class="bt-update-pop"></div><div class="bt-menu bt-mem-menu"></div>
    <div class="bt-cs-layer"><div class="bt-cs"><div class="bt-cs-stage"><div class="bt-cs-plate"><div class="bt-cs-name">${value}</div></div></div></div></div>
    <div class="bt-cs-layer bt-cs-studio"><div class="bt-cs"></div></div>
  `)
  if (!page) return
  const result = await page.evaluate(() => {
    const all = selector => [...document.querySelectorAll(selector)]
    const css = node => getComputedStyle(node)
    const ticks = document.querySelector('.bt-us-ticks')
    const sheet = ticks.closest('.bt-us-sheet').getBoundingClientRect()
    return {
      borders: all('.bt-us-stat').map(node => [css(node).borderLeftWidth, css(node).borderTopWidth]),
      footer: css(document.querySelector('.bt-us-pick-foot')).flexWrap,
      tickSize: css(ticks).fontSize,
      ticksFit: all('.bt-us-ticks span').every(node => {
        const tick = node.getBoundingClientRect()
        return tick.left >= sheet.left && tick.right <= sheet.right
      }),
      popovers: all('.bt-worker-pop,.bt-update-pop,.bt-mem-menu').map(node => css(node).maxWidth),
      pickers: all('.bt-cs').map(node => [node.offsetWidth, node.offsetHeight, css(node).borderRadius]),
      nameFits: all('.bt-cs-name').every(node => node.scrollWidth <= node.clientWidth && parseFloat(css(node).fontSize) < 34),
    }
  })
  assert.deepEqual(result, {
    borders: [['0px', '0px'], ['1px', '0px'], ['1px', '0px']],
    footer: 'wrap', tickSize: '9px', ticksFit: true, popovers: ['336px', '336px', '336px'],
    pickers: [[360, 640, '0px'], [360, 640, '0px']], nameFits: true,
  })
  assert.match(readFileSync(new URL('../src/client/usage-page.js', import.meta.url), 'utf8'), /\.bt-us-load-strip\{[^}]*width:min\(430px,80%\)/)
})

const targets = {
  'bt-settings-close': 32, 'bt-icon-btn': 28, 'bt-x': 24, 'bt-q-x': 20, 'bt-palette-clear': 18,
  'bt-news-x': 20, 'bt-mem-remove': 28, 'bt-mem-place': 28, 'bt-task-remove': 26,
  'bt-task-day': 30, 'bt-ptab': 32, 'bt-ptab-new': 32, 'bt-us-month-nav': 34,
}

const controls = `
  <div data-chat-flow-kind="user"><div class="a_userRow"><div class="b_actions"><button>Copy</button></div></div></div>
  <div class="bt-img"><div class="bt-img-tools"><button class="bt-img-tool">Save</button></div></div>
  <button class="bt-pill" data-expanded="false"><span class="bt-pill-swap"><span class="bt-pill-goal">Goal</span><span class="bt-pill-name">Planning</span></span><span class="bt-pill-go">›</span></button>
  <div data-composer-card><button class="bt-plus">+</button><button class="bt-mic">Mic</button><button class="bt-perm-chip">Ask</button><button class="a_primary">Send</button></div>
  <div data-composer-card><button class="a_primary" disabled></button><button class="bt-voice">Voice</button></div>
    <div class="lb-bar" style="height:auto"><div class="lb-head"><button class="bt-round"></button></div><div class="lb-face"></div>
    <button class="lb-row lb-row-channel"></button><button class="lb-row lb-row-chat"></button>
    <button class="lb-row-menu">⋯</button></div>
  <div class="bt-us-tabs"><button>Range</button></div>
  <div style="padding:20px"><button class="bt-switch" role="switch"></button></div>
  <div>${Object.keys(targets).map(name => '<button class="' + name + '">×</button>').join('')}</div>
  <textarea></textarea><textarea class="bt-textarea"></textarea><select class="bt-select"></select>
  <div data-composer-input contenteditable style="font-size:14px"></div>
  <label class="bt-mp-search"><input></label><label class="bt-app-search"><input></label><input class="bt-drawer-name-input">
`
const touchSizes = page => page.evaluate((targetNames) => {
  const node = selector => document.querySelector(selector)
  const style = selector => getComputedStyle(node(selector))
  const height = selector => node(selector).getBoundingClientRect().height
  const toggle = node('.bt-switch')
  const bounds = toggle.getBoundingClientRect()
  return {
    touch: matchMedia('(hover:none) and (pointer:coarse)').matches,
    mouse: matchMedia('(hover:hover) and (pointer:fine)').matches,
    toolbar: [height('.b_actions'), height('.b_actions button'), style('.b_actions').visibility],
    image: [height('.bt-img-tool'), style('.bt-img-tools').opacity],
    goal: style('.bt-pill-go').opacity,
    composer: ['.bt-plus', '.bt-mic', '.bt-perm-chip', '.a_primary', '.bt-voice'].map(height),
    sidebar: ['.lb-head .bt-round', '.lb-face', '.lb-row-channel', '.lb-row-chat', '.lb-row-menu'].map(height),
    targets: targetNames.map(name => height('.' + name)),
    usageTabs: height('.bt-us-tabs button'),
    switchHeight: bounds.height,
    hitsSwitch: document.elementFromPoint(bounds.left + 10, bounds.top - 10) === toggle,
    inputs: ['textarea', '.bt-textarea', '.bt-select', '[data-composer-input]', '.bt-mp-search input', '.bt-app-search input', '.bt-drawer-name-input'].map(selector => style(selector).fontSize),
  }
}, Object.keys(targets))

test('touch targets win the cascade and phone inputs stay at 16px', async (t) => {
  const page = await render(t, controls, { touch: true })
  if (!page) return
  const sizes = await touchSizes(page)
  assert.equal(sizes.touch, true)
  assert.deepEqual(sizes.toolbar, [44, 44, 'visible'])
  assert.deepEqual(sizes.image, [40, '1'])
  assert.equal(sizes.goal, '1')
  assert.deepEqual(sizes.composer, [40, 40, 36, 40, 40])
  assert.deepEqual(sizes.sidebar, [40, 40, 38, 38, 40])
  assert.ok(sizes.targets.every(height => height === 40))
  assert.equal(sizes.usageTabs, 40)
  assert.equal(sizes.switchHeight, 20)
  assert.equal(sizes.hitsSwitch, true)
  assert.deepEqual(sizes.inputs, Array(7).fill('16px'))
  await page.setViewportSize({ width: 641, height: 640 })
  assert.equal((await touchSizes(page)).inputs[3], '14px')
})

test('mouse sizes and hover behavior stay compact at 1280, 960, 720 and 450px', async (t) => {
  const page = await render(t, controls, { width: 1280 })
  if (!page) return
  for (const width of [1280, 960, 720, 450]) {
    await page.setViewportSize({ width, height: 640 })
    await page.mouse.move(width - 10, 550)
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.b_actions')).visibility === 'hidden')
    const sizes = await touchSizes(page)
    assert.equal(sizes.mouse, true)
    assert.deepEqual(sizes.toolbar, [24, 24, 'hidden'], width + 'px')
    assert.deepEqual(sizes.image, [32, '0'])
    assert.equal(sizes.goal, '0')
    assert.deepEqual(sizes.composer, [28, 28, 28, 28, 28])
    assert.deepEqual(sizes.sidebar, [30, 32, 26, 25, 0])
    assert.deepEqual(sizes.targets, Object.values(targets))
    assert.equal(sizes.usageTabs, 36)
    assert.equal(sizes.switchHeight, 20)
    assert.equal(sizes.hitsSwitch, false)
    assert.deepEqual(sizes.inputs.slice(3), ['14px', '14px', '13px', '17px'])
  }
  await page.locator('.a_userRow').hover()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.b_actions')).visibility === 'visible')
  assert.equal((await touchSizes(page)).toolbar[2], 'visible')
  await page.locator('.bt-pill').hover()
  assert.equal((await touchSizes(page)).goal, '1')
})

test('touch row actions open the Bot, group and Agent menus inside the viewport', async (t) => {
  const page = await render(t, '<div id="mount" style="margin:260px 4px 0 48px;height:370px"></div>', { touch: true })
  if (!page) return
  await page.evaluate(() => window.mountSidebar())
  for (const [name, expected, kind, id] of [
    ['Pip', 'Edit Bot', 'bot', 'pip'], ['Planning', 'Group settings', 'room', 'room'], ['Scout', 'Adopt as Bot', 'agent', 'agent'],
  ]) {
    await page.getByRole('button', { name: name + ' actions' }).tap()
    const menu = page.getByRole('menu')
    await menu.getByRole('menuitem', { name: expected, exact: true }).waitFor()
    const rect = await menu.boundingBox()
    assert.ok(rect.x >= 8 && rect.x + rect.width <= 352.5)
    assert.ok(rect.y >= 8 && rect.y + rect.height <= 632.5)
    assert.deepEqual(await page.evaluate(() => window.menus.at(-1)), [kind, id])
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
  }
  assert.deepEqual(await page.evaluate(() => window.opened), [])
})

test('mouse rows keep their DOM and context menu across the shared 620px breakpoint', async (t) => {
  const page = await render(t, '<div id="mount" style="height:600px"></div>')
  if (!page) return
  await page.evaluate(() => window.mountSidebar())
  const row = page.locator('.lb-row[data-id=pip]')
  await row.waitFor()
  assert.equal(await page.locator('.lb-row-menu,.lb-row-with-menu').count(), 0)
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Edit Bot' }).waitFor()
  await page.setViewportSize({ width: 620, height: 640 })
  await page.locator('[data-narrow=true]').waitFor()
  await page.setViewportSize({ width: 621, height: 640 })
  await page.locator('[data-narrow=false]').waitFor()
})
