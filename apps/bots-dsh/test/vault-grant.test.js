import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { createSecretStore, inventoryLegacy, STORE_FILE } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { managerRefusal, namedVaultUse, needsName, pauseVaultFile } from './fixtures/named-vault-use.mjs'

const MAIN = 'primary-fixture'
const MEMBER = 'member-fixture'
const CHAT = 'member-current'
const EARLIER = 'member-earlier'
const GROUP = 'member-group'
const NAME = 'VAULT_FIXTURE'
const SECOND = 'SECOND_VAULT_FIXTURE'
const TYPED = 'TYPED_FIXTURE'
const VALUE = 'planted-value-3124'
const RETAINED = 'planted-dual-value-4213'
const COMMAND = 'fixture-command "two words"\n  second-line'
const PURPOSE = 'Use the fixture'
const REFERENCE = { provider: 'bitwarden', item: 'item-fixture-325', field: 'field-fixture-532', connection: 'connection-fixture-253' }
const MAPPING = { ...REFERENCE, scope: [MEMBER], purpose: 'Mapped fixture' }
const LIVE = 'planted-provider-value-15631'
const shellCommand = COMMAND + ' "$DSH_SECRET_' + NAME + '"'
const digest = (workdir, command = COMMAND, tool = 'bash') => createHash('sha256')
  .update(JSON.stringify({ v: 1, tool, workdir, command }), 'utf8').digest('hex')
const typed = (name, value, scope = 'all') => ({ name, value, scope, purpose: 'Typed fixture' })
const json = (path, data) => writeFileSync(path, JSON.stringify(data))

function failTypedRead(t, path) {
  const original = fs.readFileSync
  let failing = false
  const hook = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (failing && file === path) throw Object.assign(new Error('fixture typed read failure'), { code: 'EIO' })
    return original(file, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports() })
  return { fail() { failing = true }, heal() { failing = false } }
}

