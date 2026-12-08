import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { renderVaultSettings, text, visit } from './fixtures/vault-settings-render.mjs'

function fixture({ present = true, readOnly, hostname = 'localhost', protocol = 'http:', initial = 'locked' } = {}) {
  let state = initial
  let statusFails = false
  let importGate
  let unlockFails = true
  let unlockCorrect = false
  const password = randomBytes(32).toString('hex')
  const calls = []
  const mapping = []
  const sample = { id: '00000000-0000-0000-0000-000000000001', name: 'Fixture item',
    fields: [{ selector: 'login.password', label: 'Password' }, { selector: 'field:sample', label: 'sample' }] }
  const proof = { identity: 'bw:https://vault.bitwarden.com#fixture', registration: 'fixture', generation: 1 }
  const roster = { byId: {}, bots: [], secretSourcesPresent: present, readOnly,
    secretSources: { providers: present ? ['bitwarden'] : [], rows: [],
      store: { teamTag: 'fixture-team', storeId: 'fixture-store', storeRev: 'fixture-revision' } } }
  const actions = {
    async vaultStatus() {
      if (statusFails) throw new Error('fixture status failure')
      return { present: true, state, connected: state !== 'unauthenticated',
        provider: 'bitwarden', connection: proof.identity, ...proof }
    },
    async vaultUnlock(value) {
      unlockCorrect = value === password
      if (unlockFails) throw new Error('fixture refused')
      state = 'unlocked'
    },
    async vaultLock() { calls.push('lock'); state = 'locked' },
    async vaultItems(search) { calls.push(search); return { items: [sample], ...proof } },
    async secretImport({ items }) { mapping.push(...items); return importGate ? importGate.promise : { refused: 0 } },
  }
  const view = renderVaultSettings({ roster, actions, hostname, protocol,
    run: async promise => { try { await promise; return true } catch { return false } } })
  return { ...view, calls, mapping, sample,
    enterPassword: () => { view.input('Bitwarden master password').props.ref.current.value = password },
    passwordIsGone: () => view.input('Bitwarden master password').props.ref.current.value === '',
    unlockCorrect: () => unlockCorrect, allowUnlock: () => { unlockFails = false },
    failStatus: () => { statusFails = true },
    restoreStatus: () => { statusFails = false },
    holdImport: () => (importGate = Promise.withResolvers()),
    lockVault: () => { state = 'locked' },
    signOut: () => { state = 'unauthenticated' } }
}

test('only a registered provider shows its section, and insecure or read-only pages cannot unlock', async () => {
  // Connect Bitwarden (bitwarden-card.js) is the setup entry, not a provider section: it stays, since it turns Vault on.
  assert.equal(text(fixture({ present: false }).render()).replaceAll('Connect Bitwarden', '').includes('Bitwarden'), false)
  const insecure = fixture({ hostname: 'fixture.example.test' })
  await insecure.openProvider('Bitwarden')
  assert.equal(insecure.input('Bitwarden master password'), undefined)
  assert.equal(text(insecure.render()).includes('Unlock the vault in Settings on this computer.'), true)
  // RFC 0034 Q10: an HTTPS page on another host (Pocket, remote) may not unlock either.
  const remote = fixture({ hostname: 'fixture.example.test', protocol: 'https:' })
  await remote.openProvider('Bitwarden')
  assert.equal(remote.input('Bitwarden master password'), undefined)
  assert.equal(text(remote.render()).includes('Unlock the vault in Settings on this computer.'), true)
  const readOnly = fixture({ readOnly: 'fixture' })
  await readOnly.openProvider('Bitwarden')
  assert.equal(readOnly.button('Unlock'), undefined)
  assert.equal(readOnly.button('Import from Bitwarden'), undefined)
  const unsigned = fixture({ initial: 'unauthenticated' })
  await unsigned.ready()
  assert.equal(text(unsigned.render()).includes('Connect an account'), true)
})

test('unlock clears the uncontrolled password on failure and success, then lock hides the picker', async () => {
  const h = fixture()
  await h.ready()
  await h.openProvider('Bitwarden')
  assert.equal(h.input('Bitwarden master password'), undefined)
  const section = providerDetail(h)
  assert.equal(text(visit(section, node => node.type === 'h2')[0]), 'Bitwarden')
  assert.equal(text(visit(section, node => node.props.role === 'status')[0]), 'Locked')
  assert.deepEqual(visit(section, node => node.type === 'button').map(text), ['Sign out', 'Import from Bitwarden'])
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

test('an open import panel survives a failed status poll', async () => {
  const h = fixture({ initial: 'unlocked' })
  await h.openProvider('Bitwarden')
  h.button('Import from Bitwarden').props.onClick()
  await h.ready()
  assert.ok(h.input('Search the vault'))

  h.failStatus()
  await h.poll()
  assert.ok(h.input('Search the vault'))
  assert.equal(text(h.render()).includes('The vault did not answer.'), false)

  h.button('Cancel').props.onClick()
  await h.ready()
  await h.poll()
  assert.equal(text(h.render()).includes('The vault did not answer.'), true)
})

test('an open import panel closes when the vault locks and keeps its draft across one failed poll', async () => {
  // On 4d1b8f021 the Import selected items button is still present after the lock poll.
  const h = fixture({ initial: 'unlocked' })
  await h.openProvider('Bitwarden')
  h.button('Import from Bitwarden').props.onClick()
  await h.ready()
  h.fill('What it is for', 'Use the sample')
  h.fill('Search the vault', 'sample')
  const form = h.find(node => node.type === 'form')
  await form.props.onSubmit({ preventDefault() {} })
  h.fill('Vault item', h.sample.id)
  h.fill('Key name', 'sample-key')
  h.fill('Vault field', 'field:sample')
  await h.button('Select item').props.onClick()
  assert.equal(text(h.render()).includes('Fixture item'), true)
  assert.ok(h.button('Import selected items'))

  h.failStatus()
  await h.poll()
  assert.equal(text(h.render()).includes('Fixture item'), true)
  assert.ok(h.button('Import selected items'))

  h.restoreStatus()
  h.lockVault()
  await h.poll()
  assert.equal(h.button('Import selected items'), undefined)
  assert.equal(h.input('Search the vault'), undefined)
  assert.ok(h.input('Bitwarden master password'))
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
  await h.openProvider('Bitwarden Secrets Manager')
  h.button('Connect').props.onClick()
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

for (const [operation, endpoint, message] of [
  ['connect', 'vault-token-set', 'Finish signing out in Settings before connecting again.'],
  ['unlock', 'vault-unlock', 'The vault is locked. Unlock it in Settings › Vault and ask again; nothing was read.'],
]) {
  test(`a refused Secrets Manager ${operation} shows an alert beside the control until the next attempt`, async () => {
    const provider = 'bitwarden-secrets'
    const connected = operation === 'unlock'
    const retry = Promise.withResolvers()
    const dialogErrors = []
    let attempts = 0
    const h = renderVaultSettings({
      roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [provider], rows: [] } },
      async call(name, payload) {
        if (name === 'vault-status') return { provider, state: connected ? 'locked' : 'unauthenticated', connected }
        assert.equal(name, endpoint)
        assert.equal(payload.provider, provider)
        if (++attempts === 1) throw new Error(message)
        return retry.promise
      },
      run: promise => promise.then(() => true, error => { dialogErrors.push(error.message); return false }),
    })
    await h.openProvider('Bitwarden Secrets Manager')
    if (!connected) h.button('Connect').props.onClick()
    const submit = () => {
      if (connected) return h.button('Unlock').props.onClick()
      h.input('Bitwarden Secrets Manager access token').props.ref.current.value = 'fixture-token'
      return h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    }
    await submit()
    const section = providerDetail(h)
    const [row] = visit(section, node => connected ? node.props.className === 'bt-set-row bt-sx-provider-actions'
      && visit(node, child => child.type === 'button' && text(child) === 'Unlock').length > 0 : node.type === 'form')
    assert.ok(row)
    const alert = node => node.props.role === 'alert'
    assert.deepEqual(visit(row, alert).map(text), [message])
    assert.deepEqual(dialogErrors, [])

    const pending = submit()
    assert.equal(visit(h.render(), alert).length, 0)
    retry.resolve(true)
    await pending
    assert.equal(attempts, 2)
  })
}

function loginRender({ methods } = {}) {
  const provider = 'bitwarden'
  const attempt = '00000000-0000-4000-8000-000000000001'
  const methodAttempt = '00000000-0000-4000-8000-000000000002'
  const requests = []
  const store = { teamTag: 'fixture-team', storeId: 'fixture-store', storeRev: 'fixture-revision' }
  let state = 'unauthenticated'
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [provider], rows: [], store } },
    async call(endpoint, payload) {
      if (endpoint === 'vault-status') return { provider, state, connected: false }
      assert.equal(endpoint, 'vault-login')
      requests.push(structuredClone(payload))
      if (payload.cancel) return true
      if (payload.attempt === undefined && payload.server !== undefined) {
        return methods ? { step: 'method', attempt: methodAttempt, methods } : { step: 'code', attempt }
      }
      if (payload.attempt === methodAttempt && methods?.includes(payload.method)) {
        return { step: 'code', attempt, method: payload.method }
      }
      // The old form opens on a refusal and can reach the same polling assertion.
      throw Object.assign(new Error('Enter the Bitwarden verification code.'), { reason: 'code' })
    },
    run: async promise => { try { await promise; return true } catch { return false } },
  })
  const submit = async () => {
    await h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    await h.ready()
  }
  const start = async (server = 'us') => {
    await h.openProvider('Bitwarden')
    h.button('Connect').props.onClick()
    await h.ready()
    if (server === 'eu') h.fill('Region', 'eu')
    h.input('Email').props.ref.current.value = 'fixture@example.invalid'
    h.input('Bitwarden master password').props.ref.current.value = 'fixture password'
    await submit()
  }
  return { ...h, attempt, methodAttempt, requests, store, start, submit, unavailable: () => { state = 'unavailable' } }
}

