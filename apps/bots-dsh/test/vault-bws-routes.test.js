import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkSetToken } from '../../vault-dsh/src/secrets-manager-token.js'
import { createBitwardenSecrets } from '../../vault-bitwarden-secrets-dsh/src/adapter.js'
import { createKeychain, keychainIdentity } from '../../vault-dsh/src/keychain/index.js'
import { bwsReports } from '../../vault-bitwarden-secrets-dsh/test/fixtures/bws-reports.mjs'
import { completed, digest, fakeSpawn, fakeToken, memoryKeychain } from '../../vault-dsh/test/fixtures/bws.mjs'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { managerRefusal, namedVaultUse, needsName, pauseVaultFile } from './fixtures/named-vault-use.mjs'
import { renderVaultSettings, text } from './fixtures/vault-settings-render.mjs'

const provider = 'bitwarden-secrets'
const providers = ['bitwarden', 'onepassword', provider]
const uuid = randomUUID()
const organizationId = randomUUID()
const onePassword = { provider: 'onepassword', connection: 'onepassword', item: 'a'.repeat(26) + '/' + 'b'.repeat(26), field: 'password' }
const bitwarden = { provider: 'bitwarden', connection: 'bitwarden', item: uuid, field: 'login.password' }
const bws = { provider, connection: provider, item: uuid, field: 'value' }
const secretName = 'FIXTURE_KEY'
const direct = { origin: 'http://localhost', host: 'localhost' }
const secondConnection = "The first cut supports one vault connection. Remove the other vault's mappings first."
const changedConnection = 'The vault connection changed. Check it and try again.'
const couldNotSet = 'The Bitwarden Secrets Manager access token could not be set.'
const stuckSignout = { label: provider, expect: null, pending: true, inspect: true }
const completedSignout = { label: provider, expect: null, pending: false }

async function managedVault(ctx, keychain) {
  const vaultURL = new URL('../../vault-dsh/index.js', import.meta.url).href
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    const fromVault = context.parentURL === vaultURL && specifier.startsWith('@deepseek-ai/')
    return nextResolve(specifier, fromVault ? { ...context, parentURL: import.meta.url } : context)
  } })
  try {
    const { apply: applyVault } = await import(vaultURL)
    applyVault(ctx, {}, { keychain })
    return ctx.get('secretSources')
  } finally { hook.deregister() }
}

async function team(t, { initial, keychain = memoryKeychain(), identity: sharedIdentity, validateSet = true,
  timers, legacyService, bitwardenUnlock, managed = false, signoutIntent, onHome, home: reusedHome, projectResult: initialProjectResult } = {}) {
  const home = reusedHome ?? mkdtempSync(join(tmpdir(), 'vault-bws-host-'))
  onHome?.(home)
  const journalPath = join(home, 'secret-store-pending.json')
  if (signoutIntent !== undefined) {
    writeFileSync(journalPath, JSON.stringify({ version: 1, rev: 1, entries: [], signout: { [provider]: signoutIntent } }), { mode: 0o600 })
  }
  const write = (file, data) => writeFileSync(join(home, file), JSON.stringify(data))
  const rows = sources => write('vault-sources.json', { version: 1, sources })
  const map = row => rows({ [secretName]: { ...row, scope: 'all' } })
  if (reusedHome === undefined) write('state.json', { version: 1, revision: 1, mainBotIds: ['fixture'], rooms: {}, exchanges: [], questions: {},
    bots: { fixture: { id: 'fixture', createdAt: 1, sessionId: 'fixture', name: 'Fixture', role: 'Coordinator' } } })
  if (initial) map(initial)
  const states = { bitwarden: 'locked', onepassword: 'locked' }
  const identity = sharedIdentity ?? keychainIdentity({ get: () => ({ dir: home }) })
  const project = { id: randomUUID(), name: 'Fixture project', ...(managed ? { organizationId } : {}) }
  const value = randomBytes(24).toString('hex')
  const note = randomBytes(24).toString('hex')
  const token = fakeToken()
  const item = { id: uuid, projectId: project.id, key: 'Fixture item', value, note }
  const canaries = [value, note, token]
  let reads = 0
  let readHook
  let runs = 0
  let serverRuns = 0
  let projectResult = initialProjectResult
  const createAdapter = () => createBitwardenSecrets({}, { identity, keychain, timers, managed,
    async run(args) {
      runs++
      if (args[0] === '--version') return completed(0, 'bws 2.1.0\n')
      serverRuns++
      const projectAnswer = args[0] === 'project' && typeof projectResult === 'function' ? projectResult() : projectResult
      if (args[0] === 'project' && projectAnswer !== undefined) return projectAnswer
      if (args[1] === 'get') reads++
      return completed(0, JSON.stringify(args[0] === 'project' ? [project] : args[1] === 'list' ? [item] : item))
    },
  })
  let adapter = createAdapter()
  let override
  let failRetirement = false
  const service = {
    providers, providerSelection: { provider: 'bitwarden', generation: 0 },
    activeConnection: () => adapter.connection === undefined ? undefined : { provider, connection: adapter.connection },
    status({ provider: selected } = {}) {
      return selected === provider ? override?.() ?? adapter.status() : { state: states[selected ?? 'bitwarden'] }
    },
    async setToken(options) {
      if (failRetirement) return { ok: false, code: 'unavailable' }
      if (service.providerSelection.provider !== provider) {
        service.providerSelection = { provider, generation: service.providerSelection.generation + 1 }
      }
      return adapter.setToken(options)
    },
    async unlock(options) {
      if (options.provider === provider) return adapter.unlock(options)
      if (options.provider !== 'bitwarden' || bitwardenUnlock === undefined) return { ok: false, code: 'refused' }
      await bitwardenUnlock(options)
      if (options.signal?.aborted) return { ok: false, code: 'locked' }
      states.bitwarden = 'unlocked'
      return { ok: true }
    },
    clearToken(options) { return options.provider === provider ? adapter.clearToken(options) : { ok: false, code: 'refused' } },
    async lock({ provider: selected } = {}) {
      for (const legacy of Object.keys(states)) if (selected === undefined || selected === legacy) states[legacy] = 'locked'
      return selected === undefined || selected === provider ? adapter.lock() : true
    },
    listItems: options => adapter.listItems(options),
    async read(ref, options) {
      if (ref.provider !== provider) return { ok: false, code: 'locked' }
      const result = await adapter.read(ref, options)
      await readHook?.()
      return result
    },
  }
  Object.defineProperties(service, {
    activationId: { value: ({ provider: selected }) => selected === provider ? adapter.activationId : undefined },
    checkAvailability: { value: ({ provider: selected }) => selected === provider ? adapter.availability() : undefined },
  })
  if (validateSet) Object.defineProperty(service, 'checkSetToken', { value: checkSetToken })
  const ctx = fakeContext({ services: managed ? { profileContext: { dir: home } } : { secretSources: legacyService ?? service } })
  const vault = managed ? await managedVault(ctx, keychain) : undefined
  let unregister = vault?.register(provider, adapter)
  const remount = async () => {
    await unregister()
    adapter = createAdapter()
    unregister = vault.register(provider, adapter)
  }
  const named = namedVaultUse(ctx, { id: 'fixture', cwd: home, name: secretName, value })
  let route
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(args)
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/omni-ui') route = options
    return () => {}
  }
  ctx.sessions = { flush: async () => {} }
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  rt.deliver = async () => {}
  const failures = []
  rt.noteFailure = failure => failures.push(failure)
  const noCanaries = text => assert.equal(canaries.some(value => text.includes(value)), false)
  let closing
  const close = () => {
    closing ??= (async () => {
      await adapter.prepareQuit()
      await ctx.dispose()
      noCanaries(JSON.stringify([warnings, failures]))
      for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) noCanaries(readFileSync(join(entry.parentPath, entry.name), 'utf8'))
      }
    })()
    return closing
  }
  t.after(async () => {
    try { await close() } finally {
      if (reusedHome === undefined) rmSync(home, { recursive: true, force: true })
    }
  })
  await rt.load()
  const call = async (endpoint, payload = {}, headers = direct) => {
    const response = await route.fetch(new Request('http://dsh.internal/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }), headers,
    }))
    if (endpoint.startsWith('vault-')) assert.equal(response.headers.get('cache-control'), 'no-store')
    const data = await response.json()
    noCanaries(JSON.stringify(data))
    return data
  }
  const status = async () => (await call('vault-status', { provider })).value
  const settingsMutation = async (endpoint, payload) => {
    const { credentialRevision } = await status()
    const { teamTag, storeId, storeRev } = managed ? rt.secretStoreView() : {}
    const store = managed ? { store: { teamTag, storeId, storeRev } } : {}
    return call(endpoint, { credentialRevision, ...store, ...payload })
  }
  const setPayload = overrides => ({ provider, token, connection: provider, server: 'us', ...overrides })
  const set = overrides => settingsMutation('vault-token-set', setPayload(overrides))
  const unlock = () => settingsMutation('vault-unlock', { provider, connection: provider })
  const save = row => (row.provider === provider ? settingsMutation : call)('secret-source-set', { name: secretName, scope: 'all', ...row })
  const auditPath = join(home, 'vault-audit.jsonl')
  const audit = () => existsSync(auditPath) ? readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
  return { call, set, setPayload, status, unlock, save, map, rows, ...named, audit, auditPath, project, keychain, identity, states, rt,
    home, close, remount, vault, serverRuns: () => serverRuns,
    signout: () => settingsMutation('vault-signout', { provider }),
    signoutEntry: () => JSON.parse(readFileSync(journalPath, 'utf8')).signout[provider],
    warnings, setProjectResult: result => { projectResult = result },
    reads: () => reads, runs: () => runs, stopVault: () => adapter.prepareQuit(), activationId: () => adapter.activationId,
    onRead: next => { readHook = next },
    refuseRetirement: () => { failRetirement = true }, overrideStatus: fn => { override = fn } }
}

