// #1564 follow-up (RFC 0003, Amendment: native tools in every chat of the Bot): the one-time
// upgrade that turns off, once, the switch of every Bot that sat in the lock this change removes
// (`shared`). `managed` stays a lock and is not part of the upgrade.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install, NATIVE_TOOLS_BLOCK_TEXT } from '../src/host/native-tools.js'

const CLAUDE = 'acp-claude/default'
const on = (id, fields = {}) =>
  ({ id, model: CLAUDE, nativeTools: true, nativeToolsAgent: 'acp-claude', ...fields })
const notFound = () =>
  Object.assign(new Error('No stored Session'), { name: 'SessionPersistenceNotFoundError' })

// A counting registry: `reads` is how many times the runtimes were listed.
function registryOf(fibers) {
  const registry = { reads: 0, fail: false, values() {
    registry.reads += 1
    if (registry.fail) throw new Error('registry unavailable')
    return fibers === undefined ? [] : [{ name: 'liveshare-share-host', fibers }]
  } }
  return registry
}

function host(t, options) {
  const { bots, registry = registryOf(), loaded = true, holds = true, canWrite = false } = options
  const { state = {} } = options
  const home = mkdtempSync(join(tmpdir(), 'native-locks-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const saves = []
  const warns = []
  const rt = {
    home,
    state: { bots: Object.fromEntries(bots.map(bot => [bot.id, bot])), ...state },
    ctx: {
      registry,
      get: name => ({
        sandboxPolicy: {
          defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write' }),
        },
        sessionPersistence: { open: async () => { throw notFound() } },
      })[name],
      sessions: { get: () => undefined },
    },
    chatOwners: new Map(bots.map(bot => ['chat-' + bot.id, bot.id])),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    botOf: id => rt.state.bots[id],
    chatOf: id => 'chat-' + id,
    selfOf: id => rt.chatOwners.get(id),
    isMain: id => id === 'main',
    teamLoaded: () => loaded,
    holdsLock: () => holds,
    canWriteTeam: () => canWrite,
    // As store.js: an ON is written into the saved copy before memory flips it.
    save: async (options = {}) => {
      const snapshot = structuredClone(rt.state)
      if (options.enableNativeTools !== undefined) {
        Object.assign(snapshot.bots[options.enableNativeTools.id],
          { nativeTools: true, nativeToolsAgent: options.nativeToolsAgent })
      }
      saves.push(snapshot)
    },
    warn: (...args) => { warns.push(args) },
  }
  install(rt)
  const reload = (snapshot, options = {}) => {
    const { bots: saved, ...rest } = structuredClone(snapshot)
    return host(t, { bots: Object.values(saved), state: rest, registry, ...options })
  }
  return { rt, saves, warns, registry, reload }
}

const fieldsOf = bot => [bot.nativeTools, bot.nativeToolsAgent, bot.nativeToolsKept]

const SHARED = { people: { mode: 'allowlist', allow: ['visitor'] } }

test('(a) each removed lock: an ON Bot gets false once, with the marker, in one save', async t => {
  const cases = [
    ['shared with people', on('x', SHARED)],
    ['omp kept ON', {
      id: 'x', model: 'acp-omp/default', nativeTools: true, nativeToolsKept: 'acp-omp', ...SHARED,
    }],
  ]
  for (const [label, bot] of cases) {
    const other = on('free')
    const h = host(t, { bots: [bot, other] })
    assert.equal(h.rt.nativeToolsBlock(other), undefined, label)
    assert.deepEqual(fieldsOf(bot), [false, undefined, undefined], label)
    assert.deepEqual(fieldsOf(other), [true, 'acp-claude', undefined], label)
    assert.equal(h.rt.state.nativeToolsLocksRetired, true, label)
    await Promise.resolve()
    assert.equal(h.saves.length, 1, label)
    assert.equal(h.saves[0].nativeToolsLocksRetired, true, label)
    assert.equal(h.saves[0].bots[bot.id].nativeTools, false, label)
    // The lock itself is gone: the Bot can be turned ON again.
    assert.equal(h.rt.nativeToolsBlock(bot), undefined, label)
    assert.equal(h.rt.nativeToolsFor('chat-' + bot.id), false, label)
  }
})

// `managed` is not removed: the upgrade leaves an operating or plugin-managed Bot's saved switch as
// it is, and the lock keeps it off before and after the upgrade.
test('(a2) managed Bots are not written by the upgrade and stay locked after it', async t => {
  const cases = [
    ['omni kind', on('x', { kind: 'omni' }), false],
    ['genie kind', on('x', { kind: 'genie' }), false],
    ['alex kind', on('x', { kind: 'alex' }), false],
  ]
  for (const [label, bot, linked] of cases) {
    const h = host(t, { bots: [bot, on('free')] })
    if (linked) h.rt.omniLinked = () => true
    assert.equal(h.rt.nativeToolsBlock(bot), 'managed', label)
    assert.equal(h.rt.state.nativeToolsLocksRetired, true, label)
    assert.deepEqual(fieldsOf(bot), [true, 'acp-claude', undefined], label)
    assert.equal(h.rt.nativeToolsFor('chat-' + bot.id), false, label)
    assert.equal(h.rt.nativeToolsEligible('chat-' + bot.id), false, label)
    assert.equal(h.rt.nativeToolsBotOn(bot.id), false, label)
    await assert.rejects(h.rt.setNativeTools(bot.id, { nativeTools: true }),
      { message: NATIVE_TOOLS_BLOCK_TEXT.managed }, label)
    await Promise.resolve()
    assert.equal(h.saves.length, 0, label)
    assert.equal(h.rt.nativeToolsFor('chat-free'), true, label)
  }
})

// EDD-1: a Main Bot with Omni configured is written off once by the upgrade, even while the
// `omniChannels` service is not registered yet at host start (`omniLinked()` still false), so a
// stored ON cannot reach its groups, tasks or scheduled Sessions in that window. Since the
// RFC 0050 amendment a linked Omni no longer locks the chief (`managed`): the switch stays its own.
test('(a3) a Main Bot with Omni configured is written off once, even before Omni is linked',
  async t => {
  const cases = [
    ['omni.json in the home, Omni not linked yet', h => {
      writeFileSync(join(h.rt.home, 'omni.json'), '{}')
      h.rt.omniLinked = () => false
    }, undefined],
    ['Omni URL in the config', h => {
      h.rt.config = { omni: { url: 'http://omni.invalid' } }
    }, undefined],
    ['Omni linked', h => { h.rt.omniLinked = () => true }, undefined],
  ]
  for (const [label, configure, block] of cases) {
    const main = on('main')
    const h = host(t, { bots: [main, on('free')] })
    configure(h)
    h.rt.groupOwners.set('group-main', { botId: 'main' })
    h.rt.selfOf = id => h.rt.chatOwners.get(id) ?? h.rt.groupOwners.get(id)?.botId
    assert.equal(h.rt.nativeToolsFor('group-main'), false, label)
    assert.deepEqual(fieldsOf(main), [false, undefined, undefined], label)
    assert.equal(h.rt.state.nativeToolsLocksRetired, true, label)
    assert.equal(h.rt.nativeToolsBlock(main), block, label)
    assert.equal(h.rt.nativeToolsFor('chat-main'), false, label)
    assert.equal(h.rt.nativeToolsBotOn('main'), false, label)
    assert.equal(h.rt.nativeToolsFor('chat-free'), true, label)
    await Promise.resolve()
    assert.equal(h.saves.length, 1, label)
    assert.equal(h.saves[0].nativeToolsLocksRetired, true, label)
    assert.equal(h.saves[0].bots.main.nativeTools, false, label)
    // Once only: later reads write nothing.
    assert.equal(h.rt.nativeToolsFor('group-main'), false, label)
    await Promise.resolve()
    assert.equal(h.saves.length, 1, label)
  }

  // Already off: nothing is written; the marker rides the next save.
  const offMains = [
    { id: 'main', model: CLAUDE, nativeTools: false }, { id: 'main', model: CLAUDE },
  ]
  for (const main of offMains) {
    const h = host(t, { bots: [main, on('free')] })
    writeFileSync(join(h.rt.home, 'omni.json'), '{}')
    h.rt.omniLinked = () => false
    assert.equal(h.rt.nativeToolsFor('chat-main'), false)
    assert.equal(h.rt.state.nativeToolsLocksRetired, true)
    assert.equal(h.rt.botOf('main').nativeTools, main.nativeTools)
    await Promise.resolve()
    assert.equal(h.saves.length, 0)
  }

  // Without Omni configured, the Main Bot is not part of the upgrade.
  const plain = host(t, { bots: [on('main')] })
  plain.rt.omniLinked = () => false
  assert.equal(plain.rt.nativeToolsFor('chat-main'), true)
  assert.equal(plain.rt.botOf('main').nativeTools, true)
  await Promise.resolve()
  assert.equal(plain.saves.length, 0)
})

test('(b) LiveShare counts only when live at the pass; one registry read per pass', async t => {
  const stopped = registryOf([{ state: 1 }])
  const quiet = host(t, { bots: [on('x'), on('y'), on('z')], registry: stopped })
  assert.equal(quiet.rt.nativeToolsBlock(quiet.rt.botOf('x')), undefined)
  for (const id of ['x', 'y', 'z']) assert.equal(quiet.rt.botOf(id).nativeTools, true, id)
  assert.equal(quiet.rt.state.nativeToolsLocksRetired, true)
  await Promise.resolve()
  assert.equal(quiet.saves.length, 0)
  assert.equal(stopped.reads, 1)

  const live = registryOf([{ state: 1 }, { state: 2 }])
  const sharing = host(t, { bots: [on('x'), on('y'), on('z')], registry: live })
  assert.equal(sharing.rt.nativeToolsFor('chat-x'), false)
  for (const id of ['x', 'y', 'z']) assert.equal(sharing.rt.botOf(id).nativeTools, false, id)
  await Promise.resolve()
  assert.equal(sharing.saves.length, 1)
  assert.equal(live.reads, 1)
  // With the marker set, a live share no longer locks anything, and the registry is not read.
  assert.equal(sharing.rt.nativeToolsBlock(sharing.rt.botOf('x')), undefined)
  assert.equal(live.reads, 1)
})

test('(c) Bots already off are not written; the marker rides; later choices survive', async t => {
  const h = host(t, { bots: [
    { id: 'off', model: CLAUDE, nativeTools: false, ...SHARED },
    { id: 'none', model: CLAUDE, people: { mode: 'allowlist', allow: ['visitor'] } },
    on('free'),
  ] })
  assert.equal(h.rt.nativeToolsFor('chat-free'), true)
  assert.equal(h.rt.botOf('off').nativeTools, false)
  assert.equal(Object.hasOwn(h.rt.botOf('none'), 'nativeTools'), false)
  assert.equal(h.rt.botOf('free').nativeTools, true)
  assert.equal(h.rt.state.nativeToolsLocksRetired, true)
  await Promise.resolve()
  assert.equal(h.saves.length, 0)
  // A second read writes nothing.
  assert.equal(h.rt.nativeToolsFor('chat-free'), true)
  await Promise.resolve()
  assert.equal(h.saves.length, 0)

  // The person turns ON a Bot that sat in a removed lock; a reload with the marker keeps it.
  await h.rt.setNativeTools('none', { nativeTools: true })
  assert.equal(h.rt.botOf('none').nativeTools, true)
  const saved = h.saves.at(-1)
  assert.equal(saved.nativeToolsLocksRetired, true)
  const reloaded = h.reload(saved)
  assert.equal(reloaded.rt.nativeToolsFor('chat-none'), true)
  assert.equal(reloaded.rt.botOf('none').nativeTools, true)
  await Promise.resolve()
  assert.equal(reloaded.saves.length, 0)
  // And a later explicit OFF survives a reload too.
  await reloaded.rt.setNativeTools('none', { nativeTools: false })
  const again = reloaded.reload(reloaded.saves.at(-1))
  assert.equal(again.rt.nativeToolsFor('chat-none'), false)
  assert.equal(again.rt.botOf('none').nativeTools, undefined)
})

test('(d) a throw in the check writes nothing, sets no marker, warns once and retries', async t => {
  const registry = registryOf([{ state: 1 }])
  registry.fail = true
  const h = host(t, { bots: [on('x'), on('y', SHARED)], registry })
  assert.equal(h.rt.nativeToolsBlock(h.rt.botOf('x')), 'shared')
  assert.equal(h.rt.nativeToolsFor('chat-x'), false)
  assert.equal(h.rt.botOf('x').nativeTools, true)
  assert.equal(h.rt.botOf('y').nativeTools, true)
  assert.equal(h.rt.state.nativeToolsLocksRetired, undefined)
  assert.equal(h.warns.length, 1)
  assert.match(h.warns[0][0], /native tools upgrade check failed, retrying/)
  await Promise.resolve()
  assert.equal(h.saves.length, 0)
  // The registry recovers with a stopped share: today's predicate, nothing for the free Bot.
  registry.fail = false
  assert.equal(h.rt.nativeToolsFor('chat-x'), true)
  assert.equal(h.rt.botOf('x').nativeTools, true)
  assert.equal(h.rt.botOf('y').nativeTools, false)
  assert.equal(h.rt.state.nativeToolsLocksRetired, true)
  await Promise.resolve()
  assert.equal(h.saves.length, 1)
  assert.equal(h.warns.length, 1)

  // A live share at the recovered pass turns every ON Bot off.
  const later = registryOf([{ state: 2 }])
  later.fail = true
  const sharing = host(t, { bots: [on('x')], registry: later })
  sharing.rt.nativeToolsBlock(sharing.rt.botOf('x'))
  later.fail = false
  sharing.rt.nativeToolsBlock(sharing.rt.botOf('x'))
  assert.equal(sharing.rt.botOf('x').nativeTools, false)

  // A throw at the second Bot of the check: the first is not written either.
  const partial = host(t, { bots: [on('first', SHARED), on('second')] })
  Object.defineProperty(partial.rt.botOf('second'), 'people', {
    get() { throw new Error('people state unreadable') },
    enumerable: true,
    configurable: true,
  })
  partial.rt.nativeToolsBlock(partial.rt.botOf('first'))
  assert.equal(partial.rt.botOf('first').nativeTools, true)
  assert.equal(partial.rt.state.nativeToolsLocksRetired, undefined)
  await Promise.resolve()
  assert.equal(partial.saves.length, 0)
})

test('(e) until the check runs where the team is written, the old locks stay', async t => {
  for (const options of [{ holds: false }, { loaded: false }]) {
    const h = host(t, { ...options, bots: [
      on('people', { people: { mode: 'allowlist', allow: [] } }),
      { id: 'off', model: CLAUDE, ...SHARED }, on('free'),
    ] })
    assert.equal(h.rt.nativeToolsBlock(h.rt.botOf('people')), 'shared')
    assert.equal(h.rt.nativeToolsFor('chat-people'), false)
    assert.equal(h.rt.nativeToolsEligible('chat-people'), false)
    assert.equal(h.rt.nativeToolsBotOn('people'), false)
    assert.equal(h.rt.botOf('people').nativeTools, true)
    await assert.rejects(h.rt.setNativeTools('off', { nativeTools: true }),
      { message: NATIVE_TOOLS_BLOCK_TEXT.shared })
    assert.equal(h.rt.nativeToolsFor('chat-free'), true)
    assert.equal(h.rt.state.nativeToolsLocksRetired, undefined)
    await Promise.resolve()
    assert.equal(h.saves.length, 0)
  }
  // An unreadable registry in the window reads as shared, as before.
  const unreadable = registryOf()
  unreadable.fail = true
  const blind = host(t, { holds: false, bots: [on('free')], registry: unreadable })
  assert.equal(blind.rt.nativeToolsBlock(blind.rt.botOf('free')), 'shared')

  // E3-2: a host that cannot hold the lock but writes the team runs the check.
  const broken = host(t, { holds: false, canWrite: true, bots: [
    on('people', SHARED), { id: 'off', model: CLAUDE, ...SHARED }, on('omni', { kind: 'omni' }),
  ] })
  assert.equal(broken.rt.nativeToolsBlock(broken.rt.botOf('people')), undefined)
  assert.equal(broken.rt.botOf('people').nativeTools, false)
  assert.equal(broken.rt.state.nativeToolsLocksRetired, true)
  await Promise.resolve()
  assert.equal(broken.saves.length, 1)
  // After the marker: no code, and ON saves; a managed Bot keeps its lock and its saved value.
  await broken.rt.setNativeTools('off', { nativeTools: true })
  assert.equal(broken.rt.botOf('off').nativeTools, true)
  assert.equal(broken.rt.nativeToolsFor('chat-off'), true)
  assert.equal(broken.rt.nativeToolsBotOn('off'), true)
  assert.equal(broken.rt.nativeToolsBlock(broken.rt.botOf('omni')), 'managed')
  assert.equal(broken.rt.botOf('omni').nativeTools, true)
  assert.equal(broken.rt.nativeToolsFor('chat-omni'), false)
})

test('(f) nativeToolsBotOn is read-only: it does not run the upgrade, save, or warn', async t => {
  const h = host(t, { bots: [{ id: 'plain', model: CLAUDE }, on('shared', SHARED)] })
  delete h.rt.ctx.registry
  assert.equal(h.rt.nativeToolsBotOn('plain'), false)
  assert.equal(h.rt.nativeToolsBotOn('shared'), false)
  assert.equal(h.rt.state.nativeToolsLocksRetired, undefined)
  assert.equal(h.rt.botOf('shared').nativeTools, true)
  assert.equal(h.warns.length, 0)
  await Promise.resolve()
  assert.equal(h.saves.length, 0)
})
