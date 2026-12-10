import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/native-tools.js'

function runtime({ registry = new Map(), a = {}, services = {}, session, sessions = {}, state } = {}) {
  // #1564 PR B: ON is bound to the agent a Bot runs on, so these Bots run on Claude.
  const bots = new Map([['a', { id: 'a', model: 'acp-claude/default', nativeTools: true, ...a }], ['b', { id: 'b', model: 'acp-claude/default', nativeTools: true }]])
  const live = { 'direct-a': session, ...sessions }
  const rt = {
    ctx: {
      registry,
      get: name => ({
        sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write' }) },
        ...services,
      })[name],
      sessions: { get: id => live[id] },
    },
    chatOwners: new Map([['direct-a', 'a'], ['direct-b', 'b']]),
    groupOwners: new Map([['group-a', { botId: 'a' }]]),
    pastOwners: new Map([['old-a', { botId: 'a' }]]),
    taskOwners: new Map([['task-a', { botId: 'a' }]]),
    botOf: id => bots.get(id),
    chatOf: id => 'direct-' + id,
    isMain: id => id === 'a',
    warn: () => {},
    save: async () => {},
    ...(state === undefined ? {} : { state: { bots: Object.fromEntries(bots), ...state } }),
  }
  // store.js: own chat, group Session, task, earlier part.
  rt.selfOf = id => rt.chatOwners.get(id) ?? rt.groupOwners.get(id)?.botId ?? rt.taskOwners.get(id)?.botId
    ?? rt.pastOwners.get(id)?.botId
  install(rt)
  return rt
}

// The one-time upgrade already ran (RFC 0003, Amendment: native tools in every chat of the Bot).
const RETIRED = { state: { nativeToolsLocksRetired: true } }

// #1564 follow-up: the switch applies in every chat of the Bot.
test('every chat of the Bot takes the saved native tools switch', () => {
  const rt = runtime(RETIRED)
  for (const id of ['direct-a', 'group-a', 'old-a', 'task-a']) assert.equal(rt.nativeToolsFor(id), true, id)
  for (const id of ['subagent', 'fresh-schedule']) {
    assert.equal(rt.nativeToolsFor(id), false, id)
    assert.equal(rt.nativeToolsEligible(id), false, id)
  }
  delete rt.botOf('a').nativeTools
  for (const id of ['direct-a', 'group-a', 'old-a', 'task-a']) assert.equal(rt.nativeToolsFor(id), false, id)
})

// #1564 follow-up: `managed` stays a lock after the upgrade (Omni's plugin takes their tools).
test('multiuser, managed, restricted and unknown or Read only levels block eligibility', t => {
  const cases = [
    [{ services: { automagikCaller: { version: 2, multiuser: true } } }, 'multiuser'],
    [{ a: { kind: 'omni' } }, 'managed'],
    [{ a: { shell: false } }, 'restricted'],
    [{ a: { denyTools: ['read'] } }, 'restricted'],
    [{ session: {}, services: { sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) } } }, 'read-only'],
    [{ session: {}, services: { sandboxPolicy: { resolve() { throw new Error('unavailable') } } } }, 'level-unknown'],
    [{ a: { permission: 'inspect' }, services: { permissionPresets: { resolve: () => ({ sandbox: 'read-only' }) } } }, 'read-only'],
  ]
  for (const [options, block] of cases) {
    for (const rt of [runtime(options), runtime({ ...options, ...RETIRED })]) {
      assert.equal(rt.nativeToolsBlock(rt.botOf('a')), block)
      assert.equal(rt.nativeToolsFor('direct-a'), false)
    }
  }
  const rt = runtime()
  rt.omniLinked = () => true
  // RFC 0050 amendment: a linked Omni never manages the chief's own tools.
  assert.notEqual(rt.nativeToolsBlock(rt.botOf('a')), 'managed')
  assert.equal(rt.nativeToolsBlock(rt.botOf('b')), undefined)
  const linked = runtime(RETIRED)
  linked.omniLinked = () => true
  assert.equal(linked.nativeToolsBlock(linked.botOf('a')), undefined)
  assert.equal(linked.nativeToolsFor('group-a'), true)
  assert.equal(linked.nativeToolsBotOn('a'), true)
  assert.equal(linked.nativeToolsBotOn('b'), true)
  t.mock.method(rt, 'omniLinked', () => false)
  t.mock.method(rt.ctx, 'get', () => undefined)
  assert.equal(rt.nativeToolsBlock(rt.botOf('a')), 'level-unknown')
})

test('the multiuser environment hides the switch before a caller service registers', () => {
  const before = process.env.AUTOMAGIK_MULTIUSER
  try {
    process.env.AUTOMAGIK_MULTIUSER = '1'
    const rt = runtime()
    assert.equal(rt.nativeToolsBlock(rt.botOf('a')), 'multiuser')
    assert.equal(rt.nativeToolsFor('direct-a'), false)
  } finally {
    if (before === undefined) delete process.env.AUTOMAGIK_MULTIUSER
    else process.env.AUTOMAGIK_MULTIUSER = before
  }
})

