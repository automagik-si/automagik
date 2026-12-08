import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: { contents: "export { SecretsPage } from './src/client/secret-card.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
})

const walk = (node, predicate) => {
  if (Array.isArray(node)) return node.flatMap(child => walk(child, predicate))
  if (!node || typeof node !== 'object') return []
  return [...(predicate(node) ? [node] : []), ...walk(node.props.children, predicate)]
}
const text = node => Array.isArray(node) ? node.map(text).join('')
  : typeof node === 'object' && node !== null ? text(node.props.children) : String(node ?? '')
const tick = () => new Promise(resolve => setImmediate(resolve))

function fixture({ hostname = 'localhost', mapped = false, mappedProvider = 'onepassword', cloud = false, machineAccount = false, manager, managed = false } = {}) {
  const module = { exports: {} }
  const slots = new Map()
  const inputs = new Map()
  const effects = []
  let current
  let poll
  let polledPair
  let onePassword = 'locked'
  let acceptsToken = false
  let savedManager = manager?.state === 'unlocked'
  const token = randomBytes(24).toString('hex')
  const calls = []
  const observed = []
  const id = () => randomBytes(13).toString('hex')
  const item = id() + '/' + id()
  const sectionField = id() + '/' + id()
  const secretsManager = 'bitwarden-secrets'
  const project = '16fa2335-4b11-4a64-ab3e-9697f022c765'
  const projectItem = randomUUID()
  const slot = value => {
    const key = current.path + ':' + current.index++
    if (!slots.has(key)) slots.set(key, { value })
    return slots.get(key)
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(value) {
      const state = slot(value)
      return [state.value, next => { state.value = typeof next === 'function' ? next(state.value) : next }]
    },
    useRef(value) { return slot({ current: value }).value },
    useId: () => slot('fixture-id').value,
    useEffect(run, deps) {
      const state = slot(undefined)
      if (state.deps !== undefined && deps.every((value, index) => Object.is(value, state.deps[index]))) return
      effects.push(() => { state.stop?.(); state.deps = deps; state.stop = run() })
    },
    useLayoutEffect() {},
  }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports,
    require: name => name === 'react' ? react : { MarkdownText: ({ text }) => text },
    document: { activeElement: null, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    location: { protocol: 'https:', hostname }, URL, URLSearchParams, AbortController,
    setTimeout: callback => { poll = callback; return callback },
    clearTimeout: callback => { if (poll === callback) poll = undefined },
  })
  const roster = { byId: {}, bots: [], secretSourcesPresent: true,
    secretSources: {
      ...(managed ? { providers: machineAccount ? ['bitwarden', secretsManager] : [], store: {} } : {}),
      rows: mapped ? [{ name: 'SERVICE_KEY', provider: mappedProvider, scope: 'all', unavailable: managed }] : [],
    } }
  const actions = {
    async vaultStatus(_signal, choice) {
      const provider = polledPair?.provider ?? (mapped && !managed ? 'onepassword' : choice ?? 'bitwarden')
      const state = provider === 'bitwarden' ? 'locked' : cloud ? 'unavailable'
        : provider === secretsManager && manager ? manager.state : onePassword
      if (managed) return { provider, state, identity: 'bws:fixture', connection: 'bws:fixture', registration: 'fixture',
        generation: manager?.revision ?? 1, credentialRevision: manager?.revision,
        connected: provider === secretsManager ? savedManager : false,
        ...(cloud && provider === secretsManager ? { reason: 'Bitwarden Secrets Manager is unavailable in Automagik Cloud.' } : {}) }
      return { provider, providers: ['bitwarden', 'onepassword', ...(machineAccount ? [secretsManager] : [])],
        connection: polledPair?.connection ?? provider, state,
        ...(provider === secretsManager ? { connectionKnown: polledPair !== undefined || state === 'unlocked' } : {}),
        ...(provider === secretsManager && manager ? { credentialRevision: manager.revision } : {}),
        ...(cloud && provider === 'onepassword' ? { reason: '1Password is unavailable in Automagik Cloud.' } : {}) }
    },
    async vaultTokenSet(provider, value, connection, server, revision) {
      credentialPairs.push(server === undefined ? [provider, connection] : [provider, connection, server])
      calls.push(['set', provider, value === token])
      if (!acceptsToken) throw new Error('fixture refused')
      if (provider === secretsManager && manager) {
        observed.push(['set', connection, revision])
        if (revision !== manager.revision) throw new Error('stale revision')
        manager.state = 'unlocked'
        manager.revision = randomUUID()
      }
      savedManager = provider === secretsManager
      onePassword = 'unlocked'
    },
    async vaultUnlock(value, connection) {
      credentialPairs.push(['bitwarden', connection])
      calls.push(['unlock', 'bitwarden', value === token])
    },
    async vaultUnlockSaved(provider, connection, revision) {
      calls.push(['saved', provider, connection])
      if (provider === secretsManager) observed.push(['saved', connection, revision])
      onePassword = 'unlocked'
    },
    async vaultTokenClear(provider, connection, revision) {
      calls.push(['clear', provider])
      if (provider === secretsManager) observed.push(['clear', connection, revision])
      onePassword = 'locked'
    },
    async vaultSignout({ provider, credentialRevision }) {
      observed.push(['signout', provider, credentialRevision])
      savedManager = false
      onePassword = 'locked'
    },
    async vaultItems(query, provider, selected) {
      if (provider === secretsManager) {
        calls.push(['project', selected])
        const proof = { identity: 'bws:fixture', registration: 'fixture', generation: manager?.revision ?? 1 }
        return selected === undefined ? { ...proof, projects: [{ id: project, name: 'Fixture project' }] }
          : { ...proof, items: [{ id: projectItem, name: 'Fixture key', fields: [{ selector: 'value', label: 'Value' }] }] }
      }
      calls.push(['items', query, provider])
      return { items: [{ id: item, name: 'Fixture item', vault: 'Fixture vault', fields: [
        { selector: 'password', label: 'Password' },
        { selector: sectionField, label: 'Password', section: 'Fixture section' },
      ] }] }
    },
    async secretSourceClear(name) {
      calls.push(['clear-mapping', name])
      return true
    },
    async secretSourceSet(row) {
      calls.push(['mapping', row.provider, row.connection, row.name, row.item === item, row.field === sectionField])
      if (row.provider === secretsManager) {
        observed.push(['mapping', row.connection, row.credentialRevision])
        if (row.credentialRevision !== manager?.revision) throw new Error('stale revision')
      }
    },
  }
  const credentialPairs = []
  const props = { roster, actions, run: async promise => { try { await promise; return true } catch { return false } },
    Section: ({ title, children }) => react.createElement('section', {}, title, ...children) }
  const paint = (node, path) => {
    if (Array.isArray(node)) return node.map((child, index) => paint(child, path + '/' + index))
    if (!node || typeof node !== 'object') return node
    if (node.props.key !== undefined) path += '/' + node.props.key
    if (typeof node.type === 'function') {
      current = { path: path + '/' + node.type.name, index: 0 }
      return paint(node.type(node.props), current.path)
    }
    if (node.props.ref) {
      if (!inputs.has(path)) inputs.set(path, { value: '' })
      node.props.ref.current = inputs.get(path)
    }
    return { ...node, props: { ...node.props, children: paint(node.props.children, path) } }
  }
  const render = () => {
    const tree = paint(react.createElement(module.exports.SecretsPage, props), '')
    for (const effect of effects.splice(0)) effect()
    assert.equal(text(tree).includes(token), false)
    return tree
  }
  const ready = async () => { render(); await tick(); return render() }
  const find = predicate => walk(render(), predicate)[0]
  const label = name => find(node => node.props['aria-label'] === name)
  const button = name => find(node => node.type === 'button' && text(node) === name)
  const fill = (name, value) => label(name).props.onChange({ target: { value } })
  const enter = () => {
    const input = label(machineAccount ? 'Bitwarden Secrets Manager access token' : 'Bitwarden master password').props
    assert.equal(input.value, undefined)
    input.ref.current.value = token
    return input.ref.current
  }
  const openProvider = async title => {
    find(node => node.type === 'button' && node.props.className === 'bt-sx-choice' && text(node).startsWith(title)).props.onClick()
    await ready()
  }
  return { ready, render, find, label, button, fill, enter, openProvider, calls, observed, item, sectionField, project, projectItem,
    credentialPairs, accept: () => { acceptsToken = true },
    async pollAs(provider, connection) { polledPair = { provider, connection }; await poll(); render() },
    async poll() { await poll(); render() } }
}

