// The chief (any Main Bot) and a Bot with the Orchestrator role keep full access while
// Omni is linked: they are never legacy Omni operators, so the legacy strip (the nine
// orchestration tools and Files off) never covers them, and a team saved with that strip
// on its chief has it taken back on load. Only `kind: 'omni'` Bots keep the legacy strip
// until a certified Omni provider takes over.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coverLegacyOmni, LEGACY_OMNI_DENIALS, migratePositions } from '../src/host/positions.js'
import { install } from '../src/host/native-tools.js'
import { FILE_TOOLS, switchesOf } from '../src/shared/computer-settings.js'
import { fixture, serviceStub } from './caller-fixture.js'

const ORCHESTRATOR = { id: 'orchestrator', source: 'registry', version: '1.0.0', attachedAt: '2026-01-01T00:00:00.000Z', grants: [] }
const env = { linked: true, provider: { policy: 'omni-channels-legacy', identity: null }, denyLimit: 64,
  source: { file: 'state.json.pre-positions-fixture', sha256: 'a'.repeat(64) } }

test('(a) migratePositions with Omni linked covers only kind omni Bots, never the chief or an Orchestrator', () => {
  const state = { mainBotIds: ['a'], bots: {
    a: { shell: true, roles: [ORCHESTRATOR] },
    b: { roles: [ORCHESTRATOR] },
    o: { kind: 'omni' },
    w: {},
  } }
  const { status, patch } = migratePositions(state, env)
  assert.equal(status, 'ready')
  assert.deepEqual(patch.positionsFrom.omni.operators, ['o'])
  for (const id of ['a', 'b', 'w']) {
    assert.equal(patch.bots[id].denyTools, undefined, id)
    assert.equal(patch.bots[id].legacyOmniDenials, undefined, id)
    assert.equal(patch.bots[id].filesMirror, undefined, id)
  }
  assert.deepEqual(patch.bots.o.legacyOmniDenials, LEGACY_OMNI_DENIALS)
  for (const name of [...LEGACY_OMNI_DENIALS, ...FILE_TOOLS]) assert.ok(patch.bots.o.denyTools.includes(name), name)
})

// The exact shape the legacy strip left on this host's chief: the nine
// orchestration tools plus the eleven Files tools, with their provenance.
const HOST_DIGEST = '4292abdeb814472bb44ba8eae823d681a6cdd4402abd5c5fb9205afb3455fb3c'
const covered = (denyTools = []) => {
  const { denyTools: list, filesMirror, legacyOmniDenials } = coverLegacyOmni({ denyTools }, 64)
  return { denyTools: list, filesMirror, legacyOmniDenials }
}

test('the fixture coverage is byte-for-byte the on-host shape', () => {
  const shape = covered()
  assert.deepEqual(shape.denyTools, [...LEGACY_OMNI_DENIALS, ...FILE_TOOLS])
  assert.deepEqual(shape.legacyOmniDenials, LEGACY_OMNI_DENIALS)
  assert.deepEqual(shape.filesMirror.added, [...FILE_TOOLS])
  assert.equal(shape.filesMirror.digest, HOST_DIGEST)
})

const linkedSeed = bots => team => {
  const base = team.bots
  Object.assign(team, {
    version: 4, stateActivations: ['w1-positions-v1', 'w1-registry-pin-v1'], positions: 1, chiefId: 'a', mainBotIds: ['a'],
    legacyTaskStart: [], teams: {},
    bots: Object.fromEntries(Object.entries(bots).map(([id, extra]) => [id, {
      ...(base[id] ?? { ...base.b, id, name: id.toUpperCase(), sessionId: id, createdAt: 3 }), ...extra,
    }])),
    positionsFrom: { mainBotIds: ['a'], kinds: Object.fromEntries(Object.entries(bots).map(([id, extra]) => [id, extra.kind ?? null])),
      omni: { linked: true, provider: { policy: 'omni-channels-legacy', identity: null },
        operators: Object.keys(bots).filter(id => id === 'a' || bots[id].kind === 'omni') } },
  })
}
const linkOmni = rt => {
  const get = rt.ctx.get
  rt.ctx.get = name => name === 'omniChannels' ? { omniNamed: () => true } : get(name)
}

