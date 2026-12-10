import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fixture, identity, member } from './caller-fixture.js'
import { stateFormatProblem } from '../src/host/store.js'

const principalHeader = roles => ({
  'x-automagik-principal': Buffer.from(JSON.stringify({ ...identity, roles })).toString('base64url'),
})

function multiMainSeed() {
  return team => Object.assign(team, {
    version: 4,
    stateActivations: ['w1-registry-pin-v1'],
    mainBotIds: ['a', 'b'],
    bots: {
      a: { id: 'a', name: 'Alpha', role: 'Lead', sessionId: 'a', createdAt: 1 },
      b: {
        id: 'b', name: 'Beta', role: 'Ops', sessionId: 'b', createdAt: 2,
        roles: [{ id: 'orchestrator', version: '1.0.0', source: 'registry', attachedAt: '2026-11-29T00:00:00Z', grants: [] }],
      },
      c: { id: 'c', name: 'Gamma', role: 'Dev', sessionId: 'c', createdAt: 3 },
    },
    rooms: {},
  })
}

test('chief authority upgrade persists one versioned owner-only notice, strips admin/forged views, and deduplicates across reloads', async t => {
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  const { rt } = f

  const saved = f.saved()
  assert.deepEqual(saved.stateActivations, ['w1-positions-v1', 'w1-registry-pin-v1'])
  assert.equal(saved.migrationNotices.length, 1)
  const [notice] = saved.migrationNotices
  assert.equal(notice.id, 'w1-chief-authority-v1')
  assert.match(notice.reason, /Alpha is now the chief of staff/)
  assert.match(notice.reason, /Former Main Bot \(Beta\) no longer has chief-only powers/)
  assert.match(notice.reason, /Proven unnamed task starts and explicit role grants remain/)
  assert.deepEqual(notice.affected.map(item => item.id), ['a', 'b'])
  assert.deepEqual(notice.action, { kind: 'role-settings', botId: 'b' })

  // Owner view exposes migrationNotices; extensions cannot forge or overwrite it.
  rt.hooks.view(() => ({ migrationNotices: [{ id: 'forged', reason: 'fake', affected: [] }] }))
  rt.hooks.live(() => ({ migrationNotices: [{ id: 'forged-live', reason: 'fake', affected: [] }] }))
  const ownerHeaders = principalHeader(['owner'])
  const ownerWho = await f.call('whoami', {}, { headers: ownerHeaders })
  assert.equal(ownerWho.ok, true)
  const ownerView = await f.call('state', {}, { headers: ownerHeaders, viewer: ownerWho.value.viewer.id })
  assert.equal(ownerView.ok, true)
  assert.equal(ownerView.value.migrationNotices.length, 1)
  assert.equal(ownerView.value.migrationNotices[0].id, 'w1-chief-authority-v1')

  // Workspace admin does NOT see migrationNotices across full state, incremental live polls, or mutation responses.
  const adminHeaders = principalHeader(['admin'])
  const adminWho = await f.call('whoami', {}, { headers: adminHeaders })
  assert.equal(adminWho.ok, true)
  const adminViewer = adminWho.value.viewer.id
  const adminFull = await f.call('state', {}, { headers: adminHeaders, viewer: adminViewer })
  assert.equal(adminFull.ok, true)
  assert.equal(Object.hasOwn(adminFull.value, 'migrationNotices'), false)
  const adminPoll = await f.call('state', { since: adminFull.value.revision, live: 'stale-key' }, { headers: adminHeaders, viewer: adminViewer })
  assert.equal(adminPoll.ok, true)
  assert.equal(Object.hasOwn(adminPoll.value, 'migrationNotices'), false)
  const adminMutation = await f.call('section-order', { ids: [] }, { headers: adminHeaders, viewer: adminViewer })
  assert.equal(adminMutation.ok, true)
  assert.equal(Object.hasOwn(adminMutation.value, 'migrationNotices'), false)

  // Workspace admin cannot transfer chief via set-main either.
  const adminSetMain = await f.call('set-main', { id: 'b', primary: true }, { headers: adminHeaders, viewer: adminViewer })
  assert.equal(adminSetMain.ok, false)
  assert.match(adminSetMain.error.message, /Only the owner can select the chief/)

  // Non-owner members are refused on /api/omni-ui and caller-view omits migrationNotices.
  const memberView = await f.call('state', {}, { headers: principalHeader(['member']) })
  assert.equal(memberView.ok, false)
  assert.equal(memberView.error.code, 'bot/viewer-changed')
  await f.open('c')
  const callerList = f.rt.callerBots(member)
  assert.ok(Array.isArray(callerList) && callerList.length > 0)
  assert.equal(callerList.every(bot => !Object.hasOwn(bot, 'migrationNotices')), true)

  // Unactivated, malformed, or duplicate migrationNotices are rejected by stateFormatProblem.
  assert.match(stateFormatProblem({
    ...saved,
    stateActivations: saved.stateActivations.filter(id => id !== 'w1-positions-v1'),
  }), /inconsistent saved Bot positions/)
  assert.match(stateFormatProblem({
    ...saved,
    migrationNotices: [{ id: '', reason: 'bad', affected: [] }],
  }), /inconsistent saved migration notices/)
  assert.match(stateFormatProblem({
    ...saved,
    migrationNotices: [notice, notice],
  }), /inconsistent saved migration notices/)
  assert.match(stateFormatProblem({
    ...saved,
    migrationNotices: [{ ...notice, affected: [notice.affected[0], notice.affected[0]] }],
  }), /inconsistent saved migration notices/)
  assert.match(stateFormatProblem({
    version: 2,
    migrationNotices: saved.migrationNotices,
  }), /inconsistent saved migration notices/)

  // Repeat refresh on the same home does not duplicate the notice or rewrite state.
  const beforeBytes = readFileSync(f.statePath)
  await rt.refresh()
  assert.equal(f.saved().migrationNotices.length, 1)
  assert.equal(readFileSync(f.statePath).equals(beforeBytes), true)
})

