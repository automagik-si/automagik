import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { inspect } from 'node:util'
import { createRuntime } from '../index.js'
import { revokeWindowProof, windowProof } from '../src/host/desktop-window.js'
import { publishHostFile } from '../src/host/files.js'
import { copySourceId, createSecretStore, inventoryLegacy, mergeLegacy, prepareSecretStoreImport, STORE_FILE, STORE_IMPORT, STORE_KEY, STORE_PENDING } from '../src/host/secret-store.js'
import { storeStamp } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { createSecretStore as createV3180Store } from './fixtures/secret-store-v3.180.js'
import { verifiedSecretInput } from './fixtures/verified-secret-input.mjs'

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

test('legacy metadata preserved', async t => {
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
  assert.equal(available.get(name).session, 'fixture-session')
  assert.deepEqual(available.get(name).scope, ['first'])
  assert.equal(available.get('BOT_KEY').value === shellValue, true)
  assert.deepEqual(available.get('BOT_KEY').scope, ['first'])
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
  assert.equal(newerLegacy.rows.get(name).value === replacement, true)
  assert.deepEqual(newerLegacy.rows.get(name).scope, ['second'])
  const newerStore = await first.save(reviewed, newerLegacy.rows)
  const secondRead = restart.view(newerStore)
  const resolved = mergeLegacy(original, secondRead.rows, secondRead.unavailable)
  assert.equal(resolved.rows.get(name).value === replacement, true)
  assert.deepEqual(resolved.rows.get(name).scope, ['second'])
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
  assert.equal(warm.get(name).session, sessionId)
  assert.deepEqual(warm.get('BOT_KEY').scope, ['first', 'second'])
  const edited = await source.restrict(initial, [
    { name, keyId: initial.doc.keyId, rowId: initial.doc.items[name].rowId, kind: 'session', session: sessionId },
    { name: 'BOT_KEY', keyId: initial.doc.keyId, rowId: initial.doc.items.BOT_KEY.rowId, kind: 'scope', scope: ['first'] },
  ])
  assert.equal(initial.storeStamp === edited.storeStamp && initial.keyStamp === edited.keyStamp, true)
  assert.notEqual(initial.storeRev, edited.storeRev)
  for (const following of [reader, readOnly(home)]) {
    const current = following.view(following.snapshot()).rows
    assert.equal(current.get(name).session, undefined)
    assert.deepEqual(current.get(name).scope, [])
    assert.deepEqual(current.get('BOT_KEY').scope, ['first'])
  }
  const reconciled = await source.maintain(source.snapshot())
  assert.equal(reconciled.journal.entries.length, 0)
  assert.equal(reader.view(reader.snapshot()).rows.get(name).session, undefined)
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

const importRoster = Buffer.from(JSON.stringify({ version: 1, revision: 0, rooms: {}, mainBotIds: ['first'],
  bots: { first: { id: 'first', name: 'Fixture', sessionId: 'first', role: 'Developer', lab: 'deepseek', instructions: '', createdAt: 1 } } }))

test('a staged import whose roster lost publication never promotes its secrets', async t => {
  const root = homes(t)
  const from = join(root, 'from')
  const destination = join(root, 'destination')
  fs.mkdirSync(from)
  fs.writeFileSync(join(from, 'state.json'), importRoster)
  const source = writable(from)
  await source.save(source.snapshot(), map([typed(canary())]))
  const sourceBytes = fs.readFileSync(join(from, STORE_FILE))
  const statePath = join(destination, 'state.json')
  const stage = join(destination, STORE_IMPORT)
  const link = fs.linkSync
  const crash = t.mock.method(fs, 'linkSync', (temp, target) => {
    if (target === statePath) throw Object.assign(new Error('fixture publication interrupted'), { code: 'EIO' })
    return link(temp, target)
  })
  const first = fakeContext()
  try {
    assert.throws(() => createRuntime(first, { home: destination, importHome: from, github: false }), /fixture publication interrupted/)
    assert.equal(fs.existsSync(statePath), false)
    assert.equal(fs.existsSync(join(stage, STORE_KEY)), true)
    assert.equal(fs.existsSync(join(destination, STORE_PENDING)), false)
  } finally { crash.mock.restore(); await first.dispose() }

  const otherRoster = Buffer.from(JSON.stringify({
    version: 2, revision: 0, autoStamp: 0, rooms: {}, mainBotIds: ['other'], capabilities: { items: {} },
    whaleStored: true, octopusStored: true, genieClayStored: true, claudeCodeMoved: true,
    bots: { other: { id: 'other', name: 'Other roster', sessionId: 'other', role: 'Developer', instructions: '', createdAt: 1, capabilities: [] } },
  }))
  fs.writeFileSync(statePath, otherRoster)
  const ctx = fakeContext({ services: { secretSources: {} } })
  const rt = createRuntime(ctx, { home: destination, github: false })
  t.after(() => { rt.dispose(); return ctx.dispose() })
  await rt.load()
  for (let attempt = 0; attempt < 100 && fs.existsSync(stage); attempt++) await delay(10)
  assert.deepEqual(fs.readFileSync(statePath), otherRoster)
  const store = writable(destination)
  assert.equal(store.view(store.snapshot()).rows.has(name), false)
  assert.equal(fs.existsSync(stage), false)
  assert.deepEqual(fs.readFileSync(join(from, STORE_FILE)), sourceBytes)
})

test('a staged import checks the destination connector key after verifying its secret stage', async t => {
  const root = fs.realpathSync(homes(t))
  const from = join(root, 'from')
  const destination = join(root, 'destination')
  fs.mkdirSync(from)
  fs.writeFileSync(join(from, 'state.json'), importRoster)
  const source = writable(from)
  await source.save(source.snapshot(), map([typed(canary())]))
  const key = randomBytes(32)
  fs.writeFileSync(join(from, 'connector-key'), key, { mode: 0o600 })
  const destinationKey = join(destination, 'connector-key')
  const complete = join(destination, STORE_IMPORT, 'complete.json')
  const open = fs.openSync
  let replaced = false
  const replacement = t.mock.method(fs, 'openSync', (path, ...args) => {
    if (!replaced && path === complete && fs.existsSync(destinationKey)) {
      replaced = true
      fs.writeFileSync(destinationKey, key.map(byte => byte ^ 0xff), { mode: 0o600 })
    }
    return open(path, ...args)
  })
  const ctx = fakeContext()
  let rt
  t.after(() => { rt?.dispose(); return ctx.dispose() })
  try {
    assert.throws(() => { rt = createRuntime(ctx, { home: destination, importHome: from, github: false }) }, /matching connector key/)
  } finally { replacement.mock.restore() }
  assert.equal(replaced, true)
  assert.equal(fs.existsSync(join(destination, 'state.json')), false)
})

test('a held update trial keeps the legacy secrets file until the update commits', async t => {
  const home = homes(t)
  const legacyPath = join(home, 'secrets.json')
  const value = canary()
  const legacy = Buffer.from(JSON.stringify({ version: 1, secrets: [
    { name: 'LEGACY_KEY', value, scope: [], createdAt: 1, updatedAt: 1 },
  ] }))
  fs.writeFileSync(join(home, 'state.json'), importRoster)
  fs.writeFileSync(legacyPath, legacy)
  const ctx = fakeContext({ services: { secretSources: {} } })
  const rt = createRuntime(ctx, { home, github: false })
  let proof = 'held'
  rt.stateWriteProof = () => proof
  t.after(() => { rt.dispose(); return ctx.dispose() })
  await rt.load()
  await rt.loadSecrets()
  await delay(200)
  assert.equal(fs.existsSync(legacyPath), true)
  assert.deepEqual(fs.readFileSync(legacyPath), legacy)
  assert.equal(fs.existsSync(join(home, STORE_FILE)), false)

  proof = 'steady'
  await rt.committedUpdate()
  for (let attempt = 0; attempt < 100 && fs.existsSync(legacyPath); attempt++) await delay(10)
  assert.equal(fs.existsSync(legacyPath), false)
  const store = writable(home)
  assert.equal(store.view(store.snapshot()).rows.get('LEGACY_KEY')?.value, value)
})

function holdStoreCleanup(t, home) {
  const prefix = `${join(home, STORE_FILE)}.`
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

test('a connection write that fails confirmation leaves an untrusted store', async t => {
  // On 822e40475 the credential read and additive save resolve, and the row remains visible.
  const home = homes(t)
  const store = writable(home)
  const provider = 'bitwarden-secrets'
  const account = 'fixture-account'
  await store.save(store.snapshot(), map([typed(canary())]))
  await store.writeConnection(store.snapshot(), provider, { account, value: { token: 'first-token-fixture' }, updatedAt: 1 })
  const path = join(home, STORE_FILE)
  const previous = fs.readFileSync(path)
  const publication = holdStoreCleanup(t, home)
  const writing = store.writeConnection(store.snapshot(), provider, { account, value: { token: 'second-token-fixture' }, updatedAt: 2 })
  try {
    assert.equal(await Promise.race([publication.cleaning, writing.then(() => false)]), true)
    fs.writeFileSync(path, previous)
    publication.allowCleanup()
    await assert.rejects(writing, /could not be read/)
    await assert.rejects(store.connection(store.snapshot(), provider), /could not be read/)
    assert.equal(store.view(store.snapshot()).rows.size, 0)
    await assert.rejects(store.save(store.snapshot(), map([typed(canary())])), /could not be read/)
    await store.writeConnection(store.snapshot(), provider, undefined)
    assert.equal(store.view(store.snapshot()).rows.size, 0)
    const stamp = storeStamp(path)
    await store.maintain(store.snapshot())
    assert.equal(storeStamp(path), stamp)
  } finally {
    publication.allowCleanup()
    await Promise.allSettled([writing])
    publication.restore()
  }
})

test('a store that cannot be read after a failed connection write is not trusted when it can be read again', async t => {
  // On b212a5c70 store.trusted(current) returns true once the file is readable again.
  const home = homes(t)
  const store = writable(home)
  const provider = 'bitwarden-secrets'
  const account = 'fixture-account'
  await store.save(store.snapshot(), map([typed(canary())]))
  await store.writeConnection(store.snapshot(), provider, { account, value: { token: 'first-token-fixture' }, updatedAt: 1 })
  const path = join(home, STORE_FILE)

  let unreadable = false
  const openSync = fs.openSync
  const openMock = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (unreadable && file === path) throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
    return openSync(file, ...args)
  })
  const publication = holdStoreCleanup(t, home)
  const writing = store.writeConnection(store.snapshot(), provider, { account, value: { token: 'second-token-fixture' }, updatedAt: 2 })
  try {
    assert.equal(await Promise.race([publication.cleaning, writing.then(() => false)]), true)
    unreadable = true
    publication.allowCleanup()
    await assert.rejects(writing, /could not be read/)
    unreadable = false

    const current = store.snapshot()
    assert.equal(current.valid, true)
    assert.equal(store.trusted(current), false)
    await assert.rejects(store.connection(current, provider), /could not be read/)
    assert.equal(store.view(current).rows.size, 0)
    await assert.rejects(store.save(current, map([typed(canary())])), /could not be read/)
    await store.writeConnection(store.snapshot(), provider, undefined)
    const signedOut = store.snapshot()
    assert.equal(signedOut.doc.connections?.[provider], undefined)
    assert.equal(store.trusted(signedOut), false)
  } finally {
    unreadable = false
    publication.allowCleanup()
    await Promise.allSettled([writing])
    publication.restore()
    openMock.mock.restore()
  }
})

test('a restrictive write and a successor\'s write do not lift the quarantine of an unconfirmed credential', async t => {
  // On 4d1b8f021 store.trusted(current) returns true after the successor's write.
  const home = homes(t)
  const store = writable(home)
  const provider = 'bitwarden-secrets'
  const account = 'fixture-account'
  await store.save(store.snapshot(), map([typed(canary()), typed(canary(), { name: 'SECOND_KEY' }), typed(canary(), { name: 'THIRD_KEY' })]))
  await store.writeConnection(store.snapshot(), provider, { account, value: { token: 'first-token-fixture' }, updatedAt: 1 })
  const path = join(home, STORE_FILE)

  let unreadable = false
  const openSync = fs.openSync
  const openMock = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (unreadable && file === path) throw Object.assign(new Error('fixture read failure'), { code: 'EIO' })
    return openSync(file, ...args)
  })
  const publication = holdStoreCleanup(t, home)
  const writing = store.writeConnection(store.snapshot(), provider, { account, value: { token: 'second-token-fixture' }, updatedAt: 2 })
  try {
    assert.equal(await Promise.race([publication.cleaning, writing.then(() => false)]), true)
    unreadable = true
    publication.allowCleanup()
    await assert.rejects(writing, /could not be read/)
    unreadable = false

    await store.remove(store.snapshot(), new Set(['SECOND_KEY']))
    const successor = writable(home)
    await successor.remove(successor.snapshot(), new Set(['THIRD_KEY']))

    const current = store.snapshot()
    assert.equal(store.trusted(current), false)
    await assert.rejects(store.connection(current, provider), /could not be read/)
  } finally {
    unreadable = false
    publication.allowCleanup()
    await Promise.allSettled([writing])
    publication.restore()
    openMock.mock.restore()
  }
})

