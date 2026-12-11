import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import os, { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as immediate } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { createGateway } from '../src/host/connectors/gateway.js'
import { CONNECTOR_KEY, CREDENTIAL_UNAVAILABLE, KEY_ERROR } from '../src/host/connectors/credential-key.js'
import { fakeContext } from './fake-ctx.js'
import { activationIds, rosterBytes } from './fixtures/w1-format-profile.mjs'

const transportCleanups = new WeakMap()
function afterFixture(t, cleanup) {
  const cleanups = transportCleanups.get(t)
  if (cleanups === undefined) t.after(cleanup)
  else cleanups.push(cleanup)
}

// Exercise the real gateway routing without opening sockets or resolving names.
function transport(t) {
  const requests = []
  const listeners = []
  const io = { listeners, requests, error: undefined }
  t.mock.method(http, 'createServer', listener => {
    listeners.push(listener)
    return Object.assign(new EventEmitter(), {
      listen: (_port, _host, ready) => ready(),
      address: () => ({ port: 12345 }),
      close: done => done(),
    })
  })
  for (const protocol of [http, https]) {
    t.mock.method(protocol, 'request', (url, options, response) => {
      requests.push({ protocol, url: String(url), headers: options.headers })
      if (io.error !== undefined) throw io.error(options.headers)
      return Object.assign(new EventEmitter(), { end: () => {
        response(Object.assign(Readable.from(['ok']), { statusCode: 200, headers: {} }))
      } })
    })
  }
  syncBuiltinESMExports()
  const cleanups = []
  transportCleanups.set(t, cleanups)
  t.after(async () => {
    try {
      for (const cleanup of cleanups) await cleanup()
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }
  })
  return io
}

function lateVault(ctx) {
  let accept
  ctx.inject = (names, mount) => {
    if (Array.isArray(names) && names.length === 1 && names[0] === 'secretSources') {
      accept = service => {
        let retire
        mount({
          secretSources: service,
          effect(setup) {
            retire = setup()
            if (typeof retire === 'function') ctx.effect(() => retire)
          },
        })
        return retire
      }
    }
  }
  return () => accept({})
}

async function closeRuntime(ctx, rt, retireVault) {
  rt?.dispose()
  try {
    if (retireVault !== undefined) {
      // Retirement queues a reconciliation. Let it finish before closing the gateway.
      retireVault()
      await rt.connectorStateChanged()
    }
  } finally {
    await ctx.dispose()
  }
}

async function team(t, extra = {}, learning, { load = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-connector-security-'))
  const runtimes = []
  afterFixture(t, async () => {
    for (const close of runtimes.reverse()) await close()
    rmSync(home, { recursive: true, force: true })
  })
  const path = join(home, 'state.json')
  const bot = id => ({ id, sessionId: id, name: id, role: 'Reader', instructions: '', createdAt: 1 })
  writeFileSync(path, JSON.stringify({
    version: 2, mainBotIds: ['m1'], revision: 1, bots: { m1: bot('m1') },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {}, ...extra,
  }))
  if (learning !== undefined) {
    mkdirSync(join(home, 'learning'))
    writeFileSync(join(home, 'learning', 'state.json'), JSON.stringify(learning))
  }
  const open = async (options = {}) => {
    const ctx = fakeContext({ services: { loader: { import: async () => ({ name: 'mcp', apply() {} }) } } })
    const register = ctx.connection.fetch.register
    let route
    ctx.connection.fetch.register = options => {
      if (options.path === '/api/omni-ui') route = options
      return register(options)
    }
    const post = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }),
    }))).json()
    const mounts = []
    const warnings = []
    ctx.plugin = (_plugin, config) => {
      mounts.push(config)
      return { await: async () => options.start?.(config), dispose: () => options.dispose?.(config) }
    }
    const attach = lateVault(ctx)
    let rt, retireVault, closing
    const close = () => (closing ??= closeRuntime(ctx, rt, retireVault))
    runtimes.push(close)
    rt = createRuntime(ctx, { home, github: false, ...options.config })
    retireVault = attach()
    rt.warn = (...args) => warnings.push(args)
    await rt.load()
    await rt.loadSecrets()
    return { ctx, rt, close, mounts, warnings, post, call: (name, body) => rt.connectorEndpoint(`connector-${name}`, body) }
  }
  const first = load ? await open() : {}
  return { ...first, home, path, open }
}

function importFrom(t, home, servers) {
  t.mock.method(os, 'homedir', () => home)
  t.mock.method(os, 'platform', () => 'linux')
  syncBuiltinESMExports()
  mkdirSync(join(home, '.cursor'), { recursive: true })
  writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: servers }))
  return name => ({ items: [{ source: 'cursor', name }] })
}

async function dispatch(io, url) {
  const gw = createGateway({ credential: () => ({ url, headers: {} }), readOnly: () => false })
  await gw.listen()
  try {
    return await dispatchTo(io, gw, 'svc')
  } finally { await gw.close() }
}

async function dispatchTo(io, gw, id) {
  const req = Object.assign(new EventEmitter(), {
    method: 'GET', url: new URL(gw.urlFor(id)).pathname, headers: { authorization: gw.headers().Authorization },
  })
  const res = new PassThrough()
  res.writeHead = status => { res.statusCode = status }
  io.listeners.at(-1)(req, res)
  let body = ''
  for await (const chunk of res) body += chunk
  return { status: res.statusCode, body }
}

const onDisk = path => JSON.parse(readFileSync(path, 'utf8'))
const envValue = (saved, id, name = 'TOKEN') => saved.connectors[id].custom.env[name]
const fakeValue = ['fixture', 'credential9'].join('-')

test('both output hooks mask connector credential literals with an empty Secrets store', async (t) => {
  transport(t)
  const legacy = { custom: { name: 'Legacy', command: 'mcp', env: { TOKEN: 'legacy-env-value' } } }
  const { ctx, rt, call } = await team(t, { connectors: { legacy } })
  await call('add', { name: 'Remote', url: 'https://mcp.example.test', headers: {
    'x-aUtH': '$DSH_SECRET_EXISTING manual-header-value',
    Authorization: 'Bearer literal-bearer-token',
    'Proxy-Authorization': 'bAsIc bGl0ZXJhbDpwYXNz',
  } })
  await call('add', { name: 'Local', command: 'mcp', env: { password: ['manual', 'env', 'value'].join('-') } })
  assert.deepEqual(rt.secretsView(), [])
  const plain = [
    'legacy-env-value', 'manual-header-value', 'manual-env-value',
    'Bearer literal-bearer-token', 'literal-bearer-token', 'bAsIc bGl0ZXJhbDpwYXNz', 'bGl0ZXJhbDpwYXNz',
  ].join(' | ')
  const masked = [
    'CONNECTOR_LEGACY_TOKEN', 'CONNECTOR_REMOTE_HEAD_X_AUTH', 'CONNECTOR_LOCAL_PASSWORD',
    'CONNECTOR_REMOTE_HEAD_AUTHORIZATION', 'CONNECTOR_REMOTE_HEAD_AUTHORIZATION',
    'CONNECTOR_REMOTE_HEAD_PROXY_AUTHORIZATION', 'CONNECTOR_REMOTE_HEAD_PROXY_AUTHORIZATION',
  ].map(name => `[secret:${name}]`).join(' | ')
  const execute = ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult')
  const result = await execute({}, async () => ({ content: [{ type: 'text', text: plain }] }))
  assert.equal(result.content[0].text, masked)

  const stream = ctx.listeners.get('llm/stream').find(listener => listener.name === 'redactModelRequest')
  ctx.llm.stream = request => stream(request, () => request)
  const sent = ctx.llm.stream({ messages: [{ role: 'user', content: plain }], system: plain })
  assert.equal(sent.messages[0].content, masked)
  assert.equal(sent.system, masked)
})

