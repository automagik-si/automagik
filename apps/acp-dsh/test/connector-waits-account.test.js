// A connector that waits for the account record says so (#970, experience review 9). On a new
// install no connector is installed before the first-run account record is on disk (#869). When
// that record could not be written the install only logged a warning, and the status went on
// saying "installing" for good. It now says `failed` with the reason, so the settings page shows
// it with Retry, and a turn names it. Nothing is installed without the record, as before.
//
// Fakes only: no CLI runs, nothing is installed, the record lives in a temp folder and every
// identity is invented.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, SERVICE } from '../index.js'
import { AGENTS } from '../src/host/agents.js'
import { CONSENT_FILE, ConsentStore } from '../src/host/consent.js'
import { UNAVAILABLE } from '../src/host/image.js'
import { MODEL_ACCESS_REQUIRED } from '../src/host/names.js'

const CLAUDE = AGENTS['acp-claude']
const CODEX = AGENTS['acp-codex']
const WORK = { kind: 'account', id: 'claude\norg-work\nana@work.example', facets: { kind: 'account', email: 'ana@work.example', org: 'org-work' }, email: 'ana@work.example', org: 'Acme', plan: 'team' }
const CODEX_WORK = { kind: 'account', id: 'codex\nchatgpt\nana@work.example', facets: { kind: 'account', email: 'ana@work.example' }, email: 'ana@work.example', plan: 'business' }
const INSTALLED = { [CLAUDE.legacyAdapter]: { path: '/adapters/claude', version: '1' }, [CODEX.legacyAdapter]: { path: '/adapters/codex', version: '1' } }
const settle = async () => { for (let turn = 0; turn < 6; turn++) await new Promise(resolve => setImmediate(resolve)) }

/**
 * Where the account record goes, and a way to make it unwritable: `block()` puts a plain file
 * where the record's folder should be, `unblock()` takes it away.
 */
function place(t) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-dsh-waits-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const folder = join(dir, 'acp')
  return {
    dir,
    file: join(folder, CONSENT_FILE),
    block: () => writeFileSync(folder, ''),
    unblock: () => rmSync(folder, { force: true }),
  }
}

/** The plugin over a fake connector store: `installs` lists what it was asked to install. */
function harness(t, { file, bins = {}, signedIn = {}, accounts = {}, failures = {}, busy = {}, lands = true, legacyAdapters = false } = {}) {
  const logs = []
  const listeners = new Map()
  const services = {}
  const registered = {}
  const installs = []
  const ctx = {
    logger: { warn: message => logs.push(message), info: message => logs.push(message) },
    llm: {
      registerAdapter(providers, adapter) { registered.adapter = adapter; return Object.assign(() => {}, { replace() {} }) },
      listProviders: () => Object.keys(AGENTS).map(id => ({ id, name: id })),
      listModels: () => new Promise(() => {}),
    },
    agents: { get: () => ({ status: 'idle', ctx: { tools: { register: () => () => {} } }, session: { header: {} } }), list: () => [] },
    get: () => undefined,
    provide: (name, value) => { services[name] = value },
    on: (name, listener) => listeners.set(name, [...(listeners.get(name) ?? []), listener]),
    effect: (setup) => { const cleanup = setup(); listeners.set('stop', [...(listeners.get('stop') ?? []), cleanup]) },
    emit: (name, ...args) => { for (const listener of listeners.get(name) ?? []) listener(...args) },
  }
  const store = {
    binOf: pkg => bins[pkg],
    busy: pkg => busy[pkg] === true,
    lastError: pkg => failures[pkg]?.message,
    lastFailure: pkg => failures[pkg],
    // An install that lands puts the connector in place, as the real store does.
    update: async (pkg) => { installs.push(pkg); if (lands) bins[pkg] = INSTALLED[pkg] },
    dispose() {},
  }
  apply(ctx, { claude: true, codex: true }, {
    store,
    legacyAdapters,
    cliStore: undefined,
    find: name => ({ claude: '/bin/claude', codex: '/bin/codex' })[name],
    signedIn: async spec => signedIn[spec.key],
    account: async spec => accounts[spec.key],
    consentFile: file,
    imageSetup: async () => ({ ok: true }),
  })
  t.after(() => ctx.emit('stop'))
  const row = async id => (await services[SERVICE].status()).agents.find(agent => agent.id === id)
  const turn = async (provider) => {
    const events = []
    for await (const event of registered.adapter.stream({ provider, model: 'default', sessionId: 's1', messages: [{ role: 'user', content: 'hi' }] })) events.push(event)
    return events
  }
  return { service: services[SERVICE], logs, installs, bins, failures, busy, row, turn, adapter: registered.adapter }
}

