// A build with no sign-in client configured beyond Automagik's own GitHub app constant (github-app.js
// AUTOMAGIK_GITHUB_CLIENT_ID, empty until that app exists). The upstream catalog carries none, and no other
// product's client is built in: no published OAuth client document, no Google client. Without the GitHub app, GitHub offers the other ways
// in (the machine's gh login, a pasted token) instead of a NOT SET UP dead end; a connector with no other
// way says NOT SET UP. Nothing signs in through another product's app. No network leaves the test process.
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const CLIENT_SETTINGS = [
  'AUTOMAGIK_GITHUB_OAUTH_CLIENT_ID', 'AUTOMAGIK_OAUTH_CLIENT_METADATA_URL',
  'AUTOMAGIK_GOOGLE_OAUTH_CLIENT_ID', 'AUTOMAGIK_GOOGLE_OAUTH_CLIENT_SECRET',
]
// The modules read these as they load, so they go before the imports.
for (const name of CLIENT_SETTINGS) delete process.env[name]

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const oauth = await import('../src/host/connectors/oauth.js')
const { GITHUB_CLIENT_ID, CATALOG } = await import('../src/host/connectors/catalog.js')
const { AUTOMAGIK_GITHUB_CLIENT_ID, GITHUB_APP_CLIENT_ID, githubClientId, withGitHubApp } = await import('../src/host/connectors/github-app.js')
const { GITHUB_NO_SIGN_IN_PAGE } = await import('../src/host/connectors/index.js')

const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: '', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}
function team(t, config = {}, services = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-clients-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home, ...config })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  return rt
}
// Any request here is a fault: the test fails instead of reaching a service.
const noNetwork = async (url) => { throw new Error(`a request left for ${String(url?.url ?? url)}`) }

test('no sign-in client is built in', () => {
  assert.equal(GITHUB_CLIENT_ID, '')
  assert.equal(oauth.CIMD_CLIENT_ID, undefined)
  assert.equal(CATALOG.some(entry => entry.id === 'figma'), false)
  for (const entry of CATALOG) assert.ok(!entry.auth?.client?.id, `${entry.id} carries a client id`)
})

test('Automagik\'s own GitHub app is the one client id, served only on the GitHub row, and the setting overrides it', async (t) => {
  assert.equal(GITHUB_APP_CLIENT_ID, AUTOMAGIK_GITHUB_CLIENT_ID)
  assert.equal(githubClientId({}), AUTOMAGIK_GITHUB_CLIENT_ID)
  assert.equal(githubClientId({ AUTOMAGIK_GITHUB_OAUTH_CLIENT_ID: ' Ov23override ' }), 'Ov23override')
  assert.equal(githubClientId({ AUTOMAGIK_GITHUB_OAUTH_CLIENT_ID: '  ' }), AUTOMAGIK_GITHUB_CLIENT_ID)
  for (const entry of CATALOG) {
    const served = withGitHubApp(entry, 'app-id')
    if (entry.id === 'github') assert.deepEqual(served.auth.client, { ...entry.auth.client, id: 'app-id' })
    else assert.equal(served, entry, `${entry.id} is served as the catalog has it`)
  }
  assert.equal(CATALOG.find(entry => entry.id === 'github').auth.client.id, '', 'the catalog entry itself is left alone')
  const rt = team(t, { github: { local: async () => undefined } }, { secretSources: {} })
  await rt.load()
  assert.equal(rt.connectorsView().connectors.find(entry => entry.id === 'github').auth.client.id, AUTOMAGIK_GITHUB_CLIENT_ID)
})

test('with no client document configured, a server that takes one is never given another product\'s', async () => {
  const discovery = { authorizationServerUrl: 'https://as.test', metadata: { authorization_endpoint: 'https://as.test/auth', token_endpoint: 'https://as.test/token', client_id_metadata_document_supported: true }, scope: 's', resource: 'r' }
  const entry = { auth: { kind: 'oauth' } }
  // On the fixed port, where a configured document would be used: nothing, so the row asks for a client.
  assert.equal(await oauth.resolveClient(entry, discovery, `http://127.0.0.1:${oauth.FIXED_CALLBACK_PORT}/callback`, true, undefined, { fetch: noNetwork }), null)
  // A client document saved by an earlier build is not used again either.
  const stored = { via: 'cimd', clientId: 'https://other.test/oauth/client.json', redirectUris: [] }
  assert.equal(await oauth.resolveClient(entry, discovery, `http://127.0.0.1:${oauth.FIXED_CALLBACK_PORT}/callback`, true, stored, { fetch: noNetwork }), null)
})

test('GitHub with no sign-in app is no dead end: no NOT SET UP, other ways in, and its device sign-in asks nothing of GitHub', { skip: AUTOMAGIK_GITHUB_CLIENT_ID !== '' && 'this build carries the Automagik GitHub app' }, async (t) => {
  const real = globalThis.fetch
  globalThis.fetch = noNetwork
  t.after(() => { globalThis.fetch = real })
  const rt = team(t, { github: { local: async () => undefined } }, { secretSources: {} })
  await rt.load()
  const row = rt.connectorsView().connectors.find(entry => entry.id === 'github')
  assert.equal(row.state, 'off')
  assert.equal(row.error, undefined)
  assert.equal(row.auth.token, true)
  assert.equal(row.auth.client.id, '')
  // Asking for the sign-in page names the ways that work, never NOT SET UP, and nothing reaches GitHub.
  await assert.rejects(rt.connectorEndpoint('connector-connect', { id: 'github' }), error => error.code === 'bot/refused' && error.message === GITHUB_NO_SIGN_IN_PAGE)
  assert.doesNotMatch(GITHUB_NO_SIGN_IN_PAGE, /NOT SET UP/)
  assert.equal(rt.connectorsView().connectors.find(entry => entry.id === 'github').state, 'off')
  await assert.rejects(oauth.deviceBegin('', 'repo', { fetch: noNetwork }), error => error.code === 'bot/refused' && /^NOT SET UP/.test(error.message))
})

test('Google mail with no client says NOT SET UP and opens no sign-in', async (t) => {
  const rt = team(t, { github: false, mail: { fetch: noNetwork } }, { secretSources: {} })
  await rt.load()
  await assert.rejects(rt.connectorEndpoint('mail-account-add', { google: true }), error => error.code === 'bot/refused' && /^NOT SET UP/.test(error.message))
})

test('the connector sources name no other product\'s sign-in app, client document or relay', () => {
  const folder = fileURLToPath(new URL('../src/host/connectors/', import.meta.url))
  const files = readdirSync(folder, { recursive: true }).filter(name => String(name).endsWith('.js'))
  assert.ok(files.length >= 5)
  for (const name of files) {
    // Automagik's own GitHub app id is the one client id the sources may hold (github-app.js).
    let source = readFileSync(join(folder, String(name)), 'utf8')
    if (AUTOMAGIK_GITHUB_CLIENT_ID !== '' && String(name) === 'github-app.js') source = source.replace(`export const AUTOMAGIK_GITHUB_CLIENT_ID = '${AUTOMAGIK_GITHUB_CLIENT_ID}'`, '')
    // A GitHub OAuth or GitHub App client id written into the source.
    assert.doesNotMatch(source, /\b(?:Ov23|Iv1\.|Iv23)[A-Za-z0-9]{12,}/, `${name} holds a GitHub client id`)
    // A Google OAuth client id written into the source.
    assert.doesNotMatch(source, /\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com/, `${name} holds a Google client id`)
    assert.doesNotMatch(source, /dsbot\.app|oauth\/client\.json/, `${name} names a published client document`)
  }
})
