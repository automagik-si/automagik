import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export { SecretsPage } from './src/client/secret-card.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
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