async function fixture(t, { headerCwd = true, sealed = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'vault-grant-'))
  const paths = Object.fromEntries(['state.json', 'secrets.json', 'vault-sources.json', 'vault-audit.jsonl', 'vault-audit.jsonl.1', STORE_FILE]
    .map((file, index) => [['state', 'typed', 'sources', 'audit', 'rotated', 'store'][index], join(home, file)]))
  const cwd = join(home, 'committed-folder')
  const header = headerCwd ? join(home, 'header-folder') : undefined
  const writeSources = (rows = { [NAME]: MAPPING }) => json(paths.sources, { version: 1, sources: rows })
  const writeTyped = (rows = [typed(TYPED, VALUE, [MAIN])]) => json(paths.typed, { version: 1, secrets: rows })
  writeSources()
  if (!sealed) writeTyped()
  json(paths.state, {
    version: 1, revision: 1, mainBotIds: [MAIN], exchanges: [], questions: {},
    bots: {
      [MAIN]: { id: MAIN, createdAt: 1, sessionId: MAIN, name: 'Primary Fixture', role: 'Coordinator' },
      [MEMBER]: { id: MEMBER, createdAt: 2, sessionId: CHAT, name: 'Member Fixture', role: 'Assistant', private: true,
        segments: [{ sessionId: EARLIER }] },
    },
    rooms: { room: { id: 'room', name: 'Group Fixture', members: [MAIN, MEMBER], sessions: { [MEMBER]: GROUP } } },
  })
  if (sealed) {
    const storage = createSecretStore(home, { canWrite() {}, service: () => undefined })
    await storage.save(storage.snapshot(), inventoryLegacy([typed(TYPED, VALUE, [MAIN])]).rows)
  }
  let folder = cwd
  let status = () => ({ state: 'unlocked' })
  let statusCalls = 0
  let reads = 0
  let read = () => ({ ok: true, value: LIVE })
  const adapter = {
    async status() { statusCalls++; return status() },
    read(...args) { reads++; return read(...args) },
  }
  const warnings = []
  const notes = []
  let connectorLoads = 0
  const services = {
    secretSources: adapter,
    workingDirectory: { get(session) { assert.equal(session.header.id, session.id); return folder } },
    loader: { import: async () => { connectorLoads++; assert.fail('connector must not dispatch') } },
  }
  const ctx = fakeContext({ services })
  let attachAdapter, stopAdapter, route, fileGuard
  ctx.inject = (names, attach) => {
    if (names.length !== 1) return
    if (names[0] === 'secretSources') {
      attachAdapter = service => attach({ secretSources: service, effect(setup) { stopAdapter = setup() } })
      attachAdapter(adapter)
    }
  }
  const named = namedVaultUse(ctx, { id: CHAT, cwd: header, name: NAME, value: LIVE })
  ctx.logger.warn = (...args) => warnings.push(args)
  ctx.connection.fetch.register = options => { route = options; return () => {} }
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup() {} } }) }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessions = { flush: async () => {} }
  const register = ctx.on
  ctx.on = (name, listener, options) => {
    if (name === 'tools/execute' && /[\\/]src[\\/]host[\\/]private-bots\.js:/.test(new Error().stack)) fileGuard = listener
    return register(name, listener, options)
  }
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  t.after(async () => {
    try {
      await ctx.dispose()
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
  await rt.load()
  await rt.loadSecrets()
  rt.warn = (...args) => warnings.push(args)
  rt.deliver = async note => { notes.push(note) }
  rt.teamFolder = () => home

  const tool = async (toolName, args, sessionId = CHAT) => {
    let concluded = false
    const text = await ctx.registeredTools.get(toolName).execute(args, {
      agent: named.agent(sessionId), callId: 'fixture-call', concludeTurn() { concluded = true },
    })
    return { text, concluded }
  }
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const view = async payload => (await call('state', payload)).value
  const rows = () => Object.values(rt.state.secretRequests ?? {}).flat()
  const audit = () => existsSync(paths.audit) ? readFileSync(paths.audit, 'utf8').trimEnd().split('\n')
    .filter(Boolean).map(JSON.parse).filter(row => row.consumer === 'shell') : []
  return {
    home, paths, cwd, header, rt, notes, warnings, services, writeTyped, writeSources, tool, call, view, rows,
    audit, ...named, fileGuard,
    setRead: next => { read = next },
    readCalls: () => reads, statusCalls: () => statusCalls, connectorLoads: () => connectorLoads,
    setStatus: next => { status = typeof next === 'function' ? next : () => next },
    setFolder: next => { folder = next },
    stopAdapter: () => stopAdapter(),
    attachAdapter: next => attachAdapter(next),
  }
}

test('FILL ignores retired command inputs and only appears for a new key in the Bot’s current chat', async t => {
  const h = await fixture(t, { sealed: true })
  for (const args of [{}, { command: 'ignored', shell: 'any-shell' }]) {
    assert.match(await h.ask(TYPED), needsName)
    assert.equal((await h.tool('request_secret', { name: 'NEW_KEY', purpose: PURPOSE, ...args })).concluded, true)
    const row = h.rows().at(-1)
    assert.equal(row.kind, 'fill')
    for (const key of ['source', 'scope', 'shell', 'workdir', 'command', 'commandDigest']) assert.equal(Object.hasOwn(row, key), false)
  }
  assert.equal((await h.tool('request_secret', { name: 'NEXT_KEY', purpose: PURPOSE }, EARLIER)).concluded, false)
  const groupAsk = await h.tool('request_secret', { name: 'NEXT_KEY', purpose: PURPOSE }, GROUP)
  assert.equal(groupAsk.concluded, true)
  assert.doesNotMatch(groupAsk.text, /NEXT_KEY/)
  assert.equal(h.statusCalls(), 0)
  assert.deepEqual(h.audit(), [])
})

test('name disclosure, adapter status and audit all require exact verified human input', async t => {
  const h = await fixture(t)
  const forbidden = [
    [CHAT, NAME.toLowerCase()], [CHAT, NAME + '_SUFFIX'], [MAIN, 'guessed by another bot'],
    [GROUP, 'unrelated group'], [EARLIER, 'historical segment'],
  ]
  for (const [sessionId, text] of forbidden) {
    await h.send(text, sessionId)
    assert.match(await h.use(NAME, sessionId), needsName)
    await h.assertNoRead({ sessionId })
  }
  const command = 'echo "$DSH_SECRET_' + NAME + '"'
  await h.assertNoRead({ command, name: 'fixture-tool' })
  assert.equal(h.statusCalls(), 0)
  assert.equal(h.readCalls(), 0)
  assert.deepEqual(h.rows(), [])
  assert.deepEqual(h.audit(), [])
  await h.send()
  assert.match(await h.use(), /DSH_SECRET_VAULT_FIXTURE/)
  await h.assertRead()
  assert.equal(h.readCalls(), 1)
})

test('a canceled FILL and a retired card supply no authority for a mapped or typed key', async t => {
  const h = await fixture(t, { sealed: true })
  assert.equal((await h.tool('request_secret', { name: 'NEW_KEY', purpose: PURPOSE })).concluded, true)
  const [fill] = h.rows()
  assert.deepEqual(await h.call('secret-cancel', { requestId: fill.id }), { ok: true, value: true })
  assert.equal(fill.status, 'canceled')
  h.rt.state.secretRequests[MEMBER].push({ id: 'obsolete-vault-card', name: NAME, sessionId: CHAT,
    kind: 'allow', source: 'vault', status: 'pending' })
  const before = readFileSync(h.paths.store)
  assert.equal((await h.call('secret-set', { requestId: 'obsolete-vault-card', value: VALUE })).ok, false)
  assert.deepEqual(readFileSync(h.paths.store), before)
  await h.assertNoRead()
  await h.assertNoRead({ key: TYPED })
  assert.equal(h.readCalls(), 0)
  assert.deepEqual(h.audit(), [])
})

test('after human admission malformed, locked and unavailable status stay private', async t => {
  const h = await fixture(t)
  await h.send()
  for (const status of [
    () => { throw new Error(REFERENCE.item) }, null, { state: 'unexpected' },
    { state: 'unlocked', lastSync: 'bad' }, { state: 'locked' }, { state: 'unauthenticated' },
  ]) {
    h.setStatus(status)
    assert.match(await h.use(), managerRefusal)
  }
  h.setStatus({ state: 'unlocked', lastSync: 123 })
  assert.match(await h.use(), /DSH_SECRET_VAULT_FIXTURE/)
  assert.equal(JSON.stringify(h.warnings).includes(REFERENCE.item), false)
  assert.deepEqual(h.notes, [])
  assert.deepEqual(h.audit(), [])
  assert.equal(h.readCalls(), 0)
})

test('named status remains bounded to five seconds', async t => {
  const h = await fixture(t)
  await h.send()
  const started = Promise.withResolvers()
  h.setStatus(() => { started.resolve(); return new Promise(() => {}) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const waiting = h.use()
  await started.promise
  t.mock.timers.tick(4999)
  assert.deepEqual(h.audit(), [])
  t.mock.timers.tick(1)
  assert.match(await waiting, managerRefusal)
  assert.equal(h.readCalls(), 0)
})

test('Settings retain source presence while persisted audit preserves only the actual command digest', async t => {
  const h = await fixture(t, { sealed: true })
  const before = await h.view()
  assert.equal(before.secretSourcesPresent, true)
  assert.deepEqual(Object.keys(before.secretSources).sort(), ['broken', 'rows', 'store'])
  const { teamTag, storeId, storeRev } = before.secretSources.store
  assert.match(teamTag, /^[a-f0-9]{32}$/)
  assert.match(storeId, /^[a-f0-9]{32}$/)
  assert.match(storeRev, /^[a-f0-9]{64}$/)
  assert.deepEqual(before.secretSources.store, {
    teamTag, storeId, storeRev, initializedFrom: 'virgin', keyStore: 'file', keyUnavailable: false, conflicts: [], unavailable: [], sources: [],
  })
  const typedBytes = readFileSync(h.paths.store)
  await h.send()
  await h.assertRead({ command: shellCommand })
  assert.deepEqual(readFileSync(h.paths.store), typedBytes)
  assert.deepEqual(h.audit().map(({ time, ...row }) => row), [{
    name: NAME, botId: MEMBER, consumer: 'shell', commandDigest: digest(h.cwd, shellCommand), decision: 'attempted', result: 'ok',
  }])
  assert.deepEqual(h.rows(), [])
  assert.deepEqual(h.env(), {})
  for (const data of [readFileSync(h.paths.state, 'utf8'), JSON.stringify(await h.view()), readFileSync(h.paths.audit, 'utf8')]) {
    for (const token of [VALUE, LIVE, COMMAND, ...Object.values(REFERENCE)]) assert.equal(data.includes(token), false)
  }
  const full = await h.view()
  h.stopAdapter()
  const unchanged = await h.view({ since: full.revision, live: full.liveKey })
  assert.equal(unchanged.secretSourcesPresent, false)
  assert.deepEqual(unchanged.secretSources, {
    ...full.secretSources, store: { ...full.secretSources.store, unavailable: [{ name: TYPED, scope: [MAIN] }] },
  })
})

test('the actual shell, command and committed or header folder determine each read’s audit digest', async t => {
  const h = await fixture(t)
  const commandWithCoordinates = shellCommand + ' --field ' + REFERENCE.field + ' --connection ' + REFERENCE.connection
  await h.send()
  await h.assertRead({ command: commandWithCoordinates })
  h.setFolder(undefined)
  await h.assertRead({ name: 'pwsh', command: shellCommand })
  assert.deepEqual(h.audit().map(row => row.commandDigest),
    [digest(h.cwd, commandWithCoordinates), digest(h.header, shellCommand, 'pwsh')])
  const missing = await fixture(t, { headerCwd: false })
  missing.setFolder(undefined)
  await missing.send()
  await missing.assertRead()
  assert.equal(Object.hasOwn(missing.audit()[0], 'commandDigest'), false)
})

test('literal typed, retained dual and mapping material never enters a request, audit or diagnostic', async t => {
  const h = await fixture(t, { sealed: true })
  h.writeSources({ [NAME]: MAPPING, [SECOND]: MAPPING })
  h.writeTyped([typed(SECOND, RETAINED)])
  await h.rt.loadSecrets()
  h.writeTyped([])
  for (const marker of [VALUE, RETAINED, REFERENCE.item]) {
    const command = shellCommand + ' ' + marker
    assert.match((await h.tool('request_secret', { name: NAME, purpose: 'Fixture ' + marker, command })).text, needsName)
    await h.assertNoRead({ command })
    h.setFolder(join(h.home, marker))
    await h.assertNoRead()
  }
  assert.equal(h.readCalls(), 0)
  assert.deepEqual(h.rows(), [])
  assert.deepEqual(h.audit(), [])
  for (const text of [readFileSync(h.paths.state, 'utf8'), JSON.stringify(await h.view()), JSON.stringify(h.warnings)]) {
    for (const marker of [VALUE, RETAINED, ...Object.values(REFERENCE)]) assert.equal(text.includes(marker), false)
  }
})

test('reloaded mappings, collisions and broken backing bytes fence an in-flight read', async t => {
  for (const [field, mutate] of [
    ['provider', h => h.writeSources({ [NAME]: { ...MAPPING, provider: 'onepassword' } })],
    ['connection', h => h.writeSources({ [NAME]: { ...MAPPING, connection: 'changed-connection' } })],
    ['item', h => h.writeSources({ [NAME]: { ...MAPPING, item: 'changed-item' } })],
    ['field', h => h.writeSources({ [NAME]: { ...MAPPING, field: 'changed-field' } })],
    ['clear', h => h.writeSources({})],
    ['malformed', h => writeFileSync(h.paths.sources, '{')],
    ['typed collision', h => h.writeTyped([typed(NAME, VALUE)])],
  ]) await t.test(field, async t => {
    const h = await fixture(t)
    await h.send()
    const reading = Promise.withResolvers(), release = Promise.withResolvers()
    h.setRead(async () => { reading.resolve(); await release.promise; return { ok: true, value: LIVE } })
    const pending = h.assertNoRead()
    await reading.promise
    try { mutate(h) } finally { release.resolve() }
    assert.equal((await pending).ran, false)
    assert.equal(h.readCalls(), 1)
    assert.deepEqual(h.audit().map(row => row.decision), ['attempted'])
  })
})

test('a changed mapping fences an in-flight read while this host is saving a key', async t => {
  // On 4d1b8f021 the shell runs in both subtests, failing the assertion on ran.
  for (const [change, mutate] of [
    ['clear', h => h.writeSources({})],
    ['typed collision', h => h.writeTyped([typed(NAME, VALUE)])],
  ]) await t.test(change, async t => {
    const h = await fixture(t, { sealed: true })
    await h.send()
    const disk = pauseVaultFile(t, 'open', path => typeof path === 'string' && path.startsWith(h.paths.store + '.') && path.endsWith('.tmp'))
    const saving = h.rt.settingsSecretEndpoint('secret-set', {
      name: 'HOLD_FIXTURE', value: 'hold-fixture-value-8812', scope: [], store: h.rt.secretStoreView(),
    })
    try {
      assert.equal(await Promise.race([disk.entered.then(() => true), saving.then(() => false)]), true)
      assert.equal(h.rt.secretStorePublishing(), true)
      const reading = Promise.withResolvers(), release = Promise.withResolvers()
      h.setRead(async () => { reading.resolve(true); await release.promise; return { ok: true, value: LIVE } })
      const pending = h.execute()
      try {
        assert.equal(await Promise.race([reading.promise, pending.then(() => false)]), true)
        mutate(h)
      } finally { release.resolve() }
      assert.equal((await pending).ran, false)
      assert.equal(h.readCalls(), 1)
    } finally {
      disk.resume()
      await Promise.allSettled([saving])
    }
  })
})

test('an unreadable or invalid typed file fences an in-flight read while this host is saving a key', async t => {
  // On 5ea43aafc the shell runs in both subtests, failing the assertion on ran.
  for (const [change, mutate] of [
    ['unreadable', (h, typedRead) => { h.writeTyped([typed(NAME, VALUE)]); typedRead.fail() }],
    ['invalid JSON', h => writeFileSync(h.paths.typed, '{')],
  ]) await t.test(change, async t => {
    const h = await fixture(t, { sealed: true })
    const typedRead = failTypedRead(t, h.paths.typed)
    await h.send()
    const disk = pauseVaultFile(t, 'open', path => typeof path === 'string' && path.startsWith(h.paths.store + '.') && path.endsWith('.tmp'))
    const saving = h.rt.settingsSecretEndpoint('secret-set', {
      name: 'HOLD_FIXTURE', value: 'hold-fixture-value-8812', scope: [], store: h.rt.secretStoreView(),
    })
    try {
      assert.equal(await Promise.race([disk.entered.then(() => true), saving.then(() => false)]), true)
      assert.equal(h.rt.secretStorePublishing(), true)
      const reading = Promise.withResolvers(), release = Promise.withResolvers()
      h.setRead(async () => { reading.resolve(true); await release.promise; return { ok: true, value: LIVE } })
      const pending = h.execute()
      try {
        assert.equal(await Promise.race([reading.promise, pending.then(() => false)]), true)
        mutate(h, typedRead)
      } finally { release.resolve() }
      assert.equal((await pending).ran, false)
      assert.equal(h.readCalls(), 1)
    } finally {
      disk.resume()
      await Promise.allSettled([saving])
    }
    typedRead.heal()
    h.writeTyped([typed(TYPED, VALUE, [MAIN])])
    h.setRead(() => ({ ok: true, value: LIVE }))
    await h.assertRead()
  })
})

test('a Bot’s stored scope round-trips and supplies no authority without a human name', async t => {
  const h = await fixture(t)
  h.writeSources({ [NAME]: { ...MAPPING, scope: [] } })
  assert.deepEqual((await h.view()).secretSources.rows[0].scope, [])
  await h.assertNoRead()
  assert.equal(h.readCalls(), 0)
  await h.send()
  await h.assertRead()
  assert.deepEqual((await h.view()).secretSources.rows[0].scope, [])
})

test('service replacement, writer loss, unreadable typed store and caller replacement during audit fence a live read', async t => {
  for (const [label, mutate] of [
    ['service', h => { h.stopAdapter(); h.attachAdapter({ ...h.services.secretSources }) }],
    ['writer', h => { h.rt.holdsLock = () => false }],
    ['typed store', h => writeFileSync(h.paths.store, '{')],
    ['caller', h => { h.agents.delete(CHAT); h.agent(CHAT) }],
  ]) await t.test(label, async t => {
    const h = await fixture(t, { sealed: true })
    await h.send()
    const disk = pauseVaultFile(t, 'open', path => path === h.paths.audit)
    const using = h.assertNoRead()
    await disk.entered
    try { mutate(h) } finally { disk.resume() }
    assert.equal((await using).ran, false)
    assert.equal(h.readCalls(), 0)
    assert.deepEqual(h.audit(), [])
  })
})

test('a failed audit prevents a read and a later command can retry once persistence is restored', async t => {
  const h = await fixture(t)
  await h.send()
  mkdirSync(h.paths.audit)
  assert.equal((await h.assertNoRead()).ran, false)
  assert.equal(h.readCalls(), 0)
  assert.equal(JSON.stringify(h.warnings).includes(REFERENCE.item), false)
  rmSync(h.paths.audit, { recursive: true })
  await h.assertRead()
  assert.equal(h.readCalls(), 1)
  assert.deepEqual(h.audit().map(row => row.decision), ['attempted'])
})

test('new commands carry only their resolved named values and do not reuse an earlier value', async t => {
  const h = await fixture(t)
  h.writeSources({ [NAME]: MAPPING, [SECOND]: { ...MAPPING, field: 'other-fixture-field' } })
  let live = LIVE
  h.setRead(() => ({ ok: true, value: live }))
  await h.send()
  await h.assertRead()
  await h.assertNoRead({ key: SECOND })
  await h.assertNoRead({ key: NAME, sessionId: MAIN })
  await h.assertNoRead({ key: NAME, sessionId: GROUP })
  assert.equal(h.readCalls(), 1)
  const nextValue = 'fresh-planted-provider-value'
  live = nextValue
  await h.send(SECOND)
  await h.assertRead({ key: SECOND, value: nextValue })
  await h.assertRead({ value: nextValue })
  assert.deepEqual(h.audit().map(row => row.name), [NAME, SECOND, NAME])
  assert.deepEqual(h.env(), {})
})

test('mapping routes fence prior pipeline work without overwriting or populating typed storage', async t => {
  const h = await fixture(t, { sealed: true })
  const before = readFileSync(h.paths.store)
  await h.send()
  for (const route of ['secret-source-set', 'secret-source-clear']) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    h.setRead(async () => { entered.resolve(); await release.promise; return { ok: true, value: LIVE } })
    const using = h.assertNoRead()
    await entered.promise
    try { assert.equal((await h.call(route, { ...MAPPING, field: 'changed-fixture-field', name: NAME })).ok, true) }
    finally { release.resolve() }
    assert.equal((await using).ran, false)
  }
  assert.deepEqual(readFileSync(h.paths.store), before)
  assert.equal(h.rt.secretStored(NAME), false)
  assert.deepEqual(h.rows(), [])
})

test('audit rotation keeps one 0600 generation and a follower modifies neither file', async t => {
  const h = await fixture(t)
  const padding = 'x'.repeat(1024 * 1024)
  writeFileSync(h.paths.audit, padding, { mode: 0o644 })
  writeFileSync(h.paths.rotated, 'old-fixture', { mode: 0o644 })
  await h.send()
  await h.assertRead({ command: shellCommand })
  assert.equal(readFileSync(h.paths.rotated, 'utf8'), padding)
  const files = [h.paths.audit, h.paths.rotated]
  if (process.platform !== 'win32') for (const file of files) assert.equal(statSync(file).mode & 0o777, 0o600)
  const kept = files.map(file => readFileSync(file))
  for (const token of [COMMAND, LIVE, VALUE, ...Object.values(REFERENCE)]) assert.equal(kept[0].includes(token), false)
  assert.equal(h.audit().at(-1).commandDigest, digest(h.cwd, shellCommand))

  h.rt.holdsLock = () => false
  h.rt.readOnly = () => 'This fixture is read-only.'
  assert.match(await h.use(), needsName)
  await h.assertNoRead()
  assert.equal(h.readCalls(), 1)
  assert.deepEqual(files.map(file => readFileSync(file)), kept)
  for (const file of files) await assert.rejects(h.fileGuard({
    name: 'read', arguments: { file_path: file }, agent: h.agent(MAIN),
  }, async () => assert.fail('protected audit file reached read')), /private Bot/)
})

test('an unlocked service still cannot supply a custom connector after a verified human name', async t => {
  const h = await fixture(t)
  await h.send()
  assert.match(await h.use(), /DSH_SECRET_VAULT_FIXTURE/)
  const headers = { Authorization: 'Bearer $DSH_SECRET_VAULT_FIXTURE' }
  h.rt.state.connectors = { fixture: { custom: { url: 'https://fixture.invalid', headers } } }
  assert.equal(h.rt.connectorsInternals.upstreamOf('fixture'), undefined)
  delete h.rt.state.connectors.fixture
  await h.rt.connectorEndpoint('connector-add', {
    name: 'Fixture Connector', command: 'unused', env: { AUTH: '$DSH_SECRET_VAULT_FIXTURE' },
  })
  assert.equal(h.connectorLoads(), 0)
  assert.equal(h.readCalls(), 0)
  assert.deepEqual(h.audit(), [])
})
