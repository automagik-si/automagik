import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { install as installIm } from '../src/host/im/index.js'
import { STORE_FILE } from '../src/host/secret-store.js'
import { STORE_PENDING } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { namedVaultUse } from './fixtures/named-vault-use.mjs'

const bot = 'fixture-bot'
const connection = 'fixture-provider'
const savedName = 'PERSONAL_KEY'
const copiedName = 'COPIED_KEY'
const hermesName = 'HERMES_REMOTE_CREDENTIAL'
const files = ['secrets.json', 'secret-store.json', 'secret-store-key', 'secret-store-pending.json', 'vault-sources.json']
const canary = () => randomBytes(20).toString('hex')
const gate = /(?:Vault is off|Install Vault|Vault is not installed|Vault.*turn)/i

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function holdStoreCleanup(t, home) {
  const tempPrefix = `${join(home, STORE_FILE)}.`
  const { promise: cleaning, resolve: startCleanup } = Promise.withResolvers()
  const { promise: cleanupAllowed, resolve: allowCleanup } = Promise.withResolvers()
  const unlink = fsPromises.unlink
  const cleanup = t.mock.method(fsPromises, 'unlink', async file => {
    if (typeof file === 'string' && file.startsWith(tempPrefix) && file.endsWith('.tmp')) {
      startCleanup(true)
      await cleanupAllowed
    }
    return unlink(file)
  })
  syncBuiltinESMExports()
  return {
    cleaning, allowCleanup,
    restore() {
      cleanup.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

async function setup(t, { legacy = false, attached = false, installed = attached, keychain = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'vault-gate-'))
  const value = canary()
  const window = randomBytes(32).toString('hex')
  const environment = {
    AUTOMAGIK_APP_BROWSER: '1',
    AUTOMAGIK_WINDOW_DIGEST: createHash('sha256').update(window).digest('hex'),
  }
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]))
  Object.assign(process.env, environment)
  const send = process.send
  process.send = () => true
  const team = {
    version: 1, revision: 1, mainBotIds: [bot], rooms: {}, exchanges: [], questions: {},
    bots: { [bot]: { id: bot, sessionId: bot, name: 'Fixture', role: 'Coordinator', createdAt: 1 } },
  }
  if (legacy) {
    team.secretRequests = { [bot]: [{ id: 'legacy-fill', sessionId: bot, kind: 'fill', status: 'pending',
      name: 'NEW_KEY', purpose: 'Fixture', askedAt: Date.now() }] }
    team.connectors = { named: { custom: { name: 'Named', url: 'https://fixture.invalid/',
      headers: { Authorization: '$DSH_SECRET_PERSONAL_KEY' } } } }
    writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1,
      secrets: [savedName, hermesName].map(name => ({ name, value, scope: 'all' })) }), { mode: 0o600 })
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const keyPath = join(home, 'secret-store-key')
  const services = { pluginManager: { listBundles: async () => installed
    ? [{ name: '@automagik/vault-dsh', installed: true }] : [] } }
  const ctx = fakeContext({ services })
  let accept, remove
  ctx.inject = (names, mount) => {
    if (Array.isArray(names) && names.length === 1 && names[0] === 'secretSources') {
      accept = service => mount({ secretSources: service, effect(setup) { remove = setup() } })
    }
  }
  const shell = namedVaultUse(ctx, { id: bot, cwd: home, name: savedName, value })
  let read = async () => ({ ok: true, fresh: true, value })
  let reads = 0
  const keys = new Map()
  const provider = {
    freshBitwardenRead: 1,
    activeConnection: () => ({ provider: 'bitwarden', connection }),
    status: () => ({ state: 'unlocked' }),
    read: (...args) => { reads++; return read(...args) },
    async storeKey({ create, keyId }) {
      if (!keychain) return { ok: false, code: 'keychain' }
      if (create) keys.set(keyId, randomBytes(32))
      return keys.has(keyId) ? { ok: true, bytes: keys.get(keyId) } : { ok: true, absent: true }
    },
    async dropStoreKey({ keyId, check }) { check(); keys.delete(keyId); return { ok: true } },
  }
  let route
  ctx.connection.fetch.register = entry => { route = entry; return () => {} }
  ctx.sessions = { flush: async () => {} }
  const detach = () => { const stop = remove; remove = undefined; return stop?.() }
  const attach = () => { installed = true; accept(provider) }
  t.after(async () => {
    await detach()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
    if (send === undefined) delete process.send
    else process.send = send
    for (const [name, original] of Object.entries(previous)) {
      if (original === undefined) delete process.env[name]
      else process.env[name] = original
    }
  })
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  installIm(rt)
  if (attached) attach()
  await rt.load()
  await rt.loadSecrets()
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST', headers: { 'x-automagik-window': window }, body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const state = async () => {
    const answer = await call('state')
    assert.equal(answer.ok, true)
    return answer.value
  }
  const proof = async () => {
    const { teamTag, storeId, storeRev } = (await state()).secretSources.store
    return { teamTag, storeId, storeRev }
  }
  const save = async name => call('secret-set', { name, value, store: await proof() })
  const inventory = () => Object.fromEntries(files.flatMap(name => {
    const path = join(home, name)
    return existsSync(path) ? [[name, createHash('sha256').update(readFileSync(path)).digest('hex')]] : []
  }))
  return { ...shell, home, rt, value, keyPath, keys, attach, detach, call, state, proof, save, inventory,
    setInstalled: value => { installed = value }, setRead: next => { read = next }, reads: () => reads }
}