test('padded connector headers are masked in both raw and trimmed form', async (t) => {
  transport(t)
  const { ctx, rt, call } = await team(t)
  const header = '  header-token9  '
  await call('add', { name: 'Remote', url: 'https://mcp.example.test', headers: { 'X-API-Key': header } })
  assert.equal(rt.connectorsInternals.upstreamOf('remote').headers['X-API-Key'], header)

  const execute = ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult')
  const result = await execute({}, async () => ({ value: header, trimmed: header.trim() }))
  const label = '[secret:CONNECTOR_REMOTE_HEAD_X_API_KEY]'
  assert.deepEqual(result, { value: label, trimmed: label })
})

test('connector masking preserves ordinary words and masks credential-shaped values', async (t) => {
  // A clearly fake, low-entropy fixture built at run time (no literal credential in the source).
  const fakeLong = ['abcdefgh', 'ijklmnoq'].join('')
  transport(t)
  const legacy = { custom: { name: 'Legacy', command: 'mcp', env: {
    AUTH_MODE: 'production', AUTH_STAGE: 'staging', AUTH_STATUS: 'enabled',
    TOKEN_DESCRIPTION: 'a long description', TOKEN_NUMBER: '12345678',
    TOKEN: 'token123', PASSWORD: fakeLong,
  } } }
  const { ctx } = await team(t, { connectors: { legacy } })
  const plain = 'Deploy to production | staging | enabled | a long description | 12345678'
  const credentials = `token123 | ${fakeLong}`
  const masked = '[secret:CONNECTOR_LEGACY_TOKEN] | [secret:CONNECTOR_LEGACY_PASSWORD]'
  const execute = ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult')
  assert.deepEqual(await execute({}, async () => ({ plain, credentials })), { plain, credentials: masked })

  const stream = ctx.listeners.get('llm/stream').find(listener => listener.name === 'redactModelRequest')
  ctx.llm.stream = request => stream(request, () => request)
  const sent = ctx.llm.stream({ messages: [{ role: 'user', content: plain }], system: credentials })
  assert.equal(sent.messages[0].content, plain)
  assert.equal(sent.system, masked)
})

test('editing or removing a connector refreshes its output mask immediately', async (t) => {
  transport(t)
  const { ctx, rt, call } = await team(t)
  await call('add', { name: 'First', command: 'mcp', env: { TOKEN: 'first-token1' } })
  await call('add', { name: 'Second', command: 'mcp', env: { TOKEN: 'second-token2' } })
  const execute = ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult')
  const value = 'first-token1 | edited-token3 | second-token2'
  const masked = () => execute({}, async () => ({ value }))
  const before = await masked()
  rt.state.connectors.first.custom.env.TOKEN = 'edited-token3'
  const edited = await masked()
  await call('remove', { id: 'first' })
  const removed = await masked()
  assert.deepEqual([before.value, edited.value, removed.value], [
    '[secret:CONNECTOR_FIRST_TOKEN] | edited-token3 | [secret:CONNECTOR_SECOND_TOKEN]',
    'first-token1 | [secret:CONNECTOR_FIRST_TOKEN] | [secret:CONNECTOR_SECOND_TOKEN]',
    'first-token1 | edited-token3 | [secret:CONNECTOR_SECOND_TOKEN]',
  ])
})

test('manual add preserves settings and learning keeps an ordinary credential-shaped value', async (t) => {
  transport(t)
  const proposal = { kind: 'skill', botId: 'm1', content: 'Deploy to production or staging.' }
  const legacy = { custom: { name: 'Legacy', command: 'mcp', env: { AUTH_MODE: 'production' } } }
  const { rt, call, mounts, path } = await team(t, { connectors: { legacy } }, { proposals: { release: proposal } })
  await rt.secretEndpoint('secret-set', { name: 'EXISTING', value: 'saved-credential', scope: 'all' })
  const headers = { Authorization: 'Bearer $DSH_SECRET_EXISTING', 'X-Mode': ' one ', X_Mode: 'two' }
  const env = { TOKEN: '$DSH_SECRET_EXISTING', SHORT_TOKEN: 'short7!', DEBUG: '0', EMPTY: '', LONG: 'x'.repeat(16_385) }
  await call('add', { name: 'Remote', url: 'https://mcp.example.test', headers })
  await call('add', { name: 'Local', command: 'mcp', env })
  const { connectors } = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(connectors.remote.custom.headers, headers)
  assert.deepEqual(connectors.local.custom.env, env)
  assert.equal(rt.connectorsInternals.upstreamOf('remote').headers.Authorization, 'Bearer saved-credential')
  assert.deepEqual(mounts.find(mount => mount.serverName === 'local').env, { ...env, TOKEN: 'saved-credential' })
  assert.deepEqual(rt.secretsView().map(secret => secret.name), ['EXISTING'])
  assert.equal(rt.redactSecretsAnywhere('production two short7! Bearer'), 'production two short7! Bearer')
  assert.deepEqual(rt.learningView(), { m1: [proposal] })
})

test('add, import and dispatch reject non-loopback HTTP and URL userinfo', async (t) => {
  const io = transport(t)
  const { call, home, rt } = await team(t)
  const urls = [
    'http://localhost.example.test/mcp', 'http://127.example.test/mcp', 'http://192.0.2.1/mcp',
    'http://localhost@127.0.0.1/mcp', 'https://user:pass@example.test/mcp', 'http://@localhost/mcp',
    'https://:@example.test/mcp',
  ]
  const servers = Object.fromEntries(urls.map((url, i) => [`bad-${i}`, { url }]))
  const ipv6 = 'http://[0:0:0:0:0:0:0:1]:8000/mcp'
  servers.ipv6 = { url: ipv6 }
  const pick = importFrom(t, home, servers)
  for (const [i, url] of urls.entries()) {
    const name = `bad-${i}`
    await assert.rejects(call('add', { name, url }), /https/)
    await assert.rejects(call('import', pick(name)), /https/)
    assert.equal(rt.state.connectors?.[name], undefined)
    assert.deepEqual(await dispatch(io, url), { status: 502, body: JSON.stringify({ error: 'connector address must be https' }) })
  }
  assert.deepEqual(io.requests, [])
  assert.ok((await call('add', { name: 'IPv6', url: ipv6 })).connectors.some(row => row.id === 'ipv6'))
  assert.equal((await call('import', pick('ipv6'))).created.length, 1)
  assert.deepEqual(await dispatch(io, ipv6), { status: 200, body: 'ok' })
  assert.equal(io.requests.at(-1).protocol, http)
})