test('Bitwarden Connect includes the selected region and switches to a code-only form', async () => {
  const h = loginRender()
  await h.start('eu')
  assert.deepEqual(h.requests, [{ provider: 'bitwarden', email: 'fixture@example.invalid', password: 'fixture password',
    server: 'eu', store: h.store }])
  assert.equal(h.input('Email'), undefined)
  assert.equal(h.input('Bitwarden master password'), undefined)
  assert.equal(h.input('Bitwarden verification code').props.autoFocus, true)
})

test('a Bitwarden code step survives format refusal and two unavailable polls and cancels with its attempt id', async () => {
  const h = loginRender()
  await h.start()
  assert.ok(h.input('Bitwarden verification code'))
  h.unavailable()
  await h.poll()
  await h.poll()
  assert.match(text(h.render()), /The vault did not answer\./)
  assert.ok(h.input('Bitwarden verification code'))
  h.input('Bitwarden verification code').props.ref.current.value = 'bad'
  await h.submit()
  assert.deepEqual(h.requests.at(-1), { provider: 'bitwarden', attempt: h.attempt, code: 'bad' })
  assert.equal(h.input('Bitwarden verification code').props.ref.current.value, '')

  h.button('Cancel').props.onClick()
  await h.ready()
  assert.deepEqual(h.requests.at(-1), { provider: 'bitwarden', attempt: h.attempt, cancel: true })
  assert.equal(h.input('Bitwarden verification code'), undefined)
})

for (const [method, label, hint, code] of [
  [0, 'Authenticator app', 'Enter the code from your authenticator app.', '718254'],
  [3, 'YubiKey', 'Touch your YubiKey.', 'cb'.repeat(22)],
]) {
  test(`Bitwarden shows the ${label} hint and submits its code`, async () => {
    const h = loginRender({ methods: [0, 3, 1] })
    await h.start()
    const offer = h.input('Verification method')
    const [option] = visit(offer, node => node.type === 'option' && node.props.value === method)
    assert.equal(text(option), label)
    offer.props.ref.current.value = String(method)
    await h.submit()
    assert.deepEqual(h.requests.at(-1), { provider: 'bitwarden', attempt: h.methodAttempt, method })
    assert.ok(text(h.render()).includes(hint))

    h.input('Bitwarden verification code').props.ref.current.value = code
    await h.submit()
    assert.deepEqual(h.requests.at(-1), { provider: 'bitwarden', attempt: h.attempt, code })
  })
}