test('Secrets Manager can sign out and connect again without a system keychain', async t => {
  const keychain = createKeychain({ platform: 'linux', parent: { PATH: '' } })
  const h = await team(t, { managed: true, keychain })
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.signout()).ok, true)
  assert.deepEqual(h.signoutEntry(), completedSignout)
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.status()).state, 'unlocked')
})

test('startup clears an existing pending Secrets Manager sign-out without a system keychain', async t => {
  const keychain = createKeychain({ platform: 'linux', parent: { PATH: '' } })
  const h = await team(t, { managed: true, keychain, signoutIntent: stuckSignout })
  // Unlock waits in the same queue as startup maintenance. There is no saved connection to unlock.
  assert.equal((await h.unlock()).ok, false)
  assert.deepEqual(h.signoutEntry(), completedSignout)
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.status()).state, 'unlocked')
})

test('a keychain that cannot be read leaves the Secrets Manager cleanup owed without blocking Connect', async t => {
  const keychain = createKeychain({ platform: 'linux', resolveHelper: () => ({ file: '/fixture/secret-tool', prefix: [] }),
    spawnChild: fakeSpawn(() => completed(2, '', 'Fixture keychain unavailable')) })
  const h = await team(t, { managed: true, keychain })
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.signout()).error?.message, 'Signed out. Legacy cleanup will retry.')
  assert.deepEqual(h.signoutEntry(), { label: provider, expect: null, pending: false, owed: true })
  assert.equal((await h.set()).ok, true)
})

function linuxLegacyKeychain(state) {
  const keychain = createKeychain({ platform: 'linux',
    resolveHelper: () => state.helper ? { file: '/fixture/secret-tool', prefix: [] } : undefined,
    spawnChild: fakeSpawn(({ args }) => {
      if (args.at(-1) !== state.item) return completed(2, '', 'Fixture keychain unavailable')
      switch (args[0]) {
        case 'lookup': return state.blob === undefined ? completed(1) : completed(0, state.blob)
        case 'search': return completed(0, state.blob === undefined ? '' : '[/fixture/item]\n')
        case 'clear':
          if (state.refuseClear) return completed(1, '', 'Fixture keychain refused deletion')
          state.blob = undefined
          return completed()
        default: return completed(2, '', 'Fixture keychain unavailable')
      }
    }),
  })
  return { keychain, onHome: home => { state.item = keychainIdentity({ get: () => ({ dir: home }) }).item(provider) } }
}

test('Secrets Manager signs out and connects again on Linux with a keychain that holds no legacy token', async t => {
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.signout()).ok, true)
  assert.deepEqual(h.signoutEntry(), completedSignout)
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.status()).state, 'unlocked')
})

test('startup clears a stuck Secrets Manager sign-out when the keychain confirms no legacy token', async t => {
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }), signoutIntent: stuckSignout })
  assert.equal((await h.unlock()).ok, false)
  assert.deepEqual(h.signoutEntry(), completedSignout)
  assert.equal((await h.set()).ok, true)
})

test('a known legacy token stays owed until the keychain removes it', async t => {
  const blob = Buffer.from(JSON.stringify({ v: 1, token: fakeToken(), server: 'us' })).toString('base64')
  const expect = digest(blob)
  const state = { helper: true, blob, refuseClear: true }
  const h = await team(t, { managed: true, ...linuxLegacyKeychain(state) })
  assert.equal((await h.unlock()).ok, true)
  assert.equal((await h.status()).state, 'unlocked')
  assert.equal(state.blob === blob, true)

  state.helper = false
  assert.equal((await h.signout()).error?.message, 'Signed out. Legacy cleanup will retry.')
  assert.deepEqual(h.signoutEntry(), { label: provider, expect, pending: false, owed: true })
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.status()).state, 'unlocked')

  state.helper = true
  state.refuseClear = false
  assert.equal((await h.signout()).ok, true)
  assert.deepEqual(h.signoutEntry(), { label: provider, expect, pending: false })
  assert.equal(state.blob, undefined)
})

test('Replace token keeps a migrated legacy token owed until the keychain removes it', async t => {
  const blob = Buffer.from(JSON.stringify({ v: 1, token: fakeToken(), server: 'us' })).toString('base64')
  const expect = digest(blob)
  const state = { helper: true, blob, refuseClear: true }
  const h = await team(t, { managed: true, ...linuxLegacyKeychain(state) })
  assert.equal((await h.unlock()).ok, true)
  assert.equal(state.blob === blob, true)
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.set()).ok, true)

  state.helper = false
  assert.equal((await h.signout()).error?.message, 'Signed out. Legacy cleanup will retry.')
  assert.deepEqual(h.signoutEntry(), { label: provider, expect, pending: false, owed: true })
  assert.equal((await h.set()).ok, true)

  state.helper = true
  state.refuseClear = false
  assert.equal((await h.signout()).ok, true)
  assert.deepEqual(h.signoutEntry(), { label: provider, expect, pending: false })
  assert.equal(state.blob === undefined, true)
})

test('an unconfirmed Replace token keeps a migrated legacy token owed at sign-out', async t => {
  const blob = Buffer.from(JSON.stringify({ v: 1, token: fakeToken(), server: 'us' })).toString('base64')
  const expect = digest(blob)
  const state = { helper: true, blob, refuseClear: true }
  const h = await team(t, { managed: true, ...linuxLegacyKeychain(state) })
  assert.equal((await h.unlock()).ok, true)
  assert.equal(state.blob === blob, true)

  const write = unconfirmNextStoreWrite(t, h.home)
  assert.notEqual((await h.set()).ok, true)
  assert.equal(write.done(), true)
  write.restore()

  state.helper = false
  assert.equal((await h.signout()).error?.message, 'Signed out. Legacy cleanup will retry.')
  assert.deepEqual(h.signoutEntry(), { label: provider, expect, pending: false, owed: true })

  state.helper = true
  state.refuseClear = false
  assert.equal((await h.signout()).ok, true)
  assert.deepEqual(h.signoutEntry(), { label: provider, expect, pending: false })
  assert.equal(state.blob === undefined, true)
})

test('a restarted host keeps a migrated legacy token owed at sign-out after an unconfirmed key save', async t => {
  const blob = Buffer.from(JSON.stringify({ v: 1, token: fakeToken(), server: 'us' })).toString('base64')
  const expect = digest(blob)
  const state = { helper: true, blob, refuseClear: true }
  const original = await team(t, { managed: true, ...linuxLegacyKeychain(state) })
  assert.equal((await original.unlock()).ok, true)
  await original.close()
  const restarted = await team(t, { managed: true, ...linuxLegacyKeychain(state), home: original.home })
  try {
    await waitManagerStatus(restarted, status => status.state === 'unlocked')
    const write = unconfirmNextStoreWrite(t, restarted.home)
    await restarted.rt.secretEndpoint('secret-set', { name: 'FIXTURE_TYPED', value: randomBytes(24).toString('hex') })
      .then(() => assert.fail('the save was confirmed'), () => {})
    assert.equal(write.done(), true)
    write.restore()

    state.helper = false
    assert.equal((await restarted.signout()).error?.message, 'Signed out. Legacy cleanup will retry.')
    assert.deepEqual(restarted.signoutEntry(), { label: provider, expect, pending: false, owed: true })
  } finally { await restarted.close() }
})

