import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import * as core from '../../vault-dsh/index.js'
import * as entry from '../index.js'
import { canary, itemId, vaultId } from './fixtures/fake-sdk.mjs'

const provider = 'onepassword-service'
const sdk = new URL('./fixtures/fake-sdk.mjs', import.meta.url).href
const token = (...parts) => ['ops', 'synthetic', ...parts].join('_')
const fail = code => ({ ok: false, code })
const ref = connection => ({ provider, connection, item: vaultId + '/' + itemId, field: 'password' })

function mountEntry(ctx, config = {}) {
  return ctx.plugin({
    async apply(sub) {
      // Cordis awaits each fiber separately. The waiting child owns the async provider registration.
      let waiting
      const off = sub.on('internal/plugin', fiber => {
        if (fiber.parent.fiber === sub.fiber) waiting = fiber
      })
      try {
        entry.apply(sub, config, { sdk })
      } finally {
        off()
      }
      assert.ok(waiting)
      await waiting.await()
    },
  })
}

async function mount(t, config) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin({ apply: sub => core.apply(sub, {}, { keychain: { available: false } }) })
  const plugin = await mountEntry(ctx, config)
  return { service: ctx.get('secretSources'), plugin }
}

test('the waiting plugin mounts without Vault and skips an older Vault without checkToken', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const waiting = await mountEntry(ctx)
  await waiting.dispose()
  let checked = 0
  let registered = 0
  await ctx.plugin({
    apply(sub) {
      sub.provide('secretSources', {
        get checkToken() { checked++; return undefined },
        register() { registered++ },
      })
    },
  })
  await mountEntry(ctx)
  assert.ok(checked > 0)
  assert.equal(registered, 0)
})

test('the entry uses only the third-argument SDK and registers on the step-2 Vault core', async t => {
  const { service, plugin } = await mount(t, { sdk: 'invalid-config-sdk' })
  const credential = { provider, token: token('resolve', 'normal') }
  assert.deepEqual(service.providers, [provider])
  assert.equal(service.checkToken(credential), true)
  assert.equal(service.freshProviderRead(provider), 1)
  assert.deepEqual(await service.status({ provider }), { state: 'locked' })
  const checked = await service.activate({ ...credential, verifyOnly: true })
  assert.equal(checked.ok, true)
  assert.equal(service.connectionOf(provider), undefined)
  assert.deepEqual(await service.activate({ ...credential, saved: true }), checked)
  assert.equal(service.connectionOf(provider).identity, checked.identity)
  const projects = await service.listItems({ provider, connection: checked.identity })
  assert.deepEqual(projects, { ok: true, projects: [{ id: vaultId, name: 'Shared project' }], items: [] })
  const rows = await service.listItems({ provider, connection: checked.identity, project: vaultId })
  assert.deepEqual(rows, { ok: true, items: [{
    id: ref(checked.identity).item, name: 'Service login', vault: 'Shared project',
    fields: [{ id: 'password', label: 'Password' }],
  }] })
  // The fake SDK throws from its write method. These paths succeed using only its read methods.
  assert.deepEqual(await service.read(ref(checked.identity), { fresh: true }), {
    ok: true, value: 'example-value', fresh: true,
  })
  await plugin.dispose()
  assert.deepEqual(service.providers, [])
})

test('Lock settles an in-flight worker read and removes the activation', async t => {
  const { service } = await mount(t)
  const active = await service.activate({ provider, token: token('resolve', 'hang'), saved: true })
  assert.equal(active.ok, true)
  const read = service.read(ref(active.identity), { fresh: true })
  await delay(0)
  assert.equal(await service.lock({ provider }), true)
  assert.deepEqual(await read, { ...fail('locked'), fresh: true })
  assert.equal(service.activationId({ provider }), undefined)
  assert.deepEqual(await service.status({ provider }), { state: 'locked' })
})

test('losing the last visible vault returns and remembers a no-project refusal', async t => {
  const { service } = await mount(t)
  const active = await service.activate({ provider, token: token('resolve', 'hidden-vault'), saved: true })
  assert.equal(active.ok, true)
  assert.deepEqual(await service.status({ provider }), { state: 'unlocked' })
  assert.deepEqual(await service.listItems({ provider, connection: active.identity }), fail('no-project'))
  assert.equal(service.credentialRefusal({ provider }), 'no-project')
  assert.equal(service.activationId({ provider }), undefined)
  assert.deepEqual(await service.status({ provider }), { state: 'locked' })
})

for (const mode of ['hang', 'crash']) {
  test(`a worker ${mode === 'hang' ? 'timeout' : 'crash'} settles the read and locks the provider`, { timeout: 20000 }, async t => {
    const { service } = await mount(t)
    const active = await service.activate({ provider, token: token('resolve', mode), saved: true })
    assert.equal(active.ok, true)
    assert.deepEqual(await service.read(ref(active.identity), { fresh: true }), { ...fail('unavailable'), fresh: true })
    for (let attempt = 0; attempt < 200 && service.activationId({ provider }) !== undefined; attempt++) await delay(5)
    assert.deepEqual(await service.status({ provider }), { state: 'locked' })
    assert.equal(service.credentialRefusal({ provider }), undefined)
  })
}

test('worker diagnostics and tokens never reach public results, errors or output', async t => {
  const output = []
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write
    t.mock.method(stream, 'write', function (chunk, ...args) {
      output.push(String(chunk))
      return write.call(this, chunk, ...args)
    })
  }
  const { service } = await mount(t)
  const credential = { provider, token: token('open', 'noise', canary), verifyOnly: true }
  const answers = [await service.activate(credential), await service.status({ provider })]
  assert.deepEqual(answers, [fail('unavailable'), { state: 'locked' }])
  const publicText = output.join('') + JSON.stringify(answers)
  assert.equal(publicText.includes(canary) || publicText.includes(credential.token), false)
})
