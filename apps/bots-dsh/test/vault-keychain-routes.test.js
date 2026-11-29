import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createMacosKeychain } from '../../vault-dsh/src/macos-keychain/adapter.js'
import { digest, fakeSecurity } from '../../vault-dsh/test/fixtures/fake-security.mjs'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { managerRefusal, namedVaultUse, needsName, pauseVaultFile } from './fixtures/named-vault-use.mjs'

const provider = 'macos-keychain'
const connection = 'login-keychain'
const member = 'fixture-member'
const main = 'fixture-main'
const group = 'fixture-group'
const name = 'FIXTURE_KEY'
const locked = 'The vault is locked. Unlock it in Settings › Vault and ask again; nothing was read.'
const local = { origin: 'http://localhost' }
const success = { ok: true, value: true }
const same = (actual, expected) => assert.ok(JSON.stringify(actual) === JSON.stringify(expected), 'only expected fields are returned')

async function mount(t, { mapping = true, linux = false, cloud = false } = {}) {
  const home = mkdtempSync(join(os.tmpdir(), 'keychain-routes-'))
  const path = join(home, 'Library/Keychains/login.keychain-db')
  const serviceName = ' ' + randomBytes(12).toString('hex') + '  '
  const account = '  ' + randomBytes(12).toString('hex') + ' '
  const item = JSON.stringify([path, serviceName, account])
  const reference = { provider, connection, item, field: 'password', scope: [member] }
  const auditPath = join(home, 'vault-audit.jsonl')
  const sourcesPath = join(home, 'vault-sources.json')
  const writeMappings = row => writeFileSync(sourcesPath, JSON.stringify({ version: 1, sources: { [name]: row } }))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '', { mode: 0o600 })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, revision: 1, mainBotIds: [main], exchanges: [], questions: {},
    bots: {
      [main]: { id: main, createdAt: 1, sessionId: main, name: 'Primary Fixture', role: 'Coordinator' },
      [member]: { id: member, createdAt: 2, sessionId: member, name: 'Member Fixture', role: 'Assistant', private: true },
    },
    rooms: { room: { id: 'room', name: 'Group Fixture', members: [main, member], sessions: { [member]: group } } },
  }))
  if (mapping) writeMappings(reference)
  const passwd = t.mock.method(os, 'userInfo', () => ({ homedir: home }))
  syncBuiltinESMExports()

  const fake = fakeSecurity(path)
  const adapter = createMacosKeychain({}, {
    platform: linux ? 'linux' : 'darwin', passwd: os.userInfo, run: fake.run, isCloud: () => cloud,
  })
  const calls = []
  let picker
  const service = {
    providers: ['bitwarden', 'hashicorp-vault', provider],
    providerBinding: id => id === provider ? adapter.binding : undefined,
    activeConnection: () => adapter.connection === undefined ? undefined : { provider, connection: adapter.connection },
    status: options => options.provider === provider ? adapter.status() : { state: 'unlocked' },
    unlock(options) {
      calls.push('unlock')
      assert.ok(options.provider === provider && options.connection === connection
        && options.password === undefined && options.token === undefined)
      return adapter.unlock(options)
    },
    lock(options) {
      calls.push(options?.provider === 'hashicorp-vault' ? 'lock-other' : 'lock-keychain')
      return options?.provider === 'hashicorp-vault' ? true : adapter.retire()
    },
    listItems: options => picker ? picker(options) : adapter.listItems(options),
    read(ref, options) { calls.push('read'); return adapter.read(ref, options) },
  }

  const services = { secretSources: service }
  const ctx = fakeContext({ services })
  const warnings = [], notes = [], reports = []
  let attach, detach, route
  ctx.inject = (names, mount) => {
    if (names.length !== 1 || names[0] !== 'secretSources') return
    attach = next => {
      services.secretSources = next
      mount({ secretSources: next, effect(setup) { detach = setup() } })
    }
    attach(service)
  }
  const named = namedVaultUse(ctx, { id: member, cwd: home, name, value: fake.value() })
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/omni-ui') route = options
    return () => {}
  }
  ctx.logger.warn = (...args) => warnings.push(args)
  ctx.sessions = { flush: async () => {} }
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  rt.warn = (...args) => warnings.push(args)
  rt.deliver = async note => { notes.push(note) }
  rt.noteFailure = report => { reports.push(report) }
  const canary = fake.value()
  const clean = value => !String(value).includes(canary)
  t.after(async () => {
    try {
      await ctx.dispose()
      await adapter.prepareQuit()
      for (const log of [notes, warnings, reports, calls, fake.calls]) {
        assert.ok(clean(JSON.stringify(log)) && !JSON.stringify(log).includes(serviceName) && !JSON.stringify(log).includes(account))
      }
      for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue
        const bytes = readFileSync(join(entry.parentPath, entry.name), 'utf8')
        assert.ok(clean(bytes), 'value stayed out of state, sessions, diagnostics and both audit files')
        if (entry.name !== 'vault-sources.json') assert.ok(!bytes.includes(serviceName) && !bytes.includes(account))
      }
    } finally {
      passwd.mock.restore()
      syncBuiltinESMExports()
      rmSync(home, { recursive: true, force: true })
    }
  })

  await rt.load()
  const request = async (endpoint, payload = {}, headers = local) => {
    const response = await route.fetch(new Request('http://dsh.internal/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }), headers,
    }))
    const body = await response.json()
    assert.ok(clean(JSON.stringify(body)), 'route disclosed no value')
    return { body, cache: response.headers.get('cache-control') }
  }
  const call = async (...args) => (await request(...args)).body
  const audit = () => existsSync(auditPath) ? readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
  const unlock = (headers, args) => request('vault-unlock', { provider, ...args }, headers)
  const lock = (target = provider) => call('vault-lock', { provider: target })
  const pick = () => request('vault-items', { provider, service: serviceName, account })
  return { adapter, service, fake, reference, home, path, account, serviceName, call, unlock, lock, pick,
    ...named, audit, auditPath, rt, calls, writeMappings,
    rawPick: options => adapter.listItems(options),
    setPicker: next => { picker = next },
    stop() { detach(); delete services.secretSources },
    replace: next => { detach(); attach(next) },
  }
}