test('the picker imports only the selected exact field and gives new keys empty access', async () => {
  const h = fixture({ initial: 'unlocked' })
  await h.openProvider('Bitwarden')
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


for (const [mode, provider] of [['compatibility', 'bitwarden'], ['managed', 'bitwarden']]) {
  const fallback = 'BITWARDEN_ITEM_1'
  test(mode + ' ' + provider + ' import keeps each selection until its name is unique', async () => {
    const proof = { identity: 'fixture-identity', registration: 'fixture', generation: 1 }
    const virgin = mode === 'compatibility'
    const storeId = 'a'.repeat(32)
    const store = { teamTag: 'b'.repeat(32), storeId: virgin ? 'virgin' : storeId, storeRev: 'one', conflicts: [fallback] }
    const roster = { byId: {}, bots: [], secrets: [], secretSourcesPresent: true, secretSources: { rows: [], store } }
    if (mode === 'managed') roster.secretSources.providers = [provider]
    const items = ['Fixture key', 'Fixture-key', '!!!', 'Unique'].map((name, index) => ({
      id: String(index), name, fields: [{ selector: 'login.password', label: 'Password' }],
    }))
    const sent = []
    const call = async (endpoint, payload) => {
      switch (endpoint) {
        case 'vault-status': return { ...proof, provider, connection: proof.identity, state: 'unlocked', connected: true }
        case 'vault-items': return { ...proof, items }
        case 'secret-import':
          sent.push(structuredClone(payload))
          if (sent.length === 1) throw new Error('The secrets changed; reload and try again.')
          return { refused: 0 }
        default: assert.fail('unexpected endpoint ' + endpoint)
      }
    }
    const after = promise => promise.then(answer => {
      if (sent.length === 1) {
        roster.secrets = [{ name: 'LATE', scope: [] }]
        store.storeRev = 'two'
        if (virgin) Object.assign(store, { storeId, initializedFrom: 'virgin' })
      }
      return answer
    })
    const h = renderVaultSettings({ roster, call, after,
      run: async promise => { try { await promise; return true } catch { return false } } })
    if (mode === 'managed') await h.openProvider('Bitwarden')
    h.button('Import from Bitwarden').props.onClick()
    await h.ready()
    const pick = async (item, suggested, rename) => {
      if (h.button('Select another item')) h.button('Select another item').props.onClick()
      await h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
      h.fill('Vault item', item.id)
      assert.equal(pickerName().props.value, suggested)
      if (rename) pickerName().props.onChange({ target: { value: rename } })
      await h.button('Select item').props.onClick()
    }
    const inputs = () => visit(h.render(), node => node.props['aria-label'] === 'Key name')
    const pickerName = () => inputs().at(-1)
    const selectedNames = () => Array.from(inputs(), node => node.props.value)
    const rename = (index, value) => inputs()[index].props.onChange({ target: { value } })
    const save = () => h.button('Import selected items')
    await pick(items[0], 'FIXTURE_KEY')
    assert.equal(save().props.disabled, false)
    await pick(items[1], 'FIXTURE_KEY')
    assert.deepEqual(selectedNames(), ['FIXTURE_KEY', 'FIXTURE_KEY'])
    assert.match(text(h.render()), /Another selected item uses this name. Choose a different name./)
    assert.equal(save().props.disabled, true)
    await save().props.onClick()
    assert.equal(sent.length, 0)
    rename(1, ' second-key ')
    assert.equal(save().props.disabled, false)

    await pick(items[2], fallback)
    assert.equal(save().props.disabled, true)
    assert.match(text(h.render()), /Choose a name that is not already saved./)
    rename(2, 'third')
    await pick(items[3], 'UNIQUE', 'LATE')
    await save().props.onClick()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].store.storeRev, 'one')
    assert.equal(sent[0].store.storeId, virgin ? 'virgin' : storeId)
    assert.deepEqual(selectedNames(), ['FIXTURE_KEY', ' SECOND-KEY ', 'THIRD', 'LATE'])
    assert.equal(save().props.disabled, true)
    assert.equal(inputs()[3].props['aria-invalid'], true)
    rename(3, 'fourth')
    assert.equal(save().props.disabled, false)
    // A subsequent replacement has a different store identity even within this team.
    store.storeId = 'c'.repeat(32)
    assert.match(text(h.render()), /The secrets changed; reload and try again./)
    assert.equal(save().props.disabled, true)
    await save().props.onClick()
    assert.equal(sent.length, 1)
    store.storeId = storeId
    await save().props.onClick()
    assert.equal(sent[1].store.storeId, storeId)
    assert.equal(sent[1].store.storeRev, 'two')
    assert.deepEqual(Array.from(sent[1].items, item => [item.name, item.item]), [
      ['FIXTURE_KEY', '0'], ['SECOND_KEY', '1'], ['THIRD', '2'], ['FOURTH', '3'],
    ])
    assert.equal(sent[1].items.some(item => 'title' in item), false)
  })
}

function stackedFormChildren(h) {
  const form = h.find(node => node.type === 'form')
  for (const name of ['bt-set-row', 'bt-set-paste', 'bt-secret-add']) {
    assert.ok(form.props.className.split(' ').includes(name))
  }
  return form.props.children.filter(Boolean)
}

function assertFormActions(row, submitLabel) {
  assert.equal(row.type, 'div')
  assert.equal(row.props.className, 'bt-secret-row-actions')
  const children = row.props.children.filter(Boolean)
  assert.deepEqual(children.map(node => [node.type, node.props.type, text(node)]), [
    ['button', 'button', 'Cancel'],
    ['button', 'submit', submitLabel],
  ])
}

test('the Secrets Manager connect form puts the token and Region above Cancel and Connect', async () => {
  const provider = 'bitwarden-secrets'
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [provider], rows: [] } },
    async call(endpoint) {
      assert.equal(endpoint, 'vault-status')
      return { provider, state: 'unauthenticated', connected: false }
    },
    run: promise => promise,
  })
  await h.openProvider('Bitwarden Secrets Manager')
  h.button('Connect').props.onClick()

  const children = stackedFormChildren(h)
  assert.equal(children.length, 3)
  const [tokenField, region, actions] = children
  const [token] = visit(tokenField, node => node.type === 'input')
  assert.equal(token.props['aria-label'], 'Bitwarden Secrets Manager access token')
  assert.equal(token.props.type, 'password')
  assert.equal(visit(region, node => node.type === 'select')[0].props['aria-label'], 'Region')
  assertFormActions(actions, 'Connect')

  const section = providerDetail(h)
  const [head] = visit(section, node => node.props.className === 'bt-set-row bt-sx-provider-head')
  assert.equal(text(visit(head, node => node.type === 'h2')[0]), 'Bitwarden Secrets Manager')
  const [status] = visit(head, node => node.props.role === 'status')
  assert.equal(text(status), 'Connect an account')
})

test('the personal Bitwarden forms use the same rows', async () => {
  const h = loginRender()
  await h.openProvider('Bitwarden')
  h.button('Connect').props.onClick()
  const credentials = stackedFormChildren(h)
  assert.equal(credentials.length, 4)
  assert.deepEqual(visit(credentials.slice(0, 2), node => node.type === 'input').map(node => node.props['aria-label']),
    ['Email', 'Bitwarden master password'])
  assert.equal(visit(credentials[2], node => node.type === 'select')[0].props['aria-label'], 'Region')
  assertFormActions(credentials[3], 'Connect')

  h.input('Email').props.ref.current.value = 'fixture@example.invalid'
  h.input('Bitwarden master password').props.ref.current.value = 'fixture password'
  await h.submit()
  const method = loginRender({ methods: [0, 3, 1] })
  await method.start()
  for (const [view, type, label, submitLabel] of [
    [h, 'input', 'Bitwarden verification code', 'Connect'],
    [method, 'select', 'Verification method', 'Continue'],
  ]) {
    const children = stackedFormChildren(view)
    assert.equal(children.length, 3)
    const [hint, field, actions] = children
    assert.equal(hint.type, 'span')
    assert.equal(hint.props.className, 'bt-set-hint')
    assert.equal(field.type, type)
    assert.equal(field.props['aria-label'], label)
    assertFormActions(actions, submitLabel)
    assert.equal(visit(view.render(), node => node.type === 'button' && text(node) === 'Cancel').length, 1)
  }
})

