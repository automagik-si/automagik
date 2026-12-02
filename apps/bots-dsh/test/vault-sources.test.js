import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { keySecretOf, tokenSecretOf } from '../src/host/connectors/catalog.js'
import { setTimeout as delay } from 'node:timers/promises'
import { createSecretStore, STORE_FILE, STORE_PENDING } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { namedVaultUse, needsName } from './fixtures/named-vault-use.mjs'

const MAIN = 'primary-fixture'
const MEMBER = 'member-fixture'
const SESSION = 'capability-fixture'
const NAME = 'SAMPLE_KEY'
const SESSION_KEY = 'SESSION_KEY'
const BROKEN = 'The vault mapping file could not be read; no secret can be used until it is fixed.'
const dual = name => `${name} is defined both in secrets.json and in vault-sources.json, so it cannot be used. The user must delete one of them in Settings › Secrets.`
const mappedWrite = name => `The name ${name} is mapped to a vault item. A typed value cannot share it; delete the mapping first or use another name.`
const typedWrite = name => `The name ${name} is already a typed secret. Delete it in Settings › Secrets first, or map the vault item under another name.`
const VAULT_WRITE_OFF = 'Install Vault and turn it on to save this.'
const off = name => `${name} is unavailable because the vault plugin is off.`
const fresh = () => `fixture-${randomBytes(12).toString('hex')}`

const team = {
  version: 1, revision: 7, mainBotIds: [MAIN], rooms: {}, exchanges: [], questions: {},
  bots: {
    [MAIN]: { id: MAIN, sessionId: MAIN, name: 'Primary Fixture', role: 'Coordinator', lab: 'deepseek', instructions: '', createdAt: 1 },
    [MEMBER]: { id: MEMBER, sessionId: MEMBER, name: 'Member Fixture', role: 'Assistant', lab: 'deepseek', instructions: '', createdAt: 2, private: true },
  },
}
const typed = (name, value, extra = {}) => ({
  name, value, purpose: 'Typed fixture', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 2, ...extra,
})
const mapping = (extra = {}) => ({
  provider: 'bitwarden', connection: 'fixture-account', item: 'fixture-entry', field: 'fixture-slot',
  scope: [MEMBER], purpose: 'Vault fixture', requestedBy: null, createdAt: 1, updatedAt: 2, ...extra,
})
const json = (file, data) => writeFileSync(file, JSON.stringify(data))
const setTyped = (home, entries) => json(join(home, 'secrets.json'), { version: 1, secrets: entries })
async function setSealedTyped(home, rows) {
  const store = createSecretStore(home, { canWrite() {}, service: () => undefined })
  await store.save(store.snapshot(), new Map(rows.map(row => [row.name, { ...row, source: 'typed' }])))
}
const setSources = (home, rows) => json(join(home, 'vault-sources.json'), { version: 1, sources: rows })
const homeDisposers = new Map()
function tempHome(t, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'vault-sources-'))
  json(join(home, 'state.json'), { ...team, ...extra })
  const disposers = []
  homeDisposers.set(home, disposers)
  t.after(async () => {
    try {
      for (const dispose of disposers.reverse()) await dispose()
    } finally {
      homeDisposers.delete(home)
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  return home
}
async function start(home, { service = false, inject = false, services = {} } = {}) {
  let route, guard
  const warnings = []
  const live = fresh()
  const secretSources = { reads: 0, async status() { return { state: 'unlocked' } }, read() { this.reads++; return { ok: true, value: live } } }
  const ctx = fakeContext({ services: { ...services, ...(service ? { secretSources } : {}) } })
  let stopService = () => {}
  if (inject) ctx.inject = (names, attach) => {
    if (names.length === 1 && names[0] === 'secretSources' && service) {
      attach({ secretSources, effect(setup) { stopService = setup() } })
    }
  }
  const named = namedVaultUse(ctx, { id: MAIN, cwd: home, name: NAME, value: live })
  ctx.logger.warn = (...args) => warnings.push(args)
  ctx.connection.fetch.register = options => { route = options; return () => {} }
  const register = ctx.on
  ctx.on = (name, listener, options) => {
    if (name === 'tools/execute' && /[\\/]src[\\/]host[\\/]private-bots\.js:/.test(new Error().stack)) guard = listener
    return register(name, listener, options)
  }
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup() {} } }) }
  ctx.sessions = { flush: async () => {} }
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  let disposing
  const dispose = () => disposing ??= (async () => {
    try { await rt.connectorStateChanged() } finally { await ctx.dispose() }
  })()
  homeDisposers.get(home).push(dispose)
  await rt.load()
  await rt.loadSecrets()
  const request = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const call = (endpoint, payload = {}) => request(endpoint,
    ['secret-set', 'secret-update', 'secret-delete'].includes(endpoint) ? { store: rt.secretStoreView(), ...payload } : payload)
  const view = async payload => {
    const answer = await call('state', payload)
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    return answer.value
  }
  const tool = async (name, args, agentId = MAIN) => {
    let concluded = false
    if (name === 'request_secret') args = { purpose: 'Fixture', ...args }
    const text = await ctx.registeredTools.get(name).execute(args, { agent: named.agent(agentId), concludeTurn() { concluded = true } })
    return { text, concluded }
  }
  const maskToolResult = async value => {
    const redact = ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult')
    return redact({}, async () => ({ content: [{ text: value }] }))
  }
  return { dispose, rt, call, view, tool, ...named, warnings, guard, stopService, maskToolResult, reads: () => secretSources.reads }
}

