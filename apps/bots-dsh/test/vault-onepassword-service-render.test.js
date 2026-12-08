import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hostText, installLocale } from '../src/client/i18n.js'
import { renderVaultSettings, text, visit } from './fixtures/vault-settings-render.mjs'

const provider = 'onepassword-service'
const identity = 'op1:' + 'a'.repeat(32)
const proof = { identity, registration: 'fixture-registration', generation: 1 }
const store = { teamTag: 'team', storeId: 'store', storeRev: 'revision' }
const projects = [{ id: 'b'.repeat(26), name: 'Shared vault' }, { id: 'c'.repeat(26), name: 'Work vault' }]
const login = { id: projects[0].id + '/' + 'd'.repeat(26), name: 'Login', vault: projects[0].name,
  fields: [{ selector: 'password', label: 'Password' }] }
const api = { id: projects[1].id + '/' + 'e'.repeat(26), name: 'API credential', vault: projects[1].name,
  fields: [{ selector: 'credential', label: 'Credential' }] }
const rate = "1Password's request limit was reached. Try again later."
const disclosure = 'Only items with a password or a credential are listed.'
const copyHint = 'This secret is a copy from 1Password. Change it there and press Update.'

function fixture({ connected = true, items = [[login], [api]], saved = [], listingError, lostImportReply = false } = {}) {
  const copies = []
  const tokens = []
  let itemCalls = 0
  const roster = { byId: {}, bots: [], secrets: saved, secretSourcesPresent: true,
    secretSources: { rows: [], providers: [provider], store: { ...store,
      sources: [{ id: 'fixture-source', provider, count: saved.length, updatedAt: 1 }] } } }
  const view = renderVaultSettings({ roster, run: async promise => { await promise; return true },
    async call(endpoint, payload) {
      assert.equal(payload.provider, provider)
      switch (endpoint) {
        case 'vault-status':
          return { provider, connected, state: connected ? 'unlocked' : 'locked', credentialRevision: 'credential-revision',
            ...(connected && { ...proof, connection: identity }) }
        case 'vault-token-set':
          tokens.push(structuredClone(payload))
          connected = true
          return { ok: true }
        case 'vault-items':
          itemCalls++
          if (payload.project === undefined) return { ...proof, projects, items: [] }
          if (lostImportReply && copies.length > 0) throw new Error(rate)
          if (listingError) throw new Error(listingError)
          return { ...proof, items: items[projects.findIndex(row => row.id === payload.project)], more: 0 }
        case 'secret-import':
          copies.push(structuredClone(payload))
          if (lostImportReply) throw new Error('The import reply was lost.')
          return { copied: 1, refused: 0 }
        default:
          assert.fail('unexpected endpoint ' + endpoint)
      }
    },
  })
  const click = async (label, role) => {
    const button = role === undefined ? view.button(label)
      : view.find(node => node.props.role === role && node.props['aria-label'] === label)
    assert.ok(button, 'button ' + label)
    assert.equal(button.props.disabled ?? false, false)
    await button.props.onClick()
    await view.ready()
  }
  const open = async () => {
    await view.openProvider('1Password')
    await click(connected ? 'Import from 1Password' : 'Connect')
    return view.render()
  }
  return { ...view, open, click, copies, tokens, itemCalls: () => itemCalls }
}

test('the 1Password connect form asks only for a masked token and sends no region', async () => {
  const card = fixture({ connected: false })
  const tree = await card.open()
  const fields = visit(tree, node => node.type === 'input' || node.type === 'select')
  assert.deepEqual(fields.map(node => [node.type, node.props.type, node.props['aria-label']]),
    [['input', 'password', '1Password service account token']])
  assert.ok(visit(tree, node => text(node) === 'Enter your 1Password service account token.').length > 0)
  const submit = () => card.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  const input = fields[0].props.ref.current
  input.value = 'invalid-fixture'
  await submit()
  assert.equal(text(card.find(node => node.props.role === 'alert')), 'Enter a valid 1Password service account token.')
  assert.deepEqual(card.tokens, [])
  const token = ['ops', 'synthetic', 'render'].join('_')
  input.value = token
  await submit()
  assert.equal(input.value, '')
  assert.deepEqual(card.tokens.map(({ token: sent, ...payload }) => ({ ...payload, tokenMatches: sent === token })),
    [{ provider, connection: undefined, credentialRevision: 'credential-revision', store, tokenMatches: true }])
})

