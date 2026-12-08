// The Connect Bitwarden card (RFC 0034 Q10 amendment, part 1b): a Bot shows it with connect_bitwarden,
// Settings › Secrets carries the same card. It runs the host's setup and shows each step, asks for the
// Secrets Manager token and server, then lists the projects with their secret counts. The token goes
// only to vault-token-set: never into the card's state, the transcript, a tool result or a log.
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
import { createBitwardenSetup, PROVIDER_PLUGIN, VAULT_PLUGIN } from '../src/host/bitwarden-cloud.js'
import { OWNER_ONLY, SETUP_LOCAL_ONLY, SETUP_STEPS, TOKEN_LOCAL_ONLY } from '../src/shared/bitwarden-setup.js'
import { fakeContext } from './fake-ctx.js'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const bundle = async contents => (await build({
  stdin: { contents, resolveDir: plugin },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})).outputFiles[0].text

// A stand-in React that draws one tree: useState hands out what a test queued, else its first value; effects do not run.
const queued = []
const react = {
  Component: class {}, createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useCallback: fn => fn, useRef: current => ({ current }), useMemo: make => make(), useId: () => 'id',
  useState: initial => [queued.length > 0 ? queued.shift() : typeof initial === 'function' ? initial() : initial, () => {}],
  createContext: value => ({ Provider: 'Provider', value }), useContext: context => context.value,
}
const logged = []
const load = (text, location) => {
  const module = { exports: {} }
  const record = (...args) => logged.push(args.map(String).join(' '))
  runInNewContext(text, {
    module, exports: module.exports,
    window: { innerWidth: 1280, matchMedia: () => ({ matches: false }) },
    ...(location ? { location } : {}),
    console: { log: record, info: record, warn: record, error: record, debug: record },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout, clearTimeout, Promise, AbortController,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : new Proxy({}, { get: (_, key) => key })),
  })
  return module.exports
}
const source = "export * from './src/client/bitwarden-card.js'; export { SecretsPage } from './src/client/secret-card.js'"
const card = load(await bundle(source))
const remote = load(await bundle(source), { protocol: 'http:', hostname: '192.168.1.5' })

// Draws function components down to host elements, so the whole card is one tree to search.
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
// Objects made in the card's own realm compare by value.
const plain = value => JSON.parse(JSON.stringify(value))
const buttons = tree => walk(tree, node => node.type === 'button').map(textOf)
const draw = (initial, extra = {}, module = card) => render(module.BitwardenCard({ actions: {}, initial, ...extra }))

// Synthetic, not a bws token: the card does not check the shape, and a look-alike trips secret scanners.
const TOKEN = 'synthetic-bws-token-for-tests'
// What api.js turns a refused answer into: its message, code and (for bitwarden-setup) reason.
const answerError = ({ message, code = 'bot/refused', reason }) => Object.assign(new Error(message), { code, ...(reason ? { reason } : {}) })

test('connect_bitwarden is a team tool that needs no approval and stays open under the review guard', () => {
  assert.ok(TEAM_TOOLS.includes('connect_bitwarden'))
  assert.ok(TEAM_LOOKUPS.has('connect_bitwarden'), 'it changes nothing, so the person is not asked about it')
  assert.ok(OPEN_TEAM_TOOLS.includes('connect_bitwarden'))
})

test('idle: one button runs the setup, and nothing asks for a token yet', () => {
  const tree = draw({ phase: 'idle' })
  assert.deepEqual(buttons(tree), ['Set up Bitwarden'])
  assert.equal(walk(tree, node => node.type === 'input').length, 0)
  assert.match(textOf(tree), /fetches bws 2\.1\.0/)
})

test('running setup: every step is listed as waiting while the host works', () => {
  const tree = draw({ phase: 'running' })
  const steps = walk(tree, node => node.props?.className === 'bt-bwcard-step')
  assert.deepEqual(steps.map(step => step.props['data-state']), SETUP_STEPS.map(() => 'running'))
  assert.deepEqual(steps.map(step => textOf(walk(step, node => node.props?.className === 'bt-bwcard-step-title'))), SETUP_STEPS.map(([, title]) => title))
  assert.equal(walk(tree, node => node.type === 'ol')[0].props['aria-busy'], true)
  assert.deepEqual(buttons(tree), [])
})