function assertEmptySourceView(view, broken) {
  const { teamTag, storeRev } = view.store
  assert.match(teamTag, /^[a-f0-9]{32}$/)
  assert.match(storeRev, /^[a-f0-9]{64}$/)
  assert.deepEqual(view, {
    broken, rows: [], store: {
      teamTag, storeRev, storeId: 'virgin', keyUnavailable: false, conflicts: [], unavailable: [], sources: [],
    },
  })
}

async function refusalOf(promise, message) {
  const answer = await promise
  assert.equal(answer.ok, false)
  assert.equal(answer.error.message, message)
}

test('typed environment requires a verified name and FILL still asks for a new key', async t => {
  const home = tempHome(t)
  const value = fresh()
  setTyped(home, [typed(NAME, value)])
  const h = await start(home, { service: true })
  assert.deepEqual(h.env(), {})
  assert.deepEqual(Object.keys(h.declared().variables), ['DSH_SECRET_SAMPLE_KEY'])
  assert.match(await h.use(), needsName)
  assert.match(await h.ask(), needsName)
  await h.assertNoRead()
  await h.send()
  await h.assertRead({ value })
  assert.equal(h.reads(), 0)
  const asked = await h.tool('request_secret', { name: 'NEW_KEY', purpose: 'Fixture' })
  assert.equal(asked.concluded, true, asked.text)
  assert.equal((await h.view()).secretRequests[MAIN][0].name, 'NEW_KEY')
})

