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
  const child = async args => args[0] === '--version' ? completed(0, 'bws 2.1.0\n')
    : completed(0, JSON.stringify([project]))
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
  const connected = await service.activate({ provider: 'bitwarden-secrets', token, server: 'us' })
  assert.equal(connected.ok, true)
  assert.equal(service.activeConnection()?.provider, 'bitwarden-secrets')
  assert.equal(await service.lock(), true)
  await enabled.dispose()
  assert.deepEqual(service.providers, [])
  assert.equal(service.activeConnection(), undefined)
  assert.equal(digest(store.view(store.snapshot()).rows.get('FIXTURE').value), digest(value))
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