// The host's own failure, from the real setup: bws's download fails its pinned sha256.
async function hostFailure(fetched) {
  const manager = {
    async listBundles() { return [{ name: VAULT_PLUGIN, installed: true, enabled: true }, { name: PROVIDER_PLUGIN, installed: true, enabled: false }] },
    async setBundleEnabled() { return { application: 'applied' } },
  }
  const vault = { providers: [], ensureCli: async () => fetched }
  const setup = createBitwardenSetup({ secretSourcesService: () => vault }, { ctx: { get: () => manager }, waitMs: 10, intervalMs: 1 })
  return setup.run().then(() => assert.fail('the setup should fail'), error => error)
}

test('step failure: the failed step is named in plain words, earlier steps done, later ones not run', async () => {
  const error = await hostFailure({ ok: false, code: 'checksum' })
  assert.equal(error.reason, 'setup-bws')
  const patches = []
  await card.runSetup({ bitwardenSetup: async () => { throw answerError(error) } }, patch => patches.push(patch))
  const failed = patches.at(-1)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.failure.step, 'bws')
  const tree = draw({ phase: 'failed', failure: failed.failure })
  const steps = walk(tree, node => node.props?.className === 'bt-bwcard-step')
  assert.deepEqual(steps.map(step => [step.props.key, step.props['data-state']]),
    [['manager', 'done'], ['vault', 'done'], ['service', 'done'], ['bws', 'failed'], ['provider', 'skipped'], ['ready', 'skipped']])
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-bwcard-why')),
    'The downloaded bws 2.1.0 did not match its pinned checksum, so it was refused and nothing was kept.')
  assert.deepEqual(buttons(tree), ['Try again'])
})

test('every step failure the host can give has the card’s own words', async () => {
  for (const code of ['checksum', 'network', 'platform', 'version', 'disk', 'cancelled', 'refused', undefined]) {
    const error = await hostFailure({ ok: false, code })
    const { failure } = card.setupFailure(answerError(error))
    assert.ok(card.knownWhy(failure.why), `${code}: ${failure.why}`)
    assert.match(card.whyText(failure.why), /^[A-Zb].*\.$/)
  }
  for (const why of ['this Automagik does not carry the Vault plugin; update Automagik, then run setup again',
    'the plugin manager could not turn Bitwarden Secrets Manager on (bad-code)',
    'Vault is on, and Automagik must restart before it runs; restart, then run setup again',
    'Vault did not start in time; open Settings › Plugins to see why, then run setup again',
    'the provider did not start in time; open Settings › Plugins to see why, then run setup again']) {
    assert.notEqual(card.whyText(why), why, why)
  }
  assert.equal(card.whyText('the plugin manager could not turn Vault on (bad-code)'), 'The plugin manager could not turn Vault on. (bad-code)')
})

test('a successful setup lists each step and moves on to the token form', async () => {
  const patches = []
  const actions = {
    bitwardenSetup: async () => ({ ready: true, provider: 'bitwarden-secrets', steps: SETUP_STEPS.map(([step], index) => ({ step, title: 'x', state: index < 2 ? 'already' : 'done' })) }),
    vaultStatus: async (_signal, provider) => ({ present: true, provider, providers: ['bitwarden-secrets'], state: 'locked' }),
  }
  await card.runSetup(actions, patch => patches.push(patch))
  assert.equal(patches[0].phase, 'running')
  const state = Object.assign({}, ...patches)
  assert.equal(state.phase, 'token')
  assert.deepEqual(state.steps.map(row => row.state), ['already', 'already', 'done', 'done', 'done', 'done'])
})

test('the probe reads vault-status for Secrets Manager only', async () => {
  const asked = []
  const status = answer => ({ vaultStatus: async (_signal, provider) => { asked.push(provider); if (answer instanceof Error) throw answer; return answer } })
  assert.deepEqual(plain(await card.probe(status(new Error('The vault plugin is not on.')))), { phase: 'idle' })
  assert.deepEqual(plain(await card.probe(status({ present: true, providers: ['onepassword-service'], state: 'unavailable' }))), { phase: 'idle' })
  assert.deepEqual(plain(await card.probe(status({ present: true, provider: 'bitwarden-secrets', providers: ['bitwarden-secrets'], state: 'locked' }))), { phase: 'token' })
  assert.deepEqual(plain(await card.probe(status({ present: true, provider: 'bitwarden-secrets', providers: ['bitwarden-secrets'], state: 'unlocked' }))), { phase: 'connected' })
  assert.ok(asked.every(provider => provider === 'bitwarden-secrets'))
})

