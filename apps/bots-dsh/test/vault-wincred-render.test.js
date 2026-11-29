import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderVaultSettings, text } from './fixtures/vault-settings-render.mjs'
import { name, provider } from './fixtures/wincred-host.mjs'

const roster = { byId: {}, bots: [], secrets: [], secretSourcesPresent: true, secretSources: { providers: [], rows: [{ name, provider, scope: 'all', unavailable: true }] } }
test('legacy Windows approval reveals no target or account and sends no requests', async () => {
  const calls = []
  const request = {
    id: 'legacy-windows-request', sessionId: 'fixture', kind: 'allow', source: 'vault', status: 'pending',
    name, provider, item: 'fixture-target', user: 'fixture-account',
  }
  const card = renderVaultSettings({
    roster, call: async endpoint => { calls.push(endpoint) },
    card: { request, sessionId: request.sessionId, inline: true, bot: { id: request.sessionId, name: 'Fixture' } },
  })
  await card.ready()
  assert.equal(text(card.render()), '')
  assert.equal(card.input('Target'), undefined)
  assert.equal(card.button('Allow'), undefined)
  assert.deepEqual(calls, [])
})

test('local and remote Settings show an unavailable Windows mapping with Delete', async () => {
  for (const hostname of ['localhost', 'fixture.invalid']) {
    const view = renderVaultSettings({ roster, hostname, actions: {} })
    await view.ready()
    assert.equal(view.input('Vault provider'), undefined)
    assert.equal(view.button('Unlock'), undefined)
    const row = view.find(node => node.type === 'button' && node.props.className?.includes('bt-secret-summary'))
    row.props.onClick()
    assert.match(text(view.render()), /Windows Credential Manager is not available in this version/)
    assert.ok(view.button('Delete'))
  }
})
