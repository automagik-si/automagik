// Automagik's own connectors (official.js OFFICIAL_CONNECTORS) are served by the connectors
// engine beside upstream's catalog.js, which stays without a diff (official-apps.test.js). These
// tests run the engine on fake fetches and a fake loopback: no network leaves the test process.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// No client document is configured here, so the browser sign-in registers its client (DCR).
delete process.env.AUTOMAGIK_OAUTH_CLIENT_METADATA_URL

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const { CONNECTOR_IDS, validateCapabilityName } = await import('../src/host/capabilities.js')
const { CATALOG, tokenSecretOf } = await import('../src/host/connectors/catalog.js')
const { OFFICIAL_CONNECTORS, OFFICIAL_CONNECTOR_IDS } = await import('../src/host/connectors/official.js')

const WORKIT = 'https://workit.automagik.si/mcp'
const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: '', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}
const AS = {
  issuer: 'https://auth.workit.test',
  authorization_endpoint: 'https://auth.workit.test/authorize',
  token_endpoint: 'https://auth.workit.test/token',
  registration_endpoint: 'https://auth.workit.test/register',
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

async function runtime(t, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-official-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  const ctx = fakeContext({ services: { secretSources: {} } })
  ctx.plugin = () => ({ await: async () => {}, dispose: () => {} })
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  return rt
}

test('Workit is the one official connector, in catalog.js\'s shape and with no built-in client', () => {
  assert.deepEqual(OFFICIAL_CONNECTOR_IDS, ['workit'])
  assert.ok(Object.isFrozen(OFFICIAL_CONNECTORS) && Object.isFrozen(OFFICIAL_CONNECTOR_IDS))
  const [workit] = OFFICIAL_CONNECTORS
  assert.deepEqual(workit, {
    id: 'workit', name: 'Workit', category: 'work',
    about: 'Google Workspace, Microsoft 365, and live DOCX editing',
    remote: { url: WORKIT }, auth: { kind: 'oauth' },
  })
  for (const entry of OFFICIAL_CONNECTORS) {
    assert.ok(Object.isFrozen(entry) && Object.isFrozen(entry.remote) && Object.isFrozen(entry.auth))
    assert.equal(entry.auth.client, undefined, `${entry.id} signs in through MCP OAuth discovery, not a static client`)
    assert.match(entry.remote.url, /^https:\/\//)
  }
})

test('the engine lists Workit as official, reserves its id, and keeps the upstream rows as they were', async (t) => {
  const rt = await runtime(t)
  assert.ok(CONNECTOR_IDS.has('workit'))
  assert.throws(() => validateCapabilityName('workit'), /reserved/)
  const rows = rt.connectorsView().connectors
  const ids = rows.map(row => row.id)
  assert.equal(new Set(ids).size, ids.length, 'every row id is listed once')
  // Upstream's rows first, in catalog order, then Automagik's own.
  const upstream = CATALOG.filter(entry => entry.id !== 'github' && entry.id !== 'mail').map(entry => entry.id)
  assert.deepEqual(ids, [...upstream, 'workit'])
  const workit = rows.find(row => row.id === 'workit')
  assert.deepEqual(
    { id: workit.id, name: workit.name, category: workit.category, about: workit.about, auth: workit.auth, state: workit.state, official: workit.official },
    { id: 'workit', name: 'Workit', category: 'work', about: 'Google Workspace, Microsoft 365, and live DOCX editing', auth: { kind: 'oauth' }, state: 'off', official: true },
  )
  for (const row of rows) if (row.id !== 'workit') assert.equal(row.official, undefined, `${row.id} is not official`)
})

test('Connect on Workit discovers its sign-in at workit.automagik.si and opens a browser sign-in', async (t) => {
  t.mock.method(Server.prototype, 'listen', function (_port, host, callback) {
    assert.equal(host, '127.0.0.1')
    queueMicrotask(() => { this.emit('listening'); callback?.() })
    return this
  })
  t.mock.method(Server.prototype, 'address', () => ({ port: 38517 }))
  t.mock.method(Server.prototype, 'close', function (callback) { callback?.(); return this })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    url = String(url?.url ?? url)
    calls.push(url)
    if (url.startsWith('https://workit.automagik.si/.well-known/oauth-protected-resource')) {
      return json({ resource: WORKIT, authorization_servers: [AS.issuer] })
    }
    if (url.startsWith(`${AS.issuer}/.well-known/`)) return json(AS)
    if (url === AS.registration_endpoint) return json({ client_id: 'workit-dcr', redirect_uris: JSON.parse(init.body).redirect_uris })
    if (url === WORKIT) return new Response('', { status: 401 })
    return new Response('', { status: 404 })
  })
  const rt = await runtime(t)
  await rt.connectorEndpoint('connector-connect', { id: 'workit' })
  const pending = rt.connectorsInternals.pendings.get('workit')
  assert.equal(pending?.kind, 'browser', `sign-in is pending: ${JSON.stringify(rt.connectorsInternals.statuses.get('workit'))}`)
  const sign = new URL(pending.row.url)
  assert.equal(`${sign.origin}${sign.pathname}`, AS.authorization_endpoint)
  assert.equal(sign.searchParams.get('client_id'), 'workit-dcr')
  assert.equal(sign.searchParams.get('resource'), WORKIT)
  assert.ok(calls.some(url => url.startsWith('https://workit.automagik.si/.well-known/oauth-protected-resource')), calls.join('\n'))
  assert.ok(calls.every(url => url.startsWith('https://workit.automagik.si/') || url.startsWith(AS.issuer)), calls.join('\n'))
  const row = rt.connectorsView().connectors.find(entry => entry.id === 'workit')
  assert.deepEqual(row.pending, { kind: 'browser', url: pending.row.url })
  assert.equal(tokenSecretOf('workit'), 'CONNECTOR_WORKIT_TOKEN')
})

test('a custom connector named Workit never takes the official id', async (t) => {
  const rt = await runtime(t)
  const view = await rt.connectorEndpoint('connector-add', { name: 'Workit', url: 'https://mcp.example.com/w' })
  const custom = view.connectors.filter(row => row.custom)
  assert.equal(custom.length, 1)
  assert.notEqual(custom[0].id, 'workit')
  assert.match(custom[0].id, /^workit-[a-z0-9]+$/)
  assert.equal(view.connectors.filter(row => row.id === 'workit' && row.official).length, 1)
})

test('a custom connector saved under the workit id before it was official keeps its row', async (t) => {
  const rt = await runtime(t, { connectors: { workit: { custom: { name: 'My Workit', url: 'https://mcp.example.com/w', headers: {} }, connectedAt: 1 } } })
  const rows = rt.connectorsView().connectors.filter(row => row.id === 'workit')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, 'My Workit')
  assert.equal(rows[0].custom, true)
  assert.equal(rows[0].official, undefined)
})
