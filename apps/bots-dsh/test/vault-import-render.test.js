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