test('Connect after a sign-out that could not delete the store key works once the keychain answers again', async t => {
  const keychain = memoryKeychain()
  keychain.present = async id => ({ ok: true, present: keychain.entries.has(id) })
  const h = await team(t, { managed: true, keychain })
  assert.equal((await h.set()).ok, true)
  assert.equal(keychain.entries.size, 1)
  const [oldItem] = keychain.entries.keys()
  const oldStore = h.rt.secretStoreView().storeId

  keychain.available = false
  assert.equal((await h.signout()).ok, true)
  assert.match(h.rt.secretStoreView().storeId, /^deleting:/)
  assert.equal((await h.set()).error?.message, 'Unlock the system keychain and try again.')

  keychain.available = true
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.status()).state, 'unlocked')
  assert.equal(keychain.entries.has(oldItem), false)
  const nextStore = h.rt.secretStoreView().storeId
  assert.notEqual(nextStore, oldStore)
  assert.doesNotMatch(nextStore, /^deleting:/)
})

test('startup retries an owed legacy cleanup', async t => {
  const blob = Buffer.from(JSON.stringify({ v: 1, token: fakeToken(), server: 'us' })).toString('base64')
  const expect = digest(blob)
  const settled = { label: provider, expect, pending: false }
  const owed = { ...settled, owed: true }
  await t.test('settles the owed entry when the helper can remove the token', async t => {
    const state = { helper: true, blob }
    const h = await team(t, { managed: true, ...linuxLegacyKeychain(state), signoutIntent: owed })
    assert.equal((await h.unlock()).ok, false)
    assert.deepEqual(h.signoutEntry(), settled)
    assert.equal(state.blob, undefined)
  })
  await t.test('leaves cleanup owed and allows Connect when the helper is missing', async t => {
    const pending = { label: provider, expect, pending: true }
    const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: false, blob }), signoutIntent: pending })
    assert.equal((await h.unlock()).ok, false)
    assert.deepEqual(h.signoutEntry(), owed)
    assert.equal((await h.set()).ok, true)
  })
})

test('a migrated legacy token removed at migration lets Secrets Manager sign out at once on Linux', async t => {
  const blob = Buffer.from(JSON.stringify({ v: 1, token: fakeToken(), server: 'us' })).toString('base64')
  const state = { helper: true, blob }
  const h = await team(t, { managed: true, ...linuxLegacyKeychain(state) })
  assert.equal((await h.unlock()).ok, true)
  assert.equal(state.blob, undefined)
  assert.equal((await h.signout()).ok, true)
  assert.deepEqual(h.signoutEntry(), { label: provider, expect: digest(blob), pending: false })
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.status()).state, 'unlocked')
})

test('Settings dispatches project picking and mappings, with canaries absent from responses, logs and read audit', async t => {
  const h = await team(t)
  assert.equal((await h.call('vault-status', { provider })).value.state, 'locked')
  assert.equal(h.keychain.calls.length, 0)
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.save(bitwarden)).error?.message, secondConnection)
  assert.equal((await h.save({ ...bws, connection: 'Work' })).error?.message, secondConnection)
  const listed = await h.call('vault-items', { provider })
  assert.deepEqual(listed.value, { projects: [h.project] })
  const items = await h.call('vault-items', { provider, project: h.project.id })
  assert.deepEqual(items.value, { items: [
    { id: uuid, name: 'Fixture item', vault: h.project.name, fields: [{ selector: 'value', label: 'Value' }] },
  ] })
  assert.equal((await h.save(bws)).ok, true)
  assert.match(await h.ask(), needsName)
  assert.match(await h.use(), needsName)
  await h.assertNoRead()
  assert.equal(h.reads(), 0)
  assert.deepEqual(h.audit(), [])
  await h.send()
  await h.assertRead()
  assert.equal(h.reads(), 1)
  assert.deepEqual(h.audit().map(row => [row.name, row.decision]), [[secretName, 'attempted']])
  assert.equal((await h.call('vault-lock')).ok, true)
  assert.equal((await h.unlock()).ok, true)
  h.rows({ [secretName]: { ...bws, scope: 'all' }, OTHER_KEY: { ...onePassword, scope: 'all' } })
  assert.equal((await h.call('state')).value.secretSources.broken, true)
})

test('mapped Secrets Manager ignores unlocked legacy providers and both legacy mappings ignore active bws', async t => {
  const h = await team(t, { initial: bws })
  await h.send()
  for (const legacy of [bitwarden, onePassword]) {
    h.states[legacy.provider] = 'unlocked'
    const status = await h.call('vault-status', { provider: legacy.provider })
    assert.equal(status.value.provider === provider && status.value.state === 'locked', true)
    assert.equal(status.value.connectionKnown, true)
    assert.match(await h.use(), managerRefusal)
    assert.equal((await h.set()).ok, true)
    h.map(legacy)
    h.states[legacy.provider] = 'locked'
    const inverse = await h.call('vault-status', { provider })
    assert.equal(inverse.value.provider === legacy.provider && inverse.value.state === 'locked', true)
    assert.match(await h.use(), managerRefusal)
    assert.equal((await h.assertNoRead()).ran, false)
    assert.equal((await h.call('vault-lock')).ok, true)
    h.map(bws)
  }
})

test('operational reasons stay outside the strict v1 status object, and failed retirement prevents writes', async t => {
  const h = await team(t, { validateSet: false })
  h.refuseRetirement()
  assert.equal((await h.set()).ok, false)
  assert.equal(h.keychain.calls.length, 0)
  h.overrideStatus(() => ({ state: 'locked', reason: 'untrusted' }))
  assert.deepEqual((await h.call('vault-status', { provider })).value,
    { present: true, state: 'unavailable', provider, connection: provider, connectionKnown: false, providers })
  h.overrideStatus(() => { throw Object.assign(new Error('untrusted'), { code: 'keychain' }) })
  assert.equal((await h.call('vault-status', { provider })).value.reason, 'No system keychain.')
})

test('Secrets Manager token refusals explain the failure and log the code only', async t => {
  for (const [code, result, message] of [
    ['auth', completed(1, '', bwsReports.unauthorized), 'Wrong token or region.'],
    ['no-project', completed(0, '[]'), 'This token sees no project.'],
    ['unavailable', completed(0, '{}'), couldNotSet],
  ]) {
    await t.test(code, async t => {
      const h = await team(t)
      const { token } = h.setPayload()
      const server = 'https://fixture.example.invalid'
      const before = h.warnings.length
      h.setProjectResult(result)
      assert.equal((await h.set({ server })).error?.message, message)
      const logged = h.warnings.slice(before)
      assert.deepEqual(logged, [['%s', `vault: ${provider} connection refused (${code})`]])
      const log = JSON.stringify(logged)
      assert.equal(token.split(/[.:]/).slice(1).some(part => log.includes(part)), false)
      assert.equal(log.includes(server), false)
      assert.equal(h.keychain.entries.size, 0)
    })
  }
})

test('Secrets Manager picker accepts an empty list and connection refusals show the specific reason', async t => {
  for (const [code, result, message] of [
    ['auth', completed(1, '', bwsReports.unauthorized), 'Wrong token or region.'],
    ['no-project', completed(0, '[]'), 'This token sees no project.'],
  ]) {
    await t.test(code, async t => {
      const h = await team(t)
      assert.equal((await h.set()).ok, true)
      h.setProjectResult(result)
      const picker = await h.call('vault-items', { provider })
      if (code === 'no-project') assert.deepEqual(picker.value, { projects: [] })
      else assert.equal(picker.error?.message, message)
      assert.equal((await h.call('vault-lock', { provider })).ok, true)
      assert.equal((await h.unlock()).error?.message, message)
      h.overrideStatus(() => { throw Object.assign(new Error('untrusted'), { code }) })
      assert.equal((await h.status()).reason, message)
      h.overrideStatus(undefined)
      h.setProjectResult(undefined)
      assert.equal((await h.unlock()).ok, true)
      h.setProjectResult(result)
      assert.equal((await h.set({ server: 'eu' })).error?.message, message)
    })
  }
})

test('remote, Pocket and Cloud credential verbs refuse before reaching the keychain', async t => {
  const h = await team(t)
  const verbs = ['vault-unlock', 'vault-token-set', 'vault-token-clear']
  const payload = { provider, connection: provider, server: 'us', token: fakeToken() }
  for (const headers of [
    { origin: 'https://fixture.invalid', host: 'fixture.invalid' },
    { ...direct, 'x-automagik-principal': 'fixture' },
  ]) {
    for (const endpoint of verbs) assert.equal((await h.call(endpoint, payload, headers)).error?.message,
      'Unlock the vault in Settings on this computer.')
  }
  const name = 'AUTOMAGIK_GATE_CLOUD_WORKSPACE'
  const before = process.env[name]
  process.env[name] = 'fixture'
  try {
    // RFC 0034 Q10 amendment (2026-12-06): Cloud still never unlocks remotely; Set and Clear are the team owner's only.
    assert.equal((await h.call('vault-unlock', payload)).error?.message, 'Bitwarden Secrets Manager is unavailable in Automagik Cloud.')
    for (const endpoint of ['vault-token-set', 'vault-token-clear']) assert.equal((await h.call(endpoint, payload)).error?.message,
      'Only the team owner, signed in to this Automagik Cloud workspace, can change Bitwarden here.')
  } finally {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  }
  assert.equal(h.keychain.calls.length, 0)
})