for (const [name, state, managed, open] of [
  ['connect', 'unauthenticated', true, 'Connect'],
  ['replace', 'locked', true, 'Replace token'],
  ['compatibility set token', 'locked', false, null],
]) {
  test(`Secrets Manager ${name} trims whitespace around the access token`, async () => {
    const provider = 'bitwarden-secrets'
    const token = randomBytes(32).toString('hex')
    const requests = []
    const h = renderVaultSettings({
      roster: { byId: {}, bots: [], secretSourcesPresent: true,
        secretSources: { rows: [], providers: managed ? [provider] : undefined } },
      async call(endpoint, payload) {
        if (endpoint === 'vault-status') return { provider, state, connected: state === 'locked',
          connection: 'fixture-connection', connectionKnown: true }
        requests.push({ endpoint, provider: payload.provider, tokenMatches: payload.token === token })
        return true
      },
      run: promise => promise,
    })
    await h.openProvider(managed ? 'Bitwarden Secrets Manager' : 'Vault')
    if (open) h.button(open).props.onClick()
    h.input('Bitwarden Secrets Manager access token').props.ref.current.value = ' ' + token + '\n'
    if (managed) await h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    else await h.button('Set token').props.onClick()
    assert.deepEqual(requests, [{ endpoint: 'vault-token-set', provider, tokenMatches: true }])
  })
}

test('personal Bitwarden Connect preserves trailing whitespace in the master password', async () => {
  const h = loginRender()
  await h.openProvider('Bitwarden')
  h.button('Connect').props.onClick()
  h.input('Email').props.ref.current.value = 'fixture@example.invalid'
  h.input('Bitwarden master password').props.ref.current.value = 'fixture password '
  await h.submit()
  assert.equal(h.requests[0].password, 'fixture password ')
})

const manager = 'bitwarden-secrets'
const managerEntry = 'Import from Bitwarden Secrets Manager'
const alpha = { id: 'alpha', name: 'Alpha' }
const beta = { id: 'beta', name: 'Beta' }
const gamma = { id: 'gamma', name: 'Gamma' }
const managerKey = (id, name, copies) => ({ id, name, fields: [{ selector: 'value', label: 'Value' }],
  ...(copies === undefined ? {} : { copies }) })
const copiedKey = managerKey('key-1', 'copied-key')
const nextKey = managerKey('key-2', 'beta key')
const copiedRow = (name, purpose = '') => ({ name, purpose, importedFrom: 'src1', scope: [] })

function managerKeys({ projects = [alpha], keys = { alpha: [copiedKey] }, secrets = [], unavailable = [], failing = new Set(),
  more = {}, deferred = new Map() } = {}) {
  const proof = { identity: 'bws:fixture', registration: 'fixture', generation: 1 }
  const store = { teamTag: 'fixture-team', storeId: 'fixture-store', storeRev: 'revision-0', unavailable,
    sources: secrets.length + unavailable.length ? [{ id: 'src1', provider: manager, count: secrets.length + unavailable.length, updatedAt: 1 }] : [] }
  const roster = { byId: {}, bots: [], secrets, secretSourcesPresent: true, secretSources: { providers: [manager], rows: [], store } }
  const calls = []
  let status = { ...proof, provider: manager, state: 'unlocked', connected: true, connection: proof.identity }
  let change
  let revision = 0
  const stored = () => ({ teamTag: store.teamTag, storeId: store.storeId, storeRev: store.storeRev })
  const listingCalls = () => calls.filter(([endpoint]) => endpoint === 'vault-items').map(([, body]) => body)
  const writes = () => calls.filter(([endpoint]) => endpoint.startsWith('secret-'))
  const syncSources = () => {
    const count = [...roster.secrets, ...store.unavailable].filter(row => row.importedFrom === 'src1').length
    store.sources = count ? [{ id: 'src1', provider: manager, count, updatedAt: 1 }] : []
  }
  syncSources()
  const call = async (endpoint, body) => {
    if (endpoint === 'vault-status') {
      if (failing.has(endpoint)) throw new Error('fixture status failure')
      return status
    }
    calls.push([endpoint, JSON.parse(JSON.stringify(body))])
    const target = endpoint === 'vault-items' ? body.project ?? 'projects' : endpoint
    const waiting = deferred.get(target)
    const override = waiting ? await waiting.promise : undefined
    if (failing.has(target)) throw new Error(target.startsWith('secret-') ? 'The provider changed. Open Import again.' : 'fixture list failure')
    if (endpoint === 'vault-items') {
      return override ?? (body.project === undefined ? { ...proof, projects, items: [] }
        : { ...proof, items: keys[body.project], more: more[body.project] })
    }
    switch (endpoint) {
      case 'secret-import': {
        const answer = override ?? { copied: 1, removed: 0, refused: 0 }
        if (answer.copied === 1) {
          const [{ name, purpose }] = body.items
          change = () => { roster.secrets = [...roster.secrets, copiedRow(name, purpose)] }
        }
        return answer
      }
      case 'secret-update':
        change = () => { roster.secrets = roster.secrets.map(row => row.name === body.name ? { ...row, purpose: body.purpose } : row) }
        return true
      case 'secret-delete':
        change = () => {
          roster.secrets = roster.secrets.filter(row => row.name !== body.name)
          store.unavailable = store.unavailable.filter(row => row.name !== body.name)
        }
        return true
      case 'secret-import-remove':
        change = () => {
          roster.secrets = roster.secrets.filter(row => row.importedFrom !== body.sourceId)
          store.unavailable = store.unavailable.filter(row => row.importedFrom !== body.sourceId)
        }
        return true
      default: assert.fail('unexpected endpoint ' + endpoint)
    }
  }
  const h = renderVaultSettings({ roster, call, after: async promise => {
    const answer = await promise
    if (change) {
      change()
      change = undefined
      store.storeRev = 'revision-' + ++revision
      syncSources()
    }
    return answer
  }, run: () => assert.fail('managed key writes report errors in the row') })
  const switches = () => visit(h.render(), node => node.props.role === 'switch')
  const row = name => h.find(node => node.props.role === 'group' && node.props['aria-label'] === name)
  const within = (name, matches) => visit(row(name), matches)[0]
  return { ...h, roster, store, stored, proof, listingCalls, writes, switches,
    status: value => { status = { ...status, ...value } },
    headings: () => visit(h.render(), node => node.props.role === 'heading').map(text),
    toggle: name => within(name, node => node.props.role === 'switch'),
    description: name => within(name, node => node.props['aria-label'] === 'What it is for'),
    alert: name => within(name, node => node.props.role === 'alert'),
    async open() {
      await h.openProvider('Bitwarden Secrets Manager')
      h.button(managerEntry).props.onClick()
      await h.ready()
    },
  }
}

const listing = project => ({ search: '', provider: manager, ...(project === undefined ? {} : { project }) })
const enter = { key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() {} }
const renameManagerKey = (h, name, draft) => {
  h.input('Rename ' + name).props.onClick()
  const input = h.input('Key name')
  assert.equal(input.props.autoFocus, true)
  input.props.onChange({ target: { value: draft } })
  assert.equal(h.input('Key name').props.value, draft.toUpperCase())
  h.input('Key name').props.onKeyDown(enter)
}