test('1Password uses vault headings and the listed field for each import switch', async () => {
  const card = fixture()
  const tree = await card.open()
  assert.deepEqual(visit(tree, node => node.props.role === 'heading').map(text), projects.map(row => row.name))
  const rows = visit(visit(tree, node => node.type === 'dialog')[0], node => node.props.role === 'switch' || node.props.className === 'bt-set-hint')
  const lastItem = rows.findIndex(node => node.props.role === 'switch' && node.props['aria-label'] === 'API_CREDENTIAL')
  const note = rows.findIndex(node => node.props.className === 'bt-set-hint' && text(node) === disclosure)
  assert.ok(lastItem >= 0 && note > lastItem)
  await card.click('LOGIN', 'switch')
  await card.click('API_CREDENTIAL', 'switch')
  assert.deepEqual(card.copies, [
    { store, connection: identity, provider, ...proof, items: [{ name: 'LOGIN', item: login.id, field: 'password', purpose: '' }] },
    { store, connection: identity, provider, ...proof, items: [{ name: 'API_CREDENTIAL', item: api.id, field: 'credential', purpose: '' }] },
  ])
})

test('1Password refuses a taken name and suggests a provider-specific fallback', async () => {
  const card = fixture({ saved: [{ name: 'LOGIN', scope: [], createdAt: 0 }],
    items: [[login, { ...login, id: projects[0].id + '/' + 'f'.repeat(26), name: '123' }], [api]] })
  await card.open()
  assert.ok(card.find(node => node.props.role === 'switch' && node.props['aria-label'] === 'ONEPASSWORD_ITEM_1'))
  await card.click('LOGIN', 'switch')
  assert.equal(text(card.find(node => node.props.role === 'alert')), 'Choose a name that is not already saved.')
  assert.deepEqual(card.copies, [])
})

test('1Password explains its selection after an empty vault list', async () => {
  const card = fixture({ items: [[], []] })
  await card.open()
  const hints = visit(card.find(node => node.type === 'dialog'), node => node.props.className === 'bt-set-hint').map(text)
  assert.deepEqual(hints.slice(-3), ['No items', 'No items', disclosure])
})

test('1Password shows the listing rate limit and keeps the list open for retry', async () => {
  const card = fixture({ listingError: rate })
  await card.open()
  assert.equal(text(card.find(node => node.props.role === 'status' && text(node) === rate)), rate)
  assert.equal(card.itemCalls(), 3)
  await card.click('Try again')
  assert.equal(card.itemCalls(), 4)
})

test('1Password shows the reread rate limit after a lost import reply and keeps the token connected', async () => {
  const card = fixture({ lostImportReply: true })
  await card.open()
  await card.click('LOGIN', 'switch')
  assert.equal(card.copies.length, 1)
  assert.equal(card.itemCalls(), 4)
  assert.equal(text(card.find(node => node.props.role === 'alert')), rate)
  assert.ok(card.find(node => node.props.role === 'switch' && node.props['aria-label'] === 'API_CREDENTIAL'))
  assert.ok(card.button('Lock'))
})

test('1Password rate-limit text is translated for host refusals', () => {
  let dictionary
  const dispose = installLocale({
    getLocale: () => ({ active: 'zh' }),
    register(_namespace, _language, words) { dictionary = words },
    bind: () => key => dictionary?.[key] ?? key,
  })
  try {
    assert.equal(hostText(rate), '已达到 1Password 请求次数上限。请稍后再试。')
  } finally {
    dispose()
  }
})

test('available 1Password copies show their provider and Update hint', async () => {
  const card = fixture({ saved: [{ name: 'COPIED', scope: [], createdAt: 0, importedFrom: 'fixture-source' }] })
  await card.ready()
  card.find(node => node.type === 'button' && text(node).includes('COPIED')).props.onClick()
  assert.ok(card.find(node => node.props.className === 'bt-set-hint' && text(node) === copyHint))
})
