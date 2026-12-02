import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeVault, useBitwardenExecutables } from '../../vault-dsh/test/fixtures/harness.mjs'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { managerRefusal, namedVaultUse, needsName, pauseVaultFile } from './fixtures/named-vault-use.mjs'

const name = 'SERVICE_KEY'
const bot = 'fixture'
const provider = 'onepassword'
const blocked = "The first cut supports one vault connection. Remove the other vault's mappings first."
const locked = 'The vault is locked. Unlock it in Settings › Vault and ask again; nothing was read.'
const teamScratch = tmpdir()
const bitwarden = { provider: 'bitwarden', connection: 'bitwarden', item: 'fixture-bw-item', field: 'login.password', scope: 'all' }
const digest = text => createHash('sha256').update(text).digest('hex')
const id = () => randomBytes(13).toString('hex')
const opMapping = () => ({ provider, connection: provider, item: id() + '/' + id(), field: 'Section_' + id() + '/' + id(), scope: 'all' })

async function team(t, { rows, legacy = false, readOnly = false, service, providers = ['bitwarden', provider] } = {}) {
  const home = mkdtempSync(join(teamScratch, 'vault-provider-'))
  const write = (file, data) => writeFileSync(join(home, file), JSON.stringify(data))
  const sources = sources => write('vault-sources.json', { version: 1, sources })
  write('state.json', { version: 1, revision: 1, mainBotIds: [bot], rooms: {}, exchanges: [], questions: {},
    bots: { [bot]: { id: bot, createdAt: 1, sessionId: bot, name: 'Fixture', role: 'Coordinator' } } })
  if (rows !== undefined) sources(rows)
  const calls = []
  const value = randomBytes(24).toString('hex')
  const privateToken = randomBytes(24).toString('base64url')
  const tokenHash = digest(privateToken)
  const states = { bitwarden: 'locked', onepassword: 'locked' }
  const fake = {
    status(options) {
      const selected = options?.provider ?? 'bitwarden'
      calls.push(['status', options])
      return { state: states[selected] }
    },
    unlock(options) { return enter('unlock', options) },
    setToken(options) { return enter('setToken', options) },
    lock(options) {
      calls.push(['lock', options])
      for (const selected of options === undefined ? Object.keys(states) : [options.provider]) states[selected] = 'locked'
      return true
    },
    listItems(options) {
      calls.push(['items', options])
      return { ok: true, items: [] }
    },
    read(ref) {
      calls.push(['read', ref.provider])
      return states[ref.provider] === 'unlocked' ? { ok: true, value } : { ok: false, code: 'locked' }
    },
  }
  const enter = (method, { provider: selected = 'bitwarden', connection, token }) => {
    calls.push([method, selected, connection, typeof token === 'string' && digest(token) === tokenHash])
    if (fake.providerSelection !== undefined && selected !== fake.providerSelection.provider) {
      fake.providerSelection = { provider: selected, generation: fake.providerSelection.generation + 1 }
    }
    states[selected] = 'unlocked'
    return { ok: true }
  }
  if (!legacy) {
    fake.providers = providers
    fake.providerSelection = { provider: 'bitwarden', generation: 0 }
  }
  const ctx = fakeContext()
  let replace
  ctx.inject = (dependencies, attach) => {
    if (dependencies.length !== 1 || dependencies[0] !== 'secretSources') return
    let detach
    replace = next => {
      detach?.()
      if (next !== undefined) attach({ secretSources: next, effect: setup => { detach = setup() } })
    }
    replace(service ?? fake)
    ctx.effect(() => () => detach?.())
  }
  const named = namedVaultUse(ctx, { id: bot, cwd: home, name, value })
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
  await rt.load()
  if (readOnly) rt.readOnly = () => 'Fixture is read-only.'
  rt.deliver = async () => {}
  const failures = []
  rt.noteFailure = value => failures.push(value)
  t.after(async () => {
    try {
      await ctx.dispose()
      assert.equal(JSON.stringify([calls, warnings, failures]).includes(privateToken), false)
      for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) assert.equal(readFileSync(join(entry.parentPath, entry.name), 'utf8').includes(privateToken), false)
      }
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
  const request = async (endpoint, payload = {}, headers = { origin: 'http://localhost', host: 'localhost' }) => {
    const response = await route.fetch(new Request('http://dsh.internal/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }), headers,
    }))
    const result = await response.json()
    assert.equal(JSON.stringify(result).includes(privateToken), false)
    return { result, cache: response.headers.get('cache-control') }
  }
  const call = async (...args) => (await request(...args)).result
  const set = (headers, selected = provider) => request('vault-token-set', {
    provider: selected, token: privateToken, ...(selected === 'bitwarden-secrets' ? { server: 'us' } : {}),
  }, headers)
  return { rt, request, call, calls, states, sources, ...named, set, replace, home }
}

