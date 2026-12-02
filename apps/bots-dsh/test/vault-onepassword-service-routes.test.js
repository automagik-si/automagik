import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { keychainIdentity } from '../../vault-dsh/src/keychain/index.js'
import { fakeToken, memoryKeychain } from '../../vault-dsh/test/fixtures/bws.mjs'
import { apply } from '../index.js'
import { copySourceId, createSecretStore, STORE_FILE, STORE_PENDING } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { namedVaultUse } from './fixtures/named-vault-use.mjs'

const onepassword = 'onepassword-service'
const manager = 'bitwarden-secrets'
const secretName = 'FIXTURE_KEY'
const credentialName = 'FIXTURE_CREDENTIAL'
const project = 'a'.repeat(26)
const passwordItem = `${project}/${'b'.repeat(26)}`
const credentialItem = `${project}/${'c'.repeat(26)}`
const managerAccount = 'bws:https://api.bitwarden.com#00000000-0000-0000-0000-000000000001#1234567890abcdef'
const onePasswordToken = () => ['ops', 'synthetic', randomBytes(16).toString('hex')].join('_')
const onePasswordIdentity = token => 'op1:' + createHash('sha256').update(token).digest('hex').slice(0, 32)
const fixtureValue = () => randomBytes(24).toString('hex')
const rate = "1Password's request limit was reached. Try again later."
const changed = 'The provider changed. Open Import again.'
const headers = { origin: 'http://localhost', host: 'localhost' }

