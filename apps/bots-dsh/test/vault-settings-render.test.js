import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { renderVaultSettings, text, visit } from './fixtures/vault-settings-render.mjs'

function fixture({ present = true, readOnly, hostname = 'localhost', protocol = 'http:', initial = 'locked' } = {}) {
  let state = initial
  let statusFails = false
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
    async secretImport({ items }) { mapping.push(...items); return { refused: 0 } },
  }
  const view = renderVaultSettings({ roster, actions, hostname, protocol,
    run: async promise => { try { await promise; return true } catch { return false } } })
  return { ...view, calls, mapping, sample,
    enterPassword: () => { view.input('Bitwarden master password').props.ref.current.value = password },
    passwordIsGone: () => view.input('Bitwarden master password').props.ref.current.value === '',
    unlockCorrect: () => unlockCorrect, allowUnlock: () => { unlockFails = false },
    failStatus: () => { statusFails = true },
    restoreStatus: () => { statusFails = false },
    lockVault: () => { state = 'locked' } }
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

test('an open import panel survives a failed status poll', async () => {
  const h = fixture({ initial: 'unlocked' })
  await h.ready()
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
  await h.ready()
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
    await h.ready()
    h.button('Import from Bitwarden').props.onClick()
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


for (const [mode, provider] of [['compatibility', 'bitwarden'], ['managed', 'bitwarden'], ['managed', 'bitwarden-secrets']]) {
  const machine = provider === 'bitwarden-secrets'
  const fallback = machine ? 'BITWARDEN_SECRETS_ITEM_1' : 'BITWARDEN_ITEM_1'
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
        case 'vault-items': return machine && !payload.project
          ? { ...proof, projects: [{ id: 'fixture-project', name: 'Project' }] } : { ...proof, items }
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
    await h.ready()
    h.button(machine ? 'Import from Bitwarden Secrets Manager' : 'Import from Bitwarden').props.onClick()
    await h.ready()
    const pick = async (item, suggested, rename) => {
      if (h.button('Select another item')) h.button('Select another item').props.onClick()
      if (machine) {
        await h.button('List projects').props.onClick()
        h.fill('Vault project', 'fixture-project')
        await h.ready()
      } else await h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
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

function assertFormActions(row, submitLabel, { region = false } = {}) {
  assert.equal(row.type, 'div')
  assert.equal(row.props.className, 'bt-secret-row-actions')
  const children = row.props.children.filter(Boolean)
  if (region) {
    const label = children.shift()
    assert.equal(label.type, 'label')
    assert.equal(label.props.className, 'bt-set-hint')
    assert.equal(label.props.children[0], 'Region')
    const [select] = visit(label, node => node.type === 'select')
    assert.equal(select.props['aria-label'], 'Region')
  }
  assert.deepEqual(children.map(node => [node.type, node.props.type, text(node)]), [
    ['button', 'button', 'Cancel'],
    ['button', 'submit', submitLabel],
  ])
}

test('the Secrets Manager connect form puts the token on its own row and Region, Cancel and Connect on the next', async () => {
  const provider = 'bitwarden-secrets'
  const h = renderVaultSettings({
    roster: { byId: {}, bots: [], secretSourcesPresent: true, secretSources: { providers: [provider], rows: [] } },
    async call(endpoint) {
      assert.equal(endpoint, 'vault-status')
      return { provider, state: 'unauthenticated', connected: false }
    },
    run: promise => promise,
  })
  await h.ready()
  h.button('Import from Bitwarden Secrets Manager').props.onClick()

  const children = stackedFormChildren(h)
  assert.equal(children.length, 2)
  const [token, actions] = children
  assert.equal(token.type, 'input')
  assert.equal(token.props['aria-label'], 'Bitwarden Secrets Manager access token')
  assert.equal(token.props.type, 'password')
  assertFormActions(actions, 'Connect', { region: true })

  const section = h.find(node => node.type === 'section' && node.props.children[0] === 'Bitwarden Secrets Manager')
  const rows = section.props.children.slice(1).filter(Boolean)
  for (const row of rows) {
    assert.notEqual(row.type, 'button')
    assert.ok(row.props.className.split(' ').includes('bt-set-row'))
  }
  const [status] = visit(rows[0], node => node.props.role === 'status')
  assert.equal(text(status), 'Connect an account')
})

test('the personal Bitwarden forms use the same rows', async () => {
  const h = loginRender()
  await h.ready()
  h.button('Import from Bitwarden').props.onClick()
  const credentials = stackedFormChildren(h)
  assert.equal(credentials.length, 3)
  assert.deepEqual(credentials.slice(0, 2).map(node => [node.type, node.props['aria-label']]), [
    ['input', 'Email'], ['input', 'Bitwarden master password'],
  ])
  assertFormActions(credentials[2], 'Connect', { region: true })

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
  ['connect', 'unauthenticated', true, 'Import from Bitwarden Secrets Manager'],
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
    await h.ready()
    if (open) h.button(open).props.onClick()
    h.input('Bitwarden Secrets Manager access token').props.ref.current.value = ' ' + token + '\n'
    if (managed) await h.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    else await h.button('Set token').props.onClick()
    assert.deepEqual(requests, [{ endpoint: 'vault-token-set', provider, tokenMatches: true }])
  })
}

test('personal Bitwarden Connect preserves trailing whitespace in the master password', async () => {
  const h = loginRender()
  await h.ready()
  h.button('Import from Bitwarden').props.onClick()
  h.input('Email').props.ref.current.value = 'fixture@example.invalid'
  h.input('Bitwarden master password').props.ref.current.value = 'fixture password '
  await h.submit()
  assert.equal(h.requests[0].password, 'fixture password ')
})
