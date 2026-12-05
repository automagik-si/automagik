import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { paneCloseScript } from '../src/pane-close.js'
import { isAltGrInput, isNonDarwinCloseShortcut } from '../src/shortcut-match.js'

function createFakeDom(elements, { onPoint } = {}) {
  const dispatched = []
  class FakeKeyboardEvent {
    constructor(type, init) {
      this.type = type
      Object.assign(this, init)
      this.defaultPrevented = false
    }
    preventDefault() { this.defaultPrevented = true }
  }
  const matchesSingle = (el, part) => {
    const trimmed = part.trim()
    if (trimmed === '[aria-modal="true"]') return el.getAttribute('aria-modal') === 'true'
    if (trimmed === '[role="dialog"]') return el.getAttribute('role') === 'dialog'
    if (trimmed === 'dialog[open]') return el.tagName === 'DIALOG' && el.hasAttribute('open')
    return false
  }
  const makeNode = (spec) => {
    const attrs = new Map(Object.entries(spec.attrs ?? {}))
    if (spec.open) attrs.set('open', '')
    const node = {
      tagName: (spec.tagName ?? 'div').toUpperCase(),
      hidden: spec.hidden === true,
      getAttribute: name => (attrs.has(name) ? attrs.get(name) : null),
      hasAttribute: name => attrs.has(name),
      getClientRects: () => (spec.rects ?? [{ width: 100, height: 100 }]),
      dispatchEvent(event) {
        dispatched.push({ target: spec.id, event })
        return true
      },
      _computedStyle: spec.style ?? { display: 'block', visibility: 'visible' },
    }
    return node
  }
  const nodes = elements.map(makeNode)
  const context = createContext({
    KeyboardEvent: FakeKeyboardEvent,
    getComputedStyle: el => el._computedStyle ?? { display: 'block', visibility: 'visible' },
    window: {
      dispatchEvent(event) {
        dispatched.push({ target: 'window', event })
        event.defaultPrevented = true
        return true
      },
    },
    document: {
      querySelectorAll(selector) {
        assert.doesNotMatch(selector, /\[role="dialog"\]/, 'non-modal [role="dialog"] popovers must not intercept Cmd/Ctrl+W')
        const parts = selector.split(',')
        return nodes.filter(node => parts.some(part => matchesSingle(node, part)))
      },
      elementFromPoint(x, y) {
        onPoint?.(x, y)
        return {
          dispatchEvent(event) {
            dispatched.push({ target: 'point', event })
            event.defaultPrevented = true
            return true
          },
        }
      },
    },
  })
  return { context, dispatched }
}

test('Cmd/Ctrl+W closes visible modal overlays before closing pane or hiding window', () => {
  const { context, dispatched } = createFakeDom([
    { id: 'popover', attrs: { role: 'dialog' } },
    { id: 'modal-1', attrs: { role: 'dialog', 'aria-modal': 'true' } },
    { id: 'modal-2', tagName: 'dialog', open: true },
    { id: 'hidden-modal', attrs: { 'aria-modal': 'true' }, style: { display: 'none', visibility: 'visible' } },
  ], {
    onPoint: () => assert.fail('elementFromPoint must not run while a visible modal overlay is open'),
  })

  assert.equal(runInContext(paneCloseScript('darwin', { x: 100, y: 100 }), context), true)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].target, 'modal-2', 'topmost visible modal receives Escape')
  assert.equal(dispatched[0].event.key, 'Escape')
  assert.equal(dispatched[0].event.code, 'Escape')
  assert.equal(dispatched[0].event.bubbles, true)
})

test('non-modal [role="dialog"] popovers and hidden modals fall through to pane close', () => {
  const { context, dispatched } = createFakeDom([
    { id: 'permission-popover', attrs: { role: 'dialog' } },
    { id: 'hidden-attr', attrs: { 'aria-modal': 'true' }, hidden: true },
    { id: 'aria-hidden', attrs: { 'aria-modal': 'true', 'aria-hidden': 'true' } },
    { id: 'inert-modal', attrs: { 'aria-modal': 'true', inert: '' } },
    { id: 'display-none', attrs: { 'aria-modal': 'true' }, style: { display: 'none', visibility: 'visible' } },
    { id: 'visibility-hidden', attrs: { 'aria-modal': 'true' }, style: { display: 'block', visibility: 'hidden' } },
    { id: 'zero-rects', attrs: { 'aria-modal': 'true' }, rects: [] },
  ])

  assert.equal(runInContext(paneCloseScript('linux'), context), true)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].target, 'window')
  assert.equal(dispatched[0].event.code, 'KeyW')
  assert.equal(dispatched[0].event.ctrlKey, true)
  assert.equal(dispatched[0].event.altKey, true)
})

test('when no active overlay is open, Cmd/Ctrl+W falls through to pane close at bot-view point', () => {
  const { context, dispatched } = createFakeDom([])
  assert.equal(runInContext(paneCloseScript('linux', { x: 42, y: 84 }), context), true)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].target, 'point')
  assert.equal(dispatched[0].event.code, 'KeyW')
  assert.equal(dispatched[0].event.ctrlKey, true)
  assert.equal(dispatched[0].event.altKey, true)
})

test('non-darwin Ctrl+W matches layout-aware W and ignores AltGr, AZERTY Ctrl+Z, repeats, and macOS', () => {
  assert.equal(isNonDarwinCloseShortcut({ type: 'keyDown', key: 'w', code: 'KeyW', control: true }, 'linux'), true)
  assert.equal(isNonDarwinCloseShortcut({ type: 'keyDown', key: 'W', code: 'KeyW', control: true }, 'win32'), true)
  assert.equal(isNonDarwinCloseShortcut({ type: 'keyDown', key: 'z', code: 'KeyW', control: true }, 'linux'), false, 'AZERTY Ctrl+Z must not close')
  assert.equal(isNonDarwinCloseShortcut({ type: 'keyDown', key: 'w', code: 'KeyW', control: true, alt: true }, 'linux'), false, 'AltGr ignored')
  assert.equal(isAltGrInput({ key: 'AltGraph', control: false, alt: false }, 'linux'), true)
  assert.equal(isNonDarwinCloseShortcut({ type: 'keyDown', key: 'w', code: 'KeyW', control: true, isAutoRepeat: true }, 'linux'), false)
  assert.equal(isNonDarwinCloseShortcut({ type: 'keyDown', key: 'w', code: 'KeyW', control: true }, 'darwin'), false)
})

test('bot-cursor uses panel type on macOS so overlays never hide the Dock icon', () => {
  const cursor = readFileSync(new URL('../src/bot-cursor.js', import.meta.url), 'utf8')
  assert.match(cursor, /\.\.\.\(process\.platform === 'darwin' \? \{ type: 'panel' \} : \{\}\)/)
})