test('local-only unlock and an exact Find → Save → reload → named use round trip', async t => {
  const h = await mount(t, { mapping: false })
  assert.ok((await h.call('vault-status', { provider })).value.providers.includes(provider))
  assert.equal((await h.unlock({ origin: 'https://remote.invalid' })).body.ok, false)
  assert.equal((await h.unlock({ ...local, 'x-automagik-principal': 'fixture' })).body.ok, false)
  assert.equal((await h.unlock(local, { connection: 'other' })).body.ok, false)
  assert.equal((await h.unlock(local, { password: 'unused' })).body.ok, false)
  assert.equal(h.calls.length, 0)
  same(await h.unlock(), { body: success, cache: 'no-store' })
  assert.equal((await h.call('vault-status')).value.connection, connection)
  const picked = await h.pick()
  same(picked, { body: { ok: true, value: { items: [{
    id: h.reference.item, service: h.serviceName, account: h.account, fields: [{ selector: 'password', label: 'Password' }],
  }] } }, cache: 'no-store' })
  assert.deepEqual(h.fake.calls.map(row => [row.operation, row.service, row.account]), [['metadata', digest(h.serviceName), digest(h.account)]])
  h.setPicker(() => {
    const service = h.serviceName + 'other'
    return { ok: true, items: [{ id: JSON.stringify([h.path, service, h.account]), service, account: h.account, fields: ['password'] }] }
  })
  assert.equal((await h.pick()).body.ok, false)
  assert.equal((await h.call('vault-items', { provider, service: '\u0085', account: h.account })).ok, false)
  const [row] = picked.body.value.items
  assert.ok((await h.call('secret-source-set', { ...h.reference, item: row.id, field: row.fields[0].selector, name })).ok)
  assert.equal((await h.call('secret-source-set', { ...h.reference, field: 'notes', name })).ok, false)
  const persisted = JSON.parse(readFileSync(join(h.home, 'vault-sources.json'), 'utf8')).sources[name]
  same([persisted.item, persisted.field, persisted.provider], [row.id, 'password', provider])
  // Reload from disk with a different Mac home. Durable rows do not depend on this host's passwd home.
  const otherHome = JSON.stringify(['/Users/Other/Library/Keychains/login.keychain-db', h.serviceName, h.account])
  h.writeMappings({ ...persisted, item: otherHome })
  await h.rt.loadSecrets()
  assert.equal(h.rt.secretSourcesView().broken, false)
  h.writeMappings(persisted)
  await h.rt.loadSecrets()
  assert.match(await h.ask(), needsName)
  await h.assertNoRead()
  assert.equal(h.calls.includes('read'), false)
  assert.deepEqual(h.audit(), [])
  await h.send()
  await h.assertRead()
  assert.deepEqual(h.fake.calls.map(row => row.operation), ['metadata', 'read'])
})

test('Linux and Cloud have explicit Settings refusal reasons', { skip: process.platform === 'darwin' }, async t => {
  await t.test('Linux', async t => {
    const h = await mount(t, { mapping: false, linux: true })
    const status = (await h.call('vault-status', { provider })).value
    assert.equal(status.state, 'unavailable')
    assert.equal(status.reason, 'macOS Keychain needs macOS.')
    assert.equal((await h.unlock()).body.error.message, status.reason)
    assert.equal(h.fake.calls.length, 0)
  })
  await t.test('Cloud', async t => {
    const h = await mount(t, { mapping: false, cloud: true })
    const status = (await h.call('vault-status', { provider })).value
    assert.equal(status.state, 'unavailable')
    assert.equal(status.reason, 'macOS Keychain is unavailable in Automagik Cloud.')
    assert.equal((await h.unlock()).body.error.message, status.reason)
    assert.equal(h.fake.calls.length, 0)
  })
})