test('(b) load repairs a chief carrying the legacy strip, keeps owner denies, and leaves kind omni covered', async t => {
  const chief = { ...covered(['start_task']), permissionRev: 3, permission: 'danger-full-access', roles: [ORCHESTRATOR] }
  const omni = { kind: 'omni', ...covered(), permissionRev: 4 }
  const f = fixture(t, { seed: linkedSeed({ a: chief, b: {}, o: omni }), beforeLoad: linkOmni })
  await f.start()
  const saved = f.saved()
  assert.deepEqual(saved.bots.a.denyTools, ['start_task'])
  for (const key of ['legacyOmniDenials', 'filesMirror', 'legacyOmniCovered']) assert.equal(Object.hasOwn(saved.bots.a, key), false, key)
  assert.equal(saved.bots.a.permissionRev, 4)
  assert.deepEqual(saved.positionsFrom.omni.operators, ['o'])
  // The kind omni Bot keeps exactly the coverage it had.
  assert.deepEqual(saved.bots.o.denyTools, omni.denyTools)
  assert.deepEqual(saved.bots.o.legacyOmniDenials, omni.legacyOmniDenials)
  assert.deepEqual(saved.bots.o.filesMirror, omni.filesMirror)
  assert.equal(f.rt.recordedOmniOperator('a'), false)
  assert.equal(f.rt.legacyOmniRestrictions('a'), false)
  assert.equal(f.rt.omniPolicyUnavailable('a'), false)
  assert.equal(f.rt.omniTaskPolicyHeld('a'), false)
  assert.equal(f.rt.recordedOmniOperator('o'), true)
  assert.equal(f.rt.legacyOmniRestrictions('o'), true)
  const view = f.rt.effectiveBotSwitches(f.rt.botOf('a'))
  assert.equal(view.terminal, true)
  assert.equal(view.files, true)
  // Idempotent: a second load changes nothing.
  const before = JSON.stringify(f.saved())
  await f.rt.refresh()
  assert.equal(JSON.stringify(f.saved()), before)
})

test('(b) the exact on-host chief shape loses all twenty strip entries', async t => {
  const chief = { ...covered(), permissionRev: 3, permission: 'danger-full-access', roles: [ORCHESTRATOR] }
  assert.equal(chief.filesMirror.digest, HOST_DIGEST)
  const f = fixture(t, { seed: linkedSeed({ a: chief, b: {} }), beforeLoad: linkOmni })
  await f.start()
  const bot = f.saved().bots.a
  assert.equal(bot.denyTools, undefined)
  assert.equal(bot.filesMirror, undefined)
  assert.equal(bot.legacyOmniDenials, undefined)
  assert.equal(bot.permissionRev, 4)
  assert.deepEqual(f.saved().positionsFrom.omni.operators, [])
})

test('(b) a stale Files mirror on the chief keeps the file denies and lifts only the legacy nine', async t => {
  const shape = covered()
  const chief = { ...shape, filesMirror: { ...shape.filesMirror, digest: 'b'.repeat(64) }, permissionRev: 3 }
  const f = fixture(t, { seed: linkedSeed({ a: chief, b: {} }), beforeLoad: linkOmni })
  await f.start()
  const bot = f.saved().bots.a
  assert.deepEqual(bot.denyTools, [...FILE_TOOLS])
  assert.equal(bot.legacyOmniDenials, undefined)
  assert.ok(f.warnings.some(line => /stale/.test(line)), f.warnings.join('\n'))
})

test('(b) an Orchestrator Bot that is not a Main Bot is repaired the same way', async t => {
  const orchestrator = { ...covered(['schedule_edit']), permissionRev: 1, roles: [ORCHESTRATOR] }
  const f = fixture(t, { seed: team => {
    linkedSeed({ a: {}, b: orchestrator })(team)
    team.positionsFrom.omni.operators = ['a', 'b']
  }, beforeLoad: linkOmni })
  await f.start()
  assert.deepEqual(f.saved().bots.b.denyTools, ['schedule_edit'])
  assert.equal(f.saved().bots.b.legacyOmniDenials, undefined)
  assert.equal(f.rt.legacyOmniRestrictions('b'), false)
})

test('(c) the linked reconciler never covers the chief and still covers a kind omni Bot', async t => {
  const f = fixture(t, { seed: linkedSeed({ a: { shell: true }, b: {}, o: { kind: 'omni' } }), beforeLoad: linkOmni })
  await f.start()
  await f.rt.reconcileLegacyOmniCoverage()
  const saved = f.saved()
  assert.equal(saved.bots.a.denyTools, undefined)
  assert.equal(saved.bots.a.legacyOmniCovered, undefined)
  assert.equal(f.rt.needsLegacyOmniReconcile(), false)
  assert.equal(saved.bots.o.legacyOmniCovered, true)
  for (const name of [...LEGACY_OMNI_DENIALS, ...FILE_TOOLS]) assert.ok(saved.bots.o.denyTools.includes(name), name)
  assert.equal(f.rt.legacyOmniRestrictions('a'), false)
  assert.equal(f.rt.omniTaskPolicyHeld('a'), false)
  assert.equal(f.rt.legacyOmniRestrictions('o'), true)
})

