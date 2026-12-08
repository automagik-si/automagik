// Signing in to Automagik Alex (host/alex-login.js, client/alex-card.js): with @automagik/alex-dsh
// loaded and no key, a Bot shows the "Sign in with Automagik ID" card (connect_alex), and Settings ›
// Models carries the same card. The card's owner endpoints run alex-dsh's device login host-side:
// the host calls startDeviceLogin, hands the page only the verification link and the user code, and
// completeDeviceLogin polls and saves the key itself. Pasting an API key is the card's second path.
// The device code and the key stay in the host: never in a view, a tool result or a log. These tests
// use a stand-in `alex` service: no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { apply } from '../index.js'
import { TEAM_TOOLS } from '../src/host/constants.js'
import { TEAM_LOOKUPS } from '../src/host/approvals.js'
import { OPEN_TEAM_TOOLS } from '../src/host/review-guard.js'
import { fakeContext } from './fake-ctx.js'

const DEVICE_CODE = 'synthetic-device-code-for-tests'
const API_KEY = 'synthetic-alex-key-for-tests'
const USER_CODE = 'WXYZ-1234'
const COMPLETE = 'https://id.automagik.si/device?user_code=WXYZ-1234'

const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Omni', role: 'Main', lab: 'deepseek', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}

// A stand-in for alex-dsh's `alex` service: the same calls, a credential store in memory.
function fakeAlex({ outcome = 'approved', connected = false } = {}) {
  const credentials = new Map(connected ? [['AUTOMAGIK_LLM_API_KEY', API_KEY]] : [])
  const calls = { start: 0, complete: [], key: 0 }
  let release
  const gate = new Promise(resolve => { release = resolve })
  return {
    providerId: 'alex',
    apiKeyEnv: 'AUTOMAGIK_LLM_API_KEY',
    credentials,
    calls,
    approve: () => release(),
    async status() {
      const keyConfigured = credentials.has('AUTOMAGIK_LLM_API_KEY')
      return { available: true, configured: keyConfigured, routeRegistered: keyConfigured, keyConfigured, keyWritable: true, providerId: 'alex', apiKeyEnv: 'AUTOMAGIK_LLM_API_KEY', modelCount: keyConfigured ? 12 : 0 }
    },
    async startDeviceLogin() {
      calls.start += 1
      return { deviceCode: DEVICE_CODE, userCode: USER_CODE, verificationUri: 'https://id.automagik.si/device', verificationUriComplete: COMPLETE, intervalSec: 2, expiresInSec: 600, expiresAt: Date.now() + 600_000 }
    },
    async completeDeviceLogin({ deviceCode, intervalSec, expiresInSec, signal }) {
      calls.complete.push({ deviceCode, intervalSec, expiresInSec })
      await Promise.race([gate, new Promise((_, reject) => signal?.addEventListener('abort', () => reject(Object.assign(new Error('Automagik ID login was cancelled'), { code: 'alex/device-cancelled' })), { once: true }))])
      if (outcome === 'expired') throw Object.assign(new Error('Automagik ID login code expired. Start a new login.'), { code: 'alex/device-expired' })
      if (outcome === 'denied') throw Object.assign(new Error('Automagik ID login was denied.'), { code: 'alex/device-denied' })
      if (outcome === 'leaky') throw Object.assign(new Error(`gateway said ${DEVICE_CODE} / ${API_KEY}`), { code: 'alex/device-poll-failed' })
      credentials.set('AUTOMAGIK_LLM_API_KEY', API_KEY)
      return { connected: true, providerId: 'alex', models: [], profile: { name: 'Ada', picture: null } }
    },
    async connectApiKey(apiKey) {
      calls.key += 1
      if (apiKey === 'bad') throw Object.assign(new Error(`Invalid Automagik Alex API key: ${apiKey}`), { code: 'alex/invalid-key' })
      credentials.set('AUTOMAGIK_LLM_API_KEY', apiKey)
      return { connected: true, providerId: 'alex' }
    },
  }
}