test('a verified name reaches the OS once per command and OS refusal prevents delivery', async t => {
  const h = await mount(t)
  await h.unlock()
  h.fake.setMode('locked')
  await h.assertNoRead()
  assert.deepEqual(h.fake.calls, [])
  assert.deepEqual(h.audit(), [])
  await h.send()
  assert.equal((await h.assertNoRead()).ran, false)
  assert.deepEqual(h.fake.calls.map(row => row.operation), ['read'])
  assert.deepEqual(h.audit().map(row => [row.name, row.decision, row.result]), [[name, 'attempted', 'ok']])
})

test('lock, reopen and plugin replacement fence work already admitted for the former gate', async t => {
  for (const fence of ['reopen', 'replace']) await t.test(fence, async t => {
    const h = await mount(t)
    await h.unlock()
    await h.send()
    same(await h.lock('hashicorp-vault'), success)
    await h.assertRead()
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const read = h.service.read
    t.mock.method(h.service, 'read', async (...args) => {
      const result = await read(...args)
      entered.resolve()
      await release.promise
      return result
    })
    const using = h.assertNoRead()
    await entered.promise
    try {
      if (fence === 'replace') h.replace({ ...h.service })
      else { await h.lock(); await h.unlock() }
    } finally { release.resolve() }
    assert.equal((await using).ran, false)
    assert.equal(h.fake.calls.filter(row => row.operation === 'read').length, 2)
  })
})

test('commandless use refuses when the gate changes while status is being checked', async t => {
  const h = await mount(t)
  await h.unlock()
  await h.send()
  const probing = Promise.withResolvers(), release = Promise.withResolvers()
  const status = h.service.status
  t.mock.method(h.service, 'status', async options => {
    const answer = status(options)
    probing.resolve()
    await release.promise
    return answer
  })
  const using = h.use()
  await probing.promise
  await h.lock()
  await h.unlock()
  release.resolve()
  assert.match(await using, managerRefusal)
  assert.deepEqual(h.audit(), [])
  assert.equal(h.fake.calls.length, 0)
})

test('lock during a picker reply or audit admission fails closed', async t => {
  const h = await mount(t)
  await h.unlock()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  h.setPicker(async options => {
    const rows = await h.rawPick(options)
    started.resolve()
    await release.promise
    return rows
  })
  const picker = h.pick()
  await started.promise
  await h.lock()
  await h.unlock()
  release.resolve()
  assert.equal((await picker).body.error.message, locked)
  await h.send()
  const audit = pauseVaultFile(t, 'open', file => file === h.auditPath)
  const using = h.assertNoRead()
  await audit.entered
  try { await h.lock(); await h.adapter.unlock() } finally { audit.resume() }
  assert.equal((await using).ran, false)
  assert.equal(h.calls.includes('read'), false)
  assert.deepEqual(h.audit(), [])
})

test('a lock fences a Keychain unlock queued behind a mapping mutation', async t => {
  const h = await mount(t)
  await h.unlock()
  const admitted = Promise.withResolvers()
  const writing = pauseVaultFile(t, 'writeFile', file => String(file).startsWith(join(h.home, 'vault-sources.json.')))
  const mutation = h.call('secret-source-clear', { name })
  await writing.entered
  const dispatch = h.rt.vaultEndpoint
  t.mock.method(h.rt, 'vaultEndpoint', (...args) => {
    const pending = dispatch(...args)
    if (args[0] === 'vault-unlock') admitted.resolve()
    return pending
  })
  const queued = h.unlock()
  await admitted.promise
  same(await h.lock(), success)
  writing.resume()
  same(await mutation, success)
  assert.equal((await queued).body.error.message, locked)
  assert.deepEqual(h.calls, ['unlock', 'lock-keychain'])
})

test('another Bot or group receives no value, and audit failure blocks live reads', async t => {
  const h = await mount(t)
  writeFileSync(h.auditPath, 'x'.repeat(1024 * 1024))
  assert.match(await h.use(), needsName)
  await h.assertNoRead({ sessionId: main })
  await h.assertNoRead({ sessionId: group })
  assert.equal(existsSync(h.auditPath + '.1'), false)
  await h.unlock()
  await h.send()
  await h.assertNoRead({ sessionId: main })
  await h.assertNoRead({ sessionId: group })
  assert.equal(h.calls.includes('read'), false)
  await h.assertRead()
  assert.ok(existsSync(h.auditPath + '.1'))
  rmSync(h.auditPath)
  mkdirSync(h.auditPath)
  assert.equal((await h.assertNoRead()).ran, false)
  assert.equal(h.calls.filter(call => call === 'read').length, 1)
  rmSync(h.auditPath, { recursive: true })
  h.stop()
  assert.match(await h.use(), /Vault is off/)
  assert.equal((await h.assertNoRead()).ran, false)
  assert.equal(h.rt.secretValue(name), undefined)
})

test('a missing gate token blocks the picker and named read', async t => {
  const h = await mount(t)
  await h.unlock()
  await h.send()
  h.replace({ ...h.service, providerBinding: undefined })
  assert.match(await h.use(), managerRefusal)
  assert.equal((await h.pick()).body.error.message, locked)
  assert.equal((await h.assertNoRead()).ran, false)
  assert.equal(h.calls.includes('read'), false)
  assert.deepEqual(h.audit(), [])
})