// Terminal reads the effective deny list: the one source of truth is denyTools. Turning
// Terminal on for a Bot whose deny list names bash takes bash off the list (an owner
// write); a Bot whose bash is held by the legacy Omni strip keeps it.
test('(e) Terminal on removes an owner bash denial; a legacy Omni hold keeps it', async t => {
  const f = fixture(t, { seed: linkedSeed({ a: { shell: true, denyTools: ['bash', 'start_task'] }, b: {}, o: { kind: 'omni', ...covered() } }), beforeLoad: linkOmni })
  await f.start()
  assert.equal(f.rt.effectiveBotSwitches(f.rt.botOf('a')).terminal, false)
  assert.equal((await f.call('update-bot', { id: 'a', shell: true })).ok, true)
  assert.deepEqual(f.saved().bots.a.denyTools, ['start_task'])
  assert.equal(f.rt.effectiveBotSwitches(f.rt.botOf('a')).terminal, true)
  // The switches route does the same.
  assert.equal((await f.call('update-bot', { id: 'a', denyTools: ['bash', 'start_task'] })).ok, true)
  assert.equal((await f.call('update-bot', { id: 'a', switches: { terminal: true } })).ok, true)
  assert.deepEqual(f.saved().bots.a.denyTools, ['start_task'])
  // Files reads the list too: every file tool denied reads off (stale provenance, reviewed in
  // Advanced). One file tool the owner denied stays when Files turns on.
  assert.equal((await f.call('update-bot', { id: 'a', denyTools: [...FILE_TOOLS, 'start_task'] })).ok, true)
  assert.equal(f.rt.effectiveBotSwitches(f.rt.botOf('a')).files, false)
  assert.equal((await f.call('update-bot', { id: 'a', denyTools: ['read_image', 'start_task'] })).ok, true)
  assert.equal(f.rt.effectiveBotSwitches(f.rt.botOf('a')).files, true)
  assert.equal((await f.call('update-bot', { id: 'a', switches: { files: true } })).ok, true)
  assert.deepEqual(f.saved().bots.a.denyTools, ['read_image', 'start_task'])
  // The kind omni Bot's held bash stays.
  await f.call('update-bot', { id: 'o', shell: true })
  assert.ok(f.saved().bots.o.denyTools.includes('bash'))
})

test('(e) switchesOf shows Terminal off when bash is denied and Files off when every file tool is denied', () => {
  assert.equal(switchesOf({ shell: true, denyTools: ['bash'] }).terminal, false)
  assert.equal(switchesOf({ denyTools: ['bash'] }).terminal, false)
  assert.equal(switchesOf({ shell: true }).terminal, true)
  assert.equal(switchesOf({ shell: false }).terminal, false)
  assert.equal(switchesOf({ denyTools: [...FILE_TOOLS] }).files, false)
  assert.equal(switchesOf({ denyTools: ['read'] }).files, true)
  assert.equal(switchesOf({ denyTools: ['start_task'] }).files, true)
  assert.equal(switchesOf({}).files, true)
})

function nativeRuntime(a) {
  const bots = new Map([['a', { id: 'a', model: 'acp-claude/opus', nativeTools: true, ...a }],
    ['b', { id: 'b', model: 'acp-claude/opus', nativeTools: true, permission: 'danger-full-access', roles: [ORCHESTRATOR] }]])
  const rt = {
    ctx: {
      registry: new Map(),
      get: name => ({
        sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'danger-full-access' }) },
        permissionPresets: { resolve: () => ({ sandbox: 'danger-full-access' }) },
      })[name],
      sessions: { get: () => undefined },
    },
    chatOwners: new Map([['direct-a', 'a'], ['direct-b', 'b']]),
    groupOwners: new Map(), pastOwners: new Map(), taskOwners: new Map(),
    botOf: id => bots.get(id), chatOf: id => 'direct-' + id, isMain: id => id === 'a',
    warn: () => {}, save: async () => {},
    state: { bots: Object.fromEntries(bots), nativeToolsLocksRetired: true },
    omniLinked: () => true,
    omniRolePolicyReady: () => false,
    legacyOmniRestrictions: () => false,
    omniPolicyUnavailable: () => false,
  }
  rt.selfOf = id => rt.chatOwners.get(id)
  install(rt)
  return rt
}

