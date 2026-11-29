import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { canUse, canUseInSession } from '../src/host/secrets.js'
import { copySourceId, createSecretStore, inventoryLegacy, mergeLegacy, STORE_FILE, STORE_IMPORT, STORE_KEY, STORE_PENDING } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'

const name = 'SESSION_KEY'
const canary = () => randomBytes(20).toString('hex')
const typed = (value, withFields = {}) => ({
  name, value, source: 'typed', scope: ['first'], purpose: '', requestedBy: null, createdAt: 0, updatedAt: 0, ...withFields,
})
const writable = home => createSecretStore(home, { canWrite() {}, service: () => undefined })
const readOnly = home => createSecretStore(home, { canWrite() { assert.fail('a reader attempted a write') }, service: () => undefined })
const map = rows => new Map(rows.map(row => [row.name, row]))
function homes(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'd5a-migration-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('grant-preserved', async t => {
  const home = homes(t)
  const store = writable(home)
  const sessionValue = canary(), shellValue = canary()
  const inventory = inventoryLegacy([
    { name, value: sessionValue, scope: ['first'], session: 'fixture-session' },
    { name: 'BOT_KEY', value: shellValue, scope: ['first'] },
  ])
  const desired = mergeLegacy(inventory, new Map(), new Set())
  const saved = await store.save(store.snapshot(), desired.rows)
  const available = store.view(saved).rows
  assert.equal(available.get(name).value === sessionValue, true)
  assert.equal(canUseInSession(available.get(name), 'fixture-session'), true)
  assert.equal(canUseInSession(available.get(name), 'another-fixture-session'), false)
  assert.equal(canUse(available.get(name), 'first'), false, 'a Session-only secret cannot be projected to any shell')
  assert.equal(canUse(available.get('BOT_KEY'), 'first') && available.get('BOT_KEY').value === shellValue, true)
  assert.equal(canUse(available.get('BOT_KEY'), 'second'), false)
  assert.equal(fs.readFileSync(join(home, STORE_FILE), 'utf8').includes(sessionValue), false)
})

test('interrupted-rerun', async t => {
  const home = homes(t)
  const first = writable(home)
  const old = canary(), replacement = canary()
  const legacy = [{ name, value: old, scope: ['first'] }]
  const original = inventoryLegacy(legacy)
  const reviewed = await first.save(first.snapshot(), mergeLegacy(original, new Map(), new Set()).rows)
  const restart = readOnly(home)
  const current = restart.view(restart.snapshot())
  assert.equal(current.rows.get(name).updatedAt, 0)
  assert.equal(mergeLegacy(inventoryLegacy(legacy), current.rows, current.unavailable).decisions.size, 0)
  const conflicting = mergeLegacy(inventoryLegacy([{ name, value: old, scope: ['second'] }]), current.rows, current.unavailable)
  assert.equal(conflicting.unresolved.has(name), true)
  const newerLegacy = mergeLegacy(inventoryLegacy([{ name, value: replacement, scope: ['second'], updatedAt: 1 }]), current.rows, current.unavailable)
  assert.equal(newerLegacy.rows.get(name).value === replacement && canUse(newerLegacy.rows.get(name), 'second'), true)
  const newerStore = await first.save(reviewed, newerLegacy.rows)
  const secondRead = restart.view(newerStore)
  const resolved = mergeLegacy(original, secondRead.rows, secondRead.unavailable)
  assert.equal(resolved.rows.get(name).value === replacement && !canUse(resolved.rows.get(name), 'first'), true)
  const unreliable = inventoryLegacy([{ name, value: old, scope: 'first' }, { name, value: old, scope: [] }])
  assert.equal(unreliable.unresolved.has(name), true)
  assert.equal(unreliable.rows.size, 0)
})