test('dual names refuse all uses and stale cards while retaining masking after typed deletion', async t => {
  const home = tempHome(t, { secretRequests: {
    [MAIN]: [{ id: 'stale-card', name: NAME, status: 'pending', kind: 'allow', sessionId: MAIN, purpose: 'Fixture' }],
  } })
  const value = fresh()
  await setSealedTyped(home, [typed(NAME, value), typed(SESSION_KEY, fresh(), { session: SESSION, scope: [] })])
  setSources(home, { [NAME]: mapping(), [SESSION_KEY]: mapping() })
  const h = await start(home, { service: true })
  assert.deepEqual(h.env(), {})
  assert.equal(h.rt.secretValue(NAME), undefined)
  const store = createSecretStore(home, { service: () => undefined })
  const snapshot = store.snapshot()
  const sessionRow = store.view(snapshot).rows.get(SESSION_KEY)
  assert.deepEqual([sessionRow.session, sessionRow.scope], [SESSION, []])
  assert.match(await h.use(SESSION_KEY, SESSION), needsName)
  await h.assertNoRead({ key: SESSION_KEY, sessionId: SESSION })
  assert.equal(h.rt.secretStored(NAME), true)
  assert.equal(h.rt.secretHeldReason(NAME), dual(NAME))
  await assert.rejects(h.rt.bindSessionSecrets([SESSION_KEY], SESSION), { message: dual(SESSION_KEY) })

  assert.match(await h.ask(), needsName)
  assert.match(await h.use(), needsName)
  await h.send()
  await h.send(SESSION_KEY)
  assert.equal(await h.use(), 'There is no key named SAMPLE_KEY.')
  assert.equal((await h.assertNoRead()).ran, false)
  assert.equal((await h.assertNoRead({ key: SESSION_KEY })).ran, false)
  assert.equal(h.reads(), 0)
  const files = [STORE_FILE, 'vault-sources.json'].map(file => join(home, file))
  const before = files.map(file => readFileSync(file))
  await refusalOf(h.call('secret-set', { requestId: 'stale-card' }), 'This request is gone')
  await refusalOf(h.call('secret-update', { name: NAME, scope: [] }), dual(NAME))
  await refusalOf(h.call('secret-set', { name: NAME, value: fresh() }), mappedWrite(NAME))
  assert.deepEqual(files.map(file => readFileSync(file)), before)
  const view = await h.view()
  assert.deepEqual(view.secretRequests[MAIN].map(card => [card.id, card.status]), [['stale-card', 'pending']])
  assert.deepEqual(view.secretSources.rows.find(row => row.name === NAME), {
    name: NAME, purpose: 'Vault fixture', scope: [MEMBER], requestedBy: null, createdAt: 1, updatedAt: 2, definedTwice: true,
  })

  const masked = { content: [{ text: '[secret:SAMPLE_KEY]' }] }
  assert.equal(h.rt.redactSecretsAnywhere(value), '[secret:SAMPLE_KEY]')
  assert.deepEqual(await h.maskToolResult(value), masked)
  assert.equal((await h.call('secret-delete', { name: NAME })).ok, true)
  assert.equal(h.rt.redactSecretsAnywhere(value), '[secret:SAMPLE_KEY]')
  assert.deepEqual(await h.maskToolResult(value), masked)
})

test('mapped keys reveal service availability only after a verified mention and create no card', async t => {
  const home = tempHome(t)
  setSources(home, { [NAME]: mapping() })
  const absent = await start(home)
  assert.equal(absent.rt.secretValue(NAME), undefined)
  assert.equal(absent.rt.secretStored(NAME), false)
  assert.match(await absent.use(), needsName)
  await absent.send()
  assert.equal(await absent.use(), "I can't use SAMPLE_KEY: Vault is not installed.")
  assert.deepEqual((await absent.view()).secretRequests, {})
  await absent.dispose()

  const otherHome = tempHome(t)
  setSources(otherHome, { [NAME]: mapping() })
  const present = await start(otherHome, { service: true, inject: true })
  assert.match(await present.ask(), needsName)
  await present.send()
  assert.match(await present.use(), /DSH_SECRET_SAMPLE_KEY/)
  await present.assertRead()
  assert.equal(present.reads(), 1)
  present.stopService()
  assert.equal(await present.use(), "I can't use SAMPLE_KEY: Vault is off.")
  assert.equal((await present.assertNoRead()).ran, false)
  assert.deepEqual((await present.view()).secretRequests, {})
})

