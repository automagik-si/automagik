import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as immediate } from 'node:timers/promises'
import { runInContext } from 'node:vm'
import { build } from 'esbuild'
import { armUpdateReopen, endUpdateReopen, rememberOpen, takeReopen } from '../src/client/reopen.js'
import { createSource } from '../src/client/sources.js'
import { browserGuard } from './browser-guard.js'

const requireHarness = createRequire(join(process.env.DSH_HARNESS, 'package.json'))
const { JSDOM } = requireHarness('jsdom')
const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from './src/client/self-update.js'
      export { AboutPage, SelfUpdateRecoveryDetail } from './src/client/about.js'
      export { installLocale } from './src/client/i18n.js'
      export { updatePopoverPlacement } from './src/client/sidebar.js'
    `,
    resolveDir: new URL('..', import.meta.url).pathname,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const tick = () => immediate()
const base = { available: true, problem: null, supervisor: { version: '1.0.0' }, startEnabled: true, startRefusal: null, rollback: true, run: null }
const offer = (checkedAt = Date.now()) => ({
  ...base, check: {
    checkedAt: new Date(checkedAt).toISOString(), laneVersion: '3.162.0', sequence: 162, state: 'available', newer: true,
    fresh: Date.now() >= checkedAt && Date.now() - checkedAt < 600_000,
    plugins: [
      { name: '@automagik/bots-dsh', from: '3.161.0', to: '3.162.0' },
      { name: '@automagik/welcome-dsh', from: '3.162.0', to: '3.162.0' },
    ],
  },
})
const live = (phase, rest = {}) => ({
  ...base, startRefusal: 'update-running',
  run: { runId: 'new-run-id', requestId: 'new-request', from: '3.161.0', to: '3.162.0', phase, reason: null,
    startedAt: new Date(Date.now() - 1000).toISOString(), updatedAt: new Date().toISOString(), ...rest },
})
const rollbackDetails = {
  failed: 'page', trialFrom: '2026-11-20T12:00:00.000Z', trialTo: '2026-11-20T12:00:05.000Z',
  data: { restored: true, trialKept: true },
}
const manualDetails = {
  ...rollbackDetails,
  previousFailed: 'port', step: 'health', tried: ['rename-back', 'data-restore', 'restart', 'health'],
  location: { modules: { previous: 'live', candidate: 'staging' }, lockfile: { previous: 'kept', candidate: 'missing' } },
  data: { restored: true },
}
const guideUrl = 'https://github.com/automagik-si/automagik/blob/dev/docs/upgrade.md#in-app-updates-the-supervisor'
function assertOneGuide(modal) {
  const links = [...modal.querySelectorAll('a')]
  assert.equal(links.length, 1)
  const [guide] = links
  assert.equal(guide.textContent, 'In-app update recovery guide')
  assert.equal(guide.href, guideUrl)
  assert.equal(guide.target, '_blank')
  assert.equal(guide.rel, 'noopener noreferrer')
  return guide
}
const btn = (document, text) => [...document.querySelectorAll('button')].find(button => button.textContent === text)
const assertOneClose = modal => {
  const closes = [...modal.querySelectorAll('button')].filter(button => button.textContent === 'Close')
  assert.deepEqual(closes, [modal.querySelector('.su-head .su-close')])
}

function page(t, initial, { url = 'https://automagik.test/', desktop, startUpdate, storage, clock = false, hidden = false } = {}) {
  const dom = new JSDOM('<!doctype html><div class="lb-foot"><button>Account</button></div>', {
    url, runScripts: 'outside-only', pretendToBeVisual: true,
  })
  const { window } = dom
  const { document } = window
  let visibility = hidden ? 'hidden' : 'visible'
  Object.defineProperty(document, 'visibilityState', { get: () => visibility })
  const module = { exports: {} }
  const react = { Component: class {}, createContext: value => ({ value }), createElement() {} }
  Object.assign(window, { module, exports: module.exports, require: name => name === 'react' ? react : {} })
  if (clock) Object.assign(window, { Date, setTimeout, clearTimeout })
  runInContext(outputFiles[0].text, dom.getInternalVMContext())
  const { AboutPage, installSelfUpdate, SelfUpdateRecoveryDetail, updatePopoverPlacement } = module.exports
  let status = initial
  let connection = 'connected'
  const subscribers = new Set()
  const chat = []
  const source = createSource(null)
  const readStatus = t.mock.fn(async () => {
    if (status instanceof Error) throw status
    return typeof status === 'function' ? status() : status
  })
  const start = t.mock.fn(startUpdate ?? (async () => ({ started: true, requestId: 'new-request' })))
  const controls = new Set()
  const mount = () => {
    const control = installSelfUpdate({
      document, desktop, readStatus, startUpdate: start,
      onStatus: source.set,
      connection: {
        getSnapshot: () => connection,
        subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) },
      },
      storage: storage ?? dom.window.localStorage,
      keepChat: (...args) => chat.push(args),
    })
    if (control) controls.add(control)
    return control
  }
  let control = mount()
  t.after(() => { for (const entry of controls) entry.dispose(); dom.window.close() })
  return {
    document, window, start, readStatus, chat, subscribers, updatePopoverPlacement,
    modal: () => document.querySelector('.su-modal'),
    nod: () => document.querySelector('.su-nod'),
    step: () => document.querySelector('.su-step[aria-current=step]')?.dataset.step,
    setStatus(next) { status = next },
    refresh() { return control?.refresh() },
    async set(next) { status = next; await control?.refresh({ force: true }) },
    setVisibility(next) { visibility = next; document.dispatchEvent(new window.Event('visibilitychange')) },
    async connect(next) { connection = next; for (const fn of subscribers) fn(); await tick() },
    async remount() { control?.dispose(); controls.delete(control); control = mount(); await tick() },
    dispose() { control.dispose(); controls.delete(control); control = null },
    escape() { document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) },
    openSettingsRecovery() {
      Object.assign(react, {
        useState: initial => [initial, () => {}],
        useEffect() {},
        useRef: current => ({ current }),
        useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
        createElement: (type, props, ...children) => ({ type, props, children }),
      })
      const about = AboutPage({
        useUpdate: () => ({ hostAnswered: true }), actions: { selfUpdateStatusSource: source }, Section: 'section', Row: 'row',
      })
      const updates = about.find(node => node?.props?.key === 'updates')
      const detail = updates.children.find(node => node?.type === SelfUpdateRecoveryDetail)
      assert.ok(detail, 'web About mounts the separate recovery detail')
      react.createElement = (...args) => args.slice(2).flat(Infinity).filter(Boolean).join(' ')
      return () => detail.type(detail.props)
    },
  }
}

test('the offer names the verified changes, starts once and follows observed phases and recovery', async t => {
  const p = page(t, offer())
  await tick()
  p.nod().click()
  assert.match(p.modal().textContent, /3\.162\.0 is ready/)
  assert.match(p.modal().textContent, /3\.161\.0 → 3\.162\.0/)
  assert.match(p.modal().textContent, /already on 3\.162\.0/)
  assert.doesNotMatch(p.modal().textContent, /You have/)
  assert.match(p.modal().textContent, /Work in progress stops/)
  btn(p.document, 'Not now').click()
  assert.equal(p.start.mock.callCount(), 0)
  p.nod().click()
  const start = btn(p.document, 'Update now')
  start.click()
  start.click()
  await tick()
  assert.equal(p.start.mock.callCount(), 1)
  assert.equal(p.start.mock.calls[0].arguments.length, 0)
  assert.equal(p.step(), undefined)
  assert.equal(p.modal().querySelectorAll('ol.su-steps > li.su-step').length, 5)
  assert.equal(p.modal().querySelectorAll('[aria-current=step]').length, 0)

  await p.set(live('healthy', { runId: 'old-run-id', requestId: 'old-request' }))
  assert.match(p.modal().textContent, /Waiting for/)
  for (const [phase, step] of [
    ['checking', 'checking'], ['downloading', 'downloading'], ['verifying', 'verifying'],
    ['switching', 'staging'], ['restarting', 'restarting'], ['health', 'restarting'],
  ]) {
    await p.set(live(phase))
    assert.equal(p.step(), step)
    assert.equal(p.modal().querySelectorAll('ol.su-steps > li[aria-current=step]').length, 1)
    if (phase === 'switching') assert.match(p.modal().querySelector('.su-detail').textContent, /switching versions/)
    if (phase === 'health') assert.match(p.modal().querySelector('.su-detail').textContent, /checking that the new version answers/)
  }
  const healthy = { ...live('healthy'), current: { live: { version: '3.162.0' } }, check: { ...offer().check, newer: false } }
  await p.set(healthy)
  assert.match(p.modal().textContent, /Updated to Automagik 3\.162\.0/)
  assertOneClose(p.modal())
  assert.match(p.modal().textContent, /results are not available yet/)
  await p.set({
    ...healthy, recovery: {
      runId: 'new-run-id', requestId: 'new-request', complete: false,
      items: [
        { kind: 'turn', sessionId: 'bot-a', name: 'Ada', state: 'resumed' },
        { kind: 'input', sessionId: 'bot-b', name: 'Tess', state: 'failed' },
        { kind: 'delivery', sessionId: 'bot-c', name: 'Kai', state: 'pending' },
      ],
    },
  })
  assert.match(p.modal().textContent, /Ada \(Turn\) · Resumed/)
  assert.match(p.modal().textContent, /Tess \(Queued input\) · Could not resume/)
  assert.match(p.modal().textContent, /Kai \(Queued delivery\) · Pending/)
  p.escape()
  await p.remount()
  assert.equal(p.modal(), null)
  assert.equal(p.nod(), null)
  assert.deepEqual(p.chat, [[true], [false, false]])
})

test('closing progress keeps it closed until a real rollback verdict', async t => {
  const p = page(t, live('health'))
  await tick()
  p.escape()
  await p.set(live('rollingBack', { rollback: rollbackDetails }))
  assert.equal(p.modal(), null)
  assert.equal(p.nod().title, 'Updating Automagik')
  p.nod().click()
  assert.match(p.modal().textContent, /going back to the previous version/)
  assert.match(p.modal().textContent, /web page or its scripts did not load/)
  assert.equal(p.modal().querySelector('.su-status').dataset.kind, 'warning')
  assert.equal(p.modal().querySelector('.su-result'), null)
  assertOneGuide(p.modal())
  await p.connect('disconnected')
  assert.match(p.modal().textContent, /status is unconfirmed/)
  assert.match(p.modal().textContent, /going back to the previous version/)
  assertOneGuide(p.modal())
  const modal = p.modal()
  await p.set(live('rolledBack', { rollback: rollbackDetails }))
  await p.connect('connected')
  assert.equal(p.modal(), modal)
  assert.equal(p.modal().querySelector('.su-result .su-badge').textContent, '↩')
  assert.match(p.modal().textContent, /previous plugin set passed/)
  assertOneClose(p.modal())
  assert.match(p.modal().textContent, /snapshot was restored/)
  assert.match(p.modal().textContent, /A copy of the trial team data was kept/)
  assert.match(p.modal().textContent, /team change between .* may have been replaced/)
  assertOneGuide(p.modal())
  assert.deepEqual([...p.modal().querySelectorAll('.su-result .su-version')].map(node => node.textContent), [
    'Oldest plugin version before the update: 3.161.0.', 'Update target 3.162.0.',
  ])
  assert.equal(btn(p.document, 'See the announcement again'), undefined)
  await p.set(live('rolledBack', { rollback: { ...rollbackDetails, data: { restored: true, trialKept: false } } }))
  assert.match(p.modal().textContent, /No copy of the trial team data was kept/)
  await p.set(live('rolledBack', { rollback: { ...rollbackDetails, data: { restored: true } } }))
  assert.match(p.modal().textContent, /did not record whether a copy of the trial team data was kept/)
  await p.set(live('rolledBack', { rollback: { ...rollbackDetails, data: { restored: false, why: 'same-format' } } }))
  assert.match(p.modal().textContent, /snapshot was skipped.*previous version can read the team data format/)
  await p.set(live('rolledBack', { rollback: { ...rollbackDetails, data: null } }))
  assert.match(p.modal().textContent, /no team snapshot outcome/)
  await p.set({ ...offer(), run: live('rolledBack', { rollback: rollbackDetails }).run })
  btn(p.document, 'See the announcement again').click()
  assert.match(p.modal().textContent, /What changes/)
  assert.equal(p.start.mock.callCount(), 0)
})

test('a terminal first read distinguishes ordinary refusal, the one-time upgrade and manual recovery', async t => {
  const p = page(t, live('notUpdated', { reason: 'stage-failed' }))
  await tick()
  assert.match(p.modal().textContent, /was not updated.*could not be installed beside/)
  assertOneClose(p.modal())
  assert.equal(p.modal().querySelector('.su-status').dataset.kind, 'warning')
  assert.equal(p.modal().querySelector('.su-guide'), null)
  await p.set(live('notUpdated', { runId: 'unsupported', reason: 'profile-invalid', detail: 'previous-unsupported' }))
  assert.match(p.modal().textContent, /update it once by hand/)
  assertOneGuide(p.modal())
  await p.set(live('manualRecovery', {
    runId: 'manual-run', reason: 'rollback-failed',
    rollback: { ...manualDetails, failed: 'plugins' },
  }))
  assert.match(p.modal().textContent, /Manual recovery required/)
  assertOneClose(p.modal())
  assert.match(p.modal().textContent, /local web listener did not answer/)
  assert.match(p.modal().textContent, /Last rollback step: Check health/)
  assert.match(p.modal().textContent, /pnpm-lock.yaml: previous — Kept version; candidate — Missing/)
  assert.match(p.modal().querySelector('a').href, /docs\/upgrade.md#in-app-updates/)
  assert.match(p.modal().querySelector('.su-status').textContent, /state\.json/)
  assert.equal(p.modal().querySelector('.su-status').dataset.kind, 'error')
  assert.ok(assertOneGuide(p.modal()).classList.contains('su-primary'))
  assert.match(p.modal().querySelector('.su-facts').textContent, /The expected plugins.*Rollback actions tried:.*The supervisor did not record whether/)
  assert.deepEqual([...p.modal().querySelectorAll('.su-result .su-version')].map(node => node.textContent), [
    'Previous plugin version recorded for the update: 3.161.0.', 'Update target 3.162.0.',
  ])
  await p.set(live('manualRecovery', { runId: 'manual-without-rollback', reason: 'health-failed' }))
  assert.match(p.modal().textContent, /Manual recovery required/)
  assert.match(p.modal().textContent, /The supervisor could not confirm a healthy running instance\./)
  assert.doesNotMatch(p.modal().textContent, /the new version did not answer/)
  assert.doesNotMatch(p.modal().textContent, /Rollback actions tried/)
  assertOneGuide(p.modal())
})

test('notUpdated with an all-equal signed release does not claim a downgrade', async t => {
  const p = page(t, live('notUpdated', { from: '3.162.0', to: '3.162.0', reason: 'not-newer' }))
  await tick()
  assert.match(p.modal().textContent, /The signed release did not offer a newer compatible plugin set\./)
  assert.doesNotMatch(p.modal().textContent, /downgrade/)
})

test('the version strip keeps each complete label, including when one version is unknown', async t => {
  const p = page(t, live('checking'))
  await tick()
  for (const [from, to, expected] of [
    ['3.161.0', '3.162.0', ['Oldest plugin version before the update: 3.161.0.', '→', 'Update target 3.162.0.']],
    [null, '3.162.0', ['Update target 3.162.0.']],
    ['3.161.0', null, ['Oldest plugin version before the update: 3.161.0.']],
    [null, null, []],
  ]) {
    await p.set(live('checking', { from, to }))
    const strip = p.modal().querySelector('.su-run-versions')
    if (expected.length) assert.deepEqual([...strip.children].map(node => node.textContent), expected)
    else assert.equal(strip, null)
  }
  await p.set(live('healthy', { from: '3.162.0', to: '3.162.0', reinstall: true }))
  assert.match(p.modal().querySelector('.su-status[data-kind=success]').textContent, /the same version is installed again.*Reinstalled Automagik 3\.162\.0/)
  assert.equal(p.modal().querySelectorAll('.su-run-versions .su-version').length, 2)
})

test('the shared dialog names itself, traps focus and presents the immediate refusal in place', async t => {
  const p = page(t, offer(), { startUpdate: async () => ({ started: false, reason: 'team-home-custom' }) })
  await tick()
  p.nod().focus()
  p.nod().click()
  const modal = p.modal()
  const close = modal.querySelector('.su-head .su-close')
  const last = btn(p.document, 'Not now')
  const tab = shiftKey => p.document.dispatchEvent(new p.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true }))
  assert.equal(modal.getAttribute('role'), 'dialog')
  assert.equal(modal.getAttribute('aria-modal'), 'true')
  assert.equal(modal.querySelector(`#${modal.getAttribute('aria-labelledby')}`).textContent, 'Update Automagik')
  assert.equal(modal.querySelector('.su-body').getAttribute('aria-live'), 'polite')
  assert.equal(modal.querySelector('.su-body img'), null)
  assert.equal(p.document.activeElement, close)
  tab(true)
  assert.equal(p.document.activeElement, last)
  tab(false)
  assert.equal(p.document.activeElement, close)
  tab(false)
  assert.equal(p.document.activeElement, btn(p.document, 'Update now'))
  p.document.activeElement.click()
  await tick()
  assert.equal(p.modal(), modal)
  assert.match(modal.querySelector('.su-status').textContent, /Cannot update: the team is kept in a custom folder/)
  assert.equal(modal.querySelector('.su-result'), null)
  assert.equal(p.document.activeElement, close)
  p.escape()
  assert.equal(p.modal(), null)
  assert.equal(p.document.activeElement, p.nod())
})

