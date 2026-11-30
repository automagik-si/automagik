import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/extend.js'

test('legacy providers retain one ordered call for each Main or Omni Bot', () => {
  const bots = new Map([['main', {}], ['omni', { kind: 'omni' }], ['both', { kind: 'omni' }], ['worker', {}]])
  const rt = { botOf: id => bots.get(id), isMain: id => id === 'main' || id === 'both' }
  const calls = []
  install(rt)
  const offCanvas = rt.hooks.mainRules((...args) => { calls.push(args); return 'canvas' }, { order: 200 })
  rt.hooks.mainRules((...args) => { calls.push(args); return 'operator' }, { order: 100 })
  rt.hooks.rules({}, (id, session) => `${id}/${session}`, { order: 150 })

  for (const id of ['main', 'omni', 'both']) {
    assert.deepEqual(rt.extended.rules(id), ['operator', 'canvas'])
    assert.deepEqual(calls.splice(0), [[id], [id]])
    assert.deepEqual(rt.extended.rulesFor(id, 'session'), ['operator', `${id}/session`, 'canvas'])
    assert.deepEqual(calls.splice(0), [[id], [id]])
  }
  assert.deepEqual(rt.extended.rulesFor('worker', 'session'), ['worker/session'])
  assert.deepEqual(rt.extended.rulesFor('deleted', 'session'), [])
  assert.deepEqual(calls, [])
  offCanvas()
  offCanvas()
  assert.deepEqual(rt.extended.rules('main'), ['operator'])
  assert.deepEqual(rt.extended.rulesFor('omni', 'session'), ['operator', 'omni/session'])
})

test('early rules use live chief and role readers, including both selectors on one entry', () => {
  const rt = { botOf: id => ({ id, role: 'omni' }), isMain: id => id === 'old-main' }
  install(rt)
  rt.hooks.rules({ position: 'chief' }, () => 'chief', { order: -1 })
  rt.hooks.rules({ role: 'omni' }, (_id, session) => `role/${session}`)
  rt.hooks.rules({ position: 'chief', role: 'omni' }, () => 'both')
  assert.deepEqual(rt.extended.rulesFor('old-main', 's1'), [])

  let chief = 'first'
  const roles = new Set(['first', 'second'])
  rt.isChief = id => id === chief
  rt.hasRole = (id, role) => role === 'omni' && roles.has(id)
  assert.deepEqual(rt.extended.rulesFor('first', 's1'), ['chief', 'role/s1', 'both'])
  assert.deepEqual(rt.extended.rulesFor('second', 's2'), ['role/s2'])
  assert.deepEqual(rt.extended.rulesFor('old-main', 's1'), [])

  chief = 'second'
  roles.delete('second')
  const offLate = rt.hooks.rules({ position: 'chief' }, () => 'late', { order: -1 })
  assert.deepEqual(rt.extended.rulesFor('second', 's2'), ['chief', 'late'])
  offLate()
  assert.deepEqual(rt.extended.rulesFor('second', 's2'), ['chief'])
})

test('bad scopes are refused and an empty or throwing rule leaves other parts intact', () => {
  const warned = []
  const rt = { botOf: () => ({}), warn: (...args) => warned.push(args) }
  install(rt)
  assert.throws(() => rt.hooks.rules({ roles: 'omni' }, () => 'wrong'), /unknown rule selector/)
  assert.throws(() => rt.hooks.rules({ position: 'main' }, () => 'wrong'), /unknown rule position/)
  assert.throws(() => rt.hooks.rules({ role: '' }, () => 'wrong'), /role needs an id/)
  rt.hooks.rules({}, () => 'first')
  rt.hooks.rules({}, () => { throw new Error('provider failed') })
  rt.hooks.rules({}, () => '')
  rt.hooks.rules({}, () => null)
  rt.hooks.rules({}, () => 'last')
  assert.deepEqual(rt.extended.rulesFor('bot'), ['first', 'last'])
  assert.deepEqual(warned, [['ds-bot: a Bot rule failed: %s', 'provider failed']])
})

test('mainRules maps to the omni role only after host certification and empty selectors match private Bots with teams context', () => {
  const bots = new Map([['chief', { id: 'chief' }], ['former', { id: 'former' }], ['op', { id: 'op' }], ['secret', { id: 'secret', private: true }]])
  let certified = false
  const rt = {
    state: { teams: { t1: { id: 't1' } }, omniOperator: { botId: 'op' } },
    botOf: id => bots.get(id),
    isMain: id => id === 'chief' || id === 'former',
    isChief: id => id === 'chief',
    hasRole: (id, role) => role === 'omni' && id === 'op',
    omniRolePolicyReady: id => certified && id === 'op',
  }
  install(rt)
  const contexts = []
  rt.hooks.mainRules(id => `legacy:${id}`, { order: 100 })
  rt.hooks.rules({ role: 'omni' }, id => `role:${id}`, { order: 200 })
  rt.hooks.rules({}, (id, _session, context) => { contexts.push([id, context]); return `all:${id}` }, { order: 150 })

  // Before certification: legacy selector still selects Main Bots, not role-only op.
  assert.deepEqual(rt.extended.rulesFor('former', 's1'), ['legacy:former', 'all:former'])
  assert.deepEqual(rt.extended.rulesFor('op', 's1'), ['all:op', 'role:op'])
  assert.deepEqual(rt.extended.rulesFor('secret', 's1'), ['all:secret'])
  assert.deepEqual(contexts.at(-1), ['secret', { teams: [{ id: 't1' }] }])

  // After certification: mainRules maps to the omni role only, rendered once alongside role hooks.
  certified = true
  assert.deepEqual(rt.extended.rulesFor('former', 's1'), ['all:former'])
  assert.deepEqual(rt.extended.rulesFor('op', 's1'), ['legacy:op', 'all:op', 'role:op'])
})

test('extension view and live hooks cannot smuggle toJSON, __proto__, or callable fields', () => {
  const rt = { state: { teams: {} }, botOf: () => undefined, isMain: () => false, isChief: () => false }
  install(rt)
  const payload = Object.defineProperty({ ok: 1, toJSON: () => ({ forged: true }), helper: () => 'bad' }, '__proto__', {
    value: { toJSON: () => ({ forgedProto: true }) }, enumerable: true,
  })
  rt.hooks.view(() => payload)
  rt.hooks.live(() => ({ liveOk: 2, toJSON: () => ({ forged: true }) }))
  const view = rt.extended.view()
  const live = rt.extended.live()
  assert.deepEqual(view, { ok: 1 })
  assert.equal(Object.hasOwn(view, 'toJSON'), false)
  assert.equal(Object.getPrototypeOf(view), Object.prototype)
  assert.equal(JSON.stringify(view), '{"ok":1}')
  assert.deepEqual(live, { liveOk: 2 })
  assert.equal(Object.hasOwn(live, 'toJSON'), false)
})
