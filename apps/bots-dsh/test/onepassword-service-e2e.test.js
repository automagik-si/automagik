import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as onePassword from '../../vault-onepassword-dsh/index.js'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { namedVaultUse } from './fixtures/named-vault-use.mjs'
import { createSecretStore as createV3180Store } from './fixtures/secret-store-v3.180.js'
import { text, visit } from './fixtures/vault-settings-render.mjs'
import { cardPage } from './helpers/card-page.js'
import { captureWaterfall } from './support/capture-waterfall.js'

const provider = 'onepassword-service'
const bot = 'fixture-bot'
const loginKey = 'SERVICE_LOGIN'
const apiKey = 'API_CREDENTIAL'
const renamedKey = 'SECOND_LOGIN'
const typedKey = 'TYPED_CONTROL'
const importLabel = 'Import from 1Password'
const tokenLabel = '1Password service account token'
const rateText = "1Password's request limit was reached. Try again later."
const disclosure = 'Only items with a password or a credential are listed.'
const digest = value => createHash('sha256').update(value).digest('hex')
const synthetic = () => randomBytes(24).toString('hex')
const identity = token => 'op1:' + digest(token).slice(0, 32)

function loadVaultCore(t) {
  const vaultURL = new URL('../../vault-dsh/index.js', import.meta.url).href
  const providerURL = new URL('../../vault-onepassword-dsh/', import.meta.url).href
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(providerURL) && specifier === '@automagik/vault-dsh/lifecycle') {
      return next(specifier, { ...context, parentURL: vaultURL })
    }
    if (context.parentURL === vaultURL && specifier.startsWith('@deepseek-ai/')) {
      return next(specifier, { ...context, parentURL: import.meta.url })
    }
    return next(specifier, context)
  } })
  t.after(() => hook.deregister())
  return import(vaultURL)
}

async function mountProvider(ctx, sdk) {
  return ctx.plugin({
    async apply(sub) {
      // The entry mounts a waiting child, whose fiber owns the async registration.
      let waiting
      const off = sub.on('internal/plugin', fiber => {
        if (fiber.parent.fiber === sub.fiber) waiting = fiber
      })
      try { onePassword.apply(sub, {}, { sdk }) } finally { off() }
      assert.ok(waiting)
      await waiting.await()
    },
  })
}

function sdkFixture(root) {
  const vaults = [{ id: 'a'.repeat(26), title: 'Shared vault' }, { id: 'b'.repeat(26), title: 'Work vault' }]
  const item = (id, vault, title, category, field, state = 'active') => ({
    id: id.repeat(26), vaultId: vault.id, title, category, state, field, value: field && synthetic(),
  })
  const login = item('c', vaults[0], 'Service login', 'Login', 'password')
  const api = item('d', vaults[1], 'API Credential', 'ApiCredentials', 'credential')
  const duplicate = item('e', vaults[1], login.title, 'Login', 'password')
  const note = item('f', vaults[0], 'Secure note', 'SecureNote')
  const archived = item('g', vaults[1], 'Archived login', 'Login', 'password', 'archived')
  const items = [login, api, duplicate, note, archived]
  const tokens = [0, 1].map(() => ['ops', 'synthetic', synthetic()].join('_'))
  const rateFile = join(root, 'rate-next-listing')
  const path = join(root, 'sdk.mjs')
  writeFileSync(path, `
import { createHash } from 'node:crypto'
import { existsSync, unlinkSync } from 'node:fs'

const vaults = ${JSON.stringify(vaults)}
const items = ${JSON.stringify(items)}
const tokenDigests = ${JSON.stringify(tokens.map(digest))}
const rateFile = ${JSON.stringify(rateFile)}

export class RateLimitExceededError extends Error {}

export async function createClient({ auth }) {
  if (!tokenDigests.includes(createHash('sha256').update(auth).digest('hex'))) throw new Error('Unexpected token')
  return {
    vaults: { list: async () => vaults },
    items: { async list(vaultId) {
      if (existsSync(rateFile)) {
        unlinkSync(rateFile)
        throw new RateLimitExceededError()
      }
      return items.filter(row => row.vaultId === vaultId).map(({ field, value, ...overview }) => overview)
    } },
    secrets: { async resolveAll([ref]) {
      const row = items.find(item => item.field && ref === 'op://' + item.vaultId + '/' + item.id + '/' + item.field)
      if (!row) throw new Error('Unexpected reference')
      const content = { vaultId: row.vaultId, itemId: row.id, secret: row.value }
      return { individualResponses: { [ref]: { content } } }
    } },
  }
}
`, { mode: 0o600 })
  return { sdk: pathToFileURL(path).href, tokens, login, api, duplicate,
    rateNextListing: () => writeFileSync(rateFile, ''),
    ratePending: () => existsSync(rateFile),
  }
}