test('unreadable recovery notes are unconfirmed in the verdict and Settings', async t => {
  const status = live('healthy')
  const recovery = { runId: status.run.runId, requestId: status.run.requestId, complete: true, items: [] }
  const p = page(t, { ...status, recovery })
  await tick()
  const detail = p.openSettingsRecovery()
  assert.match(p.modal().textContent, /There was no stopped work to recover\./)
  assert.match(detail(), /There was no stopped work to recover\./)
  await p.set({ ...status, recovery: { ...recovery, inventoryUnconfirmed: true } })
  for (const text of [p.modal().textContent, detail()]) {
    assert.match(text, /Work recovery is unconfirmed because the saved notes could not be read\./)
    assert.doesNotMatch(text, /There was no stopped work to recover/)
  }
})

test('a lost reply requires status and is never replayed, including after reconnect', async t => {
  const request = Promise.withResolvers()
  const p = page(t, offer(), { startUpdate: () => request.promise })
  await tick()
  p.nod().click()
  btn(p.document, 'Update now').click()
  await tick()
  const before = p.readStatus.mock.callCount()
  request.reject(new Error('lost reply'))
  await tick()
  assert.ok(p.readStatus.mock.callCount() > before)
  assert.equal(p.nod(), null)
  assert.match(p.modal().textContent, /Waiting for/)
  await p.connect('disconnected')
  assert.match(p.modal().textContent, /status is unconfirmed/)
  await p.set(live('health'))
  assert.equal(p.step(), undefined)
  await p.connect('connected')
  assert.equal(p.step(), 'restarting')
  await p.connect('disconnected')
  assert.equal(p.step(), 'restarting')
  assert.doesNotMatch(p.modal().textContent, /Manual recovery required/)
  await p.set(live('healthy'))
  await p.connect('connected')
  assert.match(p.modal().textContent, /Updated to Automagik/)
  assert.equal(p.start.mock.callCount(), 1)
  assert.deepEqual(p.chat, [[true], [false, true]])
})