test("the Secrets Manager import lists every project's keys at once, grouped, all off", async () => {
  const waiting = Promise.withResolvers()
  const h = managerKeys({ projects: [beta, alpha], keys: {
    alpha: [copiedKey, managerKey('key-3', '!!!')], beta: [managerKey('key-4', '###'), nextKey],
  }, deferred: new Map([[alpha.id, waiting]]) })
  await h.ready()
  assert.deepEqual(h.switches(), [])
  await h.open()
  assert.deepEqual(h.listingCalls(), [listing(), listing(alpha.id)])
  waiting.resolve()
  await h.ready()
  assert.deepEqual(h.listingCalls(), [listing(), listing(alpha.id), listing(beta.id)])
  assert.deepEqual(h.headings(), ['Alpha', 'Beta'])
  assert.deepEqual(h.switches().map(node => node.props['aria-label']),
    ['BITWARDEN_SECRETS_ITEM_1', 'COPIED_KEY', 'BITWARDEN_SECRETS_ITEM_2', 'BETA_KEY'])
  for (const node of h.switches()) {
    const name = node.props['aria-label']
    assert.equal(node.props['aria-checked'], false)
    assert.ok(h.input('Rename ' + name))
    assert.ok(h.description(name))
  }
  assert.equal(h.button('List projects'), undefined)
  assert.equal(h.button('Select item'), undefined)
  assert.equal(h.input('Vault project'), undefined)
})

test('one Secrets Manager project has no group header', async () => {
  const h = managerKeys()
  await h.open()
  assert.deepEqual(h.headings(), [])
  assert.ok(h.toggle('COPIED_KEY'))
})

test('Secrets Manager projects show loading, empty, retry, and more than the cap', async () => {
  const waiting = Promise.withResolvers()
  const failing = new Set([beta.id])
  const h = managerKeys({ projects: [alpha, beta, gamma], keys: { alpha: [], beta: [nextKey], gamma: [copiedKey] },
    failing, more: { gamma: 3 }, deferred: new Map([['projects', waiting]]) })
  await h.open()
  assert.match(text(h.render()), /Loading…/)
  waiting.resolve()
  await h.ready()
  assert.match(text(h.render()), /No items/)
  assert.match(text(h.render()), /The vault items could not be listed\./)
  assert.match(text(h.render()), /and 3 more/)
  assert.ok(h.toggle('COPIED_KEY'))
  failing.delete(beta.id)
  h.button('Try again').props.onClick()
  await h.ready()
  assert.deepEqual(h.listingCalls(), [listing(), listing(alpha.id), listing(beta.id), listing(gamma.id), listing(beta.id)])
  assert.ok(h.toggle('BETA_KEY'))
  assert.equal(h.button('Try again'), undefined)
})

test('retrying a failed project listing starts at the top, and a changed proof stops subsequent reads', async () => {
  const waiting = Promise.withResolvers()
  const failing = new Set(['projects'])
  const h = managerKeys({ projects: [alpha, beta, gamma], keys: { alpha: [copiedKey] }, failing,
    deferred: new Map([[beta.id, waiting]]) })
  await h.open()
  assert.match(text(h.render()), /The vault items could not be listed\./)
  assert.deepEqual(h.listingCalls(), [listing()])
  failing.clear()
  h.button('Try again').props.onClick()
  await h.ready()
  assert.ok(h.toggle('COPIED_KEY'), 'the first project renders while Beta is pending')
  waiting.resolve({ ...h.proof, generation: 2, items: [nextKey] })
  await h.ready()
  assert.deepEqual(h.listingCalls(), [listing(), listing(), listing(alpha.id), listing(beta.id)])
  assert.match(text(h.render()), /The provider changed\. Open Import again\./)
  assert.deepEqual(h.switches(), [])
})

test('renaming an off key and switching it on imports it once with its name and description, and the row leaves the list', async () => {
  const waiting = Promise.withResolvers()
  const h = managerKeys({ keys: { alpha: [copiedKey, nextKey] }, deferred: new Map([['secret-import', waiting]]) })
  await h.open()
  renameManagerKey(h, 'COPIED_KEY', 'my key-2')
  h.description('MY_KEY_2').props.onChange({ target: { value: 'Fixture purpose' } })
  const saving = h.toggle('MY_KEY_2').props.onClick()
  assert.match(text(h.render()), /Saving…/)
  assert.ok(h.switches().every(node => node.props.disabled))
  assert.deepEqual(h.writes(), [['secret-import', { store: h.stored(), connection: h.proof.identity, provider: manager, ...h.proof,
    items: [{ name: 'MY_KEY_2', item: copiedKey.id, field: 'value', purpose: 'Fixture purpose' }] }]])
  waiting.resolve({ copied: 1, removed: 0, refused: 0 })
  await saving
  assert.equal(h.toggle('MY_KEY_2'), undefined)
  assert.equal(h.find(node => node.props.role === 'group' && node.props['aria-label'] === 'MY_KEY_2'), undefined)
  assert.ok(h.find(node => node.type === 'code' && text(node) === 'MY_KEY_2'), 'the copy is in the Secrets list')
  h.input('Rename BETA_KEY').props.onClick()
  h.fill('Key name', 'discard me')
  let stopped = false
  const discard = h.input('Key name').props
  discard.onKeyDown({ key: 'Escape', stopPropagation() { stopped = true } })
  discard.onBlur()
  assert.ok(stopped)
  assert.ok(h.toggle('BETA_KEY'))
})

test('refusals stay in the row and nothing is sent for a bad or taken name', async () => {
  const h = managerKeys({ keys: { alpha: [copiedKey, nextKey, managerKey('key-3', 'third')] },
    secrets: [{ name: 'COPIED_KEY', scope: [] }], failing: new Set(['secret-import']) })
  await h.open()
  await h.toggle('COPIED_KEY').props.onClick()
  assert.equal(text(h.alert('COPIED_KEY')), 'Choose a name that is not already saved.')
  renameManagerKey(h, 'BETA_KEY', '1abc')
  assert.equal(text(h.alert('1ABC')), 'A name uses capitals, digits, and underscores, and starts with a letter')
  assert.equal(h.toggle('1ABC').props.disabled, true)
  assert.deepEqual(h.writes(), [])
  await h.toggle('THIRD').props.onClick()
  assert.equal(text(h.alert('THIRD')), 'The provider changed. Open Import again.')
  assert.equal(h.toggle('THIRD').props['aria-checked'], false)
  h.store.storeId = 'replacement-store'
  assert.match(text(h.render()), /The secrets changed; reload and try again\./)
  assert.ok(h.switches().every(node => node.props.disabled))
})

test('an imported key is not in the import list and comes back off when its copy is removed elsewhere', async () => {
  const h = managerKeys({ projects: [beta], keys: { beta: [{ ...nextKey, copies: ['RENAMED'] }] },
    secrets: [copiedRow('RENAMED', 'Saved purpose')] })
  await h.open()
  assert.deepEqual(h.switches(), [])
  assert.match(text(h.render()), /No items/)
  assert.ok(h.find(node => node.type === 'code' && text(node) === 'RENAMED'), 'the copy is in the Secrets list')
  h.roster.secrets = []
  assert.equal(h.toggle('BETA_KEY').props['aria-checked'], false)
  assert.ok(h.input('Rename BETA_KEY'))
  assert.doesNotMatch(text(h.render()), /No items/)
})