function holdInitialJournalCleanup(t, home) {
  const storePrefix = `${join(home, STORE_FILE)}.`
  const pendingPrefix = `${join(home, STORE_PENDING)}.`
  const { promise: cleaning, resolve: startCleanup } = Promise.withResolvers()
  const { promise: cleanupAllowed, resolve: allowCleanup, reject: failCleanup } = Promise.withResolvers()
  const unlink = fsPromises.unlink
  const open = fsPromises.open
  let storeCleaned = false
  let held = false
  const unlinkMock = t.mock.method(fsPromises, 'unlink', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(storePrefix) && file.endsWith('.tmp')) storeCleaned = true
    return unlink(file, ...args)
  })
  const openMock = t.mock.method(fsPromises, 'open', async (file, ...args) => {
    if (!held && storeCleaned && typeof file === 'string' && file.startsWith(pendingPrefix) && file.endsWith('.tmp')) {
      held = true
      startCleanup(true)
      await cleanupAllowed
    }
    return open(file, ...args)
  })
  syncBuiltinESMExports()
  return {
    cleaning, allowCleanup, failCleanup,
    restore() {
      openMock.mock.restore()
      unlinkMock.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

test('the first keychain save is masked from the moment it is confirmed while its journal cleanup is pending', async t => {
  // On 822e40475 the diagnostic mask is undefined and model fields still contain the confirmed value.
  const h = await setup(t, { attached: true, keychain: true })
  const name = 'FIRST_KEYCHAIN_KEY'
  const cleanup = holdInitialJournalCleanup(t, h.home)
  const saving = h.rt.settingsSecretEndpoint('secret-set', { name, value: h.value, scope: [], store: h.rt.secretStoreView() })
  try {
    assert.equal(await Promise.race([cleanup.cleaning, saving.then(() => false)]), true)
    assert.equal(h.rt.connectorDiagnosticRedactor()?.(h.value), '[secret:FIRST_KEYCHAIN_KEY]')
    const messages = [{ role: 'user', content: [{ type: 'text', text: h.value }] }]
    assert.equal(JSON.stringify(h.rt.redactModelFields({ messages })).includes(h.value), false)
    assert.equal(h.rt.secretValue(name) === h.value, true)
    cleanup.allowCleanup()
    await saving
  } finally {
    cleanup.allowCleanup()
    await Promise.allSettled([saving])
    cleanup.restore()
  }
})

test('the first keychain save is masked from the moment it is confirmed even when its journal cleanup fails', async t => {
  // On 822e40475 the diagnostic mask is undefined after the journal failure.
  const h = await setup(t, { attached: true, keychain: true })
  const name = 'FIRST_KEYCHAIN_KEY'
  const cleanup = holdInitialJournalCleanup(t, h.home)
  const saving = h.rt.settingsSecretEndpoint('secret-set', { name, value: h.value, scope: [], store: h.rt.secretStoreView() })
  try {
    assert.equal(await Promise.race([cleanup.cleaning, saving.then(() => false)]), true)
    cleanup.failCleanup(Object.assign(new Error('fixture journal failure'), { code: 'EIO' }))
    await assert.rejects(saving, { code: 'EIO' })
    assert.equal(h.rt.connectorDiagnosticRedactor()?.(h.value), '[secret:FIRST_KEYCHAIN_KEY]')
    assert.equal(h.rt.secretValue(name) === h.value, true)
  } finally {
    cleanup.allowCleanup()
    await Promise.allSettled([saving])
    cleanup.restore()
  }
})

async function refused(h, endpoint, payload) {
  const answer = await h.call(endpoint, payload)
  assert.equal(answer.ok, false, endpoint + ' must refuse')
  assert.match(answer.error.message, gate)
}

test('never installed: Settings, FILL and feature writers cannot store or use values', async t => {
  const h = await setup(t, { legacy: true })
  const before = h.inventory()
  const proof = await h.proof()
  await refused(h, 'secret-set', { name: 'NEW_KEY', value: h.value, store: proof })
  await refused(h, 'secret-set', { requestId: 'legacy-fill', value: h.value, store: proof })
  await assert.rejects(() => h.rt.connectorEndpoint('mail-account-add', {
    address: 'fixture@example.test', password: h.value,
  }), gate)
  await assert.rejects(() => h.rt.connectorEndpoint('connector-connect', {
    id: 'notion', token: h.value,
  }), gate)
  await assert.rejects(() => h.rt.imEndpoint('im-add', { platform: 'telegram', botId: bot, fields: { token: h.value } }), gate)
  const state = await h.state()
  assert.equal(state.secrets.find(row => row.name === savedName).unavailable, true)
  assert.equal(h.rt.secretValue(hermesName), undefined, 'Remote Hermes uses the same stored-credential boundary')
  const named = h.rt.connectorsView().connectors.find(row => row.name === 'Named')
  assert.equal(h.rt.connectorsInternals.upstreamOf(named.id), undefined)
  await h.send()
  assert.equal(await h.use(), "I can't use PERSONAL_KEY: Vault is not installed.")
  await h.assertNoRead()
  assert.deepEqual(h.inventory(), before)
  assert.equal(existsSync(h.keyPath), false)
  assert.equal(h.reads(), 0)
})

for (const keychain of [false, true]) test('Vault OFF preserves data and refuses stale Settings actions · ' + (keychain ? 'keychain' : 'file'), async t => {
  const h = await setup(t, { attached: true, keychain })
  assert.equal((await h.save(savedName)).ok, true)
  const imported = await h.call('secret-import', {
    store: await h.proof(), connection, items: [{ name: copiedName, item: randomUUID(), field: 'login.password' }],
  })
  assert.equal(imported.ok, true, imported.error?.message)
  const id = (await h.state()).secretSources.store.sources[0].id
  const store = await h.proof()
  await h.send()
  await h.assertRead()
  if (keychain) assert.ok(h.keys.size > 0)
  else assert.equal(existsSync(h.keyPath), true)
  const before = h.inventory()
  const reads = h.reads()
  await h.detach()
  for (const installed of [true, false]) {
    h.setInstalled(installed)
    for (const [endpoint, data] of [
      ['secret-delete', { name: savedName }], ['secret-update', { name: savedName, scope: [] }],
      ['secret-import-update', { sourceId: id }], ['secret-import-remove', { sourceId: id }],
    ]) await refused(h, endpoint, { ...data, store })
    assert.deepEqual(h.inventory(), before)
    assert.equal(h.reads(), reads)
    assert.equal(h.rt.secretValue(savedName), undefined)
    assert.equal(h.rt.secretValue(copiedName), undefined)
    assert.equal(await h.use(), installed ? "I can't use PERSONAL_KEY: Vault is off." : "I can't use PERSONAL_KEY: Vault is not installed.")
  }
  h.attach()
  await h.rt.loadSecrets()
  assert.equal(h.rt.secretValue(copiedName) === h.value, true)
  await h.assertRead()
})

test('a keychain store keeps the other keys usable while one key is deleted', async t => {
  // On 4064a3566 the first assertion for the remaining key fails because the cache stamp is stale.
  const h = await setup(t, { attached: true, keychain: true })
  const other = 'OTHER_KEY'
  assert.equal((await h.save(savedName)).ok, true)
  assert.equal((await h.save(other)).ok, true)
  assert.equal((await h.state()).secretSources.store.keyStore, 'keychain')
  const store = await h.proof()
  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, h.home)
  const deleting = h.call('secret-delete', { name: savedName, store })
  try {
    assert.equal(await Promise.race([cleaning, deleting.then(() => false)]), true)
    assert.equal(h.rt.secretValue(other), h.value)
    assert.equal(h.rt.secretValue(savedName), undefined)
    allowCleanup()
    const answer = await deleting
    assert.equal(answer.ok, true, answer.error?.message)
    assert.equal(h.rt.secretValue(other), h.value)
    assert.equal(h.rt.secretValue(savedName), undefined)
  } finally {
    allowCleanup()
    await Promise.allSettled([deleting])
    restore()
  }
})

test("Vault detached during a save's window refuses at once", async t => {
  // All assertions pass on 4064a3566. The in-window assertions catch stored values served after detach.
  const h = await setup(t, { attached: true })
  assert.equal((await h.save(savedName)).ok, true)
  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, h.home)
  const saving = h.save('OTHER_KEY')
  try {
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    await h.detach()
    assert.equal(h.rt.secretValue(savedName), undefined)
    assert.equal(h.rt.capabilitySecretAvailable(savedName), false)
    allowCleanup()
    await Promise.allSettled([saving])
    assert.equal(h.rt.secretValue(savedName), undefined)
    assert.equal(h.rt.capabilitySecretAvailable(savedName), false)
  } finally {
    allowCleanup()
    await Promise.allSettled([saving])
    restore()
  }
})

test('losing the Vault attachment during a provider await cannot commit a copy', async t => {
  const h = await setup(t, { attached: true })
  const entered = deferred(), release = deferred()
  h.setRead(() => {
    entered.resolve()
    return release.promise
  })
  const before = h.inventory()
  const operation = h.call('secret-import', {
    store: await h.proof(), connection, items: [{ name: copiedName, item: randomUUID(), field: 'login.password' }],
  })
  await Promise.race([entered.promise, operation.then(answer => assert.fail(answer.error?.message ?? 'the provider read was not reached'))])
  try {
    await h.detach()
  } finally {
    release.resolve({ ok: true, fresh: true, value: h.value })
  }
  assert.equal((await operation).ok, false)
  assert.deepEqual(h.inventory(), before)
})
