import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { ensureCli } from '../../vault-dsh/src/clis/install.js'
import * as bitwarden from '../../vault-dsh/providers/bitwarden.js'
import * as secretsManager from '../../vault-dsh/providers/bitwarden-secrets.js'
import { keychainIdentity } from '../../vault-dsh/src/keychain/index.js'
import { completed, fakeToken, memoryKeychain } from '../../vault-dsh/test/fixtures/bws.mjs'
import { bwsReports } from '../../vault-dsh/test/fixtures/bws-reports.mjs'
import { captureWaterfall } from './support/capture-waterfall.js'
import { apply } from '../index.js'
import * as secretHost from '../src/host/secrets.js'
import { fakeContext } from './fake-ctx.js'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const synthetic = () => randomBytes(24).toString('hex')
const vaultRoot = new URL('../../vault-dsh/', import.meta.url).href
const harness = registerHooks({ resolve(specifier, context, nextResolve) {
  const fromVault = context.parentURL?.startsWith(vaultRoot) && specifier.startsWith('@deepseek-ai/')
  return nextResolve(specifier, fromVault ? { ...context, parentURL: import.meta.url } : context)
} })
const core = await import('../../vault-dsh/index.js')
harness.deregister()

const bot = 'fixture'
const state = {
  version: 1, revision: 1, mainBotIds: [bot], rooms: {}, exchanges: [], questions: {},
  bots: { [bot]: { id: bot, sessionId: bot, name: 'Fixture', role: 'Coordinator' } },
}