// Pending window (no upgrade marker): the old `shared` lock and its code; after the upgrade, none.
test('LiveShare and shared people block both Bots only until the upgrade has run', () => {
  const fiber = { state: 2 }
  const registry = new Map([['sharing', { name: 'liveshare-share-host', fibers: [fiber] }]])
  for (const rt of [runtime({ registry }), runtime({ registry })]) {
    for (const [id, owner] of rt.chatOwners) {
      assert.equal(rt.nativeToolsBlock(rt.botOf(owner)), 'shared')
      assert.equal(rt.nativeToolsFor(id), false)
    }
  }
  const upgraded = runtime({ registry, ...RETIRED })
  for (const [id, owner] of upgraded.chatOwners) {
    assert.equal(upgraded.nativeToolsBlock(upgraded.botOf(owner)), undefined)
    assert.equal(upgraded.nativeToolsFor(id), true)
  }
  fiber.state = 1
  assert.equal(runtime({ registry }).nativeToolsFor('direct-a'), true)
  for (const unreadable of [null, { values() { throw new Error('unreadable') } }]) {
    const rt = runtime({ registry: unreadable })
    assert.equal(rt.nativeToolsBlock(rt.botOf('a')), 'shared')
    const retired = runtime({ registry: unreadable, ...RETIRED })
    assert.equal(retired.nativeToolsBlock(retired.botOf('a')), undefined)
  }
  for (const people of [null, { mode: 'owners', allow: ['visitor'] }, { mode: 'allowlist', allow: ['visitor'] }, { mode: 'owners' }]) {
    const rt = runtime({ a: { people } })
    assert.equal(rt.nativeToolsBlock(rt.botOf('a')), 'shared')
    assert.equal(rt.nativeToolsFor('direct-b'), true)
    const retired = runtime({ a: { people }, ...RETIRED })
    assert.equal(retired.nativeToolsBlock(retired.botOf('a')), undefined)
    assert.equal(retired.nativeToolsFor('group-a'), true)
  }
  assert.equal(runtime({ a: { people: { mode: 'owners', allow: [] } } }).nativeToolsFor('direct-a'), true)
})

function acpRecorder() {
  const ended = []
  return {
    ended,
    acpAgents: {
      endNative: (id) => { ended.push(['native', id]) },
      endOmpSession: (id) => { ended.push(['omp', id]) },
    },
  }
}

// E7-d: OFF ends the Bot's group and task Sessions too, for every agent.
for (const model of ['acp-claude/default', 'acp-codex/default', 'acp-omp/default']) {
  test(`OFF ends the native processes of the Bot's chat, group, task and past Sessions (${model})`, async () => {
    const { ended, acpAgents } = acpRecorder()
    const rt = runtime({ a: { model }, services: { acpAgents }, ...RETIRED })
    await rt.setNativeTools('a', { nativeTools: false })
    for (const id of ['direct-a', 'group-a', 'old-a', 'task-a']) {
      assert.ok(ended.some(([kind, sessionId]) => kind === 'native' && sessionId === id), id)
      assert.ok(ended.some(([kind, sessionId]) => kind === 'omp' && sessionId === id), id)
    }
    assert.equal(ended.some(([, sessionId]) => sessionId === 'direct-b'), false)
  })
}

// E3-a: a fresh scheduled Session of an ON Bot (schedules.js map) follows it, and OFF ends it.
test('a fresh scheduled Session of the Bot follows its switch, and OFF ends its process', async () => {
  const { ended, acpAgents } = acpRecorder()
  const rt = runtime({ services: { acpAgents }, ...RETIRED })
  rt.scheduledNativeOwner = id => id === 'fresh-a' ? 'a' : undefined
  rt.scheduledNativeSessions = botId => botId === 'a' ? ['fresh-a'] : []
  assert.equal(rt.nativeToolsFor('fresh-a'), true)
  assert.equal(rt.nativeToolsFor('fresh-other'), false)
  await rt.setNativeTools('a', { nativeTools: false })
  assert.deepEqual(ended.filter(([, id]) => id === 'fresh-a'), [['native', 'fresh-a'], ['omp', 'fresh-a']])
  assert.equal(rt.nativeToolsFor('fresh-a'), false)
})

// E7-f: each Session is checked at its own level; a level that cannot be read blocks it.
test('a group Session whose level cannot be read is blocked as level-unknown', () => {
  const group = {}
  const rt = runtime({
    sessions: { 'group-a': group },
    services: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: ({ session }) => {
      if (session === group) throw new Error('unreadable')
      return { mode: 'workspace-write' }
    } } },
    ...RETIRED,
  })
  assert.equal(rt.nativeToolsFor('direct-a'), true)
  assert.equal(rt.nativeToolsEligible('group-a'), false)
  assert.equal(rt.nativeToolsFor('group-a'), false)
})

