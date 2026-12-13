import { installFakeShellExecutable } from './fixtures/named-vault-use.mjs'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createSession } from './session-fixture.mjs'
import { ensureCli } from '../../vault-dsh/src/clis/install.js'
import * as bitwarden from '../../vault-bitwarden-dsh/src/provider.js'
import * as secretsManager from '../../vault-bitwarden-secrets-dsh/src/provider.js'
import { keychainIdentity } from '../../vault-dsh/src/keychain/index.js'
import { completed, fakeToken, memoryKeychain } from '../../vault-dsh/test/fixtures/bws.mjs'
import { bwsReports } from '../../vault-bitwarden-secrets-dsh/test/fixtures/bws-reports.mjs'
import { captureWaterfall } from './support/capture-waterfall.js'
import { apply } from '../index.js'
import * as secretHost from '../src/host/secrets.js'
import { fakeContext } from './fake-ctx.js'
import { verifiedSecretInput } from './fixtures/verified-secret-input.mjs'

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
const otherBot = 'other-fixture'
const state = {
  version: 1, revision: 1, mainBotIds: [bot], rooms: {}, exchanges: [], questions: {},
  bots: {
    [bot]: { id: bot, sessionId: bot, name: 'Fixture', role: 'Coordinator', createdAt: 1 },
    [otherBot]: { id: otherBot, sessionId: otherBot, name: 'Other fixture', role: 'Worker', createdAt: 2 },
  },
}