test('broken mapping files stop all use, warn once per change and recover on the next load', async t => {
  const home = tempHome(t)
  const file = join(home, 'vault-sources.json')
  const value = fresh()
  setTyped(home, [typed(NAME, value)])
  writeFileSync(file, 'invalid-fixture')
  // Keep the legacy file in place while the reader checks mapping changes.
  json(join(home, 'state.lock'), { pid: process.ppid, host: hostname(), token: 'fixture-writer' })
  const h = await start(home, { service: true })
  const cases = [
    () => writeFileSync(file, 'invalid-fixture'),
    () => json(file, { version: 2, sources: {} }),
    () => json(file, { version: 1, sources: [] }),
    () => setSources(home, { invalid: mapping() }),
    () => setSources(home, { [NAME]: { provider: 'bitwarden' } }),
    () => setSources(home, { [NAME]: mapping({ provider: 'unknown' }) }),
    () => setSources(home, { [NAME]: mapping({ field: '' }) }),
    () => setSources(home, { [NAME]: mapping({ item: 'x'.repeat(513) }) }),
    () => setSources(home, { [NAME]: mapping({ scope: [1] }) }),
    () => setSources(home, { [NAME]: mapping({ scope: { bot: MEMBER } }) }),
    () => setSources(home, { [NAME]: mapping({ value: fresh() }) }),
    () => setSources(home, { [NAME]: mapping(), NEXT: mapping({ connection: 'other-fixture' }) }),
    ...(process.platform === 'win32' ? [] : [() => {
      rmSync(file)
      symlinkSync(join(home, 'absent-fixture'), file)
    }]),
  ]
  for (const corrupt of cases) {
    corrupt()
    await h.rt.loadSecrets()
    assert.match(await h.ask(), /Vault is not installed|send the key.s name/)
    const warned = () => h.warnings.filter(([, line]) => line.includes('unreadable vault mapping file')).length
    const count = warned()
    assert.ok(count > 0)
    assert.match(await h.use(), needsName)
    await h.assertNoRead()
    assert.equal(h.reads(), 0)
    assertEmptySourceView((await h.view()).secretSources, true)
    assert.deepEqual(h.env(), {})
    assert.equal(h.rt.secretValue(NAME), undefined)
    assert.equal(h.rt.secretHeldReason(NAME), BROKEN)
    assert.equal(warned(), count)
    if (fs.lstatSync(file).isSymbolicLink()) rmSync(file)
    setSources(home, {})
    await h.rt.loadSecrets()
    assert.equal(h.rt.secretValue(NAME) === value, true)
  }
})

test('a broken mapping file on a cold start is still read when there is no typed file', async t => {
  const home = tempHome(t)
  writeFileSync(join(home, 'vault-sources.json'), 'invalid-fixture')
  const h = await start(home)
  assert.match(await h.use(), needsName)
  await h.assertNoRead()
  assert.equal(h.reads(), 0)
  assertEmptySourceView((await h.view()).secretSources, true)
})

test('source writes refuse while the service is off', async t => {
  const home = tempHome(t)
  setTyped(home, [typed(NAME, fresh()), typed(SESSION_KEY, fresh(), { session: SESSION, scope: [] })])
  setSources(home, { SECOND_KEY: mapping() })
  const files = ['secrets.json', 'vault-sources.json'].map(file => join(home, file))
  const before = files.map(file => readFileSync(file))
  const h = await start(home)
  await refusalOf(h.call('secret-source-set', { name: 'VAULT_KEY', ...mapping() }), VAULT_WRITE_OFF)
  assert.deepEqual(files.map(file => readFileSync(file)), before)
})