async function heldLegacyUpdate(t) {
  const home = homes(t)
  const legacy = Buffer.from(JSON.stringify({ version: 1, secrets: [
    { name: 'LEGACY_KEY', value: canary(), scope: [], createdAt: 1, updatedAt: 1 },
  ] }))
  const roster = JSON.parse(importRoster)
  roster.bots['fixture-bot'] = { ...roster.bots.first, id: 'fixture-bot', sessionId: 'fixture-bot' }
  fs.writeFileSync(join(home, 'state.json'), JSON.stringify(roster))
  fs.writeFileSync(join(home, 'secrets.json'), legacy)
  const ctx = fakeContext({ services: { secretSources: {} } })
  const rt = createRuntime(ctx, { home, github: false })
  rt.stateWriteProof = () => 'held'
  t.after(() => { rt.dispose(); return ctx.dispose() })
  await rt.load()
  await rt.loadSecrets()
  await rt.deleteSecretIfUnchanged('ABSENT_KEY', '')
  assert.equal(fs.existsSync(join(home, STORE_FILE)), false)
  const row = () => rt.secretsView().find(row => row.name === 'LEGACY_KEY')
  const oldPurpose = row().purpose
  const update = () => rt.settingsSecretEndpoint('secret-update', {
    name: 'LEGACY_KEY', scope: ['fixture-bot'], purpose: 'Edited purpose', store: rt.secretStoreView(),
  })
  return { home, row, oldPurpose, update }
}