function desktopHeaders(t) {
  const marker = randomBytes(32).toString('hex')
  const digest = createHash('sha256').update(marker).digest('hex')
  for (const [key, value] of Object.entries({ AUTOMAGIK_APP_BROWSER: '1', AUTOMAGIK_WINDOW_DIGEST: digest })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  const send = Object.getOwnPropertyDescriptor(process, 'send')
  process.send = () => true
  t.after(() => send ? Object.defineProperty(process, 'send', send) : delete process.send)
  return { ...headers, 'x-automagik-window': marker }
}

function fakeAdapter(provider, onActivate) {
  const calls = []
  let identity, activationId, refused
  const adapter = {
    managed: true, token: true, freshRead: 1,
    get identity() { return identity },
    get activationId() { return activationId },
    get refused() { return refused },
    availability: () => adapter.blocked,
    checkToken: ({ token }) => typeof token === 'string' && token.startsWith(['ops', ''].join('_'))
      && token.length <= 4096 && !/[\s\x00-\x1f\x7f]/.test(token),
    status: () => ({ state: identity === undefined ? 'locked' : 'unlocked' }),
    async activate({ token, verifyOnly = false, saved = false, signal }) {
      calls.push({ verifyOnly, saved })
      if (saved) refused = undefined
      if (verifyOnly) await adapter.retire()
      await onActivate?.({ token, verifyOnly, saved })
      if (signal?.aborted) return { ok: false, code: 'locked' }
      if (adapter.code !== undefined) {
        if (!verifyOnly && ['auth', 'no-project'].includes(adapter.code)) refused = adapter.code
        return { ok: false, code: adapter.code }
      }
      const next = provider === onepassword ? onePasswordIdentity(token) : managerAccount
      if (!verifyOnly) {
        identity = next
        activationId = Symbol()
        refused = undefined
      }
      return { ok: true, identity: next }
    },
    async retire() { identity = activationId = undefined; return true },
    async clearToken() { return { ok: await adapter.retire() } },
    async listItems() { return { ok: true, projects: [], items: [] } },
    async read() { return { ok: false, code: 'locked', fresh: true } },
  }
  return { adapter, calls }
}

async function mount(t, { saved = [], enabled = [manager, onepassword], copies = false, journal = false, desktop = false } = {}) {
  const windowHeaders = desktop ? desktopHeaders(t) : headers
  const home = mkdtempSync(join(tmpdir(), 'vault-op-host-'))
  const keychain = memoryKeychain()
  keychain.present = async id => ({ ok: true, present: keychain.entries.has(id) })
  const ctx = fakeContext({ services: { profileContext: { dir: home } } })
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(home, { recursive: true, force: true }) }
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, mainBotIds: ['fixture'],
    rooms: {}, exchanges: [], questions: {},
    bots: { fixture: { id: 'fixture', createdAt: 1, sessionId: 'fixture', name: 'Fixture', role: 'Coordinator' } } }))
  const journalPath = join(home, STORE_PENDING)
  if (journal) {
    writeFileSync(journalPath, JSON.stringify({ version: 1, rev: 1, entries: [],
      signout: { [manager]: { label: manager, expect: null, pending: false } } }), { mode: 0o600 })
  }

  const vaultURL = new URL('../../vault-dsh/index.js', import.meta.url).href
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    const fromVault = context.parentURL === vaultURL && specifier.startsWith('@deepseek-ai/')
    return nextResolve(specifier, fromVault ? { ...context, parentURL: import.meta.url } : context)
  } })
  try {
    const { apply: applyVault } = await import(vaultURL)
    applyVault(ctx, {}, { keychain })
  } finally { hook.deregister() }
  const vault = ctx.get('secretSources')
  const store = createSecretStore(home, { canWrite() {}, service: () => vault })
  const value = fixtureValue()
  const tokens = { [onepassword]: onePasswordToken(), [manager]: fakeToken() }
  const accounts = { [onepassword]: onePasswordIdentity(tokens[onepassword]), [manager]: managerAccount }
  const fixtureStore = createSecretStore(home, { canWrite() {}, service: () => undefined })
  let rows = new Map()
  let sources = {}
  if (copies) {
    const source = { provider: onepassword, connection: accounts[onepassword], updatedAt: 1 }
    const sourceId = copySourceId(source)
    rows = new Map([[secretName, { name: secretName, value, source: sourceId, scope: 'all',
      item: passwordItem, field: 'password', purpose: '', requestedBy: null,
      createdAt: 1, updatedAt: 1, importedAt: 1 }]])
    sources = { [sourceId]: source }
  }
  const connectionChanges = saved.map(provider => [provider, { account: accounts[provider], updatedAt: 1,
    value: { token: tokens[provider], ...(provider === manager ? { server: 'us' } : {}) } }])
  // Start with sealed fixtures even on a host that does not yet admit 1Password through writeConnection.
  if (rows.size > 0 || connectionChanges.length > 0) {
    await fixtureStore.save(fixtureStore.snapshot(), rows, { sources, connectionChanges })
  }

  const connection = provider => store.connection(store.snapshot(), provider)
  const fake = {
    [manager]: fakeAdapter(manager),
    [onepassword]: fakeAdapter(onepassword, async ({ token, verifyOnly, saved }) => {
      const record = await connection(onepassword)
      if (verifyOnly) assert.equal(record?.account === onePasswordIdentity(token), false)
      if (saved) {
        assert.equal(record?.account, onePasswordIdentity(token))
        assert.equal(record?.value.token === token, true)
        assert.deepEqual(Object.keys(record.value), ['token'])
      }
    }),
  }
  const unregister = new Map()
  const enable = provider => unregister.set(provider, vault.register(provider, fake[provider].adapter))
  const disable = async provider => {
    await unregister.get(provider)()
    unregister.delete(provider)
  }
  for (const provider of enabled) enable(provider)

  const named = namedVaultUse(ctx, { id: 'fixture', cwd: home, name: secretName, value })
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(args)
  let route
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/omni-ui') route = options
    return () => {}
  }
  ctx.sessions = { flush: async () => {} }
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  rt.deliver = async () => {}
  await rt.load()

  const call = async (endpoint, provider, payload, { proof = true } = {}) => {
    const response = await route.fetch(new Request('http://dsh.internal/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint, payload: { provider, ...payload } }), headers: proof ? windowHeaders : headers,
    }))
    if (endpoint !== 'secret-set') assert.equal(response.headers.get('cache-control'), 'no-store')
    const answer = await response.json()
    for (const token of Object.values(tokens)) assert.equal(JSON.stringify(answer).includes(token), false)
    return answer
  }
  const status = async provider => (await call('vault-status', provider)).value
  const mutate = async (endpoint, provider, payload) => {
    const { credentialRevision } = await status(provider)
    return call(endpoint, provider, { credentialRevision, store: rt.secretStoreView(), ...payload })
  }
  const copyAction = async (endpoint, payload, options) => {
    const { identity, registration, generation, connection } = await status(onepassword)
    return call(endpoint, onepassword, { identity, registration, generation, connection,
      store: rt.secretStoreView(), ...payload }, options)
  }
  return { home, fake, vault, rt, store, tokens, accounts, call, status, mutate, connection, enable, disable, named, warnings, keychain,
    copyAction, legacyManagerItem: keychainIdentity(ctx).item(manager),
    journal: () => existsSync(journalPath) ? readFileSync(journalPath) : undefined }
}