function startTeam(t, services = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-alex-login-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const logged = []
  const routes = new Map()
  const ctx = fakeContext({ services: { shellEnv: { register: () => () => {} }, ...services } })
  const record = (...args) => logged.push(args.map(value => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value))).join(' '))
  ctx.logger = { warn: record, info: record, error: record, debug: record }
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup() {} } }) }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm.stream = () => (async function* () {})()
  ctx.connection.fetch.register = route => { routes.set(route.path, route); return () => routes.delete(route.path) }
  apply(ctx, { home })
  // What the page sees: the owner route's JSON answer.
  const post = async (endpoint, payload = {}) => {
    const route = routes.get('/api/omni-ui')
    const response = await route.fetch(new Request('http://localhost/api/omni-ui', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return { text: await response.clone().text(), body: await response.json(), headers: response.headers }
  }
  return { rt: ctx.provided.get('omniTeam'), logged, post }
}

// The attempt runs in the host; a test lets its promise chain settle instead of waiting on a clock.
async function settle(read, attemptId) {
  let view = await read({ attemptId })
  for (let turn = 0; turn < 50 && view.state === 'waiting'; turn += 1) {
    await new Promise(resolve => setImmediate(resolve))
    view = await read({ attemptId })
  }
  return view
}

const leaks = text => text.includes(DEVICE_CODE) || text.includes(API_KEY)

test('connect_alex is a team tool that needs no approval and stays open under the review guard', () => {
  assert.ok(TEAM_TOOLS.includes('connect_alex'))
  assert.ok(TEAM_LOOKUPS.has('connect_alex'), 'it changes nothing, so the person is not asked about it')
  assert.ok(OPEN_TEAM_TOOLS.includes('connect_alex'))
})

test('with alex-dsh loaded and no key, the chat signs in with Automagik ID into the credentials', async (t) => {
  const alex = fakeAlex()
  const { rt, logged } = startTeam(t, { alex })
  const tool = rt.teamTools.find(d => d.name === 'connect_alex')
  assert.ok(tool, 'a connect_alex team tool shows the sign-in card')
  assert.doesNotMatch(JSON.stringify(tool.parameters ?? tool.schema ?? {}), /key|token|code|secret/i, 'the call carries no credential')
  const shown = await tool.execute({ api_key: API_KEY }, { agent: { id: 'm1' }, callId: 'call-1' })
  assert.match(shown, /^Showing the Sign in with Automagik ID card\b/)
  assert.ok(!leaks(shown))

  const actions = rt.alexLoginActions
  assert.equal(typeof actions?.['alex-login-start'], 'function', 'an entry point starts the device login')
  const before = await actions['alex-login-status']({})
  assert.equal(before.available, true)
  assert.equal(before.connected, false)

  const started = await actions['alex-login-start']({})
  assert.equal(alex.calls.start, 1)
  assert.equal(started.state, 'waiting')
  assert.equal(started.userCode, USER_CODE)
  assert.equal(started.verificationUri, COMPLETE, 'the link is verification_uri_complete')
  assert.ok(!leaks(JSON.stringify(started)), 'the device code never reaches the client')
  assert.deepEqual(alex.calls.complete, [{ deviceCode: DEVICE_CODE, intervalSec: 2, expiresInSec: 600 }], 'completed host-side with the start answer')

  alex.approve()
  const done = await settle(actions['alex-login-status'], started.attemptId)
  assert.equal(done.state, 'connected')
  assert.equal(done.connected, true)
  assert.equal(alex.credentials.get('AUTOMAGIK_LLM_API_KEY'), API_KEY, 'the key is in the credentials')
  assert.ok(!leaks(JSON.stringify(done)))
  assert.ok(!logged.some(leaks), 'nothing about the code or the key is logged')

  // Connected: the tool says so instead of showing the card again.
  assert.match(await tool.execute({}, { agent: { id: 'm1' }, callId: 'call-2' }), /already connected/)
})

test('the page reaches the login through the owner route, and its answers carry only link, code and state', async (t) => {
  const alex = fakeAlex()
  const { post, logged } = startTeam(t, { alex })
  const status = await post('alex-login-status')
  assert.equal(status.body.ok, true, status.text)
  assert.equal(status.body.value.available, true)
  const started = await post('alex-login-start')
  assert.equal(started.body.ok, true, started.text)
  assert.equal(started.headers.get('cache-control'), 'no-store')
  assert.deepEqual(Object.keys(started.body.value).sort(), ['attemptId', 'available', 'connected', 'expiresAt', 'state', 'userCode', 'verificationUri'])
  assert.ok(!leaks(started.text))
  alex.approve()
  let view = started.body.value
  for (let turn = 0; turn < 50 && view.state === 'waiting'; turn += 1) {
    await new Promise(resolve => setImmediate(resolve))
    view = (await post('alex-login-status', { attemptId: view.attemptId })).body.value
  }
  assert.equal(view.state, 'connected')
  const keyed = await post('alex-login-key', { apiKey: API_KEY })
  assert.equal(keyed.body.ok, true, keyed.text)
  assert.ok(!leaks(keyed.text))
  const refused = await post('alex-login-key', { apiKey: 'bad' })
  assert.equal(refused.body.ok, false)
  assert.doesNotMatch(refused.text, /"bad"|: bad/)
  assert.ok(!logged.some(leaks))
})

test('a failure whose text names the code or the key reaches the page without them', async (t) => {
  const alex = fakeAlex({ outcome: 'leaky' })
  const { rt, logged } = startTeam(t, { alex })
  const started = await rt.alexLoginActions['alex-login-start']({})
  alex.approve()
  const view = await settle(rt.alexLoginActions['alex-login-status'], started.attemptId)
  assert.equal(view.state, 'failed')
  assert.ok(typeof view.error === 'string' && view.error.length > 0)
  assert.ok(!leaks(JSON.stringify(view)))
  assert.ok(!logged.some(leaks))
})

test('an expired code asks to start again, and a new start works', async (t) => {
  const alex = fakeAlex({ outcome: 'expired' })
  const { rt } = startTeam(t, { alex })
  const actions = rt.alexLoginActions
  const started = await actions['alex-login-start']({})
  alex.approve()
  const view = await settle(actions['alex-login-status'], started.attemptId)
  assert.equal(view.state, 'expired')
  assert.equal(view.connected, false)
  const again = await actions['alex-login-start']({})
  assert.notEqual(again.attemptId, started.attemptId)
  assert.equal(alex.calls.start, 2)
})

test('denied is its own state', async (t) => {
  const alex = fakeAlex({ outcome: 'denied' })
  const { rt } = startTeam(t, { alex })
  const started = await rt.alexLoginActions['alex-login-start']({})
  alex.approve()
  assert.equal((await settle(rt.alexLoginActions['alex-login-status'], started.attemptId)).state, 'denied')
})

test('cancel stops the attempt and stores nothing', async (t) => {
  const alex = fakeAlex()
  const { rt } = startTeam(t, { alex })
  const actions = rt.alexLoginActions
  const started = await actions['alex-login-start']({})
  const cancelled = await actions['alex-login-cancel']({ attemptId: started.attemptId })
  assert.equal(cancelled.state, 'cancelled')
  assert.equal((await settle(actions['alex-login-status'], started.attemptId)).state, 'cancelled')
  assert.equal(alex.credentials.size, 0)
})

test('a second view gets the live attempt back instead of starting another', async (t) => {
  const alex = fakeAlex()
  const { rt } = startTeam(t, { alex })
  const first = await rt.alexLoginActions['alex-login-start']({})
  const second = await rt.alexLoginActions['alex-login-start']({})
  assert.equal(second.attemptId, first.attemptId)
  assert.equal(alex.calls.start, 1)
})

test('already connected: the status says so and start does not run a login', async (t) => {
  const alex = fakeAlex({ connected: true })
  const { rt } = startTeam(t, { alex })
  const status = await rt.alexLoginActions['alex-login-status']({})
  assert.equal(status.connected, true)
  const start = await rt.alexLoginActions['alex-login-start']({})
  assert.equal(start.state, 'connected')
  assert.equal(alex.calls.start, 0)
})

test('without alex-dsh there is no card and no login', async (t) => {
  const { rt } = startTeam(t)
  const tool = rt.teamTools.find(d => d.name === 'connect_alex')
  assert.match(await tool.execute({}, { agent: { id: 'm1' }, callId: 'c' }), /not installed/)
  assert.deepEqual(await rt.alexLoginActions['alex-login-status']({}), { available: false, connected: false })
  await assert.rejects(rt.alexLoginActions['alex-login-start']({}), /not installed/)
})

test('pasting a key is the secondary path: it connects and never echoes the key', async (t) => {
  const alex = fakeAlex()
  const { rt } = startTeam(t, { alex })
  const view = await rt.alexLoginActions['alex-login-key']({ apiKey: API_KEY })
  assert.equal(view.connected, true)
  assert.ok(!leaks(JSON.stringify(view)))
  assert.equal(alex.credentials.get('AUTOMAGIK_LLM_API_KEY'), API_KEY)
  await assert.rejects(rt.alexLoginActions['alex-login-key']({ apiKey: '' }), /Enter/)
})

// The card itself, bundled as the client bundles it, drawn with a stand-in React.
const plugin = fileURLToPath(new URL('..', import.meta.url))
const bundle = async contents => (await build({
  stdin: { contents, resolveDir: plugin },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})).outputFiles[0].text
const queued = []
const react = {
  Component: class {}, createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useCallback: fn => fn, useRef: current => ({ current }), useMemo: make => make(), useId: () => 'id',
  useState: initial => [queued.length > 0 ? queued.shift() : typeof initial === 'function' ? initial() : initial, () => {}],
  createContext: value => ({ Provider: 'Provider', value }), useContext: context => context.value,
}
const clientLogs = []
const load = (text) => {
  const module = { exports: {} }
  const record = (...args) => clientLogs.push(args.map(String).join(' '))
  runInNewContext(text, {
    module, exports: module.exports,
    window: { innerWidth: 1280, matchMedia: () => ({ matches: false }) },
    console: { log: record, info: record, warn: record, error: record, debug: record },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout, clearTimeout, Promise, AbortController,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : new Proxy({}, { get: (_, key) => key })),
  })
  return module.exports
}
const render = node => {
  if (Array.isArray(node)) return node.map(render)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return render(node.type(node.props))
  return { ...node, props: { ...node.props, children: render(node.props?.children) } }
}
const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}
const textOf = node => (typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join(' ') : node?.props ? textOf(node.props.children) : '')
const buttons = tree => walk(tree, node => node.type === 'button').map(textOf)

