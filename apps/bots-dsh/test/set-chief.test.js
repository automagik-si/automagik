import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fixture } from './caller-fixture.js'

test('linked chief recovery keeps the legacy operator set', async t => {
  const f = fixture(t, { seed: team => Object.assign(team, {
    version: 4, stateActivations: ['w1-positions-v1'], positions: 1,
    chiefId: 'b', mainBotIds: ['a'], legacyTaskStart: [],
    positionsFrom: { mainBotIds: ['a'], kinds: { a: null, b: null }, omni: { linked: true, operators: ['a'] } },
    teams: {},
  }), beforeLoad(rt) {
    const get = rt.ctx.get
    rt.ctx.get = name => name === 'omniChannels' ? { omniNamed: () => true } : get(name)
  } })
  await f.start()
  const original = readFileSync(f.statePath)
  assert.equal(f.rt.chiefOf(), null)
  assert.equal((await f.call('set-chief', { id: 'b' })).ok, false)
  assert.equal(readFileSync(f.statePath).equals(original), true)
  assert.deepEqual(readdirSync(dirname(f.statePath)).filter(name => name.startsWith('state.json.pre-')), [])
  assert.equal(f.rt.chiefOf(), null)
  assert.equal((await f.call('set_chief', { id: 'a' })).ok, true)
  assert.equal(f.saved().chiefId, 'a')
  assert.deepEqual(f.saved().mainBotIds, ['a'])
})