test('token form: one masked token field and a server choice that defaults to us', () => {
  const tree = draw({ phase: 'token', server: 'us', custom: '' })
  const select = walk(tree, node => node.type === 'select')
  assert.equal(select.length, 1)
  assert.equal(select[0].props.value, 'us')
  assert.deepEqual(walk(select[0], node => node.type === 'option').map(option => option.props.value), ['us', 'eu', 'custom'])
  const inputs = walk(tree, node => node.type === 'input')
  assert.equal(inputs.length, 1, 'only the token: no connection label, no second question')
  assert.equal(inputs[0].props.value, undefined, 'the token field is uncontrolled: the value never sits in state')
  assert.equal(inputs[0].props['data-bwignore'], '')
  assert.deepEqual(buttons(tree), ['Connect'])
  // No server picked at all still means us; a custom server is an https address.
  assert.equal(draw({ phase: 'token' }).props && walk(draw({ phase: 'token' }), node => node.type === 'select')[0].props.value, 'us')
  assert.equal(card.serverOf({}), 'us')
  assert.equal(card.serverOf({ server: 'eu' }), 'eu')
  assert.equal(card.serverOf({ server: 'custom', custom: ' https://vault.example.com ' }), 'https://vault.example.com')
  assert.equal(card.serverOf({ server: 'custom', custom: 'http://vault.example.com' }), undefined)
  const custom = draw({ phase: 'token', server: 'custom', custom: '' })
  assert.equal(walk(custom, node => node.type === 'input').length, 2)
})

test('a plain-http page on another computer is not offered the token field', () => {
  const tree = draw({ phase: 'token' }, {}, remote)
  assert.equal(walk(tree, node => node.type === 'input').length, 0)
  assert.match(textOf(tree), /would send it unencrypted/)
})

test('the token goes only to vault-token-set: not to state, the card, an error or a log', async () => {
  logged.length = 0
  const sent = []
  const patches = []
  const input = { value: `  ${TOKEN}  ` }
  const actions = { vaultTokenSet: async (...args) => { sent.push(args) } }
  await card.submitToken(actions, patch => patches.push(patch), input, { server: 'us' })
  assert.deepEqual(sent, [['bitwarden-secrets', TOKEN, undefined, 'us']])
  assert.equal(input.value, '', 'the field is emptied as soon as it is read')
  assert.equal(patches.at(-1).phase, 'connected')
  assert.doesNotMatch(JSON.stringify(patches), /SECRET-PART|48b4774c/)
  const tree = draw(Object.assign({ server: 'us' }, ...patches, { projects: [] }))
  assert.doesNotMatch(JSON.stringify(tree), /SECRET-PART|48b4774c/)

  // A refusal that quoted the token would still not be shown.
  const echoed = []
  await card.submitToken({ vaultTokenSet: async () => { throw answerError({ message: `Wrong token ${TOKEN}` }) } }, patch => echoed.push(patch), { value: TOKEN }, {})
  assert.equal(echoed.at(-1).phase, 'token')
  assert.equal(echoed.at(-1).error, 'The token was refused.')
  const wrong = []
  await card.submitToken({ vaultTokenSet: async () => { throw answerError({ message: 'Wrong token or region.' }) } }, patch => wrong.push(patch), { value: TOKEN }, {})
  assert.equal(wrong.at(-1).error, 'Wrong token or region.')
  assert.doesNotMatch(JSON.stringify([echoed, wrong]), /SECRET-PART|48b4774c/)
  assert.doesNotMatch(logged.join('\n'), /SECRET-PART|48b4774c/)

  // A bad server is caught before the token leaves its field.
  const kept = { value: TOKEN }
  const early = []
  await card.submitToken({ vaultTokenSet: async () => assert.fail('nothing is sent') }, patch => early.push(patch), kept, { server: 'custom', custom: 'ftp://x' })
  assert.equal(kept.value, TOKEN)
  assert.equal(early.at(-1).error, 'Enter your server as an https:// address.')
})

