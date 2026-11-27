import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { captureWaterfall } from './support/capture-waterfall.js'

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

async function host(home, service, window) {
  let route, shellEnv
  const history = []
  const serviceSet = {
    secretSources: service,
    shellEnv: { register(entry) { shellEnv = entry; return () => { shellEnv = undefined } } },
  }
  const ctx = fakeContext({ services: serviceSet })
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
  const engine = id => ({ id, session: { id, header: { id, cwd: home } } })
  const env = id => shellEnv?.resolve({ agent: engine(id), arguments: {} }) ?? {}
  async function shell(id, body) {
    const exec = { agent: engine(id), name: 'bash', arguments: { command: 'fixture shell', workdir: home } }
    const output = await tools.waterfall(ctx, 'tools/execute', exec, () => body(env(id)))
    history.push(output)
    for await (const _ of ctx.llm.stream({ messages: [{ role: 'tool', content: output.content }] })) void _
    return output
  }
  const ask = name => rt.teamTools.find(tool => tool.name === 'request_secret')
    .execute({ name, purpose: 'Fixture operation' }, { agent: engine(main), callId: 'fixture-secret-request', concludeTurn() {} })
  return { rt, call, view, proof, env, shell, ask, history, warnings, requests, close }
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
    assert.equal(typeof initial.secretSources?.store?.storeId, 'string', 'the Settings store identity is available before the first write')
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
    assert.equal((await hostRun.view()).secretSources.store.conflicts.includes('CONFLICT'), true)
    assert.equal(hostRun.env(second)[envName('TYPED')] === typed, true, 'Bot 2 has access before any revocation')
    assert.equal(Object.hasOwn(hostRun.env(second), envName('CONFLICT')), false)
    assert.equal(await fixture.service.unlock().then(answer => answer.ok), true)
    const body = { store: await hostRun.proof(), connection, items: selected(fixture) }
    assert.equal((await hostRun.call('secret-import', body, { proof: false })).ok, false)
    assert.equal((await hostRun.call('secret-import', { ...body, items: [{ ...body.items[0], field: '' }] })).ok, false)
    assert.equal(fixture.reads(), 0)
    const imported = await hostRun.call('secret-import', body)
    assert.equal(imported.ok, true, 'the selected-only copy operation succeeds through the desktop route')
    assert.equal(imported.value.copied, 2)
    assert.equal(Object.hasOwn(hostRun.env(main), envName('COPY_A')), false, 'the shell has no grant before the card')
    assert.match(await hostRun.ask('COPY_A'), /card asking the user to let/)
    const card = (await hostRun.view()).secretRequests[main].find(request => request.status === 'pending')
    assert.equal(card?.kind, 'allow')
    assert.equal((await hostRun.call('secret-allow', { requestId: card.id, store: await hostRun.proof() })).ok, true)
    assert.equal(hostRun.env(main)[envName('COPY_A')] === first, true)
    assert.equal(Object.hasOwn(hostRun.env(second), envName('COPY_A')), false)
    const sourceId = (await hostRun.view()).secretSources.store.sources[0].id
    const start = pause(), release = pause()
    const pending = hostRun.shell(main, async values => {
      start.resolve()
      await release.ready
      return textTool(values[envName('COPY_A')])
    })
    await start.ready
    const replacement = canary()
    fixture.items.get('COPY_A').secret = replacement
    try {
      assert.equal((await hostRun.call('secret-import-update', { store: await hostRun.proof(), sourceId })).ok, true)
    } finally { release.resolve() }
    assert.equal(JSON.stringify(await pending).includes(first), false, 'the retired value is masked in the saved tool result')
    assert.equal(hostRun.env(main)[envName('COPY_A')] === replacement, true)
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
    const rejected = hostRun.shell(main, async values => {
      exposed.resolve()
      await stop.ready
      const error = new Error(values[envName('COPY_A')])
      error.name = 'AbortError'
      throw error
    }).then(() => false, error => error.name === 'AbortError' && !error.message.includes(replacement))
    await exposed.ready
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
    assert.equal(Object.hasOwn(hostRun.env(second), envName('TYPED')), false)
    assert.equal(hostRun.env(main)[envName('TYPED')] === typed, true)
    assert.equal((await hostRun.call('secret-delete', { name: 'CONFLICT', store: await hostRun.proof() })).ok, true)
    assert.equal(existsSync(legacyPath), false)
    fixture.service.silent = false
    const reads = fixture.reads()
    assert.equal((await hostRun.call('secret-import', body)).ok, false)
    assert.equal(fixture.reads(), reads, 'a superseded import made no provider read')
    assert.equal((await hostRun.call('secret-import-remove', { sourceId, store: await hostRun.proof() })).ok, true)
    assert.equal(Object.hasOwn(hostRun.env(main), envName('COPY_A')), false)
    assert.equal(hostRun.env(main)[envName('TYPED')] === typed, true)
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
  assert.equal(Object.hasOwn(hostRun.env(main), envName('COPY_A')), false)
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
  const fs = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const rename = fs.rename
  const target = join(home, 'secret-store.json')
  const failed = t.mock.method(fs, 'rename', (...args) => {
    if (args[1] === target) throw Object.assign(new Error('fixture store rename refused'), { code: 'EIO' })
    return rename(...args)
  })
  syncBuiltinESMExports()
  try {
    assert.equal((await hostRun.call('secret-set', {
      store: await hostRun.proof(), requestId: request.id, value: canary(),
    })).ok, false)
  } finally {
    failed.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(existsSync(target), false)
  assert.equal(Object.hasOwn(hostRun.env(main), envName('NEW_TYPED')), false)
  assert.equal((await hostRun.view()).secretRequests[main].find(card => card.id === request.id).status, 'pending')
})