// E7-g: Read only in one Session keeps that Session OFF while the direct chat stays ON.
test('a group Session at Read only reads OFF while the direct chat is ON', () => {
  const group = {}
  const rt = runtime({
    session: {},
    sessions: { 'group-a': group },
    services: { sandboxPolicy: { defaultMode: 'workspace-write', resolve: ({ session }) => ({
      mode: session === group ? 'read-only' : 'workspace-write',
    }) } },
    ...RETIRED,
  })
  assert.equal(rt.nativeToolsFor('direct-a'), true)
  assert.equal(rt.nativeToolsFor('group-a'), false)
  assert.equal(rt.nativeToolsEligible('group-a'), false)
  assert.equal(rt.nativeToolsFor('task-a'), true)
})

// #1564 Antigravity: its switch is offered only with an acp-dsh that lists it in `nativeArgsAgents`.
const AGY = 'acp-antigravity/default'
const ARGS_AGENTS = { nativeArgsAgents: ['acp-antigravity', 'acp-omp'] }

test('Grok Build starts with its switch off and stores ON against the Grok agent', async () => {
  const rt = runtime({
    a: { model: 'acp-grok/grok-4.7', nativeTools: undefined }, session: {},
    services: { acpAgents: { nativeArgsAgents: ['acp-grok'] } }, ...RETIRED,
  })
  assert.equal(rt.nativeToolsBlock(rt.botOf('a')), undefined)
  assert.equal(rt.nativeToolsFor('direct-a'), false)
  await rt.setNativeTools('a', { nativeTools: true })
  assert.equal(rt.botOf('a').nativeToolsAgent, 'acp-grok')
  for (const id of ['direct-a', 'group-a', 'task-a']) assert.equal(rt.nativeToolsFor(id), true, id)
})

for (const [label, acpAgents] of [
  ['no acp-dsh', undefined],
  ['an older acp-dsh without nativeArgsAgents', { endNative() {} }],
  ['an acp-dsh listing only omp', { nativeArgsAgents: ['acp-omp'] }],
  ['an unreadable list', { get nativeArgsAgents() { throw new Error('unreadable') } }],
]) {
  test(`an Antigravity Bot with ${label} is unoffered: no row, and ON is refused`, async () => {
    const rt = runtime({ a: { model: AGY, nativeTools: undefined }, services: acpAgents === undefined ? {} : { acpAgents }, ...RETIRED })
    assert.equal(rt.nativeToolsBlock(rt.botOf('a')), 'unoffered')
    assert.equal(rt.nativeToolsFor('direct-a'), false)
    await assert.rejects(() => rt.setNativeTools('a', { nativeTools: true }), error => error.message === "Native tools are not offered for this Bot's agent.")
    assert.equal(rt.botOf('a').nativeTools, undefined)
  })
}

test('with an acp-dsh that offers it, an Antigravity Bot saves ON tagged for Antigravity and reads it in every chat', async () => {
  const rt = runtime({ a: { model: AGY, nativeTools: undefined }, session: {}, services: { acpAgents: ARGS_AGENTS }, ...RETIRED })
  assert.equal(rt.nativeToolsBlock(rt.botOf('a')), undefined)
  await rt.setNativeTools('a', { nativeTools: true })
  assert.equal(rt.botOf('a').nativeTools, true)
  assert.equal(rt.botOf('a').nativeToolsAgent, 'acp-antigravity')
  for (const id of ['direct-a', 'group-a', 'task-a']) assert.equal(rt.nativeToolsFor(id), true, id)
  // omp is not gated by the list.
  const omp = runtime({ a: { model: 'acp-omp/default', nativeTools: undefined }, ...RETIRED })
  assert.equal(omp.nativeToolsBlock(omp.botOf('a')), undefined)
})

test('an Antigravity Bot at Read only, or with denied tools, is refused with the existing sentences', async () => {
  const readOnly = runtime({
    a: { model: AGY, nativeTools: undefined }, session: {},
    services: { acpAgents: ARGS_AGENTS, sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) } }, ...RETIRED,
  })
  assert.equal(readOnly.nativeToolsBlock(readOnly.botOf('a')), 'read-only')
  await assert.rejects(() => readOnly.setNativeTools('a', { nativeTools: true }), error => error.message === 'Not available at the Read only level.')
  const denied = runtime({ a: { model: AGY, nativeTools: undefined, denyTools: ['acp_tool'] }, session: {}, services: { acpAgents: ARGS_AGENTS }, ...RETIRED })
  assert.equal(denied.nativeToolsBlock(denied.botOf('a')), 'restricted')
  await assert.rejects(() => denied.setNativeTools('a', { nativeTools: true }), error => error.message === 'Not available while this Bot has shell access off or denied tools.')
})

test('committed native-tools admission holds while the team is unavailable', () => {
  const rt = runtime(RETIRED)
  rt.teamAvailable = () => false
  assert.equal(rt.nativeToolsFor('direct-a'), false)
  assert.equal(rt.nativeToolsEligible('task-a'), false)
  assert.equal(rt.nativeToolsBlock(rt.botOf('a')), 'level-unknown')
  rt.teamAvailable = () => true
  assert.equal(rt.nativeToolsFor('direct-a'), true)
  rt.botOf('a').denyTools = ['read']
  assert.equal(rt.nativeToolsFor('direct-a'), false)
  assert.equal(rt.nativeToolsBlock(rt.botOf('a')), 'restricted')
})
