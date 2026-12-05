import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createServerUpdates } from '../src/client/server-updates.js'

const bundle = await build({
  stdin: { contents: "export { AboutPage } from './about.js'; export { useDesktopVersions } from './desktop-update.js'", resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)) },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
function fixture({ bridge = {}, force, versions = { app: '3.22.0', plugins: [], updates: true }, update, state, server = false } = {}) {
  const states = [state ?? { phase: 'idle', force }, versions], refs = [], effects = []
  let cursor = 0, refCursor = 0
  const sandbox = { module: { exports: {} }, document: undefined, window: undefined, Date, Math, JSON, Intl, setTimeout, clearTimeout, URL,
    ...(server ? {} : { omniDesktop: { updates: bridge } }),
    require(name) {
      if (name === 'react') return {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], next => { states[index] = next }] },
        useEffect: (fn, deps) => effects.push({ fn, deps }),
        useRef(initial) { const index = refCursor++; return refs[index] ??= { current: initial } },
        useLayoutEffect() {}, useMemo: fn => fn(), useCallback: fn => fn, useSyncExternalStore() {},
        Fragment: 'fragment', forwardRef: fn => fn, memo: fn => fn, createContext: () => ({}), useContext() {},
      }
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw Error(name)
    },
  }
  sandbox.exports = sandbox.module.exports
  sandbox.globalThis = sandbox
  runInNewContext(bundle.outputFiles[0].text, sandbox)
  const draw = () => {
    cursor = 0; refCursor = 0; effects.length = 0
    const tree = sandbox.module.exports.AboutPage({ useUpdate: () => update ?? {},
      actions: { repoStars: async () => null, ...(server ? { serverUpdates: () => bridge } : {}) },
      run: async () => true, Section: 'section', Row: 'row' })
    const rows = []
    const walk = node => {
      if (Array.isArray(node)) return node.forEach(walk)
      if (!node || typeof node !== 'object') return
      if (node.type === 'row') rows.push(node)
      walk(node.children)
    }
    walk(tree)
    return rows
  }
  return { draw, states, effects, sandbox, versions: () => { cursor = 0; effects.length = 0; return sandbox.module.exports.useDesktopVersions(states[1]) } }
}
const row = (h, label = 'Force update') => h.draw().find(node => node.props.label === label)
const buttons = node => node.children.filter(child => child?.type === 'button')
const label = node => node.children.join('')
const tick = () => new Promise(resolve => setImmediate(resolve))

const webInfo = { app: '3.187.2', revision: 'a'.repeat(40), dsh: '0.2.2-rc.5', am: '3.187.1', herdrCore: '1.2.3',
  image: { state: 'newer', latest: '3.187.3' }, update: { auto: false },
  plugins: [{ name: '@automagik/bots-dsh', version: '3.187.2' }, { name: '@automagik/multiuser-dsh', version: '3.187.2' }] }

test('server About confirms once and Force checks freshly before starting a reinstall', async () => {
  const events = [], pending = []
  let checked = false, started = false, restarting = false, updateTask
  const bridge = createServerUpdates({ updates: 'owner', rollback: true, storage: null,
    timers: { setTimeout: fn => { pending.push(fn) }, clearTimeout() {} },
    async call(name, body) {
      events.push([name, body])
      if (name === 'app-versions') return webInfo
      if (name === 'self-update-status') {
        const run = started ? { requestId: 'request-test', phase: restarting ? 'healthy' : 'restarting' } : null
        if (started) restarting = true
        return { available: true, startEnabled: true, rollback: true, reinstall: true, run, forceRefusal: checked ? null : 'check-stale' }
      }
      if (name === 'self-update-check') {
        checked = true
        return { state: 'available', runId: 'new-check', reinstall: true }
      }
      if (name === 'self-update-start') {
        started = true
        return { started: true, requestId: 'request-test' }
      }
      assert.fail(name)
    },
  })
  const phases = []
  const off = bridge.subscribe(state => { if (state.force?.phase !== phases.at(-1)) phases.push(state.force?.phase) })
  const actualForce = bridge.force
  bridge.force = () => (updateTask = actualForce())
  const h = fixture({ server: true, bridge, update: { server: { updates: 'owner', force: true }, hostAnswered: true } })
  buttons(row(h))[0].props.onClick()
  assert.deepEqual(events, [])
  assert.deepEqual(buttons(row(h)).map(label), ['Stop and update', 'Cancel'])
  buttons(row(h))[0].props.onClick()
  await tick()
  assert.deepEqual(events.slice(0, 4), [
    ['self-update-status', undefined], ['self-update-check', { reinstall: true }], ['self-update-status', undefined],
    ['self-update-start', { force: true, runId: 'new-check', reinstall: true }],
  ])
  assert.deepEqual(phases, ['stopping', 'checking', 'installing', 'restarting'])
  pending.at(-1)()
  await updateTask
  assert.equal(phases.at(-1), 'done')
  off()
})