test('a queued Set or Clear cannot use the revision superseded by a pending store', async t => {
  const h = await team(t)
  let entered = Promise.withResolvers()
  let release = Promise.withResolvers()
  const original = h.keychain.store
  h.keychain.store = async (id, value) => {
    entered.resolve()
    await release.promise
    return original(id, value)
  }
  const first = h.set()
  await entered.promise
  const vaultEndpoint = h.rt.vaultEndpoint
  let admitted = Promise.withResolvers()
  h.rt.vaultEndpoint = (...args) => {
    const result = vaultEndpoint(...args)
    admitted.resolve()
    return result
  }
  const secondToken = fakeToken()
  const second = h.call('vault-token-set', h.setPayload({ token: secondToken, server: 'eu' }))
  await admitted.promise
  release.resolve()
  assert.equal((await first).ok, true)
  assert.equal((await second).error?.message, changedConnection)
  const firstRevision = (await h.status()).credentialRevision
  assert.equal(typeof firstRevision, 'string')
  entered = Promise.withResolvers()
  release = Promise.withResolvers()
  const pending = h.call('vault-token-set', h.setPayload({ token: secondToken, server: 'eu', credentialRevision: firstRevision }))
  await entered.promise
  admitted = Promise.withResolvers()
  const staleClear = h.call('vault-token-clear', { provider, connection: provider, credentialRevision: firstRevision })
  await admitted.promise
  release.resolve()
  assert.equal((await pending).ok, true)
  assert.equal((await staleClear).error?.message, changedConnection)
  const id = h.identity.item(provider)
  assert.deepEqual([...h.keychain.entries.keys()], [id])
  const actual = JSON.parse(Buffer.from(h.keychain.entries.get(id), 'base64').toString('utf8'))
  assert.equal(actual.server === 'eu' && digest(actual.token) === digest(secondToken), true)
  const { credentialRevision } = await h.status()
  assert.equal((await h.call('vault-token-clear', { provider, credentialRevision })).ok, true)
  assert.equal(h.keychain.entries.size, 0)
})

function windowsKeychain({ afterStore } = {}) {
  const calls = []
  const entries = new Map()
  const keychain = createKeychain({ platform: 'win32', parent: { SystemRoot: 'C:\\Windows' },
    exists: file => file === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    spawnChild: fakeSpawn(({ stdin, args }) => {
      if (args[0] === '/PID') return completed(1)
      const [operation, id, blob] = stdin.split('\n')
      calls.push([operation, id])
      if (operation === 'store') {
        entries.set(id, blob)
        return afterStore === undefined ? completed() : afterStore()
      }
      if (operation === 'clear') entries.delete(id)
      if (operation === 'exists') return completed(entries.has(id) ? 0 : 10)
      if (operation === 'lookup') return entries.has(id) ? completed(0, entries.get(id)) : completed(10)
      return completed()
    }),
  })
  return { keychain, entries, calls }
}

async function settings(h) {
  const requests = []
  let pendingStatus
  const view = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true },
    call(endpoint, payload) {
      requests.push(endpoint)
      const pending = h.call(endpoint, payload).then(answer => {
        if (!answer.ok) throw new Error(answer.error.message)
        return answer.value
      })
      if (endpoint === 'vault-status') pendingStatus = pending
      return pending
    },
  })
  const ready = async () => { view.render(); await pendingStatus; await view.ready() }
  await view.openProvider('Vault')
  await ready()
  view.fill('Vault provider', provider)
  await ready()
  const click = async label => { await view.button(label).props.onClick(); await ready() }
  return { ...view, click, requests }
}

test('rendered Settings can Set, Unlock and Clear an unmapped Work label across a restart', async t => {
  const { keychain, entries, calls } = windowsKeychain()
  const old = await team(t, { keychain })
  const connection = 'Work'
  const id = old.identity.item(connection)
  const original = await settings(old)
  const label = 'Vault connection label'
  assert.equal(original.input(label).props.value, provider)
  original.fill(label, connection)
  original.input('Bitwarden Secrets Manager access token').props.ref.current.value = old.setPayload().token
  await original.click('Set token')
  assert.equal(original.find(node => node.props.role === 'alert'), undefined)
  assert.equal(original.input(label), undefined)
  assert.equal((await old.status()).connectionKnown, true)
  assert.equal((await old.call('vault-lock')).ok, true)
  await old.stopVault()
  const h = await team(t, { keychain, identity: old.identity })
  const before = calls.length
  assert.equal((await h.call('vault-token-clear', { provider })).error?.message, 'Choose a vault connection to clear.')
  assert.equal(calls.length, before)
  assert.equal(entries.has(id), true)
  const restarted = await settings(h)
  assert.equal(restarted.input(label).props.value, provider)
  const fresh = await h.status()
  assert.equal(fresh.connectionKnown, false)
  assert.equal(fresh.credentialRevision, undefined)
  await restarted.click('Clear token')
  assert.equal(text(restarted.find(node => node.props.role === 'alert')), 'No saved token for this connection.')
  assert.deepEqual(calls.slice(before), [['exists', h.identity.item(provider)]])
  assert.equal(typeof (await h.status()).credentialRevision, 'string')
  assert.equal(entries.has(id), true)
  restarted.fill(label, connection)
  await restarted.click('Unlock')
  assert.equal((await h.status()).connection, connection)
  assert.equal(restarted.input(label), undefined)
  await restarted.click('Lock')
  assert.equal(restarted.input(label).props.value, connection)
  const clearing = calls.length
  await restarted.click('Clear token')
  assert.equal(text(restarted.find(node => node.props.role === 'alert')), 'No saved token for this connection.')
  assert.deepEqual(calls.slice(clearing), [['exists', id], ['clear', id], ['exists', id]])
  assert.deepEqual(await keychain.lookup(id), { ok: true })
  assert.equal(entries.has(id), false)
})

test('rendered Settings requires the token to be entered again after a label or server edit', async t => {
  const h = await team(t)
  const view = await settings(h)
  const field = 'Bitwarden Secrets Manager access token'
  const label = 'Vault connection label'
  view.fill(label, 'Work')
  for (const [target, value] of [[label, 'Personal'], ['Server (us, eu, or HTTPS URL)', 'eu']]) {
    const oldInput = view.input(field).props.ref.current
    oldInput.value = h.setPayload().token
    view.fill(target, value)
    assert.equal(oldInput.value === '', true)
    const newInput = view.input(field).props.ref.current
    assert.notEqual(newInput, oldInput)
    oldInput.value = h.setPayload().token
    await view.click('Set token')
    assert.equal(view.requests.includes('vault-token-set'), false)
    oldInput.value = ''
  }
  view.input(field).props.ref.current.value = h.setPayload().token
  await view.click('Set token')
  assert.equal(view.requests.filter(endpoint => endpoint === 'vault-token-set').length, 1)
  assert.equal(view.find(node => node.props.role === 'alert'), undefined)
  assert.equal(h.keychain.entries.has(h.identity.item('Personal')), true)
})

test('a stale rendered Secrets Manager Lock leaves Bitwarden unlocked and legacy Lock still locks all', async t => {
  const h = await team(t)
  assert.equal((await h.set()).ok, true)
  const stale = await settings(h)
  const lock = stale.button('Lock').props.onClick
  assert.equal((await h.call('vault-lock', { provider })).ok, true)
  h.states.bitwarden = 'unlocked'
  await lock()
  assert.equal(stale.find(node => node.props.role === 'alert'), undefined)
  assert.equal((await h.call('vault-status', { provider: 'bitwarden' })).value.state, 'unlocked')
  assert.equal((await h.call('vault-lock')).ok, true)
  assert.equal((await h.call('vault-status', { provider: 'bitwarden' })).value.state, 'locked')
})

test('a named Secrets Manager Lock cannot dispatch to a D3 vault service', async t => {
  let locks = 0
  const h = await team(t, { legacyService: { lock() { locks++ } } })
  assert.equal((await h.call('vault-lock', { provider })).error?.message, 'The vault did not answer.')
  assert.equal(locks, 0)
  assert.equal((await h.call('vault-lock')).ok, true)
  assert.equal(locks, 1)
})