async function waitFor(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return
    await delay(10)
  }
  assert.fail('the provider did not reach the expected state')
}

test('1Password Connect verifies and saves before activation; Replace changes identity', async t => {
  const h = await mount(t, { enabled: [onepassword] })
  const set = token => h.mutate('vault-token-set', onepassword, { token })
  assert.deepEqual((await h.status(onepassword)).providers, [onepassword])
  const { adapter, calls } = h.fake[onepassword]
  adapter.code = 'auth'
  assert.equal((await set(h.tokens[onepassword])).error?.message, 'Wrong token.')
  adapter.code = 'no-project'
  assert.equal((await set(h.tokens[onepassword])).error?.message, 'This token sees no vault.')
  adapter.code = 'unavailable'
  assert.equal((await set(h.tokens[onepassword])).error?.message, 'The 1Password service account token could not be set.')
  adapter.code = 'rate'
  assert.equal((await set(h.tokens[onepassword])).error?.message, rate)
  assert.equal((await h.status(onepassword)).refused, undefined)
  assert.equal(await h.connection(onepassword), undefined)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 30_001)
  adapter.code = undefined
  assert.equal((await set(h.tokens[onepassword])).value, true)
  const first = await h.status(onepassword)
  assert.equal(first.connection, h.accounts[onepassword])
  assert.deepEqual(calls, [
    ...Array.from({ length: 5 }, () => ({ verifyOnly: true, saved: false })),
    { verifyOnly: false, saved: true },
  ])
  const replacement = onePasswordToken()
  assert.equal((await set(replacement)).value, true)
  const next = await h.status(onepassword)
  assert.equal(next.connection, onePasswordIdentity(replacement))
  assert.notEqual(next.credentialRevision, first.credentialRevision)
  assert.equal(h.warnings.flat().some(line => line.includes('(rate)')), true)
  assert.equal(JSON.stringify(h.warnings).includes(h.tokens[onepassword]), false)
  assert.equal(JSON.stringify(h.warnings).includes(replacement), false)
})

test('1Password status and Connect show the Cloud refusal before activation', async t => {
  const h = await mount(t, { enabled: [onepassword] })
  const cloud = '1Password is unavailable in Automagik Cloud.'
  h.fake[onepassword].adapter.blocked = 'cloud'
  assert.equal((await h.status(onepassword)).reason, cloud)
  t.mock.method(h.fake[onepassword].adapter, 'availability', () => undefined)
  const previous = process.env.AUTOMAGIK_GATE_CLOUD_WORKSPACE
  process.env.AUTOMAGIK_GATE_CLOUD_WORKSPACE = 'fixture'
  t.after(() => {
    if (previous === undefined) delete process.env.AUTOMAGIK_GATE_CLOUD_WORKSPACE
    else process.env.AUTOMAGIK_GATE_CLOUD_WORKSPACE = previous
  })
  assert.equal((await h.mutate('vault-token-set', onepassword, { token: h.tokens[onepassword] })).error?.message, cloud)
  assert.deepEqual(h.fake[onepassword].calls, [])
})

test('1Password restores its saved token after worker loss during a fresh read, unless locked', async t => {
  const h = await mount(t, { saved: [manager], desktop: true })
  await waitFor(() => h.vault.connectionOf(manager))
  const managerProof = h.vault.connectionOf(manager)
  const { adapter, calls } = h.fake[onepassword]
  const token = h.tokens[onepassword]
  assert.equal((await h.mutate('vault-token-set', onepassword, { token })).value, true)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let reads = 0
  adapter.read = async () => {
    reads++
    return { ok: false, code: 'unavailable', fresh: true }
  }
  const loseWorker = async () => {
    // Transport settles the pending read before it joins the worker and invalidates activation.
    const before = reads
    const answer = await h.copyAction('secret-import', { items: [{ name: secretName, item: passwordItem, field: 'password' }] })
    assert.equal(answer.ok, false)
    assert.equal(reads, before + 1)
    await adapter.retire()
  }
  await loseWorker()
  now += 29_999
  const waiting = await h.status(onepassword)
  assert.deepEqual([waiting.state, waiting.connected, waiting.refused], ['locked', true, undefined])
  assert.equal(calls.length, 2)
  now++
  await h.status(onepassword)
  await waitFor(() => h.vault.connectionOf(onepassword)?.identity === h.accounts[onepassword])
  assert.deepEqual(calls.at(-1), { verifyOnly: false, saved: true })
  assert.equal(calls.length, 3)

  await loseWorker()
  assert.equal((await h.call('vault-lock', onepassword)).value, true)
  now += 30_001
  assert.equal((await h.status(onepassword)).state, 'locked')
  await h.rt.secretEndpoint('secret-delete', { name: 'BARRIER_KEY' }).catch(() => {})
  assert.equal(calls.length, 3)
  assert.deepEqual(h.vault.connectionOf(manager), managerProof)
  assert.equal(h.fake[manager].calls.length, 1)
})