test('add, import and dispatch accept HTTPS, localhost and IPv4 loopback', async (t) => {
  const io = transport(t)
  const { call, home } = await team(t)
  const urls = [
    'https://mcp.example.test/mcp', 'http://localhost:8000/mcp', 'http://localhost.:8000/mcp',
    'http://127.99.1.2:8000/mcp',
  ]
  const servers = Object.fromEntries(urls.map((url, i) => [`good-${i}`, { serverUrl: url }]))
  const pick = importFrom(t, home, servers)
  for (const [name, { serverUrl: url }] of Object.entries(servers)) {
    assert.ok((await call('add', { name, url })).connectors.some(row => row.id === name))
    assert.equal((await call('import', pick(name))).created.length, 1)
    assert.deepEqual(await dispatch(io, url), { status: 200, body: 'ok' })
    assert.equal(io.requests.at(-1).protocol, new URL(url).protocol === 'http:' ? http : https)
  }
})

test('queued connector reconciliation does not open a gateway after disposal', async t => {
  const io = transport(t)
  const remote = { custom: { name: 'Remote', url: 'https://mcp.example.test' } }
  const { ctx, rt } = await team(t, { connectors: { remote } })
  await rt.connectorStateChanged()
  assert.equal(io.listeners.length, 1)
  assert.equal(rt.secretSourcesPresent(), true)

  const queued = rt.connectorStateChanged()
  rt.dispose()
  await ctx.dispose()
  await queued
  await immediate()
  assert.equal(rt.secretSourcesPresent(), false)
  assert.equal(io.listeners.length, 1)
})

test('connector snapshots keep credentials encrypted at rest and preserve settings through restart', async (t) => {
  const io = transport(t)
  const { home, path, open } = await team(t, {}, undefined, { load: false })
  const legacyObject = { enc: 'v1', kid: '1'.repeat(16), iv: 'AAAAAAAAAAAAAAAA', data: 'YQ==', tag: 'AAAAAAAAAAAAAAAAAAAAAA==', parts: [null] }
  const mixed = `  Bearer ${fakeValue}  $DSH_SECRET_REF  extra text repeats ${fakeValue}  `
  const headers = { Authorization: mixed, 'X-Mode': ' one ', 'X-Token': legacyObject, 'X-Secret': 'Bearer $DSH_SECRET_REF' }
  const env = { TOKEN: `${fakeValue}-env`, AUTH_MODE: 'production', OBJECT_TOKEN: { literal: 'a setting' } }
  const baseline = { version: 2, connectors: {
    remote: { custom: { name: 'Remote', url: 'https://mcp.example.test', headers } },
    local: { custom: { name: 'Local', command: 'mcp', env } },
  } }
  assert.equal(onDisk(path).version, 2)
  writeFileSync(path, JSON.stringify({ ...onDisk(path), ...baseline }))
  const writer = await open()
  const loaded = onDisk(path)
  if (loaded.positions === 1) {
    assert.equal(loaded.version, 5)
    assert.deepEqual(loaded.stateActivations, ['w1-positions-v1'])
  } else {
    assert.ok([2, 3].includes(loaded.version))
    assert.equal(loaded.stateActivations, undefined)
  }
  if (loaded.version !== 2) assert.equal(readFileSync(path, 'utf8').includes(fakeValue), false)
  assert.deepEqual(writer.rt.state.connectors, baseline.connectors)
  await writer.call('set', { id: 'remote', readOnly: true })
  await writer.rt.secretEndpoint('secret-set', { name: 'REF', value: 'before-rotation', scope: [] })
  const saved = onDisk(path)
  assert.equal(saved.version, saved.positions === 1 ? 5 : 3)
  if (loaded.positions === 1) assert.deepEqual(saved.stateActivations, loaded.stateActivations)
  const key = join(home, CONNECTOR_KEY)
  if (process.platform !== 'win32') assert.equal(statSync(key).mode & 0o777, 0o600)
  const keyBytes = readFileSync(key)
  assert.equal(keyBytes.length, 32)
  const kid = createHash('sha256').update(keyBytes).digest('hex').slice(0, 16)
  const envelope = saved.connectors.remote.custom.headers.Authorization
  assert.equal(readFileSync(path, 'utf8').includes(fakeValue), false)
  assert.deepEqual(envelope.parts, [null, '$DSH_SECRET_REF', null])
  for (const field of [envelope, envValue(saved, 'local')]) {
    assert.equal(field.enc, 'v1')
    assert.equal(field.kid, kid)
    assert.equal(Buffer.from(field.iv, 'base64').length, 12)
    assert.equal(Buffer.from(field.tag, 'base64').length, 16)
  }
  assert.equal(saved.connectors.remote.custom.headers['X-Secret'], headers['X-Secret'])
  assert.equal(saved.connectors.remote.custom.headers['X-Mode'], headers['X-Mode'])
  assert.equal(saved.connectors.local.custom.env.AUTH_MODE, env.AUTH_MODE)
  await writer.rt.save()
  assert.notEqual(envValue(onDisk(path), 'local').iv, envValue(saved, 'local').iv)
  assert.deepEqual(readFileSync(key), keyBytes)
  await writer.close()
  const reader = await open()
  await reader.rt.secretEndpoint('secret-set', { name: 'REF', value: 'after-rotation', scope: [] })
  await reader.call('retry', { id: 'remote' })
  const restarted = onDisk(path)
  if (typeof reader.rt.positionReadiness === 'function') {
    assert.equal(restarted.positions, 1)
    assert.equal(restarted.version, 5)
    assert.deepEqual(restarted.stateActivations, ['w1-positions-v1'])
  } else {
    assert.equal(restarted.version, 3)
    assert.equal(restarted.stateActivations, undefined)
  }
  assert.equal(restarted.connectors.remote.readOnly, true)
  assert.equal(readFileSync(path, 'utf8').includes(fakeValue), false)
  assert.equal(readFileSync(key).equals(keyBytes), true)
  assert.deepEqual(reader.rt.state.connectors.remote.custom.headers, headers)
  assert.deepEqual(reader.mounts.find(mount => mount.serverName === 'local').env, { ...env, OBJECT_TOKEN: '[object Object]' })
  assert.deepEqual(await dispatchTo(io, reader.rt.connectorsInternals.gateways.gw, 'remote'), { status: 200, body: 'ok' })
  assert.equal(io.requests.at(-1).headers.Authorization, mixed.replace('$DSH_SECRET_REF', 'after-rotation'))
  const execute = reader.ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult')
  assert.deepEqual(await execute({}, async () => ({ value: env.TOKEN })), { value: '[secret:CONNECTOR_LOCAL_TOKEN]' })
})