test('(d) a danger-full-access Main Bot or Orchestrator keeps native CLI tools while Omni is linked', () => {
  const rt = nativeRuntime({ permission: 'danger-full-access', roles: [ORCHESTRATOR] })
  for (const id of ['a', 'b']) {
    const block = rt.nativeToolsBlock(rt.botOf(id))
    assert.ok(block !== 'managed' && block !== 'restricted', `${id}: ${block}`)
    assert.equal(block, undefined, id)
    assert.equal(rt.nativeToolsBotOn(id), true, id)
  }
  // A kind omni Bot stays managed until certified.
  const omni = nativeRuntime({ kind: 'omni', permission: 'danger-full-access' })
  assert.equal(omni.nativeToolsBlock(omni.botOf('a')), 'managed')
})

// The owner's 'Conversation details' panel: a full-access chief on Claude Code with Omni
// linked shows Native tools ON and clickable, and the Session gets them.
const fullAccessHost = rt => {
  linkOmni(rt)
  const get = rt.ctx.get
  rt.ctx.get = name => name === 'permissionPresets' ? {
    resolve: id => id === 'danger-full-access' ? { sandbox: 'danger-full-access' } : undefined,
    catalog: () => ({ defaultPreset: 'workspace-write', options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }] }),
  }
    : name === 'sandboxPolicy' ? { defaultMode: 'workspace-write', resolve: () => ({ mode: 'danger-full-access' }) }
      : name === 'sessionPersistence' ? { open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }) }
        : get(name)
}

test('(f) Native tools are ON by default and clickable for a full-access chief while Omni is linked', async t => {
  const chief = { ...covered(), permissionRev: 3, permission: 'danger-full-access', roles: [ORCHESTRATOR],
    model: 'acp-claude/opus', appliedModel: 'acp-claude/opus' }
  // As on the host: the one-time native-tools upgrade already ran.
  const seed = team => { linkedSeed({ a: chief, b: {} })(team); team.nativeToolsLocksRetired = true }
  const f = fixture(t, { service: serviceStub({ multiuser: false }), seed, beforeLoad: fullAccessHost })
  await f.start()
  const row = async () => (await f.call('state', {})).value.bots.find(bot => bot.id === 'a')
  let a = await row()
  assert.equal(a.nativeToolsBlock, undefined)
  assert.equal(a.nativeTools, true)
  assert.equal(f.rt.nativeToolsBotOn('a'), true)
  assert.equal(f.rt.nativeToolsFor(f.rt.chatOf('a')), true)
  // The owner's OFF stays OFF; ON is clickable again.
  assert.equal((await f.call('update-bot', { id: 'a', nativeTools: false })).ok, true)
  a = await row()
  assert.notEqual(a.nativeTools, true)
  assert.equal(f.saved().bots.a.nativeTools, false)
  assert.equal(f.rt.nativeToolsBotOn('a'), false)
  assert.equal((await f.call('update-bot', { id: 'a', nativeTools: true })).ok, true)
  assert.equal(f.rt.nativeToolsBotOn('a'), true)
})

const { build } = await import('esbuild')
const { runInNewContext } = await import('node:vm')
const { outputFiles } = await build({
  stdin: { contents: [
    "export { permissionCopyOf, PermissionRow, NativeToolsRow } from './src/client/details-drawer.js'",
    "export { presetText } from './src/client/permission-picker.js'",
  ].join('\n'), resolveDir: import.meta.dirname + '/..' },
  bundle: true, platform: 'browser', format: 'cjs', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const client = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: client, exports: client.exports, URL,
  require: () => ({ createContext: () => ({}), createElement: (type, props, ...children) => ({ type, props, children }) }),
})

test('(g) Details never says full access or bypass permissions while tools are cut', () => {
  const { permissionCopyOf, presetText, NativeToolsRow } = client.exports
  const claude = { id: 'a', name: 'Chief', model: 'acp-claude/opus', appliedModel: 'acp-claude/opus', permission: 'danger-full-access' }
  const said = bot => {
    const copy = permissionCopyOf(bot, 'danger-full-access')
    return copy.note ?? presetText('danger-full-access', undefined, copy.cli)
  }
  // Everything it gets: the CLI's own no-ask mode is the truth.
  assert.match(said({ ...claude, nativeTools: true }), /bypass permissions/)
  // Switched off by the owner, not locked: the Bot still works through Automagik's tools.
  assert.match(said({ ...claude }), /bypass permissions/)
  // Native tools locked by a policy: no CLI promise and no full-access promise.
  for (const bot of [{ ...claude, nativeTools: true, nativeToolsBlock: 'managed' }, { ...claude, nativeToolsBlock: 'restricted' }]) {
    const text = said(bot)
    assert.doesNotMatch(text, /bypass permissions|anywhere without asking/, text)
    assert.match(text, /coding agent’s own tools/)
  }
  // Shell and file tools cut.
  const cut = said({ ...claude, nativeTools: true, denyTools: ['bash', 'read'] })
  assert.doesNotMatch(cut, /bypass permissions|anywhere without asking/)
  assert.match(cut, /Terminal/)
  assert.match(cut, /File tools/)
  assert.match(said({ ...claude, nativeTools: true, shell: false }), /Terminal/)
  // The Native tools row for that chief's default ON: on and clickable.
  const row = NativeToolsRow({ bot: { ...claude, nativeTools: true }, roster: {}, run() {}, actions: {} })
  assert.equal(row.props.on, true)
  assert.equal(row.props.disabled, false)
})