test('server About keeps admins and the disabled operator setting free of update controls on first render', async () => {
  for (const updates of ['off', 'none']) {
    const bridge = createServerUpdates({ updates, call: async name => { assert.equal(name, 'app-versions'); return webInfo } })
    const update = { available: true, current: '3.187.2', hostAnswered: true, server: { updates },
      dsh: { current: '0.2.1', verified: '0.2.2', available: true } }
    const h = fixture({ server: true, bridge, update, versions: null })
    assert.deepEqual(buttons(row(h, 'Automagik')), [])
    assert.equal(row(h), undefined)
    const loaded = fixture({ server: true, bridge, update, versions: await bridge.versions() })
    assert.equal(row(loaded, 'DeepSeek Harness').props.hint, 'Version 0.2.2-rc.5')
    assert.equal(row(loaded, 'Server image').props.hint, 'Version 3.187.2 · aaaaaaaaaaaa')
    assert.equal(row(loaded, 'multiuser-dsh').props.hint, 'Version 3.187.2')
    assert.equal(row(loaded, 'am').props.hint, 'Version 3.187.1')
    assert.equal(row(loaded, 'herdr-core').props.hint, 'Version 1.2.3')
    assert.equal(loaded.draw().filter(item => buttons(item).length).length, 1, 'only the report action')
  }
})

test('server About separates the image link, plugin install, and automatic switch', async () => {
  const changes = [{ name: '@automagik/bots-dsh', from: '3.187.2', to: '3.187.3' }]
  const events = []
  let started = false, auto = false
  const bridge = createServerUpdates({ updates: 'owner', rollback: true, storage: null, open: url => events.push(url),
    async call(name, body) {
      events.push(name)
      if (name === 'app-versions') return { ...webInfo, update: { auto } }
      if (name === 'self-update-status') return { check: { newer: true, plugins: changes },
        run: started ? { requestId: 'request-test', phase: 'healthy' } : null }
      if (name === 'self-update-check') return { state: 'available' }
      if (name === 'self-update-start') { assert.equal(body, undefined); started = true; return { started: true, requestId: 'request-test' } }
      if (name === 'self-update-auto') { auto = body.auto; return { auto } }
      assert.fail(name)
    },
  })
  const h = fixture({ server: true, bridge, update: { server: { updates: 'owner', force: true } },
    state: await bridge.status(), versions: await bridge.versions() })
  assert.equal(label(buttons(row(h, 'Automagik'))[0]), 'Automagik 3.187.3 is out')
  buttons(row(h, 'Automagik'))[0].props.onClick()
  assert.equal(events.at(-1), 'https://github.com/automagik-si/automagik/releases/tag/v3.187.3')
  assert.equal(label(buttons(row(h, 'Bot team'))[0]), 'Update now')
  buttons(row(h, 'Bot team'))[0].props.onClick()
  await tick()
  assert.ok(events.includes('self-update-start'))
  const toggle = row(h, 'Apply plugin updates automatically').children[0]
  toggle.props.onChange(true)
  await tick()
  assert.equal(auto, true)
  const limited = createServerUpdates({ updates: 'owner', rollback: false, call: async () => ({
    available: true, startEnabled: true, run: null, forceRefusal: 'rollback-missing',
  }) })
  assert.equal(limited.setAutoApply, undefined)
  await limited.force()
  assert.equal((await limited.status()).force.params.reason, 'rollback-missing')
})

