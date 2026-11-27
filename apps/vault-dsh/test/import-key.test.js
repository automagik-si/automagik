import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createKeychain, createStoreKeys, storeKeyIdentity } from '../src/keychain/index.js'
import { completed, fakeSpawn } from './fixtures/bws.mjs'
import { fakeVault } from './fixtures/harness.mjs'

const offline = 'Syncing failed: FetchError: request to https://vault.example.test/api/sync failed, reason: socket hang up'

for (const [name, seed] of [['missing-item', { missing: true }], ['missing-field', { empty: true }], ['present', {}]]) {
  test('fresh-offline-' + name, async t => {
    const fixture = fakeVault(t, { ...seed, sync: offline })
    assert.equal((await fixture.unlock()).ok, true)
    const answer = await fixture.service.read(fixture.ref, { fresh: true })
    assert.equal(answer.code, 'stale', 'fresh reads refuse before lookup when sync is offline')
    assert.equal(Object.hasOwn(answer, 'value'), false)
    assert.equal(fixture.commands().filter(command => command === 'get').length, 0)
  })
}

test('fresh-online-deleted', async t => {
  const fixture = fakeVault(t, { missing: true })
  assert.equal((await fixture.unlock()).ok, true)
  const invalid = await fixture.service.read({ ...fixture.ref, field: '' }, { fresh: true })
  assert.equal(invalid.fresh, undefined, 'invalid selectors have no fresh proof')
  assert.equal(fixture.commands().includes('sync'), false)
  const answer = await fixture.service.read(fixture.ref, { fresh: true })
  assert.equal(answer.code, 'revoked')
  assert.equal(answer.fresh, true)
})

test('default-read-unchanged', async t => {
  const fixture = fakeVault(t, { sync: offline })
  assert.equal((await fixture.unlock()).ok, true)
  const answer = await fixture.service.read(fixture.ref)
  assert.equal(answer.ok && answer.stale && answer.value === fixture.value('old'), true)
  assert.equal(Object.hasOwn(answer, 'fresh'), false)
})

test('store-key-custody-and-readback', async t => {
  const root = mkdtempSync(join(tmpdir(), 'd5a-key-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'team')
  const another = join(root, 'another')
  mkdirSync(home)
  mkdirSync(another)
  const keyId = randomBytes(16).toString('hex')
  const calls = []
  const saved = new Map()
  let silent = false
  let helper = true
  const keychain = createKeychain({
    platform: 'linux', parent: {},
    resolveHelper: () => helper ? { file: '/fake/secret-tool', prefix: [] } : undefined,
    spawnChild: fakeSpawn(({ args, stdin }) => {
      const [operation] = args
      const item = args.at(-1)
      calls.push({ operation, safe: args.every(arg => arg !== stdin), envOnly: stdin === undefined || operation === 'store' })
      if (silent) return completed(1, '', 'No session bus')
      if (operation === 'store') saved.set(item, stdin)
      if (operation === 'clear') saved.delete(item)
      if (operation === 'lookup') return saved.has(item) ? completed(0, saved.get(item)) : completed(1)
      if (operation === 'search') return completed(0, saved.get(item) ?? '')
      return completed()
    }),
  })
  const service = createStoreKeys(keychain)
  const created = await service.storeKey({ home, keyId, create: true })
  assert.equal(created.ok && created.bytes.length === 32, true)
  assert.equal(saved.has(storeKeyIdentity(keyId)), true)
  const read = await service.storeKey({ keyId })
  assert.equal(read.ok && read.bytes.equals(created.bytes), true)
  assert.equal((await service.dropStoreKey({ home: another, keyId, check() {} })).ok, false)
  assert.equal(calls.filter(call => call.operation === 'clear').length, 0, 'a foreign owner cannot clear the item')
  silent = true
  assert.equal((await service.dropStoreKey({ home, keyId, check() {} })).ok, false)
  assert.equal(saved.size, 1)
  silent = false
  let checked = 0
  assert.equal((await service.dropStoreKey({ home, keyId, check() { checked++ } })).ok, true)
  assert.equal(checked, 1)
  assert.equal(saved.size, 0)
  assert.equal(calls.every(call => call.safe && call.envOnly), true)
  helper = false
  const before = calls.length
  assert.equal((await service.storeKey({ home, keyId, create: true })).ok, false)
  assert.equal(calls.length, before)
})

test('initial-key-recovery-requires-owner-and-confirmed-absence', async t => {
  const root = mkdtempSync(join(tmpdir(), 'd5a-key-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'team')
  const another = join(root, 'another')
  mkdirSync(home)
  mkdirSync(another)
  const keyId = randomBytes(16).toString('hex')
  const saved = new Map()
  let writes = 0
  let answers = true
  let confirm = false
  const keychain = {
    available: true,
    present: async id => answers ? { ok: true, present: saved.has(id) } : { ok: false },
    lookup: async id => ({ ok: answers, blob: saved.get(id) }),
    async store(id, blob) {
      writes++
      saved.set(id, blob)
      return { ok: true, confirm: async () => ({ ok: confirm, blob }) }
    },
  }
  const service = createStoreKeys(keychain)
  const attempt = { home, keyId, create: true }
  assert.equal((await service.storeKey(attempt)).code, 'keychain-uncertain')
  assert.equal(writes, 1)
  assert.equal((await service.storeKey({ ...attempt, home: another, recover: true })).ok, false)
  assert.equal((await service.storeKey(attempt)).ok, false)
  answers = false
  assert.equal((await service.storeKey({ ...attempt, recover: true })).ok, false)
  assert.equal(writes, 1)
  answers = true
  const recovered = await service.storeKey({ ...attempt, recover: true })
  assert.equal(recovered.ok && recovered.bytes.length === 32, true)
  assert.equal(writes, 1)
  assert.equal((await service.storeKey({ keyId, home })).bytes.equals(recovered.bytes), true)
  assert.equal((await service.storeKey({ keyId, home: another })).ok, false)

  confirm = true
  const emptyId = randomBytes(16).toString('hex')
  assert.equal((await service.storeKey({ ...attempt, keyId: emptyId, recover: true })).ok, true)
  assert.equal(saved.has(storeKeyIdentity(emptyId)), true)
  assert.equal(writes, 2)
})