async function withVault(t, run) {
  await import('../../vault-dsh/test/harness-resolve.mjs')
  const [{ apply: applyVault }, { createVault }] = await Promise.all([
    import('../../vault-dsh/index.js'),
    import('../../vault-bitwarden-dsh/src/adapter.js'),
  ])
  const bw = fakeVault(t)
  const restore = useBitwardenExecutables(bw)
  let service
  applyVault({ provide(_name, value) { service = value }, effect() {} })
  service.register('bitwarden', createVault())
  // These legacy route cases use a Password Manager without managed-account IPC.
  const legacyRoutes = Object.create(service, { connectionOf: { value: undefined } })
  try { await run({ service: legacyRoutes, bw }) }
  finally {
    try { await service.prepareQuit() } finally { restore() }
  }
}

async function queueBehindMapping(t, h, endpoint, request, interrupt) {
  h.states.onepassword = 'unlocked'
  const writing = pauseVaultFile(t, 'writeFile', file => String(file).startsWith(join(h.home, 'vault-sources.json.')))
  const mutation = h.call('secret-source-clear', { name })
  const admitted = Promise.withResolvers()
  const dispatch = h.rt.vaultEndpoint
  const hook = t.mock.method(h.rt, 'vaultEndpoint', (...args) => {
    const response = dispatch(...args)
    if (args[0] === endpoint) admitted.resolve()
    return response
  })
  let pending
  try {
    await writing.entered
    pending = request()
    await admitted.promise
    await interrupt()
  } finally {
    hook.mock.restore()
    writing.resume()
    await mutation
  }
  return pending
}

test('Settings and named use select the mapped provider in both state inversions', async t => {
  const row = opMapping()
  const h = await team(t, { rows: { [name]: row } })
  h.states.onepassword = 'unlocked'
  const status = await h.call('vault-status', { provider: 'bitwarden' })
  assert.deepEqual(status.value, { present: true, state: 'unlocked', connection: provider, provider, providers: ['bitwarden', provider] })
  const before = h.calls.length
  assert.match(await h.ask(), needsName)
  assert.match(await h.use(), needsName)
  await h.assertNoRead()
  assert.equal(h.calls.length, before)
  await h.send()
  await h.assertRead()
  h.states.bitwarden = 'unlocked'
  h.states.onepassword = 'locked'
  assert.match(await h.use(), managerRefusal)
  assert.equal((await h.assertNoRead()).ran, false)
  h.states.onepassword = 'unlocked'
  await h.assertRead()
  assert.deepEqual(h.calls.filter(([op]) => op === 'read'), Array.from({ length: 3 }, () => ['read', provider]))
  assert.ok(h.calls.filter(([op]) => op === 'status').every(([, options]) => options.provider === provider))
})

test('the inverse mapping uses Bitwarden even while 1Password is unlocked', async t => {
  const h = await team(t, { rows: { [name]: bitwarden } })
  h.states.onepassword = 'unlocked'
  assert.equal((await h.call('vault-status', { provider })).value.state, 'locked')
  assert.match(await h.use(), needsName)
  await h.send()
  assert.match(await h.use(), managerRefusal)
  assert.equal((await h.assertNoRead()).ran, false)
  h.states.bitwarden = 'unlocked'
  h.states.onepassword = 'locked'
  await h.assertRead()
  assert.deepEqual(h.calls.filter(([op]) => op === 'read'), [['read', 'bitwarden'], ['read', 'bitwarden']])
  assert.ok(h.calls.filter(([op]) => op === 'status').every(([, options]) => options.provider === 'bitwarden'))
})

test('legacy services serve Bitwarden only, even when a 1Password mapping exists', async t => {
  const h = await team(t, { legacy: true, rows: { [name]: opMapping() } })
  h.states.bitwarden = 'unlocked'
  assert.equal((await h.call('vault-status')).value.state, 'unavailable')
  assert.match(await h.use(), needsName)
  await h.send()
  assert.match(await h.use(), managerRefusal)
  assert.equal((await h.assertNoRead()).ran, false)
  assert.equal((await h.set()).result.ok, false)
  assert.equal(h.calls.length, 0)
  h.sources({ [name]: bitwarden })
  await h.assertRead()
  assert.deepEqual(h.calls, [['read', 'bitwarden']])
})

test('source loading and writes enforce one provider and one connection, including a same-name switch', async t => {
  const row = opMapping()
  const h = await team(t, { rows: { [name]: row }, providers: ['bitwarden', provider, 'bitwarden-secrets'] })
  assert.equal((await h.call('state')).value.secretSources.broken, false)
  for (const conflict of [{ ...bitwarden, connection: row.connection }, { ...row, connection: 'other' }]) {
    for (const attempted of [name, 'SECOND_KEY']) {
      assert.equal((await h.call('secret-source-set', { name: attempted, ...conflict })).error?.message, blocked)
    }
    h.sources({ [name]: row, SECOND_KEY: conflict })
    assert.equal((await h.call('state')).value.secretSources.broken, true)
    h.sources({ [name]: row })
  }
  assert.equal((await h.call('secret-source-set', { name: 'INVALID_KEY', ...row, field: '../invalid' })).ok, false)
  assert.equal((await h.call('vault-unlock', {})).error?.message, blocked)
  assert.equal((await h.call('secret-source-clear', { name })).ok, true)
  assert.equal((await h.call('secret-source-set', { name, ...bitwarden })).ok, true)
  assert.equal((await h.set(undefined, 'bitwarden-secrets')).result.error?.message, blocked)
  assert.equal(h.calls.some(([op]) => op === 'unlock' || op === 'setToken'), false)
  assert.equal((await h.call('secret-source-clear', { name })).ok, true)
})

