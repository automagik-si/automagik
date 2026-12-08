import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { fakeLocale } from '../../locale-pt-br-dsh/test/fake-locale.js'
import { browser } from './viewer-fixture.js'

const { outputFiles } = await build({
  stdin: { contents: `
    export { SettingsPage } from './src/client/settings.js'
    export { startViewer } from './src/client/viewer.js'
    export { installLocale } from './src/client/i18n.js'
  `, resolveDir: new URL('..', import.meta.url).pathname },
  format: 'cjs', platform: 'browser', bundle: true, write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const walk = (node, pred) => {
  if (Array.isArray(node)) return node.flatMap(child => walk(child, pred))
  if (!node || typeof node !== 'object') return []
  return [...(pred(node) ? [node] : []), ...walk(node.props?.children, pred)]
}
const text = node => Array.isArray(node) ? node.map(text).join('')
  : typeof node === 'string' ? node : node?.props ? text(node.props.children) : ''
const match = (node, label) => walk(node, entry => entry.props?.['aria-label'] === label ||
  (entry.type === 'button' && text(entry) === label))[0]
const flush = () => new Promise(resolve => setImmediate(resolve))

function fixture(t, role, fetch) {
  let slots, position, cleanups
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: value => ({ value }), useContext: ctx => ctx.value, Component: class {},
    Fragment: Symbol('fragment'),
    useState(initial) {
      const i = position++
      const state = slots
      if (!Object.hasOwn(state, i)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useRef(initial) {
      const i = position++
      return slots[i] ??= { current: initial }
    },
    useEffect(effect) {
      const i = position++
      if (slots[i]) return
      slots[i] = true
      const mounted = cleanups
      if (effect) queueMicrotask(() => { const close = effect(); if (close) mounted.add(close) })
    },
    useLayoutEffect() {},
    useMemo: fn => fn(), useCallback: fn => fn, useSyncExternalStore: (_, read) => read(),
  }
  const module = { exports: {} }
  const boot = role === undefined ? undefined : { version: 1, role }
  const { globals } = browser({ boot, fetch, hooks: react })
  Object.assign(globals.window, { AbortController, innerHeight: 800 })
  runInNewContext(outputFiles[0].text, {
    ...globals, module, exports: module.exports, Uint8Array, btoa, crypto: globalThis.crypto, TextEncoder,
  })
  const mount = (component, props) => {
    const current = []
    const effects = new Set()
    const unmount = () => {
      for (const close of effects) close()
      effects.clear()
    }
    t.after(unmount)
    const render = () => {
      position = 0
      slots = current
      cleanups = effects
      return component(props)
    }
    return Object.assign(render, { unmount })
  }
  return { ...module.exports, mount }
}

function pageOf(f, actions) {
  const page = f.mount(f.SettingsPage, { shown: 'pets', roster: { bots: [], rooms: [], byId: {}, roomsById: {}, prefs: {} },
    actions, run: async () => true, useUpdate: () => undefined, close() {} })
  const node = walk(page(), entry => entry.type?.name === 'PetsPage')[0]
  assert.ok(node, 'SettingsPage draws PetsPage for pets')
  return f.mount(node.type, node.props)
}

const LIBRARY = [
  { source: 'team', id: 'alpha', name: 'Alpha', description: 'A tiny dancer.', made: true, version: 2, sleep: true, rev: 'r1' },
  { source: 'team', id: 'kept', name: 'Kept', version: 2 },             // adopted from codex-pets.net
  { source: 'team', id: 'old', name: 'Old', version: 1 },               // a legacy team pet
  { source: 'codex', id: 'from-codex', name: 'From Codex', version: 2 },
  { source: 'builtin', id: 'fixture-builtin', name: 'Built-in Fixture', version: 2 },
  { source: 'team', id: 'beta', name: 'Beta', made: true, version: 2, sleep: true, rev: 'r2' },
]
const rowsOf = tree => walk(tree, node => node.type === 'button' && node.props['data-pet-row']).map(node => node.props['data-pet-row'])
const cardOf = (tree, id) => walk(tree, node => node.type === 'button' && node.props['data-pet-row'] === id)[0]
const headingOf = tree => walk(tree, node => node.type === 'h3')[0]
const emptyOf = (tree, label = 'No pets yet.') => walk(tree, node => node.props?.className?.split(' ').includes('bt-plist-empty') && text(node) === label)[0]
const animationsOf = tree => walk(tree, node => node.props?.['data-animation'])
const spritesOf = tree => walk(tree, node => node.type?.name === 'PetSprite')
const labelsOf = tree => Array.from(animationsOf(tree), node => text(node.props.children[1]))
const errorOf = tree => walk(tree, node => node.props?.role === 'alert')[0]

test('Settings Pets lists only pets made in the studio and opens all their animations', async t => {
  const render = pageOf(fixture(t, undefined), { pets: async () => LIBRARY })
  let tree = render()
  const loading = walk(tree, node => node.type === 'p' && node.props.role === 'status')[0]
  assert.equal(text(loading), 'Loading…')
  assert.equal(emptyOf(tree), undefined)
  await flush()

  tree = render()
  assert.deepEqual(Array.from(rowsOf(tree)), ['alpha', 'beta'])
  assert.ok(cardOf(tree, 'alpha'))
  assert.ok(cardOf(tree, 'beta'))
  assert.ok(match(tree, 'Create'))
  assert.equal(text(headingOf(tree)), 'Your pets')
  assert.deepEqual(Array.from(spritesOf(tree), ({ props: { fluid, live, gaze, delay } }) => [fluid, live, gaze, delay]), [
    [true, true, true, 0], [true, true, true, 180],
  ])
  const alpha = cardOf(tree, 'alpha')
  assert.equal(text(alpha), 'AlphaA tiny dancer.')
  assert.equal(text(walk(alpha, node => node.props?.id === alpha.props['aria-labelledby'])[0]), 'Alpha')
  assert.equal(text(walk(alpha, node => node.props?.id === alpha.props['aria-describedby'])[0]), 'A tiny dancer.')
  assert.equal(cardOf(tree, 'beta').props['aria-describedby'], undefined)
  assert.deepEqual(Array.from(walk(tree, node => node.type === 'article')), [])
  for (const label of ['Edit', 'Rename', 'Delete']) assert.equal(match(tree, label), undefined)

  cardOf(tree, 'alpha').props.onClick()
  tree = render()
  assert.equal(walk(tree, node => node.props?.['data-pet-view'])[0]?.props['data-pet-view'], 'alpha')
  assert.equal(text(walk(tree, node => node.type === 'h3')[0]), 'Alpha')
  assert.ok(match(tree, 'Back'))
  const animations = animationsOf(tree)
  const atlas = ['idle', 'running-right', 'running-left', 'waving', 'jumping', 'failed', 'waiting', 'running', 'review']
  assert.deepEqual(Array.from(animations, node => node.props['data-animation']), [...atlas, 'sleep', 'look'])
  assert.deepEqual(labelsOf(tree), ['Idle', 'Running right', 'Running left', 'Waving', 'Jumping', 'Failed', 'Waiting', 'Running', 'Reviewing', 'Sleep', 'Look'])
  const sprites = Array.from(animations, node => spritesOf(node)[0])
  for (const sprite of sprites) {
    assert.equal(sprite.props.size, 54)
    assert.equal(sprite.props.live, false)
  }
  assert.deepEqual(sprites.map(sprite => sprite.props.frame), [0, 0, 0, 1, 2, 0, 0, 0, 0, 2, 0])
  assert.equal(spritesOf(tree)[0].props.size, 214)
  assert.equal(spritesOf(tree)[0].props.live, true)
  assert.equal(spritesOf(tree)[0].props.row, 'idle')
  assert.equal(animations[0].props['aria-pressed'], true)
  animations[3].props.onClick()
  tree = render()
  assert.equal(spritesOf(tree)[0].props.row, 'waving')
  assert.equal(animationsOf(tree)[3].props['aria-pressed'], true)
  assert.equal(animationsOf(tree)[0].props['aria-pressed'], false)
  assert.deepEqual(sprites.slice(0, atlas.length).map(sprite => sprite.props.row), atlas)
  assert.equal(sprites[atlas.length].props.state, 'sleeping')
  assert.equal(sprites[atlas.length + 1].props.gaze, true)
  const group = walk(tree, node => node.type === 'div' && node.props.role === 'group' && node.props['aria-label'] === 'Alpha')[0]
  assert.deepEqual(Array.from(walk(group, node => node.type === 'button'), text), ['Edit', 'Rename', 'Delete'])
  assert.equal(match(tree, 'Create'), undefined)
})

test('Settings Pets shows an empty library and retries a load error within the page', async t => {
  const f = fixture(t, undefined)
  let resolve
  const pending = new Promise(done => { resolve = done })
  const empty = pageOf(f, { pets: () => pending })
  empty()
  resolve([])
  await flush()
  const tree = empty()
  assert.ok(emptyOf(tree))
  assert.ok(match(tree, 'Create'))
  assert.doesNotMatch(text(tree), /Loading…/)

  let fail = true
  const render = pageOf(f, { pets: async () => {
    if (fail) throw new Error('The pet library could not be read.')
    return LIBRARY
  } })
  render()
  await flush()
  const failed = render()
  const error = errorOf(failed)
  assert.equal(error?.type, 'p')
  assert.equal(error.props.role, 'alert')
  assert.equal(text(error), 'The pet library could not be read.')
  const retry = match(failed, 'Try again')
  assert.ok(retry)
  assert.doesNotMatch(text(failed), /Loading…/)
  assert.equal(emptyOf(failed), undefined)
  assert.equal(headingOf(failed), undefined)

  fail = false
  retry.props.onClick()
  await flush()
  const recovered = render()
  assert.deepEqual(Array.from(rowsOf(recovered)), ['alpha', 'beta'])
  assert.equal(errorOf(recovered), undefined)
})

test('a gated admin sees studio pets and their animations without library controls', async t => {
  const f = fixture(t, 'owner', () => ({
    ok: true, json: async () => ({
      ok: true, value: { role: 'owner', multiuser: true, viewer: { id: 'fixture-admin', role: 'admin' } },
    }),
  }))
  const abort = new AbortController()
  t.after(() => abort.abort())
  assert.equal((await f.startViewer({ version: 1, role: 'owner' }, abort.signal)).role, 'admin')
  const render = pageOf(f, { pets: async () => LIBRARY })
  render()
  await flush()
  let tree = render()
  assert.deepEqual(Array.from(rowsOf(tree)), ['alpha', 'beta'])
  assert.equal(match(tree, 'Create'), undefined)
  cardOf(tree, 'alpha').props.onClick()
  tree = render()
  assert.equal(animationsOf(tree).length, 11)
  assert.equal(walk(tree, node => node.props?.role === 'group' && node.props['aria-label'] === 'Alpha').length, 0)
  for (const label of ['Edit', 'Rename', 'Delete']) assert.equal(match(tree, label), undefined)
})

test('Settings Pets uses the Chinese and Brazilian Portuguese labels for the list and view', async t => {
  const f = fixture(t, undefined)
  const locale = fakeLocale()
  locale.addLanguage({ id: 'pt-BR', label: 'Português (Brasil)', fallback: 'en' })
  locale.register('omni-ui', 'pt-BR', JSON.parse(readFileSync(
    new URL('../../locale-pt-br-dsh/src/client/locales/pt-BR/omni-ui.json', import.meta.url), 'utf8')))
  t.after(f.installLocale(locale))
  const empty = pageOf(f, { pets: async () => [] })
  const filled = pageOf(f, { pets: async () => LIBRARY })
  empty()
  filled()
  await flush()
  cardOf(filled(), 'alpha').props.onClick()

  const languages = [
    ['zh', '创建', '你的宠物', '还没有宠物。', '后退',
      ['空闲', '向右跑', '向左跑', '挥手', '跳跃', '失败', '等待中', '运行中', '审阅中', '睡眠', '形象'],
      ['编辑', '重命名', '删除']],
    ['pt-BR', 'Criar', 'Seus pets', 'Ainda sem pets.', 'Voltar',
      ['Ocioso', 'Correndo para a direita', 'Correndo para a esquerda', 'Acenando', 'Pulando', 'Falhou', 'Aguardando', 'Em execução', 'Revisando', 'Dormir', 'Visual'],
      ['Editar', 'Renomear', 'Excluir']],
  ]
  for (const [id, create, title, emptyLabel, back, animations, buttons] of languages) {
    locale.setLocale(id)
    const list = empty()
    const view = filled()
    assert.ok(match(list, create), id)
    assert.equal(text(headingOf(list)), title, id)
    assert.ok(emptyOf(list, emptyLabel), id)
    assert.ok(match(view, back), id)
    assert.deepEqual(labelsOf(view), animations, id)
    for (const label of buttons) assert.ok(match(view, label), id)
  }
})

test('Settings Pets keeps full scroll width for the four-pet shelf without touching other pages', () => {
  const stage = readFileSync(new URL('../src/client/pet-stage.js', import.meta.url), 'utf8')
  assert.match(stage, /\.bt-settings-scroll:has\(>\.bt-pets-list\)\{gap:0;scrollbar-width:none\}/)
  assert.match(stage, /\.bt-settings-scroll:has\(>\.bt-pets-list\)::-webkit-scrollbar\{display:none\}/)
})
