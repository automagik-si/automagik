import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { memoryKeychain } from '../../vault-dsh/test/fixtures/bws.mjs'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { namedVaultUse } from './fixtures/named-vault-use.mjs'

const name = 'RETIRED_KEY'
const bot = 'fixture'
const saved = { scope: 'all', purpose: 'fixture purpose', requestedBy: null, createdAt: 1, updatedAt: 1 }
const rows = [
  { provider: 'onepassword', connection: 'fixture-account', item: 'a'.repeat(26) + '/' + 'b'.repeat(26), field: 'password' },
  { provider: 'hashicorp-vault', connection: 'hv:' + 'a'.repeat(32), item: JSON.stringify(['kv', 'app/db']), field: 'password' },
  { provider: 'secret-service', connection: 'secret-service',
    item: JSON.stringify(['/org/freedesktop/secrets/collection/login/1', '1700000000', 'c'.repeat(32)]), field: 'secret' },
  { provider: 'proton-pass', connection: 'proton-pass', item: 'A'.repeat(86) + '==/' + 'B'.repeat(86) + '==', field: 'password' },
  { provider: 'macos-keychain', connection: 'login-keychain',
    item: JSON.stringify(['/Users/fixture/Library/Keychains/login.keychain-db', 'fixture-service', 'fixture-account']), field: 'password' },
  { provider: 'windows-credential', connection: 'current-user', item: 'fixture-target', field: 'password' },
]

async function team(t, sources) {
  await import('../../vault-dsh/test/harness-resolve.mjs')
  const { apply: applyVault } = await import('../../vault-dsh/index.js')
  let core
  applyVault({ provide(_name, value) { core = value }, effect() {} }, {}, { keychain: memoryKeychain() })
  const calls = []
  for (const method of ['status', 'read', 'listItems', 'unlock', 'lock']) {
    const original = core[method]
    core[method] = (options, ref) => {
      calls.push([method, options?.provider ?? ref?.provider])
      return original.call(core, options, ref)
    }
  }

  const home = mkdtempSync(join(tmpdir(), 'vault-retired-'))
  const ctx = fakeContext()
  t.after(async () => {
    try { await ctx.dispose() }
    finally {
      try { await core.prepareQuit() } finally { rmSync(home, { recursive: true, force: true }) }
    }
  })
  const mappingFile = join(home, 'vault-sources.json')
  writeFileSync(mappingFile, JSON.stringify({ version: 1, sources }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, revision: 1, mainBotIds: [bot], rooms: {}, exchanges: [], questions: [],
    bots: { [bot]: { id: bot, createdAt: 1, sessionId: bot, name: 'Fixture', role: 'Coordinator' } },
  }))
  ctx.inject = (dependencies, attach) => {
    if (dependencies.length !== 1 || dependencies[0] !== 'secretSources') return
    attach({ secretSources: core, effect: ctx.effect })
  }
  const named = namedVaultUse(ctx, { id: bot, cwd: home, name })
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(args)
  let route
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/omni-ui') route = options
    return () => {}
  }
  ctx.sessions = { flush: async () => {} }
  apply(ctx, { home, github: false, diagnosticsFile: false })
  const rt = ctx.get('omniTeam')
  await rt.load()
  rt.deliver = async () => {}

  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://dsh.internal/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }),
      headers: { origin: 'http://localhost', host: 'localhost' },
    }))
    return response.json()
  }
  const state = async () => (await call('state')).value.secretSources
  return { ...named, call, state, calls, warnings, mappingFile }
}

test('saved mappings from retired providers load, refuse Bot use and can be deleted', async t => {
  for (const row of rows) {
    await t.test(row.provider, async t => {
      const h = await team(t, { [name]: { ...saved, ...row } })
      const state = await h.state()
      assert.equal(state.broken, false)
      assert.deepEqual(state.providers, [])
      assert.equal(state.rows.length, 1)
      const { name: listed, provider, unavailable, definedTwice, confirmation } = state.rows[0]
      assert.deepEqual({ listed, provider, unavailable, definedTwice, confirmation },
        { listed: name, provider: row.provider, unavailable: true, definedTwice: false, confirmation: undefined })

      await h.send()
      assert.equal(await h.use(), "I can't use RETIRED_KEY: its password manager is off.")
      assert.equal((await h.assertNoRead()).ran, false)

      assert.equal((await h.call('secret-source-clear', { name })).ok, true)
      assert.equal(Object.hasOwn(JSON.parse(readFileSync(h.mappingFile, 'utf8')).sources, name), false)
      const cleared = await h.state()
      assert.deepEqual(cleared.rows, [])
      assert.equal(cleared.broken, false)
      assert.deepEqual(h.calls.filter(([, provider]) => provider === row.provider), [])
      assert.deepEqual(h.warnings, [])
    })
  }

  await t.test('mappings from different retired providers still break the one-connection file', async t => {
    const h = await team(t, { [name]: { ...saved, ...rows[0] }, OTHER_KEY: { ...saved, ...rows[1] } })
    assert.equal((await h.state()).broken, true)
  })
})
