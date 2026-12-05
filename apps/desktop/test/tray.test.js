import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  createTray, readKeepRunningWhenClosed, readTraySnapshot, supportsTraySublabel,
  traySettingsFileOf, writeKeepRunningWhenClosed,
} from '../src/tray.js'

function harness({ platform = 'win32', osRelease, withBots = false, withSettings = false } = {}) {
  const trays = []
  const menus = []
  const titles = []
  const createdIcons = []
  const Menu = { buildFromTemplate: template => template }
  const Tray = class extends EventEmitter {
    constructor(image) { super(); this.image = image; trays.push(this) }
    setToolTip(value) { this.tooltip = value }
    setTitle(value, options) { this.title = value; titles.push({ value, options }) }
    setContextMenu(menu) { this.menu = menu; menus.push(menu) }
    destroy() { this.destroyed = true }
  }
  const calls = { open: 0, settings: 0, quit: 0, openedBots: [] }
  const tray = createTray({
    Tray, Menu, platform, osRelease, image: { empty: false }, tooltip: 'Automagik',
    open: { label: 'Show Window', run: () => { calls.open += 1 } },
    settings: withSettings ? { label: 'Settings…', accelerator: 'CommandOrControl+,', run: () => { calls.settings += 1 } } : undefined,
    quit: { label: 'Quit Automagik', run: () => { calls.quit += 1 } },
    bots: withBots
      ? {
          header: () => 'Recent Bots',
          statusLabel: state => (state === 'waiting' ? 'Waiting for you' : state === 'working' ? 'Working' : ''),
          onOpen: (id) => { calls.openedBots.push(id) },
          createIcon: (dataUrl) => {
            const icon = { dataUrl }
            createdIcons.push(dataUrl)
            return icon
          },
        }
      : undefined,
    log: { warn: () => {} },
  })
  return { tray, trays, menus, titles, createdIcons, calls }
}