function holdStoreCleanup(t, storeFile) {
  const prefix = storeFile + '.'
  const { promise: cleaning, resolve: startCleanup } = Promise.withResolvers()
  const { promise: cleanupAllowed, resolve: allowCleanup } = Promise.withResolvers()
  const unlink = fsPromises.unlink
  let held = false
  const mock = t.mock.method(fsPromises, 'unlink', async file => {
    if (!held && typeof file === 'string' && file.startsWith(prefix) && file.endsWith('.tmp')) {
      held = true
      startCleanup(true)
      await cleanupAllowed
    }
    return unlink(file)
  })
  syncBuiltinESMExports()
  return {
    cleaning, allowCleanup,
    restore() {
      mock.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

for (const { provider, unverifiedSignout = false } of [
  { provider: 'bitwarden' },
  { provider: 'bitwarden-secrets' },
  { provider: 'bitwarden-secrets', unverifiedSignout: true },
]) {
  const name = unverifiedSignout
    ? 'signing out works on a store whose last write could not be confirmed, and never uses its credential'
    : provider + ' can connect, import, refresh, withdraw and re-import without inheriting access'
  test(name, async t => {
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
    let reads = 0
    let promptLogin = false
    let cancelledLogin = false
    const bwResponse = data => completed(0, JSON.stringify({ success: true, data }))
    const fakeStart = (args, options) => {
      calls++
      assert.equal(options.password === password && args.includes(password) === false, true)
      if (!promptLogin) {
        writeFileSync(join(options.dataDir, 'data.json'), JSON.stringify({ userId, fixture: synthetic() }), { mode: 0o600 })
        return { onStderr() {}, done: Promise.resolve(bwResponse({ raw: session })) }
      }
      const result = Promise.withResolvers()
      const kill = () => { cancelledLogin = true; result.resolve({ failure: 'cancelled' }) }
      options.signal.addEventListener('abort', kill, { once: true })
      return {
        done: result.promise.finally(() => options.signal.removeEventListener('abort', kill)), kill,
        onStderr(receive) { receive('? Two-step login code: ') },
        write() { assert.fail('malformed and cancelled answers must never reach the CLI') },
      }
    }
    const runBw = async (args, options) => {
      const file = join(options.dataDir, 'data.json')
      if (args[0] === '--version') return completed(0, '2026.10.1')
      if (args[0] === 'unlock') return completed(0, session)
      if (args[0] === 'status') return bwResponse({ template: {
        status: existsSync(file) ? options.session ? 'unlocked' : 'locked' : 'unauthenticated', userId, serverUrl: null,
      } })
      if (args[0] === 'sync') return bwResponse({ object: 'message', title: 'Syncing complete.' })
      if (args[0] === 'list') return bwResponse({ object: 'list', data: [...items].map(([id, value]) =>
        ({ id, name: 'Picker label ' + [...entries].find(([, item]) => item === id)[0], type: 1, login: { password: value } })) })
      if (args[0] === 'get') {
        reads++
        const value = items.get(args[2])
        return value === undefined ? completed(1, JSON.stringify({ success: false, message: 'Not found.' }))
          : bwResponse({ id: args[2], type: 1, login: { password: value } })
      }
      return completed()
    }
    let expectedLaunch
    let refuseBwsProjects = false
    const runBws = async (args, limits) => {
      assert.deepEqual(limits.launch, expectedLaunch)
      if (args[0] === '--version') return completed(0, 'bws 2.1.0\n')
      if (args[0] === 'project') {
        if (limits.token !== undefined) calls++
        if (refuseBwsProjects) return completed(1, '', bwsReports.unauthorized)
        return completed(0, JSON.stringify([project]))
      }
      const id = args[2]
      if (args[1] === 'list') return completed(0, JSON.stringify([...items].map(([id, value]) => ({
        id, organizationId, projectId: project.id, key: 'Picker label ' + [...entries].find(([, item]) => item === id)[0], value,
      }))))
      reads++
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
    const coreService = coreCtx.get('secretSources')
    let credentialCalls
    let service = coreService
    if (unverifiedSignout) {
      const spies = Object.fromEntries(['activate', 'legacyToken', 'retireLegacyToken', 'signout'].map(method => [method, {
        value: (...args) => {
          credentialCalls?.push({ method, args })
          return coreService[method](...args)
        },
      }]))
      // Use a file-backed store so refused key edits give the store's read error.
      service = Object.create(coreService, { ...spies, storeKey: { value: async () => ({ ok: false, code: 'keychain' }) } })
    }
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
      apply: ctx => entry.apply(ctx, undefined, { ensure, run: managed ? runBws : runBw, start: fakeStart }) })
    let providerEntry
    let transport, shellEnv
    // The command body is simulated. The host still prepares the shell environment
    // through its normal tool middleware and redacts the simulated result.
    const services = {
      secretSources: service,
      shell: { execute() {} },
      subprocess: { spawn() {} },
      shellEnv: { register(entry) { shellEnv = entry; return () => {} } },
    }
    const ctx = fakeContext({ services })
    installFakeShellExecutable(ctx)
    ctx.inject = (names, mount) => {
      if (Array.isArray(names) && names.every(name => Object.hasOwn(services, name))) {
        mount({ ...services, get: ctx.get, effect: ctx.effect })
      }
    }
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
    const agent = { id: bot, session: createSession(bot) }
    const otherAgent = { id: otherBot, session: createSession(otherBot) }
    const nameInChat = verifiedSecretInput(rt, new Map([[bot, agent], [otherBot, otherAgent]]))
    const runTool = (tool, name, caller = agent) => rt.teamTools.find(entry => entry.name === tool)
      .execute({ name, purpose: 'Fixture operation' }, { agent: caller, callId: randomUUID(), concludeTurn() {} })
    const needName = /Ask the person in the chat to send the key's name/
    async function shellValue(name, caller = agent) {
      const key = 'DSH_SECRET_' + name
      const exec = { agent: caller, name: 'bash', definition: ctx.tools.get('bash'), arguments: { command: 'echo "$' + key + '"' } }
      let valueDigest
      const result = await tools.waterfall(ctx, 'tools/execute', exec, () => {
        const value = shellEnv.resolve(exec)[key]
        if (value !== undefined) valueDigest = digest(value)
        return { content: [{ type: 'text', text: value ?? '' }] }
      })
      return { valueDigest, result }
    }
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
    if (!managed) assert.equal(login.value, true)
    const storeFile = join(home, 'secret-store.json')
    if (unverifiedSignout) {
      const save = async name => call('secret-set', { name, value: synthetic(), store: await reviewed() })
      assert.equal((await save('KEPT_KEY')).ok, true)
      const previous = readFileSync(storeFile)
      const cleanup = holdStoreCleanup(t, storeFile)
      const saving = save('REFUSED_KEY')
      try {
        assert.equal(await Promise.race([cleanup.cleaning, saving.then(() => false)]), true)
        assert.notEqual(digest(readFileSync(storeFile)), digest(previous))
        writeFileSync(storeFile, previous)
        cleanup.allowCleanup()
        const failed = await saving
        assert.equal(failed.ok, false)
        assert.match(failed.error.message, /could not be read/)
      } finally {
        cleanup.allowCleanup()
        await Promise.allSettled([saving])
        cleanup.restore()
      }

      credentialCalls = []
      const checkout = t.mock.method(service.bitwardenStorage, 'checkout')
      const unlocked = await call('vault-unlock', { provider })
      assert.equal(unlocked.ok, false)
      assert.match(unlocked.error.message, /could not be read/)
      const legacy = { v: 1, token: fakeToken(), server: 'us' }
      keychain.entries.set(legacyItem, Buffer.from(JSON.stringify(legacy)).toString('base64'))
      const { credentialRevision } = (await call('vault-status', { provider })).value
      const signedOut = await call('vault-signout', { provider, credentialRevision, store: await reviewed() })
      assert.equal(signedOut.ok, true, signedOut.error?.message)
      assert.equal(credentialCalls.some(({ args }) => JSON.stringify(args).includes(token)), false)
      assert.deepEqual(credentialCalls.map(({ method }) => method), ['legacyToken', 'retireLegacyToken'])
      assert.equal(JSON.parse(readFileSync(storeFile, 'utf8')).connections?.[provider], undefined)
      assert.equal(checkout.mock.callCount(), 0)
      const added = await save('NEW_KEY')
      assert.equal(added.ok, false)
      assert.match(added.error.message, /could not be read/)
      return
    }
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
      return { selected, project: body.project, identity, registration, generation }
    }
    const picked = await pick()
    assert.deepEqual(picked.selected.map(item => item.name), ['FIRST', 'SECOND'])
    const choose = async (picker, choices = picker.selected, store = undefined) => {
      const { identity, registration, generation } = picker
      return call('secret-import', { provider, connection: identity, identity, registration, generation, items: choices, store: store ?? await reviewed() })
    }
    const storeBeforeImport = await reviewed()
    const readsBeforeImport = reads
    const [firstChoice, secondChoice] = picked.selected
    assert.equal((await choose(picked, [firstChoice, { ...secondChoice, name: firstChoice.name }])).ok, false)
    assert.equal(reads, readsBeforeImport, 'a duplicate name refuses the whole batch before provider reads')
    assert.equal((await choose(picked)).ok, true)
    if (managed) {
      const answer = await call('vault-items', { provider, project: picked.project })
      assert.equal(answer.ok, true, answer.error?.message)
      const copies = new Map(answer.value.items.map(item => [item.id, item.copies]))
      for (const { name, item } of picked.selected) {
        assert.deepEqual(copies.get(item), [name])
        assert.equal(JSON.stringify(answer).includes(items.get(item)), false)
      }
    }

    const sealedAfterImport = digest(readFileSync(storeFile))
    const readsAfterImport = reads
    const conflicting = [{ ...firstChoice, name: 'NEW_NAME' }, { ...firstChoice, name: secondChoice.name }]
    assert.equal((await choose(picked, conflicting, storeBeforeImport)).ok, false)
    assert.equal((await choose(picked, conflicting)).ok, false)
    assert.equal(reads, readsAfterImport)
    assert.equal(digest(readFileSync(storeFile)), sealedAfterImport, 'the entire conflicting batch is refused')
    assert.notDeepEqual(await reviewed(), storeBeforeImport)
    const readsBeforeConsent = reads
    for (const name of entries.keys()) {
      assert.match(await runTool('request_secret', name), needName)
      assert.match(await runTool('use_secret', name), needName)
      assert.equal((await shellValue(name)).valueDigest, undefined)
    }
    assert.equal((await view()).secretRequests?.[bot]?.some(request => request.status === 'pending') ?? false, false)
    // A user-shaped session event outside verified ingress grants nothing.
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'SECOND' }], source: { kind: 'user', rpcId: randomUUID() },
    }), { surfaceOp: 'append' })
    await nameInChat(bot, 'SECOND_EXTRA second')
    assert.match(await runTool('use_secret', 'SECOND'), needName)
    assert.equal((await shellValue('SECOND')).valueDigest, undefined)
    assert.equal(reads, readsBeforeConsent, 'unverified or inexact names trigger no provider read')
    for (const [name, id] of entries) {
      await nameInChat(bot, name)
      assert.match(await runTool('use_secret', name), new RegExp('DSH_SECRET_' + name))
      assert.equal((await shellValue(name)).valueDigest, digest(items.get(id)))
    }
    assert.deepEqual(shellEnv.resolve({ agent, arguments: {} }), {}, 'the shell environment is scoped to its invocation')
    assert.match(await runTool('use_secret', 'SECOND', otherAgent), needName)
    assert.equal((await shellValue('SECOND', otherAgent)).valueDigest, undefined, 'another conversation cannot use the name')
    await t.test('stale Settings sign-out preserves the active account and grant', async () => {
      const storeFile = join(home, 'secret-store.json')
      const before = digest(readFileSync(storeFile))
      const started = calls
      const oldWindow = { ...body, store: storeBeforeImport, credentialRevision: managed ? 'stale-window' : undefined }
      assert.equal((await call(endpoint, oldWindow)).ok, false, 'stale login or replacement never starts a credential command')
      const stale = await call('vault-signout', { provider, store: storeBeforeImport,
        credentialRevision: managed ? 'stale-window' : undefined })
      assert.equal(stale.ok, false, 'stale Settings sign-out refuses before changing the active account')
      assert.equal(service.connectionOf(provider) !== undefined, true, 'the replacement connection stays active')
      assert.equal(calls, started)
      assert.equal(digest(readFileSync(storeFile)), before, 'the sealed state survives')
      assert.equal((await shellValue('SECOND')).valueDigest, digest(items.get(entries.get('SECOND'))), 'the existing grant remains')
    })
    const mutation = async operation => call(operation, {
      provider, sourceId: (await view()).secretSources.store.sources[0].id, ...service.connectionOf(provider), store: await reviewed(),
    })
    const second = entries.get('SECOND')
    items.set(second, synthetic())
    assert.equal((await mutation('secret-import-update')).ok, true)
    const masked = await shellValue('SECOND')
    assert.equal(masked.valueDigest, digest(items.get(second)))
    assert.equal(masked.result.content[0].text === '[secret:SECOND]', true)
    items.delete(entries.get('FIRST'))
    if (managed) {
      identity404 = true
      assert.equal((await mutation('secret-import-update')).ok, false)
      assert.equal((await shellValue('FIRST')).valueDigest !== undefined, true)
      identity404 = false
    }
    assert.equal((await mutation('secret-import-update')).ok, true)
    assert.equal((await shellValue('FIRST')).valueDigest, undefined)
    assert.equal((await shellValue('SECOND')).valueDigest, digest(items.get(second)))
    await providerEntry.dispose()
    assert.deepEqual(service.providers, [])
    assert.equal((await mutation('secret-import-remove')).ok, true)
    assert.equal((await shellValue('SECOND')).valueDigest, undefined)
    providerEntry = await mount()
    assert.equal(downloads, 1, 're-enable reuses the existing verified CLI')
    if (managed) {
      for (let i = 0; i < 100 && service.connectionOf(provider) === undefined; i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.ok(service.connectionOf(provider), 'the saved token is restored on re-enable')
    }
    assert.equal((await call('vault-unlock', { provider, password })).ok, true)
    items.set(second, synthetic())
    const replacement = await pick()
    assert.equal((await choose(replacement)).ok, true)
    await t.test('re-import requires the person to name the key again in the same conversation', async () => {
      const started = reads
      const use = await runTool('use_secret', 'SECOND')
      const shell = await shellValue('SECOND')
      assert.deepEqual({
        promptForName: needName.test(use),
        deliveredToShell: shell.valueDigest !== undefined,
        deliveredReplacement: shell.valueDigest === digest(items.get(second)),
        providerReads: reads - started,
      }, {
        promptForName: true, deliveredToShell: false, deliveredReplacement: false, providerReads: 0,
      }, 'the old conversation grant cannot authorize the re-imported key')
      await nameInChat(bot, 'SECOND')
      assert.equal((await shellValue('SECOND')).valueDigest, digest(items.get(second)))
    })
    if (managed) await t.test('one copy per Secrets Manager item, also under a replaced token of the same organisation', async () => {
      const before = await pick()
      const [kept] = before.selected
      let sealed = digest(readFileSync(storeFile))
      let readsBefore = reads
      const same = await choose(before, [{ ...kept, name: 'SECOND_AGAIN' }])
      assert.equal(same.error?.message, 'The secrets changed; reload and try again.')
      assert.equal(reads, readsBefore)
      assert.equal(digest(readFileSync(storeFile)), sealed, 'a lost reply cannot lead to a second copy')
      const { credentialRevision } = (await call('vault-status', { provider })).value
      const replaced = await call('vault-token-set', { provider, server: 'us', token: fakeToken(), credentialRevision, store: await reviewed() })
      assert.equal(replaced.ok, true, replaced.error?.message)
      const after = await pick()
      assert.notEqual(after.identity, before.identity)
      const listed = (await call('vault-items', { provider, project: after.project })).value
      assert.deepEqual(listed.items.map(item => [item.name, item.copies]), [['Picker label SECOND', ['SECOND']]])
      sealed = digest(readFileSync(storeFile))
      readsBefore = reads
      const again = await choose(after, [{ ...after.selected[0], name: 'SECOND_AGAIN' }])
      assert.equal(again.error?.message, 'The secrets changed; reload and try again.')
      assert.equal(reads, readsBefore)
      assert.equal(digest(readFileSync(storeFile)), sealed, 'the earlier token\'s copy still counts')

      items.set(second, synthetic())
      const updated = await mutation('secret-import-update')
      assert.equal(updated.ok, true, updated.error?.message)
      const updatedValue = digest(items.get(second))
      assert.equal((await shellValue('SECOND')).valueDigest, updatedValue)

      const expired = 'Token expired or revoked.'
      refuseBwsProjects = true
      const expiredUpdate = await mutation('secret-import-update')
      assert.equal(expiredUpdate.ok, false)
      assert.equal(expiredUpdate.error?.message, expired)
      const refused = (await call('vault-status', { provider })).value
      assert.deepEqual([refused.state, refused.reason, refused.refused], ['locked', expired, true])
      assert.equal((await shellValue('SECOND')).valueDigest, updatedValue)
      const expiredUnlock = await call('vault-unlock', { provider })
      assert.equal(expiredUnlock.ok, false)
      assert.equal(expiredUnlock.error?.message, expired)
      refuseBwsProjects = false
      assert.equal((await call('vault-unlock', { provider })).ok, true)
      assert.equal((await mutation('secret-import-update')).ok, true)

      items.delete(second)
      const hidden = await mutation('secret-import-update')
      assert.equal(hidden.ok, true, hidden.error?.message)
      assert.deepEqual(hidden.value, { copied: 0, removed: 0, refused: 1 })
      assert.equal((await shellValue('SECOND')).valueDigest, updatedValue)
    })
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
      await t.test('Bitwarden login steps validate and cancel locally through the real dispatcher', async () => {
        assert.equal((await call('vault-signout', { provider, ...service.connectionOf(provider), store: await reviewed() })).ok, true)
        promptLogin = true
        const started = await call(endpoint, { ...body, store: await reviewed() })
        assert.equal(started.ok, true, started.error?.message)
        const { attempt } = started.value
        assert.match(attempt, /^[a-f\d-]{36}$/)
        assert.deepEqual(started.value, { step: 'code', attempt })
        const answer = { provider, attempt, code: 'bad' }
        assert.equal((await call(endpoint, answer, { 'x-automagik-principal': 'fixture-remote' })).ok, false)
        const malformed = await call(endpoint, answer)
        assert.equal(malformed.ok, false)
        assert.equal(malformed.error.reason, 'code')
        const cancelled = await call(endpoint, { provider, attempt, cancel: true })
        assert.equal(cancelled.value, true)
        assert.equal(cancelledLogin, true)
        assert.equal((await call(endpoint, { ...answer, code: '123456' })).ok, false)
      })
    } else await t.test('failed legacy lookup leaves cleanup owed and preserves an unreviewed replacement', async () => {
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
      const owed = JSON.parse(readFileSync(join(home, 'secret-store-pending.json'), 'utf8')).signout[provider]
      assert.equal(owed.pending, false)
      assert.equal(owed.owed, true)
      inspectionFailed = false
      assert.equal((await signout()).ok, true)
      const state = JSON.parse(readFileSync(join(home, 'secret-store-pending.json'), 'utf8'))
      assert.equal(state.signout[provider].pending, false)
      assert.equal(service.connectionOf(provider), undefined)
      assert.equal(digest(keychain.entries.get(legacyItem)) === digest(blob), true, 'an unreviewed legacy credential is preserved')
    })
  })
}
