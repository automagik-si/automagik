import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { rootOf } from '../src/shared/cordis-root.js'

test('rootOf resolves real Cordis 4.1 root and extended child contexts', async () => {
  const root = new Context()
  const child = root.extend()
  try {
    assert.equal(rootOf(root), root)
    assert.equal(rootOf(child), root)
    assert.equal(rootOf(root, Context), root)
    assert.equal(rootOf(child, Context), root)
  } finally {
    await rootOf(child, Context).fiber.dispose()
  }
})

test('rootOf supports Cordis 4.2 symbol lookups and strict Proxy negative cases without throwing', () => {
  const rootObj = { fiber: { state: 2 } }
  const cordisSym = Symbol.for('cordis.root')
  const strictProxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === cordisSym) return rootObj
      if (prop === 'root') throw new TypeError('cordis 4.2 strict proxy forbids .root')
      return undefined
    },
  })
  assert.equal(rootOf(strictProxy), rootObj)
  assert.equal(rootOf(strictProxy, { root: cordisSym }), rootObj)

  const customSym = Symbol('custom.cordis.root')
  const customRoot = { id: 'custom-root' }
  const customProxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === customSym) return customRoot
      if (prop === cordisSym) return rootObj
      if (prop === 'root') throw new TypeError('cordis 4.2 strict proxy forbids .root')
      return undefined
    },
  })
  assert.equal(rootOf(customProxy, { root: customSym }), customRoot)
  assert.equal(rootOf(strictProxy, { root: customSym }), rootObj)

  const missingSymbolProxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'root') throw new TypeError('cordis 4.2 strict proxy forbids .root')
      return undefined
    },
  })
  assert.equal(rootOf(missingSymbolProxy), undefined)
  assert.equal(rootOf(missingSymbolProxy, { root: cordisSym }), undefined)

  const throwingSymbolProxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === cordisSym || prop === 'root') throw new TypeError('forbids access')
      return undefined
    },
  })
  assert.equal(rootOf(throwingSymbolProxy), undefined)
})

test('rootOf returns undefined for null, undefined, and non-object inputs', () => {
  assert.equal(rootOf(null), undefined)
  assert.equal(rootOf(undefined), undefined)
  assert.equal(rootOf('ctx'), undefined)
  assert.equal(rootOf(42), undefined)
  assert.equal(rootOf(true), undefined)
  assert.equal(rootOf({ root: null }), undefined)
  assert.equal(rootOf({ root: 'not-an-object' }), undefined)
})