function holdStoreStaging(t, home) {
  const prefix = `${join(home, STORE_FILE)}.`
  const { promise: staging, resolve: startStaging } = Promise.withResolvers()
  const { promise: stagingAllowed, resolve: allowStaging } = Promise.withResolvers()
  const open = fsPromises.open
  let held = false
  const mock = t.mock.method(fsPromises, 'open', async (file, ...args) => {
    if (!held && typeof file === 'string' && file.startsWith(prefix) && file.endsWith('.tmp')) {
      held = true
      startStaging(true)
      await stagingAllowed
    }
    return open(file, ...args)
  })
  syncBuiltinESMExports()
  return {
    staging, allowStaging,
    restore() {
      mock.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

test('editing a legacy-only key changes what readers see only after the save is confirmed', async t => {
  // On 822e40475 the scope and purpose already show the edit while staging is held.
  const { home, row, oldPurpose, update } = await heldLegacyUpdate(t)
  const publication = holdStoreStaging(t, home)
  const editing = update()
  try {
    assert.equal(await Promise.race([publication.staging, editing.then(() => false)]), true)
    assert.deepEqual(row().scope, [])
    assert.equal(row().purpose, oldPurpose)
    publication.allowStaging()
    await editing
    assert.deepEqual(row().scope, ['fixture-bot'])
    assert.equal(row().purpose, 'Edited purpose')
  } finally {
    publication.allowStaging()
    await Promise.allSettled([editing])
    publication.restore()
  }
})

test('editing a legacy-only key keeps its old scope and purpose when the store rename fails', async t => {
  // On 822e40475 the scope and purpose still show the rejected edit.
  const { home, row, oldPurpose, update } = await heldLegacyUpdate(t)
  const target = join(home, STORE_FILE)
  const rename = fs.renameSync
  let failed = false
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && to === target && from.startsWith(`${target}.`) && from.endsWith('.tmp')) {
      failed = true
      throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' })
    }
    return rename(from, to)
  })
  try {
    await assert.rejects(update())
    assert.equal(failed, true)
    assert.deepEqual(row().scope, [])
    assert.equal(row().purpose, oldPurpose)
  } finally {
    mock.mock.restore()
  }
})

test('an import deferred until the update commits promotes its staged secrets without a restart', async t => {
  const root = homes(t)
  const from = join(root, 'from')
  const destination = join(root, 'destination')
  fs.mkdirSync(from)
  fs.writeFileSync(join(from, 'state.json'), importRoster)
  const source = writable(from)
  const value = canary()
  await source.save(source.snapshot(), map([typed(value)]))
  const originalRun = process.env.AUTOMAGIK_SUPERVISOR_RUN
  const restoreRun = () => {
    if (originalRun === undefined) delete process.env.AUTOMAGIK_SUPERVISOR_RUN
    else process.env.AUTOMAGIK_SUPERVISOR_RUN = originalRun
  }
  t.after(restoreRun)
  process.env.AUTOMAGIK_SUPERVISOR_RUN = 'fixture-run'
  const ctx = fakeContext({ services: { secretSources: {} } })
  let rt
  try { rt = createRuntime(ctx, { home: destination, importHome: from, github: false }) }
  finally { restoreRun() }
  let proof = 'held'
  rt.stateWriteProof = () => proof
  t.after(() => { rt.dispose(); return ctx.dispose() })
  await rt.load()
  // Let startup maintenance observe the empty destination before committing.
  await delay(0)
  const statePath = join(destination, 'state.json')
  const stage = join(destination, STORE_IMPORT)
  assert.equal(fs.existsSync(statePath), false)
  assert.equal(fs.existsSync(join(destination, STORE_FILE)), false)

  proof = 'steady'
  await rt.committedUpdate()
  for (let attempt = 0; attempt < 100 && fs.existsSync(stage); attempt++) await delay(10)
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.deepEqual(saved.mainBotIds, ['first'])
  assert.equal(saved.bots.first?.name, 'Fixture')
  assert.equal(fs.existsSync(stage), false)
  const store = writable(destination)
  assert.equal(store.view(store.snapshot()).rows.get(name)?.value, value)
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
  assert.equal(warm.view(warm.snapshot()).rows.get(name).session, sessionId)
  assert.deepEqual(warm.view(warm.snapshot()).rows.get('BOT_KEY').scope, ['first', 'second'])
  service.silent = true
  const revoked = await writer.restrict(initial, [
    { name, rowId: initial.doc.items[name].rowId, keyId: initial.doc.keyId, kind: 'session', session: sessionId },
    { name: 'BOT_KEY', rowId: initial.doc.items.BOT_KEY.rowId, keyId: initial.doc.keyId, kind: 'scope', scope: ['first'] },
  ])
  assert.equal(revoked.storeStamp === initial.storeStamp && revoked.keyStamp === initial.keyStamp, true)
  const narrowed = warm.view(warm.snapshot()).rows
  assert.equal(narrowed.get(name).session, undefined)
  assert.deepEqual(narrowed.get('BOT_KEY').scope, ['first'])
  const restarted = reader()
  await restarted.acquire(restarted.snapshot())
  assert.equal(restarted.view(restarted.snapshot()).rows.size, 0)
  service.silent = false
  await restarted.acquire(restarted.snapshot(), { force: true })
  assert.equal(restarted.view(restarted.snapshot()).rows.get(name).session, undefined)
  const reconciled = await writer.maintain(writer.snapshot())
  assert.equal(reconciled.journal.entries.length, 0)
  assert.equal(writer.view(reconciled).rows.get(name).session, undefined)
  assert.deepEqual(writer.view(reconciled).rows.get('BOT_KEY').scope, ['first'])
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
  assert.equal(store.view(snapshot).rows.get(name).value === value, true)
  assert.deepEqual(store.view(snapshot).rows.get(name).scope, ['first'])
  assert.equal(fs.readFileSync(join(home, STORE_FILE), 'utf8').includes(credential), false)
})

test('a connection written over an empty store whose key deletion failed starts a new store only after the old key is gone', async t => {
  const home = homes(t)
  const fake = fakeKeys()
  const store = createSecretStore(home, { canWrite() {}, service: () => fake.service })
  const connection = 'bitwarden-secrets'
  const account = 'bws:https://api.bitwarden.com#' + randomUUID() + '#1234567890abcdef'
  const record = token => ({ account, value: { token, server: 'us' }, updatedAt: 1 })
  let snapshot = await store.writeConnection(store.snapshot(), connection, record(canary()))
  assert.equal(snapshot.doc.keyStore, 'keychain')
  const oldKey = snapshot.doc.keyId

  fake.service.silent = true
  snapshot = await store.writeConnection(snapshot, connection, undefined)
  assert.equal(snapshot.doc.keyDelete, 'pending')
  assert.equal(fake.keys.has(oldKey), true)
  const bytes = fs.readFileSync(join(home, STORE_FILE))
  await assert.rejects(store.writeConnection(snapshot, connection, record(canary())), /Unlock the system keychain and try again\./)
  assert.equal(fs.readFileSync(join(home, STORE_FILE)).equals(bytes), true)

  fake.service.silent = false
  const token = canary()
  const next = await store.writeConnection(store.snapshot(), connection, record(token))
  assert.equal(fake.keys.has(oldKey), false)
  assert.notEqual(next.doc.keyId, oldKey)
  assert.equal(next.doc.keyDelete, undefined)
  assert.equal((await store.connection(next, connection)).value.token === token, true)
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
  assert.deepEqual(rows.get(name).scope, [])
  assert.deepEqual(copied.map(row => digest(rows.get(row.name).value)), copied.map(row => digest(row.value)))
  assert.equal(fs.readFileSync(join(from, STORE_FILE)).equals(sourceBytes), true)
})

