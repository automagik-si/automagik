import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { createOnePassword } from '../src/adapter.js'

const provider = 'onepassword-service'
const token = ['ops', 'synthetic', 'adapter'].join('_')
const identity = 'op1:' + createHash('sha256').update(token).digest('hex').slice(0, 32)
const vaultId = 'a'.repeat(26)
const itemId = 'b'.repeat(26)
const ref = { provider, connection: identity, item: vaultId + '/' + itemId, field: 'password' }
const vaults = [{ id: vaultId, title: 'Shared vault' }]
const fail = code => ({ ok: false, code })
const success = data => ({ ok: true, data })

function setup(t, overrides = {}) {
  const calls = []
  const adapter = createOnePassword({}, {
    createTransport: () => ({
      open(_token, { verifyOnly }) {
        calls.push(['open', verifyOnly])
        return Promise.resolve(success(vaults))
      },
      listVaults() {
        calls.push(['listVaults'])
        return Promise.resolve(success(vaults))
      },
      listItems(vaultId) {
        calls.push(['listItems', vaultId])
        return Promise.resolve(success([]))
      },
      resolve(reference) {
        calls.push(['resolve', reference])
        return Promise.resolve(success({ vaultId, itemId, secret: 'fixture-value' }))
      },
      cleanup: async () => true,
      ...overrides,
    }),
  })
  t.after(() => adapter.prepareQuit())
  return { adapter, calls }
}

test('token validation enforces the prefix, length, whitespace and control rules', t => {
  const { adapter, calls } = setup(t)
  assert.equal(adapter.checkToken({ token }), true)
  assert.equal(adapter.checkToken({ token: token.padEnd(4096, 'x') }), true)
  for (const invalid of [undefined, 12, 'synthetic', token.padEnd(4097, 'x'),
    ...[' ', '\t', '\n', '\0', '\u007f', '\u0085', '\u00a0'].map(character => token + character)]) {
    assert.equal(adapter.checkToken({ token: invalid }), false)
  }
  assert.deepEqual(calls, [])
})

test('status is local and verification returns the frozen identity without activating', async t => {
  const { adapter, calls } = setup(t)
  assert.deepEqual(await adapter.status(), { state: 'locked' })
  assert.deepEqual(calls, [])
  assert.deepEqual(await adapter.activate({ token, verifyOnly: true }), { ok: true, identity })
  assert.equal(adapter.identity, undefined)
  assert.equal(adapter.activationId, undefined)
  assert.deepEqual(await adapter.status(), { state: 'locked' })
  assert.deepEqual(await adapter.activate({ token, saved: true }), { ok: true, identity })
  assert.deepEqual(await adapter.status(), { state: 'unlocked' })
  assert.equal(adapter.connection, identity)
  assert.equal(adapter.identity, identity)
  assert.equal(typeof adapter.activationId, 'symbol')
  assert.deepEqual(calls, [['open', true], ['open', false]])
  assert.deepEqual(await adapter.clearToken({ connection: identity }), { ok: true })
  assert.equal(adapter.identity, undefined)
  assert.equal(adapter.activationId, undefined)
})

test('only auth and no-project remember a saved-token refusal', async t => {
  let code = 'auth'
  const { adapter } = setup(t, { open: async () => fail(code) })
  assert.deepEqual(await adapter.activate({ token }), fail('auth'))
  assert.equal(adapter.refused, 'auth')
  code = 'no-project'
  assert.deepEqual(await adapter.activate({ token, verifyOnly: true }), fail('no-project'))
  assert.equal(adapter.refused, 'auth')
  assert.deepEqual(await adapter.activate({ token }), fail('no-project'))
  assert.equal(adapter.refused, 'no-project')
  code = 'rate'
  assert.deepEqual(await adapter.activate({ token, verifyOnly: true }), fail('rate'))
  assert.equal(adapter.refused, 'no-project')
  assert.deepEqual(await adapter.activate({ token, saved: true }), fail('rate'))
  assert.equal(adapter.refused, undefined)
  for (const uncertain of ['unavailable', 'vaultNotFound', 'private-error']) {
    code = uncertain
    assert.deepEqual(await adapter.activate({ token }), fail('unavailable'))
    assert.equal(adapter.refused, undefined)
  }
  assert.deepEqual(await adapter.status(), { state: 'locked' })
})