test('a name freed elsewhere and used for another key keeps the first key in the list', async () => {
  const h = managerKeys({ keys: { alpha: [{ ...copiedKey, copies: ['RENAMED'] }, nextKey] }, secrets: [copiedRow('RENAMED')] })
  await h.open()
  assert.deepEqual(h.switches().map(node => node.props['aria-label']), ['BETA_KEY'])
  h.roster.secrets = []
  assert.deepEqual(h.switches().map(node => node.props['aria-label']), ['BETA_KEY', 'COPIED_KEY'])
  renameManagerKey(h, 'BETA_KEY', 'renamed')
  await h.toggle('RENAMED').props.onClick()
  assert.deepEqual(h.writes().map(([endpoint, body]) => [endpoint, body.items]),
    [['secret-import', [{ name: 'RENAMED', item: nextKey.id, field: 'value', purpose: '' }]]])
  assert.deepEqual(h.switches().map(node => node.props['aria-label']), ['COPIED_KEY'])
  assert.equal(h.toggle('COPIED_KEY').props['aria-checked'], false)
})

test("a name freed elsewhere and reused by another provider's copy keeps the Secrets Manager key in the list", async () => {
  const h = managerKeys({ keys: { alpha: [{ ...copiedKey, copies: ['RENAMED'] }] }, secrets: [copiedRow('RENAMED')] })
  await h.open()
  assert.deepEqual(h.switches(), [])
  h.roster.secrets = [{ name: 'RENAMED', purpose: '', importedFrom: 'personal', scope: [] }]
  h.store.sources = [{ id: 'personal', provider: 'bitwarden', count: 1, updatedAt: 1 }]
  assert.deepEqual(h.switches().map(node => node.props['aria-label']), ['COPIED_KEY'])
  assert.equal(h.toggle('COPIED_KEY').props['aria-checked'], false)
})

test('a key saved under two names stays out of the list until both copies are removed', async () => {
  const h = managerKeys({ keys: { alpha: [{ ...copiedKey, copies: ['BUILD_KEY', 'DEPLOY_KEY'] }, nextKey] },
    secrets: [copiedRow('BUILD_KEY'), copiedRow('DEPLOY_KEY')] })
  await h.open()
  assert.deepEqual(h.switches().map(node => node.props['aria-label']), ['BETA_KEY'])
  for (const name of ['BUILD_KEY', 'DEPLOY_KEY']) assert.ok(h.find(node => node.type === 'code' && text(node) === name))
  h.roster.secrets = [copiedRow('BUILD_KEY')]
  assert.deepEqual(h.switches().map(node => node.props['aria-label']), ['BETA_KEY'])
  h.roster.secrets = []
  assert.deepEqual(h.switches().map(node => node.props['aria-label']), ['BETA_KEY', 'COPIED_KEY'])
  assert.equal(h.toggle('COPIED_KEY').props['aria-checked'], false)
})

test('Hide collapses the Secrets Manager list and a lock unmounts it', async () => {
  const h = managerKeys()
  await h.open()
  assert.ok(h.button('Hide'))
  assert.equal(h.button(managerEntry), undefined)
  h.button('Hide').props.onClick()
  assert.deepEqual(h.switches(), [])
  assert.ok(h.button(managerEntry))
  await h.open()
  h.status({ state: 'locked' })
  await h.poll()
  assert.deepEqual(h.switches(), [])
  assert.match(text(h.render()), /Locked/)
})

for (const scenario of ['refused import', 'missing key', 'successful import']) {
  test('a pressed Secrets Manager switch survives failed status polls for a ' + scenario, async () => {
    const waiting = Promise.withResolvers()
    const failing = new Set()
    const h = managerKeys({ failing, keys: { alpha: [copiedKey, nextKey] }, deferred: new Map([['secret-import', waiting]]) })
    await h.open()
    const saving = h.toggle('COPIED_KEY').props.onClick()
    assert.match(text(h.render()), /Saving…/)
    failing.add('vault-status')
    for (let i = 0; i < 3; i++) await h.poll()
    assert.ok(h.toggle('COPIED_KEY'))
    assert.match(text(h.render()), /Saving…/)
    if (scenario === 'successful import') {
      waiting.resolve({ copied: 1, removed: 0, refused: 0 })
      await saving
      assert.equal(h.toggle('COPIED_KEY'), undefined)
      assert.ok(h.toggle('BETA_KEY'))
      await h.poll()
      await h.poll()
      assert.deepEqual(h.switches(), [])
    } else {
      const message = scenario === 'missing key' ? 'Some selected items could not be copied.' : 'The provider changed. Open Import again.'
      if (scenario === 'missing key') waiting.resolve({ copied: 0, removed: 0, refused: 1 })
      else waiting.reject(new Error(message))
      await saving
      assert.equal(text(h.alert('COPIED_KEY')), message)
      assert.equal(h.toggle('COPIED_KEY').props['aria-checked'], false)
      await h.poll()
      await h.poll()
      assert.equal(text(h.alert('COPIED_KEY')), message)
    }
  })
}

test('a refused import survives failed polls and clearing the refusal releases the list', async () => {
  const waiting = Promise.withResolvers()
  const failing = new Set()
  const h = managerKeys({ failing, deferred: new Map([['secret-import', waiting]]) })
  await h.open()
  const saving = h.toggle('COPIED_KEY').props.onClick()
  assert.match(text(h.render()), /Saving…/)
  failing.add('vault-status')
  await h.poll()
  await h.poll()
  assert.match(text(h.render()), /Saving…/)
  waiting.reject(new Error('The secrets changed; reload and try again.'))
  await saving
  await h.ready()
  await h.poll()
  assert.equal(text(h.alert('COPIED_KEY')), 'The secrets changed; reload and try again.')
  assert.equal(h.toggle('COPIED_KEY').props['aria-checked'], false)
  h.description('COPIED_KEY').props.onChange({ target: { value: 'Try another purpose' } })
  await h.poll()
  assert.deepEqual(h.switches(), [])
})

for (const confirmed of [true, false]) {
  test('a re-import whose reply is lost ' + (confirmed ? 'hides the saved row and releases the list'
    : 'keeps its refusal until it is cleared, then releases the list'), async () => {
    const waiting = Promise.withResolvers()
    const failing = new Set()
    const keys = { alpha: [{ ...copiedKey, copies: ['N_KEY'] }] }
    const h = managerKeys({ keys, secrets: [copiedRow('N_KEY')], failing, deferred: new Map([['secret-import', waiting]]) })
    await h.open()
    assert.deepEqual(h.switches(), [])
    h.roster.secrets = []
    renameManagerKey(h, 'COPIED_KEY', 'n_key')
    const saving = h.toggle('N_KEY').props.onClick()
    assert.match(text(h.render()), /Saving…/)
    // The store saves the copy, then the reply is lost.
    h.roster.secrets = [copiedRow('N_KEY')]
    assert.ok(h.toggle('N_KEY'), 'the row being saved stays mounted')
    keys.alpha = [{ ...copiedKey, copies: ['N_KEY'] }]
    if (!confirmed) failing.add(alpha.id)
    const lost = 'Could not reach DSH. Check that it is still running.'
    waiting.reject(new Error(lost))
    await saving
    await h.ready()
    assert.deepEqual(h.listingCalls(), [listing(), listing(alpha.id), listing(alpha.id)], 'the project was read again')
    assert.equal(h.writes().length, 1)
    failing.add('vault-status')
    if (confirmed) {
      assert.deepEqual(h.switches(), [])
      assert.equal(h.find(node => node.props.role === 'alert'), undefined)
    } else {
      assert.equal(text(h.alert('N_KEY')), lost)
      await h.poll()
      await h.poll()
      assert.equal(text(h.alert('N_KEY')), lost, 'the refusal stays visible')
      h.description('N_KEY').props.onChange({ target: { value: 'clear' } })
      assert.deepEqual(h.switches(), [])
    }
    assert.ok(h.button('Hide'))
    await h.poll()
    await h.poll()
    assert.equal(h.button('Hide'), undefined, 'the released list closes after failed polls')
  })
}

