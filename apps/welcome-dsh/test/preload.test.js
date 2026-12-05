import { test } from 'node:test'
import assert from 'node:assert/strict'
import { install } from '../src/host/endpoint.js'
import { preloadOf, preloadsOf } from '../src/host/preload.js'
import { fakeContext } from './fake-ctx.js'

test('the preload parses single values and comma-separated lists from AUTOMAGIK_PRELOAD', () => {
  assert.equal(preloadOf({ AUTOMAGIK_PRELOAD: 'omni' }), 'omni')
  assert.equal(preloadOf({ AUTOMAGIK_PRELOAD: ' Genie ' }), 'genie')
  assert.equal(preloadOf({ AUTOMAGIK_PRELOAD: 'omni,genie' }), 'omni')
  assert.deepEqual(preloadsOf({ AUTOMAGIK_PRELOAD: 'omni,genie' }), ['omni', 'genie'])
  assert.deepEqual(preloadsOf({ AUTOMAGIK_PRELOAD: ' Genie , omni , genie ' }), ['genie', 'omni'])
  for (const value of [undefined, '', 'other', 'omni,other', 'omni,', 42]) {
    assert.equal(preloadOf({ AUTOMAGIK_PRELOAD: value }), null, String(value))
    assert.deepEqual(preloadsOf({ AUTOMAGIK_PRELOAD: value }), [], String(value))
  }
  assert.equal(preloadOf({}), null)
  assert.equal(preloadOf(undefined), null)
})

test('the steps read preload and multi-preload state', async () => {
  const handle = env => install(fakeContext({ entries: { 'omni-ai': {} } }).ctx, { env }).handle
  assert.equal((await (handle({ AUTOMAGIK_PRELOAD: 'genie' }))('state')).value.preload, 'genie')
  assert.equal((await (handle({ AUTOMAGIK_PRELOAD: 'genie' }))('state')).value.preloads, undefined)
  assert.equal((await (handle({}))('state')).value.preload, null)
  const both = (await (handle({ AUTOMAGIK_PRELOAD: 'omni,genie' }))('state')).value
  assert.equal(both.preload, 'omni')
  assert.deepEqual(both.preloads, ['omni', 'genie'])
})