test('the card: one sign-in button first, the API key as its second path', async () => {
  const card = load(await bundle("export * from './src/client/alex-card.js'"))
  const idle = render(card.AlexCard({ actions: {}, initial: { phase: 'idle' } }))
  assert.equal(walk(idle, node => node.props?.className === 'bt-setcard bt-alexcard').length, 1)
  assert.deepEqual(buttons(idle), ['Sign in with Automagik ID', 'Use an API key instead'])
  assert.equal(walk(idle, node => node.type === 'input').length, 0)
  const keyForm = render(card.AlexCard({ actions: {}, initial: { phase: 'key' } }))
  const fields = walk(keyForm, node => node.type === 'input')
  assert.equal(fields.length, 1, 'one masked field for the key')
  assert.equal(fields[0].props.className, 'bt-secret-input')
  assert.deepEqual(buttons(keyForm), ['Connect', 'Back'])
})

test('the card while waiting shows only the link and the code', async () => {
  const card = load(await bundle("export * from './src/client/alex-card.js'"))
  const waiting = render(card.AlexCard({ actions: {}, initial: { phase: 'waiting', attemptId: 'a1', userCode: USER_CODE, verificationUri: COMPLETE } }))
  const links = walk(waiting, node => node.type === 'a')
  assert.deepEqual(links.map(node => node.props.href), [COMPLETE])
  assert.equal(links[0].props.rel, 'noopener noreferrer')
  assert.match(textOf(waiting), new RegExp(USER_CODE))
  assert.deepEqual(buttons(waiting), ['Cancel'])

  // What the card keeps from the host's answer: only link, code and state, even were more sent.
  const patches = []
  await card.startLogin({ alexLoginStart: async () => ({ state: 'waiting', attemptId: 'a1', userCode: USER_CODE, verificationUri: COMPLETE, deviceCode: DEVICE_CODE, apiKey: API_KEY }) }, patch => patches.push(patch))
  assert.ok(!leaks(JSON.stringify(patches)))
  assert.equal(patches.at(-1).phase, 'waiting')
  assert.equal(patches.at(-1).userCode, USER_CODE)

  // A pasted key is read from the field, the field emptied, and the key never kept.
  const input = { value: ` ${API_KEY} ` }
  const sent = []
  const keyPatches = []
  await card.submitKey({ alexLoginKey: async key => { sent.push(key); return { connected: true, state: 'connected' } } }, patch => keyPatches.push(patch), input)
  assert.deepEqual(sent, [API_KEY])
  assert.equal(input.value, '')
  assert.ok(!leaks(JSON.stringify(keyPatches)))
  assert.equal(keyPatches.at(-1).phase, 'connected')
  assert.ok(!clientLogs.some(leaks))
})

test('the chat draws the card only for a connect_alex call the host accepted, and Settings carries it', async () => {
  const card = load(await bundle("export * from './src/client/alex-card.js'"))
  const args = { text: key => (key === 'note' ? 'To use the Alex models' : undefined) }
  const shown = render(card.AlexCall({ args, done: true, isError: false, actions: {}, fallback: 'fallback',
    content: 'Showing the Sign in with Automagik ID card in the chat.' }))
  assert.equal(walk(shown, node => node.props?.className === 'bt-setcard bt-alexcard').length, 1)
  assert.match(textOf(shown), /To use the Alex models/)
  for (const call of [{ done: false }, { done: true, isError: true, content: 'Showing the Sign in with Automagik ID card' }, { done: true, content: 'Automagik Alex is not installed.' }]) {
    assert.equal(card.AlexCall({ args, actions: {}, fallback: 'fallback', ...call }), 'fallback')
  }
  // Settings › Models: closed, one button; open, the same card.
  const entry = render(card.AlexEntry({ actions: {} }))
  assert.deepEqual(buttons(entry), ['Sign in with Automagik ID'])
  queued.push(true)
  const opened = card.AlexEntry({ actions: {} })
  assert.equal(opened.type, card.AlexCard)
})