test('OnePassword has no panel and a saved key shows Delete', async () => {
  const h = fixture({ managed: true, mapped: true })
  await h.ready()
  assert.equal(h.label('1Password service account token'), undefined)
  assert.equal(h.button('Set token'), undefined)
  h.find(node => node.type === 'button' && node.props.className?.includes('bt-secret-summary')).props.onClick()
  assert.match(text(h.render()), /1Password is not available in this version/)
  assert.ok(h.button('Delete'))
  assert.deepEqual(h.calls, [])
})

test("each retired manager's saved mapping shows its name, is unavailable and can be deleted", async t => {
  const managers = [
    ['onepassword', '1Password'],
    ['hashicorp-vault', 'HashiCorp Vault'],
    ['secret-service', 'Secret Service (GNOME Keyring)'],
    ['proton-pass', 'Proton Pass'],
    ['macos-keychain', 'macOS Keychain'],
    ['windows-credential', 'Windows Credential Manager'],
  ]
  for (const [mappedProvider, label] of managers) {
    for (const hostname of ['localhost', 'fixture.invalid']) {
      await t.test(`${mappedProvider} on ${hostname}`, async () => {
        const h = fixture({ hostname, managed: true, mapped: true, mappedProvider })
        await h.ready()
        const summary = h.find(node => node.type === 'button' && node.props.className?.includes('bt-secret-summary'))
        assert.match(text(summary), /Unavailable/)
        assert.match(text(summary), /From a vault/)
        summary.props.onClick()
        const shown = text(h.render())
        assert.ok(shown.includes(`${label} is not available in this version. Keep this key until it returns as a plugin, or delete it.`))
        assert.equal(shown.includes('undefined'), false)
        h.button('Delete').props.onClick()
        assert.match(text(h.render()), /Remove the mapping for SERVICE_KEY\?/)
        await h.button('Delete').props.onClick()
        assert.deepEqual(h.calls.at(-1), ['clear-mapping', 'SERVICE_KEY'])
        assert.equal(h.find(node => node.type === 'input' && node.props.ref !== undefined), undefined)
        assert.equal(h.button('Set token'), undefined)
      })
    }
  }
})