test('state saves retain the committed envelope and connector writes require encryption', async (t) => {
  transport(t)
  const { home, path, rt, call, mounts } = await team(t)
  await call('add', { name: 'Local', command: 'mcp', env: { TOKEN: fakeValue } })
  const key = join(home, CONNECTOR_KEY)
  const envelope = envValue(onDisk(path), 'local')
  rmSync(key)
  rt.state.prefs.marker = 'ordinary save'
  await rt.save()
  assert.deepEqual(envValue(onDisk(path), 'local'), envelope)
  await rt.saveCopy(copy => { copy.prefs.marker = 'eager copy' })
  assert.equal(onDisk(path).prefs.marker, 'eager copy')
  assert.deepEqual(envValue(onDisk(path), 'local'), envelope)
  await rt.saveCopy(copy => { copy.prefs.marker = 'deferred copy' }, { afterWrite: () => {} })
  assert.equal(onDisk(path).prefs.marker, 'deferred copy')
  assert.deepEqual(envValue(onDisk(path), 'local'), envelope)
  const saved = readFileSync(path)
  await assert.rejects(call('add', { name: 'New', command: 'mcp', env: { TOKEN: `${fakeValue}-new` } }), { message: KEY_ERROR })
  await assert.rejects(rt.saveCopy(copy => { copy.connectors.local.custom.env.TOKEN = `${fakeValue}-edit` }, {
    afterWrite: () => assert.fail('unexpected connector edit'),
  }), { message: KEY_ERROR })
  assert.deepEqual(readFileSync(path), saved)
  assert.equal(rt.state.connectors.new, undefined)
  assert.equal(rt.state.connectors.local.custom.env.TOKEN, fakeValue)
  assert.equal(mounts.some(mount => mount.serverName === 'new'), false)
  assert.equal(existsSync(key), false)
})

test('credentials authenticate their field and key, with independent connector recovery', async (t) => {
  const io = transport(t)
  const { close, home, path, call, open } = await team(t)
  await call('add', { name: 'Moved header', url: 'https://mcp.example.test', headers: { TOKEN: fakeValue } })
  await call('add', { name: 'Moved env', command: 'mcp', env: { TOKEN: fakeValue } })
  await call('add', { name: 'Wrong key', command: 'mcp', env: { TOKEN: fakeValue } })
  await call('add', { name: 'Malformed', command: 'mcp', env: { TOKEN: fakeValue } })
  await call('add', { name: 'Recovery', command: 'mcp', env: { TOKEN: fakeValue } })
  await call('add', { name: 'Sibling', command: 'mcp', env: { TOKEN: 'unavailable' } })
  await close()
  const saved = onDisk(path)
  const rows = saved.connectors
  const headers = rows['moved-header'].custom.headers
  headers.OTHER_TOKEN = headers.TOKEN
  delete headers.TOKEN
  const moved = rows['moved-env'].custom
  moved.headers = { TOKEN: moved.env.TOKEN }
  delete moved.env.TOKEN
  rows['wrong-key'].custom.env.TOKEN.kid = '0'.repeat(16)
  rows.malformed.custom.env.TOKEN.iv = 'invalid'
  writeFileSync(path, JSON.stringify(saved))
  const key = join(home, CONNECTOR_KEY)
  renameSync(key, `${key}.saved`)
  const writer = await open()
  const view = await writer.call('retry', { id: 'sibling' })
  for (const id of ['moved-header', 'moved-env', 'wrong-key', 'malformed', 'recovery']) {
    assert.equal(view.connectors.find(row => row.id === id).error, CREDENTIAL_UNAVAILABLE)
    assert.equal(writer.mounts.some(mount => mount.serverName === id), false)
  }
  assert.equal(writer.mounts.find(mount => mount.serverName === 'sibling').env.TOKEN, 'unavailable')
  assert.throws(() => writer.rt.connectorsInternals.upstreamOf('moved-header'), { message: CREDENTIAL_UNAVAILABLE })
  assert.deepEqual(io.requests, [])
  await writer.rt.save()
  assert.deepEqual(onDisk(path).connectors, rows)
  renameSync(`${key}.saved`, key)
  const recovered = await writer.call('retry', { id: 'recovery' })
  assert.equal(recovered.connectors.find(row => row.id === 'recovery').state, 'ready')
  for (const id of ['moved-header', 'moved-env', 'wrong-key', 'malformed']) {
    assert.equal(recovered.connectors.find(row => row.id === id).error, CREDENTIAL_UNAVAILABLE)
  }
  const removed = await writer.call('remove', { id: 'wrong-key' })
  assert.equal(removed.connectors.some(row => row.id === 'wrong-key'), false)
  const replaced = await writer.call('add', { name: 'Wrong key', command: 'mcp', env: { TOKEN: `${fakeValue}-replacement` } })
  assert.equal(replaced.connectors.find(row => row.id === 'wrong-key').state, 'ready')
  assert.equal(JSON.stringify(replaced).includes(fakeValue), false)
  assert.equal(envValue(onDisk(path), 'wrong-key').enc, 'v1')
})

test('Settings directs users to restore the key and retry without recreating the connector', async (t) => {
  transport(t)
  const { close, home, path, call, open } = await team(t)
  const spec = { name: 'Local', command: 'mcp', args: ['--custom'], env: { TOKEN: fakeValue } }
  await call('add', spec)
  await close()
  const key = join(home, CONNECTOR_KEY)
  renameSync(key, `${key}.saved`)
  const writer = await open()
  const saved = readFileSync(path)
  const before = await writer.post('connector-retry', { id: 'local' })
  assert.equal(before.ok, true)
  assert.match(before.value.connectors.find(row => row.id === 'local').error, /Restore the matching connector key and try again/)
  renameSync(`${key}.saved`, key)
  const after = await writer.post('connector-retry', { id: 'local' })
  assert.equal(after.ok, true)
  assert.equal(after.value.connectors.find(row => row.id === 'local').state, 'ready')
  assert.equal(JSON.stringify(after).includes(fakeValue), false)
  const mount = writer.mounts.find(mount => mount.serverName === 'local')
  assert.equal(mount.env.TOKEN, fakeValue)
  assert.deepEqual(mount.args, spec.args)
  assert.deepEqual(readFileSync(path), saved)
})

test('a replaced key cannot add slots to an encrypted team before or after restart', async (t) => {
  transport(t)
  const { close, home, path, rt, call, open } = await team(t)
  await call('add', { name: 'Original', command: 'mcp', env: { TOKEN: fakeValue } })
  const key = join(home, CONNECTOR_KEY)
  renameSync(key, `${key}.saved`)
  writeFileSync(key, Buffer.alloc(32, 3), { mode: 0o600 })
  const saved = readFileSync(path)
  const add = { name: 'New', command: 'mcp', env: { TOKEN: `${fakeValue}-new` } }
  await assert.rejects(call('add', add), { message: KEY_ERROR })
  assert.deepEqual(readFileSync(path), saved)
  rt.state.connectors.new = { custom: add }
  await assert.rejects(rt.save(), { message: KEY_ERROR })
  assert.deepEqual(readFileSync(path), saved)
  delete rt.state.connectors.new
  await close()
  const restarted = await open()
  assert.equal(restarted.rt.connectorsView().connectors.find(row => row.id === 'original').error, CREDENTIAL_UNAVAILABLE)
  await assert.rejects(restarted.call('add', add), { message: KEY_ERROR })
  assert.deepEqual(readFileSync(path), saved)

  const dest = mkdtempSync(join(tmpdir(), 'dsb-connector-import-'))
  const importCtx = fakeContext()
  const attach = lateVault(importCtx)
  let imported, retireVault
  afterFixture(t, async () => {
    await closeRuntime(importCtx, imported, retireVault)
    rmSync(dest, { recursive: true, force: true })
  })
  assert.throws(() => createRuntime(importCtx, { home: dest, importHome: home }), /matching connector key/)
  assert.equal(existsSync(join(dest, 'state.json')), false)
  renameSync(`${key}.saved`, key)
  imported = createRuntime(importCtx, { home: dest, importHome: home })
  retireVault = attach()
  await imported.load()
  await imported.loadSecrets()
  assert.equal(envValue(imported.state, 'original'), fakeValue)
  assert.equal(imported.state.connectors.new, undefined)
})