test('Force waits for a competing check and works when local storage is blocked', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('storage disabled') } })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  })
  let checks = 0
  const bridge = createServerUpdates({ updates: 'owner', rollback: true,
    timers: { setTimeout: queueMicrotask },
    async call(name) {
      if (name === 'self-update-status') return { available: true, startEnabled: true, rollback: true, run: null, forceRefusal: 'check-stale' }
      if (name === 'app-versions') return webInfo
      assert.equal(name, 'self-update-check')
      return ++checks === 1 ? { state: 'checking' } : { state: 'current' }
    },
  })
  await bridge.force()
  assert.equal(checks, 2)
  assert.deepEqual((await bridge.status()).force, { phase: 'done', code: 'up-to-date' })
})

test('Force requires its own bridge method and enabled updates; open is never its fallback', () => {
  assert.equal(row(fixture({ bridge: { open() {} } })), undefined)
  assert.equal(row(fixture({ bridge: { force() {} }, versions: { updates: false } })), undefined)
  const h = fixture({ bridge: { force() {} } })
  const rows = h.draw()
  assert.equal(rows.at(-1).props.label, 'Report a problem')
  assert.equal(row(h).props.hint, 'Stops running conversations and sign-ins, installs every available update and restarts.')
})

test('one inline confirmation, Cancel, then Stop and update invokes force only once', async () => {
  let called = 0
  const h = fixture({ bridge: { force: async () => { called++ }, open: () => assert.fail('open') } })
  buttons(row(h))[0].props.onClick()
  const confirm = row(h)
  assert.equal(confirm.props.hint, 'Running conversations, tasks and Bot sign-ins stop now. Bots that were signing in ask you to sign in again.')
  assert.deepEqual(buttons(confirm).map(label), ['Stop and update', 'Cancel'])
  buttons(confirm)[1].props.onClick()
  assert.equal(label(buttons(row(h))[0]), 'Force update')
  buttons(row(h))[0].props.onClick()
  const stop = buttons(row(h))[0]
  stop.props.onClick(); stop.props.onClick()
  assert.equal(buttons(row(h))[0].props.disabled, true)
  await tick()
  assert.equal(called, 1)
})

test('each force phase disables the action and each final code has its sentence', () => {
  for (const [phase, text] of [
    ['stopping', 'Stopping conversations…'], ['checking', 'Checking for updates…'],
    ['downloading', 'Downloading the Automagik update…'], ['installing', 'Installing…'], ['restarting', 'Restarting…'],
  ]) {
    const node = row(fixture({ bridge: { force() {} }, force: { phase } }))
    assert.equal(node.props.hint, text)
    assert.equal(buttons(node)[0].props.disabled, true)
  }
  for (const [code, text] of [
    ['up-to-date', 'Everything is up to date.'], ['updated', 'Updated.'],
    ['plugins-rolled-back', 'The plugins did not start, so the previous ones are back.'],
    ['app-download-failed', 'The Automagik update could not be downloaded. Try again.'],
    ['app-manual', "This copy updates through your system's package manager."],
    ['restart-failed', 'The restart did not finish. Try again.'],
  ]) {
    const node = row(fixture({ bridge: { force() {} }, force: { phase: code.endsWith('failed') ? 'failed' : 'done', code } }))
    assert.equal(node.props.hint, text)
    assert.equal(buttons(node)[0].props.disabled, false)
  }
})

test('plugin decisions explain the block without guessing whether a new app is published', () => {
  const params = { version: '3.23.1', line: '3.23', base: '3.23.0', app: '3.22.0' }
  for (const [code, latest, text] of [
    ['app-line', true, 'Plugins 3.23.1 need Automagik 3.23; this app is 3.22.0. Update Automagik first.'],
    ['app-line', false, 'Plugins 3.23.1 need Automagik 3.23; this app is 3.22.0. Update Automagik first.'],
    ['app-minimum', false, 'Plugins 3.23.1 need Automagik 3.23.0 or newer; this app is 3.22.0.'],
    ['trial-failed', false, 'Plugins 3.23.1 did not start here before, so the current ones are kept.'],
    ['dsh-range', false, 'Plugins 3.23.1 need a different DeepSeek Harness version.'],
    ['older-sequence', false, 'The published plugin update was not accepted.'],
    ['invalid-lane', false, 'The published plugin update was not accepted.'],
    ['check-failed', false, 'Plugin updates could not be checked. Try again.'],
  ]) assert.equal(row(fixture({ versions: { reason: { code, params }, appUpdate: { latest } } }), 'Plugin updates').props.hint, text)
  assert.equal(row(fixture({ versions: { reason: { code: 'up-to-date' } } }), 'Plugin updates'), undefined)
})