for (const [phase, step, verdict, message] of [
  ['staging', 'staging', 'healthy', /Updated to Automagik 3\.162\.0/],
  ['verifying', 'verifying', 'rolledBack', /Back to the previous version/],
]) {
  test(`connection loss during ${phase} shows unconfirmed restart until ${verdict}`, async t => {
    const p = page(t, live(phase))
    await tick()
    assert.equal(p.step(), step)
    const reads = p.readStatus.mock.callCount()
    await p.connect('disconnected')
    await p.set(live(verdict))
    assert.equal(p.readStatus.mock.callCount(), reads)
    assert.equal(p.step(), 'restarting')
    const rows = [...p.modal().querySelectorAll('.su-step')]
    assert.deepEqual(rows.map(row => row.dataset.state), ['done', 'done', 'done', 'done', 'active'])
    assert.deepEqual(rows.map(row => row.querySelector('.su-mark').textContent), ['✓', '✓', '✓', '✓', '•'])
    assert.match(rows[4].textContent, /Restarting and checking health/)
    assert.match(p.modal().textContent, /The update status is unconfirmed\./)
    assert.equal(p.modal().querySelector('.su-result'), null)
    assert.equal(p.modal().querySelector('.su-detail'), null)
    assertOneGuide(p.modal())

    await p.connect('connected')
    assert.match(p.modal().textContent, message)
    assert.doesNotMatch(p.modal().textContent, /The update status is unconfirmed\./)
    assert.equal(p.step(), undefined)
  })
}