test('source writes enforce exact names, typed occupancy and one connection', async t => {
  const home = tempHome(t)
  setTyped(home, [typed(NAME, fresh()), typed(SESSION_KEY, fresh(), { session: SESSION, scope: [] })])
  const h = await start(home, { service: true })
  const write = { name: 'VAULT_KEY', ...mapping() }
  for (const name of [NAME, SESSION_KEY]) await refusalOf(h.call('secret-source-set', { ...write, name }), typedWrite(name))
  const badName = 'A name uses capitals, digits, and underscores, and starts with a letter'
  await refusalOf(h.call('secret-source-set', { ...write, name: 'vault-key' }), badName)
  await refusalOf(h.call('secret-source-clear', { name: '$DSH_SECRET_VAULT_KEY' }), badName)
  const answer = await h.call('secret-source-set', { ...write, provider: 'ignored', value: fresh() })
  assert.equal(answer.ok, true)
  assert.deepEqual(answer.value, {
    name: 'VAULT_KEY', scope: [MEMBER], purpose: 'Vault fixture', requestedBy: null,
    createdAt: answer.value.createdAt, updatedAt: answer.value.updatedAt, definedTwice: false,
  })
  const file = join(home, 'vault-sources.json')
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(stored, { version: 1, sources: { VAULT_KEY: mapping({
    createdAt: answer.value.createdAt, updatedAt: answer.value.updatedAt,
  }) } })
  await refusalOf(h.call('secret-source-set', { ...write, name: 'OTHER_KEY', connection: 'other-fixture' }),
    'The first cut supports one Bitwarden connection.')
  await h.rt.forgetBotSecrets(MEMBER)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).sources.VAULT_KEY.scope, [])
})

test('source-set refuses while typed occupancy is unreadable', async t => {
  const home = tempHome(t)
  mkdirSync(join(home, 'secrets.json'))
  const h = await start(home, { service: true })
  const response = await h.call('secret-source-set', { name: NAME, ...mapping() })
  assert.equal(response.ok, false)
  assert.match(response.error.message, /^The secrets file could not be read/)
  assertEmptySourceView((await h.view()).secretSources, false)
})

test('clear refuses with the service off and leaves the mapping unchanged', async t => {
  const home = tempHome(t)
  setSources(home, { [NAME]: mapping() })
  const file = join(home, 'vault-sources.json')
  const before = readFileSync(file)
  const h = await start(home)
  await refusalOf(h.call('secret-source-clear', { name: NAME }), VAULT_WRITE_OFF)
  assert.deepEqual(readFileSync(file), before)
})

test('clear works with the service on and preserves broken mapping bytes', async t => {
  const home = tempHome(t)
  setSources(home, { [NAME]: mapping() })
  const h = await start(home, { service: true })
  assert.equal((await h.call('secret-source-clear', { name: NAME })).ok, true)
  const file = join(home, 'vault-sources.json')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).sources, {})
  writeFileSync(file, 'broken fixture')
  await refusalOf(h.call('secret-source-clear', { name: NAME }), BROKEN)
  assert.equal(readFileSync(file, 'utf8'), 'broken fixture')
})