test('journal-only-warm-session-and-bot-reader', async t => {
  const home = homes(t)
  const source = writable(home)
  const sessionId = 'fixture-session'
  const initial = await source.save(source.snapshot(), map([
    typed(canary(), { session: sessionId }),
    typed(canary(), { name: 'BOT_KEY', scope: ['first', 'second'] }),
  ]))
  const reader = readOnly(home)
  const warm = reader.view(reader.snapshot()).rows
  assert.equal(canUseInSession(warm.get(name), sessionId) && canUse(warm.get('BOT_KEY'), 'second'), true)
  const edited = await source.restrict(initial, [
    { name, keyId: initial.doc.keyId, rowId: initial.doc.items[name].rowId, kind: 'session', session: sessionId },
    { name: 'BOT_KEY', keyId: initial.doc.keyId, rowId: initial.doc.items.BOT_KEY.rowId, kind: 'scope', scope: ['first'] },
  ])
  assert.equal(initial.storeStamp === edited.storeStamp && initial.keyStamp === edited.keyStamp, true)
  assert.notEqual(initial.storeRev, edited.storeRev)
  for (const following of [reader, readOnly(home)]) {
    const current = following.view(following.snapshot()).rows
    assert.equal(canUseInSession(current.get(name), sessionId), false)
    assert.equal(canUse(current.get(name), 'first'), false)
    assert.equal(canUse(current.get('BOT_KEY'), 'second'), false)
    assert.equal(canUse(current.get('BOT_KEY'), 'first'), true)
  }
  const reconciled = await source.maintain(source.snapshot())
  assert.equal(reconciled.journal.entries.length, 0)
  assert.equal(canUseInSession(reader.view(reader.snapshot()).rows.get(name), sessionId), false)
})

test('same-home-recreation-fences-old-request', async t => {
  const home = homes(t)
  const source = writable(home)
  const first = source.snapshot()
  const initial = await source.save(first, map([typed(canary())]))
  const absent = await source.remove(initial, new Set([name]))
  assert.equal(absent.doc, undefined)
  assert.equal(absent.storeId.startsWith('empty:'), true)
  const nextValue = canary()
  const next = await source.save(absent, map([typed(nextValue)]))
  assert.notEqual(initial.storeId, next.storeId)
  assert.throws(() => source.check(initial), /secrets changed/)
  assert.throws(() => source.check(first), /secrets changed/)
  assert.equal(source.view(next).rows.get(name).value === nextValue, true)
})

test('team-import-crash-before-state', async t => {
  const root = homes(t)
  const from = join(root, 'from')
  const destination = join(root, 'destination')
  fs.mkdirSync(from)
  fs.writeFileSync(join(from, 'state.json'), JSON.stringify({ version: 1, revision: 0, rooms: {}, mainBotIds: ['first'],
    bots: { first: { id: 'first', name: 'Fixture', sessionId: 'first', role: 'Developer', lab: 'deepseek', instructions: '', createdAt: 1 } } }))
  const source = writable(from)
  const value = canary()
  const original = await source.save(source.snapshot(), map([typed(value)]))
  const sourceBytes = fs.readFileSync(join(from, STORE_FILE))
  const link = fs.linkSync
  const crash = t.mock.method(fs, 'linkSync', (temp, target) => {
    if (target === join(destination, 'state.json')) throw Object.assign(new Error('fixture publication interrupted'), { code: 'EIO' })
    return link(temp, target)
  })
  const first = fakeContext()
  assert.throws(() => createRuntime(first, { home: destination, importHome: from, github: false }), /fixture publication interrupted/)
  assert.equal(fs.existsSync(join(destination, 'state.json')), false)
  assert.equal(fs.existsSync(join(destination, STORE_IMPORT, STORE_KEY)), true)
  assert.equal(fs.existsSync(join(destination, STORE_PENDING)), false)
  crash.mock.restore()

  const ctx = fakeContext({ services: { secretSources: {} } })
  const rt = createRuntime(ctx, { home: destination, importHome: from, github: false })
  t.after(() => ctx.dispose())
  assert.equal(fs.existsSync(join(destination, 'state.json')), true)
  assert.equal(rt.resultReadAllowed('fixture-bot')(join(destination, STORE_IMPORT, STORE_KEY)), false)
  assert.equal(rt.resultReadAllowed('fixture-bot')(join(destination, 'secret-store.import.owned-fixture', STORE_KEY)), false)
  await rt.load()
  const destinationStore = writable(destination)
  for (let attempt = 0; attempt < 100 && fs.existsSync(join(destination, STORE_IMPORT)); attempt++) await delay(10)
  const restored = destinationStore.snapshot()
  assert.notEqual(restored.doc.keyId, original.doc.keyId)
  assert.equal(destinationStore.view(restored).rows.get(name).value === value, true)
  assert.equal(fs.existsSync(join(destination, STORE_IMPORT)), false)
  assert.equal(fs.readFileSync(join(from, STORE_FILE)).equals(sourceBytes), true)
})

