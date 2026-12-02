import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { teamActions } from '../src/client/team-actions.js'

const { outputFiles } = await build({
  stdin: {
    contents: "export { SecretsPage } from './src/client/secret-card.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
let hooks
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState(initial) {
    const init = () => typeof initial === 'function' ? initial() : initial
    if (hooks === undefined) return [init(), () => {}]
    const { values } = hooks
    const index = hooks.index++
    if (!Object.hasOwn(values, index)) values[index] = init()
    return [values[index], value => { values[index] = typeof value === 'function' ? value(values[index]) : value }]
  },
  useRef: current => ({ current }), useId: () => 'fixture', useEffect() {}, useLayoutEffect() {},
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
}
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => name === 'react' ? react : {},
  fetch: () => assert.fail('no live calls during render'),
  document: { activeElement: null, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
  location: { protocol: 'http:', hostname: 'localhost' },
  HTMLInputElement: class {}, HTMLTextAreaElement: class {},
  HTMLSelectElement: class {}, HTMLElement: class {}, URL, URLSearchParams,
})
const { SecretsPage } = module.exports

function text(node) {
  if (Array.isArray(node)) return node.map(text).join(' ')
  if (node === null || node === undefined || node === false) return ''
  if (typeof node !== 'object') return String(node)
  return text(typeof node.type === 'function' ? node.type(node.props) : node.props.children)
}

test('import-controls-and-source-metadata', () => {
  const roster = {
    byId: {}, bots: [], secrets: [], secretSourcesPresent: true,
    secretSources: { rows: [], store: {
      teamTag: 'fixture-team', storeId: 'fixture-generation', storeRev: 'fixture-revision',
      keyStore: 'file', conflicts: ['CONFLICT'], sources: [
        { id: 'fixture-source-id', provider: 'bitwarden', count: 2, updatedAt: 1000 },
      ],
    } },
  }
  const view = text(SecretsPage({
    roster, run: () => assert.fail('no actions during render'),
    actions: {}, Section: ({ title, children }) => [title, children],
  }))
  assert.match(view, /Import from Bitwarden/)
  assert.match(view, /2 copies · Updated/)
  assert.match(view, /Update/)
  assert.match(view, /Remove/)
  assert.match(view, /No system keychain found/)
  assert.match(view, /Some saved secrets could not be moved.*CONFLICT/)
  assert.doesNotMatch(view, /fixture-(generation|revision|source-id)/)
})

function settingsTree(props) {
  let previous = new Map()
  return () => {
    const current = new Map()
    const nodes = []
    function visit(node, path) {
      if (Array.isArray(node)) {
        node.forEach((child, index) => visit(child, [...path, child?.props?.key ?? index]))
      } else if (typeof node?.type === 'function') {
        const id = JSON.stringify([...path, node.type.name])
        const values = previous.get(id) ?? []
        current.set(id, values)
        hooks = { values, index: 0 }
        let output
        try { output = node.type(node.props) } finally { hooks = undefined }
        visit(output, [...path, node.type.name])
      } else if (node && typeof node === 'object') {
        nodes.push(node)
        visit(node.props.children, path)
      }
    }
    visit(react.createElement(SecretsPage, props()), [])
    previous = current
    return nodes
  }
}

for (const { provider, heading, hint } of [
  { provider: 'onepassword', heading: '1Password', hint: '1Password is not available in this version.' },
  { provider: 'acme-vault', heading: 'From a vault' },
]) {
  test(`T1/Q-08 Settings attributes an unavailable ${provider} copy and source`, () => {
    const sourceId = 'fixture-source-id'
    const roster = {
      byId: {}, bots: [], secretSourcesPresent: true,
      secrets: [{ name: 'COPIED_KEY', importedFrom: sourceId, scope: [], createdAt: 0, unavailable: true }],
      secretSources: {
        rows: [], providers: [], store: { sources: [{ id: sourceId, provider, count: 1, updatedAt: 1000 }] },
      },
    }
    const render = settingsTree(() => ({ roster, actions: {}, run: () => assert.fail('no actions during render'),
      Section: ({ title, children }) => [title, children] }))
    const summary = render().find(node => node.type === 'button' && text(node).includes('COPIED_KEY'))
    assert.ok(summary)
    assert.match(text(summary), /Unavailable/)
    summary.props.onClick()
    const expanded = render()
    const source = expanded.find(node => node.props.className === 'bt-set-copy' && text(node).includes('1 copies · Updated'))
    assert.ok(source)
    const title = source.props.children.find(node => node.props.className === 'bt-secret-title')
    assert.equal(text(title), heading)
    const editor = expanded.find(node => node.props.className === 'bt-secret-edit')
    assert.ok(editor)
    const hints = editor.props.children.filter(node => node?.props?.className === 'bt-set-hint')
    if (hint === undefined) assert.deepEqual(hints, [])
    else {
      assert.equal(hints.length, 1)
      assert.equal(text(hints[0]).startsWith(hint), true)
    }
    assert.doesNotMatch(text(editor), /Bitwarden/)
  })
}

function copyRoster(provider, name = 'C', unavailable = true) {
  const id = 'fixture-source-id'
  return {
    byId: {}, bots: [], secretSourcesPresent: true,
    secrets: [{ name, importedFrom: id, scope: [], createdAt: 0, unavailable }],
    secretSources: { rows: [], providers: [], store: {
      teamTag: 'team', storeId: 'store', storeRev: 'rev', sources: [{ id, provider, count: 1, updatedAt: 1000 }],
    } },
  }
}

for (const [unavailable, hint] of [
  [false, 'This secret is a copy from 1Password. Change it there and press Update.'],
  [true, '1Password'],
]) {
  test(`Settings attributes an ${unavailable ? 'unavailable' : 'available'} 1Password service copy`, () => {
    const roster = copyRoster('onepassword-service', 'COPIED_KEY', unavailable)
    const render = settingsTree(() => ({ roster, actions: {}, run: () => assert.fail('no actions during render'),
      Section: ({ title, children }) => [title, children] }))
    render().find(node => node.type === 'button' && text(node).includes('COPIED_KEY')).props.onClick()
    const expanded = render()
    const source = expanded.find(node => node.props.className === 'bt-set-copy' && text(node).includes('1 copies · Updated'))
    assert.equal(text(source.props.children[0]), '1Password')
    assert.ok(expanded.some(node => node.type === 'button' && text(node) === 'Update'))
    const editor = expanded.find(node => node.props.className === 'bt-secret-edit')
    const hints = editor.props.children.filter(node => node?.props?.className === 'bt-set-hint')
    assert.deepEqual(hints.map(text), [hint])
  })
}

test('S2-04 Settings offers Delete for an unsupported copy with a legacy conflict', () => {
  const roster = copyRoster('acme-vault', 'COPIED_KEY')
  roster.secrets.push({ name: 'TYPED_KEY', scope: [], createdAt: 0 })
  roster.secretSources.store.conflicts = ['COPIED_KEY', 'TYPED_KEY']
  const render = settingsTree(() => ({ roster, actions: {}, run: () => assert.fail('no writes expected'),
    Section: ({ title, children }) => [title, children] }))
  const expand = name => render().find(node => node.props.className === 'bt-set-row bt-secret-summary' && text(node).includes(name)).props.onClick()
  const button = (nodes, label) => nodes.find(node => node.type === 'button' && text(node).trim() === label)
  const valueField = (nodes, name) => nodes.find(node => node.type === 'input' && node.props['aria-label'] === `New value of ${name}`)
  const instruction = nodes => nodes.find(node => node.props.role === 'status' && text(node).includes('Some saved secrets could not be moved'))

  expand('COPIED_KEY')
  const copy = render()
  assert.ok(button(copy, 'Delete'))
  assert.equal(button(copy, 'Replace'), undefined)
  assert.equal(valueField(copy, 'COPIED_KEY'), undefined)
  assert.match(text(instruction(copy)), /TYPED_KEY\. Save or delete each one again\./)
  assert.doesNotMatch(text(instruction(copy)), /COPIED_KEY/)

  expand('TYPED_KEY')
  const typed = render()
  assert.ok(button(typed, 'Replace'))
  assert.ok(valueField(typed, 'TYPED_KEY'))
  assert.match(text(instruction(typed)), /TYPED_KEY\. Save or delete each one again\./)

  roster.secretSources.store.conflicts = ['COPIED_KEY']
  assert.equal(instruction(render()), undefined)
})

test('S1-08 Imported secrets offers Remove and no Update for an unsupported source', async () => {
  const roster = copyRoster('acme-vault')
  const removed = []
  const actions = { async secretImportRemove({ sourceId }) { removed.push(sourceId) } }
  const render = settingsTree(() => ({ roster, actions, run: promise => promise.then(() => true),
    Section: ({ title, children }) => [title, children] }))
  const button = label => render().find(node => node.type === 'button' && text(node) === label)
  assert.equal(button('Update'), undefined)
  button('Remove').props.onClick()
  assert.deepEqual(removed, [])
  assert.ok(button('Cancel'))
  await button('Remove').props.onClick()
  assert.deepEqual(removed, ['fixture-source-id'])
})

const onePasswordRefusal = '1Password is not available in this version. Keep this key until it returns as a plugin, or delete it.'
for (const [title, provider, message, savedName = 'C', submittedName = savedName] of [
  ['S1-08 Add a key shows the unavailable refusal for the retired 1Password provider', 'onepassword', onePasswordRefusal, 'MY_KEY'],
  ['S1-08 Add a key shows the unavailable refusal for acme-vault', 'acme-vault', 'C is unavailable. Check Settings › Secrets.'],
  ['S2-05 Add a key attributes MY--KEY to the saved acme-vault copy MY_KEY', 'acme-vault', 'MY_KEY is unavailable. Check Settings › Secrets.', 'MY_KEY', 'MY--KEY'],
  ['S2-05 Add a key shows the retired provider for the normalized copy name', 'onepassword', onePasswordRefusal, 'MY_KEY', 'MY--KEY'],
]) {
  test(title, async () => {
    const roster = copyRoster(provider, savedName)
    const actions = teamActions({
      async call(endpoint, payload) {
        assert.equal(endpoint, 'secret-set')
        assert.equal(payload.name, submittedName)
        assert.deepEqual({ ...payload.store }, { teamTag: 'team', storeId: 'store', storeRev: 'rev' })
        throw Object.assign(new Error(`${savedName} is unavailable. Check Settings › Secrets.`), { code: 'bot/refused' })
      },
      after: promise => promise,
    })
    let shownError, pending
    const render = settingsTree(() => ({ roster, actions, Section: ({ title, children }) => [title, children],
      run: promise => (pending = promise.then(() => true, failure => { shownError = failure.message; return false })),
    }))
    const button = label => render().find(node => node.type === 'button' && text(node) === label)
    const input = label => render().find(node => node.type === 'input' && node.props['aria-label'] === label)
    button('Add a key').props.onClick()
    input('Key name').props.onChange({ target: { value: submittedName } })
    input('Value').props.onChange({ target: { value: 'fixture-value' } })
    const save = button('Save key')
    assert.equal(save.props.disabled, false)
    save.props.onClick()
    assert.equal(await pending, false)
    assert.equal(shownError, message)
    assert.ok(button('Save key'), 'the refused form stays open')
  })
}

test('S1-08 the legacy Vault screen uses Imported secrets when an unsupported source is listed', () => {
  const roster = copyRoster('acme-vault')
  delete roster.secretSources.providers
  const render = settingsTree(() => ({ roster, actions: {}, run: () => assert.fail('no actions during render'),
    Section: ({ title, children }) => react.createElement('section', { 'aria-label': title }, children),
  }))
  const headings = () => render().filter(node => node.type === 'section').map(node => node.props['aria-label'])
  const unsupported = headings()
  assert.ok(unsupported.includes('Imported secrets'))
  assert.equal(unsupported.includes('Bitwarden copies'), false)
  roster.secretSources.store.sources[0].provider = 'bitwarden'
  assert.ok(headings().includes('Bitwarden copies'))
})

test('settings-interactions-follow-reviewed-generation', async () => {
  const identity = storeRev => ({ teamTag: 'team', storeId: 'store', storeRev })
  const snapshots = ['old', 'successor', 'after-delete', 'after-remove', 'after-save'].map(rev => ({
    byId: {}, bots: [], secretSourcesPresent: true,
    secrets: [{ name: 'SHARED', purpose: 'Purpose ' + rev, scope: [], createdAt: 0 }],
    secretSources: { rows: [], store: { ...identity(rev), sources: [
      { id: 'same-source', count: 2, updatedAt: 2 },
    ] } },
  }))
  let roster = snapshots[0]
  let next = 1
  let failedRefresh = true
  let pulls = 0
  let pending
  const sent = []
  const call = async (endpoint, { store, name, sourceId, value }) => {
    sent.push({ endpoint, store: structuredClone(store), target: name ?? sourceId, valueSupplied: typeof value === 'string' })
    return true
  }
  const after = promise => promise.then(async value => {
    pulls++
    await Promise.resolve()
    if (!failedRefresh) roster = snapshots[next++]
    return value
  })
  const actions = teamActions({ call, after })
  const render = settingsTree(() => ({ roster, actions, run: promise => (pending = promise), Section: ({ title, children }) => [title, children] }))
  const button = (nodes, label, exact = true) => {
    const found = nodes.find(node => node.type === 'button' && (exact ? text(node) === label : text(node).includes(label)))
    assert.ok(found, 'button ' + label)
    return found
  }
  const field = nodes => {
    const found = nodes.find(node => node.type === 'input' && node.props['aria-label'] === 'New value of SHARED')
    assert.ok(found, 'the same row remains open')
    return found
  }
  await button(render(), 'Update').props.onClick()
  assert.equal(pulls, 1)
  assert.equal(roster.secretSources.store.storeRev, 'old', 'a failed roster read supplies no new proof')
  assert.deepEqual(sent[0], { endpoint: 'secret-import-update', store: identity('old'), target: 'same-source', valueSupplied: false })

  button(render(), 'SHARED', false).props.onClick()
  field(render()).props.onChange({ target: { value: 'fixture-draft' } })
  assert.equal(button(render(), 'Replace').props.disabled, false)
  button(render(), 'Delete', false).props.onClick()
  button(render(), 'Remove').props.onClick()
  const confirming = render()
  assert.ok(confirming.some(node => node.type === 'span' && text(node).includes('Delete SHARED?')))
  assert.ok(confirming.some(node => node.type === 'span' && text(node) === 'Remove every copy from this source?'))
  assert.equal(sent.length, 1)

  // Deliver a newer roster with the same row name and source ID.
  failedRefresh = false
  roster = snapshots[next++]
  const successor = render()
  assert.equal(field(successor).props.value, '')
  assert.equal(button(successor, 'Replace').props.disabled, true)
  assert.equal(successor.some(node => node.type === 'span' && /Delete SHARED\?|Remove every copy from this source\?/.test(text(node))), false)
  button(successor, 'Delete', false).props.onClick()
  assert.equal(sent.length, 1, 'the refreshed row requires a new confirmation')
  await button(render(), 'Delete').props.onClick()
  assert.deepEqual(sent[1], { endpoint: 'secret-delete', store: identity('successor'), target: 'SHARED', valueSupplied: false })
  assert.ok(render().some(node => node.type === 'span' && text(node) === 'Purpose after-delete'))

  button(render(), 'Remove').props.onClick()
  assert.equal(sent.length, 2, 'the refreshed source requires a new confirmation')
  await button(render(), 'Remove').props.onClick()
  assert.deepEqual(sent[2], { endpoint: 'secret-import-remove', store: identity('after-delete'), target: 'same-source', valueSupplied: false })
  field(render()).props.onChange({ target: { value: 'fixture-new-draft' } })
  button(render(), 'Replace').props.onClick()
  await pending
  assert.deepEqual(sent[3], { endpoint: 'secret-set', store: identity('after-remove'), target: 'SHARED', valueSupplied: true })
  assert.equal(pulls, 4)
  assert.ok(render().some(node => node.type === 'span' && text(node) === 'Purpose after-save'))
})