test('a refused import keeps its row when the re-read no longer lists the key, until the refusal is cleared', async () => {
  const waiting = Promise.withResolvers()
  const keys = { alpha: [copiedKey] }
  const failing = new Set()
  const h = managerKeys({ keys, failing, deferred: new Map([['secret-import', waiting]]) })
  await h.open()
  const saving = h.toggle('COPIED_KEY').props.onClick()
  keys.alpha = []
  waiting.resolve({ copied: 0, removed: 0, refused: 1 })
  await saving
  await h.ready()

  assert.deepEqual(h.listingCalls(), [listing(), listing(alpha.id), listing(alpha.id)])
  assert.equal(text(h.alert('COPIED_KEY')), 'Some selected items could not be copied.')
  assert.doesNotMatch(text(h.render()), /No items/)
  // A second press on the retained row reads its project again and keeps the row and its refusal.
  await h.toggle('COPIED_KEY').props.onClick()
  await h.ready()
  assert.deepEqual(h.listingCalls(), [listing(), listing(alpha.id), listing(alpha.id), listing(alpha.id)])
  assert.equal(text(h.alert('COPIED_KEY')), 'Some selected items could not be copied.')
  assert.doesNotMatch(text(h.render()), /No items/)
  failing.add('vault-status')
  await h.poll()
  await h.poll()
  assert.equal(text(h.alert('COPIED_KEY')), 'Some selected items could not be copied.')

  h.description('COPIED_KEY').props.onChange({ target: { value: 'clear' } })
  assert.deepEqual(h.switches(), [])
  assert.match(text(h.render()), /No items/)
  assert.ok(h.button('Hide'))
  await h.poll()
  await h.poll()
  assert.equal(h.button('Hide'), undefined)
})

for (const target of ['projects', alpha.id]) {
  test('a refused Secrets Manager token shows its reason in the list and keeps it after the lock · ' + target, async () => {
    const waiting = Promise.withResolvers()
    const h = managerKeys({ deferred: new Map([[target, waiting]]) })
    await h.open()
    waiting.reject(new Error('Wrong token or region.'))
    await h.ready()
    const openText = text(providerDetail(h))
    assert.ok(h.button('Try again'))
    assert.ok(h.find(node => node.props.role === 'status' && text(node) === 'Wrong token or region.'))
    assert.equal(openText.match(/Wrong token or region\./g)?.length, 1)
    assert.doesNotMatch(openText, /The vault items could not be listed\./)
    // Let the refusal's immediate status check schedule the next poll.
    await h.ready()
    h.status({ state: 'locked' })
    await h.poll()
    const lockedText = text(providerDetail(h))
    assert.deepEqual(h.switches(), [])
    assert.equal(h.button('Hide'), undefined)
    assert.equal(h.button('Try again'), undefined)
    assert.ok(h.find(node => node.props.role === 'status' && text(node) === 'Locked'))
    assert.ok(h.find(node => node.props.role === 'alert' && text(node) === 'Wrong token or region.'))
    assert.equal(lockedText.match(/Wrong token or region\./g)?.length, 1)
    assert.doesNotMatch(lockedText, /The vault items could not be listed\./)
  })
}

test('a refused Secrets Manager token met by the re-read after an import shows its reason once and keeps it after the lock', async () => {
  const waiting = Promise.withResolvers()
  const reread = Promise.withResolvers()
  const deferred = new Map([['secret-import', waiting]])
  const h = managerKeys({ deferred })
  await h.open()
  deferred.set(alpha.id, reread)
  const saving = h.toggle('COPIED_KEY').props.onClick()
  waiting.resolve({ copied: 0, removed: 0, refused: 1 })
  await h.ready()
  reread.reject(new Error('Wrong token or region.'))
  await saving
  await h.ready()

  assert.equal(text(h.alert('COPIED_KEY')), 'Wrong token or region.')
  const openText = text(providerDetail(h))
  assert.equal(openText.match(/Wrong token or region\./g)?.length, 1)
  assert.doesNotMatch(openText, /The vault items could not be listed\./)

  await h.ready()
  h.status({ state: 'locked' })
  await h.poll()
  const lockedText = text(providerDetail(h))
  assert.deepEqual(h.switches(), [])
  assert.equal(h.button('Hide'), undefined)
  assert.ok(h.find(node => node.props.role === 'status' && text(node) === 'Locked'))
  assert.ok(h.find(node => node.props.role === 'alert' && text(node) === 'Wrong token or region.'))
  assert.equal(lockedText.match(/Wrong token or region\./g)?.length, 1)
  assert.doesNotMatch(lockedText, /The vault items could not be listed\./)
})

for (const [state, label] of [['locked', 'Locked'], ['unauthenticated', 'Connect an account'], ['unlocked', 'Unlocked']]) {
  test('a definitive ' + (state === 'unlocked' ? 'account change' : state) + ' hides Secrets Manager keys during a write', async () => {
    const waiting = Promise.withResolvers()
    const failing = new Set()
    const h = managerKeys({ projects: [alpha, beta], keys: { alpha: [copiedKey], beta: [nextKey] },
      failing, deferred: new Map([['secret-import', waiting]]) })
    await h.open()
    const saving = h.toggle('COPIED_KEY').props.onClick()
    h.status({ state, connected: state !== 'unauthenticated', ...(state === 'unlocked' ? { identity: 'bws:other' } : {}) })
    await h.poll()
    const hidden = () => {
      assert.deepEqual(h.switches(), [])
      assert.deepEqual(h.headings(), [])
      assert.doesNotMatch(text(h.render()), /COPIED_KEY|BETA_KEY|copied-key|beta key|Saving…/)
      assert.ok(text(h.render()).includes(label))
    }
    hidden()
    waiting.resolve({ copied: 0, removed: 0, refused: 1 })
    await saving
    await h.ready()
    hidden()
    if (state === 'locked') {
      h.status({ state: 'unlocked' })
      await h.poll()
      assert.deepEqual(h.listingCalls(), [listing(), listing(alpha.id), listing(beta.id), listing(), listing(alpha.id), listing(beta.id)])
      assert.ok(h.toggle('COPIED_KEY'))
      failing.add('vault-status')
      await h.poll()
      assert.ok(h.toggle('COPIED_KEY'))
      await h.poll()
      assert.deepEqual(h.switches(), [])
    }
  })
}

async function submitPersonalImport(h) {
  await h.openProvider('Bitwarden')
  h.button('Import from Bitwarden').props.onClick()
  await h.ready()
  h.fill('What it is for', 'Use the sample')
  h.fill('Search the vault', 'sample')
  await h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  h.fill('Vault item', h.sample.id)
  h.fill('Key name', 'sample-key')
  h.fill('Vault field', 'field:sample')
  await h.button('Select item').props.onClick()
  const gate = h.holdImport()
  const copying = h.button('Import selected items').props.onClick()
  await h.ready()
  return { gate, copying }
}