test('an import deferred by a held start promotes its staged secrets on the next refresh', async t => {
  const root = homes(t)
  const from = join(root, 'from')
  const destination = join(root, 'destination')
  fs.mkdirSync(from)
  fs.writeFileSync(join(from, 'state.json'), importRoster)
  const source = writable(from)
  const value = canary()
  await source.save(source.snapshot(), map([typed(value)]))
  const originalRun = process.env.AUTOMAGIK_SUPERVISOR_RUN
  const restoreRun = () => {
    if (originalRun === undefined) delete process.env.AUTOMAGIK_SUPERVISOR_RUN
    else process.env.AUTOMAGIK_SUPERVISOR_RUN = originalRun
  }
  t.after(restoreRun)
  process.env.AUTOMAGIK_SUPERVISOR_RUN = 'fixture-run'
  const ctx = fakeContext({ services: { secretSources: {} } })
  let rt
  try { rt = createRuntime(ctx, { home: destination, importHome: from, github: false }) }
  finally { restoreRun() }
  let proof = 'held'
  rt.stateWriteProof = () => proof
  t.after(() => { rt.dispose(); return ctx.dispose() })
  await rt.load()
  // Let startup maintenance observe the empty destination before committing.
  await delay(0)
  const statePath = join(destination, 'state.json')
  const stage = join(destination, STORE_IMPORT)
  assert.equal(fs.existsSync(statePath), false)
  assert.equal(fs.existsSync(join(destination, STORE_FILE)), false)

  proof = 'steady'
  await rt.refresh()
  for (let attempt = 0; attempt < 100 && fs.existsSync(stage); attempt++) await delay(10)
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.deepEqual(saved.mainBotIds, ['first'])
  assert.equal(saved.bots.first?.name, 'Fixture')
  assert.equal(fs.existsSync(stage), false)
  const store = writable(destination)
  assert.equal(store.view(store.snapshot()).rows.get(name)?.value, value)
})

const unsupportedId = 'acme-vault'
const fixtureAccount = 'op1:' + 'a'.repeat(32)
const smAccount = 'bws:https://api.bitwarden.com#00000000-0000-0000-0000-000000000001#1234567890abcdef'
const fixtureItem = 'a'.repeat(26) + '/' + 'b'.repeat(26)
const fixtureConnectionAad = (doc, entry) => Buffer.from(JSON.stringify([
  2, 'connection', doc.keyId, entry.provider, entry.account, entry.updatedAt,
]))

function sealFixtureValue(value, aad, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const text = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), text: text.toString('base64') }
}

function fixtureRowAad(doc, { name, rowId, source, item, field, scope, session, purpose, requestedBy, createdAt, updatedAt, importedAt, owner }) {
  const origin = doc.sources[source]
  const parts = [1, doc.keyId, doc.importAttempt, rowId, name, source, origin?.provider, origin?.connection,
    item, field, scope, session, purpose, requestedBy, createdAt, updatedAt, importedAt]
  if (owner !== undefined) parts.push(owner)
  return Buffer.from(JSON.stringify(parts))
}

function writeFixtureJSON(home, file, value) {
  fs.writeFileSync(join(home, file), JSON.stringify(value), { mode: 0o600 })
}

// Write independently of the reader so the fixture also reaches the baseline validators.
function unsupportedFixture(home, { credentials = true, twoCopies = false, sourceProvider = unsupportedId,
  connection = fixtureAccount, item = fixtureItem, field = 'password' } = {}) {
  const key = randomBytes(32)
  const source = { provider: sourceProvider, connection, updatedAt: 20 }
  const sourceId = createHash('sha256').update(JSON.stringify({ provider: sourceProvider, connection }), 'utf8').digest('hex')
  const doc = { version: 1, rev: 1, keyId: randomBytes(16).toString('hex'), keyStore: 'file', sources: { [sourceId]: source }, items: {} }
  const typedRow = typed('alpha-' + canary(), { name: 'K', owner: 'person', rowId: randomBytes(16).toString('hex') })
  const copy = typed('copy-' + canary(), { name: 'C', source: sourceId, item, field, owner: 'person',
    createdAt: 10, updatedAt: 20, importedAt: 10, rowId: randomBytes(16).toString('hex') })
  const rows = [typedRow, copy]
  if (twoCopies) rows.push({ ...copy, name: 'SECOND_COPY', value: 'copy-' + canary(), rowId: randomBytes(16).toString('hex') })
  for (const row of rows) {
    const { name, value, ...metadata } = row
    doc.items[name] = { ...metadata, value: sealFixtureValue(value, fixtureRowAad(doc, row), key) }
  }
  let record, signout
  if (credentials) {
    record = { provider: unsupportedId, account: connection, updatedAt: 1, value: { token: ['ops', 'synthetic', canary()].join('_') } }
    doc.connections = { [unsupportedId]: { ...record, value: sealFixtureValue(JSON.stringify(record.value), fixtureConnectionAad(doc, record), key) } }
    signout = { label: connection, expect: null, pending: false }
    writeFixtureJSON(home, STORE_PENDING, { version: 1, rev: 1, entries: [], signout: { [unsupportedId]: signout } })
  }
  fs.writeFileSync(join(home, STORE_KEY), key, { mode: 0o600 })
  writeFixtureJSON(home, STORE_FILE, doc)
  return { home, doc, sourceId, typedRow, copy, secondCopy: rows[2], record, signout }
}

async function runtimeForUnsupportedFixture(t, home, vault = { providers: [unsupportedId] }) {
  fs.writeFileSync(join(home, 'state.json'), importRoster)
  const ctx = fakeContext({ services: { secretSources: vault } })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const close = () => { rt.dispose(); return ctx.dispose() }
  t.after(close)
  await rt.load()
  await rt.loadSecrets()
  return { ctx, rt, close }
}

async function callCopyEndpoint(rt, endpoint, body) {
  const secret = randomBytes(32).toString('hex')
  const previous = process.env.AUTOMAGIK_WINDOW_DIGEST
  let proof
  try {
    process.env.AUTOMAGIK_WINDOW_DIGEST = createHash('sha256').update(secret, 'ascii').digest('hex')
    proof = windowProof(new Request('http://localhost/api/omni-ui', { headers: { 'x-automagik-window': secret } }))
  } finally {
    if (previous === undefined) delete process.env.AUTOMAGIK_WINDOW_DIGEST
    else process.env.AUTOMAGIK_WINDOW_DIGEST = previous
  }
  assert.ok(proof, 'the request supplies a verified desktop window')
  try {
    return await rt.extended.endpointOf(endpoint).fn({ ...body, store: rt.secretStoreView() }, undefined, proof)
  } finally { revokeWindowProof(proof) }
}

function assertFixtureCopy(actual, expected) {
  assert.ok(actual)
  const { value, ...metadata } = actual
  const { value: expectedValue, ...expectedMetadata } = expected
  assert.deepEqual(metadata, expectedMetadata)
  assert.equal(value === expectedValue, true, 'the copy retains its saved value')
}

// The public connection reader deliberately refuses this provider. Authenticate the
// ciphertext independently to verify what the rewrite actually preserved.
function assertFixtureConnection(doc, key, expected) {
  const { value, ...metadata } = doc.connections[unsupportedId]
  const { value: expectedValue, ...expectedMetadata } = expected
  assert.deepEqual(metadata, expectedMetadata)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64'))
  decipher.setAAD(fixtureConnectionAad(doc, metadata))
  decipher.setAuthTag(Buffer.from(value.tag, 'base64'))
  const opened = Buffer.concat([decipher.update(Buffer.from(value.text, 'base64')), decipher.final()]).toString('utf8')
  assert.equal(opened === JSON.stringify(expectedValue), true, 'the sealed credential survives intact')
}

