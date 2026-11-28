import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { renderVaultSettings, text, visit } from './fixtures/vault-settings-render.mjs'

function fixture({ present = true, readOnly, hostname = 'localhost', protocol = 'http:', initial = 'locked' } = {}) {
  let state = initial
  let unlockFails = true
  let unlockCorrect = false
  const password = randomBytes(32).toString('hex')
  const calls = []
  const mapping = []
  const sample = { id: '00000000-0000-0000-0000-000000000001', name: 'Fixture item',
    fields: [{ selector: 'login.password', label: 'Password' }, { selector: 'field:sample', label: 'sample' }] }
  const proof = { identity: 'bw:https://vault.bitwarden.com#fixture', registration: 'fixture', generation: 1 }
  const roster = { byId: {}, bots: [], secretSourcesPresent: present, readOnly,
    secretSources: { providers: present ? ['bitwarden'] : [], rows: [], store: {} } }
  const actions = {
    async vaultStatus() { return { present: true, state, connected: state !== 'unauthenticated',
      provider: 'bitwarden', connection: proof.identity, ...proof } },
    async vaultUnlock(value) {
      unlockCorrect = value === password
      if (unlockFails) throw new Error('fixture refused')
      state = 'unlocked'
    },
    async vaultLock() { calls.push('lock'); state = 'locked' },
    async vaultItems(search) { calls.push(search); return { items: [sample], ...proof } },
    async secretImport({ items }) { mapping.push(...items); return { refused: 0 } },
  }
  const view = renderVaultSettings({ roster, actions, hostname, protocol,
    run: async promise => { try { await promise; return true } catch { return false } } })
  return { ...view, calls, mapping, sample,
    enterPassword: () => { view.input('Bitwarden master password').props.ref.current.value = password },
    passwordIsGone: () => view.input('Bitwarden master password').props.ref.current.value === '',
    unlockCorrect: () => unlockCorrect, allowUnlock: () => { unlockFails = false } }
}

test('only a registered provider shows its section, and insecure or read-only pages cannot unlock', async () => {
  assert.equal(text(fixture({ present: false }).render()).includes('Bitwarden'), false)
  const insecure = fixture({ hostname: 'fixture.example.test' })
  await insecure.ready()
  assert.equal(insecure.input('Bitwarden master password'), undefined)
  assert.equal(text(insecure.render()).includes('Unlock the vault in Settings on this computer.'), true)
  // RFC 0034 Q10: an HTTPS page on another host (Pocket, remote) may not unlock either.
  const remote = fixture({ hostname: 'fixture.example.test', protocol: 'https:' })
  await remote.ready()
  assert.equal(remote.input('Bitwarden master password'), undefined)
  assert.equal(text(remote.render()).includes('Unlock the vault in Settings on this computer.'), true)
  const readOnly = fixture({ readOnly: 'fixture' })
  await readOnly.ready()
  assert.equal(readOnly.button('Unlock'), undefined)
  assert.equal(readOnly.button('Import from Bitwarden'), undefined)
  const unsigned = fixture({ initial: 'unauthenticated' })
  await unsigned.ready()
  assert.equal(text(unsigned.render()).includes('Connect an account'), true)
})

test('unlock clears the uncontrolled password on failure and success, then lock hides the picker', async () => {
  const h = fixture()
  await h.ready()
  assert.equal(h.input('Bitwarden master password'), undefined)
  h.button('Import from Bitwarden').props.onClick()
  await h.ready()
  assert.equal(h.input('Bitwarden master password').props.value, undefined)
  h.enterPassword()
  await h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await h.ready()
  assert.equal(h.unlockCorrect() && h.passwordIsGone(), true)
  h.enterPassword()
  const field = h.input('Bitwarden master password').props.ref.current
  h.allowUnlock()
  await h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await h.ready()
  assert.equal(h.unlockCorrect() && field.value === '', true)
  assert.equal(text(h.render()).includes('Unlocked'), true)
  assert.ok(h.input('Search the vault'))
  await h.button('Lock').props.onClick()
  await h.ready()
  assert.deepEqual(h.calls, ['lock'])
  assert.equal(h.input('Search the vault'), undefined)
  assert.ok(h.button('Import from Bitwarden'))
})

test('Secrets Manager Connect keeps a typed token when Region changes to EU', async () => {
  const provider = 'bitwarden-secrets'
  const token = randomBytes(32).toString('hex')
  const requests = []
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [provider], rows: [] } },
    async call(endpoint, payload) {
      if (endpoint === 'vault-status') return { provider, state: 'unauthenticated', connected: false }
      requests.push({ endpoint, provider: payload.provider, server: payload.server, tokenMatches: payload.token === token })
      return true
    },
    run: promise => promise,
  })
  await h.ready()
  h.button('Import from Bitwarden Secrets Manager').props.onClick()
  await h.ready()
  const label = 'Bitwarden Secrets Manager access token'
  h.input(label).props.ref.current.value = token
  h.fill('Region', 'eu')
  assert.equal(h.input('Region').props.value, 'eu')
  assert.ok(h.input(label).props.ref.current.value === token, 'Region change cleared the typed token')

  const form = h.find(node => node.type === 'form')
  const [connect] = visit(form, node => node.type === 'button' && text(node) === 'Connect')
  assert.equal(connect.props.type, 'submit')
  assert.equal(connect.props.disabled, false)
  await form.props.onSubmit({ preventDefault() {}, submitter: connect })
  assert.deepEqual(requests, [{ endpoint: 'vault-token-set', provider, server: 'eu', tokenMatches: true }])
})

test('the picker imports only the selected exact field and gives new keys empty access', async () => {
  const h = fixture({ initial: 'unlocked' })
  await h.ready()
  h.button('Import from Bitwarden').props.onClick()
  await h.ready()
  h.fill('What it is for', 'Use the sample')
  h.fill('Search the vault', 'sample')
  const form = h.find(node => node.type === 'form')
  await form.props.onSubmit({ preventDefault() {} })
  assert.deepEqual(h.calls, ['sample'])
  assert.equal(text(h.render()).includes('Fixture item'), true)
  h.fill('Vault item', h.sample.id)
  h.fill('Key name', 'sample-key')
  h.fill('Vault field', 'field:sample')
  await h.button('Select item').props.onClick()
  await h.button('Import selected items').props.onClick()
  assert.equal(JSON.stringify(h.mapping) === JSON.stringify([{
    name: 'SAMPLE_KEY', purpose: 'Use the sample', connection: 'bw:https://vault.bitwarden.com#fixture',
    item: h.sample.id, field: 'field:sample', scope: [],
  }]), true)
  assert.equal(text(h.render()).includes('Fixture item'), false)
})