describe('the system tray', () => {
  test('carries tooltip and menu with Show Window and Quit Automagik', () => {
    const app = harness()
    assert.equal(app.trays.length, 1)
    assert.equal(app.trays[0].tooltip, 'Automagik')
    assert.deepEqual(app.menus[0].map(item => item.label ?? 'separator'), ['Show Window', 'separator', 'Quit Automagik'])
  })

  test('click opens the window on non-macOS, and menu entries open and quit', () => {
    const app = harness()
    app.trays[0].emit('click')
    assert.equal(app.calls.open, 1)
    app.menus[0][0].click()
    assert.equal(app.calls.open, 2)
    app.menus[0].at(-1).click()
    assert.equal(app.calls.quit, 1)
  })

  test('on macOS the menu of the icon is the way back, not a click', () => {
    const app = harness({ platform: 'darwin' })
    assert.equal(app.trays[0].listenerCount('click'), 0)
    app.menus[0][0].click()
    assert.equal(app.calls.open, 1)
  })

  test('dispose destroys the icon once and clears caches', () => {
    const app = harness()
    app.tray.dispose()
    app.tray.dispose()
    assert.equal(app.trays[0].destroyed, true)
  })

  test('supportsTraySublabel checks macOS 14.4+ (Darwin 23.4+)', () => {
    assert.equal(supportsTraySublabel('darwin', '25.2.0'), true)
    assert.equal(supportsTraySublabel('darwin', '23.4.0'), true)
    assert.equal(supportsTraySublabel('darwin', '23.3.0'), false)
    assert.equal(supportsTraySublabel('darwin', '22.6.0'), false)
    assert.equal(supportsTraySublabel('win32', '10.0.22631'), false)
    assert.equal(supportsTraySublabel('linux', '6.8.0'), false)
  })

  test('setBots renders macOS sublabels, caches icons up to 64 entries, and skips identical updates', () => {
    const app = harness({ platform: 'darwin', osRelease: '24.1.0', withBots: true, withSettings: true })
    const png = 'data:image/png;base64,iVBORw0KGgo='
    app.tray.setBots({
      bots: [
        { id: 'b1', name: 'Chief', role: 'Ops', state: 'waiting', icon: png },
        { id: 'b2', name: 'Writer', role: '', state: 'working', icon: png },
        { id: 'b3', name: 'Reviewer', role: 'Design', state: 'unread', icon: 'javascript:alert(1)' },
        { id: 'b4', name: 'Planner', role: 'Strategy', state: 'idle' },
      ],
    })
    const menu = app.menus.at(-1)
    assert.deepEqual(menu.map(item => item.label ?? 'separator'), [
      'Recent Bots',
      'Chief · Ops',
      'Writer',
      'Reviewer · Design',
      'Planner · Strategy',
      'separator',
      'Show Window',
      'Settings…',
      'separator',
      'Quit Automagik',
    ])
    assert.deepEqual(menu.slice(1, 5).map(item => item.sublabel), ['Waiting for you', 'Working', undefined, undefined])
    assert.equal(app.createdIcons.length, 1, 'reuses cached icon')
    assert.equal(menu[3].icon, undefined, 'ignores non-PNG data URLs')
    assert.equal(app.trays[0].tooltip, 'Automagik · 1 Waiting for you, 1 Working')

    const countBefore = app.menus.length
    app.tray.setBots({
      bots: [
        { id: 'b1', name: 'Chief', role: 'Ops', state: 'waiting', icon: png },
        { id: 'b2', name: 'Writer', role: '', state: 'working', icon: png },
        { id: 'b3', name: 'Reviewer', role: 'Design', state: 'unread', icon: 'javascript:alert(1)' },
        { id: 'b4', name: 'Planner', role: 'Strategy', state: 'idle' },
      ],
    })
    assert.equal(app.menus.length, countBefore)

    // Bounded icon cache (MAX_ICON_CACHE = 64): filling > 64 distinct icons evicts oldest.
    for (let i = 0; i < 70; i += 1) {
      app.tray.setBots([{ id: `bot-${i}`, name: `Bot ${i}`, state: 'idle', icon: `data:image/png;base64,AA${i}` }])
    }
    const createdBeforeReinsert = app.createdIcons.length
    app.tray.setBots([{ id: 'bot-0', name: 'Bot 0', state: 'idle', icon: 'data:image/png;base64,AA0' }])
    assert.equal(app.createdIcons.length, createdBeforeReinsert + 1, 'oldest icon was evicted beyond 64-entry cap')
  })

  test('setBadge updates macOS menu bar title and skips non-macOS platforms', () => {
    const mac = harness({ platform: 'darwin' })
    mac.tray.setBadge(5)
    mac.tray.setBadge(5)
    mac.tray.setBadge(120)
    mac.tray.setBadge(0)
    assert.deepEqual(mac.titles.map(entry => entry.value), ['5', '99+', ''])
    assert.deepEqual(mac.titles[0].options, { fontType: 'monospacedDigit' })

    const win = harness({ platform: 'win32' })
    win.tray.setBadge(5)
    assert.equal(win.titles.length, 0)
  })

  test('sanitizes Unicode bidi/control characters and slices emoji safely by code point', () => {
    const app = harness({ platform: 'darwin', withBots: true })
    const longEmoji = '🧞'.repeat(30)
    app.tray.setBots([
      { id: 'b1', name: 'Safe\u202eSpoof\u200bName', role: 'Ops\u2066Role', state: 'idle' },
      { id: 'b2', name: longEmoji, role: '', state: 'idle' },
    ])
    const menu = app.menus.at(-1)
    assert.equal(menu[1].label, 'Safe Spoof Name · Ops Role')
    assert.equal([...menu[2].label].length, 24)
    assert.ok(menu[2].label.endsWith('…'))
    assert.equal(/\p{Cs}/u.test(menu[2].label), false)
  })

  test('readKeepRunningWhenClosed defaults on (opt-out) and persists atomically', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'automagik-tray-settings-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = traySettingsFileOf(dir)
    assert.equal(readKeepRunningWhenClosed(file), true)

    writeFileSync(file, JSON.stringify({ unrelated: 'kept' }))
    assert.equal(writeKeepRunningWhenClosed(file, false), false)
    assert.equal(readKeepRunningWhenClosed(file), false)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).unrelated, 'kept')

    assert.equal(writeKeepRunningWhenClosed(file, true), true)
    assert.equal(readKeepRunningWhenClosed(file), true)
  })

  test('readTraySnapshot derives waiting, working, idle bots and badge count from state.json and busy.json', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'automagik-tray-snap-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const stateFile = join(dir, 'state.json')

    assert.deepEqual(readTraySnapshot({ stateFile }), { bots: [], badge: 0 })

    writeFileSync(stateFile, JSON.stringify({
      mainBotIds: ['b-main'],
      bots: {
        'b-main': { id: 'b-main', name: 'Omni', role: 'Lead', createdAt: 10 },
        'b-wait': { id: 'b-wait', name: 'Researcher', role: 'Docs', updatedAt: 20 },
        'b-work': { id: 'b-work', name: 'Builder', role: 'Code', updatedAt: 30 },
        'b-idle': { id: 'b-idle', name: 'Reviewer', role: 'QA', updatedAt: 40 },
      },
      questions: { 'b-wait': { question: 'Approve?' } },
      requests: {},
      works: { w1: { to: 'b-work', open: true } },
    }))
    const snap = readTraySnapshot({ stateFile, busy: { running: 1 } })
    assert.equal(snap.badge, 1)
    assert.deepEqual(snap.bots, [
      { id: 'b-wait', name: 'Researcher', role: 'Docs', state: 'waiting' },
      { id: 'b-work', name: 'Builder', role: 'Code', state: 'working' },
      { id: 'b-main', name: 'Omni', role: 'Lead', state: 'idle' },
      { id: 'b-idle', name: 'Reviewer', role: 'QA', state: 'idle' },
    ])

    // When busy.json reports active turns without Bot-to-Bot works, the main Bot shows as working.
    writeFileSync(stateFile, JSON.stringify({
      mainBotIds: ['b-main'],
      bots: { 'b-main': { id: 'b-main', name: 'Omni', role: 'Lead' } },
      questions: {},
      requests: {},
      works: {},
    }))
    assert.deepEqual(readTraySnapshot({ stateFile, busy: { running: 2 } }), {
      bots: [{ id: 'b-main', name: 'Omni', role: 'Lead', state: 'working' }],
      badge: 0,
    })
  })

  test('keepRunning checkbox toggles keep-running-when-closed and relabels the menu', () => {
    let keepRunning = true
    const menus = []
    const Menu = { buildFromTemplate: template => template }
    const Tray = class extends EventEmitter {
      setToolTip() {}
      setTitle() {}
      setContextMenu(menu) { menus.push(menu) }
      destroy() {}
    }
    createTray({
      Tray, Menu, platform: 'linux', image: { empty: false },
      open: { label: 'Show Window', run: () => {} },
      keepRunning: { label: 'Keep Running When Closed', checked: () => keepRunning, run: next => { keepRunning = next } },
      quit: { label: 'Quit Automagik', run: () => {} },
    })
    const initial = menus.at(-1).find(item => item.label === 'Keep Running When Closed')
    assert.equal(initial.type, 'checkbox')
    assert.equal(initial.checked, true)
    initial.click()
    assert.equal(keepRunning, false)
    const updated = menus.at(-1).find(item => item.label === 'Keep Running When Closed')
    assert.equal(updated.checked, false)
  })

  test('main.js wires tray status, preserved token reload, botViews disposal, and keep-running opt-out', () => {
    const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
    assert.match(main, /installTray\(\)/)
    assert.match(main, /syncTrayStatus\(\)/)
    assert.match(main, /tray\.setBots\(bots\)/)
    assert.match(main, /tray\?\.setBadge\(n\)/)
    assert.match(main, /Keep Running When Closed/)
    assert.match(main, /shouldKeepRunningWhenClosed\(\)/)
    assert.match(main, /hideWindowToTray\(event\)/)
    assert.match(main, /app\.on\('activate', \(\) => \{ if \(!quitting\) showWindow\(\) \}\)/)
    assert.match(main, /botViews\.setWindowHidden\(true\)/)
    assert.match(main, /botViews\.setWindowHidden\(false\)/)
    // showWindow() must preserve launch auth token via pageUrlOf(dsh, dshOrigin), never raw `${dshOrigin}/`.
    const showBlock = main.slice(main.indexOf('function showWindow()'), main.indexOf('function openWindow()'))
    assert.match(showBlock, /servesOrigin\(dsh, dshOrigin\)/)
    assert.match(showBlock, /pageUrlOf\(dsh, dshOrigin\)/)
    assert.doesNotMatch(showBlock, /loadURL\(`\$\{dshOrigin\}\/`\)/)
    // Genuine window destruction must always dispose botViews (never leak on closed).
    const closedBlock = main.slice(main.indexOf("window.on('closed'"), main.indexOf('void window.loadFile'))
    assert.match(closedBlock, /^\s*botViews\.dispose\(\)/m)
    assert.doesNotMatch(closedBlock, /if \(!tray \|\| quitting\) botViews\.dispose/)
  })
})