function assertUnsupportedFixturePreserved(store, base, fixture, key = fs.readFileSync(join(fixture.home, STORE_KEY))) {
  assert.equal(base.valid, true)
  assertFixtureCopy(store.view(base).rows.get('C'), fixture.copy)
  assertFixtureConnection(base.doc, key, fixture.record)
  const signout = JSON.stringify({ [unsupportedId]: fixture.signout })
  assert.equal(fs.readFileSync(join(fixture.home, STORE_PENDING), 'utf8').includes('"signout":' + signout), true)
}

test('T1 reads the typed key, masks the unsupported copy and refuses it even with a grant', async t => {
  const home = homes(t)
  const fixture = unsupportedFixture(home)
  const { ctx, rt } = await runtimeForUnsupportedFixture(t, home)
  assert.equal(writable(home).snapshot().valid, true)
  assert.equal(rt.secretValue('K') === fixture.typedRow.value, true)
  assert.equal(rt.secretValue('C'), undefined)
  assert.equal(rt.capabilitySecretAvailable('C'), false)
  assert.deepEqual(rt.secretsView().filter(row => row.name === 'C').map(({ name, unavailable, importedFrom }) => (
    { name, unavailable, importedFrom }
  )), [{ name: 'C', unavailable: true, importedFrom: fixture.sourceId }])
  assert.deepEqual(rt.secretStoreView().sources, [{ id: fixture.sourceId, provider: unsupportedId, updatedAt: 20, count: 1 }])
  assert.equal(copySourceId(fixture.doc.sources[fixture.sourceId]), fixture.sourceId)

  const agent = await verifiedSecretInput(rt)('first', 'Please use K and C.')
  const grants = await rt.humanSecretAdmission.grantsFor('first')
  assert.equal(grants.has('K'), true)
  assert.equal(grants.has('C'), true)
  let deliveries = 0
  ctx.tools.execute = async () => {
    deliveries++
    return { results: [{ result: { content: [{ type: 'text', text: 'fixture shell' }] } }] }
  }
  const use = rt.teamTools.find(tool => tool.name === 'use_secret')
  assert.equal(await use.execute({ name: 'K' }, { agent }), 'Use it as $DSH_SECRET_K.')
  assert.equal(await use.execute({ name: 'K', command: 'echo "$DSH_SECRET_K"' }, { agent }), 'fixture shell')
  assert.equal(deliveries, 1, 'the typed control reaches shell dispatch')
  deliveries = 0
  assert.equal(await use.execute({ name: 'C', command: 'echo "$DSH_SECRET_C"' }, { agent }), 'There is no key named C.')
  assert.equal(deliveries, 0, 'the unsupported copy never reaches shell dispatch')
  assert.equal(rt.secretHeldReason('C'), 'C is unavailable. Check Settings › Secrets.')
  assert.equal(rt.redactSecrets(fixture.copy.value) === '[secret:C]', true)
})

test('Q-05b an unsupported credential reads as absent without exposing the token', async t => {
  const home = homes(t)
  const { record } = unsupportedFixture(home)
  const store = writable(home)
  const base = store.snapshot()
  const [answer] = await Promise.allSettled([store.connection(base, unsupportedId)])
  assert.equal(inspect(answer, { showHidden: true, depth: null }).includes(record.value.token), false)
  assert.equal(answer.status, 'fulfilled')
  assert.equal(answer.value === undefined, true)
  assert.equal(await store.connection(base, 'bitwarden'), undefined)
})

test('Q-05b a known credential read skips a damaged unsupported credential', async t => {
  const home = homes(t)
  const { doc } = unsupportedFixture(home)
  const key = fs.readFileSync(join(home, STORE_KEY))
  const known = { provider: 'bitwarden-secrets', account: smAccount, updatedAt: 1, value: { token: canary(), server: 'us' } }
  doc.connections[known.provider] = { ...known, value: sealFixtureValue(JSON.stringify(known.value), fixtureConnectionAad(doc, known), key) }
  doc.connections[unsupportedId].value.tag = ''
  writeFixtureJSON(home, STORE_FILE, doc)
  const store = writable(home)
  const base = store.snapshot()
  assert.equal(base.valid, true)
  assert.equal(await store.connection(base, unsupportedId), undefined)
  const result = await store.connection(base, known.provider)
  assert.deepEqual(result, known)

  doc.connections.bitwarden = { provider: 'bitwarden', account: 'fixture-account', updatedAt: 1, value: { tag: '' } }
  writeFixtureJSON(home, STORE_FILE, doc)
  await assert.rejects(store.connection(store.snapshot(), known.provider), /The encrypted secrets could not be read/)
})

async function exerciseUnsupportedStoreWrites(t) {
  const home = homes(t)
  const fixture = unsupportedFixture(home)
  const store = writable(home)
  const { rt, close } = await runtimeForUnsupportedFixture(t, home)
  const mutate = (endpoint, body) => rt.settingsSecretEndpoint(endpoint, { ...body, store: rt.secretStoreView() })
  const newValue = canary()
  try {
    await mutate('secret-set', { name: 'NEW_KEY', value: newValue })
    assert.equal(rt.secretValue('NEW_KEY') === newValue, true)
    assertUnsupportedFixturePreserved(store, store.snapshot(), fixture)

    await mutate('secret-update', { name: 'K', purpose: 'Edited typed key' })
    assert.equal(store.view(store.snapshot()).rows.get('K').purpose, 'Edited typed key')
    assertUnsupportedFixturePreserved(store, store.snapshot(), fixture)

    await mutate('secret-delete', { name: 'K' })
    assert.equal(store.view(store.snapshot()).rows.has('K'), false)
    assertUnsupportedFixturePreserved(store, store.snapshot(), fixture)
  } finally { await close() }

  const base = store.snapshot()
  const restricted = await store.restrict(base, [
    { kind: 'scope', name: 'NEW_KEY', rowId: base.doc.items.NEW_KEY.rowId, keyId: base.doc.keyId, scope: ['first'] },
  ])
  assert.deepEqual(store.view(restricted).rows.get('NEW_KEY').scope, ['first'])
  assert.equal(restricted.journal.entries.length, 1)
  assertUnsupportedFixturePreserved(store, restricted, fixture)
  const reconciled = await store.reconcile(restricted)
  assert.equal(reconciled.journal.entries.length, 0)
  assert.deepEqual(store.view(reconciled).rows.get('NEW_KEY').scope, ['first'])
  assertUnsupportedFixturePreserved(store, reconciled, fixture)
  return { fixture, newValue }
}

test('T2 typed Settings writes and restriction reconciliation preserve unsupported entries', async t => {
  await exerciseUnsupportedStoreWrites(t)
})

test('T3 a new reader opens unsupported entries preserved by the T2 writes', async t => {
  const { fixture, newValue } = await exerciseUnsupportedStoreWrites(t)
  const reader = readOnly(fixture.home)
  const base = reader.snapshot()
  assertUnsupportedFixturePreserved(reader, base, fixture)
  assert.equal(reader.view(base).rows.get('NEW_KEY').value === newValue, true)
})

test('T4 file-to-keychain promotion reseals unsupported entries and retires the file key', async t => {
  const home = homes(t)
  const fixture = unsupportedFixture(home)
  const { keys, service } = fakeKeys()
  const writer = createSecretStore(home, { canWrite() {}, service: () => service })
  const base = writer.snapshot()
  const promoted = await writer.save(base, writer.view(base).rows, { promote: true })
  assert.equal(promoted.doc.keyStore, 'keychain')
  assert.notEqual(promoted.doc.keyId, base.doc.keyId)
  assert.equal(fs.existsSync(join(home, STORE_KEY)), false)
  assertUnsupportedFixturePreserved(writer, promoted, fixture, keys.get(promoted.doc.keyId))
  assert.equal(writer.view(promoted).rows.get('K').value === fixture.typedRow.value, true)
})