test('a reader stops using an unavailable credential and keeps its healthy sibling mounted', async (t) => {
  const io = transport(t)
  const { close, home, path, call, open } = await team(t)
  await call('add', { name: 'Remote', url: 'https://mcp.example.test', headers: { TOKEN: fakeValue } })
  await call('add', { name: 'Sibling', command: 'mcp' })
  await close()
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ token: 'writer', host: os.hostname(), pid: process.ppid }))
  const disposed = []
  const reader = await open({ dispose: config => disposed.push(config.serverName) })
  assert.match(reader.rt.readOnly(), /open in another dsh/)
  await reader.rt.connectorStateChanged()
  disposed.length = 0
  const gateway = reader.rt.connectorsInternals.gateways.gw
  assert.equal((await dispatchTo(io, gateway, 'remote')).status, 200)
  const key = join(home, CONNECTOR_KEY)
  renameSync(key, `${key}.saved`)
  writeFileSync(path, JSON.stringify({ ...onDisk(path), check: 'reader refresh' }))
  await reader.rt.refresh()
  assert.equal(reader.rt.connectorsView().connectors.find(row => row.id === 'remote').error, CREDENTIAL_UNAVAILABLE)
  assert.equal((await dispatchTo(io, gateway, 'remote')).status, 502)
  assert.equal(io.requests.length, 1)
  await immediate()
  assert.deepEqual(disposed, ['remote'])
  assert.equal(reader.rt.connectorsView().connectors.find(row => row.id === 'sibling').state, 'ready')
  renameSync(`${key}.saved`, key)
  const beforeRetry = readFileSync(path)
  const refusal = await reader.post('connector-retry', { id: 'remote' })
  assert.equal(refusal.ok, false)
  assert.equal(refusal.error.code, 'bot/read-only')
  assert.match(refusal.error.message, /Try again in the window that can edit the Bot team/)
  assert.deepEqual(readFileSync(path), beforeRetry)
})

test('mount status and gateway warnings mask restored connector credentials', async (t) => {
  const io = transport(t)
  const { close, call, open } = await team(t)
  await call('add', { name: 'Local', command: 'mcp', env: { TOKEN: fakeValue } })
  await call('add', { name: 'Remote', url: 'https://mcp.example.test', headers: { Authorization: `Bearer ${fakeValue}-remote` } })
  await close()
  const { call: retry, rt, warnings } = await open({ start: config => {
    if (config.serverName === 'local') throw new Error(`Transport said ${config.env.TOKEN}`)
  } })
  const view = await retry('retry', { id: 'local' })
  assert.match(view.connectors.find(row => row.id === 'local').error, /Transport said \[secret:CONNECTOR_LOCAL_TOKEN\]/)
  io.error = headers => new Error(`Transport said ${headers.Authorization}`)
  assert.equal((await dispatchTo(io, rt.connectorsInternals.gateways.gw, 'remote')).status, 502)
  const logs = JSON.stringify(warnings)
  assert.match(logs, /\[secret:CONNECTOR_LOCAL_TOKEN\]/)
  assert.match(logs, /\[secret:CONNECTOR_REMOTE_HEAD_AUTHORIZATION\]/)
  assert.equal(logs.includes(fakeValue), false)
})

test('team imports retain the matching host key and keep key temporaries local', async (t) => {
  transport(t)
  const { home, call } = await team(t)
  await call('add', { name: 'Local', command: 'mcp', env: { TOKEN: fakeValue } })
  writeFileSync(join(home, `${CONNECTOR_KEY}.sample.tmp`), 'host only', { mode: 0o600 })
  mkdirSync(join(home, 'notes'))
  for (const name of [CONNECTOR_KEY, `${CONNECTOR_KEY}.sample.tmp`]) writeFileSync(join(home, 'notes', name), 'user file')
  const dest = mkdtempSync(join(tmpdir(), 'dsb-connector-import-'))
  const key = join(dest, CONNECTOR_KEY)
  const ctx = fakeContext()
  const attach = lateVault(ctx)
  let imported, retireVault
  afterFixture(t, async () => {
    await closeRuntime(ctx, imported, retireVault)
    rmSync(dest, { recursive: true, force: true })
  })
  writeFileSync(key, Buffer.alloc(32, 1), { mode: 0o600 })
  assert.throws(() => createRuntime(ctx, { home: dest, importHome: home }), /matching connector key/)
  assert.equal(existsSync(join(dest, 'state.json')), false)
  rmSync(key)
  imported = createRuntime(ctx, { home: dest, importHome: home })
  retireVault = attach()
  await imported.load()
  await imported.loadSecrets()
  assert.deepEqual(readFileSync(key), readFileSync(join(home, CONNECTOR_KEY)))
  if (process.platform !== 'win32') assert.equal(statSync(key).mode & 0o777, 0o600)
  assert.equal(existsSync(join(dest, `${CONNECTOR_KEY}.sample.tmp`)), false)
  for (const name of [CONNECTOR_KEY, `${CONNECTOR_KEY}.sample.tmp`]) {
    assert.equal(readFileSync(join(dest, 'notes', name), 'utf8'), 'user file')
  }
  assert.equal(envValue(imported.state, 'local'), fakeValue)
})