test('a network failure can show unconfirmed restart and the next live phase replaces it', async t => {
  const p = page(t, live('checking'))
  await tick()
  await p.set(Object.assign(new Error('connection lost'), { code: 'NETWORK' }))
  assert.equal(p.step(), 'restarting')
  assert.match(p.modal().textContent, /The update status is unconfirmed\./)
  await p.set(live('downloading'))
  assert.equal(p.step(), 'downloading')
  assert.doesNotMatch(p.modal().textContent, /The update status is unconfirmed\./)
  await p.set(live('rollingBack'))
  assert.match(p.modal().textContent, /going back to the previous version/)
  assert.equal(p.step(), undefined)
})

test('connection loss without an active run leaves the idle window alone', async t => {
  const p = page(t, base)
  await tick()
  await p.connect('disconnected')
  assert.equal(p.modal(), null)
  assert.equal(p.nod(), null)
})

test('the switching modal survives the reconnecting shell and a Bots remount with one layer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const p = page(t, live('switching'), { clock: true })
  await tick()
  const { document } = p
  const layer = document.querySelector('.su-layer')
  const assertLayer = () => {
    assert.deepEqual([...document.querySelectorAll('.su-layer')], [layer])
    assert.equal(layer.parentNode, document.body)
    assert.equal(p.window.getComputedStyle(layer).display, 'flex')
  }
  const assertRestarting = () => {
    assertLayer()
    assert.equal(p.step(), 'restarting')
    assert.match(p.modal().textContent, /Restarting and checking health/)
    assert.match(p.modal().textContent, /The update status is unconfirmed\./)
    assert.equal(p.modal().querySelector('.su-result'), null)
  }

  assertLayer()
  assert.equal(p.step(), 'staging')
  await p.connect('connecting')
  assertRestarting()
  p.setStatus(() => new Promise(() => {}))
  p.dispose()
  assertRestarting()
  const shell = document.createElement('main')
  shell.textContent = 'Reconnecting.'
  document.body.replaceChildren(shell)
  await tick()
  assertRestarting()
  const reads = p.readStatus.mock.callCount()
  t.mock.timers.tick(1500)
  assert.equal(p.readStatus.mock.callCount(), reads + 1)
  t.mock.timers.tick(10_000)
  await tick()
  assertRestarting()

  await p.remount()
  assertRestarting()
  p.setStatus(live('healthy'))
  await p.connect('connected')
  assertLayer()
  assert.match(p.modal().textContent, /Updated to Automagik 3\.162\.0/)
  assert.doesNotMatch(p.modal().textContent, /status is unconfirmed/)
  assertOneClose(p.modal())
  p.modal().querySelector('.su-close').click()
  assert.equal(document.querySelector('.su-layer'), null)
})

test('an open update can reach its real verdict before the Bots interface is mounted again', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const p = page(t, live('staging'), { clock: true })
  await tick()
  const modal = p.modal()
  p.dispose()
  assert.equal(p.step(), 'staging')
  assert.match(modal.textContent, /status is unconfirmed/)
  p.setStatus(live('healthy'))
  t.mock.timers.tick(1500)
  await tick()
  assert.equal(p.modal(), modal)
  assert.match(modal.textContent, /Updated to Automagik/)
  await p.remount()
  assert.deepEqual([...p.document.querySelectorAll('.su-modal')], [modal])
  assert.deepEqual(p.chat, [[true], [false, true]])
})

test('an unanswered start expires on the status cadence and reconciles a real not-updated verdict', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const p = page(t, offer(), { clock: true, startUpdate: () => new Promise(() => {}) })
  await tick()
  p.nod().click()
  btn(p.document, 'Update now').click()
  await tick()
  const verdict = live('notUpdated', { reason: 'stage-failed' })
  await p.set(verdict)
  assert.match(p.modal().textContent, /Waiting for/)
  t.mock.timers.tick(75_000)
  await p.set(verdict)
  assert.match(p.modal().textContent, /Automagik was not updated/)
  assert.equal(p.start.mock.callCount(), 1)
  assert.deepEqual(p.chat, [[true], [false, false]])
})

test('a late start reply cannot overwrite an already reconciled verdict', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const reply = Promise.withResolvers()
  const p = page(t, offer(), { clock: true, startUpdate: () => reply.promise })
  await tick()
  p.nod().click()
  btn(p.document, 'Update now').click()
  await tick()
  t.mock.timers.tick(75_000)
  await p.set(live('notUpdated', { reason: 'stage-failed' }))
  const reads = p.readStatus.mock.callCount()
  reply.resolve({ started: false, reason: 'request-unanswered' })
  await tick()
  assert.match(p.modal().textContent, /Automagik was not updated/)
  assert.equal(p.readStatus.mock.callCount(), reads)
})