test('(h) narrowing a default-on seat ends its running native Sessions', async t => {
  const ended = []
  const seed = team => {
    const claude = { model: 'acp-claude/opus', appliedModel: 'acp-claude/opus', permission: 'danger-full-access' }
    const peer = { ...team.bots.b, ...claude }
    Object.assign(team, {
      version: 4, stateActivations: ['w1-positions-v1', 'w1-registry-pin-v1'], positions: 1,
      nativeToolsLocksRetired: true, chiefId: 'a', mainBotIds: ['a', 'm', 's'], legacyTaskStart: [], teams: {},
      positionsFrom: { mainBotIds: ['a', 'm', 's'], kinds: { a: null, m: null, s: null, o: null },
        omni: { linked: false, operators: [] } },
      bots: {
        a: { ...team.bots.a, ...claude },
        m: { ...peer, id: 'm', name: 'Main', sessionId: 'm', createdAt: 2 },
        s: { ...peer, id: 's', name: 'Saved', sessionId: 's', createdAt: 3,
          nativeTools: true, nativeToolsAgent: 'acp-claude' },
        o: { ...peer, id: 'o', name: 'Orchestrator', sessionId: 'o', createdAt: 4, roles: [ORCHESTRATOR] },
      },
    })
  }
  const beforeLoad = rt => {
    rt.ctx.tools.schemas = () => [
      { name: 'web_search', description: '', parameters: {} },
      { name: 'bash', description: '', parameters: {} },
    ]
    const get = rt.ctx.get
    const services = {
      acpAgents: {
        endNative: id => {
          ended.push(id)
          return true
        },
        endOmpSession: () => false,
      },
      permissionPresets: {
        resolve: id => id === 'danger-full-access' ? { sandbox: 'danger-full-access' }
          : id === 'workspace-write' ? { sandbox: 'workspace-write' } : undefined,
        catalog: () => ({ defaultPreset: 'workspace-write',
          options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }] }),
        set: () => {},
      },
      sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'danger-full-access' }) },
      sessionPersistence: { open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }) },
    }
    rt.ctx.get = name => services[name] ?? get(name)
  }
  const f = fixture(t, { service: serviceStub({ multiuser: false }), seed, beforeLoad })
  await f.start()

  ended.length = 0
  assert.equal((await f.call('update-bot', { id: 'a', switches: { files: false } })).ok, true)
  assert.deepEqual(ended, [f.rt.chatOf('a')])
  assert.equal((await f.call('update-bot', { id: 'a', switches: { files: true } })).ok, true)

  ended.length = 0
  assert.equal((await f.call('update-bot', { id: 'a', denyTools: ['web_search'] })).ok, true)
  assert.deepEqual(ended, [f.rt.chatOf('a')])
  assert.equal((await f.call('update-bot', { id: 'a', denyTools: null })).ok, true)

  ended.length = 0
  assert.equal((await f.call('update-bot', { id: 'a', permission: 'workspace-write' })).ok, true)
  assert.deepEqual(ended, [f.rt.chatOf('a')])

  ended.length = 0
  assert.equal((await f.call('set-main', { id: 'm', main: false })).ok, true)
  assert.deepEqual(ended, [f.rt.chatOf('m')])
  assert.equal(f.rt.nativeToolsBotOn('m'), false)

  ended.length = 0
  assert.equal((await f.call('set-main', { id: 's', main: false })).ok, true)
  assert.deepEqual(ended, [])
  assert.equal(f.rt.nativeToolsBotOn('s'), true)

  ended.length = 0
  assert.equal((await f.call('role-detach', { id: 'o', role: 'orchestrator' })).ok, true)
  assert.deepEqual(ended, [f.rt.chatOf('o')])
  assert.equal(f.rt.nativeToolsBotOn('o'), false)
})