test('file tools guard both copies of an imported connector key after restart', async (t) => {
  transport(t)
  const { home, call } = await team(t)
  await call('add', { name: 'Local', command: 'mcp', env: { TOKEN: fakeValue } })
  const dest = mkdtempSync(join(tmpdir(), 'dsb-connector-import-'))
  const importCtx = fakeContext()
  const restartCtx = fakeContext()
  restartCtx.workspaceRegistry = new Map()
  let imported, restarted
  afterFixture(t, async () => {
    await closeRuntime(restartCtx, restarted)
    await closeRuntime(importCtx, imported)
    rmSync(dest, { recursive: true, force: true })
  })
  imported = createRuntime(importCtx, { home: dest, importHome: home })
  await imported.load()
  await closeRuntime(importCtx, imported)
  restarted = createRuntime(restartCtx, { home: dest })
  await restarted.load()
  const agent = { id: 'm1', session: { id: 'm1', header: { id: 'm1', cwd: dest } } }
  const execute = (name, args) => restartCtx.listeners.get('tools/execute').reduceRight((next, listener) =>
    () => listener({ name, arguments: args, agent }, next), () => 'ran')()
  for (const root of [dest, home]) {
    await assert.rejects(execute('read', { file_path: join(root, CONNECTOR_KEY) }), /belongs to the Bot team's host/)
    await assert.rejects(execute('grep', { path: root }), /belongs to the Bot team's host/)
  }
})

test('importing an ordinary team works without hard-link support', async (t) => {
  // The source is a keyless team as a predecessor left it. A host that loads it
  // first commits positions there, and a protected team needs hard links to import.
  const home = mkdtempSync(join(tmpdir(), 'dsb-connector-security-'))
  const path = join(home, 'state.json')
  writeFileSync(path, JSON.stringify({
    version: 2, mainBotIds: ['m1'], revision: 1, bots: { m1: { id: 'm1', sessionId: 'm1', name: 'm1', role: 'Reader', instructions: '', createdAt: 1 } },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }))
  const dest = mkdtempSync(join(tmpdir(), 'dsb-connector-import-'))
  const ctx = fakeContext()
  let imported
  t.after(async () => {
    await closeRuntime(ctx, imported)
    for (const dir of [dest, home]) rmSync(dir, { recursive: true, force: true })
  })
  const protectedDest = mkdtempSync(join(tmpdir(), 'dsb-protected-import-'))
  t.after(() => rmSync(protectedDest, { recursive: true, force: true }))
  const realLink = fs.linkSync
  const link = t.mock.method(fs, 'linkSync', (from, to) => {
    if ([dest, protectedDest].some(dir => String(to).startsWith(dir + sep))) {
      throw Object.assign(new Error('hard links unavailable'), { code: 'ENOTSUP' })
    }
    return realLink(from, to)
  })
  const source = readFileSync(path)
  imported = createRuntime(ctx, { home: dest, importHome: home })
  assert.deepEqual(readFileSync(imported.statePath), readFileSync(path))
  assert.equal(link.mock.callCount(), 0)
  await imported.load()
  assert.equal(onDisk(imported.statePath).version, 2)
  // Positions need a preimage backup this volume cannot publish, so they wait.
  assert.ok(imported.positionReadiness === undefined || imported.positionReadiness() === 'position-write-deferred')
  assert.deepEqual(readdirSync(dest).filter(name => /\.publish-|\.pre-|\.write-/.test(name)), [])
  assert.ok(link.mock.calls.every(call => String(call.arguments[1]).startsWith(dest + sep)))
  assert.equal(await imported.save({ required: true }), true)
  assert.equal(onDisk(imported.statePath).version, 2)
  assert.equal(readFileSync(path).equals(source), true)

  const protectedSource = rosterBytes(4, { stateActivations: [activationIds.stack] })
  writeFileSync(path, protectedSource)
  const refusedCtx = fakeContext()
  t.after(() => refusedCtx.dispose())
  assert.throws(() => createRuntime(refusedCtx, { home: protectedDest, importHome: home }), { code: 'ENOTSUP' })
  assert.equal(existsSync(join(protectedDest, 'state.json')), false)
  assert.equal(existsSync(join(protectedDest, CONNECTOR_KEY)), false)
  assert.equal(existsSync(join(protectedDest, 'state.lock')), false)
  assert.equal(readFileSync(path).equals(protectedSource), true)
  assert.ok(link.mock.calls.some(call => String(call.arguments[1]).startsWith(protectedDest + sep)))
})

function caseFoldedStateImport(t, { occupied = false, variantOnly = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-connector-import-'))
  const home = join(root, 'source')
  const insensitive = join(root, 'case-insensitive')
  const sensitive = join(root, 'case-sensitive')
  const canonical = 'state.json'
  const variant = 'STATE.JSON'
  const siblingFile = 'sibling.fixture'
  const reviewed = '{"revision":1}'
  const sibling = '{"revision":2}'
  const existing = '{"revision":3}'
  mkdirSync(home)
  writeFileSync(join(home, canonical), reviewed)
  if (!variantOnly) writeFileSync(join(home, siblingFile), sibling)
  const ctx = fakeContext()
  const runtimes = []
  t.after(async () => {
    for (const rt of runtimes.reverse()) rt.dispose()
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  // Keep differently spelled logical entries distinct on any runner filesystem.
  const backingPath = path => {
    if (path === join(home, variant)) return join(home, variantOnly ? canonical : siblingFile)
    if (path === join(insensitive, variant)) return join(insensitive, canonical)
    if (path === join(sensitive, variant)) return join(sensitive, siblingFile)
    return path
  }
  const visited = []
  const copy = fs.cpSync
  const stat = fs.lstatSync
  const list = fs.readdirSync
  const mocks = [
    t.mock.method(fs, 'lstatSync', (path, options) => stat(backingPath(path), options)),
    t.mock.method(fs, 'readdirSync', (path, options) => {
      const entries = list(path, options)
      if (path !== home && path !== sensitive) return entries
      const spelling = name => name === siblingFile || (variantOnly && path === home && name === canonical) ? variant : name
      return entries.map(entry => {
        if (typeof entry === 'string') return spelling(entry)
        entry.name = spelling(entry.name)
        return entry
      })
    }),
    t.mock.method(fs, 'cpSync', (source, destination, options) => {
      if (source !== home) return copy(source, destination, options)
      if (!options.filter(source, destination)) return
      // A competing writer arrives after the initial guards, before the state entries.
      if (occupied && destination === insensitive) writeFileSync(join(destination, canonical), existing)
      const order = variantOnly ? [variant] : destination === insensitive ? [variant, canonical] : [canonical, variant]
      for (const name of order) {
        const input = join(source, name)
        const output = join(destination, name)
        visited.push(name)
        if (options.filter(input, output)) copy(backingPath(input), backingPath(output), { force: options.force })
      }
    }),
  ]
  syncBuiltinESMExports()
  const restore = () => {
    for (const mock of mocks) mock.mock.restore()
    syncBuiltinESMExports()
  }
  return { insensitive, sensitive, canonical, variant, reviewed, sibling, existing, visited, restore,
    importInto: destination => { runtimes.push(createRuntime(ctx, { home: destination, importHome: home })) },
    readState: (destination, name) => readFileSync(backingPath(join(destination, name)), 'utf8'),
  }
}

test('ordinary team import rechecks case-equivalent destination state', (t) => {
  const h = caseFoldedStateImport(t, { occupied: true })
  try {
    assert.throws(() => h.importInto(h.insensitive), /could not be staged safely/)
    assert.deepEqual(h.visited, [h.variant], 'the import must refuse at the case-equivalent state entry')
    assert.equal(h.readState(h.insensitive, h.canonical), h.existing)

    h.importInto(h.sensitive)
    assert.equal(h.readState(h.sensitive, h.canonical), h.reviewed)
    assert.equal(h.readState(h.sensitive, h.variant), h.sibling)
  } finally { h.restore() }
})

test('ordinary team import publishes reviewed state into an empty case-insensitive destination', (t) => {
  const h = caseFoldedStateImport(t)
  try {
    let refusal
    try { h.importInto(h.insensitive) } catch (error) { refusal = error }
    assert.equal(h.readState(h.insensitive, h.canonical), h.reviewed, 'canonical destination state must contain the reviewed source bytes')
    assert.ifError(refusal)
  } finally { h.restore() }

  const aliasOnly = caseFoldedStateImport(t, { variantOnly: true })
  try {
    aliasOnly.importInto(aliasOnly.sensitive)
    assert.equal(aliasOnly.readState(aliasOnly.sensitive, aliasOnly.canonical), aliasOnly.reviewed)
    assert.throws(() => aliasOnly.readState(aliasOnly.sensitive, aliasOnly.variant), { code: 'ENOENT' })
  } finally { aliasOnly.restore() }
})

test('ordinary team import removes only its incomplete state after a write failure', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-connector-import-'))
  const home = join(root, 'source')
  const retryHome = join(root, 'retry-destination')
  const competingHome = join(root, 'competing-destination')
  const stateBytes = Buffer.from('{"revision":1}')
  const competingBytes = Buffer.from('{"revision":2}')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), stateBytes)
  const ctx = fakeContext()
  let imported
  t.after(async () => { await closeRuntime(ctx, imported); rmSync(root, { recursive: true, force: true }) })

  const importInto = destination => { imported = createRuntime(ctx, { home: destination, importHome: home }) }
  const write = fs.writeFileSync
  const failWrite = (destination, afterPartialWrite = () => {}) => {
    const path = join(destination, 'state.json')
    const injected = Object.assign(new Error('injected state write failure'), { code: 'EIO' })
    const failure = t.mock.method(fs, 'writeFileSync', (target, bytes, options) => {
      if ((target === path || typeof target === 'number') && Buffer.isBuffer(bytes) && bytes.equals(stateBytes)) {
        write(target, bytes.subarray(0, 3), options)
        afterPartialWrite(path)
        throw injected
      }
      return write(target, bytes, options)
    })
    try { assert.throws(() => importInto(destination), error => error === injected) }
    finally { failure.mock.restore() }
  }

  failWrite(retryHome)
  const retryState = join(retryHome, 'state.json')
  assert.equal(existsSync(retryState), false, 'failed import must remove its incomplete destination state')
  importInto(retryHome)
  assert.deepEqual(readFileSync(retryState), stateBytes)

  failWrite(competingHome, path => {
    const replacement = join(competingHome, 'replacement.fixture')
    write(replacement, competingBytes)
    renameSync(replacement, path)
  })
  assert.deepEqual(readFileSync(join(competingHome, 'state.json')), competingBytes)
})

test('manual commands persist executable and argv and recover legacy commands in memory', async t => {
  transport(t)
  const sentinel = 'inline-private-marker'
  const legacy = {
    recovered: { custom: { name: 'Recovered', command: `node "${sentinel}" --legacy` } },
    malformed: { custom: { name: 'Malformed', command: `node "${sentinel}`, args: [] } },
    controls: { custom: { name: 'Controls', command: 'node', args: ['line\n'] } },
  }
  const { path, open } = await team(t, { connectors: legacy }, undefined, { load: false })
  const { rt, call, mounts, warnings } = await open({ start: config => {
    if (config.serverName === 'malformed') throw new Error(`spawn ${config.command} ENOENT`)
  } })
  const view = await call('add', {
    name: 'Manual', command: `"node" "${sentinel}" --inline`, args: ['two words', '', ' padded '],
    env: { DEBUG: '0', EMPTY: '', TOKEN_NUMBER: '12345678', AUTH_MODE: 'production' },
  })
  const onDiskConnectors = onDisk(path).connectors
  const stored = onDiskConnectors.manual.custom
  assert.deepEqual(stored, {
    name: 'Manual', command: 'node', args: [sentinel, '--inline', 'two words', '', ' padded '],
    env: { DEBUG: '0', EMPTY: '', TOKEN_NUMBER: '12345678', AUTH_MODE: 'production' }, commandParsed: true,
  })
  for (const id of Object.keys(legacy)) assert.deepEqual(onDiskConnectors[id], legacy[id])
  assert.deepEqual(mounts.find(mount => mount.serverName === 'manual'), {
    serverName: 'manual', transport: 'stdio', command: stored.command, args: stored.args, env: stored.env, failOnStartupError: true,
  })
  assert.deepEqual(mounts.find(mount => mount.serverName === 'recovered')?.args, [sentinel, '--legacy'])
  assert.equal(mounts.some(mount => mount.serverName === 'controls'), false)
  const row = id => view.connectors.find(row => row.id === id)
  for (const id of ['manual', 'recovered']) assert.equal(row(id).about, 'node')
  assert.equal(row('malformed').about, '')
  assert.equal(row('malformed').error, 'Enter a valid command and arguments.')
  assert.equal(JSON.stringify([view, warnings]).includes(sentinel), false)
  for (const id of ['manual', 'recovered', 'malformed']) {
    for (const key of ['command', 'args', 'env', 'headers', 'token', 'key', 'value', 'commandParsed', 'stdio']) {
      assert.equal(Object.hasOwn(row(id), key), false, key)
    }
  }
  assert.deepEqual(rt.secretsView(), [])
})

test('invalid manual settings leave the original team, revision, key and mounts alone', async t => {
  const io = transport(t)
  const { home, path, rt, mounts, call } = await team(t)
  const oldBytes = readFileSync(path)
  const oldConnectors = structuredClone(rt.state.connectors)
  const oldRevision = rt.state.revision
  const command = { name: 'Trial', command: 'node' }
  const address = { name: 'Trial', url: 'https://mcp.example.test' }
  const invalidEnv = 'Enter valid environment variable names and values.'
  const invalidHeaders = 'Enter valid header names and values.'
  const invalidCmd = 'Enter a valid command and arguments.'
  const invalidToken = 'Enter a valid bearer token.'
  const getter = { get danger() { return assert.fail('the getter ran') } }
  const inherited = Object.create({ PATH: 'inherited' })
  const foreign = new (class { PATH = 'value' })()
  const sparse = Object.assign(Array(2), { 1: 'only' })
  const cases = [
    ...[null, [], undefined, getter, inherited, foreign, { [Symbol('name')]: '' }, { X: 42 }].flatMap(map => [
      [{ ...command, env: map }, invalidEnv], [{ ...address, headers: map }, invalidHeaders],
    ]),
    ...['__proto__', 'prototype', 'constructor'].flatMap(name => {
      const map = JSON.parse(`{"${name}":"public"}`)
      return [[{ ...command, env: map }, invalidEnv], [{ ...address, headers: map }, invalidHeaders]]
    }),
    ...['Host', 'CONTENT-LENGTH', 'Transfer-Encoding', 'Connection', 'keep-alive', 'TE', 'Trailer', 'Upgrade', 'Proxy-Connection'].map(name =>
      [{ ...address, headers: { [name]: '' } }, 'This header cannot be set for a connector.']),
    [{ ...address, headers: { 'X-Mode': 'same', 'x-mode': 'same' } }, 'Use each header name only once.'],
    [{ ...address, headers: { 'X Mode': '' } }, invalidHeaders],
    [{ ...address, headers: { 'X-Mode\n': '' } }, invalidHeaders],
    [{ ...address, headers: { 'X-Mode': '\u0100' } }, invalidHeaders],
    [{ ...address, headers: { 'X-Mode': '\0' } }, invalidHeaders],
    [{ ...address, headers: { 'X-Mode': 'x\r' } }, invalidHeaders],
    [{ ...command, env: { ' NAME': '' } }, invalidEnv],
    [{ ...command, env: { NAME: 'x\n' } }, invalidEnv],
    [{ ...command, args: sparse }, invalidCmd],
    [{ ...command, args: ['x\r'] }, invalidCmd],
    [{ ...command, command: ' node\r' }, invalidCmd],
    [{ ...address, url: '\nhttps://mcp.example.test ' }, 'Connector addresses must use https:// or loopback http://, without user information'],
    [{ ...address, token: 'valid', headers: { AUTHORIZATION: '' } }, 'Use either the bearer token field or an Authorization header.'],
    ...[null, undefined, ' Bearer ', 'Bearer Bearer', 'Bearer Bearer token', 'two words', 'token\n'].map(token =>
      [{ ...address, token }, invalidToken]),
  ]
  for (const [payload, message] of cases) {
    await assert.rejects(call('add', payload), { code: 'bot/refused', message })
    assert.deepEqual(readFileSync(path), oldBytes)
    assert.deepEqual(rt.state.connectors, oldConnectors)
    assert.equal(rt.state.revision, oldRevision)
    assert.deepEqual(mounts, [])
    assert.deepEqual(io.requests, [])
    assert.equal(existsSync(join(home, CONNECTOR_KEY)), false)
  }
})

test('manual Authorization seals short credentials and masks full and embedded bare forms', async t => {
  const io = transport(t)
  const { ctx, rt, call, path, warnings } = await team(t)
  const url = 'https://mcp.example.test'
  await call('add', {
    name: 'Quick', url, command: 'ignored "unterminated', args: null, token: 'Q',
    headers: Object.assign(Object.create(null), { 'X-Mode': ' padded ', X_Mode: '', 'Proxy-Authorization': '  bAsIc JZ  ' }),
  })
  await call('add', { name: 'Numeric', url, token: '  bEaReR 715  ' })
  await call('add', {
    name: 'Literal', url, headers: { Authorization: 'Digest fixture with spaces', 'Proxy-Authorization': 'lettersOnly' },
  })
  await call('add', { name: 'Padding', url, headers: { Authorization: '   ' } })
  const saved = onDisk(path).connectors
  for (const [id, name] of [
    ['quick', 'Authorization'], ['quick', 'Proxy-Authorization'], ['numeric', 'Authorization'],
    ['literal', 'Authorization'], ['literal', 'Proxy-Authorization'], ['padding', 'Authorization'],
  ]) {
    const field = saved[id].custom.headers[name]
    assert.equal(field.enc, 'v1')
    assert.equal(Buffer.from(field.tag, 'base64').length, 16)
    assert.deepEqual(field.parts, [null])
    assert.equal(Object.hasOwn(saved[id].custom, 'token'), false)
  }
  assert.equal(saved.quick.custom.headers['X-Mode'], ' padded ')
  assert.equal(saved.quick.custom.headers.X_Mode, '')
  assert.equal(saved.quick.custom.command, undefined)
  assert.equal(readFileSync(path, 'utf8').includes('Digest fixture with spaces'), false)
  assert.deepEqual(rt.secretsView(), [])
  assert.equal(rt.connectorsInternals.upstreamOf('quick').headers.Authorization, 'Bearer Q')
  assert.equal(rt.connectorsInternals.upstreamOf('numeric').headers.Authorization, 'Bearer 715')
  const plain = 'Bearer Q|@Q@|  bAsIc JZ  |bAsIc JZ|@JZ@|@715@|Digest fixture with spaces|lettersOnly|   '
  const quick = '[secret:CONNECTOR_QUICK_HEAD_AUTHORIZATION]'
  const proxy = '[secret:CONNECTOR_QUICK_HEAD_PROXY_AUTHORIZATION]'
  const masked = [
    quick, `@${quick}@`, proxy, proxy, `@${proxy}@`, '@[secret:CONNECTOR_NUMERIC_HEAD_AUTHORIZATION]@',
    '[secret:CONNECTOR_LITERAL_HEAD_AUTHORIZATION]', '[secret:CONNECTOR_LITERAL_HEAD_PROXY_AUTHORIZATION]',
    '[secret:CONNECTOR_PADDING_HEAD_AUTHORIZATION]',
  ].join('|')
  const execute = ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult')
  assert.deepEqual(await execute({}, async () => ({ message: plain })), { message: masked })
  const stream = ctx.listeners.get('llm/stream').find(listener => listener.name === 'redactModelRequest')
  ctx.llm.stream = request => stream(request, () => request)
  const request = { messages: [{ role: 'user', content: plain }], system: plain }
  const sent = ctx.llm.stream(request)
  assert.equal(sent.messages[0].content, masked)
  assert.equal(sent.system, masked)
  io.error = () => new Error('Transport marker @Q@')
  assert.equal((await dispatchTo(io, rt.connectorsInternals.gateways.gw, 'quick')).status, 502)
  assert.equal(warnings.at(-1).at(-1), `Transport marker @${quick}@`)
})

test('pure auth references stay visible in storage and resolve at dispatch', async t => {
  const io = transport(t)
  const { rt, call, path } = await team(t)
  const url = 'https://mcp.example.test'
  const reference = '$DSH_SECRET_SAMPLE_REF'
  await call('add', { name: 'Reference', url, token: reference, headers: { 'Proxy-Authorization': `  Basic ${reference}  ` } })
  await call('add', { name: 'Blank', url, token: '  ', headers: { Authorization: '' } })
  const saved = onDisk(path).connectors
  assert.deepEqual(saved.reference.custom.headers, { Authorization: `Bearer ${reference}`, 'Proxy-Authorization': `  Basic ${reference}  ` })
  assert.deepEqual(saved.blank.custom.headers, { Authorization: '' })
  assert.deepEqual(rt.secretsView(), [])
  assert.equal(rt.connectorDiagnosticRedactor()?.(`Bearer ${reference}`), undefined)
  await rt.secretEndpoint('secret-set', { name: 'SAMPLE_REF', value: 'sample-value', scope: [] })
  await call('retry', { id: 'reference' })
  assert.equal((await dispatchTo(io, rt.connectorsInternals.gateways.gw, 'reference')).status, 200)
  assert.equal(io.requests.at(-1).headers.Authorization, 'Bearer sample-value')
  assert.equal(io.requests.at(-1).headers['Proxy-Authorization'], '  Basic sample-value  ')
  await rt.secretEndpoint('secret-set', { name: 'SAMPLE_REF', value: 'sample\nvalue', scope: [] })
  const hits = io.requests.length
  assert.equal((await dispatchTo(io, rt.connectorsInternals.gateways.gw, 'reference')).status, 502)
  assert.equal(io.requests.length, hits, 'resolved invalid header never reached the transport')
})

test('connector authorization keeps the first alias and forces embedded masking for a shared value', async t => {
  transport(t)
  const { rt, call } = await team(t)
  const value = 'pin7'
  await rt.secretEndpoint('secret-set', { name: 'FIXTURE_ALIAS', value, scope: [] })
  assert.equal(rt.connectorDiagnosticRedactor()('Xpin7Y'), 'Xpin7Y')
  await call('add', { name: 'Shared', url: 'https://mcp.example.test', token: value })
  assert.equal(rt.connectorDiagnosticRedactor()('Xpin7Y'), 'X[secret:FIXTURE_ALIAS]Y')
})