test('connected: projects with how many secrets each holds, never a secret name or value', async () => {
  const patches = []
  const asked = []
  const actions = {
    vaultItems: async (search, provider, project) => {
      asked.push([search, provider, project])
      if (project === undefined) return { projects: [{ id: 'p1', name: 'Production' }, { id: 'p2', name: 'Staging' }, { id: 'p3', name: 'Broken' }], items: [] }
      if (project === 'p1') return { items: [1, 2, 3].map(n => ({ id: `s${n}`, name: `DB_PASSWORD_${n}`, fields: [{ selector: 'value', label: 'Value' }] })) }
      if (project === 'p2') return { items: Array.from({ length: 200 }, (_, n) => ({ id: `t${n}`, name: `KEY_${n}`, fields: [] })), more: 5 }
      throw new Error('The vault items could not be listed.')
    },
  }
  await card.loadProjects(actions, patch => patches.push(patch))
  assert.deepEqual(asked, [['', 'bitwarden-secrets', undefined], ['', 'bitwarden-secrets', 'p1'], ['', 'bitwarden-secrets', 'p2'], ['', 'bitwarden-secrets', 'p3']])
  const { projects } = patches.at(-1)
  assert.deepEqual(plain(projects), [{ id: 'p1', name: 'Production', count: 3 }, { id: 'p2', name: 'Staging', count: 205 }, { id: 'p3', name: 'Broken', count: null }])
  assert.doesNotMatch(JSON.stringify(patches), /DB_PASSWORD|KEY_/)
  const tree = draw({ phase: 'connected', projects })
  const rows = walk(tree, node => node.props?.className === 'bt-bwcard-project').map(textOf)
  assert.deepEqual(rows, ['Production 3 secrets', 'Staging 205 secrets', 'Broken Could not count'])
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-bwcard-tag')), 'Connected')
  assert.match(textOf(draw({ phase: 'connected', projects: [{ id: 'p', name: 'One', count: 1 }] })), /One 1 secret/)
  assert.match(textOf(draw({ phase: 'connected', projects: [] })), /This token sees no project\./)
  assert.match(textOf(draw({ phase: 'connected', projects: 'loading' })), /Listing projects…/)
})

test('non-owner on Cloud: the setup and the token refusals are a clear card state, not a broken card', async () => {
  const setup = []
  await card.runSetup({ bitwardenSetup: async () => { throw answerError({ message: OWNER_ONLY }) } }, patch => setup.push(patch))
  assert.deepEqual(plain(setup.at(-1)), { phase: 'refused', refusal: OWNER_ONLY })
  const tree = draw({ phase: 'refused', refusal: OWNER_ONLY })
  const alert = walk(tree, node => node.props?.className === 'bt-bwcard-refusal')
  assert.equal(alert.length, 1)
  assert.equal(alert[0].props.role, 'alert')
  assert.match(textOf(alert), /Only the team owner, signed in to this Automagik Cloud workspace, can change Bitwarden here\./)
  assert.match(textOf(alert), /Ask the team owner to connect Bitwarden\./)
  assert.deepEqual(buttons(tree), [])
  assert.equal(walk(tree, node => node.type === 'input').length, 0)

  const token = []
  await card.submitToken({ vaultTokenSet: async () => { throw answerError({ message: OWNER_ONLY }) } }, patch => token.push(patch), { value: TOKEN }, {})
  assert.deepEqual(plain(token.at(-1)), { phase: 'refused', refusal: OWNER_ONLY })
  for (const message of [SETUP_LOCAL_ONLY, TOKEN_LOCAL_ONLY]) {
    assert.match(textOf(draw({ phase: 'refused', refusal: message })), /Open Settings › Secrets on the computer that runs Automagik/)
  }
})