test('T5 published team import recovers its copies without importing provider credentials', async t => {
  const source = homes(t)
  const destination = homes(t)
  const fixture = unsupportedFixture(source)
  fs.writeFileSync(join(source, 'state.json'), importRoster)
  const stage = prepareSecretStoreImport(destination, source, importRoster)
  assert.equal(stage.staged, true)
  stage.check()
  const stageDir = join(destination, STORE_IMPORT)
  const { attempt } = JSON.parse(fs.readFileSync(join(stageDir, 'owner.json'), 'utf8'))
  publishHostFile(join(destination, 'state.json'), importRoster)
  stage.published()
  const importer = writable(destination)
  const recovered = await importer.maintain(importer.snapshot())
  assert.equal(recovered.valid, true)
  assert.equal(recovered.doc.importAttempt, attempt)
  assert.notEqual(recovered.doc.keyId, fixture.doc.keyId)
  assert.notDeepEqual(recovered.doc.items.C.value, fixture.doc.items.C.value)
  assertFixtureCopy(importer.view(recovered).rows.get('C'), fixture.copy)
  assert.equal(importer.view(recovered).rows.get('K').value === fixture.typedRow.value, true)
  assert.equal(recovered.doc.connections, undefined)
  assert.equal(recovered.journal.signout, undefined)
  assert.equal(fs.existsSync(stageDir), false)
})

test('T6 removing the unsupported source in Settings preserves the typed key', async t => {
  const home = homes(t)
  const fixture = unsupportedFixture(home)
  const { rt } = await runtimeForUnsupportedFixture(t, home)
  assert.deepEqual(await callCopyEndpoint(rt, 'secret-import-remove', { sourceId: fixture.sourceId }), { removed: 1 })
  assert.deepEqual(rt.secretStoreView().sources, [])
  assert.equal(rt.secretsView().some(row => row.name === 'C'), false)
  assert.equal(rt.secretValue('K') === fixture.typedRow.value, true)
  const writer = writable(home)
  assert.equal(writer.snapshot().valid, true)
  assertFixtureConnection(writer.snapshot().doc, fs.readFileSync(join(home, STORE_KEY)), fixture.record)
  assert.deepEqual(writer.snapshot().journal.signout[unsupportedId], fixture.signout)
})

function assertDamagedCopy(home) {
  const store = writable(home)
  const base = store.snapshot()
  assert.equal(base.valid, true, 'only the copy is damaged')
  const { rows, unavailable } = store.view(base)
  assert.deepEqual([...rows.keys()], ['K'])
  assert.deepEqual([...unavailable], ['C'])
  return assert.rejects(store.save(base, rows), /The encrypted secrets could not be read/)
}

test('T7(i) tampered unsupported ciphertext remains damaged', async t => {
  const home = homes(t)
  const { doc } = unsupportedFixture(home)
  doc.items.C.value.tag = ''
  writeFixtureJSON(home, STORE_FILE, doc)
  await assertDamagedCopy(home)
})

test('S1-09 an authenticated array source reference leaves the copy damaged', async t => {
  const home = homes(t)
  const { doc, copy, sourceId } = unsupportedFixture(home)
  const row = { ...copy, source: [sourceId] }
  const key = fs.readFileSync(join(home, STORE_KEY))
  doc.items.C.source = row.source
  doc.items.C.value = sealFixtureValue(row.value, fixtureRowAad(doc, row), key)
  writeFixtureJSON(home, STORE_FILE, doc)
  await assertDamagedCopy(home)
})

test('S1-09 an array digest invalidates the sign-out journal', t => {
  const home = homes(t)
  const { signout } = unsupportedFixture(home)
  const store = readOnly(home)
  const digest = 'a'.repeat(64)
  const writeExpect = expect => writeFixtureJSON(home, STORE_PENDING, {
    version: 1, rev: 1, entries: [], signout: { [unsupportedId]: { ...signout, expect } },
  })
  writeExpect(digest)
  assert.equal(store.snapshot().valid, true)
  writeExpect([digest])
  assert.equal(store.snapshot().valid, false)
})

test('S1-10 a stored source hash must match the provider and connection', t => {
  const home = homes(t)
  const { doc, sourceId } = unsupportedFixture(home)
  const store = readOnly(home)
  assert.equal(store.snapshot().valid, true)
  doc.sources[sourceId].connection += '-different'
  writeFixtureJSON(home, STORE_FILE, doc)
  assert.equal(store.snapshot().valid, false)
})

test('T7(i) authentic unsupported rows still require bounded item and field strings', async t => {
  for (const fields of [{ item: '' }, { item: 1 }, { item: 'a'.repeat(513) }, { field: '' }, { field: null }, { field: 'a'.repeat(513) }]) {
    const home = homes(t)
    unsupportedFixture(home, fields)
    await assertDamagedCopy(home)
  }
  const home = homes(t)
  const { copy } = unsupportedFixture(home, { item: 'a'.repeat(512), field: 'b'.repeat(512) })
  const store = writable(home)
  assertFixtureCopy(store.view(store.snapshot()).rows.get('C'), copy)
})

test('T7(ii) a Secrets Manager copy with a non-GUID item remains damaged', async t => {
  const home = homes(t)
  unsupportedFixture(home, { credentials: false, sourceProvider: 'bitwarden-secrets', connection: smAccount, field: 'value' })
  await assertDamagedCopy(home)
})

test('T7(iii) invalid provider IDs, including a source with a matching null-provider hash, invalidate the store', t => {
  for (const provider of ['Bad_Id', '', null]) {
    const home = homes(t)
    unsupportedFixture(home, { credentials: false, sourceProvider: provider })
    assert.equal(writable(home).snapshot().valid, false)
  }
  for (const file of [STORE_FILE, STORE_PENDING]) {
    const home = homes(t)
    unsupportedFixture(home, { sourceProvider: 'bitwarden-secrets', connection: smAccount, item: randomUUID(), field: 'value' })
    const doc = JSON.parse(fs.readFileSync(join(home, STORE_FILE), 'utf8'))
    const journal = JSON.parse(fs.readFileSync(join(home, STORE_PENDING), 'utf8'))
    if (file === STORE_FILE) {
      doc.connections = { Bad_Id: { ...doc.connections[unsupportedId], provider: 'Bad_Id' } }
      delete journal.signout
    } else {
      delete doc.connections
      journal.signout = { Bad_Id: journal.signout[unsupportedId] }
    }
    writeFixtureJSON(home, STORE_FILE, doc)
    writeFixtureJSON(home, STORE_PENDING, journal)
    assert.equal(writable(home).snapshot().valid, false)
  }
})

test('T7(iv) writeConnection still refuses an unsupported provider', async t => {
  const home = homes(t)
  const { record } = unsupportedFixture(home)
  const empty = writable(homes(t))
  const { provider, ...entry } = record
  await assert.rejects(empty.writeConnection(empty.snapshot(), provider, entry), /The encrypted secrets could not be read/)
})

test('T8 frozen reader matches the released Git blob after restoring its three imports', () => {
  const imports = new Set(['connectors/credential-key.js', 'files.js', 'refusal.js'])
  const fixture = fs.readFileSync(new URL('./fixtures/secret-store-v3.180.js', import.meta.url), 'utf8')
  const restored = Buffer.from(fixture.replaceAll(/^import .* from '\.\.\/\.\.\/src\/host\/([^']+)'$/gm, (line, path) => {
    assert.equal(imports.delete(path), true)
    return line.replace('../../src/host/', './')
  }))
  assert.equal(imports.size, 0)
  assert.equal(createHash('sha1').update('blob ' + restored.length + '\0').update(restored).digest('hex'),
    'bb9e25a2c4d3f7468c20c811e01002a94310d2ae')
})