for (const [provider, other, newToken, wrongToken] of [
  [onepassword, manager, onePasswordToken, 'Wrong token.'],
  [manager, onepassword, fakeToken, 'Wrong token or region.'],
]) {
  test(`${provider} restores the previous saved token after two failed Replace previews`, async t => {
    const h = await mount(t, { saved: [other] })
    await waitFor(() => h.vault.connectionOf(other))
    const otherProof = h.vault.connectionOf(other)
    const { adapter, calls } = h.fake[provider]
    const set = token => h.mutate('vault-token-set', provider, { token, ...(provider === manager ? { server: 'us' } : {}) })
    assert.equal((await set(h.tokens[provider])).value, true)
    const before = await h.status(provider)
    const record = await h.connection(provider)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    adapter.code = 'auth'
    assert.equal((await set(newToken())).error?.message, wrongToken)
    now += 29_000
    assert.equal((await set(newToken())).error?.message, wrongToken)
    adapter.code = undefined
    assert.deepEqual(await h.connection(provider), record)
    now += 999
    const waiting = await h.status(provider)
    assert.deepEqual([waiting.state, waiting.connected, waiting.refused, waiting.credentialRevision],
      ['locked', true, undefined, before.credentialRevision])
    assert.equal(calls.length, 4)
    now++
    await h.status(provider)
    await waitFor(() => h.vault.connectionOf(provider)?.identity === before.identity)
    assert.deepEqual(calls.at(-1), { verifyOnly: false, saved: provider === onepassword })
    assert.equal(calls.length, 5)
    assert.deepEqual(h.vault.connectionOf(other), otherProof)
    assert.equal(h.fake[other].calls.length, 1)
  })
}

test('1Password restores the previous saved token when Replace fails before publication', async t => {
  const h = await mount(t, { enabled: [onepassword] })
  const set = token => h.mutate('vault-token-set', onepassword, { token })
  assert.equal((await set(h.tokens[onepassword])).value, true)
  const before = await h.status(onepassword)
  const record = await h.connection(onepassword)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const target = join(h.home, STORE_FILE)
  const rename = fs.renameSync
  let failed = false
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target) {
      failed = true
      throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' })
    }
    return rename(from, to)
  })
  const answer = await set(onePasswordToken())
  mock.mock.restore()
  assert.equal(answer.error?.message, 'The 1Password service account token could not be set.')
  assert.equal(failed, true)
  assert.deepEqual(await h.connection(onepassword), record)
  const { calls } = h.fake[onepassword]
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.at(-1), { verifyOnly: true, saved: false })
  const waiting = await h.status(onepassword)
  assert.deepEqual([waiting.state, waiting.credentialRevision], ['locked', before.credentialRevision])
  now += 30_000
  await h.status(onepassword)
  await waitFor(() => h.vault.connectionOf(onepassword)?.identity === before.identity)
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.at(-1), { verifyOnly: false, saved: true })
})

for (const [action, endpoint] of [['Lock', 'vault-lock'], ['Sign out', 'vault-signout']]) {
  test(`1Password ${action} cancels saved-token recovery after a failed Replace`, async t => {
    const h = await mount(t, { enabled: [onepassword] })
    const set = token => h.mutate('vault-token-set', onepassword, { token })
    assert.equal((await set(h.tokens[onepassword])).value, true)
    const record = await h.connection(onepassword)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const { adapter, calls } = h.fake[onepassword]
    adapter.code = 'auth'
    assert.equal((await set(onePasswordToken())).error?.message, 'Wrong token.')
    adapter.code = undefined
    assert.equal((await h.status(onepassword)).state, 'locked')
    assert.equal((await h.mutate(endpoint, onepassword)).value, true)
    now += 30_000
    assert.equal((await h.status(onepassword)).state, 'locked')
    await h.rt.secretEndpoint('secret-delete', { name: 'BARRIER_KEY' }).catch(() => {})
    assert.equal(calls.length, 3)
    assert.deepEqual(await h.connection(onepassword), endpoint === 'vault-lock' ? record : undefined)
  })
}