test('plugin versions show newer available versions, including prereleases, without replacing installed ones', () => {
  for (const [current, latest, available] of [['3.22.0', '3.23.0', true], ['3.23.0', '3.22.0', false], ['3.23.0', '3.23.0', false], ['3.23.0-rc.2', '3.23.0-rc.10', true], ['3.23.0-rc.2', '3.23.0', true]]) {
    const versions = { plugins: [{ name: '@automagik/bots-dsh', version: current }], latest: { '@automagik/bots-dsh': latest } }
    assert.equal(row(fixture({ versions }), 'Bot team').props.hint, `Version ${current}${available ? ` · ${latest} available` : ''}`)
  }
})

test('versions refresh on presentation changes and ignore late answers from the previous effect', async () => {
  const requests = []
  const h = fixture({ bridge: { versions: () => new Promise(resolve => requests.push(resolve)) } })
  h.versions()
  const first = h.effects[0]
  const off = first.fn()
  h.states[1] = { phase: 'done' }
  h.versions()
  const next = h.effects[0]
  assert.notEqual(first.deps[1], next.deps[1])
  off()
  next.fn()
  requests[1]({ app: '3.23.0' })
  await tick()
  requests[0]({ app: '3.22.0' })
  await tick()
  assert.equal(h.states[0].app, '3.23.0')
})

test('failed Force outcomes retain the lane explanation, even before versions refresh', () => {
  const params = { version: '3.23.1', line: '3.23', base: '3.23.0', app: '3.22.0' }
  for (const [code, text] of [
    ['check-failed', 'Plugin updates could not be checked. Try again.'],
    ['not-checked', 'Plugin updates could not be checked. Try again.'],
    ['app-line', 'Plugins 3.23.1 need Automagik 3.23; this app is 3.22.0. Update Automagik first.'],
    ['app-minimum', 'Plugins 3.23.1 need Automagik 3.23.0 or newer; this app is 3.22.0.'],
    ['trial-failed', 'Plugins 3.23.1 did not start here before, so the current ones are kept.'],
    ['dsh-range', 'Plugins 3.23.1 need a different DeepSeek Harness version.'],
    ['older-sequence', 'The published plugin update was not accepted.'],
    ['invalid-lane', 'The published plugin update was not accepted.'],
  ]) {
    const force = { phase: 'failed', code, params }
    const h = fixture({ bridge: { force() {} }, force })
    assert.equal(row(h).props.hint, text)
    assert.equal(buttons(row(h))[0].props.disabled, false)
    const withVersions = fixture({ bridge: { force() {} }, force,
      versions: { reason: { code, params }, appUpdate: { latest: true } } })
    assert.equal(row(withVersions).props.hint, row(withVersions, 'Plugin updates').props.hint)
    assert.doesNotMatch(row(withVersions).props.hint, /[Ee]verything.*up to date|no .*build.*published/)
  }
})

test('app-line explanations use actual versions regardless of the bounded app-check result', () => {
  for (const params of [
    { version: '3.23.1', line: '3.23', app: '3.22.0' },
    { version: '4.7.3', line: '4.7', app: '4.6.2' },
  ]) {
    for (const latest of [true, false, undefined]) {
      const h = fixture({ versions: { reason: { code: 'app-line', params }, appUpdate: { latest } } })
      assert.equal(row(h, 'Plugin updates').props.hint,
        `Plugins ${params.version} need Automagik ${params.line}; this app is ${params.app}. Update Automagik first.`)
    }
  }
})

test('an app download failure makes no claim about whether plugins updated', () => {
  for (const code of ['check-failed', 'app-line', 'up-to-date']) {
    const h = fixture({ bridge: { force() {} }, force: { phase: 'done', code: 'app-download-failed' },
      versions: { reason: { code, params: { version: '3.23.1', line: '3.23', app: '3.22.0' } } } })
    assert.equal(row(h).props.hint, 'The Automagik update could not be downloaded. Try again.')
    assert.doesNotMatch(row(h).props.hint, /up to date|plugins were updated/)
  }
})