function fakeKeys() {
  const keys = new Map()
  const service = {
    silent: false,
    async storeKey({ keyId, create }) {
      if (service.silent) return { ok: false, code: 'keychain' }
      if (create) keys.set(keyId, randomBytes(32))
      return keys.has(keyId) ? { ok: true, bytes: keys.get(keyId) } : { ok: true, absent: true }
    },
    async dropStoreKey({ keyId, check }) {
      if (service.silent) return { ok: false, code: 'keychain' }
      check()
      keys.delete(keyId)
      return { ok: true }
    },
  }
  return { keys, service }
}

test('warm-reader-revocation-survives-keychain-restart', async t => {
  const home = homes(t)
  const { service } = fakeKeys()
  const writer = createSecretStore(home, { canWrite() {}, service: () => service })
  const reader = () => createSecretStore(home, { service: () => service })
  const sessionId = 'fixture-session'
  const initial = await writer.save(writer.snapshot(), map([
    typed(canary(), { session: sessionId }),
    typed(canary(), { name: 'BOT_KEY', scope: ['first', 'second'] }),
  ]))
  const warm = reader()
  await warm.acquire(warm.snapshot())
  assert.equal(canUseInSession(warm.view(warm.snapshot()).rows.get(name), sessionId), true)
  assert.equal(canUse(warm.view(warm.snapshot()).rows.get('BOT_KEY'), 'second'), true)
  service.silent = true
  const revoked = await writer.restrict(initial, [
    { name, rowId: initial.doc.items[name].rowId, keyId: initial.doc.keyId, kind: 'session', session: sessionId },
    { name: 'BOT_KEY', rowId: initial.doc.items.BOT_KEY.rowId, keyId: initial.doc.keyId, kind: 'scope', scope: ['first'] },
  ])
  assert.equal(revoked.storeStamp === initial.storeStamp && revoked.keyStamp === initial.keyStamp, true)
  const narrowed = warm.view(warm.snapshot()).rows
  assert.equal(canUseInSession(narrowed.get(name), sessionId), false)
  assert.equal(canUse(narrowed.get('BOT_KEY'), 'first'), true)
  assert.equal(canUse(narrowed.get('BOT_KEY'), 'second'), false)
  const restarted = reader()
  await restarted.acquire(restarted.snapshot())
  assert.equal(restarted.view(restarted.snapshot()).rows.size, 0)
  service.silent = false
  await restarted.acquire(restarted.snapshot(), { force: true })
  assert.equal(canUseInSession(restarted.view(restarted.snapshot()).rows.get(name), sessionId), false)
  const reconciled = await writer.maintain(writer.snapshot())
  assert.equal(reconciled.journal.entries.length, 0)
  assert.equal(canUseInSession(writer.view(reconciled).rows.get(name), sessionId), false)
  assert.equal(canUse(writer.view(reconciled).rows.get('BOT_KEY'), 'second'), false)
})

test('keychain-appears-and-pending-key-delete-retries', async t => {
  const home = homes(t)
  const { keys, service } = fakeKeys()
  let vault
  const writer = createSecretStore(home, { canWrite() {}, service: () => vault })
  const value = canary()
  const fallback = await writer.save(writer.snapshot(), map([typed(value)]))
  const keyPath = join(home, STORE_KEY)
  assert.equal(fallback.doc.keyStore, 'file')
  assert.equal(fs.statSync(keyPath).size, 32)
  if (process.platform !== 'win32') assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)
  vault = service
  const promoted = await writer.save(fallback, writer.view(fallback).rows, { promote: true })
  assert.equal(promoted.doc.keyStore, 'keychain')
  assert.notEqual(promoted.doc.keyId, fallback.doc.keyId)
  assert.equal(fs.existsSync(keyPath), false)
  assert.equal(writer.view(promoted).rows.get(name).value === value, true)
  service.silent = true
  const pending = await writer.remove(promoted, new Set([name]))
  assert.equal(pending.doc.keyDelete, 'pending')
  assert.equal(keys.size, 1)
  service.silent = false
  const empty = await writer.maintain(pending)
  assert.equal(empty.doc, undefined)
  assert.equal(empty.storeId.startsWith('empty:'), true)
  assert.equal(keys.size, 0)
})