test('the chat draws the card only for a connect_bitwarden call the host accepted', () => {
  const args = { text: key => (key === 'note' ? 'To read the deploy keys' : undefined) }
  const shown = card.BitwardenCall({ args, done: true, isError: false, actions: {}, fallback: 'fallback',
    content: 'Showing the Connect Bitwarden card in the chat. The user sets Bitwarden up and enters the access token there; you never see the token, and nothing has changed yet.' })
  const tree = render(shown)
  assert.equal(walk(tree, node => node.props?.className === 'bt-setcard bt-bwcard').length, 1)
  assert.match(textOf(tree), /To read the deploy keys/)
  for (const call of [{ done: false }, { done: true, isError: true, content: 'Showing the Connect Bitwarden card' }, { done: true, content: 'Only Bots on the team can use connect_bitwarden.' }]) {
    assert.equal(card.BitwardenCall({ args, actions: {}, fallback: 'fallback', ...call }), 'fallback')
  }
})

test('Settings › Secrets carries the same card, and a read-only window does not', () => {
  const Section = ({ title, children }) => ({ type: 'section', props: { title, children } })
  const roster = { secrets: [], secretSources: { rows: [], providers: ['bitwarden-secrets'] }, secretSourcesPresent: true }
  const page = card.SecretsPage({ roster, actions: {}, run: async () => true, Section, Switch: () => null })
  assert.equal(walk(page, node => node.type === Section && node.props.title === 'Connect Bitwarden').length, 0)
  const [provider] = walk(page, node => node.props?.key === 'provider:bitwarden-secrets')
  assert.ok(provider)
  const entries = walk(provider, node => node.type === card.BitwardenEntry)
  assert.equal(entries.length, 1)
  // Closed, it is one button, so the page's own Vault section keeps its fields to itself.
  const closed = render(entries[0])
  assert.deepEqual(buttons(closed), ['Connect Bitwarden'])
  assert.equal(walk(closed, node => node.type === 'input').length, 0)
  queued.push(true)
  const opened = entries[0].type(entries[0].props)
  assert.equal(opened.type, card.BitwardenCard)
  assert.equal(opened.props.inSettings, true)
  const openedTree = render(opened)
  assert.equal(walk(openedTree, node => node.props?.className === 'bt-setcard bt-bwcard').length, 1)
  const [icon] = walk(openedTree, node => node.props?.className === 'bt-setcard-icon')
  assert.equal(walk(icon, node => node.type === 'img').length, 1)
  const readOnly = card.SecretsPage({ roster: { ...roster, readOnly: 'Read only.' }, actions: {}, run: async () => true, Section, Switch: () => null })
  assert.equal(walk(readOnly, node => node.type === card.BitwardenEntry).length, 0)
})

// The host side of the tool: its result is fixed text; a token typed into a call is never echoed.
const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Omni', role: 'Main', lab: 'deepseek', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Wr', lab: 'kimi', instructions: '', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Team', named: true, members: ['m1', 'b2'], admin: 'm1', mode: 'everyone', notice: '', sessions: { b2: 'g-b2' }, log: [] } },
  exchanges: [], exchangeTurns: {}, questions: {},
}

test('connect_bitwarden takes no token, never echoes one, and does not end the turn', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-connect-bitwarden-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext({ services: { shellEnv: { register: () => () => {} } } })
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup() {} } }) }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm.stream = () => (async function* () {})()
  ctx.connection.fetch.register = () => () => {}
  apply(ctx, { home })
  const rt = ctx.provided.get('omniTeam')
  const tool = rt.teamTools.find(d => d.name === 'connect_bitwarden')
  assert.ok(tool)
  assert.doesNotMatch(JSON.stringify(tool.parameters ?? tool.schema ?? {}), /token|server|secret/i, 'the call carries no credential')
  let concluded = false
  const exec = { agent: { id: 'b2' }, callId: 'call-b2', concludeTurn: () => { concluded = true } }
  const text = await tool.execute({ note: 'For the deploy keys', token: TOKEN }, exec)
  assert.match(text, card.SHOWN)
  assert.doesNotMatch(text, /SECRET-PART|48b4774c/)
  assert.equal(concluded, false)
  const group = await tool.execute({}, { agent: { id: 'g-b2' }, callId: 'x' })
  assert.match(group, /only works in your own chat/)
  assert.match(await tool.execute({ note: 'x'.repeat(201) }, exec), /one short line/)
})