// A Cloud Clear is the team owner's and is audited first (RFC 0034 Q10 amendment): see the Cloud tests at the end.
test('Clear ends the Secrets Manager activation and in-flight read even when deletion is unavailable', async t => {
  const cloud = 'AUTOMAGIK_GATE_CLOUD_WORKSPACE'
  for (const [reason, message] of [
    ['missing keychain', 'No system keychain.'],
  ]) {
    await t.test(reason, async t => {
      const h = await team(t, { initial: bws })
      assert.equal((await h.set()).ok, true)
      const { credentialRevision } = await h.status()
      assert.notEqual(h.activationId(), undefined)
      await h.send()
      const write = pauseVaultFile(t, 'open', file => file === h.auditPath)
      const using = h.assertNoRead()
      await write.entered

      const previous = process.env[cloud]
      const calls = h.keychain.calls.length
      if (reason === 'Cloud') process.env[cloud] = 'fixture'
      else h.keychain.available = false
      try {
        assert.equal((await h.call('vault-token-clear', { provider, connection: provider, credentialRevision })).error?.message, message)
      } finally {
        h.keychain.available = true
        if (previous === undefined) delete process.env[cloud]
        else process.env[cloud] = previous
      }
      assert.equal(h.keychain.calls.length, calls)
      assert.equal(h.activationId(), undefined)
      assert.equal((await h.status()).state, 'locked')
      write.resume()
      assert.equal((await using).ran, false)
      assert.match(await h.use(), managerRefusal)
      assert.deepEqual(h.audit(), [])
      assert.equal(h.reads(), 0)
    })
  }
})

test('Clear of an inactive Secrets Manager credential leaves an in-flight Bitwarden unlock running', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const clearing = Promise.withResolvers()
  const h = await team(t, { bitwardenUnlock: async ({ signal }) => {
    started.resolve(signal)
    await release.promise
  } })
  const connection = 'Work'
  assert.equal((await h.set({ connection })).ok, true)
  assert.equal((await h.call('vault-lock', { provider })).ok, true)
  assert.equal(h.activationId(), undefined)
  const { credentialRevision } = await h.status()

  const dispatch = h.rt.vaultEndpoint
  const hook = t.mock.method(h.rt, 'vaultEndpoint', (...args) => {
    const result = dispatch(...args)
    if (args[0] === 'vault-token-clear') clearing.resolve()
    return result
  })
  const unlocking = h.call('vault-unlock', { provider: 'bitwarden', password: 'fixture' })
  let clear
  try {
    const signal = await Promise.race([started.promise, unlocking.then(() => assert.fail('Bitwarden unlock was not held'))])
    clear = h.call('vault-token-clear', { provider, connection, credentialRevision })
    await Promise.race([clearing.promise, clear.then(() => assert.fail('Secrets Manager clear was not admitted'))])
    assert.equal(signal.aborted, false)
  } finally {
    release.resolve()
    hook.mock.restore()
  }
  assert.equal((await unlocking).ok, true)
  assert.equal((await clear).ok, true)
  assert.equal(h.keychain.entries.has(h.identity.item(connection)), false)
  assert.equal((await h.call('vault-status', { provider: 'bitwarden' })).value.state, 'unlocked')
})

test('Clear after restart and Unlock rejects an immediate Save key from an unpolled window', async t => {
  const old = await team(t)
  assert.equal((await old.set()).ok, true)
  await old.stopVault()
  const h = await team(t, { keychain: old.keychain, identity: old.identity })
  assert.equal((await h.status()).credentialRevision, undefined)
  assert.equal((await h.unlock()).ok, true)
  const { credentialRevision } = await h.status()
  assert.equal(typeof credentialRevision, 'string')
  assert.equal((await h.call('vault-items', { provider })).ok, true)
  const items = await h.call('vault-items', { provider, project: h.project.id })
  assert.equal(items.value.items[0].id, uuid)
  assert.equal((await h.call('vault-token-clear', { provider, credentialRevision })).ok, true)
  for (const observed of [credentialRevision, undefined]) {
    assert.equal((await h.call('secret-source-set', { ...bws, name: secretName, scope: 'all', credentialRevision: observed }))
      .error?.message, changedConnection)
  }
  assert.notEqual((await h.status()).credentialRevision, credentialRevision)
  assert.deepEqual((await h.call('state')).value.secretSources.rows, [])
})

test('an unpolled window cannot submit a picker, Replace, Unlock or Clear after another window replaces the token', async t => {
  const h = await team(t)
  assert.equal((await h.set()).ok, true)
  const { credentialRevision } = await h.status()
  const listed = await h.call('vault-items', { provider })
  assert.equal(listed.ok, true)
  const items = await h.call('vault-items', { provider, project: h.project.id })
  assert.equal(items.value.items[0].id, uuid)
  assert.equal((await h.set({ server: 'eu', credentialRevision })).ok, true)
  const calls = h.keychain.calls.length
  const runs = h.runs()
  const observed = { provider, connection: provider, credentialRevision }
  for (const [endpoint, payload] of [
    ['secret-source-set', { ...bws, name: secretName, scope: 'all', ...observed }],
    ['vault-token-set', h.setPayload(observed)],
    ['vault-unlock', observed],
    ['vault-token-clear', observed],
  ]) {
    assert.equal((await h.call(endpoint, payload)).error?.message, changedConnection)
  }
  assert.equal(h.keychain.calls.length, calls)
  assert.equal(h.runs(), runs)
  assert.deepEqual((await h.call('state')).value.secretSources.rows, [])
  const after = await h.status()
  assert.equal(after.state, 'unlocked')
  assert.notEqual(after.credentialRevision, credentialRevision)
})


test('replacing the server under one label fences a live read for the former credential generation', async t => {
  const connection = 'Work'
  const h = await team(t, { initial: { ...bws, connection } })
  assert.equal((await h.set({ connection })).ok, true)
  const before = await h.status()
  await h.send()
  const reading = Promise.withResolvers(), resume = Promise.withResolvers()
  h.onRead(() => { reading.resolve(); return resume.promise })
  const using = h.assertNoRead()
  await reading.promise
  try {
    assert.equal((await h.set({ connection, server: 'eu' })).ok, true)
  } finally { resume.resolve() }
  assert.equal((await using).ran, false)
  const after = await h.status()
  assert.equal(after.state === 'unlocked' && after.connection === before.connection, true)
  assert.notEqual(after.credentialRevision, before.credentialRevision)
  assert.equal(h.reads(), 1)
  assert.deepEqual(h.audit().map(row => row.decision), ['attempted'])
  h.onRead(undefined)
  await h.assertRead()
  assert.equal((await h.call('vault-lock')).ok, true)
  assert.equal((await h.call('vault-token-clear', { provider, credentialRevision: after.credentialRevision })).ok, true)
  assert.equal(h.keychain.entries.size, 0)
})

test('Unlock after a second process replaces Work rejects a command for the prior activation', async t => {
  const connection = 'Work'
  const h = await team(t, { initial: { ...bws, connection } })
  assert.equal((await h.set({ connection, server: 'us' })).ok, true)
  await h.send()
  const { credentialRevision } = await h.status()
  const audit = pauseVaultFile(t, 'open', file => file === h.auditPath)
  const using = h.assertNoRead()
  await audit.entered
  try {
    assert.equal((await h.call('vault-lock', { provider })).ok, true)
    const other = await team(t, { keychain: h.keychain, identity: h.identity })
    assert.equal((await other.set({ connection, server: 'eu' })).ok, true)
    assert.equal((await h.call('vault-unlock', { provider, connection, credentialRevision })).ok, true)
  } finally { audit.resume() }
  const status = await h.status()
  assert.equal(status.state, 'unlocked')
  assert.notEqual(status.credentialRevision, credentialRevision)
  assert.equal((await using).ran, false)
  assert.deepEqual(h.audit(), [])
  assert.equal(h.reads(), 0)
})

test('idle expiry during audit admission prevents the provider read', async t => {
  let expire
  const timers = {
    setTimeout(fn, ms) {
      if (ms === 300000) { expire = fn; return fn }
      return setTimeout(fn, ms)
    },
    clearTimeout(handle) {
      if (handle === expire) expire = undefined
      else clearTimeout(handle)
    },
  }
  const h = await team(t, { initial: bws, timers })
  assert.equal((await h.set()).ok, true)
  await h.send()
  const audit = pauseVaultFile(t, 'open', file => file === h.auditPath)
  const using = h.assertNoRead()
  await audit.entered
  try { expire() } finally { audit.resume() }
  assert.equal((await using).ran, false)
  assert.deepEqual(h.audit(), [])
  assert.equal(h.reads(), 0)
})