for (const provider of ['bitwarden', 'bitwarden-secrets']) {
  test(provider + ' can connect, import, refresh, withdraw and re-import without inheriting access', async t => {
    const root = mkdtempSync(join(tmpdir(), 'provider-e2e-'))
    const home = join(root, 'team')
    const appHome = join(root, 'app')
    mkdirSync(home)
    writeFileSync(join(home, 'state.json'), JSON.stringify(state))
    const window = randomBytes(32).toString('hex')
    const previousEnv = {
      AUTOMAGIK_HOME: process.env.AUTOMAGIK_HOME,
      AUTOMAGIK_APP_BROWSER: process.env.AUTOMAGIK_APP_BROWSER,
      AUTOMAGIK_WINDOW_DIGEST: process.env.AUTOMAGIK_WINDOW_DIGEST,
    }
    process.env.AUTOMAGIK_HOME = appHome
    process.env.AUTOMAGIK_APP_BROWSER = '1'
    process.env.AUTOMAGIK_WINDOW_DIGEST = digest(window)
    const send = process.send
    process.send = () => true
    const managed = provider === 'bitwarden-secrets'
    const field = managed ? 'value' : 'login.password'
    const userId = randomUUID()
    const organizationId = randomUUID()
    const project = { id: randomUUID(), name: 'Fixture project', organizationId }
    const token = fakeToken()
    const password = synthetic()
    const session = randomBytes(32).toString('base64')
    const entries = new Map([['FIRST', randomUUID()], ['SECOND', randomUUID()]])
    const items = new Map([...entries.values()].map(id => [id, synthetic()]))
    const legacyFile = join(home, 'vault-sources.json')
    if (!managed) writeFileSync(legacyFile, JSON.stringify({ version: 1, sources: {
      LEGACY: { provider, connection: 'legacy-label', item: entries.get('SECOND'), field, scope: ['fixture'] },
    } }), { mode: 0o600 })
    let identity404 = false
    let calls = 0
    const bwResponse = data => completed(0, JSON.stringify({ success: true, data }))
    const runBw = async (args, options) => {
      const file = join(options.dataDir, 'data.json')
      if (args[0] === '--version') return completed(0, '2026.10.1')
      if (args[0] === 'login') {
        calls++
        assert.equal(options.password === password && args.includes(password) === false, true)
        writeFileSync(file, JSON.stringify({ userId, fixture: synthetic() }), { mode: 0o600 })
        return completed(0, session)
      }
      if (args[0] === 'unlock') return completed(0, session)
      if (args[0] === 'status') return bwResponse({ template: {
        status: existsSync(file) ? options.session ? 'unlocked' : 'locked' : 'unauthenticated', userId, serverUrl: null,
      } })
      if (args[0] === 'sync') return bwResponse({ object: 'message', title: 'Syncing complete.' })
      if (args[0] === 'list') return bwResponse({ object: 'list', data: [...items].map(([id, value]) =>
        ({ id, name: 'Picker label ' + [...entries].find(([, item]) => item === id)[0], type: 1, login: { password: value } })) })
      if (args[0] === 'get') {
        const value = items.get(args[2])
        return value === undefined ? completed(1, JSON.stringify({ success: false, message: 'Not found.' }))
          : bwResponse({ id: args[2], type: 1, login: { password: value } })
      }
      return completed()
    }
    let expectedLaunch
    const runBws = async (args, limits) => {
      assert.deepEqual(limits.launch, expectedLaunch)
      if (args[0] === '--version') return completed(0, 'bws 2.1.0\n')
      if (args[0] === 'project') {
        if (limits.token !== undefined) calls++
        return completed(0, JSON.stringify([project]))
      }
      const id = args[2]
      if (args[1] === 'list') return completed(0, JSON.stringify([...items].map(([id, value]) => ({
        id, organizationId, projectId: project.id, key: 'Picker label ' + [...entries].find(([, item]) => item === id)[0], value,
      }))))
      if (items.has(id)) return completed(0, JSON.stringify({ id, organizationId, value: items.get(id) }))
      const report = identity404 ? bwsReports.notFound
        : bwsReports.notFound.replace('main.rs:107', 'command/secret.rs:133')
      return completed(1, '', report)
    }
    const coreCtx = new Context()
    const keychain = memoryKeychain()
    keychain.present = async id => ({ ok: true, present: keychain.entries.has(id) })
    coreCtx.provide('profileContext', { dir: home })
    await coreCtx.plugin({ apply: ctx => core.apply(ctx, {}, { keychain }) })
    const service = coreCtx.get('secretSources')
    const legacyItem = keychainIdentity(coreCtx).item('bitwarden-secrets')
    const lookup = keychain.lookup
    let inspectionFailed = false
    keychain.lookup = async (id, signal) => id === legacyItem && inspectionFailed
      ? { ok: false, code: 'keychain' } : lookup(id, signal)
    const entry = managed ? secretsManager : bitwarden
    const archive = Buffer.from('synthetic verified package')
    const packageName = '@bitwarden/cli'
    const version = '2026.10.1'
    const manifest = { name: packageName, version }
    let downloads = 0
    let versionProbes = 0
    const ensure = async (id, options) => {
      const installed = await ensureCli(id, {
        ...options, home: join(appHome, 'vault'), platform: 'linux', arch: 'x64',
        pins: { bw: { version, bin: 'node_modules/@bitwarden/cli/build/bw.js' },
          bws: { version: '2.1.0', assets: { 'linux-x64': {
            url: 'https://fixture.invalid/bws.zip', sha256: digest(archive), bin: 'bws',
          } } } },
        fetch: async () => { downloads++; return new Response(archive) },
        unpack: async bytes => Buffer.from(bytes),
        run: async () => { versionProbes++; return completed(0, id === 'bw' ? version : 'bws 2.1.0\n') },
        bwLock: { version, packages: { [packageName]: [packageName + '@' + version,
          'sha512-' + createHash('sha512').update(archive).digest('base64')] } },
        runPackageTool: async (_file, args) => {
          if (args[0] === '-tzf') return { stdout: 'package/package.json\npackage/build/bw.js\n' }
          if (args[0] === '-tvzf') return { stdout: '- package/package.json\n- package/build/bw.js\n' }
          const dest = args[args.indexOf('-C') + 1]
          mkdirSync(join(dest, 'build'))
          writeFileSync(join(dest, 'package.json'), JSON.stringify(manifest))
          writeFileSync(join(dest, 'build', 'bw.js'), '// fake executable is dispatched below')
          return { stdout: '' }
        },
      })
      expectedLaunch = installed.launch
      return installed
    }
    const mount = () => coreCtx.plugin({ inject: entry.inject,
      apply: ctx => entry.apply(ctx, undefined, { ensure, run: managed ? runBws : runBw }) })
    let providerEntry
    let transport, shellEnv
    const ctx = fakeContext({ services: { secretSources: service,
      shellEnv: { register(entry) { shellEnv = entry; return () => {} } },
    } })
    t.after(async () => {
      await coreCtx.fiber.dispose()
      await ctx.dispose()
      rmSync(root, { recursive: true, force: true })
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      if (send === undefined) delete process.send
      else process.send = send
    })
    ctx.registry = new Map()
    ctx.workspaceRegistry = { get: () => ({ path: home }) }
    ctx.connection.fetch.register = entry => { transport = entry; return () => {} }
    ctx.sessions = { flush: async () => {} }
    const tools = captureWaterfall(ctx, 'tools/execute')
    apply(ctx, { home, github: false, diagnosticsFile: false })
    const rt = ctx.get('omniTeam')
    rt.deliver = async () => {}
    await rt.load()
    await rt.loadSecrets()
    const agent = { id: bot, session: { id: bot, header: { id: bot, cwd: home } } }
    function env() { return shellEnv.resolve({ agent, arguments: {} }) }
    async function call(endpoint, payload = {}, headers = {}) {
      const response = await transport.fetch(new Request('http://localhost/api/omni-ui', {
        method: 'POST', headers: { 'x-automagik-window': window, ...headers },
        body: JSON.stringify({ endpoint, payload }),
      }))
      const body = await response.json()
      return { ...body, cache: response.headers.get('cache-control') }
    }
    const view = async () => (await call('state')).value
    const reviewed = async () => {
      const { teamTag, storeId, storeRev } = (await view()).secretSources.store
      return { teamTag, storeId, storeRev }
    }
    assert.deepEqual(service.providers, [])
    providerEntry = await mount()
    assert.deepEqual(service.providers, [provider])
    assert.equal(downloads, 1)
    assert.equal(versionProbes, 1)
    const endpoint = managed ? 'vault-token-set' : 'vault-login'
    const body = { provider, store: await reviewed(), ...(managed
      ? { server: 'us', token } : { email: 'fixture@example.invalid', password }) }
    assert.equal((await call(endpoint, body, { 'x-automagik-principal': 'fixture-remote' })).ok, false)
    assert.equal(calls, 0)
    const login = await call(endpoint, body)
    assert.equal(login.ok, true, 'local connection succeeds through the real dispatcher')
    assert.equal(login.cache, 'no-store')
    assert.equal(calls, managed ? 2 : 1)
    const pick = async () => {
      const body = { provider }
      if (managed) {
        const projects = (await call('vault-items', body)).value.projects
        assert.equal(projects.length, 1)
        body.project = projects[0].id
      }
      const list = (await call('vault-items', body)).value
      const selected = list.items.map(item => {
        const name = item.name.replace('Picker label ', '')
        assert.equal(item.fields.some(choice => choice.selector === field), true)
        return { name, item: item.id, field }
      })
      const { identity, registration, generation } = list
      return { selected, identity, registration, generation }
    }
    const picked = await pick()
    assert.deepEqual(picked.selected.map(item => item.name), ['FIRST', 'SECOND'])
    const choose = async (picker, choices = picker.selected, store = undefined) => {
      const { identity, registration, generation } = picker
      return call('secret-import', { provider, connection: identity, identity, registration, generation, items: choices, store: store ?? await reviewed() })
    }
    const storeBeforeImport = await reviewed()
    const callsBeforeImport = calls
    const [firstChoice, secondChoice] = picked.selected
    assert.equal((await choose(picked, [firstChoice, { ...secondChoice, name: firstChoice.name }])).ok, false)
    assert.equal(calls, callsBeforeImport, 'a duplicate name refuses the whole batch before provider reads')
    assert.equal((await choose(picked)).ok, true)

    const storeFile = join(home, 'secret-store.json')
    const sealedAfterImport = digest(readFileSync(storeFile))
    const callsAfterImport = calls
    const conflicting = [{ ...firstChoice, name: 'NEW_NAME' }, { ...firstChoice, name: secondChoice.name }]
    assert.equal((await choose(picked, conflicting, storeBeforeImport)).ok, false)
    assert.equal((await choose(picked, conflicting)).ok, false)
    assert.equal(calls, callsAfterImport)
    assert.equal(digest(readFileSync(storeFile)), sealedAfterImport, 'the entire conflicting batch is refused')
    const staleStore = await reviewed()
    const ask = name => rt.teamTools.find(tool => tool.name === 'request_secret')
      .execute({ name, purpose: 'Fixture operation' }, { agent, callId: randomUUID(), concludeTurn() {} })
    for (const name of entries.keys()) {
      assert.equal(Object.hasOwn(env(), 'DSH_SECRET_' + name), false)
      assert.match(await ask(name), /card asking the user to let/)
      const card = (await view()).secretRequests[bot].find(request => request.status === 'pending')
      assert.equal((await call('secret-allow', { requestId: card.id, store: await reviewed() })).ok, true)
    }
    await t.test('stale Settings sign-out preserves the active account and grant', async () => {
      const storeFile = join(home, 'secret-store.json')
      const before = digest(readFileSync(storeFile))
      const started = calls
      const oldWindow = { ...body, store: staleStore, credentialRevision: managed ? 'stale-window' : undefined }
      assert.equal((await call(endpoint, oldWindow)).ok, false, 'stale login or replacement never starts a credential command')
      const stale = await call('vault-signout', { provider, store: staleStore,
        credentialRevision: managed ? 'stale-window' : undefined })
      assert.equal(stale.ok, false, 'stale Settings sign-out refuses before changing the active account')
      assert.equal(service.connectionOf(provider) !== undefined, true, 'the replacement connection stays active')
      assert.equal(calls, started)
      assert.equal(digest(readFileSync(storeFile)), before, 'the sealed state survives')
      assert.equal(Object.hasOwn(env(), 'DSH_SECRET_SECOND'), true, 'the existing grant remains')
    })
    const mutation = async operation => call(operation, {
      provider, sourceId: (await view()).secretSources.store.sources[0].id, ...service.connectionOf(provider), store: await reviewed(),
    })
    const second = entries.get('SECOND')
    items.set(second, synthetic())
    assert.equal((await mutation('secret-import-update')).ok, true)
    assert.equal(digest(env().DSH_SECRET_SECOND), digest(items.get(second)))
    const masked = await tools.waterfall(ctx, 'tools/execute',
      { agent, name: 'bash', arguments: { command: 'echo "$DSH_SECRET_SECOND"' } },
      () => ({ content: [{ type: 'text', text: env().DSH_SECRET_SECOND }] }))
    assert.equal(masked.content[0].text === '[secret:SECOND]', true)
    items.delete(entries.get('FIRST'))
    if (managed) {
      identity404 = true
      assert.equal((await mutation('secret-import-update')).ok, false)
      assert.equal(Object.hasOwn(env(), 'DSH_SECRET_FIRST'), true)
      identity404 = false
    }
    assert.equal((await mutation('secret-import-update')).ok, true)
    assert.equal(Object.hasOwn(env(), 'DSH_SECRET_FIRST'), false)
    assert.equal(digest(env().DSH_SECRET_SECOND), digest(items.get(second)))
    await providerEntry.dispose()
    assert.deepEqual(service.providers, [])
    assert.equal((await mutation('secret-import-remove')).ok, true)
    assert.equal(Object.hasOwn(env(), 'DSH_SECRET_SECOND'), false)
    providerEntry = await mount()
    assert.equal(downloads, 1, 're-enable reuses the existing verified CLI')
    assert.equal((await call('vault-unlock', { provider, password })).ok, true)
    const replacement = await pick()
    assert.equal((await choose(replacement)).ok, true)
    assert.equal(Object.hasOwn(env(), 'DSH_SECRET_SECOND'), false)
    assert.match(await ask('SECOND'), /card asking the user to let/)
    if (!managed) {
      const before = JSON.parse(readFileSync(legacyFile, 'utf8')).sources.LEGACY
      assert.equal(secretHost.boundVaultReference(service, before), undefined)
      const { confirmation } = (await view()).secretSources.rows.find(row => row.name === 'LEGACY')
      const approval = { provider, name: 'LEGACY', confirm: true, confirmation,
        ...service.connectionOf(provider), store: await reviewed() }
      assert.equal((await call('secret-source-set', approval, { 'x-automagik-principal': 'fixture-pocket' })).ok, false)
      assert.equal((await call('secret-source-set', { ...approval, identity: 'bw:https://vault.bitwarden.com#' + randomUUID() })).ok, false)
      assert.equal((await call('secret-source-set', approval)).ok, true)
      const mapping = JSON.parse(readFileSync(legacyFile, 'utf8')).sources.LEGACY
      assert.deepEqual(mapping.scope, before.scope)
      assert.equal(secretHost.boundVaultReference(service, { ...mapping, account: 'bw:https://vault.bitwarden.com#' + randomUUID() }), undefined)
      const reference = secretHost.boundVaultReference(service, mapping)
      const result = await service.read(reference, { fresh: true })
      assert.equal(result.ok, true)
      assert.equal(digest(result.value), digest(items.get(second)))
    } else await t.test('failed legacy lookup keeps sign-out pending and suppresses an unreviewed replacement', async () => {
      inspectionFailed = true
      const legacy = { v: 1, token: fakeToken(), server: 'us' }
      const blob = Buffer.from(JSON.stringify(legacy)).toString('base64')
      keychain.entries.set(legacyItem, blob)
      const signout = async () => {
        const status = (await call('vault-status', { provider })).value
        return call('vault-signout', { provider, credentialRevision: status.credentialRevision, store: await reviewed() })
      }
      assert.equal((await signout()).ok, false)
      assert.equal((await call('vault-unlock', { provider })).ok, false)
      assert.equal(JSON.parse(readFileSync(join(home, 'secret-store-pending.json'), 'utf8')).signout[provider].pending, true)
      inspectionFailed = false
      assert.equal((await signout()).ok, true)
      const state = JSON.parse(readFileSync(join(home, 'secret-store-pending.json'), 'utf8'))
      assert.equal(state.signout[provider].pending, false)
      assert.equal(service.connectionOf(provider), undefined)
      assert.equal(digest(keychain.entries.get(legacyItem)) === digest(blob), true, 'an unreviewed legacy credential is preserved')
    })
  })
}