test('the owner dismisses the chief authority notice for good; admins and members cannot', async t => {
  const id = 'w1-chief-authority-v1'
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  assert.deepEqual(f.saved().migrationNotices.map(notice => notice.id), [id])
  const before = readFileSync(f.statePath)

  const adminHeaders = principalHeader(['admin'])
  const adminWho = await f.call('whoami', {}, { headers: adminHeaders })
  assert.equal(adminWho.ok, true)
  const admin = await f.call('dismiss-migration-notice', { id }, { headers: adminHeaders, viewer: adminWho.value.viewer.id })
  assert.equal(admin.ok, false)
  assert.match(admin.error.message, /Only the owner/)
  const member = await f.call('dismiss-migration-notice', { id }, { headers: principalHeader(['member']) })
  assert.equal(member.ok, false)
  assert.equal(readFileSync(f.statePath).equals(before), true)

  const unknown = await f.call('dismiss-migration-notice', { id: 'no-such-notice' })
  assert.equal(unknown.ok, true)
  assert.deepEqual(unknown.value.migrationNotices.map(notice => notice.id), [id])
  assert.equal(readFileSync(f.statePath).equals(before), true)

  const dismissed = await f.call('dismiss-migration-notice', { id })
  assert.equal(dismissed.ok, true)
  assert.deepEqual(dismissed.value.migrationNotices, [])
  const saved = f.saved()
  assert.equal(Object.hasOwn(saved, 'migrationNotices'), true)
  assert.deepEqual(saved.migrationNotices, [])
  const afterDismiss = readFileSync(f.statePath)

  const ownerHeaders = principalHeader(['owner'])
  const ownerWho = await f.call('whoami', {}, { headers: ownerHeaders })
  assert.equal(ownerWho.ok, true)
  const repeated = await f.call('dismiss-migration-notice', { id }, { headers: ownerHeaders, viewer: ownerWho.value.viewer.id })
  assert.equal(repeated.ok, true)
  assert.deepEqual(repeated.value.migrationNotices, [])
  assert.equal(readFileSync(f.statePath).equals(afterDismiss), true)

  await f.edit(() => {})
  await f.rt.refresh()
  await f.rt.committedUpdate()
  const reloaded = f.saved()
  assert.equal(Object.hasOwn(reloaded, 'migrationNotices'), true)
  assert.deepEqual(reloaded.migrationNotices, [])
  const view = await f.call('state', {})
  assert.equal(view.ok, true)
  assert.deepEqual(view.value.migrationNotices, [])

  const f2 = fixture(t, { seed: multiMainSeed() })
  await f2.start()
  assert.deepEqual(f2.saved().migrationNotices.map(notice => notice.id), [id])
  const dismiss = f2.rt.dismissMigrationNotice(id)
  const copySave = f2.rt.saveCopy(copy => { copy.prefs = { ...copy.prefs, theme: 'dark' } })
  await Promise.all([dismiss, copySave])
  const afterCopy = f2.saved()
  assert.deepEqual(afterCopy.migrationNotices, [])
  assert.equal(afterCopy.prefs.theme, 'dark')
})