test("Secrets Manager connects with the selected region, then lists every project's keys on Import", async () => {
  const h = fixture({ machineAccount: true, managed: true })
  await h.openProvider('Bitwarden Secrets Manager')
  h.button('Connect').props.onClick()
  await h.ready()
  h.fill('Region', 'eu')
  const input = h.enter()
  h.accept()
  await h.find(node => node.type === 'form' && walk(node, field => field.props['aria-label'] === 'Bitwarden Secrets Manager access token').length > 0)
    .props.onSubmit({ preventDefault() {} })
  assert.equal(input.value, '')
  assert.deepEqual(h.credentialPairs, [['bitwarden-secrets', undefined, 'eu']])
  await h.ready()
  await tick()
  await h.ready()
  await tick()
  await h.ready()
  assert.deepEqual(h.calls.filter(call => call[0] === 'project'), [['project', undefined], ['project', h.project]])
  assert.ok(h.label('Rename FIXTURE_KEY'))
  assert.ok(h.label('What it is for'))
  assert.equal(h.button('List projects'), undefined)
  await h.button('Sign out').props.onClick()
  assert.deepEqual(h.observed, [['signout', 'bitwarden-secrets', undefined]])
})

test('a second Secrets Manager window drops its stale token input on poll', async () => {
  const revision = randomUUID()
  const manager = { state: 'unlocked', revision }
  const first = fixture({ machineAccount: true, manager, managed: true })
  const second = fixture({ machineAccount: true, manager, managed: true })
  await Promise.all([first.openProvider('Bitwarden Secrets Manager'), second.openProvider('Bitwarden Secrets Manager')])
  first.button('Replace token').props.onClick()
  second.button('Replace token').props.onClick()
  const stale = second.enter()
  first.accept()
  first.fill('Region', 'eu')
  first.enter()
  await first.find(node => node.type === 'form' && walk(node, field => field.props['aria-label'] === 'Bitwarden Secrets Manager access token').length > 0)
    .props.onSubmit({ preventDefault() {} })
  assert.deepEqual(first.observed, [['set', undefined, revision]])
  assert.notEqual(manager.revision, revision)
  await second.poll()
  assert.equal(stale.value, '', true)
  assert.deepEqual(second.credentialPairs, [])
})

test('a status poll changing the credential pair to bitwarden/work drops typed text before Enter', async () => {
  const h = fixture()
  await h.openProvider('Vault')
  const input = h.enter()
  await h.pollAs('bitwarden', 'work')
  const after = h.label('Bitwarden master password').props
  assert.equal(after.ref.current === input, false)
  assert.equal(after.ref.current.value === '', true)
  after.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} })
  await tick()
  assert.deepEqual(h.calls, [])
  h.enter()
  await h.button('Unlock').props.onClick()
  assert.deepEqual(h.credentialPairs, [['bitwarden', 'work']])
})

test('removed providers are absent and remote and Cloud windows hide BWS token entry', async () => {
  for (const options of [{ hostname: 'fixture.invalid' }, { cloud: true }]) {
    const h = fixture({ ...options, machineAccount: true, managed: true, mapped: true })
    await h.openProvider('Bitwarden Secrets Manager')
    assert.equal(h.label('Vault provider'), undefined)
    assert.equal(h.label('Bitwarden Secrets Manager access token'), undefined)
    if (options.hostname !== undefined) assert.equal(h.button('Connect'), undefined)
    assert.match(text(h.render()), /Bitwarden Secrets Manager/)
  }
})
