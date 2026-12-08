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

function renderSheet(onClose) {
  const effects = []
  const module = { exports: {} }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useRef: current => ({ current }),
    useEffect: effect => effects.push(effect),
  }
  runInNewContext(outputFiles[0].text, { module, require: () => react })
  const dialog = module.exports.Sheet({ title: 'Add a key', onClose, children: 'Content' })
  return { dialog, effects }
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
  const { dialog, effects } = renderSheet(() => { closes++ })
  dialog.props.ref.current = {}
  const cleanups = effects.map(effect => effect())
  for (const cleanup of cleanups) cleanup?.()
  dialog.props.onClose()
  assert.equal(closes, 0)
})
