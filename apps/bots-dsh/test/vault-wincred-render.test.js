import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderVaultSettings, text } from './fixtures/vault-settings-render.mjs'
import { mount, name, provider } from './fixtures/wincred-host.mjs'

const roster = { byId: {}, bots: [], secrets: [], secretSourcesPresent: true, secretSources: { providers: [], rows: [{ name, provider, scope: 'all', unavailable: true }] } }
const asClient = h => async (endpoint, body) => {
  const answer = await h.call(endpoint, body)
  if (!answer.ok) throw new Error(answer.error.message)
  return answer.value
}

test('the private card remains available for the existing Windows mapping', async t => {
  const h = await mount(t)
  const call = asClient(h)
  await h.call('vault-unlock', { provider })
  assert.match(await h.ask(), /card asking the user/)
  const request = h.card()
  const card = renderVaultSettings({
    roster, call,
    card: { request, sessionId: request.sessionId, inline: true, bot: { id: request.sessionId, name: 'Fixture' } },
  })
  await card.ready()
  assert.ok(text(card.render()).includes('Provider: Windows Credential Manager'))
  assert.equal(text(card.input('Target')) === h.item, true)
  assert.equal(text(card.render()).includes(h.user), false)
  assert.equal(card.button('Allow').props.disabled, false)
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