test('T8(a) the released reader rejects a store holding unsupported entries', t => {
  const home = homes(t)
  unsupportedFixture(home)
  assert.equal(createV3180Store(home, { service: () => undefined }).snapshot().valid, false)
})

function assertV3180TypedKey({ home, typedRow }) {
  const old = createV3180Store(home, { service: () => undefined })
  const base = old.snapshot()
  assert.equal(base.valid, true)
  assert.deepEqual(Object.keys(base.doc.sources), [])
  const { rows, unavailable } = old.view(base)
  assert.deepEqual([...rows.keys()], ['K'])
  assert.equal(unavailable.size, 0)
  assert.equal(rows.get('K').value === typedRow.value, true)
}

test('T8(b1) source-level removal leaves the remaining typed key readable on v3.180', async t => {
  const home = homes(t)
  const fixture = unsupportedFixture(home, { credentials: false })
  const { rt } = await runtimeForUnsupportedFixture(t, home)
  assert.deepEqual(await callCopyEndpoint(rt, 'secret-import-remove', { sourceId: fixture.sourceId }), { removed: 1 })
  assertV3180TypedKey(fixture)
})

test('T8(b2) deleting the last unsupported copy by its row leaves the typed key readable on v3.180', async t => {
  const home = homes(t)
  const fixture = unsupportedFixture(home, { credentials: false })
  const { rt } = await runtimeForUnsupportedFixture(t, home)
  assert.equal(await rt.settingsSecretEndpoint('secret-delete', { name: 'C', store: rt.secretStoreView() }), true)
  assertV3180TypedKey(fixture)
})

const onepasswordService = 'onepassword-service'

async function saveOnePassword(t, { fields = ['password'], connection = fixtureAccount, item = fixtureItem } = {}) {
  const home = homes(t)
  const store = writable(home)
  const source = { provider: onepasswordService, connection, updatedAt: 20 }
  const sourceId = copySourceId(source)
  const typedRow = typed(canary(), { name: 'K' })
  const copies = fields.map((field, index) => typed(canary(), {
    name: index === 0 ? 'C' : 'SECOND_COPY', source: sourceId, item, field, importedAt: 10,
  }))
  const base = await store.save(store.snapshot(), map([typedRow, ...copies]), { sources: { [sourceId]: source } })
  return { home, store, sourceId, typedRow, copies, base }
}

async function writeOnePasswordConnection(store, base) {
  const token = ['ops', 'synthetic', canary()].join('_')
  const account = 'op1:' + createHash('sha256').update(token).digest('hex').slice(0, 32)
  const record = { account, updatedAt: 1, value: { token } }
  const next = await store.writeConnection(base, onepasswordService, record)
  return { next, record }
}

test('1Password opens both supported copy fields and reads its encrypted connection', async t => {
  const { store, base, copies, home } = await saveOnePassword(t, { fields: ['password', 'credential'] })
  const { record } = await writeOnePasswordConnection(store, base)
  const reader = writable(home)
  const current = reader.snapshot()
  assert.deepEqual(await reader.connection(current, onepasswordService), { provider: onepasswordService, ...record })
  for (const copy of copies) {
    const row = reader.view(current).rows.get(copy.name)
    assert.equal(row.item, fixtureItem)
    assert.equal(row.field, copy.field)
    assert.equal(row.value === copy.value, true)
  }
})

for (const [name, options] of [
  ['an unsupported field', { fields: ['notes'] }],
  ['an item without a vault id', { item: 'a'.repeat(26) }],
  ['a short account id', { connection: 'op1:' + 'a'.repeat(31) }],
]) {
  test(`1Password refuses to save a copy with ${name}`, async t => {
    await assert.rejects(saveOnePassword(t, options), /The encrypted secrets could not be read/)
  })
}

for (const removal of ['source', 'copy']) {
  test(`1Password connection removal and ${removal} deletion leave K readable on v3.180`, async t => {
    const fixture = await saveOnePassword(t)
    const { home, store, base, sourceId } = fixture
    const { next } = await writeOnePasswordConnection(store, base)
    await store.writeConnection(next, onepasswordService, undefined)
    const { rt } = await runtimeForUnsupportedFixture(t, home, { providers: [onepasswordService] })
    if (removal === 'source') {
      assert.deepEqual(await callCopyEndpoint(rt, 'secret-import-remove', { sourceId }), { removed: 1 })
    } else {
      assert.equal(await rt.settingsSecretEndpoint('secret-delete', { name: 'C', store: rt.secretStoreView() }), true)
    }
    assert.equal(store.snapshot().doc.sources[sourceId], undefined)
    assertV3180TypedKey(fixture)
  })
}

test('1Password published team import recovers copies through maintain without importing credentials', async t => {
  const { home, store, base, copies, typedRow } = await saveOnePassword(t)
  await writeOnePasswordConnection(store, base)
  const destination = homes(t)
  fs.writeFileSync(join(home, 'state.json'), importRoster)
  const stage = prepareSecretStoreImport(destination, home, importRoster)
  assert.equal(stage.staged, true)
  stage.check()
  publishHostFile(join(destination, 'state.json'), importRoster)
  stage.published()
  const importer = writable(destination)
  const recovered = await importer.maintain(importer.snapshot())
  assert.equal(recovered.valid, true)
  assert.equal(await importer.connection(recovered, onepasswordService), undefined)
  assert.equal(recovered.doc.connections, undefined)
  assert.equal(recovered.journal.signout, undefined)
  assert.equal(fs.existsSync(join(destination, STORE_IMPORT)), false)
  const rows = importer.view(recovered).rows
  assert.equal(rows.get('C').value === copies[0].value, true)
  assert.equal(rows.get('C').field, 'password')
  assert.equal(rows.get('K').value === typedRow.value, true)
})

test('S1-05 replay of an interrupted last-copy deletion leaves K readable on v3.180', async t => {
  const home = homes(t)
  const fixture = unsupportedFixture(home, { credentials: false })
  const legacyPath = join(home, 'secrets.json')
  writeFixtureJSON(home, 'secrets.json', { version: 1, secrets: [{ name: 'C', value: canary(), scope: [] }] })
  const { rt, close } = await runtimeForUnsupportedFixture(t, home)
  assert.deepEqual(rt.secretStoreView().conflicts, ['C'])

  const store = readOnly(home)
  const before = store.snapshot()
  const rename = fs.renameSync
  const target = join(home, STORE_FILE)
  const interrupted = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target) throw Object.assign(new Error('fixture store replacement interrupted'), { code: 'EIO' })
    return rename(from, to)
  })
  try {
    await assert.rejects(rt.settingsSecretEndpoint('secret-delete', { name: 'C', store: rt.secretStoreView() }), /Not saved/)
    const pending = store.snapshot()
    assert.equal(pending.storeStamp, before.storeStamp)
    assert.deepEqual(pending.journal.entries.map(({ kind, name, rowId, keyId }) => ({ kind, name, rowId, keyId })), [
      { kind: 'legacy-delete', name: 'C', rowId: fixture.copy.rowId, keyId: fixture.doc.keyId },
    ])
    assert.equal(fs.existsSync(legacyPath), true)
  } finally {
    try { await close() } finally { interrupted.mock.restore() }
  }

  await runtimeForUnsupportedFixture(t, home)
  for (let attempt = 0; attempt < 100 && store.snapshot().journal.entries.length > 0; attempt++) await delay(10)
  assert.deepEqual(store.snapshot().journal.entries, [])
  assert.equal(fs.existsSync(legacyPath), false)
  assertV3180TypedKey(fixture)
})

