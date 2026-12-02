import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fakeToken, memoryKeychain } from '../../vault-dsh/test/fixtures/bws.mjs'
import { apply } from '../index.js'
import { copySourceId, createSecretStore, STORE_PENDING } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { namedVaultUse } from './fixtures/named-vault-use.mjs'

const onepassword = 'onepassword-service'
const manager = 'bitwarden-secrets'
const secretName = 'FIXTURE_KEY'
const managerAccount = 'bws:https://api.bitwarden.com#00000000-0000-0000-0000-000000000001#1234567890abcdef'
const onePasswordToken = () => ['ops', 'synthetic', randomBytes(16).toString('hex')].join('_')
const onePasswordIdentity = token => 'op1:' + createHash('sha256').update(token).digest('hex').slice(0, 32)
const rate = "1Password's request limit was reached. Try again later."
const headers = { origin: 'http://localhost', host: 'localhost' }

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

async function mount(t, { saved = [], enabled = [manager, onepassword], copies = false, journal = false } = {}) {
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
  const value = randomBytes(24).toString('hex')
  const tokens = { [onepassword]: onePasswordToken(), [manager]: fakeToken() }
  const accounts = { [onepassword]: onePasswordIdentity(tokens[onepassword]), [manager]: managerAccount }
  const fixtureStore = createSecretStore(home, { canWrite() {}, service: () => undefined })
  let rows = new Map()
  let sources = {}
  if (copies) {
    const source = { provider: onepassword, connection: accounts[onepassword], updatedAt: 1 }
    const sourceId = copySourceId(source)
    rows = new Map([[secretName, { name: secretName, value, source: sourceId, scope: 'all',
      item: 'a'.repeat(26) + '/' + 'b'.repeat(26), field: 'password', purpose: '', requestedBy: null,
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

  const call = async (endpoint, provider, payload) => {
    const response = await route.fetch(new Request('http://dsh.internal/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint, payload: { provider, ...payload } }), headers,
    }))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const answer = await response.json()
    for (const token of Object.values(tokens)) assert.equal(JSON.stringify(answer).includes(token), false)
    return answer
  }
  const status = async provider => (await call('vault-status', provider)).value
  const mutate = async (endpoint, provider, payload) => {
    const { credentialRevision } = await status(provider)
    return call(endpoint, provider, { credentialRevision, store: rt.secretStoreView(), ...payload })
  }
  return { fake, vault, rt, tokens, accounts, call, status, mutate, connection, enable, disable, named, warnings, keychain,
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