async function intercept(t, object, key, replacement, task) {
  const original = object[key]
  const mock = t.mock.method(object, key, (...args) => replacement(original, ...args))
  syncBuiltinESMExports()
  try {
    const result = task()
    if (result?.then) await result
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
}

const failRenameTo = path => (rename, source, target) => {
  if (target === path) throw Object.assign(new Error('fixture write failure'), { code: 'EISDIR' })
  return rename(source, target)
}

test('failed clear keeps the reservation and failed set rolls back its reservation', async t => {
  const home = tempHome(t)
  setTyped(home, [typed(NAME, fresh())])
  setSources(home, { [NAME]: mapping() })
  const h = await start(home, { service: true })
  const file = join(home, 'vault-sources.json')
  const before = readFileSync(file)
  await intercept(t, fs, 'renameSync', failRenameTo(file), async () => {
    await assert.rejects(h.rt.secretEndpoint('secret-source-clear', { name: NAME }), { code: 'EISDIR' })
    assert.equal(h.rt.secretHeldReason(NAME), dual(NAME))
    assert.equal(h.rt.secretValue(NAME), undefined)
    await assert.rejects(h.rt.secretEndpoint('secret-source-set', { name: 'NEW_KEY', ...mapping() }), { code: 'EISDIR' })
    assert.equal(h.rt.secretSourceReason('NEW_KEY'), undefined)
  })
  assert.deepEqual(readFileSync(file), before)
})

test('failed typed deletion followed by queued mapping set checks the typed file on disk', async t => {
  const home = tempHome(t)
  setTyped(home, [typed(NAME, fresh())])
  const h = await start(home, { service: true })
  const path = join(home, STORE_FILE)
  for (let attempt = 0; attempt < 100 && (!existsSync(path) || existsSync(join(home, 'secrets.json'))); attempt++) await delay(10)
  assert.equal(existsSync(join(home, 'secrets.json')), false)
  const before = readFileSync(path)
  // Deleting the last key publishes the journal before replacing the sealed store.
  await intercept(t, fs, 'renameSync', failRenameTo(join(home, STORE_PENDING)), async () => {
    const removal = h.rt.secretEndpoint('secret-delete', { name: NAME })
    const mappingWrite = h.rt.secretEndpoint('secret-source-set', { name: NAME, ...mapping() })
    await Promise.all([
      assert.rejects(removal, { code: 'bot/refused', message: 'Not saved; it applies until the app restarts.' }),
      assert.rejects(mappingWrite, { message: typedWrite(NAME) }),
    ])
  })
  assert.deepEqual(readFileSync(path), before)
  assert.deepEqual(h.rt.secretSourcesView().rows, [])
})

test('two simultaneous clears survive a restart', async t => {
  const home = tempHome(t)
  setSources(home, { [NAME]: mapping(), SECOND_KEY: mapping() })
  const h = await start(home, { service: true })
  assert.deepEqual(await Promise.all([NAME, 'SECOND_KEY'].map(name => h.rt.secretEndpoint('secret-source-clear', { name }))), [true, true])
  await h.dispose()
  const restarted = await start(home)
  assert.deepEqual(restarted.rt.secretSourcesView(), { broken: false, rows: [] })
})

test('a reader withholds shell values and checks a new mapping before source access', async t => {
  const home = tempHome(t)
  const value = fresh()
  setTyped(home, [typed(NAME, value)])
  json(join(home, 'state.lock'), { pid: process.ppid, host: hostname(), token: 'fixture-writer' })
  const h = await start(home, { service: true })
  assert.ok(h.rt.readOnly())
  const original = h.declared()
  assert.ok(original.variables.DSH_SECRET_SAMPLE_KEY)
  assert.deepEqual(h.env(), {})
  assert.equal(h.rt.secretValue(NAME) === value, true)
  setSources(home, { [NAME]: mapping() })
  await h.assertNoRead()
  assert.equal(h.rt.secretHeldReason(NAME), dual(NAME))
  assert.equal(h.rt.secretValue(NAME), undefined)
  await assert.rejects(h.rt.secretEndpoint('secret-source-clear', { name: NAME }), { message: h.rt.readOnly() })
})

test('mapping reads bracket the typed read, retry once and fail closed on a second mismatch', async t => {
  const home = tempHome(t)
  const value = fresh()
  setTyped(home, [typed(NAME, value)])
  setSources(home, {})
  json(join(home, 'state.lock'), { pid: process.ppid, host: hostname(), token: 'fixture-writer' })
  const h = await start(home, { service: true })
  const file = join(home, 'vault-sources.json')
  const empty = Buffer.from(JSON.stringify({ version: 1, sources: {} }))
  const reserved = Buffer.from(JSON.stringify({ version: 1, sources: { [NAME]: mapping() } }))
  const read = async (snapshots, task) => {
    const order = []
    let result
    await intercept(t, fs, 'readFileSync', (original, path, ...args) => {
      if (path === file) { order.push('mapping'); return snapshots.shift() }
      if (path === join(home, 'secrets.json')) order.push('typed')
      return original(path, ...args)
    }, () => { result = task() })
    assert.deepEqual(order, ['mapping', 'typed', 'mapping', 'mapping', 'typed', 'mapping'])
    assert.equal(snapshots.length, 0)
    return result
  }
  await read([reserved, empty, reserved, reserved], () => {
    void h.rt.loadSecrets()
    assert.equal(h.rt.secretHeldReason(NAME), dual(NAME))
    assert.deepEqual(h.env(), {})
  })
  writeFileSync(file, reserved)
  await h.rt.loadSecrets()
  const afterRetry = await read([empty, reserved, empty, reserved], () => {
    void h.rt.loadSecrets()
    return h.rt.secretHeldReason(NAME)
  })
  assert.equal(afterRetry, BROKEN)
  writeFileSync(file, empty)
  await h.rt.loadSecrets()
  assert.equal(h.rt.secretValue(NAME) === value, true)
})

test('adding a typed side changes the live key at the same team revision', async t => {
  const home = tempHome(t)
  setSources(home, { [NAME]: mapping() })
  const h = await start(home)
  const first = await h.view()
  const file = join(home, 'vault-sources.json')
  const bytes = readFileSync(file)
  assert.equal(first.secretSources.rows[0].definedTwice, false)
  setTyped(home, [typed(NAME, fresh())])
  const second = await h.view({ since: first.revision, live: first.liveKey })
  assert.equal(second.unchanged, true)
  assert.equal(second.revision, first.revision)
  assert.notEqual(second.liveKey, first.liveKey)
  assert.equal(second.secretSources.rows[0].definedTwice, true)
  assert.deepEqual(readFileSync(file), bytes)
})

test('disconnect keeps both typed rows with the Vault off and removes only the dual typed copy with the Vault on', async t => {
  const id = 'notion'
  const heldName = keySecretOf(id)
  const dualName = tokenSecretOf(id)
  const seed = async () => {
    const home = tempHome(t, { connectors: { [id]: { connectedAt: 1 } } })
    await setSealedTyped(home, [typed(heldName, 'pin'), typed(dualName, fresh())])
    setSources(home, { [dualName]: mapping() })
    return home
  }
  const storedNames = home => {
    const storage = createSecretStore(home, { service: () => undefined })
    return [...storage.view(storage.snapshot()).rows.keys()].sort()
  }

  const home = await seed()
  const h = await start(home)
  assert.equal(h.rt.secretStored(heldName), true)
  assert.equal(h.rt.secretStored(dualName), true)
  assert.equal((await h.call('connector-disconnect', { id })).ok, true)
  assert.equal(h.rt.state.connectors?.[id], undefined)
  assert.deepEqual(storedNames(home), [heldName, dualName].sort())
  assert.equal(h.rt.secretStored(heldName), true)
  assert.equal(h.rt.secretStored(dualName), true)
  assert.equal(h.rt.secretSourceReason(dualName), dual(dualName))

  const homeWithVault = await seed()
  const attached = await start(homeWithVault, { service: true })
  assert.equal(attached.rt.secretStored(heldName), false)
  assert.equal(attached.rt.secretStored(dualName), true)
  assert.equal((await attached.call('connector-disconnect', { id })).ok, true)
  assert.equal(attached.rt.state.connectors?.[id], undefined)
  assert.deepEqual(storedNames(homeWithVault), [heldName])
  assert.equal(attached.rt.secretStored(heldName), false)
  assert.equal(attached.rt.secretStored(dualName), false)
  assert.equal(attached.rt.secretSourceReason(dualName), `${dualName} comes from a vault, and this version of the Bot team cannot use vault secrets yet.`)
})

test('custom connectors with missing keys are refused before dispatch with the Vault off', async t => {
  const home = tempHome(t)
  setSources(home, { [NAME]: mapping() })
  let loads = 0
  const h = await start(home, { services: { loader: { import: async () => { loads++; assert.fail('must not mount') } } } })
  const headers = { Authorization: 'Bearer $DSH_SECRET_UNMAPPED_KEY' }
  const connectors = h.rt.state.connectors
  h.rt.state.connectors = { fixture: { custom: { url: 'https://fixture.invalid', headers } } }
  const { upstreamOf } = h.rt.connectorsInternals
  try {
    assert.equal(h.rt.secretSourceReason('UNMAPPED_KEY'), undefined)
    assert.equal(upstreamOf('fixture'), undefined)
    assert.equal(loads, 0)
    headers.Authorization = 'Bearer $DSH_SECRET_SAMPLE_KEY'
    assert.equal(h.rt.secretSourceReason(NAME), off(NAME))
    assert.equal(upstreamOf('fixture'), undefined)
  } finally { h.rt.state.connectors = connectors }
  await h.rt.connectorEndpoint('connector-add', { name: 'Fixture Connector', command: 'unused', env: { AUTH: '$DSH_SECRET_SAMPLE_KEY' } })
  await h.rt.connectorEndpoint('connector-add', {
    name: 'Fixture Remote', url: 'https://fixture.invalid', headers: { Authorization: 'Bearer $DSH_SECRET_SAMPLE_KEY' },
  })
  assert.equal(loads, 0)
  assert.equal(h.rt.connectorsInternals.gateways.gw, null)
  const { connectors: rows } = h.rt.connectorsView()
  for (const name of ['Fixture Connector', 'Fixture Remote']) {
    const row = rows.find(row => row.name === name)
    assert.ok(row, name)
    assert.equal(row.state, 'off', name)
    assert.equal(row.custom, true, name)
    for (const field of ['key', 'value', 'headers', 'env']) {
      assert.equal(Object.hasOwn(row, field), false, `${name}.${field}`)
    }
  }
})

test('custom connectors with missing keys are refused before dispatch when the mapping file is broken', async t => {
  const home = tempHome(t)
  writeFileSync(join(home, 'vault-sources.json'), 'broken fixture')
  let loads = 0
  const h = await start(home, { services: { loader: { import: async () => { loads++; assert.fail('must not dispatch') } } } })
  const connectors = h.rt.state.connectors
  h.rt.state.connectors = {
    fixture: { custom: { url: 'https://fixture.invalid', headers: { Authorization: 'Bearer $DSH_SECRET_SAMPLE_KEY' } } },
  }
  try {
    assert.equal(h.rt.secretSourceReason(NAME), BROKEN)
    assert.equal(h.rt.connectorsInternals.upstreamOf('fixture'), undefined)
  } finally { h.rt.state.connectors = connectors }
  await h.rt.connectorEndpoint('connector-add', {
    name: 'Fixture Connector', command: 'unused', env: { AUTH: '$DSH_SECRET_SAMPLE_KEY' },
  })
  await h.rt.connectorEndpoint('connector-add', {
    name: 'Fixture Remote', url: 'https://fixture.invalid', headers: { Authorization: 'Bearer $DSH_SECRET_SAMPLE_KEY' },
  })
  assert.equal(loads, 0)
  assert.equal(h.rt.connectorsInternals.gateways.gw, null)
  const { connectors: rows } = h.rt.connectorsView()
  for (const name of ['Fixture Connector', 'Fixture Remote']) {
    const row = rows.find(row => row.name === name)
    assert.ok(row, name)
    assert.equal(row.state, 'off', name)
    assert.equal(row.custom, true, name)
    for (const field of ['key', 'value', 'headers', 'env']) {
      assert.equal(Object.hasOwn(row, field), false, `${name}.${field}`)
    }
  }
})

test('the private-Bot file guard protects vault-sources.json even inside an open folder', async t => {
  const home = tempHome(t)
  setSources(home, { [NAME]: mapping() })
  const h = await start(home)
  h.rt.teamFolder = () => home
  const execute = file => h.guard({
    name: 'read', arguments: { file_path: join(home, file) }, agent: { id: MAIN, session: { header: { cwd: home } } },
  }, async () => true)
  assert.equal(await execute('ordinary-fixture.txt'), true)
  await assert.rejects(execute('vault-sources.json'), /private Bot/)
})

test('a reading host asks for the name of a saved key instead of refusing a card', async t => {
  const home = tempHome(t)
  setTyped(home, [typed(NAME, fresh())])
  json(join(home, 'state.lock'), { pid: process.ppid, host: hostname(), token: 'fixture-writer' })
  const h = await start(home, { service: true })
  assert.ok(h.rt.readOnly())
  assert.match(await h.ask(), needsName)
  assert.deepEqual((await h.view()).secretRequests, {})
})