async function until(check, message) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const value = await check()
    if (value) return value
    await delay(10)
  }
  assert.fail(message)
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'onepassword-service-e2e-'))
  const home = join(root, 'team')
  const window = randomBytes(32).toString('hex')
  const environment = { AUTOMAGIK_HOME: join(root, 'app'), DSH_HOME: join(root, 'dsh'),
    AUTOMAGIK_APP_BROWSER: '1', AUTOMAGIK_WINDOW_DIGEST: digest(window), AUTOMAGIK_GATE_CLOUD_WORKSPACE: '' }
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]))
  const send = Object.getOwnPropertyDescriptor(process, 'send')
  let ctx, core
  const close = async () => {
    try { await ctx?.dispose() } finally { await core?.fiber.dispose() }
    ctx = core = undefined
  }
  t.after(async () => {
    try { await close() } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      if (send === undefined) delete process.send
      else Object.defineProperty(process, 'send', send)
      rmSync(root, { recursive: true, force: true })
    }
  })
  Object.assign(process.env, environment)
  process.send = () => true
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, mainBotIds: [bot],
    rooms: {}, exchanges: [], questions: {},
    bots: { [bot]: { id: bot, sessionId: bot, name: 'Fixture', role: 'Coordinator', createdAt: 1 } } }))
  const fake = sdkFixture(root)
  const { apply: applyVault } = await loadVaultCore(t)

  async function start({ vaultOn = true, providerOn = true } = {}) {
    await close()
    core = new Context()
    if (vaultOn) await core.plugin({ apply: sub => applyVault(sub, {}, { keychain: { available: false } }) })
    if (providerOn) await mountProvider(core, fake.sdk)
    const vault = core.get('secretSources')
    ctx = fakeContext({ services: {
      pluginManager: { listBundles: async () => [{ name: '@automagik/vault-dsh', installed: true, enabled: vaultOn }] },
    } })
    ctx.inject = (names, attach) => {
      if (vault && Array.isArray(names) && names.length === 1 && names[0] === 'secretSources') {
        attach({ secretSources: vault, effect: ctx.effect })
      }
    }
    const named = namedVaultUse(ctx, { id: bot, cwd: home, name: loginKey })
    const waterfall = captureWaterfall(ctx, 'tools/execute')
    const deliveries = []
    ctx.tools.execute = async ({ calls, agent, signal, toolStep }) => {
      assert.equal(calls.length, 1)
      const [call] = calls
      const exec = { name: call.name, definition: ctx.tools.get(call.name, agent), callId: call.id, agent, signal, toolStep, arguments: JSON.parse(call.arguments) }
      const result = await waterfall.waterfall(ctx, 'tools/execute', exec, () => {
        const value = named.env(exec)['DSH_SECRET_' + loginKey]
        deliveries.push(value === undefined ? undefined : digest(value))
        return { content: [{ type: 'text', text: value ?? '' }] }
      })
      return { results: [{ result }] }
    }
    let route
    ctx.connection.fetch.register = entry => { if (entry.path === '/api/omni-ui') route = entry; return () => {} }
    ctx.sessions = { flush: async () => {} }
    apply(ctx, { home, github: false, diagnosticsFile: false })
    const rt = ctx.get('omniTeam')
    rt.deliver = async () => {}
    await rt.load()
    await rt.loadSecrets()
    assert.equal(rt.readOnly(), undefined)

    const imports = []
    const actions = new Map()
    const call = async (endpoint, payload = {}, signal) => {
      const response = await route.fetch(new Request('http://localhost/api/omni-ui', {
        method: 'POST', headers: { 'x-automagik-window': window }, signal, body: JSON.stringify({ endpoint, payload }),
      }))
      const answer = await response.json()
      const serialized = JSON.stringify(answer)
      for (const secret of [...fake.tokens, fake.login.value, fake.api.value, fake.duplicate.value]) {
        assert.equal(serialized.includes(secret), false, 'Settings responses keep credentials private')
      }
      if (answer.ok !== true) throw Object.assign(new Error(answer.error?.message), answer.error)
      if (endpoint === 'secret-import') imports.push(...payload.items)
      if (endpoint === 'secret-import-update' || endpoint === 'secret-import-remove') actions.set(endpoint, answer.value)
      return answer.value
    }
    const use = async () => {
      await named.send()
      return rt.teamTools.find(tool => tool.name === 'use_secret').execute({
        name: loginKey, command: 'echo "$DSH_SECRET_' + loginKey + '"',
      }, { agent: named.agent() })
    }
    return { vault, rt, call, use, deliveries, imports, actions, page: cardPage({ call }),
      status: () => call('vault-status', { provider }),
    }
  }
  return { ...fake, home, start }
}

