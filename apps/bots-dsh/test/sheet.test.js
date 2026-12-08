import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export { Sheet } from './src/client/sheet.js'",
    resolveDir: new URL('..', import.meta.url).pathname,
  },
  format: 'cjs', platform: 'browser', bundle: true, write: false, external: ['react'],
})

function renderSheet(onClose, globals = {}) {
  const layoutEffects = []
  const effects = []
  const module = { exports: {} }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useRef: current => ({ current }),
    useLayoutEffect: effect => layoutEffects.push(effect),
    useEffect: effect => effects.push(effect),
  }
  runInNewContext(outputFiles[0].text, { module, require: () => react, ...globals })
  const dialog = module.exports.Sheet({ title: 'Add a key', onClose, children: 'Content' })
  return { dialog, layoutEffects, effects }
}

test('the dialog has a labelled close button and calls onClose once', () => {
  let closes = 0
  const { dialog } = renderSheet(() => { closes++ })
  assert.equal(dialog.type, 'dialog')
  assert.equal(dialog.props.className, 'bt-sheet')
  assert.equal(dialog.props['aria-label'], 'Add a key')
  const [top, content] = dialog.props.children
  assert.equal(content.props.children[0], 'Content')
  const [, button] = top.props.children
  assert.equal(button.type, 'button')
  assert.equal(button.props['aria-label'], 'Close')
  button.props.onClick()
  dialog.props.onClose()
  assert.equal(closes, 1)
})

test('native cancel prevents default and suppresses duplicate closes', () => {
  let closes = 0
  let prevented = 0
  const { dialog } = renderSheet(() => { closes++ })
  const event = { preventDefault: () => { prevented++ } }
  dialog.props.onCancel(event)
  dialog.props.onCancel(event)
  dialog.props.onClose()
  assert.equal(prevented, 2)
  assert.equal(closes, 1)
})

test('mount and cleanup work without DOM globals or dialog methods', () => {
  let closes = 0
  const { dialog, layoutEffects, effects } = renderSheet(() => { closes++ })
  dialog.props.ref.current = {}
  const cleanups = [...layoutEffects, ...effects].map(effect => effect())
  for (const cleanup of cleanups) cleanup?.()
  dialog.props.onClose()
  assert.equal(closes, 0)
})

test('showModal runs in layout effect so inner child focus wins over Close', () => {
  const opener = { focused: 0, focus() { this.focused++ } }
  const inner = { focused: 0, focus() { this.focused++; doc.activeElement = inner } }
  const closeBtn = { focused: 0, focus() { this.focused++; doc.activeElement = closeBtn } }
  const doc = { activeElement: opener }
  const { dialog, layoutEffects, effects } = renderSheet(() => {}, { document: doc })
  let opened = 0
  let closed = 0
  const node = {
    open: false,
    showModal() { opened++; this.open = true; doc.activeElement = closeBtn },
    close() { closed++; this.open = false },
    contains(el) { return el === inner || el === closeBtn },
  }
  dialog.props.ref.current = node
  dialog.props.children[0].props.children[1].props.ref.current = closeBtn
  const layoutCleanups = layoutEffects.map(effect => effect())
  assert.equal(opened, 1)
  assert.equal(node.open, true)
  // Simulate a child useEffect (AddSecret Key name / NewKey Copy) taking focus after showModal.
  inner.focus()
  const effectCleanups = effects.map(effect => effect())
  assert.equal(doc.activeElement, inner)
  assert.equal(closeBtn.focused, 0)
  for (const cleanup of [...effectCleanups, ...layoutCleanups]) cleanup?.()
  assert.equal(closed, 1)
  assert.equal(opener.focused, 1)
})

test('Sheet falls back to Close when nothing inside took focus', () => {
  const opener = { focus() {} }
  const closeBtn = { focused: 0, focus() { this.focused++; doc.activeElement = closeBtn } }
  const doc = { activeElement: opener }
  const { dialog, layoutEffects, effects } = renderSheet(() => {}, { document: doc })
  const node = { open: false, showModal() { this.open = true }, close() { this.open = false }, contains: el => el === closeBtn }
  dialog.props.ref.current = node
  dialog.props.children[0].props.children[1].props.ref.current = closeBtn
  layoutEffects.forEach(effect => effect())
  effects.forEach(effect => effect())
  assert.equal(closeBtn.focused, 1)
  assert.equal(doc.activeElement, closeBtn)
})