test('upgrading from a Group 2 state includes live secondary Mains, falls back on blank names, defers during held trials, and survives concurrent saveCopy', async t => {
  const seed = team => Object.assign(team, {
    version: 4,
    stateActivations: ['w1-positions-v1'],
    positions: 1,
    chiefId: 'a',
    // Live secondary Main 'c' added on Group 2 outside original positionsFrom.mainBotIds.
    mainBotIds: ['a', 'b', 'c'],
    legacyTaskStart: ['b'],
    positionsFrom: { mainBotIds: ['a', 'b'], kinds: { a: null, b: null }, omni: { linked: false, operators: [] } },
    teams: {},
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: '   ', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Gamma', sessionId: 'c', createdAt: 3 },
    },
  })
  const f = fixture(t, { seed })
  let proof = 'held'
  f.rt.stateWriteProof = () => proof
  await f.start()
  assert.equal(Object.hasOwn(f.saved(), 'migrationNotices'), false)

  proof = 'steady'
  // Race a concurrent permission-style saveCopy queued while committedUpdate's notice write is in flight.
  const update = f.rt.committedUpdate()
  await new Promise(resolve => setImmediate(resolve))
  const copySave = f.rt.saveCopy(copy => { copy.prefs = { ...copy.prefs, theme: 'dark' } })
  await Promise.all([update, copySave])
  const saved = f.saved()
  assert.deepEqual(saved.stateActivations, ['w1-positions-v1'])
  assert.equal(saved.migrationNotices.length, 1)
  assert.equal(saved.prefs.theme, 'dark')
  const [notice] = saved.migrationNotices
  assert.deepEqual(notice.affected.map(item => [item.id, item.name]), [['a', 'Alpha'], ['b', 'b'], ['c', 'Gamma']])
  assert.match(notice.reason, /Former Main Bots \(b, Gamma\) no longer have chief-only powers/)
  assert.ok(notice.affected[1].capabilities.includes('Proven unnamed task start remains'))
})

test('chief recovery defers the notice during a held trial and persists it once committed', async t => {
  const seed = team => Object.assign(team, {
    version: 4,
    stateActivations: ['w1-positions-v1'],
    positions: 1,
    // Mismatched chiefId vs mirror head forces chief recovery.
    chiefId: 'a',
    mainBotIds: ['b', 'a'],
    legacyTaskStart: ['b'],
    positionsFrom: { mainBotIds: ['a', 'b'], kinds: { a: null, b: null }, omni: { linked: false, operators: [] } },
    teams: {},
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Beta', sessionId: 'b', createdAt: 2 },
    },
  })
  const f = fixture(t, { seed })
  let proof = 'held'
  f.rt.stateWriteProof = () => proof
  await f.start()
  assert.equal(f.rt.chiefRecovery(), true)

  // Recovery while trial is held reconciles chief without publishing the notice yet.
  await f.rt.setChief('a')
  assert.equal(f.rt.chiefOf(), 'a')
  assert.equal(Object.hasOwn(f.saved(), 'migrationNotices'), false)

  // Once the trial commits, committedUpdate persists the notice once.
  proof = 'steady'
  await f.rt.committedUpdate()
  const saved = f.saved()
  assert.equal(saved.migrationNotices.length, 1)
  assert.equal(saved.migrationNotices[0].id, 'w1-chief-authority-v1')
  assert.deepEqual(saved.migrationNotices[0].affected.map(item => item.id), ['a', 'b'])
})