test('empty-team-import-verifies-both-homes', async t => {
  const ctx = fakeContext()
  // Disposal drains the migration write before homes(t) removes the fixture.
  t.after(() => ctx.dispose())
  const root = homes(t)
  const from = join(root, 'from')
  fs.mkdirSync(from)
  const statePath = join(from, 'state.json')
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 0, rooms: {}, mainBotIds: ['first'],
    bots: { first: { id: 'first', name: 'Fixture', sessionId: 'first', role: 'Developer', lab: 'deepseek', instructions: '', createdAt: 1 } } }))
  const importInto = (home, ctx = fakeContext()) => createRuntime(ctx, { home, importHome: from, github: false })
  const unpublished = home => assert.equal(fs.existsSync(join(home, 'state.json')), false)
  const fixtureDirectory = name => {
    const path = join(root, name)
    fs.mkdirSync(path)
    return path
  }

  for (const file of [STORE_FILE, STORE_KEY, STORE_PENDING, STORE_IMPORT, STORE_IMPORT + '-intent']) {
    const occupied = fixtureDirectory('occupied-' + file)
    fs.writeFileSync(join(occupied, file), 'foreign artifact', { mode: 0o600 })
    assert.throws(() => importInto(occupied), /could not be staged safely/)
    unpublished(occupied)
    assert.equal(fs.readFileSync(join(occupied, file), 'utf8'), 'foreign artifact')
  }
  const staged = join(from, STORE_IMPORT)
  const intent = join(from, STORE_IMPORT + '-intent')
  fs.mkdirSync(staged, { mode: 0o700 })
  fs.writeFileSync(intent, '{}', { mode: 0o600 })
  const pending = fixtureDirectory('pending-source')
  assert.throws(() => importInto(pending), /could not be staged safely/)
  unpublished(pending)
  assert.equal(fs.existsSync(staged) && fs.existsSync(intent), true)
  fs.unlinkSync(intent)
  fs.rmdirSync(staged)

  const sourceKey = join(from, STORE_KEY)
  fs.writeFileSync(sourceKey, randomBytes(32), { mode: 0o600 })
  assert.throws(() => importInto(pending), /could not be staged safely/)
  unpublished(pending)
  fs.unlinkSync(sourceKey)
  const sourceJournal = join(from, STORE_PENDING)
  const epoch = randomBytes(16).toString('hex')
  fs.writeFileSync(sourceJournal, JSON.stringify({ version: 1, rev: 1, epoch,
    entries: [{ kind: 'legacy-delete', name, legacyStamp: 'fixture-stamp' }] }), { mode: 0o600 })
  assert.throws(() => importInto(pending), /could not be staged safely/)
  unpublished(pending)
  fs.writeFileSync(sourceJournal, JSON.stringify({ version: 1, rev: 2, epoch, entries: [] }), { mode: 0o600 })

  const changed = fixtureDirectory('changed')
  const copy = fs.cpSync
  const arrival = t.mock.method(fs, 'cpSync', (...args) => {
    if (args[0] === from && args[1] === changed) fs.writeFileSync(join(changed, STORE_KEY), randomBytes(32), { mode: 0o600 })
    return copy(...args)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => importInto(changed), /could not be staged safely/)
    unpublished(changed)
    assert.equal(fs.existsSync(join(changed, STORE_KEY)), true)
  } finally {
    arrival.mock.restore()
    syncBuiltinESMExports()
  }

  const empty = join(root, 'empty-destination')
  importInto(empty, ctx)
  assert.equal(fs.readFileSync(join(empty, 'state.json')).equals(fs.readFileSync(statePath)), true)
  assert.equal([STORE_FILE, STORE_KEY, STORE_PENDING, STORE_IMPORT].some(file => fs.existsSync(join(empty, file))), false)
})