test('startup restores both token providers with their own saved identity', async t => {
  const h = await mount(t, { saved: [manager, onepassword] })
  for (const provider of [manager, onepassword]) {
    await waitFor(() => h.vault.connectionOf(provider)?.identity === h.accounts[provider])
    const status = await h.status(provider)
    assert.equal(status.state, 'unlocked')
    assert.equal(status.connection, h.accounts[provider])
    assert.deepEqual(status.providers, [manager, onepassword])
  }
})

for (const [provider, other] of [[onepassword, manager], [manager, onepassword]]) {
  test(`${provider} Lock, retry, refusal and re-registration are provider-local`, async t => {
    const h = await mount(t, { saved: [manager, onepassword] })
    await waitFor(() => h.vault.connectionOf(provider) && h.vault.connectionOf(other))
    const { adapter, calls } = h.fake[provider]
    const otherCalls = h.fake[other].calls
    const otherProof = h.vault.connectionOf(other)
    assert.equal((await h.call('vault-lock', provider)).value, true)
    assert.equal((await h.status(provider)).state, 'locked')
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    now += 30_001
    await h.status(provider)
    assert.equal(calls.length, 1)
    assert.deepEqual(h.vault.connectionOf(other), otherProof)

    // Re-registering lifts this provider's hold and attempts its saved token.
    adapter.code = provider === onepassword ? 'rate' : 'unavailable'
    await h.disable(provider)
    h.enable(provider)
    await waitFor(() => calls.length === 2)
    assert.equal((await h.status(provider)).refused, undefined)
    assert.equal(calls.length, 2)

    now += 29_999
    await h.status(provider)
    assert.equal(calls.length, 2)
    adapter.code = 'auth'
    now += 2
    await h.status(provider)
    await waitFor(async () => (await h.status(provider)).refused === true)
    assert.equal((await h.status(provider)).reason, 'Token expired or revoked.')
    assert.equal(calls.length, 3)
    now += 30_001
    await h.status(provider)
    assert.equal(calls.length, 3)
    assert.deepEqual(h.vault.connectionOf(other), otherProof)
    assert.equal(otherCalls.length, 1)

    adapter.code = undefined
    assert.equal((await h.mutate('vault-unlock', provider)).value, true)
    assert.equal((await h.status(provider)).connection, h.accounts[provider])
    assert.deepEqual(h.vault.connectionOf(other), otherProof)

    // Toggling the failed provider must leave a deliberate hold on the other one intact.
    assert.equal((await h.call('vault-lock', other)).value, true)
    await h.disable(provider)
    h.enable(provider)
    assert.equal((await h.status(other)).state, 'locked')
    assert.equal(otherCalls.length, 1)
  })
}

test('1Password registration resumes Secrets Manager migration after its Lock is released', async t => {
  const h = await mount(t, { saved: [onepassword] })
  await waitFor(() => h.vault.connectionOf(onepassword))
  assert.equal((await h.call('vault-lock', manager)).value, true)
  const legacy = { v: 1, token: h.tokens[manager], server: 'us' }
  h.keychain.entries.set(h.legacyManagerItem, Buffer.from(JSON.stringify(legacy)).toString('base64'))

  await h.disable(onepassword)
  // Wait for any migration queued by the registration change.
  await h.rt.secretEndpoint('secret-delete', { name: 'BARRIER_KEY' }).catch(() => {})
  assert.equal((await h.status(manager)).state, 'locked')
  assert.deepEqual(h.fake[manager].calls, [])
  assert.equal(h.keychain.entries.has(h.legacyManagerItem), true)

  // Unlock releases the hold, but the legacy token still needs to be migrated.
  assert.equal((await h.call('vault-unlock', manager)).error?.message,
    'The vault is locked. Unlock it in Settings › Vault and ask again; nothing was read.')
  h.enable(onepassword)
  await waitFor(() => !h.keychain.entries.has(h.legacyManagerItem) && h.vault.connectionOf(onepassword))
  assert.equal((await h.status(manager)).connection, h.accounts[manager])
  assert.equal((await h.status(onepassword)).connection, h.accounts[onepassword])
  assert.equal(h.fake[manager].calls.length, 2)
  assert.equal(h.fake[onepassword].calls.length, 2)
})