test('Replace preflights a missing keychain inside the queued Settings mutation and preserves the current activation and named use', async t => {
  const h = await team(t, { initial: bws })
  assert.equal((await h.set()).ok, true)
  const { credentialRevision } = await h.status()
  await h.send()
  const runs = h.runs()
  const calls = h.keychain.calls.length
  const audit = h.audit()

  const probing = Promise.withResolvers()
  const releaseProbe = Promise.withResolvers()
  h.overrideStatus(() => {
    probing.resolve()
    return releaseProbe.promise
  })
  const using = h.use()
  await probing.promise
  h.overrideStatus(undefined)

  const refreshing = Promise.withResolvers()
  const releaseRefresh = Promise.withResolvers()
  const refresh = h.rt.refresh
  h.rt.refresh = async () => {
    refreshing.resolve()
    await releaseRefresh.promise
    return refresh()
  }
  const replacement = h.call('vault-token-set', h.setPayload({ server: 'eu', credentialRevision }))
  await refreshing.promise
  h.keychain.available = false
  h.rt.refresh = refresh
  releaseRefresh.resolve()
  assert.equal((await replacement).error?.message, 'No system keychain.')
  h.keychain.available = true

  assert.equal(h.runs(), runs)
  assert.equal(h.keychain.calls.length, calls)
  assert.deepEqual(h.audit(), audit)
  const status = await h.status()
  assert.equal(status.state, 'unlocked')
  assert.equal(status.credentialRevision, credentialRevision)
  releaseProbe.resolve({ state: 'unlocked' })
  assert.match(await using, /DSH_SECRET_FIXTURE_KEY/)
  await h.assertRead()
  assert.equal(h.reads(), 1)
})

test('a failed required revocation save refuses replacement before a delayed store can start', async t => {
  const h = await team(t, { initial: bws })
  assert.equal((await h.set()).ok, true)
  const { credentialRevision } = await h.status()
  await h.send()
  const saving = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  const releaseStore = Promise.withResolvers()
  const persist = h.rt.save
  const store = h.keychain.store
  let stores = 0
  h.rt.save = async options => {
    if (!options?.required) return persist(options)
    saving.resolve()
    await releaseSave.promise
    throw new Error('fixture revocation save refused')
  }
  h.keychain.store = async (...args) => {
    stores++
    await releaseStore.promise
    return store(...args)
  }
  const runs = h.runs()
  const replacement = h.call('vault-token-set', h.setPayload({ server: 'eu', credentialRevision }))
  await saving.promise
  try {
    assert.match(await h.use(), managerRefusal)
  } finally {
    releaseSave.resolve()
    releaseStore.resolve()
    h.rt.save = persist
  }
  assert.equal((await replacement).error?.message, couldNotSet)
  assert.equal(stores, 0)
  assert.equal(h.runs(), runs)
  assert.equal((await h.status()).credentialRevision, credentialRevision)

  let saved = false
  h.rt.save = async options => {
    await persist(options)
    if (options?.required) saved = true
  }
  h.keychain.store = async (...args) => {
    assert.equal(saved, true)
    return store(...args)
  }
  assert.equal((await h.set({ server: 'eu', credentialRevision })).ok, true)
  assert.notEqual((await h.status()).credentialRevision, credentialRevision)
})

test('a committed replacement publishes its revision even if the confirming lookup prevents activation', async t => {
  const h = await team(t, { initial: bws })
  assert.equal((await h.set()).ok, true)
  const { credentialRevision } = await h.status()
  const previous = h.keychain.entries.get(h.identity.item(provider))
  const store = h.keychain.store
  h.keychain.store = async (id, blob) => {
    const stored = await store(id, blob)
    h.keychain.entries.set(id, previous)
    return stored
  }
  assert.equal((await h.set({ server: 'eu', credentialRevision })).error?.message, couldNotSet)
  const status = await h.status()
  assert.equal(status.state, 'locked')
  assert.notEqual(status.credentialRevision, credentialRevision)
  assert.equal((await h.call('vault-unlock', { provider, credentialRevision })).error?.message, changedConnection)
})

test('a store that writes the replacement then times out stays locked and publishes a new revision', async t => {
  let stall = false
  const { keychain, entries, calls } = windowsKeychain({ afterStore: () => stall ? undefined : completed() })
  const h = await team(t, { keychain })
  assert.equal((await h.set()).ok, true)
  const { credentialRevision } = await h.status()
  const id = h.identity.item(provider)
  const before = calls.length
  stall = true
  assert.equal((await h.set({ server: 'eu', credentialRevision })).error?.message, couldNotSet)
  assert.deepEqual(calls.slice(before), [['store', id]])
  const stored = JSON.parse(Buffer.from(entries.get(id), 'base64').toString('utf8'))
  assert.equal(stored.server, 'eu')
  const status = await h.status()
  assert.equal(status.state, 'locked')
  assert.notEqual(status.credentialRevision, credentialRevision)
  assert.equal((await h.call('vault-unlock', { provider, credentialRevision })).error?.message, changedConnection)
  assert.equal((await h.unlock()).ok, true)
})

test('malformed and oversized Set leave the current credential activation and named use intact without helper calls', async t => {
  const h = await team(t, { initial: bws })
  assert.equal((await h.set()).ok, true)
  const { credentialRevision } = await h.status()
  await h.send()
  const runs = h.runs()
  const calls = h.keychain.calls.length
  const audit = h.audit()
  const token = fakeToken()
  for (const invalid of [token.slice(0, token.lastIndexOf(':')) + ':AA==', fakeToken(randomBytes(1425).toString('base64'))]) {
    const result = await h.call('vault-token-set', h.setPayload({ token: invalid, credentialRevision }))
    assert.equal(result.error?.message, couldNotSet)
  }
  assert.equal(h.runs(), runs)
  assert.equal(h.keychain.calls.length, calls)
  assert.deepEqual(h.audit(), audit)
  const status = await h.status()
  assert.equal(status.state, 'unlocked')
  assert.equal(status.credentialRevision, credentialRevision)
  await h.assertRead()
  assert.equal(h.reads(), 1)
})

async function waitManagerStatus(h, match) {
  let status
  for (let i = 0; i < 100; i++) {
    status = await h.status()
    if (match(status)) return status
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Secrets Manager status did not settle: ' + JSON.stringify(status))
}

function advanceTime(t, now = Date.now) {
  let elapsed = 0
  t.mock.method(Date, 'now', () => now() + elapsed)
  return ms => { elapsed += ms }
}

// Another provider plugin comes and goes, then a wait until the maintenance it queued has finished: the barrier runs in
// the same mutation queue, cancels no restore and never reaches the server.
async function toggleOtherProvider(h) {
  const unregister = h.vault.register('fixture-provider', { managed: false, retire: async () => true,
    prepareQuit: async () => ({ ok: true }), status: async () => ({ state: 'locked' }) })
  await unregister()
  await new Promise(resolve => setImmediate(resolve))
  await h.rt.secretEndpoint('secret-delete', { name: 'BARRIER_KEY' }).catch(() => {})
}

// The next store publication is renamed into place, then the file is put back to its previous bytes before the host
// reads it back: the host cannot confirm the write and stops trusting the store until it restarts. Any platform.
function unconfirmNextStoreWrite(t, home) {
  const target = join(home, 'secret-store.json')
  const previous = readFileSync(target)
  const rename = fs.renameSync
  let done = false
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to)
    if (!done && to === target) {
      done = true
      writeFileSync(target, previous)
    }
  })
  return { done: () => done, restore: () => mock.mock.restore() }
}

// The next store publication fails before its rename: the saved store stays as it was, and trusted.
function failNextStoreRename(t, home) {
  const target = join(home, 'secret-store.json')
  const rename = fs.renameSync
  let done = false
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (!done && to === target) {
      done = true
      throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' })
    }
    return rename(from, to)
  })
  return { done: () => done, restore: () => mock.mock.restore() }
}

test('managed Secrets Manager activation and a mapped read schedule no idle timer', async t => {
  const delays = []
  const timers = {
    setTimeout(run, delay) {
      delays.push(delay)
      return setTimeout(run, delay)
    },
    clearTimeout,
  }
  const h = await team(t, { managed: true, timers, ...linuxLegacyKeychain({ helper: true }) })
  assert.equal((await h.set()).ok, true)
  const { identity: account } = await h.status()
  h.map({ ...bws, account })
  await h.send()
  await h.assertRead()
  assert.equal(h.reads(), 1)
  assert.deepEqual(delays, [])
})

test('a restarted host restores Secrets Manager from a file-backed store', async t => {
  const keychain = createKeychain({ platform: 'linux', parent: { PATH: '' } })
  const original = await team(t, { managed: true, keychain })
  assert.equal((await original.set()).ok, true)
  assert.equal(existsSync(join(original.home, 'secret-store-key')), true)
  await original.close()
  const restarted = await team(t, { managed: true, keychain, home: original.home })
  try {
    await waitManagerStatus(restarted, status => status.state === 'unlocked')
    const listing = await restarted.call('vault-items', { provider })
    assert.equal(listing.ok, true)
    assert.equal(listing.value.projects[0].id, restarted.project.id)
  } finally { await restarted.close() }
})