test('initial-keychain-reservation-survives-first-write-interruption', async t => {
  const home = homes(t)
  const keys = new Map()
  const tries = []
  let silent = false
  let creates = 0
  const service = {
    async storeKey({ keyId, create, home: owner, recover }) {
      if (silent) return { ok: false, code: 'keychain' }
      if (!create) return { ok: true, bytes: keys.get(keyId)?.bytes }
      tries.push({ keyId, recover })
      const existing = keys.get(keyId)
      if (existing !== undefined) return recover && owner === existing.owner
        ? { ok: true, bytes: existing.bytes } : { ok: false, code: 'keychain-uncertain' }
      creates++
      const bytes = randomBytes(32)
      keys.set(keyId, { owner, bytes })
      return { ok: true, bytes }
    },
  }
  const openStore = () => createSecretStore(home, { canWrite() {}, service: () => service })
  const first = openStore()
  const target = join(home, STORE_FILE)
  const rename = fs.renameSync
  const failure = t.mock.method(fs, 'renameSync', (temp, path) => {
    if (path === target) throw Object.assign(new Error('fixture first sealed write interrupted'), { code: 'EIO' })
    return rename(temp, path)
  })
  const value = canary()
  const rows = map([typed(value)])
  try {
    await assert.rejects(first.save(first.snapshot(), rows), { code: 'EIO' })
    assert.equal(fs.existsSync(target), false)
    assert.equal(fs.existsSync(join(home, STORE_KEY)), false)
    assert.equal(creates, 1)
  } finally {
    failure.mock.restore()
  }
  const restarted = openStore()
  const pending = restarted.snapshot()
  assert.equal(pending.journal.initial.keyId, tries[0].keyId)
  assert.equal(pending.journal.initial.teamTag, pending.teamTag)
  assert.equal(pending.journal.initial.epoch, pending.storeId)
  assert.equal(restarted.view(pending).rows.size, 0)
  silent = true
  await assert.rejects(restarted.save(pending, rows), /Unlock the system keychain/)
  assert.equal(restarted.snapshot().storeRev, pending.storeRev)
  assert.equal(fs.existsSync(join(home, STORE_KEY)), false)
  silent = false

  const recovered = await restarted.save(pending, rows)
  assert.equal(creates, 1)
  assert.deepEqual(tries, [{ keyId: recovered.doc.keyId, recover: false }, { keyId: recovered.doc.keyId, recover: true }])
  assert.equal(recovered.doc.keyStore, 'keychain')
  assert.equal(recovered.journal.initial, undefined)
  assert.equal(restarted.view(recovered).rows.get(name).value === value, true)
})

test('connection-only and mixed stores retain the proper keys on rewrite, promotion, removal and sign-out', async t => {
  const home = homes(t)
  const fake = fakeKeys()
  let service
  let store = createSecretStore(home, { canWrite() {}, service: () => service })
  const credential = canary()
  const value = canary()
  const connection = 'bitwarden-secrets'
  const saved = { account: 'bws:https://api.bitwarden.com#' + randomUUID() + '#1234567890abcdef',
    value: { token: credential, server: 'us' }, updatedAt: 1 }
  let snapshot = await store.writeConnection(store.snapshot(), connection, saved)
  assert.equal(snapshot.doc.keyStore, 'file')
  assert.equal(Object.keys(snapshot.doc.items).length, 0)
  assert.equal(store.view(snapshot).rows.size, 0)
  snapshot = await store.save(snapshot, map([typed(value)]))
  assert.equal((await store.connection(snapshot, connection)).value.token === credential, true)
  service = fake.service
  snapshot = await store.save(snapshot, store.view(snapshot).rows, { promote: true })
  assert.equal(snapshot.doc.keyStore, 'keychain')
  assert.equal(fs.existsSync(join(home, STORE_KEY)), false)
  store = createSecretStore(home, { canWrite() {}, service: () => service })
  snapshot = store.snapshot()
  assert.equal((await store.connection(snapshot, connection)).value.token === credential, true)
  snapshot = await store.remove(snapshot, new Set([name]))
  assert.equal(snapshot.doc.keyStore, 'keychain')
  assert.equal(fake.keys.size, 1)
  assert.equal((await store.connection(snapshot, connection)).value.token === credential, true)
  snapshot = await store.save(snapshot, map([typed(value)]))
  snapshot = await store.writeConnection(snapshot, connection, undefined)
  assert.equal((await store.connection(snapshot, connection)), undefined)
  assert.equal(fake.keys.size, 1)
  assert.equal(canUse(store.view(snapshot).rows.get(name), 'first') && store.view(snapshot).rows.get(name).value === value, true)
  assert.equal(fs.readFileSync(join(home, STORE_FILE), 'utf8').includes(credential), false)
})