test('1Password registration preserves the pending Secrets Manager saved-token retry deadline', async t => {
  const h = await mount(t, { enabled: [manager], saved: [manager] })
  await waitFor(() => h.vault.connectionOf(manager))
  const { adapter, calls } = h.fake[manager]
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const settleMaintenance = () => h.rt.secretEndpoint('secret-delete', { name: 'BARRIER_KEY' }).catch(() => {})
  await h.disable(manager)
  adapter.code = 'unavailable'
  h.enable(manager)
  await waitFor(() => calls.length === 2)
  await settleMaintenance()

  now += 29_000
  h.enable(onepassword)
  await settleMaintenance()
  assert.equal((await h.status(manager)).state, 'locked')
  assert.equal(calls.length, 2)

  now += 1_000
  adapter.code = undefined
  await h.status(manager)
  await waitFor(() => h.vault.connectionOf(manager)?.identity === h.accounts[manager])
  assert.equal(calls.length, 3)
})

test('either Sign out preserves the other connection; 1Password leaves the manager journal byte-equal', async t => {
  const h = await mount(t, { saved: [manager, onepassword], journal: true, copies: true })
  await waitFor(() => h.vault.connectionOf(manager) && h.vault.connectionOf(onepassword))
  const originalJournal = h.journal()
  const originalManager = await h.connection(manager)
  const keychainCalls = h.keychain.calls.length
  assert.equal((await h.mutate('vault-token-clear', onepassword)).value, true)
  assert.equal(await h.connection(onepassword), undefined)
  assert.deepEqual(await h.connection(manager), originalManager)
  assert.deepEqual(h.journal(), originalJournal)
  assert.equal(h.keychain.calls.length, keychainCalls)

  assert.equal((await h.mutate('vault-token-set', onepassword, { token: h.tokens[onepassword] })).value, true)
  const originalOnePassword = await h.connection(onepassword)
  assert.equal((await h.mutate('vault-signout', manager)).value, true)
  assert.equal(await h.connection(manager), undefined)
  assert.deepEqual(await h.connection(onepassword), originalOnePassword)
  assert.deepEqual(JSON.parse(h.journal()).signout, JSON.parse(originalJournal).signout)
  const completedJournal = h.journal()
  assert.equal((await h.mutate('vault-signout', onepassword)).value, true)
  assert.deepEqual(h.journal(), completedJournal)
})

test('1Password Sign out keeps a usable copy; disabling the plugin refuses Bot delivery', async t => {
  const h = await mount(t, { enabled: [onepassword], saved: [onepassword], copies: true })
  await waitFor(() => h.vault.connectionOf(onepassword))
  const before = await h.status(onepassword)
  assert.equal((await h.mutate('vault-signout', onepassword)).value, true)
  assert.equal((await h.status(onepassword)).connected, false)
  assert.notEqual((await h.status(onepassword)).credentialRevision, before.credentialRevision)
  assert.equal(await h.connection(onepassword), undefined)
  assert.equal(h.journal(), undefined)

  await h.named.send()
  assert.equal(await h.named.use(), 'Use it as $DSH_SECRET_' + secretName + '.')
  await h.named.assertRead()
  await h.disable(onepassword)
  await h.named.send()
  assert.equal(await h.named.use(), 'There is no key named ' + secretName + '.')
  await h.named.assertNoRead()
  let deliveries = 0
  h.rt.ctx.tools.execute = async () => { deliveries++ }
  const tool = h.rt.teamTools.find(tool => tool.name === 'use_secret')
  assert.equal(await tool.execute({ name: secretName, command: 'echo "$DSH_SECRET_FIXTURE_KEY"' }, { agent: h.named.agent() }),
    'There is no key named ' + secretName + '.')
  assert.equal(deliveries, 0)
})

const itemFields = [
  { name: secretName, item: passwordItem, field: 'password' },
  { name: credentialName, item: credentialItem, field: 'credential' },
]
const confirmed = value => ({ ok: true, fresh: true, value })
const failed = code => ({ ok: false, fresh: true, code })

async function copyHost(t, { copies = false } = {}) {
  const h = await mount(t, { enabled: [onepassword], saved: [onepassword], desktop: true, copies })
  await waitFor(() => h.vault.connectionOf(onepassword))
  return h
}

