import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { SecretToolCell, SecretsPage } from './src/client/secret-card.js'
      export { teamActions } from './src/client/team-actions.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
let hook
const effect = (setup, deps) => hook(previous => {
  if (previous && deps.length === previous.deps.length && deps.every((value, index) => Object.is(value, previous.deps[index]))) return previous
  previous?.cleanup?.()
  return { deps, cleanup: setup() }
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState: initial => {
    const slot = hook(previous => previous ?? { value: typeof initial === 'function' ? initial() : initial })
    return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
  },
  useRef: initial => hook(previous => previous ?? { current: initial }),
  useId: () => 'fixture-id',
  useEffect: effect,
  useLayoutEffect: effect,
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
}
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => name === 'react' ? react : { MarkdownText: ({ text }) => text },
  document: { activeElement: null, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
  location: { protocol: 'http:', hostname: 'localhost' },
  HTMLInputElement: class {}, HTMLTextAreaElement: class {}, HTMLSelectElement: class {}, HTMLElement: class {},
  URL, URLSearchParams,
})
const { SecretToolCell, SecretsPage, teamActions } = module.exports

function renderer(root) {
  const slots = new Map()
  function render(node, path, seen) {
    if (Array.isArray(node)) return node.map((child, index) => render(child, `${path}/${child?.props?.key ?? index}`, seen))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name}:${node.props.key ?? ''}`
      seen.add(key)
      const list = slots.get(key) ?? []
      slots.set(key, list)
      let index = 0
      hook = build => {
        const current = index++
        list[current] = build(list[current])
        return list[current]
      }
      return render(node.type(node.props), key, seen)
    }
    return { ...node, props: { ...node.props, children: render(node.props.children, path, seen) } }
  }
  return () => {
    const seen = new Set()
    const tree = render(root(), '', seen)
    for (const [key, list] of slots) {
      if (seen.has(key)) continue
      for (const slot of list) slot?.cleanup?.()
      slots.delete(key)
    }
    return tree
  }
}

function contents(node) {
  if (Array.isArray(node)) return node.map(contents).join('')
  if (!node || typeof node !== 'object') return node == null || node === false ? '' : String(node)
  return contents(node.props.children)
}
function find(node, match) {
  if (Array.isArray(node)) return node.flatMap(child => find(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...find(node.props.children, match)]
}
const button = (tree, label) => find(tree, node => node.type === 'button' && contents(node) === label)[0]

const bot = { id: 'fixture-member', sessionId: 'fixture-chat', name: 'Member Fixture' }
const card = {
  id: 'fixture-request', callId: 'fixture-call', sessionId: bot.sessionId,
  name: 'VAULT_FIXTURE', purpose: 'Use the fixture', source: 'vault',
  shell: 'bash', workdir: '/fixture/folder with spaces', command: '\n  fixture <literal>\n  fixture "two words"\n',
  commandDigest: 'a'.repeat(64), kind: 'allow', status: 'pending',
}
const rosterFor = request => ({ byId: { [bot.sessionId]: bot }, bots: [bot], secrets: [], secretRequests: { [bot.id]: [request] } })

function fixture(request = { ...card }) {
  const calls = []
  const roster = rosterFor(request)
  const actions = teamActions({
    after: promise => promise,
    call: (endpoint, payload) => {
      calls.push([endpoint, { ...payload }])
      return Promise.resolve(true)
    },
  })
  const render = renderer(() => react.createElement(SecretToolCell, {
    sessionId: bot.sessionId, callId: card.callId, roster, actions,
  }))
  return { roster, render, calls }
}

test('legacy mapped and typed approvals render no card and make no detail or approval calls', async () => {
  for (const source of ['vault', undefined]) {
    for (const status of ['pending', 'locked', 'allowed', 'canceled']) {
      const h = fixture({ ...card, source, status, scope: 'all', item: 'fixture-private-item', snapshot: 'fixture-private-snapshot' })
      const tree = h.render()
      assert.equal(contents(tree), '')
      assert.equal(find(tree, node => ['button', 'input', 'pre'].includes(node.type)).length, 0)
      await setImmediate()
      assert.deepEqual(h.calls, [])
    }
  }
})

test('a new key still uses a masked Fill card with the reviewed store proof and no scope switch', async () => {
  const h = fixture({ ...card, source: undefined, kind: 'fill' })
  const store = { teamTag: 'a'.repeat(32), storeId: 'b'.repeat(32), storeRev: 'c'.repeat(64) }
  h.roster.secretSources = { store: { ...store, keyStore: 'file' } }
  let tree = h.render()
  assert.equal(button(tree, 'Allow'), undefined)
  assert.equal(button(tree, 'Replace value'), undefined)
  assert.doesNotMatch(contents(tree), /All Bots|No Bot|Who may use/)
  assert.equal(find(tree, node => node.props.role === 'switch').length, 0)
  const [input] = find(tree, node => node.type === 'input')
  assert.equal(input.props.type, 'password')
  assert.equal(button(tree, 'Save').props.disabled, true)
  input.props.onChange({ target: { value: 'mock-typed-value' } })
  tree = h.render()
  assert.doesNotMatch(contents(tree), /mock-typed-value/)
  button(tree, 'Save').props.onClick()
  await setImmediate()
  assert.deepEqual(structuredClone(h.calls), [['secret-set', { requestId: card.id, value: 'mock-typed-value', store }]])
})

test('the mapped-only settings hint follows service presence without overriding the dual hint', () => {
  const roster = {
    ...rosterFor(card),
    secrets: [
      { name: 'TYPED_ALL', scope: 'all' },
      { name: 'TYPED_NONE', scope: [] },
    ],
    secretSourcesPresent: true,
    secretSources: { rows: [
      { name: 'VAULT_FIXTURE', purpose: 'Mapped fixture' },
      { name: 'DUAL_FIXTURE', definedTwice: true },
    ] },
  }
  const Section = ({ title, children }) => react.createElement('section', {}, title, ...children)
  const render = renderer(() => react.createElement(SecretsPage, { roster, actions: {}, Section }))
  const tree = render()
  assert.doesNotMatch(contents(tree), /Each use asks you first|New keys are for all Bots|All Bots|No Bot/)
  assert.match(contents(tree), /DUAL_FIXTUREFrom a vaultDefined twice/)
  for (const name of ['TYPED_ALL', 'TYPED_NONE']) {
    const [row] = find(render(), node => node.type === 'button' && node.props.className?.includes('bt-secret-summary') && contents(node).startsWith(name))
    row.props.onClick()
    assert.doesNotMatch(contents(render()), /Who may use|All Bots|No Bot/)
  }
  roster.secretSourcesPresent = false
  assert.match(contents(render()), /VAULT_FIXTUREMapped fixtureFrom a vaultUnavailable/)
})

test('vault documentation describes verified exact names and command-local mapped values', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(readme, /exact key name/)
  assert.match(readme, /\$DSH_SECRET_/)
  assert.doesNotMatch(readme, /Each approval covers one attempt|Vault values cannot reach a shell/)
})