test('Settings shows a matching recovery failure after the owner closes the verdict', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const status = live('healthy')
  const recovery = {
    runId: status.run.runId, requestId: status.run.requestId, complete: false,
    items: [{ kind: 'turn', sessionId: 'task-1', name: 'Build the chart', state: 'pending' }],
    omitted: { pending: 2, resumed: 0, failed: 0, unconfirmed: 0 },
  }
  const p = page(t, { ...status, recovery }, { clock: true })
  await tick()
  assert.match(p.modal().textContent, /More work items.*2 pending/)
  p.escape()
  const draws = p.openSettingsRecovery()
  assert.match(draws(), /Build the chart \(Turn\) · Pending/)
  await p.set({ ...status, recovery: { ...recovery, requestId: 'another-request' } })
  assert.match(draws(), /results are not available yet/)
  const failed = { ...recovery, complete: true, items: [{ ...recovery.items[0], state: 'failed' }],
    omitted: { pending: 0, resumed: 1, failed: 1, unconfirmed: 0 } }
  await p.set({ ...status, recovery: failed })
  assert.match(draws(), /Build the chart \(Turn\) · Could not resume/)
  assert.match(draws(), /More work items.*1 resumed, 1 could not resume/)
  assert.equal(p.modal(), null)
  const reopened = p.openSettingsRecovery()
  assert.match(reopened(), /Build the chart \(Turn\) · Could not resume/)
  const reads = p.readStatus.mock.callCount()
  t.mock.timers.tick(10_000)
  await tick()
  assert.equal(p.readStatus.mock.callCount(), reads)
  await p.set(Object.assign(new Error('read-only'), { code: 'bot/read-only' }))
  assert.equal(reopened(), null)
})

test('an older supervisor has no automatic-rollback promise and its start refusal is honored', async t => {
  const older = { ...offer(), rollback: undefined }
  const p = page(t, older)
  await tick()
  p.nod().click()
  assert.match(p.modal().textContent, /Your previous version stays kept\./)
  assert.doesNotMatch(p.modal().textContent, /goes back by itself/)
  p.setStatus({ ...older, startRefusal: 'rollback-missing' })
  btn(p.document, 'Update now').click()
  await tick()
  assert.equal(p.start.mock.callCount(), 0)
  assert.equal(p.nod(), null)
  assert.equal(p.modal(), null)
  await p.set(offer())
  p.nod().click()
  assert.match(p.modal().textContent, /goes back by itself/)
})

test('a hidden owner tab cannot acknowledge another tab’s verdict and rechecks on visibility change', async t => {
  const values = new Map()
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
  const hidden = page(t, live('healthy'), { storage, hidden: true })
  await tick()
  assert.equal(hidden.modal(), null)
  assert.equal(values.size, 0)
  const foreground = page(t, live('healthy'), { storage })
  await tick()
  assert.match(foreground.modal().textContent, /Updated to Automagik/)
  assert.equal(values.size, 1)
  hidden.setVisibility('visible')
  await tick()
  assert.equal(hidden.modal(), null)

  hidden.setVisibility('hidden')
  await hidden.set(live('rolledBack', { runId: 'second-run', requestId: 'second-request' }))
  assert.equal(hidden.modal(), null)
  assert.equal(values.size, 1)
  hidden.setVisibility('visible')
  assert.equal(hidden.modal(), null)
  await tick()
  assert.match(hidden.modal().textContent, /Back to the previous version/)
  assert.equal(values.size, 2)
})

test('a tab returning to visibility revalidates ownership and the setting before acknowledging a verdict', async t => {
  for (const refusal of [Object.assign(new Error('read-only'), { code: 'bot/read-only' }),
    { ...live('healthy'), startEnabled: false }]) {
    const values = new Map()
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
    const p = page(t, live('healthy'), { storage, hidden: true })
    await tick()
    p.setStatus(refusal)
    p.setVisibility('visible')
    assert.equal(p.modal(), null)
    assert.equal(values.size, 0)
    await tick()
    assert.equal(p.readStatus.mock.callCount(), 2)
    assert.equal(p.modal(), null)
    assert.equal(values.size, 0)
  }
})

test('an unanswered ordinary status read expires and a later poll shows the verdict without reconnecting', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const p = page(t, live('switching'), { clock: true })
  await tick()
  const old = Promise.withResolvers()
  p.setStatus(() => old.promise)
  const waiting = p.refresh()
  t.mock.timers.tick(10_000)
  await waiting
  assert.equal(p.step(), 'staging')
  assert.match(p.modal().textContent, /The update status is unconfirmed\./)
  p.setStatus(live('healthy'))
  await p.refresh()
  assert.match(p.modal().textContent, /Updated to Automagik/)
  old.resolve(live('verifying'))
  await tick()
  assert.match(p.modal().textContent, /Updated to Automagik/)
})

test('an unanswered confirmation releases the button after a successful poll', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const p = page(t, offer(), { clock: true })
  await tick()
  p.nod().click()
  p.setStatus(() => new Promise(() => {}))
  btn(p.document, 'Update now').click()
  assert.equal(btn(p.document, 'Update now').disabled, true)
  t.mock.timers.tick(10_000)
  await tick()
  p.setStatus(offer())
  await p.refresh()
  assert.equal(btn(p.document, 'Update now').disabled, false)
  assert.equal(p.start.mock.callCount(), 0)
})

test('opening and confirming use the browser clock, even when host freshness is still true', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const first = page(t, offer(Date.now() - 599_999), { clock: true })
  await tick()
  assert.ok(first.nod())
  t.mock.timers.tick(1)
  first.nod().click()
  assert.equal(first.modal(), null)
  assert.equal(first.nod(), null)

  const nearExpiry = offer(Date.now() - 599_999)
  const second = page(t, nearExpiry, { clock: true })
  await tick()
  second.nod().click()
  const validation = Promise.withResolvers()
  second.setStatus(() => validation.promise)
  const update = btn(second.document, 'Update now')
  update.click()
  update.click()
  assert.equal(second.readStatus.mock.callCount(), 2)
  assert.equal(btn(second.document, 'Update now').disabled, true)
  t.mock.timers.tick(1)
  validation.resolve(nearExpiry)
  await tick()
  assert.equal(second.start.mock.callCount(), 0)
  assert.equal(second.nod(), null)
})