test('1Password listing forwards vaults, main fields, copies and more', async t => {
  const h = await copyHost(t, { copies: true })
  const adapter = h.fake[onepassword].adapter
  const projects = [{ id: project, name: 'Fixture vault' }]
  const items = [
    { id: passwordItem, name: 'Fixture login', vault: project,
      fields: [{ id: 'password', label: 'Password' }, { id: 'notes', label: 'Notes' }] },
    { id: credentialItem, name: 'Fixture API credential', vault: project,
      fields: [{ id: 'credential', label: 'API credential' }] },
    { id: '00000000-0000-0000-0000-000000000001', name: 'Wrong item id', vault: project,
      fields: [{ id: 'password', label: 'Password' }] },
    { id: `${project}/${'d'.repeat(26)}`, name: 'No main field', vault: project,
      fields: [{ id: 'value', label: 'Value' }] },
  ]
  t.mock.method(adapter, 'listItems', async options => {
    assert.equal(options.connection, h.accounts[onepassword])
    if (options.project === undefined) return { ok: true, projects, items: [] }
    assert.equal(options.project, project)
    assert.equal(options.search, 'Fixture')
    return { ok: true, items, more: 7 }
  })
  const vaults = await h.call('vault-items', onepassword)
  assert.deepEqual(vaults.value?.projects, projects)
  assert.deepEqual(vaults.value?.items, [])
  const result = await h.call('vault-items', onepassword, { project, search: 'Fixture' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.items, [
    { id: passwordItem, name: 'Fixture login', vault: project,
      fields: [{ selector: 'password', label: 'Password' }], copies: [secretName] },
    { id: credentialItem, name: 'Fixture API credential', vault: project,
      fields: [{ selector: 'credential', label: 'API credential' }] },
  ])
  assert.equal(result.value.more, 7)
  assert.deepEqual({ identity: result.value.identity, registration: result.value.registration, generation: result.value.generation },
    h.vault.connectionOf(onepassword))
})

test('1Password listing, import and Update show the rate text without refusing the saved token', async t => {
  const h = await copyHost(t, { copies: true })
  const { adapter, calls } = h.fake[onepassword]
  let code = 'rate'
  t.mock.method(adapter, 'listItems', async () => failed(code))
  t.mock.method(adapter, 'read', async () => failed(code))
  const sourceId = copySourceId({ provider: onepassword, connection: h.accounts[onepassword] })
  const before = h.rt.secretStoreView()
  assert.equal((await h.call('vault-items', onepassword)).error?.message, rate)
  assert.equal((await h.copyAction('secret-import', { items: [itemFields[1]] })).error?.message, rate)
  assert.equal((await h.copyAction('secret-import-update', { sourceId })).error?.message, rate)
  assert.equal((await h.status(onepassword)).refused, undefined)
  assert.equal(calls.length, 1)
  assert.deepEqual(h.rt.secretStoreView(), before)
  code = 'auth'
  assert.equal((await h.call('vault-items', onepassword)).error?.message, 'Token expired or revoked.')
  assert.equal((await h.copyAction('secret-import-update', { sourceId })).error?.message, 'Token expired or revoked.')
})

test('1Password imports both listed selectors and refuses a taken name or item under a replacement token', async t => {
  const h = await copyHost(t)
  const adapter = h.fake[onepassword].adapter
  const values = [fixtureValue(), fixtureValue()]
  let identity = h.accounts[onepassword]
  const reads = t.mock.method(adapter, 'read', async (ref, { fresh }) => {
    assert.equal(fresh, true)
    assert.equal(ref.connection, identity)
    const index = itemFields.findIndex(({ item, field }) => ref.item === item && ref.field === field)
    assert.notEqual(index, -1)
    return confirmed(values[index])
  })
  const importItem = item => h.copyAction('secret-import', { items: [item] })
  for (const [index, item] of itemFields.entries()) {
    const result = await importItem(item)
    assert.deepEqual(result.value, { copied: 1, removed: 0, refused: 0 })
    assert.equal(h.rt.secretValue(item.name) === values[index], true)
    assert.equal(h.store.snapshot().doc.items[item.name].field, item.field)
  }
  assert.equal((await importItem({ ...itemFields[1], name: secretName })).error?.message,
    'Choose a name that is not already saved.')

  const replacement = onePasswordToken()
  assert.equal((await h.mutate('vault-token-set', onepassword, { token: replacement })).value, true)
  identity = onePasswordIdentity(replacement)
  assert.match((await importItem({ ...itemFields[0], name: 'DUPLICATE_ITEM' })).error?.message ?? '', /secrets changed/)
  assert.equal(reads.mock.callCount(), 2)
  assert.equal(h.rt.secretValue('DUPLICATE_ITEM'), undefined)
  t.mock.method(adapter, 'listItems', async () => ({ ok: true, items: [{ id: passwordItem, name: 'Fixture login', vault: project,
    fields: [{ id: 'password', label: 'Password' }] }] }))
  const listing = await h.call('vault-items', onepassword, { project })
  assert.equal(listing.value?.identity, identity)
  assert.deepEqual(listing.value?.items[0]?.copies, [secretName])
})

test('1Password Update keeps missing copies after Replace and writes only after every read is certain', async t => {
  const h = await copyHost(t, { copies: true })
  const adapter = h.fake[onepassword].adapter
  const credential = fixtureValue()
  const initialPassword = fixtureValue()
  let identity = h.accounts[onepassword]
  const answers = new Map([[passwordItem, confirmed(initialPassword)], [credentialItem, confirmed(credential)]])
  const reads = t.mock.method(adapter, 'read', async (ref, { fresh }) => {
    assert.equal(ref.connection, identity)
    assert.equal(fresh, true)
    return answers.get(ref.item)
  })
  const sourceId = copySourceId({ provider: onepassword, connection: identity })
  const update = () => h.copyAction('secret-import-update', { sourceId, provider: undefined })
  assert.deepEqual((await update()).value, { copied: 1, removed: 0, refused: 0 })
  assert.equal(h.rt.secretValue(secretName) === initialPassword, true)
  assert.deepEqual((await h.copyAction('secret-import', { items: [itemFields[1]] })).value, { copied: 1, removed: 0, refused: 0 })
  const replacement = onePasswordToken()
  assert.equal((await h.mutate('vault-token-set', onepassword, { token: replacement })).value, true)
  identity = onePasswordIdentity(replacement)
  const before = h.rt.secretStoreView()
  answers.set(passwordItem, failed('revoked'))
  answers.set(credentialItem, failed('revoked'))
  assert.equal((await update()).error?.message, changed)
  assert.equal(reads.mock.callCount(), 4)
  assert.deepEqual(h.rt.secretStoreView(), before)

  const next = fixtureValue()
  answers.set(passwordItem, confirmed(next))
  answers.set(credentialItem, failed('unavailable'))
  assert.equal((await update()).error?.message, '1Password could not read the selected items.')
  assert.equal(reads.mock.callCount(), 6)
  assert.deepEqual(h.rt.secretStoreView(), before)
  assert.equal(h.rt.secretValue(secretName) === initialPassword, true)
  assert.equal(h.rt.secretValue(credentialName) === credential, true)

  answers.set(credentialItem, failed('revoked'))
  assert.deepEqual((await update()).value, { copied: 1, removed: 0, refused: 1 })
  assert.equal(h.rt.secretValue(secretName) === next, true)
  assert.equal(h.rt.secretValue(credentialName) === credential, true)
  assert.equal(h.rt.secretStoreView().sources[0]?.id, sourceId)
})

test('1Password copy actions show the approved typed-write, locked and admission texts', async t => {
  const h = await copyHost(t, { copies: true })
  const sourceId = copySourceId({ provider: onepassword, connection: h.accounts[onepassword] })
  const before = h.rt.secretStoreView()
  const attempt = (endpoint, payload, options) => h.copyAction(endpoint, payload, options).then(answer => answer.error?.message)
  assert.equal((await h.call('secret-set', undefined, { name: secretName, value: fixtureValue(), store: before })).error?.message,
    'This secret is a copy from 1Password. Change it there and press Update.')
  assert.equal(await attempt('secret-import', { items: itemFields }, { proof: false }),
    'Open Settings in the desktop window to change 1Password copies.')
  assert.equal(await attempt('secret-import-remove', { sourceId, provider: undefined }, { proof: false }),
    'Open Settings in the desktop window to change 1Password copies.')
  assert.equal(await attempt('secret-import-update', { sourceId: 'missing' }), 'No such 1Password source.')
  assert.equal(await attempt('secret-import', { items: [] }), 'Choose the 1Password items to copy.')
  assert.equal(await attempt('secret-import', { items: itemFields, connection: 'bad-identity' }), 'Choose a valid 1Password connection.')
  t.mock.method(h.fake[onepassword].adapter, 'read', async () => failed('locked'))
  assert.equal(await attempt('secret-import-update', { sourceId }), 'Unlock 1Password in Settings and try again.')
  assert.deepEqual(h.rt.secretStoreView(), before)
})
