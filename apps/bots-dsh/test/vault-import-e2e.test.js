import { installFakeShellExecutable } from './fixtures/named-vault-use.mjs'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fsSync, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { createSession } from './session-fixture.mjs'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { captureWaterfall } from './support/capture-waterfall.js'
import { verifiedSecretInput } from './fixtures/verified-secret-input.mjs'

const main = 'bot-one'
const second = 'bot-two'
const canary = () => 'fixture-' + randomBytes(18).toString('hex')
const names = ['COPY_A', 'COPY_B']
const connection = 'fixture-vault'
const digest = value => createHash('sha256').update(value).digest('hex')
const team = {
  version: 1, revision: 1, rooms: {}, exchanges: [], questions: {}, mainBotIds: [main],
  bots: Object.fromEntries([main, second].map(id => [id, { id, name: id, sessionId: id, role: 'Developer', lab: 'deepseek', instructions: '', createdAt: 1 }])),
}
const envName = name => 'DSH_SECRET_' + name
const row = (name, value, updatedAt, scope) => ({ name, value, createdAt: 1, updatedAt, scope, requestedBy: null, purpose: '' })

function admission(t) {
  const secret = randomBytes(32).toString('hex')
  const saved = new Map()
  for (const [name, value] of Object.entries({ AUTOMAGIK_APP_BROWSER: '1', AUTOMAGIK_WINDOW_DIGEST: digest(secret) })) {
    saved.set(name, process.env[name])
    process.env[name] = value
  }
  const send = process.send
  process.send = () => true
  t.after(() => {
    if (send === undefined) delete process.send
    else process.send = send
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  return { 'x-automagik-window': secret }
}

function provider(backend) {
  const keys = new Map()
  const items = new Map(names.map(name => [name, { id: randomUUID(), secret: canary() }]))
  let reads = 0
  let clears = 0
  const service = {
    freshBitwardenRead: 1, silent: false, online: true, unlocked: false,
    status: () => ({ state: service.unlocked ? 'unlocked' : 'locked' }),
    unlock: async () => { service.unlocked = true; return { ok: true } },
    activeConnection: () => ({ provider: 'bitwarden', connection }),
    async read(ref, options) {
      reads++
      if (!service.unlocked) return { ok: false, code: 'locked' }
      if (!service.online) return { ok: false, code: 'stale' }
      if (options?.fresh !== true) return { ok: false, code: 'field' }
      const item = [...items.values()].find(item => item.id === ref.item)
      return item?.secret === undefined ? { ok: false, code: 'revoked', fresh: true }
        : { ok: true, value: item.secret, fresh: true }
    },
    async storeKey({ create, keyId }) {
      if (backend !== 'keychain' || service.silent) return { ok: false, code: 'keychain' }
      if (create) keys.set(keyId, randomBytes(32))
      return keys.has(keyId) ? { ok: true, bytes: keys.get(keyId) } : { ok: true, absent: true }
    },
    async dropStoreKey({ keyId, check }) {
      if (backend !== 'keychain' || service.silent) return { ok: false, code: 'keychain' }
      check()
      if (keys.delete(keyId)) clears++
      return { ok: true }
    },
  }
  return { service, items, keys, reads: () => reads, clears: () => clears }
}

async function host(home, service, window, { lifecycle = false, observeRuntime, agents = new Map() } = {}) {
  let route, shellEnv
  const history = []
  const serviceSet = {
    secretSources: service,
    shell: { execute() {} },
    subprocess: { spawn() {} },
    shellEnv: { register(entry) { shellEnv = entry; return () => { shellEnv = undefined } } },
  }
  const ctx = fakeContext({ services: serviceSet })
  installFakeShellExecutable(ctx)
  let attachVault, detachVault
  ctx.inject = (names, attach) => {
    if (!Array.isArray(names)) return
    if (names.length === 1 && names[0] === 'secretSources') {
      attachVault = current => attach({
        secretSources: current,
        effect(setup) {
          const dispose = setup()
          let active = true
          const detach = () => {
            if (!active) return
            active = false
            dispose()
          }
          detachVault = detach
          ctx.effect(() => detach)
        },
      })
      if (service !== undefined) attachVault(service)
    } else if (names.every(name => Object.hasOwn(serviceSet, name))) {
      attach({ ...serviceSet, get: ctx.get, effect: ctx.effect })
    }
  }
  ctx.registry = new Map()
  ctx.workspaceRegistry = { get: () => ({ path: home }) }
  const tools = captureWaterfall(ctx, 'tools/execute')
  const model = captureWaterfall(ctx, 'llm/stream')
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(args)
  ctx.connection.fetch.register = entry => { route = entry; return () => {} }
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup() {} } }) }
  ctx.sessions = { flush: async () => {} }
  const requests = []
  ctx.llm.stream = options => model.waterfall(ctx.llm, 'llm/stream', options, () => {
    requests.push(options)
    return (async function* () {})()
  })
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  observeRuntime?.(rt)
  const close = () => ctx.dispose()
  await rt.load()
  await rt.loadSecrets()
  async function call(endpoint, payload = {}, { proof = true } = {}) {
    const answer = await route.fetch(new Request('http://localhost/api/omni-ui', {
      method: 'POST', headers: proof ? window : {}, body: JSON.stringify({ endpoint, payload }),
    }))
    return answer.json()
  }
  const view = async () => {
    const answer = await call('state')
    assert.equal(answer.ok, true, 'team state follows the public route')
    return answer.value
  }
  const proof = async () => {
    const { teamTag, storeId, storeRev } = (await view()).secretSources.store
    return { teamTag, storeId, storeRev }
  }
  const engine = id => {
    if (!agents.has(id)) agents.set(id, { id, session: createSession(id) })
    return agents.get(id)
  }
  const nameInChat = verifiedSecretInput(rt, agents)
  const env = id => shellEnv?.resolve({ agent: engine(id), arguments: {} }) ?? {}
  async function withShell(id, name, body) {
    const exec = { agent: engine(id), name: 'bash', definition: ctx.tools.get('bash'), arguments: { command: 'fixture shell "$' + envName(name) + '"', workdir: home } }
    return tools.waterfall(ctx, 'tools/execute', exec, () => body(shellEnv?.resolve(exec) ?? {}))
  }
  async function shell(id, name, body) {
    const output = await withShell(id, name, body)
    history.push(output)
    for await (const _ of ctx.llm.stream({ messages: [{ role: 'tool', content: output.content }] })) void _
    return output
  }
  async function receives(id, name, value) {
    let received
    await withShell(id, name, values => {
      received = values[envName(name)]
      return textTool('')
    })
    return received === value
  }
  const runTool = (tool, name) => rt.teamTools.find(entry => entry.name === tool)
    .execute({ name, purpose: 'Fixture operation' }, { agent: engine(main), callId: randomUUID(), concludeTurn() {} })
  const ask = name => runTool('request_secret', name)
  const use = name => runTool('use_secret', name)
  return { rt, call, view, proof, env, shell, receives, nameInChat, ask, use, history, warnings, requests, close,
    ...(lifecycle ? { attachVault, detachVault: () => detachVault() } : {}) }
}