test('confirmation rereads the same verified candidate before sending one bodyless start', async t => {
  const status = offer()
  const p = page(t, status)
  await tick()
  p.nod().click()
  const changed = { ...status, check: { ...status.check, sequence: 163, laneVersion: '3.163.0' } }
  p.setStatus(changed)
  btn(p.document, 'Update now').click()
  await tick()
  assert.equal(p.start.mock.callCount(), 0)
  assert.match(p.modal().textContent, /3\.163\.0 is ready/)
  const validation = Promise.withResolvers()
  p.setStatus(() => validation.promise)
  btn(p.document, 'Update now').click()
  p.escape()
  validation.resolve(changed)
  await tick()
  assert.equal(p.start.mock.callCount(), 0)
  assert.equal(p.modal(), null)
  p.setStatus(changed)
  p.nod().click()
  btn(p.document, 'Update now').click()
  await tick()
  assert.equal(p.start.mock.callCount(), 1)
  assert.equal(p.start.mock.calls[0].arguments.length, 0)
})

test('a change to advertised rollback support requires a second confirmation', async t => {
  const status = offer()
  const p = page(t, status)
  await tick()
  p.nod().click()
  assert.match(p.modal().textContent, /goes back by itself/)
  p.setStatus({ ...status, rollback: undefined })
  btn(p.document, 'Update now').click()
  await tick()
  assert.equal(p.start.mock.callCount(), 0)
  assert.match(p.modal().textContent, /Your previous version stays kept\./)
  assert.doesNotMatch(p.modal().textContent, /goes back by itself/)
  btn(p.document, 'Update now').click()
  await tick()
  assert.equal(p.start.mock.callCount(), 1)
  assert.equal(p.start.mock.calls[0].arguments.length, 0)
})

test('the browser clock fires a control timer without advancing progress, and reconnect ignores an old read', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const p = page(t, live('downloading'), { clock: true })
  await tick()
  assert.equal(p.step(), 'downloading')
  const before = p.window.Date.now()
  let firedAt
  p.window.setTimeout(() => { firedAt = p.window.Date.now() }, 60_000)
  t.mock.timers.tick(60_000)
  assert.equal(firedAt, before + 60_000)
  assert.equal(p.step(), 'downloading')
  assert.equal(p.readStatus.mock.callCount(), 1)
  const old = Promise.withResolvers()
  const late = p.set(() => old.promise)
  await p.connect('disconnected')
  await p.set(live('health'))
  await p.connect('connected')
  old.resolve(live('checking'))
  await late
  assert.equal(p.step(), 'restarting')
})

test('only a fresh eligible saved check offers the update', async t => {
  const p = page(t, base)
  await tick()
  for (const status of [
    base, { ...offer(), startEnabled: undefined }, { ...offer(), supervisor: null },
    { ...offer(), available: false, reason: 'desktop-app' }, { ...offer(), startRefusal: 'check-stale' },
    { ...offer(), staleRun: live('healthy').run, check: null },
    { ...offer(), check: { ...offer().check, state: 'interrupted' } },
    offer(Date.now() + 60_000), offer(Date.now() - 10 * 60_000),
    { ...offer(), current: { live: { version: '3.162.0' } }, check: { ...offer().check, newer: false } },
    { ...live('healthy'), supervisor: null }, { ...live('health'), startEnabled: false },
    Object.assign(new Error('read-only'), { code: 'bot/read-only' }),
  ]) {
    await p.set(status)
    assert.equal(p.nod(), null)
    assert.equal(p.modal(), null)
  }
  const desktop = page(t, offer(), { desktop: true })
  await tick()
  assert.equal(desktop.readStatus.mock.callCount(), 0)
  assert.equal(desktop.nod(), null)
})

test('the classic Agent footer nod gets the round button and both palette fallbacks', async t => {
  const p = page(t, offer())
  p.document.querySelector('.lb-foot').outerHTML = '<div class="native_footArea"><div class="native_footerActions"><div></div></div></div>'
  await tick()
  const nod = p.nod()
  assert.ok(nod?.closest('.native_footerActions'))
  const light = p.window.getComputedStyle(nod)
  assert.equal(light.width, '36px')
  assert.equal(light.borderRadius, '50%')
  assert.ok(light.getPropertyValue('--bt-accent'))
  const lightBackground = light.getPropertyValue('--bt-main')
  p.document.body.dataset.dsDarkTheme = ''
  const dark = p.window.getComputedStyle(nod)
  assert.ok(dark.getPropertyValue('--bt-accent'))
  assert.notEqual(dark.getPropertyValue('--bt-main'), lightBackground)
})

test('the old query and fragment are ordinary URLs; a replaced footer keeps its siblings and one nod', async t => {
  for (const suffix of ['', '?mock-1540', '#mock-1540']) {
    const p = page(t, base, { url: 'https://automagik.test/' + suffix })
    await tick()
    assert.equal(p.nod(), null)
    assert.equal(p.modal(), null)
    await p.set(offer())
    const footer = p.document.createElement('div')
    footer.className = 'lb-foot'
    footer.innerHTML = '<button>Account</button><button>Toggle</button>'
    p.document.querySelector('.lb-foot').replaceWith(footer)
    await tick()
    assert.equal(footer.querySelectorAll('button').length, 3)
    p.nod().focus()
    p.nod().click()
    assert.equal(p.document.activeElement.textContent, 'Close')
    p.escape()
    assert.equal(p.document.activeElement, p.nod())
    p.dispose()
    assert.equal(footer.querySelectorAll('button').length, 2)
    assert.equal(p.subscribers.size, 0)
  }
})

test('an armed web update keeps the chat through reload and same-tab reconnection', () => {
  const dom = new JSDOM('', { url: 'https://automagik.test' })
  const store = dom.window.sessionStorage
  rememberOpen('first', store)
  assert.equal(takeReopen(store), null)
  armUpdateReopen('updating', store)
  rememberOpen('fallback', store)
  assert.equal(takeReopen(store), 'updating')
  assert.equal(takeReopen(store), null)
  armUpdateReopen('reconnecting', store)
  assert.equal(endUpdateReopen(true, store), 'reconnecting')
  armUpdateReopen('refused', store)
  assert.equal(endUpdateReopen(false, store), null)
  assert.equal(takeReopen(store), null)
  dom.window.close()
})