async function click(node, label) {
  assert.ok(node, 'Missing control ' + label)
  assert.equal(node.props.disabled ?? false, false, label)
  await node.props.onClick()
}

async function submitToken(page, token) {
  const input = page.input(tokenLabel)
  assert.equal(input?.props.type, 'password')
  input.props.ref.current.value = token
  await page.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await page.ready()
}

test('1Password service-account copies through Settings, the worker and a Bot command', async t => {
  const h = await fixture(t)
  const [original, replacement] = h.tokens
  let app = await h.start()
  assert.deepEqual(app.vault.providers, [provider])
  const typedValue = synthetic()
  const { teamTag, storeId, storeRev } = (await app.call('state')).secretSources.store
  await app.call('secret-set', { name: typedKey, value: typedValue, store: { teamTag, storeId, storeRev } })

  let page = await app.page()
  const button = label => click(page.button(label), label)
  const switches = () => visit(page.render(), node => node.props.role === 'switch')
  const toggle = name => switches().find(node => node.props['aria-label'] === name)
  const saved = name => page.find(node => node.type === 'code' && text(node) === name)
  const listed = () => switches().length === 3
  const copiedKeys = [loginKey, apiKey, renamedKey]
  const savedValues = () => copiedKeys.map(name => digest(app.rt.secretValue(name) ?? ''))
  const expectedValues = [h.login, h.api, h.duplicate].map(item => digest(item.value))
  const imported = (name, item) => ({ name, item: item.vaultId + '/' + item.id, field: item.field, purpose: '' })

  await page.openProvider('1Password')
  await button('Connect')
  await submitToken(page, original)
  const initial = await app.status()
  assert.equal(initial.connected, true)
  assert.equal(initial.state, 'unlocked')
  assert.equal(initial.connection, identity(original))

  await until(listed, 'The two vaults did not finish listing')
  assert.deepEqual(visit(page.render(), node => node.props.role === 'heading').map(text), ['Shared vault', 'Work vault'])
  assert.deepEqual(switches().map(node => node.props['aria-label']), [loginKey, apiKey, loginKey])
  assert.doesNotMatch(text(page.render()), /Secure note|Archived login/i)

  await click(toggle(loginKey), loginKey)
  await click(toggle(apiKey), apiKey)
  assert.deepEqual(structuredClone(app.imports), [imported(loginKey, h.login), imported(apiKey, h.api)])
  assert.ok(saved(loginKey), 'The Login copy is in Secrets')
  assert.ok(saved(apiKey), 'The API Credential copy is in Secrets')
  const rows = visit(page.find(node => node.type === 'dialog'), node => node.props.role === 'switch' || node.props.className === 'bt-set-hint')
  const lastItem = rows.findLastIndex(node => node.props.role === 'switch')
  assert.ok(lastItem >= 0 && rows.findIndex(node => text(node) === disclosure) > lastItem)

  app = await h.start()
  const restored = await until(async () => {
    const status = await app.status()
    return status.state === 'unlocked' && status
  }, 'Restart did not restore the saved token')
  assert.equal(restored.connection, initial.connection)
  assert.notEqual(restored.registration, initial.registration)
  page = await app.page()
  assert.ok(saved(loginKey) && saved(apiKey), 'Both copies survived restart')

  assert.equal(await app.use(), '[secret:' + loginKey + ']')
  assert.deepEqual(app.deliveries, [digest(h.login.value)])

  await page.openProvider('1Password')
  await until(() => page.button(importLabel), 'Settings did not offer Import after restart')
  await button(importLabel)
  await until(() => toggle(loginKey), 'The other item with the same title did not appear')
  assert.deepEqual(switches().map(node => node.props['aria-label']), [loginKey])
  await click(toggle(loginKey), loginKey)
  assert.equal(text(page.find(node => node.props.role === 'alert')), 'Choose a name that is not already saved.')
  assert.equal(app.imports.length, 0)
  await click(page.input('Rename ' + loginKey), 'Rename ' + loginKey)
  page.fill('Key name', renamedKey)
  page.input('Key name').props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() {} })
  await click(toggle(renamedKey), renamedKey)
  assert.deepEqual(structuredClone(app.imports), [imported(renamedKey, h.duplicate)])
  assert.ok(saved(renamedKey), 'The renamed copy is in Secrets')

  await button('Lock')
  assert.equal((await app.status()).state, 'locked')
  await until(() => page.button('Unlock'), 'The locked card did not offer Unlock')
  await button('Unlock')
  const unlocked = await app.status()
  assert.equal(unlocked.state, 'unlocked')
  assert.equal(unlocked.connection, initial.connection)
  await until(() => page.button('Lock'), 'The card did not show the unlocked state')

  assert.deepEqual(savedValues(), expectedValues)
  await button('Update')
  assert.deepEqual(app.actions.get('secret-import-update'), { copied: 3, removed: 0, refused: 0 })
  assert.deepEqual(savedValues(), expectedValues, 'Update preserved every value')

  const copiesBeforeReplace = (await app.call('state')).secretSources.store.sources
  await button('Replace token')
  await submitToken(page, replacement)
  const replaced = await app.status()
  assert.equal(replaced.state, 'unlocked')
  assert.equal(replaced.connection, identity(replacement))
  assert.notEqual(replaced.connection, initial.connection)
  assert.deepEqual((await app.call('state')).secretSources.store.sources, copiesBeforeReplace)
  assert.deepEqual(savedValues(), expectedValues)

  // Start the rate check with a card whose status comes from the replacement connection.
  page = await app.page()
  await page.openProvider('1Password')
  await until(() => page.button(importLabel), 'Settings did not offer Import after replacement')
  h.rateNextListing()
  await button(importLabel)
  await until(() => page.find(node => node.props.role === 'status' && text(node) === rateText), 'The card did not show the rate-limit text')
  assert.equal(h.ratePending(), false)
  const afterRate = await app.status()
  assert.equal(afterRate.state, 'unlocked')
  assert.equal(afterRate.connection, replaced.connection)
  assert.equal(afterRate.refused, undefined)
  assert.equal(app.vault.credentialRefusal({ provider }), undefined)

  await button('Sign out')
  assert.equal((await app.status()).connected, false)
  assert.equal(app.vault.connectionOf(provider), undefined)
  await until(() => page.button('Connect'), 'Sign out did not return to Connect')
  await button('Connect')
  await until(() => page.input(tokenLabel), 'Connect did not ask for a token after Sign out')
  assert.deepEqual(savedValues(), expectedValues)
  assert.equal(await app.use(), '[secret:' + loginKey + ']')
  assert.deepEqual(app.deliveries, [digest(h.login.value), digest(h.login.value)])

  await button('Remove')
  await button('Remove')
  assert.deepEqual(app.actions.get('secret-import-remove'), { removed: 3 })
  for (const key of copiedKeys) assert.equal(saved(key), undefined, key + ' was removed from Secrets')
  const frozen = createV3180Store(h.home, { service: () => undefined })
  const base = frozen.snapshot()
  assert.equal(base.valid, true)
  assert.deepEqual(Object.keys(base.doc.sources), [])
  const view = frozen.view(base)
  assert.deepEqual([...view.rows.keys()], [typedKey])
  assert.equal(view.unavailable.size, 0)
  assert.equal(view.rows.get(typedKey).value === typedValue, true)

  // Give both OFF cases a real saved copy to withhold after the Remove check.
  await submitToken(page, replacement)
  await until(listed, 'Reconnecting did not list the items again')
  await click(toggle(loginKey), loginKey)
  assert.equal(app.rt.secretValue(loginKey) === h.login.value, true)

  app = await h.start({ vaultOn: false })
  assert.equal(app.rt.secretSourcesPresent(), false)
  assert.equal(await app.use(), `I can't use ${loginKey}: Vault is off.`)
  assert.equal(app.deliveries.length, 0)

  app = await h.start({ providerOn: false })
  assert.equal(app.rt.secretSourcesPresent(), true)
  assert.deepEqual(app.vault.providers, [])
  assert.equal(await app.use(), 'There is no key named ' + loginKey + '.')
  assert.equal(app.deliveries.length, 0)
})
