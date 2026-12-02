import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as core from '../index.js'
import * as bitwarden from '../../vault-bitwarden-dsh/src/provider.js'
import * as secretsManager from '../../vault-bitwarden-secrets-dsh/src/provider.js'
import { createSecretStore } from '../../bots-dsh/src/host/secret-store.js'
import { createBitwardenSecrets } from '../../vault-bitwarden-secrets-dsh/src/adapter.js'
import { bwsReports } from '../../vault-bitwarden-secrets-dsh/test/fixtures/bws-reports.mjs'
import { completed, fakeToken, memoryKeychain } from './fixtures/bws.mjs'
import { fakeSpawn } from './fixtures/bws.mjs'
import { runBws } from '../../vault-bitwarden-secrets-dsh/src/run.js'

test('a real core runs with both providers off and only Secrets Manager can register', async t => {
  const profile = JSON.parse(readFileSync(new URL('../../desktop/profile/package.json', import.meta.url), 'utf8'))
  assert.ok(Object.hasOwn(profile.dependencies, '@automagik/vault-dsh'))
  assert.equal(profile.dsh.profile.bundles.includes('@automagik/vault-dsh'), false)
  for (const { id, name, folder } of [
    { id: 'vault-bitwarden-dsh', name: '@automagik/vault-bitwarden-dsh', folder: 'vault-bitwarden-dsh' },
    { id: 'vault-bitwarden-secrets-dsh', name: '@automagik/vault-bitwarden-secrets-dsh', folder: 'vault-bitwarden-secrets-dsh' },
  ]) {
    assert.ok(Object.hasOwn(profile.dependencies, name))
    assert.equal(profile.dsh.profile.bundles.includes(name), false)
    const patch = readFileSync(new URL(`../../${folder}/cordis.patch.yml`, import.meta.url), 'utf8')
    assert.equal(patch, `- insert:\n    - id: ${id}\n      name: '${name}'\n`)
  }
  const locale = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
  assert.equal(locale.meta.title, 'Vault')
  assert.deepEqual(bitwarden.inject, ['secretSources'])
  assert.deepEqual(secretsManager.inject, ['secretSources'])
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const keychain = memoryKeychain()
  keychain.present = async id => ({ ok: true, present: keychain.entries.has(id) })
  await ctx.plugin({ apply: ctx => core.apply(ctx, {}, { keychain }) })
  const service = ctx.get('secretSources')
  assert.deepEqual(service.providers, [])
  assert.equal(service.activeConnection(), undefined)
  assert.equal(await service.lock(), true)
  const home = mkdtempSync(join(tmpdir(), 'provider-core-store-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const value = randomBytes(20).toString('hex')
  const digest = value => createHash('sha256').update(value).digest('hex')
  const store = createSecretStore(home, { canWrite() {}, service: () => service })
  const saved = await store.save(store.snapshot(), new Map([['FIXTURE', {
    name: 'FIXTURE', value, scope: ['fixture'], purpose: '', requestedBy: null, createdAt: 0, updatedAt: 0,
  }]]))
  assert.equal(saved.doc.keyStore, 'keychain')
  assert.equal(digest(store.view(saved).rows.get('FIXTURE').value), digest(value))

  const project = { id: randomUUID(), name: 'Fixture', organizationId: randomUUID() }
  let rejectCredential = false
  const child = async args => {
    if (args[0] === '--version') return completed(0, 'bws 2.1.0\n')
    if (rejectCredential) return completed(1, '', bwsReports.unauthorized)
    return completed(0, JSON.stringify([project]))
  }
  const enabled = await ctx.plugin({
    inject: secretsManager.inject,
    apply: sub => secretsManager.apply(sub, undefined, {
      ensure: async () => ({ ok: true }), run: child,
    }),
  })
  assert.deepEqual(service.providers, ['bitwarden-secrets'])
  assert.deepEqual(await service.status({ provider: 'bitwarden-secrets' }), { state: 'locked' })
  assert.equal(service.activeConnection(), undefined)
  const token = fakeToken()
  const target = { provider: 'bitwarden-secrets', connection: 'Work' }
  const credential = { ...target, token, server: 'us' }
  assert.equal(service.freshProviderRead(target.provider), 1)
  const set = await service.setToken(credential)
  assert.equal(set.ok, true)
  const first = service.activationId(target)
  assert.equal(typeof first, 'symbol')
  const connected = await service.activate(credential)
  assert.equal(connected.ok, true)
  assert.equal(connected.identity, set.identity)
  assert.equal(typeof service.activationId(target), 'symbol')
  assert.notEqual(service.activationId(target), first)
  assert.equal(service.activeConnection()?.provider, 'bitwarden-secrets')
  assert.equal(service.credentialRefusal(target), undefined)
  rejectCredential = true
  assert.deepEqual(await service.activate(credential), { ok: false, code: 'auth' })
  assert.equal(service.credentialRefusal(target), 'auth')
  assert.equal(await service.lock(), true)
  await enabled.dispose()
  assert.deepEqual(service.providers, [])
  assert.equal(service.activeConnection(), undefined)
  assert.equal(digest(store.view(store.snapshot()).rows.get('FIXTURE').value), digest(value))
})

test('managed token providers validate Set and isolate Lock and Clear', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin({ apply: sub => core.apply(sub, {}, { keychain: memoryKeychain() }) })
  const service = ctx.get('secretSources')
  const manager = { provider: 'bitwarden-secrets', connection: 'Work', token: fakeToken(), server: 'us' }
  const project = { id: randomUUID(), name: 'Fixture', organizationId: randomUUID() }
  service.register(manager.provider, createBitwardenSecrets({}, {
    managed: true,
    run: async args => args[0] === '--version' ? completed(0, 'bws 2.1.0\n') : completed(0, JSON.stringify([project])),
  }))

  const other = { provider: 'fixture-token', connection: 'Other', token: ['fixture', 'credential'].join('-') }
  const ok = { ok: true }
  const refused = { ok: false, code: 'refused' }
  let activationId
  let unavailable
  let cleared
  let checks = 0
  const activate = () => { activationId = Symbol(); return ok }
  const retire = async () => { activationId = undefined; return true }
  service.register(other.provider, {
    managed: true, token: true, freshRead: 1, availability: () => unavailable,
    checkToken({ token, connection }) {
      checks++
      return token === other.token && connection === other.connection
    },
    setToken: activate, activate, retire,
    get activationId() { return activationId },
    refused: 'auth',
    async clearToken(options) { cleared = options; await retire(); return ok },
    prepareQuit: async () => ({ ok: await retire() }),
  })

  const managerSet = await service.setToken(manager)
  assert.equal(managerSet.ok, true)
  assert.deepEqual(await service.setToken(other), ok)
  const firstManager = service.activationId(manager)
  const firstOther = service.activationId(other)
  assert.equal(typeof firstManager, 'symbol')
  assert.equal(typeof firstOther, 'symbol')
  assert.equal(Object.keys(service).includes('checkToken'), false)
  assert.equal(service.checkToken(other), true)
  assert.equal(service.checkToken(manager), true)
  assert.equal(service.freshProviderRead(other.provider), 1)
  assert.equal(service.credentialRefusal(other), 'auth')
  assert.deepEqual(await service.setToken({ ...other, token: undefined }), refused)
  unavailable = 'unavailable'
  assert.equal(service.checkAvailability(other), unavailable)
  assert.deepEqual(await service.activate(other), { ok: false, code: unavailable })
  unavailable = undefined
  assert.equal(service.activationId(manager), firstManager)
  assert.equal(service.activationId(other), firstOther)

  const managerActivation = service.activate(manager)
  assert.equal(await service.lock({ provider: other.provider }), true)
  assert.deepEqual(await managerActivation, managerSet)
  assert.equal(service.activationId(other), undefined)
  const nextManager = service.activationId(manager)
  assert.equal(typeof nextManager, 'symbol')

  assert.deepEqual(await service.activate(other), ok)
  assert.equal(service.activationId(manager), nextManager)
  const otherActivation = service.activate(other)
  assert.equal(await service.lock({ provider: manager.provider }), true)
  assert.deepEqual(await otherActivation, ok)
  assert.equal(service.activationId(manager), undefined)
  assert.equal(typeof service.activationId(other), 'symbol')

  const heldActivation = service.activate(other)
  assert.equal(await service.lock({ provider: other.provider }), true)
  assert.deepEqual(await heldActivation, { ok: false, code: 'locked' })
  assert.equal(service.activationId(other), undefined)

  assert.deepEqual(await service.activate(other), ok)
  const beforeClear = checks
  const clearedActivation = service.activate(other)
  assert.deepEqual(await service.clearToken({ provider: other.provider, connection: other.connection }), ok)
  assert.deepEqual(await clearedActivation, { ok: false, code: 'locked' })
  assert.equal(checks, beforeClear)
  assert.deepEqual(cleared, { connection: other.connection })
  assert.equal(service.activationId(other), undefined)
})

test('the shipped Secrets Manager entry never falls back to a PATH decoy', async t => {
  const home = mkdtempSync(join(tmpdir(), 'provider-cli-path-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(core)
  const managed = { file: join(home, 'managed-bws'), prefix: [] }
  let decoys = 0
  const invoked = []
  const run = (args, limits) => runBws(args, limits, {
    tmpRoot: home,
    resolveHelper() { decoys++; return { file: join(home, 'path-decoy'), prefix: [] } },
    spawnChild: fakeSpawn(({ file }) => { invoked.push(file); return completed(1) }),
  })
  await ctx.plugin({ inject: secretsManager.inject, apply: sub => secretsManager.apply(sub, undefined, {
    ensure: async () => ({ ok: true, launch: managed }), run,
  }) })
  const service = ctx.get('secretSources')
  await assert.rejects(service.status({ provider: 'bitwarden-secrets' }), /vault did not answer/i)
  assert.equal(decoys, 0)
  assert.deepEqual(invoked, [managed.file])
})
