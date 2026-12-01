import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { copySourceId, createSecretStore, inventoryLegacy, mergeLegacy, STORE_FILE, STORE_IMPORT, STORE_KEY, STORE_PENDING } from '../src/host/secret-store.js'
import { storeStamp } from '../src/host/secret-store.js'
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
