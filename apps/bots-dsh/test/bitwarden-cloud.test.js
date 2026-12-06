// The Bitwarden setup on an Automagik Cloud workspace and who may change its token (RFC 0034 Q10 amendment, owner,
// 2026-12-06). The route, the store and the audit are covered in vault-bws-routes.test.js; the pinned bws sha256
// refusal at the Vault service in apps/vault-dsh/test/cli-install.test.js.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cloudOwner, createBitwardenSetup, forwardedPrincipal, PROVIDER_PLUGIN, VAULT_PLUGIN } from '../src/host/bitwarden-cloud.js'

const header = person => ({ headers: new Headers({ 'x-automagik-principal': Buffer.from(JSON.stringify(person)).toString('base64url') }) })
const owner = { issuer: 'https://identity.invalid', subject: 'person-1', roles: ['owner'], workspace: 'w' }

test('only the owner of this Cloud workspace, as the gate forwarded them, is the Cloud owner', () => {
  const env = { AUTOMAGIK_GATE_CLOUD_WORKSPACE: 'w' }
  assert.deepEqual(cloudOwner(header(owner), env), { issuer: owner.issuer, subject: owner.subject })
  assert.deepEqual(cloudOwner(header({ ...owner, roles: ['owner', 'admin'] }), env), { issuer: owner.issuer, subject: owner.subject })
  for (const person of [{ ...owner, roles: ['admin'] }, { ...owner, roles: ['member'] }, { ...owner, roles: ['guest'] },
    { ...owner, workspace: 'other' }, { ...owner, workspace: undefined }, { ...owner, roles: ['owner', 'owner'] },
    { ...owner, roles: ['root'] }, { ...owner, subject: '' }, { ...owner, issuer: 'a\nb' }]) {
    assert.equal(cloudOwner(header(person), env), undefined, JSON.stringify(person))
  }
  assert.equal(cloudOwner(header(owner), {}), undefined)
  assert.equal(cloudOwner({ headers: new Headers() }, env), undefined)
  assert.equal(cloudOwner({ headers: new Headers({ 'x-automagik-principal': 'not json' }) }, env), undefined)
  assert.equal(forwardedPrincipal({ headers: new Headers({ 'x-automagik-principal': 'x'.repeat(5000) }) }), undefined)
})

// A plugin manager with both Vault packages shipped and off, and a Vault service whose bws fetch answers `fetched`.
function fixture({ fetched = { ok: true }, rows: overrideRows, application = 'applied' } = {}) {
  const rows = overrideRows ?? [
    { name: VAULT_PLUGIN, installed: true, enabled: false },
    { name: PROVIDER_PLUGIN, installed: true, enabled: false },
  ]
  const enabled = []
  const fetches = []
  const manager = {
    async listBundles() { return rows.map(row => ({ ...row })) },
    async setBundleEnabled(name, on) {
      enabled.push([name, on])
      const row = rows.find(entry => entry.name === name)
      if (application === 'applied') row.enabled = on
      return { application }
    },
  }
  const vault = { providers: [], async ensureCli(options) { fetches.push(options.id); return fetched } }
  const rt = {
    secretSourcesService() {
      if (!rows.some(row => row.name === VAULT_PLUGIN && row.enabled)) return undefined
      if (rows.some(row => row.name === PROVIDER_PLUGIN && row.enabled)) vault.providers = ['bitwarden-secrets']
      return vault
    },
  }
  const ctx = { get: name => name === 'pluginManager' ? manager : undefined }
  return { setup: createBitwardenSetup(rt, { ctx, waitMs: 50, intervalMs: 5 }), enabled, fetches, rows }
}

const failure = async (promise, reason, message) => {
  await assert.rejects(promise, error => {
    assert.deepEqual([error.code, error.reason, error.message], ['bot/refused', reason, message])
    return true
  })
}

test('the setup turns Vault on, fetches the pinned bws, turns the provider on, and a rerun changes nothing', async () => {
  const f = fixture()
  const first = await f.setup.run()
  assert.deepEqual(first.steps.map(step => [step.step, step.state]), [
    ['manager', 'already'], ['vault', 'done'], ['service', 'already'], ['bws', 'done'], ['provider', 'done'], ['ready', 'already']])
  assert.equal(first.ready, true)
  assert.deepEqual(f.enabled, [[VAULT_PLUGIN, true], [PROVIDER_PLUGIN, true]])
  const second = await f.setup.run()
  assert.deepEqual(second.steps.map(step => [step.step, step.state]), [
    ['manager', 'already'], ['vault', 'already'], ['service', 'already'], ['bws', 'done'], ['provider', 'already'], ['ready', 'already']])
  // The rerun asked Vault again; its installer reuses a verified copy without a download (cli-install.test.js).
  assert.deepEqual(f.enabled.length, 2)
  assert.deepEqual(f.fetches, ['bws', 'bws'])
})

test('a bws whose sha256 differs from the pin stops the setup at that step, in plain words, before the provider', async () => {
  const f = fixture({ fetched: { ok: false, code: 'checksum' } })
  await failure(f.setup.run(), 'setup-bws',
    'Fetch bws 2.1.0: the downloaded bws 2.1.0 did not match its pinned sha256, so it was refused and nothing was kept.')
  assert.deepEqual(f.enabled, [[VAULT_PLUGIN, true]])
  for (const [code, words] of [['network', 'the bws 2.1.0 download from GitHub did not complete'],
    ['platform', 'there is no pinned bws 2.1.0 build for this system'], ['surprise', 'the download could not be checked']]) {
    await failure(fixture({ fetched: { ok: false, code } }).setup.run(), 'setup-bws', `Fetch bws 2.1.0: ${words}.`)
  }
})

test('each other failing step is named and says why', async () => {
  await failure(createBitwardenSetup({}, { ctx: { get: () => undefined } }).run(), 'setup-manager',
    'Check the plugin manager: this DSH has no plugin manager to turn the Vault plugins on.')
  await failure(fixture({ rows: [{ name: PROVIDER_PLUGIN, installed: true, enabled: false }] }).setup.run(), 'setup-vault',
    'Turn on Vault: this Automagik does not carry the Vault plugin; update Automagik, then run setup again.')
  await failure(fixture({ rows: [{ name: VAULT_PLUGIN, installed: true, enabled: true }] }).setup.run(), 'setup-provider',
    'Turn on Bitwarden Secrets Manager: this Automagik does not carry the Bitwarden Secrets Manager plugin; update Automagik, then run setup again.')
  await failure(fixture({ application: 'restart-required' }).setup.run(), 'setup-vault',
    'Turn on Vault: Vault is on, and Automagik must restart before it runs; restart, then run setup again.')
})

test('two setups at once share one run', async () => {
  const f = fixture()
  const [a, b] = await Promise.all([f.setup.run(), f.setup.run()])
  assert.equal(a, b)
  assert.deepEqual(f.enabled, [[VAULT_PLUGIN, true], [PROVIDER_PLUGIN, true]])
})