test('a restarted host restores Secrets Manager after the store keychain becomes readable', async t => {
  const advance = advanceTime(t)
  const keychain = memoryKeychain()
  const lookup = keychain.lookup
  let keychainLocked = false
  let blockedReads = 0
  keychain.present = async id => ({ ok: true, present: keychain.entries.has(id) })
  keychain.lookup = async (id, signal) => {
    if (!keychainLocked) return lookup(id, signal)
    blockedReads++
    return { ok: false, code: 'keychain' }
  }
  const original = await team(t, { managed: true, keychain })
  assert.equal((await original.set()).ok, true)
  assert.equal(JSON.parse(readFileSync(join(original.home, 'secret-store.json'), 'utf8')).keyStore, 'keychain')
  await original.close()
  keychainLocked = true
  const restarted = await team(t, { managed: true, keychain, home: original.home })
  try {
    const locked = await waitManagerStatus(restarted, status => status.state === 'locked' && blockedReads > 0)
    assert.equal(locked.connected, true)
    assert.equal(locked.reason, undefined)
    assert.equal(restarted.serverRuns(), 0)
    await new Promise(resolve => setImmediate(resolve))
    keychainLocked = false
    advance(31_000)
    await waitManagerStatus(restarted, status => status.state === 'unlocked')
    assert.equal(restarted.serverRuns(), 1)
  } finally { await restarted.close() }
})

test('Secrets Manager retries an offline restore after 30 seconds and leaves a later manual Lock held', async t => {
  const start = Date.now()
  const advance = advanceTime(t, () => start)
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
  assert.equal((await h.set()).ok, true)
  h.setProjectResult(completed(1, '', 'no report'))
  const before = h.serverRuns()
  await h.remount()
  const locked = await waitManagerStatus(h, status => status.state === 'locked' && h.serverRuns() > before)
  assert.equal(locked.connected, true)
  assert.equal(locked.reason, undefined)
  assert.equal(locked.refused, undefined)
  assert.equal(h.serverRuns(), before + 1)
  // The fake command counts its start. Let the restore handle its result and finish.
  await new Promise(resolve => setImmediate(resolve))
  h.setProjectResult(undefined)
  advance(29_999)
  for (let i = 0; i < 5; i++) assert.equal((await h.status()).state, 'locked')
  assert.equal(h.serverRuns(), before + 1)
  advance(1)
  await waitManagerStatus(h, status => status.state === 'unlocked')
  assert.equal(h.serverRuns(), before + 2)

  assert.equal((await h.call('vault-lock', { provider })).ok, true)
  advance(31_000)
  for (let i = 0; i < 5; i++) assert.equal((await h.status()).state, 'locked')
  assert.equal(h.serverRuns(), before + 2)
})