test('a record that cannot be written: native drivers install nothing and keep consent unconfirmed', async (t) => {
  const at = place(t)
  at.block()
  const h = harness(t, { file: at.file, signedIn: { claude: true }, accounts: { claude: WORK } })
  const connector = (await h.row('acp-claude')).connector
  assert.deepEqual(connector, { state: 'ready', direct: true, driver: 'claude-native' })
  assert.equal(connector.native, undefined)
  await h.service.retry('acp-claude')
  await settle()
  assert.deepEqual(h.installs, [])
  assert.equal((await h.service.inspect('acp-claude')).consent, 'needed')
  const events = await h.turn('acp-claude')
  assert.equal(events.at(-1).reason.failure.code, MODEL_ACCESS_REQUIRED)
})

test('a record that cannot be written (legacy opt-in): the connector says failed with the reason, and nothing is installed', async (t) => {
  const at = place(t)
  at.block()
  const h = harness(t, { file: at.file, legacyAdapters: true })
  assert.equal((await h.row('acp-claude')).connector.state, 'installing')
  await h.service.retry('acp-claude')
  await settle()
  const { connector } = await h.row('acp-claude')
  assert.equal(connector.state, 'failed')
  assert.match(connector.error, /^the account record could not be saved \([A-Z][A-Z0-9_]+\)$/)
  assert.deepEqual(h.installs, [], 'no connector was installed without the record')
  assert.ok(h.logs.some(line => /not installed yet: the account record could not be saved/.test(line)), 'the host log line stays')
  at.unblock()
  await h.service.retry('acp-claude')
  await settle()
  assert.deepEqual(h.installs, [CLAUDE.legacyAdapter])
  assert.equal((await h.row('acp-claude')).connector.state, 'ready')
})

test('the record keeps only a code from the error: any other shape reads as "error"', (t) => {
  const at = place(t)
  at.block()
  const store = new ConsentStore({ file: at.file, ids: ['acp-claude'] })
  store.settle()
  assert.equal(store.saved, false)
  assert.match(store.saveError, /^[A-Z][A-Z0-9_]+$/)
  // Once the write works, nothing is left of the failure.
  at.unblock()
  store.settle()
  assert.equal(store.saved, true)
  assert.equal(store.saveError, undefined)
})

// --- the consent it waits for is never skipped ---------------------------------------------------

test('once the record is writable, consent still waits for explicit confirmation before chats and images run', async (t) => {
  const at = place(t)
  at.block()
  const first = harness(t, { file: at.file, signedIn: { claude: true, codex: true }, accounts: { claude: WORK, codex: CODEX_WORK } })
  await first.service.retry('acp-claude')
  await first.service.retry('acp-codex')
  await settle()
  assert.deepEqual(first.installs, [])
  at.unblock()
  await first.service.retry('acp-claude')
  await first.service.retry('acp-codex')
  await settle()
  assert.deepEqual(first.installs, [])
  assert.equal((await first.service.inspect('acp-claude')).consent, 'needed')
  const next = harness(t, { file: at.file, signedIn: { claude: true, codex: true }, accounts: { claude: WORK, codex: CODEX_WORK } })
  assert.equal((await next.service.inspect('acp-claude')).consent, 'needed')
  assert.equal((await next.service.inspect('acp-codex')).consent, 'needed')
  const events = await next.turn('acp-claude')
  assert.equal(events.length, 1)
  assert.equal(events[0].reason.failure.code, MODEL_ACCESS_REQUIRED)
  assert.deepEqual(await next.service.imageAccess(), { ready: false, signedIn: true, reason: 'account' })
  await assert.rejects(next.service.generateImage({ prompt: 'a fox' }), error => error.code === UNAVAILABLE)
  await next.service.accountConfirm('acp-claude')
  assert.equal(await next.adapter.access('acp-claude'), undefined)
  assert.equal((await next.service.inspect('acp-codex')).consent, 'needed', "the other vendor's word is its own")
})
