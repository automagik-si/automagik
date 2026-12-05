import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { paneCloseScript } from '../src/pane-close.js'
import { isAltGrInput, isNonDarwinCloseShortcut } from '../src/shortcut-match.js'

test('Cmd/Ctrl+W closes active overlay/dialog before closing pane or hiding window', () => {
  const dispatched = []
  class FakeKeyboardEvent {
    constructor(type, init) {
      this.type = type
      Object.assign(this, init)
      this.defaultPrevented = false
    }
    preventDefault() { this.defaultPrevented = true }
  }
  const topOverlay = {
    dispatchEvent(event) {
      dispatched.push({ target: 'overlay', event })
      return true
    },
  }
  const context = createContext({
    KeyboardEvent: FakeKeyboardEvent,
    window: {
      dispatchEvent(event) {
        dispatched.push({ target: 'window', event })
        return false
      },
    },
    document: {
      querySelectorAll(selector) {
        assert.match(selector, /\[aria-modal="true"\]/)
        return [topOverlay]
      },
      elementFromPoint() {
        assert.fail('elementFromPoint must not run while an active overlay is open')
      },
    },
  })

  assert.equal(runInContext(paneCloseScript('darwin', { x: 100, y: 100 }), context), true)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].target, 'overlay')
  assert.equal(dispatched[0].event.key, 'Escape')
  assert.equal(dispatched[0].event.code, 'Escape')
  assert.equal(dispatched[0].event.bubbles, true)
})

test('when no active overlay is open, Cmd/Ctrl+W falls through to pane close', () => {
  const dispatched = []
  class FakeKeyboardEvent {
    constructor(type, init) {
      this.type = type
      Object.assign(this, init)
      this.defaultPrevented = false
    }
    preventDefault() { this.defaultPrevented = true }
  }
  const context = createContext({
    KeyboardEvent: FakeKeyboardEvent,
    window: {
      dispatchEvent(event) {
        dispatched.push(event)
        event.defaultPrevented = true
        return true
      },
    },
    document: {
      querySelectorAll: () => [],
    },
  })

  assert.equal(runInContext(paneCloseScript('linux'), context), true)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].code, 'KeyW')
  assert.equal(dispatched[0].ctrlKey, true)
  assert.equal(dispatched[0].altKey, true)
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
