import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeVault } from '../../vault-dsh/test/fixtures/harness.mjs'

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