test('a submitted personal import keeps its panel across failed polls and then shows its result', async () => {
  const h = fixture({ initial: 'unlocked' })
  const { gate, copying } = await submitPersonalImport(h)
  h.failStatus()
  await h.poll()
  await h.poll()
  assert.match(text(h.render()), /Fixture item/)
  assert.ok(h.button('Import selected items'))
  gate.resolve({ refused: 1 })
  await copying
  await h.ready()
  assert.match(text(h.render()), /Some selected items could not be copied\./)
  await h.poll()
  assert.match(text(h.render()), /Some selected items could not be copied\./)
})

for (const [event, change] of [['lock', 'lockVault'], ['sign-out', 'signOut']]) {
  test('a ' + event + ' during a submitted personal import hides the item details at once', async () => {
    const h = fixture({ initial: 'unlocked' })
    const { gate, copying } = await submitPersonalImport(h)
    h[change]()
    await h.poll()
    assert.doesNotMatch(text(h.render()), /Fixture item/)
    assert.equal(h.button('Import selected items'), undefined)
    assert.ok(h.input('Bitwarden master password'))
    gate.resolve({ refused: 0 })
    await copying
  })
}

const providerDetail = h => h.find(node => node.type === 'section' && node.props.className === 'bt-sx-provider-detail')
const buttonsIn = node => visit(node, entry => entry.type === 'button').map(text)
const managerStatusButtons = h => buttonsIn(visit(providerDetail(h), node => node.props.className === 'bt-set-row bt-sx-provider-actions')[0])

function savedManagerControls({ reason } = {}) {
  const unlocks = []
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [manager], rows: [] } },
    async call(endpoint, payload) {
      if (endpoint === 'vault-status') return { provider: manager, state: 'locked', connected: true, credentialRevision: 'r',
        ...(reason === undefined ? {} : { reason, refused: true }) }
      assert.equal(endpoint, 'vault-unlock')
      unlocks.push(JSON.parse(JSON.stringify(payload)))
      if (reason !== undefined) throw new Error(reason)
      return true
    },
    run: () => assert.fail('Secrets Manager handles the action in the section'),
  })
  return { ...h, unlocks }
}

test('a connected locked Secrets Manager offers direct Unlock and a cancellable token replacement', async () => {
  const h = savedManagerControls()
  await h.openProvider('Bitwarden Secrets Manager')
  const lockedButtons = ['Unlock', 'Replace token', 'Sign out']
  assert.deepEqual(managerStatusButtons(h), lockedButtons)
  assert.equal(h.button(managerEntry), undefined)
  await h.button('Unlock').props.onClick()
  assert.deepEqual(h.unlocks, [{ provider: manager, credentialRevision: 'r' }])
  await h.ready()

  h.button('Replace token').props.onClick()
  assert.ok(h.input('Bitwarden Secrets Manager access token'))
  assert.deepEqual(buttonsIn(h.find(node => node.type === 'form')), ['Cancel', 'Set token'])
  h.button('Cancel').props.onClick()
  assert.equal(h.input('Bitwarden Secrets Manager access token'), undefined)
  assert.deepEqual(managerStatusButtons(h), lockedButtons)

  const open = managerKeys()
  await open.open()
  open.status({ state: 'locked' })
  await open.poll()
  assert.deepEqual(managerStatusButtons(open), lockedButtons)
})

test('a refused saved Secrets Manager token offers Replace first and shows one reason after a failed Unlock', async () => {
  const reason = 'Token expired or revoked.'
  const h = savedManagerControls({ reason })
  await h.openProvider('Bitwarden Secrets Manager')
  assert.deepEqual(managerStatusButtons(h), ['Replace token', 'Unlock', 'Sign out'])
  assert.equal(text(providerDetail(h)).split(reason).length - 1, 1)
  await h.button('Unlock').props.onClick()
  await h.ready()
  assert.deepEqual(h.unlocks, [{ provider: manager, credentialRevision: 'r' }])
  assert.equal(text(providerDetail(h)).split(reason).length - 1, 1)
  assert.equal(visit(providerDetail(h), node => node.props.role === 'alert').length, 0)
  h.button('Replace token').props.onClick()
  assert.ok(h.input('Bitwarden Secrets Manager access token'))
  assert.ok(h.button('Set token'))
})

test('an expired Secrets Manager token is named in the picker and kept once in the provider row after lock', async () => {
  const waiting = Promise.withResolvers()
  const reason = 'Token expired or revoked.'
  const h = managerKeys({ deferred: new Map([['projects', waiting]]) })
  await h.open()
  waiting.reject(new Error(reason))
  await h.ready()
  assert.ok(h.find(node => node.props.role === 'status' && text(node) === reason))
  assert.equal(text(providerDetail(h)).split(reason).length - 1, 1)
  assert.doesNotMatch(text(providerDetail(h)), /The vault items could not be listed\./)
  await h.ready()
  h.status({ state: 'locked' })
  await h.poll()
  assert.ok(h.find(node => node.props.role === 'alert' && text(node) === reason))
  assert.equal(text(providerDetail(h)).split(reason).length - 1, 1)
  assert.doesNotMatch(text(providerDetail(h)), /The vault items could not be listed\./)
})

for (const [provider, message] of [
  [manager, 'Unlock Bitwarden in Settings and try again.'],
  ['bitwarden', 'The provider changed. Open Import again.'],
]) {
  test('updating copies while ' + provider + ' is locked gives the appropriate error', async () => {
    const errors = []
    const requests = []
    const h = renderVaultSettings({
      roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [provider], rows: [],
        store: { teamTag: 'team', storeId: 'store', storeRev: 'rev', sources: [{ id: 'src1', provider, count: 1, updatedAt: 1 }] } } },
      async call(endpoint, payload) {
        requests.push([endpoint, payload.provider])
        assert.equal(endpoint, 'vault-status')
        return { provider, state: 'locked', connected: true }
      },
      run: promise => promise.then(() => true, error => { errors.push(error.message); return false }),
    })
    await h.ready()
    const seen = requests.length
    await h.button('Update').props.onClick()
    assert.deepEqual(requests.slice(seen), [['vault-status', provider]])
    assert.deepEqual(errors, [message])
  })
}

test('Add sends the trimmed key name it validated', async () => {
  const sent = []
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secrets: [], secretSourcesPresent: true,
      secretSources: { providers: [], rows: [], store: { teamTag: 't', storeId: 's', storeRev: 'r' } } },
    actions: { async secretSet(payload) { sent.push(payload) } },
    run: async promise => { await promise; return true },
  })
  await h.ready()
  h.button('Add a key').props.onClick()
  await h.ready()
  h.fill('Key name', 'DSH_SECRET_X ')
  h.fill('Value', 'fixture-value-0001')
  h.button('Save key').props.onClick()
  await h.ready()
  assert.deepEqual(sent.map(row => row.name), ['DSH_SECRET_X'])
})