test('Cloud refuses activation and reads before the transport is used', async t => {
  const { adapter, calls } = setup(t)
  const name = 'AUTOMAGIK_GATE_CLOUD_WORKSPACE'
  const previous = process.env[name]
  process.env[name] = 'fixture'
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
  assert.equal(adapter.availability(), 'cloud')
  assert.deepEqual(await adapter.activate({ token, verifyOnly: true }), fail('cloud'))
  assert.deepEqual(await adapter.activate({ token, saved: true }), fail('cloud'))
  assert.deepEqual(await adapter.read(ref), { ...fail('cloud'), fresh: true })
  assert.deepEqual(await adapter.listItems({ connection: identity }), fail('cloud'))
  assert.equal(adapter.refused, undefined)
  assert.deepEqual(calls, [])
})

test('the vault picker projects titles and the item picker lists only the supported active categories', async t => {
  const categories = ['Login', 'Password', 'Server', 'Database', 'ApiCredentials', 'SecureNote', 'CreditCard']
  const rows = categories.map((category, index) => ({
    id: String(index).padStart(26, '0'), title: category, vaultId, category, state: 'active',
  }))
  rows.push({ ...rows[0], id: itemId, title: 'Archived', state: 'archived' })
  const { adapter, calls } = setup(t, { listItems: async () => success(rows) })
  await adapter.activate({ token, saved: true })
  assert.deepEqual(await adapter.listItems({ connection: identity }), {
    ok: true, projects: [{ id: vaultId, name: 'Shared vault' }], items: [],
  })
  assert.deepEqual(calls, [['open', false], ['listVaults']])
  assert.deepEqual(await adapter.listItems({ connection: identity, project: vaultId }), {
    ok: true,
    items: rows.slice(0, 5).map(({ id, title }, index) => ({
      id: vaultId + '/' + id, name: title, vault: 'Shared vault',
      fields: index === 4 ? [{ id: 'credential', label: 'Credential' }] : [{ id: 'password', label: 'Password' }],
    })),
  })
  const filtered = await adapter.listItems({ connection: identity, project: vaultId, search: 'APIcReD' })
  assert.deepEqual(filtered.items.map(item => item.name), ['ApiCredentials'])
  assert.deepEqual(await adapter.listItems({ connection: identity, project: vaultId + '\n' }), fail('refused'))
})

test('the item cap and more count apply after filtering', async t => {
  const rows = Array.from({ length: 207 }, (_, index) => ({
    id: String(index).padStart(26, '0'), title: index < 203 ? 'Example ' + index : 'Other',
    vaultId, category: 'Login', state: index === 0 ? 'archived' : 'active',
  }))
  const { adapter } = setup(t, { listItems: async () => success(rows) })
  await adapter.activate({ token, saved: true })
  const result = await adapter.listItems({ connection: identity, project: vaultId, search: 'example' })
  assert.equal(result.ok, true)
  assert.equal(result.items.length, 200)
  assert.equal(result.items[0].name, 'Example 1')
  assert.equal(result.items[199].name, 'Example 200')
  assert.equal(result.more, 2)
})

test('fresh reads use exact ids and selectors and return only values or failure codes', async t => {
  const seen = []
  let result = success({ vaultId, itemId, secret: 'fixture-value' })
  const { adapter } = setup(t, { resolve: async reference => { seen.push(reference); return result } })
  await adapter.activate({ token, saved: true })
  assert.deepEqual(await adapter.read(ref, { fresh: true }), { ok: true, value: 'fixture-value', fresh: true })
  await adapter.read({ ...ref, field: 'credential' }, { fresh: true })
  assert.deepEqual(seen, [
    'op://' + ref.item + '/password', 'op://' + ref.item + '/credential',
  ])
  assert.deepEqual(await adapter.read({ ...ref, field: 'notes' }), { ...fail('field'), fresh: true })
  assert.deepEqual(await adapter.read({ ...ref, item: ref.item + '\n' }), { ...fail('refused'), fresh: true })
  assert.deepEqual(await adapter.read({ ...ref, connection: 'different' }), { ...fail('refused'), fresh: true })
  assert.equal(seen.length, 2)
  for (const data of [{ ...result.data, itemId: 'c'.repeat(26) }, { ...result.data, vaultId: 'c'.repeat(26) }]) {
    result = success(data)
    assert.deepEqual(await adapter.read(ref), { ...fail('unavailable'), fresh: true })
  }
  for (const [code, expected] of [['revoked', 'revoked'], ['vaultNotFound', 'unavailable'],
    ['rate', 'rate'], ['unavailable', 'unavailable'], ['auth', 'auth']]) {
    result = fail(code)
    assert.deepEqual(await adapter.read(ref, { fresh: true }), { ...fail(expected), fresh: true })
    assert.equal(adapter.refused, code === 'auth' ? 'auth' : undefined)
  }
  assert.deepEqual(await adapter.status(), { state: 'locked' })
})