test('token routes are explicitly registered, non-cacheable and local-only', async t => {
  const h = await team(t)
  for (const headers of [
    { origin: 'https://fixture.invalid', host: 'fixture.invalid' },
    { origin: 'null', host: 'fixture.invalid' },
    { origin: 'http://127.0.0.1:3081', host: '127.0.0.1:3081', 'x-automagik-principal': 'fixture' },
    {},
  ]) {
    for (const answer of [await h.set(headers), await h.request('vault-token-clear', { provider }, headers)]) {
      assert.equal(answer.cache, 'no-store')
      assert.equal(answer.result.error?.message, 'Unlock the vault in Settings on this computer.')
    }
  }
  assert.equal(h.calls.length, 0)
  await assert.rejects(h.rt.vaultEndpoint('vault-token-unknown', { provider }), /Unknown vault operation/)
  assert.equal(h.calls.some(([op]) => op === 'items'), false)
})

test('a read-only host refuses local token changes before calling the adapter', async t => {
  const h = await team(t, { readOnly: true })
  assert.equal((await h.set()).result.error?.code, 'bot/read-only')
  assert.equal((await h.call('vault-token-clear', { provider })).error?.code, 'bot/read-only')
  assert.equal(h.calls.length, 0)
})

test('the generic lock route refuses success if Bitwarden cleanup fails', async t => {
  await withVault(t, async ({ service, bw }) => {
    const h = await team(t, { service })
    assert.equal((await h.call('vault-unlock', { password: bw.password })).ok, true)
    bw.configure({ lock: 'error' })
    assert.equal((await h.call('vault-lock')).error?.message, 'The vault could not be locked.')
    bw.configure({ lock: 'ok' })
    assert.equal((await h.call('vault-lock')).value, true)
  })
})

test('a queued Bitwarden unlock stays locked after the generic lock route runs', async t => {
  const h = await team(t, { rows: { [name]: opMapping() } })
  const password = randomBytes(24).toString('hex')
  const result = await queueBehindMapping(t, h, 'vault-unlock', () => h.call('vault-unlock', { password }),
    async () => { assert.equal((await h.call('vault-lock')).value, true) })
  assert.equal(result.error?.message, locked)
  assert.equal((await h.call('vault-status')).value.state, 'locked')
  assert.equal(h.calls.some(([op]) => op === 'unlock'), false)
})

test('a queued token entry cannot reach a replacement plugin instance', async t => {
  const h = await team(t, { rows: { [name]: opMapping() } })
  let unlocks = 0
  const replacement = {
    providers: ['bitwarden', provider],
    status: () => ({ state: 'locked' }),
    unlock() { unlocks++; return { ok: true } },
  }
  const result = await queueBehindMapping(t, h, 'vault-token-set', h.set, () => h.replace(replacement))
  assert.equal(result.result.error?.message, 'Install Vault and turn it on to save this.')
  assert.equal(unlocks, 0)
  assert.equal((await h.call('vault-status', { provider })).value.state, 'locked')
})

test('a D3 token clear refusal leaves an admitted Bitwarden unlock running', async t => {
  const bw = fakeVault(t)
  const h = await team(t, { service: bw.service })
  bw.configure({ hold: ['unlock'] })
  const pending = h.call('vault-unlock', { password: bw.password })
  try {
    await bw.waitFor('unlock')
    assert.equal((await h.call('vault-token-clear', { provider })).error?.message, 'Choose a vault provider.')
  } finally { bw.release('unlock') }
  assert.deepEqual(await pending, { ok: true, value: true })
  assert.equal((await h.call('vault-status')).value.state, 'unlocked')
  assert.equal(bw.commands().includes('lock'), false)
})

test('provider switch invalidates credential entry already queued for the former provider', async t => {
  const h = await team(t, { rows: { [name]: opMapping() }, providers: ['bitwarden', provider, 'bitwarden-secrets'] })
  const password = randomBytes(24).toString('hex')
  const admitted = Promise.withResolvers()
  const dispatch = h.rt.vaultEndpoint
  const hook = t.mock.method(h.rt, 'vaultEndpoint', (...args) => {
    const result = dispatch(...args)
    if (args[0] === 'vault-unlock') admitted.resolve()
    return result
  })
  let queued
  try {
    const switched = await queueBehindMapping(t, h, 'vault-token-set', () => h.set(undefined, 'bitwarden-secrets'), async () => {
      queued = h.call('vault-unlock', { password })
      await admitted.promise
    })
    assert.equal(switched.result.ok, true)
    assert.equal((await queued).error?.message, locked)
    assert.deepEqual(h.calls.filter(([op]) => op === 'unlock' || op === 'setToken'),
      [['setToken', 'bitwarden-secrets', 'bitwarden-secrets', true]])
  } finally { hook.mock.restore() }
})