const pause = () => {
  let resolve
  const ready = new Promise(done => { resolve = done })
  return { ready, resolve }
}

async function until(predicate, message) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await delay(10)
  }
  assert.fail(message)
}

const textTool = text => ({ content: [{ type: 'text', text }] })
const selected = ({ items }) => [...items].map(([name, item]) => ({ name, item: item.id, field: 'login.password' }))
const forms = value => [
  value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64'), Buffer.from(value).toString('hex'),
]

for (const backend of ['keychain', 'file']) {
  test('fake-final-outcome-' + backend, async t => {
    const window = admission(t)
    const home = mkdtempSync(join(tmpdir(), 'd5a-team-'))
    let hostRun
    t.after(async () => {
      await hostRun?.close()
      rmSync(home, { recursive: true, force: true })
    })
    const statePath = join(home, 'state.json')
    const legacyPath = join(home, 'secrets.json')
    const storePath = join(home, 'secret-store.json')
    const keyPath = join(home, 'secret-store-key')
    writeFileSync(statePath, JSON.stringify(team))
    const fixture = provider(backend)
    hostRun = await host(home, fixture.service, window)
    const initial = await hostRun.view()
    assert.equal(initial.secretSources?.store?.storeId, 'virgin', 'the Settings store identity is available before the first write')
    const typed = canary(), encryptedConflict = canary(), legacyConflict = canary()
    const first = fixture.items.get('COPY_A').secret
    const other = fixture.items.get('COPY_B').secret
    await hostRun.rt.secretEndpoint('secret-set', { name: 'CONFLICT', value: encryptedConflict, scope: [] })
    const at = JSON.parse(readFileSync(storePath, 'utf8')).items.CONFLICT.updatedAt
    await hostRun.close()
    writeFileSync(legacyPath, JSON.stringify({ version: 1, secrets: [
      row('TYPED', typed, at, [main, second]), row('CONFLICT', legacyConflict, at, [second]),
    ] }), { mode: 0o600 })
    hostRun = await host(home, fixture.service, window)
    await until(() => {
      const entries = JSON.parse(readFileSync(legacyPath, 'utf8')).secrets
      return entries.length === 1 && entries[0].name === 'CONFLICT'
    }, 'the legacy inventory reduced to the single unresolved name')
    const initialized = (await hostRun.view()).secretSources.store
    assert.match(initialized.storeId, /^[a-f0-9]{32}$/)
    assert.equal(initialized.initializedFrom, initial.secretSources.store.storeId)
    assert.equal(initialized.teamTag, initial.secretSources.store.teamTag)
    assert.equal(initialized.conflicts.includes('CONFLICT'), true)
    await hostRun.nameInChat(second, 'TYPED CONFLICT')
    await hostRun.nameInChat(main, 'TYPED')
    assert.equal(await hostRun.receives(second, 'TYPED', typed), true, 'Bot 2 has access before any revocation')
    assert.equal(await hostRun.receives(second, 'CONFLICT', undefined), true)
    assert.equal(await fixture.service.unlock().then(answer => answer.ok), true)
    const body = { store: await hostRun.proof(), connection, items: selected(fixture) }
    assert.equal((await hostRun.call('secret-import', body, { proof: false })).ok, false)
    assert.equal((await hostRun.call('secret-import', { ...body, items: [{ ...body.items[0], field: '' }] })).ok, false)
    const sealedBefore = readFileSync(storePath)
    const duplicates = [body.items[0], { ...body.items[1], name: body.items[0].name }]
    assert.equal((await hostRun.call('secret-import', { ...body, items: duplicates })).ok, false)
    assert.equal((await hostRun.call('secret-import', { ...body, items: [
      body.items[0], { ...body.items[1], name: 'TYPED' },
    ] })).ok, false)
    assert.equal(fixture.reads(), 0, 'name conflicts refuse the whole batch before provider reads')
    assert.deepEqual(readFileSync(storePath), sealedBefore)
    const imported = await hostRun.call('secret-import', body)
    assert.equal(imported.ok, true, 'the selected-only copy operation succeeds through the desktop route')
    assert.equal(imported.value.copied, 2)
    const readsAfterImport = fixture.reads()
    const sealedAfterImport = readFileSync(storePath)
    assert.equal((await hostRun.call('secret-import', body)).ok, false, 'a stale review cannot overwrite the import')
    assert.equal((await hostRun.call('secret-import', { ...body, store: await hostRun.proof() })).ok, false)
    assert.equal(fixture.reads(), readsAfterImport)
    assert.deepEqual(readFileSync(storePath), sealedAfterImport)
    assert.equal(await hostRun.receives(main, 'COPY_A', undefined), true, 'the shell has no grant before verified input')
    assert.match(await hostRun.ask('COPY_A'), /send the key's name/)
    assert.match(await hostRun.use('COPY_A'), /send the key's name/)
    await hostRun.nameInChat(main, 'COPY_A_EXTRA')
    assert.equal(await hostRun.receives(main, 'COPY_A', undefined), true)
    await hostRun.nameInChat(main, 'COPY_A')
    assert.match(await hostRun.use('COPY_A'), /DSH_SECRET_COPY_A/)
    assert.equal(await hostRun.receives(main, 'COPY_A', first), true)
    assert.equal(await hostRun.receives(second, 'COPY_A', undefined), true)
    const sourceId = (await hostRun.view()).secretSources.store.sources[0].id
    const start = pause(), release = pause()
    const pending = hostRun.shell(main, 'COPY_A', async values => {
      start.resolve()
      await release.ready
      return textTool(values[envName('COPY_A')])
    })
    await Promise.race([start.ready, pending.then(() => assert.fail('the shell callback was not reached'))])
    const replacement = canary()
    fixture.items.get('COPY_A').secret = replacement
    try {
      assert.equal((await hostRun.call('secret-import-update', { store: await hostRun.proof(), sourceId })).ok, true)
    } finally { release.resolve() }
    assert.equal(JSON.stringify(await pending).includes(first), false, 'the retired value is masked in the saved tool result')
    assert.equal(await hostRun.receives(main, 'COPY_A', replacement), true)
    assert.equal(hostRun.rt.redactModelFields({ system: first }).system === first, true, 'successful calls release their retired mask')

    fixture.items.get('COPY_B').secret = undefined
    const update = async () => hostRun.call('secret-import-update', { store: await hostRun.proof(), sourceId })
    const beforeUnsupported = digest(readFileSync(storePath))
    const unsupportedReads = fixture.reads()
    fixture.service.freshBitwardenRead = undefined
    assert.equal((await update()).ok, false)
    assert.equal(fixture.reads(), unsupportedReads)
    assert.equal(digest(readFileSync(storePath)) === beforeUnsupported, true)
    fixture.service.freshBitwardenRead = 1
    fixture.service.online = false
    const beforeOffline = digest(readFileSync(storePath))
    assert.equal((await update()).ok, false)
    assert.equal(digest(readFileSync(storePath)) === beforeOffline, true)
    fixture.service.online = true
    assert.equal((await update()).ok, true)
    assert.equal((await hostRun.view()).secretSources.store.sources[0].count, 1)

    const exposed = pause(), stop = pause()
    const rejected = hostRun.shell(main, 'COPY_A', async values => {
      exposed.resolve()
      await stop.ready
      const error = new Error(values[envName('COPY_A')])
      error.name = 'AbortError'
      throw error
    }).then(() => false, error => error.name === 'AbortError' && !error.message.includes(replacement))
    await Promise.race([exposed.ready, rejected.then(() => assert.fail('the shell callback was not reached'))])
    const latest = canary()
    fixture.items.get('COPY_A').secret = latest
    try {
      assert.equal((await update()).ok, true)
      assert.equal(hostRun.rt.redactModelFields({ system: replacement }).system.includes(replacement), false)
    } finally { stop.resolve() }
    assert.equal(await rejected, true, 'cancellation is sanitized before retiring the last token')
    assert.equal(hostRun.rt.redactModelFields({ system: replacement }).system === replacement, true, 'canceled calls release their retired mask')

    if (backend === 'keychain') fixture.service.silent = true
    else if (process.platform !== 'win32') assert.equal(statSync(keyPath).mode & 0o777, 0o600)
    const beforeRevocation = digest(readFileSync(storePath))
    assert.equal((await hostRun.call('secret-update', { name: 'TYPED', scope: [main], store: await hostRun.proof() })).ok, true)
    assert.equal(digest(readFileSync(storePath)) === beforeRevocation, true, 'the revocation is effective from the journal alone')
    await t.test('the journal preserves metadata without withdrawing verified chat admission', async () => {
      assert.equal(await hostRun.receives(second, 'TYPED', typed), true, 'the prior verified name keeps access in its conversation')
      assert.equal(await hostRun.receives(main, 'TYPED', typed), true)
      assert.deepEqual(hostRun.rt.secretsView().find(row => row.name === 'TYPED').scope, [main])
    })
    assert.equal((await hostRun.call('secret-delete', { name: 'CONFLICT', store: await hostRun.proof() })).ok, true)
    assert.equal(existsSync(legacyPath), false)
    fixture.service.silent = false
    const reads = fixture.reads()
    assert.equal((await hostRun.call('secret-import', body)).ok, false)
    assert.equal(fixture.reads(), reads, 'a superseded import made no provider read')
    assert.equal((await hostRun.call('secret-import-remove', { sourceId, store: await hostRun.proof() })).ok, true)
    assert.equal(await hostRun.receives(main, 'COPY_A', undefined), true)
    assert.equal(await hostRun.receives(main, 'TYPED', typed), true)
    assert.equal((await hostRun.call('secret-delete', { name: 'TYPED', store: await hostRun.proof() })).ok, true)
    assert.equal(existsSync(keyPath), false)
    assert.equal(fixture.keys.size, 0)
    assert.equal(fixture.clears(), backend === 'keychain' ? 1 : 0)
    const outputs = [...hostRun.warnings, ...hostRun.history, ...hostRun.requests].map(entry => JSON.stringify(entry))
    for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) outputs.push(readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    }
    const banned = [typed, encryptedConflict, legacyConflict, first, other, replacement, latest].flatMap(forms)
    assert.equal(outputs.some(output => banned.some(value => output?.includes(value))), false, 'the final evidence contains no synthetic canary form')
  })
}

test('late-update-after-remove', async t => {
  const window = admission(t)
  const home = mkdtempSync(join(tmpdir(), 'd5a-late-'))
  let hostRun
  t.after(async () => {
    await hostRun?.close()
    rmSync(home, { recursive: true, force: true })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const fixture = provider('file')
  hostRun = await host(home, fixture.service, window)
  assert.equal((await fixture.service.unlock()).ok, true)
  assert.equal((await hostRun.call('secret-import', {
    store: await hostRun.proof(), connection, items: selected(fixture).slice(0, 1),
  })).ok, true)
  await hostRun.nameInChat(main, 'COPY_A')
  assert.equal(await hostRun.receives(main, 'COPY_A', fixture.items.get('COPY_A').secret), true)
  const sourceId = (await hostRun.view()).secretSources.store.sources[0].id
  const reviewed = await hostRun.proof()
  const read = fixture.service.read
  const started = pause(), release = pause()
  fixture.service.read = async (...args) => {
    started.resolve()
    await release.ready
    return read(...args)
  }
  const late = hostRun.call('secret-import-update', { store: reviewed, sourceId })
  await started.ready
  try {
    assert.equal((await hostRun.call('secret-import-remove', { store: reviewed, sourceId })).ok, true)
  } finally { release.resolve() }
  const refused = await late
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /secrets changed/)
  assert.equal(await hostRun.receives(main, 'COPY_A', undefined), true)
  assert.equal((await hostRun.view()).secretSources.store.sources.length, 0)
  assert.equal(existsSync(join(home, 'secret-store-key')), false)
})

test('failed-write-typed-save', async t => {
  const window = admission(t)
  const home = mkdtempSync(join(tmpdir(), 'd5a-failed-write-'))
  let hostRun
  t.after(async () => {
    await hostRun?.close()
    rmSync(home, { recursive: true, force: true })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  hostRun = await host(home, provider('file').service, window)
  assert.match(await hostRun.ask('NEW_TYPED'), /card asking the user for/)
  const request = (await hostRun.view()).secretRequests[main].find(card => card.status === 'pending')
  const target = join(home, 'secret-store.json')
  const restore = failFileOp(t, 'renameSync', target, ([, destination]) => destination)
  try {
    assert.equal((await hostRun.call('secret-set', {
      store: await hostRun.proof(), requestId: request.id, value: canary(),
    })).ok, false)
  } finally {
    restore()
  }
  assert.equal(existsSync(target), false)
  assert.equal((await hostRun.rt.humanSecretAdmission.grantsFor(main)).has('NEW_TYPED'), false)
  assert.equal(await hostRun.receives(main, 'NEW_TYPED', undefined), true)
  assert.equal((await hostRun.view()).secretRequests[main].find(card => card.id === request.id).status, 'pending')
})

function teamFixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'd5a-protect-'))
  const window = admission(t)
  const hosts = []
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  t.after(async () => {
    for (const running of hosts.reverse()) await running.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, async start(service, options) {
    const running = await host(home, service, window, options)
    hosts.push(running)
    return running
  } }
}

function failFileOp(t, operation, target, pathOf) {
  const actual = fsSync[operation]
  const mocked = t.mock.method(fsSync, operation, (...args) => {
    if (pathOf(args) === target) throw Object.assign(new Error('fixture publication interrupted'), { code: 'EIO' })
    return actual(...args)
  })
  syncBuiltinESMExports()
  let active = true
  const restore = () => {
    if (!active) return
    active = false
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
  t.after(restore)
  return restore
}

function separateWriterPid(t, home) {
  // Each fake runtime shares the test process. Give the existing lock a live,
  // separate reader-visible pid while preserving its real writer token.
  const read = fsSync.readFileSync
  const lockPath = join(home, 'state.lock')
  const lockReader = t.mock.method(fsSync, 'readFileSync', (path, ...args) => {
    const result = read(path, ...args)
    if (path !== lockPath) return result
    return JSON.stringify({ ...JSON.parse(result), pid: process.ppid })
  })
  syncBuiltinESMExports()
  t.after(() => { lockReader.mock.restore(); syncBuiltinESMExports() })
}

test('read-only-secret-reconciliation-follows-real-changes', async t => {
  const { home, start } = teamFixture(t)
  const { service } = provider('file')
  const writer = await start(service)
  const name = 'RECONCILE_CANARY'
  const value = canary()
  await writer.rt.secretEndpoint('secret-set', { name, value, scope: [main, second] })
  separateWriterPid(t, home)

  const notificationBudget = 8
  let notificationsLeft = notificationBudget
  let reconciliations = 0
  const reader = await start(service, { observeRuntime(rt) {
    // Forward a bounded number of notifications so the old feedback loop can drain.
    const notify = rt.secretsChanged
    rt.secretsChanged = () => {
      if (notificationsLeft === 0) return
      notificationsLeft--
      return notify()
    }
    const secretValue = rt.secretValue
    rt.secretValue = name => {
      // With an empty connector configuration, each catalog sweep asks for this token once.
      if (name === 'CONNECTOR_NOTION_TOKEN') reconciliations++
      return secretValue(name)
    }
  } })
  assert.equal(reader.rt.holdsLock(), false)
  const readerScope = () => reader.rt.secretsView().find(secret => secret.name === name)?.scope
  assert.deepEqual(readerScope(), [main, second])
  assert.equal(await reader.rt.canUseSecret(name, main, main), false, 'the read-only reader cannot grant access')

  await nextTurn()

  const beforeReads = reconciliations
  notificationsLeft = notificationBudget
  for (let i = 0; i < 4; i++) assert.equal(reader.rt.secretValue(name) === value, true)
  await nextTurn()
  t.diagnostic(`reconciliations after four unchanged reads: ${reconciliations - beforeReads}`)
  assert.equal(reconciliations - beforeReads, 0, 'unchanged read-only reads enqueue no reconciliation')

  await writer.rt.secretEndpoint('secret-update', { name, scope: [second] })
  const beforeWithdrawal = reconciliations
  assert.equal(reader.rt.secretValue(name) === value, true, 'scope withdrawal leaves the same stored value')
  assert.deepEqual(readerScope(), [second], 'the reader sees the withdrawn Bot scope')
  assert.equal(await reader.rt.canUseSecret(name, main, main), false)
  assert.equal(await reader.rt.canUseSecret(name, second, second), false)
  await nextTurn()
  t.diagnostic(`reconciliations after scope withdrawal: ${reconciliations - beforeWithdrawal}`)
  assert.equal(reconciliations - beforeWithdrawal, 1, 'the real scope withdrawal notifies once')
})

test('legacy-delete-withheld-until-verified-cleanup', async t => {
  const { home, start } = teamFixture(t)
  const fixture = provider('file')
  const writer = await start(fixture.service)
  const name = 'LEGACY_DELETE'
  const legacyPath = join(home, 'secrets.json')
  const storePath = join(home, 'secret-store.json')
  const pendingPath = join(home, 'secret-store-pending.json')
  await writer.rt.secretEndpoint('secret-set', { name, value: canary(), scope: [] })
  const at = JSON.parse(readFileSync(storePath, 'utf8')).items[name].updatedAt
  writeFileSync(legacyPath, JSON.stringify({ version: 1, secrets: [
    { ...row(name, canary(), at, [main]), session: 'fixture-session' },
  ] }), { mode: 0o600 })
  separateWriterPid(t, home)
  const warm = await start(fixture.service)
  assert.equal(warm.rt.holdsLock(), false)
  assert.equal((await warm.view()).secretSources.store.conflicts.includes(name), true)

  const restore = failFileOp(t, 'unlinkSync', legacyPath, ([path]) => path)
  const deletion = await writer.call('secret-delete', { name, store: await writer.proof() })
  assert.equal(deletion.ok, false)
  assert.match(deletion.error.message, /Not saved; it applies until the app restarts/)
  assert.equal(existsSync(storePath), false, 'the last sealed row and its document were removed')
  assert.equal(existsSync(legacyPath), true, 'interruption hit the legacy cleanup boundary')
  assert.equal(JSON.parse(readFileSync(pendingPath, 'utf8')).entries.some(entry => entry.kind === 'legacy-delete' && entry.name === name), true)
  const restarted = await start(fixture.service)
  for (const reader of [warm, restarted]) {
    assert.equal(reader.rt.secretValue(name) === undefined, true)
    assert.equal(await reader.receives(main, name, undefined), true)
    assert.equal(reader.rt.capabilitySecretAvailable(name), false)
    assert.equal(reader.rt.secretsView().some(row => row.name === name && row.session === 'fixture-session'), false)
  }

  await restarted.close()
  await warm.close()
  await writer.close()
  restore()
  const changed = canary()
  writeFileSync(legacyPath, JSON.stringify({ version: 1, secrets: [row(name, changed, at + 1, [main])] }), { mode: 0o600 })
  const owner = await start(fixture.service)
  assert.equal((await owner.view()).secretSources.store.conflicts.includes(name), true)
  assert.equal(owner.rt.secretValue(name) === undefined, true)
  assert.equal(readFileSync(legacyPath, 'utf8').includes(changed), true, 'changed generation remains intact')
  assert.equal((await owner.call('secret-delete', { name, store: await owner.proof() })).ok, true)
  assert.equal(existsSync(legacyPath), false)
  assert.equal(JSON.parse(readFileSync(pendingPath, 'utf8')).entries.some(entry => entry.name === name), false)
  const successor = canary()
  assert.equal((await owner.call('secret-set', { name, value: successor, scope: [second], store: await owner.proof() })).ok, true)
  await owner.nameInChat(second, name)
  assert.equal(await owner.receives(main, name, undefined), true)
  assert.equal(await owner.receives(second, name, successor), true)
  await t.test('verified input authorizes the successor in each conversation', async () => {
    await owner.nameInChat(main, name)
    assert.equal(await owner.receives(main, name, successor), true)
    assert.deepEqual(owner.rt.secretsView().find(row => row.name === name).scope, [second])
  })

  const legacyOnly = 'LEGACY_ONLY'
  writeFileSync(legacyPath, JSON.stringify({ version: 1, secrets: [row(legacyOnly, canary(), at, [main])] }), { mode: 0o600 })
  const restoreLegacy = failFileOp(t, 'unlinkSync', legacyPath, ([path]) => path)
  assert.equal((await owner.call('secret-delete', { name: legacyOnly, store: await owner.proof() })).ok, false)
  const mark = JSON.parse(readFileSync(pendingPath, 'utf8')).entries.find(entry => entry.name === legacyOnly)
  assert.equal(mark.kind, 'legacy-delete')
  assert.equal(Object.hasOwn(mark, 'rowId'), false)
  assert.equal(owner.rt.secretValue(legacyOnly) === undefined, true)
  restoreLegacy()
  assert.equal((await owner.call('secret-delete', { name: legacyOnly, store: await owner.proof() })).ok, true)
})

function holdLegacyReplacementCleanup(t, home) {
  const { promise: cleaning, resolve: startCleanup } = Promise.withResolvers()
  const { promise: cleanupAllowed, resolve: allowCleanup } = Promise.withResolvers()
  const prefix = join(home, 'secrets.json.')
  const unlink = fsPromises.unlink
  let held = false
  const cleanup = t.mock.method(fsPromises, 'unlink', async file => {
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
      cleanup.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

test('resolving an interrupted legacy deletion keeps its old value masked until the save is confirmed', async t => {
  // On 822e40475 the in-window diagnostic-mask and model-field redaction assertions fail.
  const { home, start } = teamFixture(t)
  const fixture = provider('file')
  const writer = await start(fixture.service)
  const name = 'LEGACY_DELETE'
  const legacyPath = join(home, 'secrets.json')
  const storePath = join(home, 'secret-store.json')
  const pendingPath = join(home, 'secret-store-pending.json')
  await writer.rt.secretEndpoint('secret-set', { name, value: canary(), scope: [] })
  const at = JSON.parse(readFileSync(storePath, 'utf8')).items[name].updatedAt
  writeFileSync(legacyPath, JSON.stringify({ version: 1, secrets: [
    { ...row(name, canary(), at, [main]), session: 'fixture-session' },
  ] }), { mode: 0o600 })
  separateWriterPid(t, home)
  const warm = await start(fixture.service)
  assert.equal(warm.rt.holdsLock(), false)
  assert.equal((await warm.view()).secretSources.store.conflicts.includes(name), true)

  const restore = failFileOp(t, 'unlinkSync', legacyPath, ([path]) => path)
  const deletion = await writer.call('secret-delete', { name, store: await writer.proof() })
  assert.equal(deletion.ok, false)
  assert.match(deletion.error.message, /Not saved; it applies until the app restarts/)
  assert.equal(existsSync(storePath), false, 'the last sealed row and its document were removed')
  assert.equal(existsSync(legacyPath), true, 'interruption hit the legacy cleanup boundary')
  assert.equal(JSON.parse(readFileSync(pendingPath, 'utf8')).entries.some(entry => entry.kind === 'legacy-delete' && entry.name === name), true)
  const restarted = await start(fixture.service)
  for (const reader of [warm, restarted]) {
    assert.equal(reader.rt.secretValue(name) === undefined, true)
    assert.equal(await reader.receives(main, name, undefined), true)
    assert.equal(reader.rt.capabilitySecretAvailable(name), false)
    assert.equal(reader.rt.secretsView().some(row => row.name === name && row.session === 'fixture-session'), false)
  }

  await restarted.close()
  await warm.close()
  await writer.close()
  restore()
  const changed = canary()
  writeFileSync(legacyPath, JSON.stringify({ version: 1, secrets: [row(name, changed, at + 1, [main])] }), { mode: 0o600 })
  const owner = await start(fixture.service)
  assert.equal((await owner.view()).secretSources.store.conflicts.includes(name), true)
  assert.equal(owner.rt.secretValue(name) === undefined, true)

  assert.equal(owner.rt.connectorDiagnosticRedactor()(changed), '[secret:LEGACY_DELETE]')
  const successor = canary()
  const store = await owner.proof()
  const publication = holdLegacyReplacementCleanup(t, home)
  const setting = owner.call('secret-set', { name, value: successor, store })
  try {
    assert.equal(await Promise.race([publication.cleaning, setting.then(() => false)]), true)
    assert.deepEqual(JSON.parse(readFileSync(legacyPath, 'utf8')).secrets, [])
    assert.equal(owner.rt.secretStorePublishing(), true)
    assert.equal(owner.rt.capabilitySecretAvailable(name), false)
    assert.equal(owner.rt.connectorDiagnosticRedactor()?.(changed), '[secret:LEGACY_DELETE]')
    const messages = [{ role: 'user', content: [{ type: 'text', text: changed }] }]
    assert.equal(JSON.stringify(owner.rt.redactModelFields({ messages })).includes(changed), false)
    assert.equal(owner.rt.secretValue(name), undefined)
    publication.allowCleanup()
    assert.equal((await setting).ok, true)
    assert.equal(owner.rt.secretValue(name) === successor, true)
    assert.equal(owner.rt.connectorDiagnosticRedactor()(successor), '[secret:LEGACY_DELETE]')
  } finally {
    publication.allowCleanup()
    await Promise.allSettled([setting])
    publication.restore()
  }
})

test('settings-metadata-and-conflict-consent', async t => {
  const { home, start } = teamFixture(t)
  const legacyPath = join(home, 'secrets.json')
  const storePath = join(home, 'secret-store.json')
  const sessionId = 'fixture-session'
  const sessionName = 'MIGRATED_SESSION'
  const conflict = 'VALUE_CONFLICT'
  const first = canary()
  writeFileSync(legacyPath, JSON.stringify({ version: 1, secrets: [
    { ...row(sessionName, first, 1, [main]), session: sessionId },
  ] }), { mode: 0o600 })
  const writer = await start(provider('file').service)
  await until(() => !existsSync(legacyPath), 'Session migration finished')
  const operation = async (endpoint, data) => writer.call(endpoint, { ...data, store: await writer.proof() })
  const metadata = () => JSON.parse(readFileSync(storePath, 'utf8')).items[sessionName]
  assert.equal(metadata().session, sessionId)
  assert.deepEqual(metadata().scope, [main])
  assert.equal(await writer.receives(sessionId, sessionName, undefined), true)
  assert.equal((await operation('secret-update', { name: sessionName, purpose: 'Updated purpose' })).ok, true)
  assert.equal(metadata().session, sessionId)
  assert.deepEqual(metadata().scope, [main])
  for (const bot of [main, second]) assert.equal(await writer.receives(bot, sessionName, undefined), true)
  const next = canary()
  assert.equal((await operation('secret-set', { name: sessionName, value: next })).ok, true)
  assert.equal(writer.rt.secretValue(sessionName) === next, true)
  assert.equal(metadata().session, sessionId)
  assert.deepEqual(metadata().scope, [main])
  assert.equal(await writer.receives(sessionId, sessionName, undefined), true)

  await writer.rt.secretEndpoint('secret-set', { name: conflict, value: canary(), scope: [main] })
  const at = JSON.parse(readFileSync(storePath, 'utf8')).items[conflict].updatedAt
  writeFileSync(legacyPath, JSON.stringify({ version: 1, secrets: [row(conflict, canary(), at, [second])] }), { mode: 0o600 })
  assert.equal((await writer.view()).secretSources.store.conflicts.includes(conflict), true)
  const replacement = canary()
  assert.equal((await operation('secret-set', { name: conflict, value: replacement })).ok, true)
  assert.equal(writer.rt.secretValue(conflict) === replacement, true)
  assert.equal(await writer.receives(sessionId, conflict, undefined), true)
  for (const bot of [main, second]) assert.equal(Object.hasOwn(writer.env(bot), envName(conflict)), false)
  assert.equal((await operation('secret-update', { name: sessionName, scope: [second] })).ok, true)
  assert.equal(metadata().session, sessionId)
  assert.deepEqual(metadata().scope, [second])
  assert.equal(await writer.receives(second, sessionName, undefined), true)
  await writer.nameInChat(second, sessionName)
  assert.equal(await writer.receives(second, sessionName, next), true)
})

test('restrictive-effects-compose-until-durable', async t => {
  const { home, start } = teamFixture(t)
  const { service } = provider('file')
  const writer = await start(service)
  const name = 'TWO_BOTS'
  const removedName = 'WITHDRAW_KEY'
  const value = canary()
  const removedValue = canary()
  await writer.call('secret-set', { name, value, scope: [main, second], store: await writer.proof() })
  await writer.call('secret-set', { name: removedName, value: removedValue, scope: [], store: await writer.proof() })
  await writer.nameInChat(main, name + ' ' + removedName)
  await writer.nameInChat(second, name)
  assert.equal(await writer.receives(main, name, value), true)
  assert.equal(await writer.receives(second, name, value), true)
  assert.equal(await writer.receives(main, removedName, removedValue), true)
  const restore = failFileOp(t, 'renameSync', join(home, 'secret-store-pending.json'), ([, target]) => target)
  const withdrawal = await writer.call('secret-update', { name, scope: [second], store: await writer.proof() })
  assert.equal(withdrawal.ok, false)
  assert.match(withdrawal.error.message, /Not saved; it applies until the app restarts/)
  const restoreStore = failFileOp(t, 'renameSync', join(home, 'secret-store.json'), ([, target]) => target)
  const deletion = await writer.call('secret-delete', { name: removedName, store: await writer.proof() })
  assert.equal(deletion.ok, false)
  assert.match(deletion.error.message, /Not saved; it applies until the app restarts/)
  assert.equal(await writer.receives(main, name, value), true)
  assert.equal(await writer.receives(second, name, value), true)
  assert.equal(await writer.rt.canUseSecret(removedName, main, main), false)
  restoreStore()
  restore()

  await writer.rt.forgetBotSecrets(second)
  assert.deepEqual(writer.rt.secretsView().find(row => row.name === name).scope, [])
  assert.equal(await writer.receives(main, name, value), true)
  assert.equal(await writer.rt.canUseSecret(removedName, main, main), false)
  assert.equal((await writer.call('secret-delete', { name: removedName, store: await writer.proof() })).ok, true)
  await writer.close()
  const restarted = await start(service)
  assert.deepEqual(restarted.rt.secretsView().find(row => row.name === name).scope, [])
  assert.equal(await restarted.receives(main, name, undefined), true)
  assert.equal(await restarted.receives(second, name, undefined), true)
  assert.equal(restarted.rt.secretValue(removedName), undefined)
})

test('update-authenticates-before-provider-reads', async t => {
  const { home, start } = teamFixture(t)
  const fixture = provider('keychain')
  const target = join(home, 'secret-store.json')
  let owner = await start(fixture.service)
  await fixture.service.unlock()
  assert.equal((await owner.call('secret-import', {
    store: await owner.proof(), connection, items: selected(fixture),
  })).ok, true)
  const sourceId = (await owner.view()).secretSources.store.sources[0].id
  const base = await owner.proof()
  const reads = fixture.reads()
  const update = async (store = undefined) => owner.call('secret-import-update', { sourceId, store: store ?? await owner.proof() })
  await owner.close()

  fixture.service.silent = true
  owner = await start(fixture.service)
  const locked = await update()
  assert.equal(locked.ok, false)
  assert.match(locked.error.message, /Unlock the system keychain/)
  assert.equal(fixture.reads(), reads)

  await owner.close()
  fixture.service.silent = false
  const original = readFileSync(target)
  const changed = JSON.parse(original)
  changed.items.COPY_A.item = changed.items.COPY_B.item
  writeFileSync(target, JSON.stringify(changed), { mode: 0o600 })
  owner = await start(fixture.service)
  const damaged = await update()
  assert.equal(damaged.ok, false)
  assert.match(damaged.error.message, /encrypted secrets could not be read/)
  assert.equal(fixture.reads(), reads)
  const stale = await update(base)
  assert.equal(stale.ok, false)
  assert.match(stale.error.message, /secrets changed/)
  assert.equal(fixture.reads(), reads)

  writeFileSync(target, original, { mode: 0o600 })
  const recovered = await update()
  assert.equal(recovered.ok && recovered.value.copied === 2, true)
  assert.equal(fixture.reads(), reads + 2)
  const read = fixture.service.read
  const blocked = pause(), release = pause()
  fixture.service.read = async (...args) => {
    blocked.resolve()
    await release.ready
    return read(...args)
  }
  const updating = update()
  await blocked.ready
  try {
    const edited = JSON.parse(readFileSync(target))
    edited.items.COPY_B.field = 'login.username'
    writeFileSync(target, JSON.stringify(edited), { mode: 0o600 })
  } finally { release.resolve() }
  assert.equal((await updating).ok, false)
  assert.equal(fixture.reads(), reads + 3, 'a changed snapshot stops the next prepared read')

  await owner.close()
  fixture.service.silent = true
  owner = await start(fixture.service)
  const removed = await owner.call('secret-import-remove', { sourceId, store: await owner.proof() })
  assert.equal(removed.ok && removed.value.removed === 2, true)
  assert.equal(fixture.reads(), reads + 3)
  assert.equal((await owner.view()).secretSources.store.sources.length, 0)
})

test('detach-withdraws-file-backed-projections', async t => {
  const { start } = teamFixture(t)
  const { service } = provider('file')
  const agents = new Map()
  const writer = await start(service, { lifecycle: true, agents })
  const shellName = 'DETACH_SHELL'
  const sessionName = 'DETACH_SESSION'
  const value = canary()
  const sessionValue = canary()
  assert.equal((await writer.call('secret-set', { name: shellName, value, scope: [main], store: await writer.proof() })).ok, true)
  assert.equal((await writer.call('secret-set', { name: sessionName, value: sessionValue, scope: [second], store: await writer.proof() })).ok, true)
  await writer.nameInChat(main, shellName)
  await writer.nameInChat(second, sessionName)
  assert.equal(writer.rt.capabilitySecretAvailable(shellName), true, 'the shell key was saved')
  assert.equal((await writer.rt.humanSecretAdmission.grantsFor(main)).has(shellName), true, 'the shell key was admitted')
  assert.equal(await writer.receives(main, shellName, value), true)
  assert.equal(await writer.rt.canUseSecret(sessionName, second, second), true)
  assert.equal(await writer.rt.canUseSecret(sessionName, main, main), false)
  const exposed = pause(), release = pause()
  const outcome = writer.shell(main, shellName, async values => {
    const carried = values[envName(shellName)]
    exposed.resolve()
    await release.ready
    return textTool(carried)
  })
  await Promise.race([exposed.ready, outcome.then(() => assert.fail('the shell callback was not reached'))])
  try {
    writer.detachVault()
    assert.equal(await writer.receives(main, shellName, undefined), true)
    assert.equal(writer.rt.capabilitySecretAvailable(sessionName), false)
    assert.equal(await writer.rt.canUseSecret(sessionName, second, second), false)
    assert.equal(writer.rt.redactModelFields({ system: value }).system.includes(value), false)
  } finally { release.resolve() }
  assert.equal(JSON.stringify(await outcome).includes(value), false)
  assert.equal(writer.rt.redactModelFields({ system: value }).system === value, true)
  assert.equal((await writer.view()).secretSources.store.keyStore, 'file')
  writer.attachVault(service)
  await until(() => writer.rt.capabilitySecretAvailable(shellName), 'the key becomes available after Vault reattach')
  assert.equal(await writer.receives(main, shellName, value), true)
  assert.equal(await writer.rt.canUseSecret(sessionName, second, second), true)
  await writer.close()
  // Replay the same DSH session histories against a newly loaded file-backed store.
  const disabled = await start(undefined, { agents })
  assert.equal(await disabled.receives(main, shellName, undefined), true)
  assert.equal(disabled.rt.capabilitySecretAvailable(sessionName), false)
  assert.equal(await disabled.rt.canUseSecret(sessionName, second, second), false)
  await disabled.close()
  const fresh = await start(service, { agents })
  assert.equal(await fresh.receives(main, shellName, value), true)
  assert.equal(await fresh.rt.canUseSecret(sessionName, second, second), true)
})