test('set-chief during a held trial on a Group 2 multi-Main team preserves the pending upgrade notice until commit', async t => {
  const seed = team => Object.assign(team, {
    version: 4,
    stateActivations: ['w1-positions-v1'],
    positions: 1,
    chiefId: 'a',
    mainBotIds: ['a', 'b'],
    legacyTaskStart: ['b'],
    positionsFrom: { mainBotIds: ['a', 'b'], kinds: { a: null, b: null }, omni: { linked: false, operators: [] } },
    teams: {},
    bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Beta', sessionId: 'b', createdAt: 2 },
    },
  })
  const f = fixture(t, { seed })
  let proof = 'held'
  f.rt.stateWriteProof = () => proof
  await f.start()
  assert.equal(Object.hasOwn(f.saved(), 'migrationNotices'), false)

  // Owner hands chief to b while trial is held: must NOT suppress the pending upgrade notice.
  await f.rt.setChief('b')
  assert.equal(Object.hasOwn(f.saved(), 'migrationNotices'), false)

  proof = 'steady'
  await f.rt.committedUpdate()
  const saved = f.saved()
  assert.equal(saved.migrationNotices.length, 1)
  assert.equal(saved.migrationNotices[0].id, 'w1-chief-authority-v1')
  assert.deepEqual(saved.migrationNotices[0].affected.map(item => item.id), ['b', 'a'])
})

test('single-Main teams stay notice-free across later set-chief handoffs and concurrent saveCopy preserves new chief', async t => {
  const f = fixture(t)
  await f.start()
  const saved = f.saved()
  assert.deepEqual(saved.migrationNotices, [])
  const ownerView = await f.call('state', {})
  assert.deepEqual(ownerView.value.migrationNotices, [])

  // Ordinary chief handoff + refresh must never fabricate an upgrade notice,
  // and a queued permission saveCopy must never restore the former chief on disk.
  const handoff = f.rt.setMain('b', true, { primary: true })
  await Promise.resolve()
  await Promise.resolve()
  const queuedCopy = f.rt.saveCopy(copy => { copy.prefs = { ...copy.prefs, theme: 'light' } })
  await Promise.all([handoff, queuedCopy])
  await f.rt.refresh()
  const after = f.saved()
  assert.equal(after.chiefId, 'b')
  assert.equal(after.mainBotIds[0], 'b')
  assert.deepEqual(after.migrationNotices, [])
  assert.equal(after.prefs.theme, 'light')
})

test('retirement visibility follows unfinished turns and only the owner can dismiss its notice', async t => {
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  const id = 'hermes-remote-retirement'
  const state = async body => (await f.call('state', body)).value
  const first = await state({})
  assert.deepEqual(first.remoteHermes, { shown: false })
  const cursor = view => ({ since: view.revision, live: view.liveKey })
  f.rt.state.hermesSessions = { s: { pendingSubmit: { id: 'turn' } } }
  const pending = await state(cursor(first))
  assert.deepEqual(pending.remoteHermes, { shown: true })
  f.rt.state.hermesSessions = {}
  const finished = await state(cursor(pending))
  assert.deepEqual(finished.remoteHermes, { shown: false })

  f.rt.state.prefs.hermesRemote = { profile: 'fixture' }
  await f.rt.save({ required: true })
  const advertised = await state({})
  assert.ok(advertised.migrationNotices.some(notice => notice.id === id))
  const headers = principalHeader(['admin'])
  const admin = { headers, viewer: (await f.call('whoami', {}, { headers })).value.viewer.id }
  const adminView = (await f.call('state', {}, admin)).value
  assert.deepEqual(adminView.remoteHermes, { shown: true })
  assert.equal(Object.hasOwn(adminView, 'migrationNotices'), false)
  assert.match((await f.call('dismiss-migration-notice', { id }, admin)).error.message, /Only the owner/)
  assert.equal((await f.call('dismiss-migration-notice', { id })).ok, true)
  assert.equal(f.saved().prefs.hermesRemoteNotice.dismissed, true)
  const dismissed = await state({})
  assert.deepEqual(dismissed.remoteHermes, { shown: true })
  assert.ok(!dismissed.migrationNotices.some(notice => notice.id === id))
  assert.ok(dismissed.migrationNotices.some(notice => notice.id !== id))
})
