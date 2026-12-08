import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export { titleHeader, TITLE_HEADER_CSS } from './src/client/title-header.js'; export { SHELL_CSS } from './src/client/styles.js'",
    resolveDir: new URL('..', import.meta.url).pathname,
  },
  format: 'cjs', platform: 'browser', bundle: true, write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
const h = (type, props, ...children) => ({ type, props: { ...props, children } })
runInNewContext(outputFiles[0].text, { module, require: () => ({ createElement: h }), window: {}, navigator: {}, console })
const { titleHeader, TITLE_HEADER_CSS, SHELL_CSS } = module.exports

test('titleHeader keeps its title, slots and optional count in the screen tree', () => {
  const back = h('button', null, 'Back')
  const action = h('button', null, 'New skill')
  const header = titleHeader({ key: 'title', title: 'Skills', count: 0, back, action })
  assert.equal(header.type, 'header')
  assert.equal(header.props.className, 'bt-app-section-head')
  assert.equal(header.props['data-title-head'], '')
  assert.equal(header.props.key, 'title')
  assert.equal(header.props.children.length, 2)
  const [subhead, last] = header.props.children
  assert.equal(last, action)
  assert.equal(subhead.type, 'div')
  assert.equal(subhead.props.className, 'bt-app-sub-head')
  const [first, title, count] = subhead.props.children
  assert.equal(first, back)
  assert.equal(title.type, 'h1')
  assert.equal(title.props.className, undefined)
  assert.equal(title.props.children[0], 'Skills')
  assert.equal(count.type, 'span')
  assert.equal(count.props.className, 'bt-tag')
  assert.equal(count.props.children[0], '0')
  const pets = titleHeader({ title: 'Pets' })
  assert.equal(pets.props.key, undefined)
  assert.equal(pets.props.children[0].props.children[2], null)
})

test('the shared header sits flat on the page', () => {
  assert.doesNotMatch(TITLE_HEADER_CSS, /gradient|--st-stage/)
  assert.match(TITLE_HEADER_CSS, /\.bt-app-section-head\[data-title-head\]\{[^}]*flex:none/)
  assert.match(TITLE_HEADER_CSS, /\.bt-app-section-head\[data-title-head\]\{[^}]*background:none/)
  assert.match(SHELL_CSS, /\.bt-skb\{[^}]*background:var\(--bt-skb-raised\)/)
  assert.ok(!SHELL_CSS.includes('.bt-skb .bt-app-section-head{'))
})
