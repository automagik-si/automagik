import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { PT_BR, ptBrLocale } from './fixtures/pt-br-locale.js'
import { assertBefore, assertNavOrder } from './fixtures/settings-nav.mjs'

// The dialog and the translator it reads in one bundle, so a test can install a language.
const compiled = await build({ stdin: { contents: "export * from './src/client/settings.js'; export { DICTIONARY, installLocale } from './src/client/i18n.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, format: 'cjs', platform: 'node', write: false, external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'] })
const module = { exports: {} }
// createContext and Component: the bundled Deep View widgets make a React context, and a page boundary
// extends React.Component, when their modules load.
const react = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }), Fragment: 'Fragment', Component: class {}, createContext: value => ({ Provider: 'Provider', value }), useContext: context => context.value, useState: v => [v, () => {}], useEffect: () => {}, useLayoutEffect: () => {}, useRef: v => ({ current: v }), useCallback: f => f, useMemo: f => f(), useSyncExternalStore: (_s, snap) => snap() }
runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, document: { body: {} }, window: { innerWidth: 1280, innerHeight: 800, matchMedia: () => ({ matches: false, addEventListener() {} }) }, require: name => (name === 'react-dom' ? { createPortal: n => n } : react) })
const { backgroundChoices, DICTIONARY, installLocale } = module.exports

test('an existing Remote Hermes team keeps its Settings page when DSH owns provider settings', () => {
  const tree = module.exports.SettingsDialog({ page: 'hermes-remote', roster: { byId: {}, roomsById: {}, remoteHermes: { shown: true } }, actions: { closeSettings() {}, openSettings() {}, openHarnessSettings() {} } })
  const nodes = (node) => !node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flatMap(nodes)]
  const all = nodes(tree)
  const pages = all.filter(node => node.type === 'button' && node.props.className === 'bt-settings-item')
  assert.ok(pages.some(node => nodes(node).some(child => child.children?.includes('Remote Hermes'))))
  assert.ok(!pages.some(node => node.children.includes('Models')))
  assert.ok(all.some(node => node.type?.name === 'HermesRemoteSettings'))
})

const roster = { byId: {}, roomsById: {}, remoteHermes: { shown: true } }
const PLUGINS = [{ id: 'acp-agents', label: 'Coding agents' }, { id: 'omni', label: 'Omni' }, { id: 'subscriptions', label: 'Subscriptions' }]
const actionsWith = ({ plugins = PLUGINS, harness = true } = {}) => ({
  closeSettings() {}, openSettings() {}, ...(harness ? { openHarnessSettings() {} } : {}), pluginSettings: () => plugins,
})
const treeNodes = node => !node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flatMap(treeNodes)]
// The rows inside the dialog's nav, in drawn order: page key (none for Harness settings),
// shown label, and whether it is the open page.
function navRows(tree) {
  const navs = treeNodes(tree).filter(node => node.type === 'nav' && node.props.className === 'bt-settings-nav')
  assert.equal(navs.length, 1)
  return treeNodes(navs[0]).filter(node => node.type === 'button')
    .map(node => ({ key: node.props.key, label: node.children.at(-1)?.children?.[0] ?? node.children.at(-1), current: node.props['aria-current'] === 'page' }))
}
// A DSH locale service answering in `active`.
const localeOf = (active, word = key => key) => ({ register: () => () => {}, bind: () => key => word(key), getLocale: () => ({ active }) })
function rowsIn(locale, actions) {
  const dispose = installLocale(locale)
  try { return navRows(module.exports.SettingsDialog({ roster, actions })) } finally { dispose() }
}
const openRow = rows => rows.filter(row => row.current).map(row => row.label)

// The owner's rule (04/12): the pages above Harness settings and About Automagik read in
// alphabetical order of their shown label in the active language, General and the plugins'
// pages included; Remote Hermes no longer sits beside Coding agents.
test('English Settings pages read alphabetically above Harness settings and About Automagik', () => {
  const rows = navRows(module.exports.SettingsDialog({ roster, actions: actionsWith() }))
  const labels = assertNavOrder(rows, 'en', ['Harness settings', 'About Automagik'])
  assert.deepEqual(openRow(rows), ['General'])
  assertBefore(labels, 'Feedback', 'General')
  assertBefore(labels, 'General', 'Group chats')
  assertBefore(labels, 'Coding agents', 'Computer use')
  assertBefore(labels, 'Computer use', 'Remote Hermes')
  for (const label of ['Accounts', 'Automations', 'Omni', 'Subscriptions']) assert.ok(labels.includes(label), label)
})