test('S1-06 deleting the last key keeps an unsupported zero-copy source', async t => {
  const home = homes(t)
  const { doc } = unsupportedFixture(home, { credentials: false })
  delete doc.items.C
  writeFixtureJSON(home, STORE_FILE, doc)
  const { rt } = await runtimeForUnsupportedFixture(t, home)
  assert.equal(await rt.settingsSecretEndpoint('secret-delete', { name: 'K', store: rt.secretStoreView() }), true)
  const after = readOnly(home).snapshot()
  assert.equal(after.valid, true)
  assert.equal(after.doc?.keyId, doc.keyId)
  assert.deepEqual(after.doc.items, {})
  assert.deepEqual(after.doc.sources, doc.sources)
  assert.equal(fs.existsSync(join(home, STORE_KEY)), true)
})

test('S1-06 deleting the last key keeps an unsupported connection', async t => {
  const home = homes(t)
  const { doc, signout } = unsupportedFixture(home)
  delete doc.items.C
  doc.sources = {}
  writeFixtureJSON(home, STORE_FILE, doc)
  const store = writable(home)
  const before = store.snapshot()
  const after = await store.remove(before, new Set(['K']))
  assert.equal(after.valid, true)
  assert.equal(after.doc?.keyId, doc.keyId)
  assert.deepEqual(after.doc.items, {})
  assert.deepEqual(after.doc.connections, doc.connections)
  assert.deepEqual(after.journal.signout, { [unsupportedId]: signout })
  assert.equal(after.keyStamp, before.keyStamp)
})

test('S1-06 startup maintenance keeps an unsupported source until explicit removal', async t => {
  const home = homes(t)
  const { doc, sourceId } = unsupportedFixture(home, { credentials: false })
  doc.items = {}
  writeFixtureJSON(home, STORE_FILE, doc)
  const store = writable(home)
  const before = store.snapshot()
  const after = await store.maintain(before)
  assert.equal(after.valid, true)
  assert.deepEqual(after.doc?.sources, doc.sources)
  assert.equal(after.storeRev, before.storeRev)

  const { rt } = await runtimeForUnsupportedFixture(t, home)
  assert.deepEqual(await callCopyEndpoint(rt, 'secret-import-remove', { sourceId }), { removed: 0 })
  assert.equal(store.snapshot().doc, undefined)
  assert.equal(fs.existsSync(join(home, STORE_KEY)), false)
})

test('S1-06 last-key deletion and startup still clear a known-only empty store', async t => {
  for (const removeLastKey of [true, false]) {
    const home = homes(t)
    const { doc } = unsupportedFixture(home, { credentials: false, sourceProvider: 'bitwarden' })
    delete doc.items.C
    if (!removeLastKey) delete doc.items.K
    writeFixtureJSON(home, STORE_FILE, doc)
    const store = writable(home)
    const before = store.snapshot()
    assert.equal(before.valid, true)
    const after = await (removeLastKey ? store.remove(before, new Set(['K'])) : store.maintain(before))
    assert.equal(after.valid, true)
    assert.equal(after.doc, undefined)
    assert.equal(after.keyStamp, 'missing')
    assert.match(after.storeId, /^empty:/)
  }
})

test('Q-01 deleting one of two unsupported copies keeps the source and the other copy', async t => {
  const home = homes(t)
  const fixture = unsupportedFixture(home, { credentials: false, twoCopies: true })
  const { rt } = await runtimeForUnsupportedFixture(t, home)
  assert.equal(await rt.settingsSecretEndpoint('secret-delete', { name: 'C', store: rt.secretStoreView() }), true)
  assert.deepEqual(rt.secretStoreView().sources, [{ id: fixture.sourceId, provider: unsupportedId, updatedAt: 20, count: 1 }])
  const store = readOnly(home)
  const { rows } = store.view(store.snapshot())
  assert.equal(rows.has('C'), false)
  assertFixtureCopy(rows.get('SECOND_COPY'), fixture.secondCopy)
})

test('Q-01 deleting the last copy of either known provider keeps its zero-copy source', async t => {
  for (const [provider, connection, field] of [
    ['bitwarden', 'fixture-account', 'login.password'], ['bitwarden-secrets', smAccount, 'value'],
  ]) {
    const home = homes(t)
    const { sourceId } = unsupportedFixture(home, { credentials: false, sourceProvider: provider, connection, item: randomUUID(), field })
    const { rt, close } = await runtimeForUnsupportedFixture(t, home, { providers: [provider] })
    try {
      assert.equal(await rt.settingsSecretEndpoint('secret-delete', { name: 'C', store: rt.secretStoreView() }), true)
      assert.deepEqual(rt.secretStoreView().sources, [{ id: sourceId, provider, updatedAt: 20, count: 0 }])
    } finally { await close() }
  }
})

test('T8(c) the frozen reader opens typed and Secrets Manager data written by the current store', async t => {
  const home = homes(t)
  const store = writable(home)
  const provider = 'bitwarden-secrets'
  const record = { account: smAccount, value: { token: canary(), server: 'us' }, updatedAt: 1 }
  const related = await store.writeConnection(store.snapshot(), provider, record)
  const source = { provider, connection: record.account, updatedAt: 20 }
  const sourceId = copySourceId(source)
  const copy = typed(canary(), { name: 'C', source: sourceId, item: randomUUID(), field: 'value',
    rowId: randomBytes(16).toString('hex'), owner: 'person', importedAt: 20 })
  const typedRow = typed('alpha-' + canary(), { name: 'K', rowId: randomBytes(16).toString('hex') })
  await store.save(related, map([typedRow, copy]), { sources: { [sourceId]: source } })
  const old = createV3180Store(home, { canWrite() {}, service: () => undefined })
  const base = old.snapshot()
  assert.equal(base.valid, true)
  assert.deepEqual([...old.view(base).rows], [['K', typedRow], ['C', copy]])
  assert.deepEqual(await old.connection(base, provider), { provider, ...record })
})

test('T9 Settings refuses to update the unsupported source before any provider read', async t => {
  const home = homes(t)
  const fixture = unsupportedFixture(home)
  const account = { identity: fixtureAccount, registration: 1, generation: 1 }
  let reads = 0
  const { rt } = await runtimeForUnsupportedFixture(t, home, {
    providers: [unsupportedId],
    connectionOf: provider => provider === unsupportedId ? account : undefined,
    freshProviderRead: () => 1,
    read() { reads++ },
  })
  const path = join(home, STORE_FILE)
  const before = fs.readFileSync(path)
  await assert.rejects(callCopyEndpoint(rt, 'secret-import-update', { sourceId: fixture.sourceId, ...account }),
    /Choose a valid vault item and field/)
  assert.equal(reads, 0)
  assert.equal(fs.readFileSync(path).equals(before), true)
  const store = readOnly(home)
  assertFixtureCopy(store.view(store.snapshot()).rows.get('C'), fixture.copy)
})

test('S1-08 Settings typed writes to unsupported copies return the unavailable refusal', async t => {
  for (const provider of [unsupportedId, 'acme-vault-2']) {
    const home = homes(t)
    const fixture = unsupportedFixture(home, { credentials: false, sourceProvider: provider })
    const { rt, close } = await runtimeForUnsupportedFixture(t, home)
    try {
      await assert.rejects(rt.settingsSecretEndpoint('secret-set', { name: 'C', value: canary(), store: rt.secretStoreView() }),
        { code: 'bot/refused', message: 'C is unavailable. Check Settings › Secrets.' })
      const store = readOnly(home)
      assertFixtureCopy(store.view(store.snapshot()).rows.get('C'), fixture.copy)
    } finally { await close() }
  }
})