test('a named live Secrets Manager mapping can trigger a restore without a Settings poll', async t => {
  const advance = advanceTime(t)
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
  assert.equal((await h.set()).ok, true)
  const { identity: account } = await h.status()
  h.map({ ...bws, account })
  await h.send()
  h.setProjectResult(completed(1, '', 'no report'))
  const before = h.serverRuns()
  await h.remount()
  for (let i = 0; i < 100 && h.serverRuns() === before; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(h.serverRuns(), before + 1)
  // The retry can start only after the failed maintenance job has finished.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await h.vault.status({ provider })).state, 'locked')
  h.setProjectResult(undefined)
  advance(31_000)
  assert.match(await h.use(), managerRefusal)
  for (let i = 0; i < 100 && h.vault.connectionOf(provider) === undefined; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(h.vault.connectionOf(provider))
  assert.equal(h.serverRuns(), before + 2)
  await h.assertRead()
  assert.equal(h.reads(), 1)
})

for (const [code, result, reason] of [
  ['auth', completed(1, '', bwsReports.unauthorized), 'Token expired or revoked.'],
  ['no-project', completed(0, '[]'), 'This token sees no project.'],
]) {
  test('Secrets Manager remembers ' + code + ' and does not retry a refused saved token', async t => {
    const advance = advanceTime(t)
    const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
    assert.equal((await h.set()).ok, true)
    if (code === 'no-project') assert.equal((await h.call('vault-lock', { provider })).ok, true)
    h.setProjectResult(result)
    const answer = code === 'auth' ? await h.call('vault-items', { provider }) : await h.unlock()
    assert.equal(answer.error?.message, reason)
    const assertRefused = status => assert.deepEqual(
      [status.state, status.connected, status.reason, status.refused], ['locked', true, reason, true])
    assertRefused(await h.status())
    const before = h.serverRuns()
    advance(31_000)
    for (let i = 0; i < 5; i++) assertRefused(await h.status())
    assert.equal(h.serverRuns(), before)

    await h.remount()
    assertRefused(await waitManagerStatus(h, status => status.refused === true))
    assert.equal(h.serverRuns(), before + 1)
    advance(31_000)
    for (let i = 0; i < 5; i++) assertRefused(await h.status())
    assert.equal(h.serverRuns(), before + 1)
    h.setProjectResult(undefined)
    assert.equal((await h.unlock()).ok, true)
    const unlocked = await h.status()
    assert.deepEqual([unlocked.state, unlocked.reason, unlocked.refused], ['unlocked', undefined, undefined])
  })
}

test('a refused saved Secrets Manager token is named apart from a wrong new one', async t => {
  const advance = advanceTime(t)
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
  const wrong = 'Wrong token or region.'
  const expired = 'Token expired or revoked.'
  const unauthorized = completed(1, '', bwsReports.unauthorized)
  h.setProjectResult(unauthorized)
  assert.equal((await h.set()).error?.message, wrong)
  const unconnected = await h.status()
  assert.deepEqual([unconnected.connected, unconnected.reason, unconnected.refused], [false, undefined, undefined])

  h.setProjectResult(undefined)
  assert.equal((await h.set()).ok, true)
  h.setProjectResult(unauthorized)
  assert.equal((await h.call('vault-items', { provider })).error?.message, expired)
  assert.equal((await h.status()).refused, true)
  assert.equal((await h.status()).reason, expired)
  assert.equal((await h.set({ token: fakeToken() })).error?.message, wrong)
  assert.equal((await h.status()).reason, expired)

  const before = h.serverRuns()
  assert.equal((await h.unlock()).error?.message, expired)
  assert.equal(h.serverRuns(), before + 1)
  advance(31_000)
  for (let i = 0; i < 5; i++) assert.equal((await h.status()).reason, expired)
  assert.equal(h.serverRuns(), before + 1)

  h.setProjectResult(completed(0, '[]'))
  assert.equal((await h.unlock()).error?.message, 'This token sees no project.')
  assert.equal((await h.status()).reason, 'This token sees no project.')
  h.setProjectResult(undefined)
  assert.equal((await h.unlock()).ok, true)
  const unlocked = await h.status()
  assert.deepEqual([unlocked.state, unlocked.reason, unlocked.refused], ['unlocked', undefined, undefined])
})

test('a manual Lock holds when another provider plugin comes and goes', async t => {
  const advance = advanceTime(t)
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
  assert.equal((await h.set()).ok, true)
  assert.equal((await h.call('vault-lock', { provider })).ok, true)
  const before = h.serverRuns()
  const unregister = h.vault.register('fixture-provider', {
    managed: false, retire: async () => true, prepareQuit: async () => ({ ok: true }),
    status: async () => ({ state: 'locked' }),
  })
  for (let i = 0; i < 5; i++) assert.equal((await h.status()).state, 'locked')
  await unregister()
  advance(31_000)
  for (let i = 0; i < 5; i++) assert.equal((await h.status()).state, 'locked')
  assert.equal(h.serverRuns(), before)
  await h.remount()
  await waitManagerStatus(h, status => status.state === 'unlocked')
  assert.equal(h.serverRuns(), before + 1)
})

test('a Replace token that cannot be saved keeps the saved token\'s refusal', async t => {
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
  assert.equal((await h.set()).ok, true)
  h.setProjectResult(completed(1, '', bwsReports.unauthorized))
  assert.equal((await h.call('vault-items', { provider })).error?.message, 'Token expired or revoked.')
  h.setProjectResult(undefined)

  const write = failNextStoreRename(t, h.home)
  assert.notEqual((await h.set({ token: fakeToken() })).ok, true)
  assert.equal(write.done(), true)
  write.restore()
  const status = await h.status()
  assert.deepEqual([status.state, status.connected, status.reason, status.refused], ['locked', true, 'Token expired or revoked.', true])

  const before = h.serverRuns()
  await toggleOtherProvider(h)
  assert.equal(h.serverRuns(), before)
  assert.equal((await h.status()).reason, 'Token expired or revoked.')
})

test('provider registration changes wait 30 seconds after a failed automatic restore', async t => {
  const advance = advanceTime(t)
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
  assert.equal((await h.set()).ok, true)
  h.setProjectResult(completed(1, '', 'no report'))
  const before = h.serverRuns()
  await h.remount()
  for (let i = 0; i < 100 && h.serverRuns() === before; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(h.serverRuns(), before + 1)
  await new Promise(resolve => setImmediate(resolve))

  await toggleOtherProvider(h)
  await toggleOtherProvider(h)
  assert.equal(h.serverRuns(), before + 1)
  assert.equal((await h.status()).state, 'locked')

  h.setProjectResult(undefined)
  advance(31_000)
  await waitManagerStatus(h, status => status.state === 'unlocked')
  assert.equal(h.serverRuns(), before + 2)
})

test('a legacy token the server refused at migration is not submitted again until it changes', async t => {
  const advance = advanceTime(t)
  const legacyBlob = () => Buffer.from(JSON.stringify({ v: 1, token: fakeToken(), server: 'us' })).toString('base64')
  const state = { helper: true, blob: legacyBlob() }
  const h = await team(t, { managed: true, ...linuxLegacyKeychain(state), projectResult: completed(1, '', bwsReports.unauthorized) })
  assert.equal((await h.unlock()).ok, false)
  assert.equal(h.serverRuns(), 1)

  advance(31_000)
  await toggleOtherProvider(h)
  await toggleOtherProvider(h)
  assert.equal(h.serverRuns(), 1)
  assert.equal((await h.status()).connected, false)

  state.blob = legacyBlob()
  h.setProjectResult(undefined)
  await toggleOtherProvider(h)
  await waitManagerStatus(h, status => status.state === 'unlocked')
  assert.ok(h.serverRuns() > 1)
  assert.equal(state.blob === undefined, true)
})

test('a token revoked between its check and its activation is named as the saved token', async t => {
  const h = await team(t, { managed: true, ...linuxLegacyKeychain({ helper: true }) })
  let checks = 0
  h.setProjectResult(() => ++checks === 1 ? undefined : completed(1, '', bwsReports.unauthorized))
  assert.equal((await h.set()).error?.message, 'Token expired or revoked.')
  assert.equal(checks, 2)
  const status = await h.status()
  assert.deepEqual([status.state, status.connected, status.reason, status.refused], ['locked', true, 'Token expired or revoked.', true])
})

// RFC 0034 Q10 amendment (owner, 2026-12-06): on Automagik Cloud the team owner's session sets, replaces and clears the
// Secrets Manager token remotely; every other caller is refused, and each attempt and refusal is audited without the value.
const CLOUD = 'AUTOMAGIK_GATE_CLOUD_WORKSPACE'
const cloudWorkspace = 'fixture-workspace'
const ownerOnly = 'Only the team owner, signed in to this Automagik Cloud workspace, can change Bitwarden here.'
const gatePerson = { issuer: 'https://identity.invalid', subject: 'person-1' }
const person = (roles, extra = {}) => ({ ...direct, 'x-automagik-principal':
  Buffer.from(JSON.stringify({ ...gatePerson, roles, workspace: cloudWorkspace, ...extra })).toString('base64url') })
function inCloud(t) {
  const before = process.env[CLOUD]
  process.env[CLOUD] = cloudWorkspace
  t.after(() => {
    if (before === undefined) delete process.env[CLOUD]
    else process.env[CLOUD] = before
  })
}
async function remote(h, endpoint, payload, headers) {
  const { credentialRevision } = await h.status()
  const { teamTag, storeId, storeRev } = h.rt.secretStoreView()
  return h.call(endpoint, { credentialRevision, store: { teamTag, storeId, storeRev }, ...payload }, headers)
}
const noKeychain = () => createKeychain({ platform: 'linux', parent: { PATH: '' } })
const filesUnder = home => readdirSync(home, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => readFileSync(join(entry.parentPath, entry.name)))

test('Cloud: only the team owner sets, replaces and clears the Secrets Manager token, each audited without the value', async t => {
  inCloud(t)
  const h = await team(t, { managed: true, keychain: noKeychain() })
  const owner = person(['owner'])
  const others = [direct, person(['admin']), person(['member']), person(['guest']), person(['admin', 'member']),
    person(['owner'], { workspace: 'another-workspace' }), person(['owner'], { workspace: undefined }),
    { ...direct, 'x-automagik-principal': 'forged' }]
  for (const headers of others) {
    for (const endpoint of ['vault-token-set', 'vault-token-clear', 'vault-signout', 'bitwarden-setup']) {
      const answer = await remote(h, endpoint, h.setPayload(), headers)
      assert.deepEqual([answer.ok, answer.error?.code, answer.error?.message], [false, 'bot/refused', ownerOnly])
    }
  }
  assert.notEqual((await h.status()).state, 'unlocked')
  assert.equal(h.serverRuns(), 0)
  const refusals = h.audit()
  // Set, Clear and Sign out per caller; the setup holds no token and is refused without a row.
  assert.equal(refusals.length, others.length * 3)
  for (const row of refusals) {
    assert.deepEqual(Object.keys(row).sort(), ['action', 'consumer', 'provider', 'result', 'route', 'time', 'who'])
    assert.deepEqual([row.consumer, row.provider, row.route, row.result], ['token', provider, 'cloud-refused', 'refused'])
  }
  assert.deepEqual(refusals.map(row => row.who === 'unknown' ? 'unknown' : row.who.subject),
    others.flatMap(headers => Array(3).fill(headers === direct || headers['x-automagik-principal'] === 'forged' ? 'unknown' : 'person-1')))

  const replacement = fakeToken()
  assert.equal((await remote(h, 'vault-token-set', h.setPayload(), owner)).ok, true)
  assert.equal((await h.status()).state, 'unlocked')
  assert.equal((await remote(h, 'vault-token-set', h.setPayload({ token: replacement, server: 'eu' }), owner)).ok, true)
  assert.equal((await h.status()).state, 'unlocked')
  assert.equal((await remote(h, 'vault-token-clear', { provider, connection: provider }, owner)).ok, true)
  assert.notEqual((await h.status()).state, 'unlocked')
  const rows = h.audit().slice(refusals.length)
  assert.deepEqual(rows.map(({ action, result, route }) => [action, result, route]), [
    ['set', 'attempted', 'cloud-owner'], ['set', 'ok', 'cloud-owner'],
    ['replace', 'attempted', 'cloud-owner'], ['replace', 'ok', 'cloud-owner'],
    ['clear', 'attempted', 'cloud-owner'], ['clear', 'ok', 'cloud-owner']])
  for (const row of rows) {
    assert.deepEqual(row.who, gatePerson)
    assert.equal(Number.isSafeInteger(row.time), true)
  }
  // The setup reaches the host for the owner and names the step that failed: this fixture has no plugin manager.
  const setup = await remote(h, 'bitwarden-setup', {}, owner)
  assert.deepEqual([setup.error?.reason, setup.error?.message],
    ['setup-manager', 'Check the plugin manager: this DSH has no plugin manager to turn the Vault plugins on.'])
  // Neither token reaches the audit, a log line or any file of the team; close() checks the first token the same way.
  const tokens = [h.setPayload().token, replacement]
  for (const text of [readFileSync(h.auditPath, 'utf8'), JSON.stringify(h.warnings), ...filesUnder(h.home)]) {
    for (const token of tokens) assert.equal(text.includes(token), false)
  }
})

test('Cloud: the token the owner set is stored encrypted and restored after a restart', async t => {
  inCloud(t)
  const keychain = noKeychain()
  const original = await team(t, { managed: true, keychain })
  const { token } = original.setPayload()
  assert.equal((await remote(original, 'vault-token-set', original.setPayload(), person(['owner']))).ok, true)
  assert.equal(existsSync(join(original.home, 'secret-store-key')), true)
  for (const bytes of filesUnder(original.home)) assert.equal(bytes.includes(token), false)
  await original.close()
  const restarted = await team(t, { managed: true, keychain, home: original.home })
  try {
    await waitManagerStatus(restarted, status => status.state === 'unlocked')
  } finally { await restarted.close() }
})

test('Cloud: an owner change is refused, and nothing changes, when its audit row cannot be written', async t => {
  inCloud(t)
  const h = await team(t, { managed: true, keychain: noKeychain() })
  fs.mkdirSync(h.auditPath)
  const answer = await remote(h, 'vault-token-set', h.setPayload(), person(['owner']))
  assert.equal(answer.error?.message, 'This host cannot record vault activity, so nothing was changed.')
  assert.notEqual((await h.status()).state, 'unlocked')
  assert.equal(h.serverRuns(), 0)
})