test('the cloud popover stays in view from the footer, rail and a short visual viewport', t => {
  const { updatePopoverPlacement } = page(t, base, { desktop: true })
  const viewport = { width: 500, height: 600, top: 0, bottom: 600 }
  const footer = updatePopoverPlacement({ left: 400, top: 546, bottom: 582 }, viewport)
  assert.deepEqual({ ...footer }, { left: 212, bottom: 60, maxHeight: 532, maxWidth: 484 })
  const rail = updatePopoverPlacement({ left: 0, top: 20, bottom: 56 }, viewport)
  assert.deepEqual({ ...rail }, { left: 8, top: 62, maxHeight: 530, maxWidth: 484 })
  const drawer = updatePopoverPlacement({ left: 100, top: 221, bottom: 257 }, {
    width: 236, height: 560, left: 15, top: 120, bottom: 260,
  })
  assert.deepEqual({ ...drawer }, { left: 23, bottom: 345, maxHeight: 87, maxWidth: 220 })
})

test('self-update Chrome renders the branded states and keeps recovery reachable', async t => {
  if (!process.env.CHROME_BIN) { t.skip('CHROME_BIN is unset'); return }
  const guard = await browserGuard()
  assert.ok(!guard.skip, guard.skip)
  const shots = process.env.SELF_UPDATE_SHOTS
  if (shots) await mkdir(shots, { recursive: true })

  const art = new URL('../../../docs/brand/logo/lockups/', import.meta.url)
  const [ink, cream] = await Promise.all(['ink', 'cream'].map(tone =>
    readFile(new URL('automagik-lockup-three-colours-' + tone + '-header.svg', art))))
  const browser = await guard.chromium.launch({ executablePath: guard.executablePath, headless: true })
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const errors = []
  context.on('weberror', error => errors.push(error.error().message))
  await context.route('**/*', route => {
    const url = route.request().url()
    if (url === 'https://automagik.test/') {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><style>body{--bt-main:#fcfcfc;--st-paper:#fcfcfc;--bt-ink:#141414}</style><div class="lb-foot"><button>Account</button></div>',
      })
    }
    if (url.split('#')[0] === guideUrl.split('#')[0]) return route.fulfill({ body: 'Recovery guide fixture' })
    return route.abort()
  })
  const tab = await context.newPage()
  tab.setDefaultTimeout(5000)
  const mount = async (initial, dictionary) => {
    await tab.goto('https://automagik.test/')
    await tab.evaluate(() => {
      window.module = { exports: {} }
      window.exports = window.module.exports
      const react = { Component: class {}, createContext: value => ({ value }), createElement() {} }
      window.require = name => name === 'react' ? react : {}
      document.querySelector('.lb-foot button').focus()
    })
    await tab.addScriptTag({ content: outputFiles[0].text })
    await tab.evaluate(({ initial, dictionary }) => {
      const { installSelfUpdate, installLocale } = window.module.exports
      if (dictionary) installLocale({
        register: () => () => {},
        getLocale: () => ({ active: 'pt-BR' }),
        bind: () => (key, values) => (dictionary[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => values?.[name] ?? match),
      })
      let status = initial
      let connection = 'connected'
      let connectionChanged
      const control = installSelfUpdate({
        readStatus: async () => status,
        startUpdate: async () => ({ started: false, reason: 'team-home-custom' }),
        connection: {
          getSnapshot: () => connection,
          subscribe(callback) { connectionChanged = callback; return () => {} },
        },
      })
      window.updateFixture = {
        setStatus(next) { status = next; return control.refresh({ force: true }) },
        setConnection(next) { connection = next; connectionChanged() },
      }
    }, { initial, dictionary })
  }
  const setStatus = status => tab.evaluate(status => window.updateFixture.setStatus(status), status)
  const setConnection = state => tab.evaluate(state => window.updateFixture.setConnection(state), state)
  const modal = tab.locator('.su-modal')
  const body = tab.locator('.su-body')
  const close = tab.locator('.su-close')
  const guide = tab.getByRole('link', { name: 'In-app update recovery guide' })
  const theme = async dark => {
    await tab.emulateMedia({ colorScheme: dark ? 'light' : 'dark', reducedMotion: 'reduce' })
    await tab.evaluate(dark => document.body.toggleAttribute('data-ds-dark-theme', dark), dark)
  }
  const inspect = async dark => {
    const logo = tab.getByRole('img', { name: 'Automagik', exact: true })
    assert.equal(await logo.count(), 1)
    const artwork = await logo.evaluate(async img => {
      await img.decode()
      await document.fonts.ready
      return { src: img.src, width: img.width, height: img.height }
    })
    assert.match(artwork.src, /^data:image\/svg\+xml;base64,/)
    assert.deepEqual(Buffer.from(artwork.src.split(',')[1], 'base64'), dark ? cream : ink)
    assert.equal(artwork.height, 36)
    assert.equal(artwork.width, Math.round(36 * 1632.34 / 264))
    const measured = await modal.evaluate(box => {
      const layer = box.parentElement
      const { x, y, width, height } = box.getBoundingClientRect()
      const paint = getComputedStyle(box)
      const ground = getComputedStyle(layer)
      const wash = getComputedStyle(layer, '::before')
      const scroller = box.querySelector('.su-body')
      return {
        xGap: Math.abs((innerWidth - width) / 2 - x),
        yGap: Math.abs((innerHeight - height) / 2 - y),
        fits: y >= 0 && y + height <= innerHeight && width <= 660,
        overflow: [document.documentElement, layer, box, scroller].map(node => node.scrollWidth - node.clientWidth),
        paper: paint.backgroundColor, ink: paint.color, page: ground.backgroundColor, scheme: ground.colorScheme,
        wash: [wash.zIndex, wash.pointerEvents, wash.maskImage !== 'none'],
      }
    })
    assert.ok(measured.fits)
    assert.ok(measured.xGap < 1 && measured.yGap < 1)
    assert.deepEqual(measured.overflow, [0, 0, 0, 0])
    assert.deepEqual(measured.wash, ['-1', 'none', true])
    assert.equal(measured.paper, dark ? 'rgb(43, 36, 49)' : 'rgb(255, 253, 249)')
    assert.equal(measured.ink, dark ? 'rgb(243, 233, 221)' : 'rgb(60, 48, 73)')
    assert.equal(measured.page, dark ? 'rgb(30, 25, 35)' : 'rgb(246, 238, 226)')
    assert.equal(measured.scheme, dark ? 'dark' : 'light')
  }
  const capture = async name => {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await tab.setViewportSize({ width, height })
      for (const dark of [false, true]) {
        await theme(dark)
        await inspect(dark)
        if (shots) await tab.screenshot({ path: join(shots, [name, width, dark ? 'dark' : 'light'].join('-') + '.png') })
      }
    }
  }

  await mount(live('switching'))
  await tab.getByRole('dialog', { name: 'Updating Automagik' }).waitFor()
  const dialogNode = await modal.elementHandle()
  const mark = tab.locator('.su-step[aria-current=step] .su-mark')
  const animation = node => node.evaluate(el => getComputedStyle(el).animationName)
  assert.equal(await animation(modal), 'su-pop')
  assert.equal(await animation(mark), 'su-mark')
  await theme(false)
  assert.equal(await animation(tab.locator('.su-layer')), 'none')
  assert.equal(await animation(modal), 'none')
  assert.equal(await animation(mark), 'none')
  assert.equal(await close.evaluate(el => getComputedStyle(el).transitionDuration), '0s')
  const fonts = await tab.evaluate(async () => {
    const faces = await Promise.all(['536 34px Fredoka', '469 18px Fredoka', '402 16px Fredoka', '400 14px "DM Sans"']
      .map(font => document.fonts.load(font)))
    return faces.map(entries => entries.map(face => face.status))
  })
  assert.deepEqual(fonts, [['loaded'], ['loaded'], ['loaded'], ['loaded']])
  assert.equal(await modal.locator('h2').evaluate(el => getComputedStyle(el).fontWeight), '536')
  assert.equal(await close.evaluate(el => getComputedStyle(el).fontWeight), '469')
  assert.equal(await tab.locator('.su-step').first().evaluate(el => getComputedStyle(el).fontWeight), '402')
  assert.equal(await tab.locator('.su-detail').evaluate(el => getComputedStyle(el).fontWeight), '400')
  await capture('progress')
  await tab.setViewportSize({ width: 320, height: 568 })
  await inspect(true)
  assert.ok(await close.evaluate(el => el.getBoundingClientRect().top - el.previousElementSibling.getBoundingClientRect().bottom >= 18))
  if (shots) await tab.screenshot({ path: join(shots, 'progress-320-dark.png') })

  await setConnection('disconnected')
  await tab.getByText('The update status is unconfirmed.').waitFor()
  assert.equal(await tab.locator('.su-step[aria-current=step]').getAttribute('data-step'), 'restarting')
  await capture('offline')

  await setStatus(live('rollingBack', { rollback: rollbackDetails }))
  await setConnection('connected')
  await tab.getByRole('heading', { name: /going back to the previous version/ }).waitFor()
  assert.equal(await guide.count(), 1)
  await capture('rolling-back')

  await setStatus(live('rolledBack', { rollback: rollbackDetails }))
  await tab.getByRole('heading', { name: 'Back to the previous version' }).waitFor()
  assert.equal(await guide.count(), 1)
  await capture('rolled-back')

  const manual = live('manualRecovery', { runId: 'manual-chrome', reason: 'rollback-failed', rollback: manualDetails })
  await setStatus(manual)
  await tab.getByRole('heading', { name: 'Manual recovery required' }).waitFor()
  assert.equal(await modal.evaluate((box, initial) => box === initial, dialogNode), true)
  await capture('manual-recovery')
  assert.equal(await guide.getAttribute('href'), guideUrl)
  assert.equal(await guide.getAttribute('target'), '_blank')
  assert.equal(await guide.getAttribute('rel'), 'noopener noreferrer')
  assert.equal(await guide.evaluate(el => el.getBoundingClientRect().height >= 44), true)
  assert.equal(await close.evaluate(el => document.activeElement === el && el.offsetHeight >= 44), true)
  await tab.keyboard.press('Shift+Tab')
  assert.equal(await guide.evaluate(el => document.activeElement === el), true)
  await tab.keyboard.press('Tab')
  assert.equal(await close.evaluate(el => document.activeElement === el), true)
  assert.deepEqual(await close.evaluate(el => {
    const css = getComputedStyle(el)
    return [css.outlineWidth, css.outlineOffset, css.outlineColor]
  }), ['3px', '3px', 'rgb(242, 166, 220)'])
  await close.hover()
  await tab.mouse.down()
  assert.deepEqual(await close.evaluate(el => [el.matches(':active'), getComputedStyle(el).transform]), [true, 'none'])
  await tab.mouse.move(0, 0)
  await tab.mouse.up()
  await tab.keyboard.press('Tab')
  const [popup] = await Promise.all([tab.waitForEvent('popup'), tab.keyboard.press('Enter')])
  await popup.waitForLoadState()
  assert.equal(popup.url(), guideUrl)
  assert.equal(await popup.evaluate(() => window.opener), null)
  await popup.close()
  await tab.keyboard.press('Escape')
  assert.equal(await modal.count(), 0)
  assert.equal(await tab.getByRole('button', { name: 'Account' }).evaluate(el => document.activeElement === el), true)

  const dictionary = JSON.parse(await readFile(new URL('../../locale-pt-br-dsh/src/client/locales/pt-BR/omni-ui.json', import.meta.url)))
  const portuguese = live('manualRecovery', { ...manual.run, runId: 'manual-portuguese' })
  await tab.setViewportSize({ width: 320, height: 568 })
  await mount(portuguese, dictionary)
  await theme(false)
  await tab.getByRole('dialog', { name: dictionary['Update Automagik'] }).waitFor()
  await tab.getByRole('heading', { name: dictionary['Manual recovery required'] }).waitFor()
  await tab.getByRole('link', { name: dictionary['In-app update recovery guide'] }).waitFor()
  await inspect(false)
  if (shots) await tab.screenshot({ path: join(shots, 'manual-recovery-320-pt-br-light.png') })
  const lastFact = tab.locator('.su-facts p').last()
  const finalMessage = 'The supervisor did not record whether a copy of the trial team data was kept.'
  assert.equal(await lastFact.textContent(), dictionary[finalMessage])
  const scroll = await body.evaluate(el => {
    el.scrollTop = el.scrollHeight
    return el.scrollTop
  })
  assert.ok(scroll > 0)
  await setStatus({ ...portuguese, run: { ...portuguese.run, updatedAt: new Date().toISOString() } })
  assert.equal(await body.evaluate(el => el.scrollTop), scroll)
  assert.equal(await lastFact.evaluate(el => {
    const bounds = el.getBoundingClientRect()
    const viewport = el.closest('.su-body').getBoundingClientRect()
    return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
  }), true)
  if (shots) await tab.screenshot({ path: join(shots, 'manual-recovery-320-pt-br-scrolled.png') })
  assert.deepEqual(errors, [])
})