for (const backend of ['file', 'keychain']) test('mixed team import strips provider connections and retains a pending withdrawal through retry: ' + backend, async t => {
  const root = homes(t)
  const from = join(root, 'from')
  const to = join(root, 'to')
  fs.mkdirSync(from)
  const team = { version: 1, revision: 0, rooms: {}, mainBotIds: ['first'],
    bots: { first: { id: 'first', name: 'Fixture', sessionId: 'first', role: 'Developer', lab: 'deepseek', instructions: '', createdAt: 1 } } }
  fs.writeFileSync(join(from, 'state.json'), JSON.stringify(team))
  const { service } = fakeKeys()
  const vault = backend === 'keychain' ? service : undefined
  const storage = createSecretStore(from, { canWrite() {}, service: () => vault })
  const value = canary()
  const connection = { account: 'bw:https://vault.bitwarden.com#' + randomUUID(), updatedAt: 1, value: { data: canary() } }
  const bwsConnection = { account: 'bws:https://api.bitwarden.com#' + randomUUID() + '#1234567890abcdef',
    updatedAt: 1, value: { token: canary(), server: 'us' } }
  const sources = Object.fromEntries([['bitwarden', connection], ['bitwarden-secrets', bwsConnection]].map(([provider, record]) => {
    const src = { provider, connection: record.account, updatedAt: 1 }
    return [copySourceId(src), src]
  }))
  const copied = Object.entries(sources).map(([source, { provider }], index) => typed(canary(), {
    name: 'COPIED_' + index, source, item: randomUUID(), field: provider === 'bitwarden' ? 'login.password' : 'value', scope: ['first'],
  }))
  let base = await storage.save(storage.snapshot(), map([typed(value), ...copied]), { sources,
    connectionChanges: [['bitwarden', connection], ['bitwarden-secrets', bwsConnection]] })
  base = await storage.restrict(base, [{ name, rowId: base.doc.items[name].rowId, keyId: base.doc.keyId, kind: 'scope', scope: [] }])
  const sourceBytes = fs.readFileSync(join(from, STORE_FILE))
  const link = fs.linkSync
  const crash = t.mock.method(fs, 'linkSync', (temporary, target) => {
    if (target === join(to, 'state.json')) throw Object.assign(new Error('fixture interrupted'), { code: 'EIO' })
    return link(temporary, target)
  })
  const failed = fakeContext({ services: { secretSources: vault } })
  assert.throws(() => createRuntime(failed, { home: to, importHome: from, github: false }), /fixture interrupted/)
  crash.mock.restore()
  await failed.dispose()
  const staged = JSON.parse(fs.readFileSync(join(to, STORE_IMPORT, STORE_FILE), 'utf8'))
  const journal = JSON.parse(fs.readFileSync(join(to, STORE_IMPORT, STORE_PENDING), 'utf8'))
  assert.equal(Object.keys(staged.connections ?? {}).length, 0)
  assert.equal(journal.entries.length, 1)
  const ctx = fakeContext({ services: { secretSources: vault ?? {} } })
  t.after(() => ctx.dispose())
  const runtime = createRuntime(ctx, { home: to, importHome: from, github: false })
  await runtime.load()
  const store = createSecretStore(to, { canWrite() {}, service: () => vault })
  for (let attempt = 0; attempt < 100 && fs.existsSync(join(to, STORE_IMPORT)); attempt++) await delay(10)
  const next = store.snapshot()
  await store.acquire(next)
  assert.notEqual(next.doc.keyId, base.doc.keyId)
  assert.equal(Object.keys(next.doc.connections ?? {}).length, 0)
  const rows = store.view(next).rows
  const digest = text => createHash('sha256').update(text).digest('hex')
  assert.equal(digest(rows.get(name).value), digest(value))
  assert.equal(canUse(rows.get(name), 'first'), false)
  assert.deepEqual(copied.map(row => digest(rows.get(row.name).value)), copied.map(row => digest(row.value)))
  assert.equal(fs.readFileSync(join(from, STORE_FILE)).equals(sourceBytes), true)
})