// The pt pack registers `pt` (apps/locale-pt-br-dsh/src/client/pack.js), not pt-BR.
test('Portuguese Settings pages read alphabetically by their Portuguese labels, accents included', () => {
  const rows = rowsIn({ ...ptBrLocale(), getLocale: () => ({ active: 'pt' }) }, actionsWith({ plugins: [
    { id: 'acp-agents', label: 'Agentes de código' }, { id: 'omni', label: 'Omni' }, { id: 'subscriptions', label: 'Subscriptions' }, { id: 'area', label: 'Área de trabalho' },
  ] }))
  const labels = assertNavOrder(rows, 'pt', [PT_BR['Harness settings'], PT_BR['About Automagik']])
  assert.deepEqual(openRow(rows), [PT_BR.General])
  assertBefore(labels, PT_BR.Feedback, PT_BR.General)
  assertBefore(labels, PT_BR.Apps, 'Área de trabalho')
  assertBefore(labels, 'Área de trabalho', PT_BR.Automations)
  assertBefore(labels, 'Agentes de código', PT_BR.Apps)
  assertBefore(labels, PT_BR.Apps, PT_BR['Remote Hermes'])
  assertBefore(labels, PT_BR.Secrets, 'Subscriptions')
  assertBefore(labels, 'Subscriptions', PT_BR['Scheduled tasks'])
})

test('Chinese Settings pages follow the Chinese collator, the Han labels before the untranslated ones', () => {
  const zh = DICTIONARY.zh
  const rows = rowsIn(localeOf('zh', key => zh[key] ?? key), actionsWith())
  const labels = assertNavOrder(rows, 'zh', [zh['Harness settings'], zh['About Automagik']])
  assert.deepEqual(openRow(rows), [zh.General])
  assertBefore(labels, zh['Computer use'], zh.Bots)
  assertBefore(labels, zh['Computer use'], 'Coding agents')
})

// A tag the collator cannot read, or one it has no rules for, sorts as English. Without the
// Harness action, About Automagik is alone at the bottom.
for (const active of ['pt_BR', '', 'zz-ZZ']) {
  test(`the language tag ${JSON.stringify(active)} sorts the Settings pages as English`, () => {
    const rows = rowsIn(localeOf(active), actionsWith({ harness: false }))
    const labels = assertNavOrder(rows, 'en', ['About Automagik'])
    assert.deepEqual(openRow(rows), ['General'])
    assertBefore(labels, 'Feedback', 'General')
  })
}

test('Settings page labels sort digits by value and a tie by page key, and a missing label sorts and shows as empty', () => {
  const rows = navRows(module.exports.SettingsDialog({ roster, actions: actionsWith({ plugins: [
    { id: 'z', label: 'Page 10' }, { id: 'same-b', label: 'Same' }, { id: 'same-a', label: 'Same' }, { id: 'y', label: 'Page 2' }, { id: 'blank', label: null },
  ] }) }))
  const labels = assertNavOrder(rows, 'en', ['Harness settings', 'About Automagik'])
  assertBefore(labels, 'Page 2', 'Page 10')
  const keys = rows.map(row => row.key)
  assert.equal(keys.indexOf('plugin:same-a') + 1, keys.indexOf('plugin:same-b'))
  assert.deepEqual(rows[0], { key: 'plugin:blank', label: '', current: false })
})

// Settings → Background jobs offers only a model that answers beside the chats and can run.
test('the background model choices leave out ACP agents, models without their key, and older Claude', () => {
  const models = [
    { ref: 'acp-codex/default', provider: 'acp-codex' },
    { ref: 'acp-claude/opus', provider: 'acp-claude' },
    { ref: 'deepseek/deepseek-flash', provider: 'deepseek' },
    { ref: 'openai/gpt-5.5', provider: 'openai', needsKey: true },
    { ref: 'anthropic/claude-opus-5-5', provider: 'anthropic' },
    { ref: 'anthropic/claude-opus-4-7', provider: 'anthropic', superseded: true },
  ]
  assert.deepEqual(Array.from(backgroundChoices(models), model => model.ref), ['deepseek/deepseek-flash', 'anthropic/claude-opus-5-5'])
  assert.equal(backgroundChoices(undefined).length, 0)
  // The saved pick stays listed when a newer Claude supersedes it; an agent or a model with no
  // key does not come back by being saved.
  assert.deepEqual(Array.from(backgroundChoices(models, 'anthropic/claude-opus-4-7'), model => model.ref), ['deepseek/deepseek-flash', 'anthropic/claude-opus-5-5', 'anthropic/claude-opus-4-7'])
  assert.deepEqual(Array.from(backgroundChoices(models, 'acp-codex/default'), model => model.ref), ['deepseek/deepseek-flash', 'anthropic/claude-opus-5-5'])
  assert.deepEqual(Array.from(backgroundChoices(models, 'openai/gpt-5.5'), model => model.ref), ['deepseek/deepseek-flash', 'anthropic/claude-opus-5-5'])
})
