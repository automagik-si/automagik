import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterRound } from './relay-rows.js'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { until } from './until.js'
import { CHARACTERS } from '../src/client/characters.js'
import { botLookOf } from '../src/client/bot-look.js'
import { browser, bundle, load, nodes } from './viewer-fixture.js'
import { reviewerPayload } from '../src/client/solver-draft.js'
import { solverDefaultShape } from '../src/client/solver-looks.js'
import { solverInstructions } from '../src/shared/solver-method.js'

// DSH's settings and credentials for a DeepSeek route that takes an API key. A key set
// or removed is announced the way DSH announces it. `records` are the stored records
// (an account sign-in's), announced by the test.
function keyed(ctx, stored, records) {
  return {
    settings: { describe: () => [{ ns: 'llm-deepseek', revision: 0, value: { apiKeyEnv: 'DEEPSEEK_API_KEY' }, user: {}, base: {} }] },
    credentials: {
      describe: async ref => ({ configured: stored.has(ref), writable: true }),
      set: async (ref) => { stored.add(ref); ctx.emit('credentials/reference-updated', ref) },
      unset: async (ref) => { stored.delete(ref); ctx.emit('credentials/reference-updated', ref) },
      describeRecord: async key => ({ configured: records.has(key), writable: true }),
    },
  }
}

// Enough of the dsh services for the roster to make Sessions; kickoff messages are dropped.
// With `keys`, the models' route takes an API key and these are the ones set.
let rt
function start(team, { models = [], reasoning = {}, archiveError, renameError, config = {}, keys, selection,
  connectorKey, vault = false, lateVault = false, home = mkdtempSync(join(tmpdir(), 'ds-bot-roster-')) } = {}) {
  if (team !== undefined) writeFileSync(join(home, 'state.json'), Buffer.isBuffer(team) ? team : JSON.stringify(team))
  if (connectorKey) writeFileSync(join(home, 'connector-key'), connectorKey, { mode: 0o600 })
  const services = {}
  if (vault) services.secretSources = { status: async () => ({ state: 'unlocked' }) }
  const ctx = fakeContext({ services })
  let attachVault
  if (lateVault) {
    // Attaching after runtime creation lets the secrets refresh retry connector decoding.
    ctx.inject = (names, mount) => {
      if (Array.isArray(names) && names.length === 1 && names[0] === 'secretSources') {
        attachVault = () => mount({ secretSources: services.secretSources, effect: ctx.effect })
      }
    }
  }
  const records = new Set()
  if (keys !== undefined) Object.assign(services, keyed(ctx, new Set(keys), records))
  if (selection !== undefined) {
    const baseGet = ctx.get
    ctx.get = name => name === 'agentDefaultModel' ? { currentSelection: () => selection } : baseGet(name)
  }
  const workspaces = new Map()
  const sent = []
  const selected = []
  const archived = []
  const titles = new Map()
  const warnings = []
  let sessions = 0
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  Object.assign(ctx, {
    llm: {
      listProviders: () => (models.length > 0 ? [{ id: 'deepseek', name: 'DeepSeek' }] : []),
      listModels: async () => models.map(id => ({ id })),
      resolveModelInfo: async (provider, model) => reasoning[`${provider}/${model}`] ?? {},
      ...(keys === undefined ? {} : { listConfigurableProviders: () => [{ provider: 'deepseek', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] }] }),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(workspace => workspace.path === path),
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async (sessionId, options) => {
        if (archiveError !== undefined) throw archiveError
        archived.push([sessionId, options])
      },
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup: message => sent.push({ sessionId, message }) } }),
      selectModel: async (request) => { selected.push(request) },
    },
    sessionTitle: { rename: async (session, title) => {
      if (renameError !== undefined) throw renameError
      titles.set(session.id, title)
    } },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home, ...config })
  attachVault?.()
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/omni-ui', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const close = () => ctx.dispose()
  const stop = async () => {
    await close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, close, stop, home, sent, selected, ctx, archived, titles, warnings, records }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

test('the first Main Bot waits for the user to pick a model, then greets', async (t) => {
  const { call, stop, sent, selected } = start(undefined, { models: ['deepseek-v4-flash', 'deepseek-v4-pro'] })
  t.after(stop)
  let team = (await call('state', {})).value
  let main = team.bots.find(bot => bot.id === team.mainBotId)
  await settle()
  assert.equal(main.model, undefined)
  assert.equal(main.waiting, true)
  assert.equal(main.kickoff, undefined)
  assert.equal(sent.length, 0)
  assert.equal(selected.length, 0)
  assert.deepEqual(team.models.map(model => model.ref), ['deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-pro'])
  assert.equal(team.defaultModel, 'deepseek/deepseek-v4-flash')

  assert.equal((await call('update-bot', { id: main.id, model: 'deepseek/deepseek-v4-pro' })).ok, true)
  await until(() => sent.length > 0)
  team = (await call('state', {})).value
  main = team.bots.find(bot => bot.id === team.mainBotId)
  assert.equal(main.model, 'deepseek/deepseek-v4-pro')
  assert.equal(main.waiting, undefined)
  assert.deepEqual(selected.map(({ sessionId, model }) => [sessionId, model]), [[main.id, 'deepseek-v4-pro']])
  assert.equal(sent.length, 1)
  assert.equal(sent[0].sessionId, main.id)
  assert.equal(sent[0].message.source.role, 'kickoff')

  // A later model change does not greet again.
  await call('update-bot', { id: main.id, model: 'deepseek/deepseek-v4-flash' })
  await settle()
  assert.equal(sent.length, 1)
})

test('other Bots start on the default model and greet at once', async (t) => {
  const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  await call('state', {})
  const writer = (await call('create-bot', { name: 'Writer' })).value
  await until(() => sent.length > 0)
  await settle()
  assert.equal(writer.model, 'deepseek/deepseek-v4-flash')
  assert.deepEqual(sent.map(entry => entry.sessionId), [writer.id])
})

test('a new name must be one "@" can call; a name saved before the rule still saves', async (t) => {
  const { call, stop } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  await call('state', {})
  for (const name of ['a@b', 'All', '所有人']) assert.equal((await call('create-bot', { name })).ok, false, name)
  const writer = (await call('create-bot', { name: 'Writer 2' })).value
  assert.equal((await call('update-bot', { id: writer.id, name: 'Writer@home' })).ok, false)
  assert.equal((await call('update-bot', { id: writer.id, name: '新 Writer' })).ok, true)
})

// The kickoff arrives as a user message, so it must not name a question tool the Bot's
// instructions can rule out, and it gives way to those instructions.
for (const kind of ['main', 'copy', 'made by a Main Bot', 'made by the user']) {
  test(`the ${kind} kickoff asks in plain text and gives way to the Bot's instructions`, async (t) => {
    const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'] })
    t.after(stop)
    const chief = (await call('state', { locale: 'zh-CN' })).value.mainBotId
    const instructions = 'Use only plain text. Never call ask_user or ask_user_question.'
    let bot
    if (kind === 'main') {
      bot = (await call('update-bot', { id: chief, instructions, model: 'deepseek/deepseek-v4-flash' })).value
    } else if (kind === 'copy') {
      const original = (await call('create-bot', { name: 'Writer', instructions })).value
      await until(() => sent.some(entry => entry.sessionId === original.id))
      bot = (await call('duplicate-bot', { id: original.id })).value
    } else if (kind === 'made by a Main Bot') {
      await rt.teamTools.find(d => d.name === 'create_bot').execute({ name: 'Writer', role: 'Writer', instructions, brief: 'Review the team notes.' }, { agent: { id: chief } })
      bot = (await call('state', {})).value.bots.find(entry => entry.name === 'Writer')
    } else {
      bot = (await call('create-bot', { name: 'Writer', instructions })).value
    }
    await until(() => sent.some(entry => entry.sessionId === bot.id && entry.message.source.role === 'kickoff'))
    const greetings = sent.filter(entry => entry.sessionId === bot.id && entry.message.source.role === 'kickoff')
    assert.equal(greetings.length, 1)
    const { message } = greetings[0]
    const text = message.content[0].text
    assert.equal(message.source.role, 'kickoff')
    assert.equal(bot.instructions, instructions)
    assert.doesNotMatch(text, /\b(?:ask_user(?:_question)?|allowCustom)\b/)
    assert.match(text, /ask in one short question/)
    assert.match(text, /Where your instructions say otherwise, follow them\./)
    assert.match(text, /Write in Chinese \(简体中文\)\./)
    if (kind === 'copy') assert.match(text, /copy of Writer/)
    if (kind === 'made by a Main Bot') assert.match(text, /Why you exist: Review the team notes\./)
  })
}

test('a first message from the user is helped with, not replaced by an opening question', async (t) => {
  const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  await call('state', {})
  const brief = 'Review the team notes and list the next tasks.'
  const bot = (await call('create-bot', { name: 'Writer', brief })).value
  await until(() => sent.some(entry => entry.sessionId === bot.id))
  const text = sent.find(entry => entry.sessionId === bot.id).message.content[0].text
  assert.ok(text.includes(brief))
  assert.match(text, /then help with it\./)
  assert.doesNotMatch(text, /\b(?:ask_user(?:_question)?|allowCustom)\b/)
})

test('a group the user makes without a first message opens with its admin asking what it is for', async (t) => {
  const { call, stop, sent, ctx, home } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  await until(() => sent.some(entry => entry.sessionId === writer.id))
  sent.length = 0
  await call('create-room', { members: [chief, writer.id], admin: writer.id })
  assert.equal(sent.length, 0)
  const room = (await call('create-room', { members: [chief, writer.id], admin: writer.id, greet: true })).value
  assert.deepEqual(sent.map(entry => [entry.sessionId, entry.message.source.role]), [[room.id, 'kickoff']])

  // The relay gives the admin alone a turn, and the cue adds no line to the group.
  for (const listener of ctx.listeners.get('session/event')) listener({ id: room.id }, { type: 'user/message', data: sent[0].message })
  const relay = rt.teamTools.find(d => d.name === 'group_relay').execute({}, { agent: { id: room.id }, callId: 'relay', signal: new AbortController().signal })
    .then(value => afterRound(rt, room.id, value))
  await until(() => sent.length > 1)
  rt.stopRoomRound(room.id)
  const result = await relay
  const turns = sent.slice(1)
  assert.equal(turns.length, 1)
  const text = turns[0].message.content[0].text
  assert.match(text, /^\[Group chat "[^"]+" · the group was just created\]\n/)
  assert.match(text, /The user just created this group/)
  assert.doesNotMatch(text, /This round so far|Nothing new in this round/)
  assert.deepEqual(result.passed, ['Writer'])
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms[room.id]
  assert.equal(saved.sessions[writer.id], turns[0].sessionId)
  assert.deepEqual(saved.log, [])
})

test('a Bot takes a thinking level its model serves, applied with the model', async (t) => {
  const reasoning = { 'deepseek/deepseek-v4-flash': { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } } }
  const { call, stop, selected } = start(undefined, { models: ['deepseek-v4-flash'], reasoning })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await settle()
  assert.equal((await call('update-bot', { id: chief, effort: 'low' })).ok, true)
  await settle()
  const main = (await call('state', {})).value.bots.find(bot => bot.id === chief)
  assert.equal(main.effort, 'low')
  assert.equal(main.appliedEffort, 'low')
  assert.equal(selected.at(-1).reasoningEffort, 'low')

  // A level the model does not serve is refused; null clears the pick.
  assert.equal((await call('update-bot', { id: chief, effort: 'max' })).ok, false)
  assert.equal((await call('update-bot', { id: chief, effort: null })).ok, true)
  await settle()
  const cleared = (await call('state', {})).value.bots.find(bot => bot.id === chief)
  assert.equal(cleared.effort, undefined)
  assert.equal(cleared.appliedEffort, undefined)

  // Creating a Bot with a level stores and applies it.
  const writer = (await call('create-bot', { name: 'Writer', model: 'deepseek/deepseek-v4-flash', effort: 'high' })).value
  await settle()
  assert.equal(writer.effort, 'high')
  assert.equal(selected.at(-1).reasoningEffort, 'high')
})

test('a new Bot inherits the profile default thinking level', async (t) => {
  const reasoning = { 'deepseek/deepseek-v4-flash': { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } } }
  const selection = { provider: 'deepseek', model: 'deepseek-v4-flash', reasoningEffort: 'high' }
  const { call, stop, selected } = start(undefined, { models: ['deepseek-v4-flash'], reasoning, selection })
  t.after(stop)
  const writer = (await call('create-bot', { name: 'Writer' })).value
  await settle()
  assert.equal(writer.model, 'deepseek/deepseek-v4-flash')
  assert.equal(writer.effort, 'high')
  assert.equal(selected.at(-1).reasoningEffort, 'high')

  // An explicit level still wins, and a level the model does not serve is dropped.
  const coder = (await call('create-bot', { name: 'Coder', effort: 'low' })).value
  assert.equal(coder.effort, 'low')

  // An explicit Default pick (null) stays on the model's own level, and so does a
  // copy of a Bot that has no level of its own.
  const plain = (await call('create-bot', { name: 'Plain', effort: null })).value
  assert.equal(plain.effort, undefined)
  const copy = (await call('duplicate-bot', { id: plain.id })).value
  assert.equal(copy.effort, undefined)

  const other = { provider: 'deepseek', model: 'other', reasoningEffort: 'max' }
  const { call: call2, stop: stop2 } = start(undefined, { models: ['deepseek/deepseek-v4-flash'], reasoning, selection: other })
  t.after(stop2)
  const tester = (await call2('create-bot', { name: 'Tester' })).value
  assert.equal(tester.effort, undefined)
})

test('the state reports a changed model list without a new revision', async (t) => {
  const { call, stop } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const first = (await call('state', {})).value
  assert.equal((await call('state', { since: first.revision, models: first.modelsKey })).value.unchanged, true)
  assert.equal((await call('state', { since: first.revision, models: 'stale' })).value.unchanged, undefined)
})

test('an unchanged state answer skips the live fields a window already holds', async (t) => {
  const { call, stop, ctx } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const first = (await call('state', {})).value
  assert.equal(typeof first.liveKey, 'string')
  // The window echoes the live key it holds; while it still names the answer,
  // the live fields stay out.
  const quiet = (await call('state', { since: first.revision, models: first.modelsKey, live: first.liveKey })).value
  assert.equal(quiet.unchanged, true)
  assert.equal(quiet.liveKey, first.liveKey)
  assert.equal(quiet.activity, undefined)
  assert.equal(quiet.work, undefined)
  assert.equal(quiet.connectors, undefined)
  // A key that names an older answer still gets the fields with the current one.
  const stale = (await call('state', { since: first.revision, models: first.modelsKey, live: 'an older answer' })).value
  assert.equal(stale.unchanged, true)
  assert.equal(stale.liveKey, first.liveKey)
  assert.equal(typeof stale.activity, 'object')
  assert.equal(typeof stale.work, 'object')
  // Live state that changes without a new revision moves the key.
  const chief = first.bots.find(bot => bot.id === first.mainBotId)
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener({ id: chief.sessionId ?? chief.id }, { type: 'turn/start', data: { turn: 1 }, time: Date.now() })
  }
  const working = (await call('state', { since: first.revision, models: first.modelsKey, live: first.liveKey })).value
  assert.equal(working.unchanged, true)
  assert.notEqual(working.liveKey, first.liveKey)
  assert.equal(Object.keys(working.work?.bots ?? {}).length, 1)
  // And once it holds that answer, the next poll is small again.
  const again = (await call('state', { since: first.revision, models: first.modelsKey, live: working.liveKey })).value
  assert.equal(again.unchanged, true)
  assert.equal(again.activity, undefined)
})

test('a window holding live state gets fresh fields after the host restarts at the same revision', async (t) => {
  const first = start({ version: 1, mainBotIds: ['chief'], bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief' } } })
  t.after(first.stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  // Start working before the first poll, so both runs' first live answer would
  // have counter 1 even though one is working and the other is idle.
  for (const listener of first.ctx.listeners.get('session/event') ?? []) {
    listener({ id: 'chief' }, { type: 'turn/start', data: { turn: 1 }, time: Date.now() })
  }
  const held = (await first.call('state', {})).value
  assert.equal(Object.keys(held.work.bots).length, 1)
  await first.ctx.dispose()
  const saved = JSON.parse(readFileSync(join(first.home, 'state.json'), 'utf8'))
  const second = start(saved)
  t.after(second.stop)
  const now = (await second.call('state', { since: held.revision, models: held.modelsKey, live: held.liveKey })).value
  assert.equal(now.unchanged, true)
  assert.equal(now.revision, held.revision)
  assert.deepEqual(now.work?.bots, {})
  assert.deepEqual(now.activity, {})
  assert.notEqual(now.liveKey, held.liveKey)
  const quiet = (await second.call('state', { since: now.revision, models: held.modelsKey, live: now.liveKey })).value
  assert.equal(quiet.liveKey, now.liveKey)
  assert.equal(quiet.work, undefined)
  assert.equal(quiet.activity, undefined)
})

test('a new team starts with a DeepSeek-blue octopus as its Main Bot', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  const team = (await call('state', {})).value
  assert.equal(team.mainBotIds.length, 1)
  const main = team.bots.find(bot => bot.id === team.mainBotId)
  assert.equal(main.name, 'Omni')
  assert.equal(main.color, 'deepseek')
  assert.deepEqual(main.avatar, { shape: 'octopus' })

  // Other Bots keep no stored look, so the client picks one from the id.
  const writer = (await call('create-bot', { name: 'Writer', role: '写作' })).value
  assert.equal(writer.color, undefined)
  assert.equal(writer.avatar, undefined)
  // Making a Bot a Main Bot later does not change how it looks.
  await call('set-main', { id: writer.id, main: true })
  const after = (await call('state', {})).value.bots.find(bot => bot.id === writer.id)
  assert.equal(after.color, undefined)
  assert.equal(after.avatar, undefined)
})

const OLD_TEAM = {
  version: 1,
  mainBotIds: ['m1', 'w2'],
  revision: 4,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Omni', role: 'Channel orchestrator', lab: 'deepseek', instructions: '', createdAt: 1, color: 'red' },
    w2: { id: 'w2', sessionId: 'w2', name: 'Writer', role: '写作', lab: 'kimi', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('a team from before the octopus was stored gets it once, on its first Main Bot only', async (t) => {
  const { call, stop, home } = start(OLD_TEAM)
  t.after(stop)
  const bots = async () => Object.fromEntries((await call('state', {})).value.bots.map(bot => [bot.id, bot]))
  let team = await bots()
  // A color the user picked stays; the missing shape becomes the octopus.
  assert.equal(team.m1.color, 'red')
  assert.deepEqual(team.m1.avatar, { shape: 'octopus' })
  assert.equal(team.w2.avatar, undefined)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).whaleStored, true)

  // The octopus is now an ordinary look: it does not pass on when its Bot is deleted.
  assert.equal((await call('set-chief', { id: 'w2' })).ok, true)
  assert.equal((await call('set-main', { id: 'm1', main: false })).ok, true)
  assert.equal((await call('delete-bot', { id: 'm1' })).ok, true)
  team = await bots()
  assert.equal(team.w2.avatar, undefined)
  assert.equal(team.w2.color, undefined)
})

async function refuseRosterWrite(t, home, action) {
  const path = join(home, 'state.json')
  const before = readFileSync(path)
  const write = fsp.writeFile
  let refused = 0
  const fault = t.mock.method(fsp, 'writeFile', async (target, ...args) => {
    if (String(target).startsWith(path + '.') && String(target).endsWith('.tmp')) {
      refused++
      throw new Error('injected roster staging failure')
    }
    return write(target, ...args)
  })
  syncBuiltinESMExports()
  try {
    const result = await action()
    assert.ok(refused > 0)
    assert.deepEqual(readFileSync(path), before)
    return result
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
}

test('set-main keeps one Main Bot and replaces only a Main Bot', async (t) => {
  const { call, close, stop, home } = start()
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  const reader = (await call('create-bot', { name: 'Reader' })).value
  assert.equal((await call('set-main', { id: writer.id, main: true, replace: reader.id })).ok, false)
  assert.equal((await call('set-main', { id: 'nope', main: true })).ok, false)
  assert.equal((await call('set-main', { id: reader.id, main: false })).ok, true)
  assert.deepEqual((await call('state', {})).value.mainBotIds, [chief])

  // A replacement whose required save fails is refused, and neither this host nor a
  // later ordinary save shows the roster that never reached the file.
  await call('set-flags', { id: writer.id, hidden: true })
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const replace = () => call('set-main', { id: writer.id, main: true, replace: chief })
  assert.equal((await refuseRosterWrite(t, home, replace)).ok, false)
  let team = (await call('state', {})).value
  assert.deepEqual(team.mainBotIds, [chief])
  assert.equal(team.bots.find(bot => bot.id === writer.id).hidden, true)
  assert.equal((await call('set-prefs', { theme: 'dark' })).ok, true)
  assert.deepEqual(saved().mainBotIds, [chief])
  assert.equal(saved().bots[writer.id].hidden, true)

  // Once the file can be written, the same replacement is saved and then shown.
  team = (await call('set-main', { id: writer.id, main: true, replace: chief })).value
  assert.deepEqual(team.mainBotIds, [writer.id])
  assert.equal(team.bots.find(bot => bot.id === writer.id).hidden, undefined)
  assert.deepEqual(saved().mainBotIds, [writer.id])
  assert.equal(saved().bots[writer.id].hidden, undefined)
  await close()
  const reopened = start(undefined, { home })
  t.after(reopened.stop)
  await rt.load()
  assert.equal(rt.chiefOf(), writer.id)
})

test('deleting a Bot or group chat stops its Session, so its tasks are removed', async (t) => {
  const { call, stop, archived } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  const room = (await call('create-room', { members: [chief, writer.id], admin: writer.id })).value
  archived.length = 0
  assert.equal((await call('delete-bot', { id: writer.id })).ok, true)
  assert.equal((await call('delete-room', { id: room.id })).ok, true)
  // `stopActivity` lets DSH's session-stop hook drop the Session's armed
  // scheduled tasks; without it the archive is refused and they keep
  // delivering into the deleted Session.
  assert.deepEqual(archived, [
    [writer.id, { stopActivity: true }],
    [room.id, { stopActivity: true }],
  ])
})

const TEAM_WITH_PART = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 2,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Omni', role: 'Channel orchestrator', instructions: '', createdAt: 1 },
    w1: { id: 'w1', sessionId: 'w2', name: 'Writer', role: '', instructions: '', createdAt: 2, segments: [{ sessionId: 'w1', endedAt: 3 }] },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test("deleting a Bot also stops its past parts' Sessions, where tasks can stay armed", async (t) => {
  const { call, stop, archived } = start(TEAM_WITH_PART, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  archived.length = 0
  assert.equal((await call('delete-bot', { id: 'w1' })).ok, true)
  // A part switch can leave armed tasks on the old Session (w1); archiving only
  // the current one (w2) would orphan them exactly like a skipped archive.
  assert.deepEqual(archived, [
    ['w1', { stopActivity: true }],
    ['w2', { stopActivity: true }],
  ])
})

test('an archive failure on delete is warned instead of passing silently', async (t) => {
  const { call, stop, warnings } = start(undefined, { models: ['deepseek-v4-flash'], archiveError: new Error('archive refused') })
  t.after(stop)
  const writer = (await call('create-bot', { name: 'Writer' })).value
  assert.equal((await call('delete-bot', { id: writer.id })).ok, true)
  await settle()
  assert.equal(warnings.filter(text => text.includes('not archived')).length, 1)
})

test('a hidden Bot made Main Bot shows again', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  const writer = (await call('create-bot', { name: 'Writer' })).value
  await call('set-flags', { id: writer.id, hidden: true })
  const team = (await call('set-main', { id: writer.id, main: true })).value
  assert.equal(team.bots.find(bot => bot.id === writer.id).hidden, undefined)
})

// A turn in a Bot Session as DSH reports it, to every listener.
const emitIn = (ctx, sessionId, event) => { for (const listener of ctx.listeners.get('session/event')) listener({ id: sessionId }, event) }
function runTurn(ctx, sessionId, turn, message, reason) {
  emitIn(ctx, sessionId, { type: 'turn/start', data: { turn } })
  emitIn(ctx, sessionId, { type: 'user/message', data: message })
  emitIn(ctx, sessionId, { type: 'turn/end', data: { turn, reason } })
}
const typed = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const failed = (code, extra = {}) => ({ kind: 'error', error: { code, message: `${code}: sk-12***34 was refused`, ...extra } })
const botIn = async (call, id) => (await call('state', {})).value.bots.find(bot => bot.id === id)

test('a model whose provider has no key is never given to a new Bot', async (t) => {
  const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'], keys: [] })
  t.after(stop)
  const team = (await call('state', {})).value
  assert.equal(team.models[0].needsKey, true)
  assert.equal(team.defaultModel, null)
  const writer = (await call('create-bot', { name: 'Writer' })).value
  assert.equal(writer.model, undefined)
  // A Main Bot on such a model passes it on to no Bot it creates.
  await call('update-bot', { id: team.mainBotId, model: 'deepseek/deepseek-v4-flash' })
  await rt.teamTools.find(tool => tool.name === 'create_bot').execute({ name: 'Editor', role: 'Editor', instructions: 'Edit.' }, { agent: { id: team.mainBotId } })
  await settle()
  const editor = (await call('state', {})).value.bots.find(bot => bot.name === 'Editor')
  assert.equal(editor.model, undefined)
  assert.deepEqual(sent.map(entry => entry.sessionId), [team.mainBotId])
  assert.equal((await botIn(call, writer.id)).waiting, true)

  assert.equal((await call('provider-key', { provider: 'deepseek', value: 'sk-test-ok' })).ok, true)
  assert.equal((await call('state', {})).value.defaultModel, 'deepseek/deepseek-v4-flash')
  assert.equal((await call('create-bot', { name: 'Critic' })).value.model, 'deepseek/deepseek-v4-flash')
})

test('a message the user writes before the first Main Bot has a model is answered once it has one', async (t) => {
  const { call, stop, sent, ctx } = start(undefined, { models: ['deepseek-v4-flash'], keys: [] })
  t.after(stop)
  const chief = (await call('state', { locale: 'zh-CN' })).value.mainBotId
  // The Session's own route has no key either, so that turn fails.
  runTurn(ctx, chief, 1, typed('hello?'), failed('MISSING_CREDENTIAL'))
  await settle()
  let main = await botIn(call, chief)
  assert.equal(main.waiting, true)
  assert.equal(main.blocked.code, 'MISSING_CREDENTIAL')

  // The key lifts the block; the greeting still waits for a model.
  await call('provider-key', { provider: 'deepseek', value: 'sk-test-ok' })
  await settle()
  main = await botIn(call, chief)
  assert.equal(main.blocked, undefined)
  assert.equal(main.waiting, true)
  assert.equal(sent.length, 0)

  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await until(() => sent.length > 0)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].message.source.role, 'kickoff')
  assert.equal(sent[0].message.content[0].text, [
    '[Bot team setup]',
    'You were just set up as the user\'s Main Bot. The user wrote to you before your model could answer; their message above has no answer yet. Answer it now, and say in one short sentence that you run their Bot team. Write in Chinese (简体中文).',
    'Where your instructions say otherwise, follow them.',
  ].join('\n'))
})

test('a held greeting goes once a turn answered the user, and a Bot that can answer drops its own', async (t) => {
  const { call, stop, sent, ctx } = start(undefined, { models: ['deepseek-v4-flash'], keys: [] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  // DSH's own default route answered the first Main Bot.
  runTurn(ctx, chief, 1, typed('hello?'), { kind: 'completed' })
  emitIn(ctx, writer.id, { type: 'user/message', data: typed('hi') })
  await settle()
  assert.equal((await botIn(call, chief)).waiting, undefined)
  assert.equal((await botIn(call, writer.id)).waiting, undefined)
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await call('update-bot', { id: writer.id, model: 'deepseek/deepseek-v4-flash' })
  await settle()
  assert.equal(sent.length, 0)
})

test('a greeting that fails on a key is held again and goes out once the key is set', async (t) => {
  const { call, stop, sent, ctx } = start(undefined, { models: ['deepseek-v4-flash'], keys: [] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await until(() => sent.length === 1)
  runTurn(ctx, chief, 1, sent[0].message, failed('MISSING_CREDENTIAL'))
  await settle()
  const main = await botIn(call, chief)
  assert.equal(main.waiting, true)
  assert.deepEqual(Object.keys(main.blocked).sort(), ['at', 'code', 'provider', 'sessionId'])
  assert.equal(main.blocked.sessionId, chief)
  assert.equal(main.blocked.provider, 'deepseek')
  // Setting the same model again (or only a thinking level) fixes nothing, so the
  // greeting stays held.
  const same = await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await settle()
  assert.equal(same.ok, true)
  assert.equal(sent.length, 1)
  assert.equal((await botIn(call, chief)).waiting, true)

  await call('provider-key', { provider: 'deepseek', value: 'sk-test-ok' })
  await until(() => sent.length === 2)
  assert.equal(sent[1].message.source.role, 'kickoff')
  assert.equal(sent[1].message.content[0].text, sent[0].message.content[0].text)
  const after = await botIn(call, chief)
  assert.equal(after.blocked, undefined)
  assert.equal(after.waiting, undefined)
})

test('a Bot is blocked by the facts of a failure only the user can fix, until it is fixed', async (t) => {
  const { call, stop, ctx } = start(undefined, { models: ['deepseek-v4-flash', 'deepseek-v4-pro'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  runTurn(ctx, chief, 1, typed('hi'), failed('QUOTA', { status: 402, requestId: 'req-1' }))
  await settle()
  const { blocked } = await botIn(call, chief)
  assert.deepEqual({ ...blocked, at: typeof blocked.at }, { code: 'QUOTA', status: 402, requestId: 'req-1', provider: 'deepseek', at: 'number', sessionId: chief })
  // A failure a retry can fix leaves it as it is.
  runTurn(ctx, chief, 2, typed('again'), failed('SERVER', { status: 503 }))
  await settle()
  assert.equal((await botIn(call, chief)).blocked.code, 'QUOTA')

  runTurn(ctx, chief, 3, typed('again'), { kind: 'completed' })
  await settle()
  assert.equal((await botIn(call, chief)).blocked, undefined)

  runTurn(ctx, chief, 4, typed('more'), failed('AUTH', { status: 401 }))
  await settle()
  assert.equal((await botIn(call, chief)).blocked.code, 'AUTH')
  // A provider that registers or changes is no fix; a key is.
  ctx.emit('llm/adapters-updated')
  await settle()
  assert.equal((await botIn(call, chief)).blocked.code, 'AUTH')
  ctx.emit('credentials/reference-updated', 'DEEPSEEK_API_KEY')
  await settle()
  assert.equal((await botIn(call, chief)).blocked, undefined)

  runTurn(ctx, chief, 5, typed('more'), failed('ACCOUNT_SIGNED_OUT'))
  await settle()
  assert.equal((await botIn(call, chief)).blocked.code, 'ACCOUNT_SIGNED_OUT')
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-pro' })
  assert.equal((await botIn(call, chief)).blocked, undefined)
})

test('Retry has the Bot answer the user\'s last message without sending it again, or sends a failed greeting again', async (t) => {
  const { call, stop, sent, ctx } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await until(() => sent.length === 1)
  runTurn(ctx, chief, 1, sent[0].message, failed('QUOTA', { status: 402 }))
  await settle()
  assert.equal((await call('resume', { botId: 'nobody' })).error.code, 'bot/not-found')
  assert.equal((await call('resume', { botId: chief })).ok, true)
  await until(() => sent.length === 2)
  assert.equal(sent[1].message.source.role, 'kickoff')
  assert.equal(sent[1].message.content[0].text, sent[0].message.content[0].text)

  runTurn(ctx, chief, 2, sent[1].message, { kind: 'completed' })
  runTurn(ctx, chief, 3, typed('Plan my week'), failed('QUOTA', { status: 402 }))
  await settle()
  assert.equal((await call('resume', { botId: chief })).ok, true)
  assert.equal(sent.length, 3)
  assert.equal(sent[2].sessionId, chief)
  assert.equal(sent[2].message.source.role, 'continue')
  assert.equal(sent[2].message.content[0].text, '[Retry after a failed turn]\nYour last turn failed (QUOTA) and the user has fixed it. Answer the user\'s last unanswered message.')
  assert.equal((await botIn(call, chief)).waiting, undefined)
})

// The record a DeepSeek account sign-in writes.
const ACCOUNT_RECORD = 'deepseek-account-platform/default'

test('a sign-in lifts what a lapsed sign-in blocked and sends the held greeting; a sign-out, a key or a provider does not', async (t) => {
  const { call, stop, sent, ctx, records } = start(undefined, { models: ['deepseek-v4-flash'], keys: ['DEEPSEEK_API_KEY'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await until(() => sent.length === 1)
  // The provider refuses the token, and its record goes while the turn still runs.
  records.add(ACCOUNT_RECORD)
  emitIn(ctx, chief, { type: 'turn/start', data: { turn: 1 } })
  emitIn(ctx, chief, { type: 'user/message', data: sent[0].message })
  records.delete(ACCOUNT_RECORD)
  ctx.emit('credentials/record-updated', ACCOUNT_RECORD)
  emitIn(ctx, chief, { type: 'turn/end', data: { turn: 1, reason: failed('ACCOUNT_TOKEN_INVALID') } })
  await settle()
  ctx.emit('credentials/record-updated', ACCOUNT_RECORD)
  ctx.emit('credentials/reference-updated', 'DEEPSEEK_API_KEY')
  ctx.emit('llm/adapters-updated')
  await settle()
  let main = await botIn(call, chief)
  assert.equal(main.blocked.code, 'ACCOUNT_TOKEN_INVALID')
  assert.equal(main.waiting, true)
  assert.equal(sent.length, 1)

  records.add(ACCOUNT_RECORD)
  ctx.emit('credentials/record-updated', ACCOUNT_RECORD)
  await until(() => sent.length === 2)
  assert.equal(sent[1].message.source.role, 'kickoff')
  assert.equal(sent[1].message.content[0].text, sent[0].message.content[0].text)
  main = await botIn(call, chief)
  assert.equal(main.blocked, undefined)
  assert.equal(main.waiting, undefined)
})

test('a held greeting goes out again only on a change that can fix its block: never a balance, a key another provider reads or a key removed', async (t) => {
  const { call, stop, sent, ctx, records } = start(undefined, { models: ['deepseek-v4-flash'], keys: ['DEEPSEEK_API_KEY', 'OTHER_API_KEY'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await until(() => sent.length === 1)
  runTurn(ctx, chief, 1, sent[0].message, failed('QUOTA', { status: 402 }))
  await settle()
  // A key, a sign-in, a provider registering: none of it tops up a balance.
  records.add(ACCOUNT_RECORD)
  for (const ref of ['OTHER_API_KEY', 'DEEPSEEK_API_KEY']) ctx.emit('credentials/reference-updated', ref)
  ctx.emit('credentials/record-updated', ACCOUNT_RECORD)
  ctx.emit('llm/adapters-updated')
  await settle()
  assert.equal(sent.length, 1)
  assert.equal((await botIn(call, chief)).blocked.code, 'QUOTA')

  // Retry sends it again, and this time the key is refused.
  await call('resume', { botId: chief })
  await until(() => sent.length === 2)
  runTurn(ctx, chief, 2, sent[1].message, failed('AUTH', { status: 401 }))
  await settle()
  ctx.emit('credentials/reference-updated', 'OTHER_API_KEY')
  await ctx.get('credentials').unset('DEEPSEEK_API_KEY')
  await settle()
  const main = await botIn(call, chief)
  assert.equal(main.blocked.code, 'AUTH')
  assert.equal(main.waiting, true)
  assert.equal(sent.length, 2)

  await call('provider-key', { provider: 'deepseek', value: 'sk-test-ok' })
  await until(() => sent.length === 3)
  assert.equal(sent[2].message.source.role, 'kickoff')
  assert.equal((await botIn(call, chief)).blocked, undefined)
})

test('the first Main Bot keeps its greeting when the user writes while a key blocks it, and answers once the key is fixed', async (t) => {
  // The key is set but wrong, so its model counts as usable until a turn fails on it.
  const { call, stop, sent, ctx } = start(undefined, { models: ['deepseek-v4-flash'], keys: ['DEEPSEEK_API_KEY'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await until(() => sent.length === 1)
  runTurn(ctx, chief, 1, sent[0].message, failed('AUTH', { status: 401 }))
  runTurn(ctx, chief, 2, typed('hello?'), failed('AUTH', { status: 401 }))
  await settle()
  assert.equal((await botIn(call, chief)).waiting, true)

  await call('provider-key', { provider: 'deepseek', value: 'sk-test-ok' })
  await until(() => sent.length === 2)
  assert.equal(sent[1].message.source.role, 'kickoff')
  assert.match(sent[1].message.content[0].text, /^\[Bot team setup\]\nYou were just set up as the user's Main Bot\. The user wrote to you before your model could answer; their message above has no answer yet\./)
})

test('Retry right after a fix adds no turn while the greeting it released waits for its model, is queued or runs', async (t) => {
  const { call, stop, sent, ctx } = start(undefined, { models: ['deepseek-v4-flash'], keys: [] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  await until(() => sent.length === 1)
  runTurn(ctx, chief, 1, sent[0].message, failed('MISSING_CREDENTIAL'))
  await settle()
  // The route is slow to list, so the greeting the key releases waits for its model.
  const listModels = ctx.llm.listModels
  let open
  const listed = new Promise((resolve) => { open = resolve })
  ctx.llm.listModels = async (id) => { await listed; return listModels(id) }
  await ctx.get('credentials').set('DEEPSEEK_API_KEY', 'sk-test-ok')
  await settle()
  assert.equal((await call('resume', { botId: chief })).ok, true)
  open()
  await until(() => sent.length === 2)
  assert.equal((await call('resume', { botId: chief })).ok, true)
  emitIn(ctx, chief, { type: 'turn/start', data: { turn: 2 } })
  emitIn(ctx, chief, { type: 'user/message', data: sent[1].message })
  assert.equal((await call('resume', { botId: chief })).ok, true)
  emitIn(ctx, chief, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await settle()
  assert.deepEqual(sent.map(entry => entry.message.source.role), ['kickoff', 'kickoff'])
})

const takeover = (home, team) => {
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'new-owner' }))
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
}

test('a host that loses its lock to another dsh refuses changes instead of making a phantom Bot', async (t) => {
  const { call, stop, home, ctx } = start({ version: 1, mainBotIds: ['chief'], bots: { chief: { id: 'chief', name: 'Omni' } } })
  t.after(stop)
  assert.equal((await call('state', {})).value.readOnly, null)
  let created = 0
  const create = ctx.sessionController.create
  ctx.sessionController.create = async (...args) => { created += 1; return create(...args) }
  // Another live dsh takes the lock and writes its own team.
  takeover(home, { version: 1, revision: 9, mainBotIds: ['chief'], bots: { chief: { id: 'chief', name: 'Omni' }, other: { id: 'other', name: 'FromB' } } })
  const answer = await call('create-bot', { name: 'Phantom' })
  assert.equal(answer.ok, false)
  assert.equal(answer.error.code, 'bot/read-only')
  assert.equal(created, 0)
  // The file keeps the new owner's team, and this host now follows it.
  const team = (await call('state', {})).value
  assert.match(team.readOnly, /another dsh/)
  assert.ok(team.bots.some(bot => bot.name === 'FromB'))
  assert.equal(team.bots.some(bot => bot.name === 'Phantom'), false)
})

test('a delete whose save fails still stops the Sessions, and the next save writes it', async (t) => {
  const { call, close, stop, home, archived } = start(TEAM_WITH_PART, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  await call('state', {})
  archived.length = 0
  const answer = await refuseRosterWrite(t, home, () => call('delete-bot', { id: 'w1' }))
  assert.equal(answer.ok, false)
  // The Bot is gone from the team, so nothing could stop its tasks later.
  assert.deepEqual(archived, [
    ['w1', { stopActivity: true }],
    ['w2', { stopActivity: true }],
  ])
  await call('set-prefs', { theme: 'dark' })
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.w1, undefined)
  await close()
  const reopened = start(undefined, { home })
  t.after(reopened.stop)
  await rt.load()
  assert.equal(rt.botOf('w1'), undefined)
})

test('a rolled-back Bot does not come back with a save queued before the rollback', async (t) => {
  const { call, stop, home } = start({ version: 1, mainBotIds: ['chief'], bots: { chief: { id: 'chief', name: 'Omni' } } })
  const write = fsp.writeFile
  const restore = () => { fsp.writeFile = write; syncBuiltinESMExports() }
  t.after(async () => { restore(); await stop() })
  assert.equal((await call('create-bot', { name: 'Warm' })).ok, true)
  const path = join(home, 'state.json')
  const before = readFileSync(path)
  let prepared
  let release
  const gate = new Promise(resolve => { release = resolve })
  let injected = 0
  fsp.writeFile = async (target, bytes, ...args) => {
    if (typeof target === 'string' && target.startsWith(path + '.') && target.endsWith('.tmp') && injected === 0) {
      injected++
      prepared = JSON.parse(bytes)
      await gate
      throw Object.assign(new Error('staged roster write failed'), { code: 'EIO' })
    }
    return write(target, bytes, ...args)
  }
  syncBuiltinESMExports()
  const phantom = call('create-bot', { name: 'Phantom' })
  let kept
  const names = bots => Object.values(bots).map(bot => bot.name).sort()
  try {
    await until(() => prepared !== undefined)
    assert.deepEqual(names(prepared.bots), ['Omni', 'Phantom', 'Warm'])
    assert.deepEqual(readFileSync(path), before)
    kept = call('create-bot', { name: 'Kept' })
    await until(() => names(rt.state.bots).includes('Kept'))
    assert.deepEqual(readFileSync(path), before)
  } finally { release() }
  assert.equal((await phantom).ok, false)
  assert.equal(injected, 1)
  assert.equal((await kept).ok, true)
  const expected = ['Kept', 'Omni', 'Warm']
  const savedNames = () => names(JSON.parse(readFileSync(path)).bots)
  await until(() => !savedNames().includes('Phantom'))
  assert.deepEqual(savedNames(), expected)
  assert.deepEqual(names(rt.state.bots), expected)
  const saved = readFileSync(path)
  restore()
  await stop()
  const reopened = start(saved)
  t.after(reopened.stop)
  const reopenedPath = join(reopened.home, 'state.json')
  await rt.load()
  assert.deepEqual(names(rt.state.bots), expected)
  assert.deepEqual(readFileSync(reopenedPath), saved)
})

test('a write that fails at save time archives the Session it made', async (t) => {
  const { call, close, stop, home, ctx } = start({ version: 1, mainBotIds: ['chief'], bots: { chief: { id: 'chief', name: 'Omni' } } })
  t.after(stop)
  await call('state', {})
  const created = []
  const create = ctx.sessionController.create
  ctx.sessionController.create = async (...args) => {
    const made = await create(...args)
    created.push(made.sessionId)
    return made
  }
  const archived = []
  const archive = ctx.workspaceRegistry.archiveSession
  ctx.workspaceRegistry.archiveSession = async (id) => { archived.push(id); return archive(id) }
  const answer = await refuseRosterWrite(t, home, () => call('create-bot', { name: 'Phantom' }))
  assert.equal(answer.ok, false)
  assert.match(answer.error.code, /^bot\/(?:internal|refused)$/)
  assert.deepEqual(archived, created)
  const team = (await call('state', {})).value
  assert.equal(team.bots.some(bot => bot.name === 'Phantom'), false)
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(Object.values(saved.bots).some(bot => bot.name === 'Phantom'), false)
  await close()
  const reopened = start(undefined, { home })
  t.after(reopened.stop)
  await rt.load()
  assert.equal(Object.values(rt.state.bots).some(bot => bot.name === 'Phantom'), false)
})

// 公开#178: "User" is how a group log names the user, so a Bot may not take it.
test('a Bot cannot be named or renamed like the user; one named so before keeps working', async (t) => {
  const team = {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Omni', role: '', instructions: '', sessionId: 'a', createdAt: 1 },
      u: { id: 'u', name: 'User', role: '', instructions: '', sessionId: 'u', createdAt: 2 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
  const { call, stop } = start(team)
  t.after(stop)
  const made = await call('create-bot', { name: 'user' })
  assert.equal(made.ok, false)
  assert.match(made.error.message, /stands for the user in a chat/)
  const renamed = await call('update-bot', { id: 'a', name: 'You' })
  assert.equal(renamed.ok, false)
  assert.match(renamed.error.message, /stands for the user in a chat/)
  assert.equal((await call('update-bot', { id: 'u', name: 'User', role: 'Tester' })).ok, true)
  assert.equal((await call('update-bot', { id: 'u', name: 'Helper' })).ok, true)
})

// Holds every new Session until `release`, so creates that start together are all
// waiting on it at once, as with a slow DSH.
const holdSessions = (ctx) => {
  const create = ctx.sessionController.create
  let open
  const gate = new Promise(resolve => { open = resolve })
  let waiting = 0
  ctx.sessionController.create = async (request) => {
    waiting += 1
    await gate
    return create(request)
  }
  return { waiting: () => waiting, release: () => { ctx.sessionController.create = create; open() } }
}

// 公开#148: two Main Bots that each made a "Coder" at the same time both got one.
test('Bots created with one name at the same time: one is made, the others are refused', async (t) => {
  const { call, stop, ctx } = start()
  t.after(stop)
  await call('state', {})
  const sessions = holdSessions(ctx)
  const creates = [1, 2, 3].map(() => call('create-bot', { name: 'Coder' }))
  // A rename to a name a create is still working on is refused too.
  const chief = (await call('state', {})).value.mainBotId
  const rename = await call('update-bot', { id: chief, name: 'coder' })
  sessions.release()
  const results = await Promise.all(creates)
  assert.deepEqual(results.map(result => result.ok), [true, false, false])
  assert.match(results[1].error.message, /A Bot named Coder already exists/)
  assert.equal(rename.ok, false)
  const names = (await call('state', {})).value.bots.map(bot => bot.name)
  assert.equal(names.filter(name => name.toLowerCase() === 'coder').length, 1)
})

test('copies of one Bot made at the same time get different names', async (t) => {
  const { call, stop, ctx } = start()
  t.after(stop)
  const writer = (await call('create-bot', { name: 'Writer' })).value
  const sessions = holdSessions(ctx)
  const copies = [1, 2, 3].map(() => call('duplicate-bot', { id: writer.id }))
  await until(() => sessions.waiting() === 3)
  sessions.release()
  const results = await Promise.all(copies)
  assert.deepEqual(results.map(result => result.ok), [true, true, true])
  assert.deepEqual(results.map(result => result.value.name).sort(), ['Writer copy', 'Writer copy 2', 'Writer copy 3'])
})

// 公开#199: two groups made with one name at the same time were both made, and from then
// on a Main Bot could reach neither by name.
test('groups created or renamed to one name at the same time: only one gets it', async (t) => {
  const { call, stop, ctx } = start()
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  const other = (await call('create-room', { members: [chief, writer.id], name: 'Docs' })).value
  const sessions = holdSessions(ctx)
  const creates = [1, 2].map(() => call('create-room', { members: [chief, writer.id], name: 'Ops' }))
  const rename = await call('update-room', { id: other.id, name: 'ops' })
  sessions.release()
  const results = await Promise.all(creates)
  assert.deepEqual(results.map(result => result.ok), [true, false])
  assert.match(results[1].error.message, /Another group chat is already called "Ops"/)
  assert.equal(rename.ok, false)
  const rooms = (await call('state', {})).value.rooms.map(room => room.name).sort()
  assert.deepEqual(rooms, ['Docs', 'Ops'])

  // Once the create ends, its name is no longer held for anyone else.
  const later = await call('create-room', { members: [chief, writer.id], name: 'Ops 2' })
  assert.equal(later.ok, true)
})

test('a create that fails lets its name go', async (t) => {
  const { call, stop, ctx } = start()
  t.after(stop)
  await call('state', {})
  const create = ctx.sessionController.create
  ctx.sessionController.create = async () => { throw new Error('dsh is busy') }
  assert.equal((await call('create-bot', { name: 'Coder' })).ok, false)
  ctx.sessionController.create = create
  assert.equal((await call('create-bot', { name: 'Coder' })).ok, true)
})

test('a Main Bot still wearing the whale becomes the octopus once, and the change is kept', async (t) => {
  const WHALE_TEAM = {
    ...OLD_TEAM,
    whaleStored: true,
    bots: { ...OLD_TEAM.bots, m1: { ...OLD_TEAM.bots.m1, color: 'deepseek', avatar: { shape: 'whale' } } },
  }
  const { call, stop, home } = start(WHALE_TEAM)
  t.after(stop)
  const bots = async () => Object.fromEntries((await call('state', {})).value.bots.map(bot => [bot.id, bot]))
  assert.deepEqual((await bots()).m1.avatar, { shape: 'octopus' })
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.octopusStored, true)
  assert.deepEqual(saved.bots.m1.avatar, { shape: 'octopus' })

  // The migration ran once: a look the user picks afterwards is never overwritten on the next load.
  assert.equal((await call('update-bot', { id: 'm1', avatar: { shape: 'moon' } })).ok, true)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.m1.avatar.shape, 'moon')
})

const GENIE_CLAY = { source: 'builtin', id: 'genie-clay', version: 2, sleep: true }

test('a Bot wearing the genie-cosmic pet wears genie-clay once, and the change is kept', async (t) => {
  const COSMIC_TEAM = {
    ...OLD_TEAM,
    whaleStored: true,
    octopusStored: true,
    bots: {
      ...OLD_TEAM.bots,
      w2: { ...OLD_TEAM.bots.w2, avatar: { shape: 'star', pet: { source: 'builtin', id: 'genie-cosmic', version: 2, sleep: true } } },
      t3: { id: 't3', sessionId: 't3', name: 'Fox', role: 'Plays', instructions: '', createdAt: 3, avatar: { pet: { source: 'team', id: 'genie-cosmic', version: 2 } } },
    },
  }
  const { call, stop, home } = start(COSMIC_TEAM)
  t.after(stop)
  const bots = async () => Object.fromEntries((await call('state', {})).value.bots.map(bot => [bot.id, bot]))
  const loaded = await bots()
  // The look under the pet stays; a team's own pet of the same name is the team's, not ours.
  assert.deepEqual(loaded.w2.avatar, { shape: 'star', pet: GENIE_CLAY })
  assert.deepEqual(loaded.t3.avatar, { pet: { source: 'team', id: 'genie-cosmic', version: 2 } })
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.genieClayStored, true)
  assert.deepEqual(saved.bots.w2.avatar, { shape: 'star', pet: GENIE_CLAY })

  // The migration ran once: a pet the user picks afterwards is never overwritten on the next load.
  assert.equal((await call('pet-use', { botId: 'w2', source: 'builtin', id: 'automagik' })).ok, true)
  assert.equal((await bots()).w2.avatar.pet.id, 'automagik')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.w2.avatar.pet.id, 'automagik')
})

test('a Bot wearing a builtin pet that no longer ships wears Genie instead of nothing', async (t) => {
  const RETIRED_TEAM = {
    ...OLD_TEAM,
    whaleStored: true,
    octopusStored: true,
    genieClayStored: true,
    bots: {
      ...OLD_TEAM.bots,
      m1: { ...OLD_TEAM.bots.m1, avatar: { pet: { source: 'builtin', id: 'retired', version: 2, sleep: true } } },
      w2: { ...OLD_TEAM.bots.w2, avatar: { pet: { source: 'builtin', id: 'automagik', version: 2, sleep: true } } },
    },
  }
  const { call, stop, home } = start(RETIRED_TEAM)
  t.after(stop)
  const bots = Object.fromEntries((await call('state', {})).value.bots.map(bot => [bot.id, bot]))
  assert.deepEqual(bots.m1.avatar, { pet: GENIE_CLAY })
  // A pet the plugin still ships stays.
  assert.deepEqual(bots.w2.avatar, { pet: { source: 'builtin', id: 'automagik', version: 2, sleep: true } })
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.m1.avatar, { pet: GENIE_CLAY })
})

// Genie's atlas was v1 (nine rows) before the approved full-body figure, a v2 atlas under
// the same id. A v2 atlas drawn as v1 shows the wrong cells, so a Genie kept from then is
// the Genie shipped now: on load, and when a client names the old version again.
test('a Bot that kept Genie from the atlas before the approved figure wears the Genie shipped now', async (t) => {
  const V1_TEAM = {
    ...OLD_TEAM,
    whaleStored: true,
    octopusStored: true,
    genieClayStored: true,
    bots: {
      ...OLD_TEAM.bots,
      m1: { ...OLD_TEAM.bots.m1, avatar: { shape: 'octopus', pet: { source: 'builtin', id: 'genie-clay', version: 1, sleep: true } } },
      w2: { ...OLD_TEAM.bots.w2, avatar: { pet: { source: 'builtin', id: 'genie-clay', version: 1 } } },
      t3: { id: 't3', sessionId: 't3', name: 'Fox', role: 'Plays', instructions: '', createdAt: 3, avatar: { pet: { source: 'team', id: 'genie-clay', version: 1 } } },
    },
  }
  const { call, stop, home } = start(V1_TEAM)
  t.after(stop)
  const bots = async () => Object.fromEntries((await call('state', {})).value.bots.map(bot => [bot.id, bot]))
  const loaded = await bots()
  // The id and the look under the pet stay; a team's own pet of the same name is the team's.
  assert.deepEqual(loaded.m1.avatar, { shape: 'octopus', pet: GENIE_CLAY })
  assert.deepEqual(loaded.w2.avatar, { pet: GENIE_CLAY })
  assert.deepEqual(loaded.t3.avatar, { pet: { source: 'team', id: 'genie-clay', version: 1 } })
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(saved.bots.m1.avatar, { shape: 'octopus', pet: GENIE_CLAY })
  assert.deepEqual(saved.bots.w2.avatar, { pet: GENIE_CLAY })
  // A client still holding the old look sends it back: it is kept as the shipped Genie.
  const sent = (await call('update-bot', { id: 'w2', avatar: { pet: { source: 'builtin', id: 'genie-clay', version: 1 } } })).value
  assert.deepEqual(sent.avatar, { pet: GENIE_CLAY })
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.w2.avatar, { pet: GENIE_CLAY })
})

// Oh My Claude left Automagik. Once, a Bot on a claude-code model moves to the closest pi-ai
// Claude model, keeps the old ref for a later move to acp-claude, and keeps its Session.
test('a Bot on a Claude Code model moves to pi-ai\'s Claude once, keeping the old ref and its Session', async (t) => {
  const CLAUDE_TEAM = {
    ...OLD_TEAM,
    whaleStored: true,
    octopusStored: true,
    genieClayStored: true,
    bots: {
      m1: { ...OLD_TEAM.bots.m1, lab: undefined, model: 'claude-code/opus', appliedModel: 'claude-code/opus', appliedEffort: 'high', effort: 'high' },
      w2: { ...OLD_TEAM.bots.w2, lab: undefined, model: 'claude-code-work/claude-sonnet-4-5-20250929[1m]' },
      d3: { id: 'd3', sessionId: 'd3', name: 'Coder', role: 'Codes', instructions: '', createdAt: 3, model: 'deepseek/deepseek-v4-flash', appliedModel: 'deepseek/deepseek-v4-flash' },
    },
  }
  for (const bot of Object.values(CLAUDE_TEAM.bots)) delete bot.lab
  const { call, stop, home, archived } = start(CLAUDE_TEAM, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const bots = async () => Object.fromEntries((await call('state', {})).value.bots.map(bot => [bot.id, bot]))
  const loaded = await bots()
  assert.equal(loaded.m1.model, 'anthropic/claude-opus-5-5')
  assert.equal(loaded.w2.model, 'anthropic/claude-sonnet-4-5')
  assert.equal(loaded.d3.model, 'deepseek/deepseek-v4-flash')
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.claudeCodeMoved, true)
  assert.equal(saved.bots.m1.claudeCodeModel, 'claude-code/opus')
  assert.equal(saved.bots.w2.claudeCodeModel, 'claude-code-work/claude-sonnet-4-5-20250929[1m]')
  assert.equal(saved.bots.d3.claudeCodeModel, undefined)
  // The thinking level the user picked stays; the Session's record of Claude Code goes.
  assert.equal(saved.bots.m1.effort, 'high')
  assert.notEqual(saved.bots.m1.appliedModel, 'claude-code/opus')
  // Same Sessions, none archived: the old chats stay readable.
  assert.deepEqual([saved.bots.m1.sessionId, saved.bots.w2.sessionId], ['m1', 'w2'])
  assert.deepEqual(archived, [])

  // The move ran once: a model the user picks afterwards is never overwritten on the next load.
  assert.equal((await call('update-bot', { id: 'm1', model: 'deepseek/deepseek-v4-flash' })).ok, true)
  assert.equal((await bots()).m1.model, 'deepseek/deepseek-v4-flash')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.m1.claudeCodeModel, 'claude-code/opus')
})

// #99: the team tools take a Bot's thinking level. `effort` is optional, an empty
// string returns to the model's default, and a level the model does not serve is
// refused before anything about the Bot changes.
const TOOL_REASONING = {
  'deepseek/deepseek-v4-flash': { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } },
}

test('create_bot and update_bot advertise an optional thinking level without a fixed enum', async (t) => {
  const { stop } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  for (const name of ['create_bot', 'update_bot']) {
    const schema = rt.teamTools.find(d => d.name === name).parameters
    assert.equal(schema.properties.effort?.type, 'string')
    assert.equal(schema.required?.includes('effort') ?? false, false)
    assert.equal(schema.properties.effort.enum, undefined)
  }
})

test('update_bot sets, keeps and clears the thinking level', async (t) => {
  const { call, stop, selected, sent } = start(undefined, { models: ['deepseek-v4-flash'], reasoning: TOOL_REASONING })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  await until(() => sent.some(entry => entry.sessionId === writer.id))
  const tool = args => rt.teamTools.find(d => d.name === 'update_bot').execute({ bot: 'Writer', ...args }, { agent: { id: chief } })
  const current = async () => (await call('state', {})).value.bots.find(bot => bot.id === writer.id)

  assert.equal(await tool({ effort: 'low' }), 'Updated Writer.')
  assert.equal((await current()).effort, 'low')
  await until(() => selected.at(-1)?.sessionId === writer.id && selected.at(-1).reasoningEffort === 'low')

  // Left out, the pick is kept; an empty string returns to the model's default.
  assert.equal(await tool({ instructions: 'Be concise' }), 'Updated Writer.')
  assert.equal((await current()).effort, 'low')
  assert.equal(await tool({ effort: '' }), 'Updated Writer.')
  assert.equal((await current()).effort, undefined)
})

test('update_bot checks a level against the model it names, and a failure changes nothing', async (t) => {
  const reasoning = {
    ...TOOL_REASONING,
    'deepseek/other': { reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] } },
  }
  const { call, stop, selected, sent } = start(undefined, { models: ['deepseek-v4-flash', 'other'], reasoning })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer', model: 'deepseek/deepseek-v4-flash', effort: 'low' })).value
  await until(() => sent.some(entry => entry.sessionId === writer.id))
  const tool = args => rt.teamTools.find(d => d.name === 'update_bot').execute({ bot: 'Writer', ...args }, { agent: { id: chief } })
  const current = async () => (await call('state', {})).value.bots.find(bot => bot.id === writer.id)

  // Model and level together resolve the level against the new model.
  assert.equal(await tool({ model: 'deepseek/other', effort: 'medium' }), 'Updated Writer.')
  assert.equal((await current()).model, 'deepseek/other')
  assert.equal((await current()).effort, 'medium')
  await until(() => selected.at(-1)?.sessionId === writer.id && selected.at(-1).reasoningEffort === 'medium')

  // A level the new model does not serve leaves name, model and level as they were.
  assert.match(await tool({ name: 'Renamed', model: 'deepseek/deepseek-v4-flash', effort: 'bogus' }), /^Could not update the Bot: Thinking level bogus is not available/)
  assert.equal((await current()).name, 'Writer')
  assert.equal((await current()).model, 'deepseek/other')
  assert.equal((await current()).effort, 'medium')
  // A level the kept model does not serve fails the same way.
  assert.match(await tool({ effort: 'low' }), /^Could not update the Bot: Thinking level low is not available/)
  assert.equal((await current()).effort, 'medium')
  // A model that is not served fails before anything changes too.
  assert.match(await tool({ name: 'Renamed', model: 'deepseek/nothing' }), /^Could not update the Bot: Model deepseek\/nothing is not available/)
  assert.equal((await current()).name, 'Writer')
})

test('create_bot stores a named thinking level and refuses one without a model', async (t) => {
  const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'], reasoning: TOOL_REASONING })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const exec = { agent: { id: chief } }
  const create = args => rt.teamTools.find(d => d.name === 'create_bot').execute(args, exec)
  assert.match(await create({ name: 'Writer', role: 'Write', instructions: 'Write clearly', model: 'deepseek/deepseek-v4-flash', effort: 'low' }), /^Created Writer/)
  const writer = (await call('state', {})).value.bots.find(bot => bot.name === 'Writer')
  assert.equal(writer.model, 'deepseek/deepseek-v4-flash')
  assert.equal(writer.effort, 'low')
  await until(() => sent.some(entry => entry.sessionId === writer.id))
  // A level the model does not serve leaves no Bot behind.
  assert.match(await create({ name: 'Phantom', role: 'Write', instructions: 'Write', model: 'deepseek/deepseek-v4-flash', effort: 'bogus' }), /^Could not create the Bot: Thinking level bogus is not available/)
  assert.equal((await call('state', {})).value.bots.some(bot => bot.name === 'Phantom'), false)
})

test('create_bot with a level but no resolvable model fails before a Session is made', async (t) => {
  // No models are served, so no model can be resolved and an effort has nothing to
  // resolve against.
  const { ctx, call, stop } = start(undefined, { models: [] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  let created = 0
  const create = ctx.sessionController.create
  ctx.sessionController.create = async (...args) => { created += 1; return create(...args) }
  const answer = await rt.teamTools.find(d => d.name === 'create_bot').execute({ name: 'Phantom', role: 'Write', instructions: 'Write', effort: 'low' }, { agent: { id: chief } })
  assert.match(answer, /^Could not create the Bot: Pick a model before choosing a thinking level/)
  assert.equal(created, 0)
  assert.equal((await call('state', {})).value.bots.some(bot => bot.name === 'Phantom'), false)
})

test('a non-Main Bot still cannot change another Bot\u2019s thinking level', async (t) => {
  const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'], reasoning: TOOL_REASONING })
  t.after(stop)
  await call('state', {})
  const writer = (await call('create-bot', { name: 'Writer', model: 'deepseek/deepseek-v4-flash', effort: 'high' })).value
  await until(() => sent.some(entry => entry.sessionId === writer.id))
  const exec = { agent: { id: writer.id } }
  assert.match(await rt.teamTools.find(d => d.name === 'update_bot').execute({ bot: 'Omni', effort: 'low' }, exec), /^Only the chief of staff can change another Bot/)
  // Its own level it may change.
  assert.equal(await rt.teamTools.find(d => d.name === 'update_bot').execute({ effort: 'low' }, exec), 'Updated Writer.')
  assert.equal((await call('state', {})).value.bots.find(bot => bot.id === writer.id).effort, 'low')
})

test('list_bot_models names the thinking levels of the models a Bot runs on', async (t) => {
  const { call, stop } = start(undefined, { models: ['deepseek-v4-flash', 'plain'], reasoning: TOOL_REASONING })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  await call('update-bot', { id: chief, model: 'deepseek/deepseek-v4-flash' })
  const result = await rt.teamTools.find(d => d.name === 'list_bot_models').execute({}, { agent: { id: chief } })
  assert.match(result, /deepseek\/deepseek-v4-flash.*thinking: low, high \(default: high\)/)
  assert.doesNotMatch(result.split('\n').find(line => line.includes('deepseek/plain')), /thinking/)
})

// #320: create_bot and update_bot take a photo from a local path or a data URL, and
// store it in the same data URL the settings page writes.
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)])
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`
const tempAvatarDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-avatar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('create_bot and update_bot advertise an optional photo', async (t) => {
  const { stop } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  for (const name of ['create_bot', 'update_bot']) {
    const schema = rt.teamTools.find(d => d.name === name).parameters
    assert.equal(schema.properties.avatar?.type, 'string')
    assert.equal(schema.required?.includes('avatar') ?? false, false)
    assert.match(schema.properties.avatar.description, /local image path.*data URL/)
    assert.doesNotMatch(schema.properties.avatar.description, /http/)
    assert.match(schema.properties.avatar.description, /256x256/)
  }
})

test('create_bot stores a photo, and update_bot changes and clears it', async (t) => {
  const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const dir = tempAvatarDir(t)
  const photo = join(dir, 'photo.png')
  writeFileSync(photo, PNG_BYTES)
  const exec = { agent: { id: chief } }
  assert.match(await rt.teamTools.find(d => d.name === 'create_bot').execute({ name: 'Writer', role: 'Write', instructions: 'Write', avatar: photo }, exec), /^Created Writer/)
  const writer = async () => (await call('state', {})).value.bots.find(bot => bot.name === 'Writer')
  assert.equal((await writer()).avatar.image, PNG_DATA_URL)
  const writerId = (await writer()).id
  await until(() => sent.some(entry => entry.sessionId === writerId))

  const tool = args => rt.teamTools.find(d => d.name === 'update_bot').execute({ bot: 'Writer', ...args }, exec)
  // A mime that does not match the bytes is corrected, not stored as given.
  assert.equal(await tool({ avatar: `data:image/jpeg;base64,${PNG_BYTES.toString('base64')}` }), 'Updated Writer.')
  assert.equal((await writer()).avatar.image, PNG_DATA_URL)
  // An empty string removes the photo, so the Bot shows its character again.
  assert.equal(await tool({ avatar: '' }), 'Updated Writer.')
  assert.equal((await writer()).avatar, undefined)
  // The photo can be set again after it was cleared.
  assert.equal(await tool({ avatar: PNG_DATA_URL }), 'Updated Writer.')
  assert.equal((await writer()).avatar.image, PNG_DATA_URL)
})

test('a photo through update_bot keeps the Bot\'s other avatar fields', async (t) => {
  const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const exec = { agent: { id: chief } }
  assert.match(await rt.teamTools.find(d => d.name === 'create_bot').execute({ name: 'Writer', role: 'Write', instructions: 'Write' }, exec), /^Created Writer/)
  const writer = async () => (await call('state', {})).value.bots.find(bot => bot.name === 'Writer')
  const writerId = (await writer()).id
  await until(() => sent.some(entry => entry.sessionId === writerId))
  await call('update-bot', { id: writerId, avatar: { shape: 'fox' } })
  const tool = args => rt.teamTools.find(d => d.name === 'update_bot').execute({ bot: 'Writer', ...args }, exec)
  // Setting a photo keeps the character; clearing the photo keeps it too.
  assert.equal(await tool({ avatar: PNG_DATA_URL }), 'Updated Writer.')
  assert.deepEqual((await writer()).avatar, { shape: 'fox', image: PNG_DATA_URL })
  assert.equal(await tool({ avatar: '' }), 'Updated Writer.')
  assert.deepEqual((await writer()).avatar, { shape: 'fox' })
})

test('a photo in the team\'s data is refused, and one in the team workspace there is read', async (t) => {
  const { ctx, call, stop, home } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const exec = { agent: { id: chief } }
  const tool = avatar => rt.teamTools.find(d => d.name === 'update_bot').execute({ avatar }, exec)
  writeFileSync(join(home, 'photo.png'), PNG_BYTES)
  assert.match(await tool(join(home, 'photo.png')), /is in DeepSeek Harness data, so it cannot be a Bot's photo/)
  assert.equal((await call('state', {})).value.bots.find(bot => bot.id === chief).avatar?.image, undefined)
  // The default team workspace lies in the team's data, and the Bots' own files are there.
  const workspace = ctx.workspaceRegistry.get((await call('state', {})).value.workspaceId)?.path ?? join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'photo.png'), PNG_BYTES)
  assert.match(await tool(join(workspace, 'photo.png')), /^Updated /)
  assert.equal((await call('state', {})).value.bots.find(bot => bot.id === chief).avatar.image, PNG_DATA_URL)
})

test('a photo that cannot be read changes nothing, and a non-Main Bot cannot set another Bot\'s', async (t) => {
  const { call, stop, sent } = start(undefined, { models: ['deepseek-v4-flash'] })
  t.after(stop)
  const chief = (await call('state', {})).value.mainBotId
  const dir = tempAvatarDir(t)
  const notes = join(dir, 'notes.png')
  writeFileSync(notes, 'this is not an image')
  const exec = { agent: { id: chief } }
  assert.match(await rt.teamTools.find(d => d.name === 'create_bot').execute({ name: 'Phantom', role: 'Write', instructions: 'Write', avatar: notes }, exec), /^Could not create the Bot: The avatar must be a PNG, JPEG, WebP, or GIF image/)
  assert.equal((await call('state', {})).value.bots.some(bot => bot.name === 'Phantom'), false)

  const writer = (await call('create-bot', { name: 'Writer' })).value
  await until(() => sent.some(entry => entry.sessionId === writer.id))
  const mine = { agent: { id: writer.id } }
  // Another Bot's photo is a Main Bot's to change, as its other settings are.
  assert.match(await rt.teamTools.find(d => d.name === 'update_bot').execute({ bot: 'Omni', avatar: PNG_DATA_URL }, mine), /^Only the chief of staff can change another Bot/)
  assert.equal((await call('state', {})).value.bots.find(bot => bot.id === chief).avatar?.image, undefined)
  // Its own it may set; a later bad photo leaves the good one alone.
  assert.equal(await rt.teamTools.find(d => d.name === 'update_bot').execute({ avatar: PNG_DATA_URL }, mine), 'Updated Writer.')
  assert.equal((await call('state', {})).value.bots.find(bot => bot.id === writer.id).avatar.image, PNG_DATA_URL)
  assert.match(await rt.teamTools.find(d => d.name === 'update_bot').execute({ avatar: notes }, mine), /^Could not update the Bot: The avatar must be a PNG/)
  assert.equal((await call('state', {})).value.bots.find(bot => bot.id === writer.id).avatar.image, PNG_DATA_URL)
})

test('old late-round and relay-limit fields of a group load away; calls it parked stay for the next round', async (t) => {
  const parked = [{ id: 'writer', name: 'Writer', note: 'Chief mentioned you', by: 'chief' }]
  const { call, stop, home } = start({
    version: 1,
    mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', name: 'Omni' }, writer: { id: 'writer', name: 'Writer' } },
    rooms: {
      r1: {
        id: 'r1', name: 'Ops', members: ['chief', 'writer'], mode: 'admin', admin: 'chief', named: true,
        log: [], seq: 0, seen: {}, lateRounds: 7, quietNoticed: true, quietShown: true, relays: 5, relayLimit: 4, paused: parked,
      },
    },
  })
  t.after(stop)
  const shown = (await call('state', {})).value.rooms.find(room => room.id === 'r1')
  for (const key of ['lateRounds', 'quietNoticed', 'quietShown', 'relays', 'relayLimit', 'relayLimitDefault', 'paused']) assert.equal(key in shown, false, key)
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).rooms.r1
  for (const key of ['lateRounds', 'relays', 'relayLimit']) assert.equal(key in saved, false, key)
  assert.deepEqual(saved.paused, parked)

  // A limit sent by an older client changes nothing.
  const set = await call('update-room', { id: 'r1', relayLimit: 4 })
  assert.equal(set.ok, true)
  assert.deepEqual(set.value.changes, [])
})

// #227: a team-level default model for new Bots. A create that names a model keeps it;
// the team's pick comes next, and only when it is still served. Without either, the Bot
// takes its creator's served model, as it always has.
const TEAM_MODEL = {
  version: 1,
  mainBotIds: ['chief'],
  bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', instructions: '', createdAt: 1, model: 'deepseek/deepseek-v4-pro' } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const createBotAs = async (name, args = {}, exec = { agent: { id: 'chief' } }) =>
  rt.teamTools.find(d => d.name === 'create_bot').execute({ name, role: 'R', instructions: '', ...args }, exec)
const botNamed = async name => Object.values(rt.state.bots).find(bot => bot.name === name)

test('create_bot uses a named model, then the team default, then its creator’s', async (t) => {
  const { call, stop } = start(TEAM_MODEL, { models: ['deepseek-v4-flash', 'deepseek-v4-pro'] })
  t.after(stop)
  await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash' })

  // An explicit model wins over the team default.
  assert.match(await createBotAs('Named', { model: 'deepseek/deepseek-v4-pro' }), /^Created Named/)
  assert.equal((await botNamed('Named')).model, 'deepseek/deepseek-v4-pro')

  // The team default beats the creator's model.
  assert.match(await createBotAs('Defaulted'), /^Created Defaulted/)
  assert.equal((await botNamed('Defaulted')).model, 'deepseek/deepseek-v4-flash')

  // A team default that is no longer served falls back to the creator's model.
  rt.state.prefs.defaultBotModel = 'gone/model'
  assert.match(await createBotAs('Inherited'), /^Created Inherited/)
  assert.equal((await botNamed('Inherited')).model, 'deepseek/deepseek-v4-pro')
})

test('create_bot inherits the creator’s model when no team default is set', async (t) => {
  const { stop } = start(TEAM_MODEL, { models: ['deepseek-v4-flash', 'deepseek-v4-pro'] })
  t.after(stop)
  assert.match(await createBotAs('Inherited'), /^Created Inherited/)
  assert.equal((await botNamed('Inherited')).model, 'deepseek/deepseek-v4-pro')
})

test('set-prefs stores a served default model, clears it, and refuses an unknown one', async (t) => {
  const { call, stop } = start(TEAM_MODEL, { models: ['deepseek-v4-flash', 'deepseek-v4-pro'] })
  t.after(stop)
  assert.equal((await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-flash' })).value.defaultBotModel, 'deepseek/deepseek-v4-flash')
  // A bare model id resolves to its full ref.
  assert.equal((await call('set-prefs', { defaultBotModel: 'deepseek-v4-pro' })).value.defaultBotModel, 'deepseek/deepseek-v4-pro')
  const refused = await call('set-prefs', { defaultBotModel: 'gone/model' })
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /Model gone\/model is not available/)
  assert.equal(rt.state.prefs.defaultBotModel, 'deepseek/deepseek-v4-pro')
  assert.equal('defaultBotModel' in (await call('set-prefs', { defaultBotModel: null })).value, false)
  assert.equal('defaultBotModel' in rt.state.prefs, false)
})

test('a model-less create-bot starts the Bot on the saved team default model', async (t) => {
  const { call, stop } = start(TEAM_MODEL, { models: ['deepseek-v4-flash', 'deepseek-v4-pro'] })
  t.after(stop)
  await call('set-prefs', { defaultBotModel: 'deepseek/deepseek-v4-pro' })

  // The HTTP create names no model: the team's saved pick applies, not the DSH default.
  const defaulted = (await call('create-bot', { name: 'Defaulted' })).value
  assert.equal(defaulted.model, 'deepseek/deepseek-v4-pro')

  // An explicit model still wins over the team default.
  const named = (await call('create-bot', { name: 'Named', model: 'deepseek/deepseek-v4-flash' })).value
  assert.equal(named.model, 'deepseek/deepseek-v4-flash')

  // A saved pick the catalog no longer serves falls back to the DSH default…
  rt.state.prefs.defaultBotModel = 'gone/model'
  const stale = (await call('create-bot', { name: 'Stale' })).value
  assert.equal(stale.model, 'deepseek/deepseek-v4-flash')

  // …and so does a create once the pick is cleared.
  await call('set-prefs', { defaultBotModel: null })
  const plain = (await call('create-bot', { name: 'Plain' })).value
  assert.equal(plain.model, 'deepseek/deepseek-v4-flash')
})

test('advanced/context/memory-review settings persist strictly without waking or reconfiguring a Bot', async t => {
  const { call, stop, home, sent, selected } = start({
    version: 1, mainBotIds: ['chief'], rooms: {},
    bots: { chief: { id: 'chief', name: 'Omni', role: '', instructions: '', model: 'deepseek/v4', kickoff: { text: 'held greeting', from: null } } },
  })
  t.after(stop)
  await call('state', {})
  const changed = await call('update-bot', { id: 'chief', advanced: true, contextCheckRatio: .6, contextRecentTokens: 4000, memoryReview: false })
  assert.equal(changed.ok, true)
  const saved = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.chief
  assert.equal(saved().advanced, true)
  assert.equal(saved().contextCheckRatio, .6)
  assert.equal(saved().contextRecentTokens, 4000)
  assert.equal(saved().memoryReview, false)
  assert.ok(saved().kickoff)
  assert.deepEqual([sent.length, selected.length], [0, 0])
  for (const patch of [{ advanced: 'true' }, { advanced: null }, { contextCheckRatio: .95 }, { contextRecentTokens: 0 }, { memoryReview: 1 }]) {
    const refused = await call('update-bot', { id: 'chief', role: 'must not change', ...patch })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'bot/invalid')
    assert.equal(saved().role, '')
  }
  assert.equal((await call('update-bot', { id: 'chief', advanced: false, contextCheckRatio: null, contextRecentTokens: null, memoryReview: null })).ok, true)
  assert.equal(saved().advanced, false)
  for (const key of ['contextCheckRatio', 'contextRecentTokens', 'memoryReview']) assert.equal(Object.hasOwn(saved(), key), false)
  assert.deepEqual([sent.length, selected.length], [0, 0])
})

test('a Bot wears a pet Genie ships with; a photo set after it wins, and a pet from anywhere else is refused', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  await call('state', {})
  const writer = (await call('create-bot', { name: 'Writer', role: 'Writes' })).value
  const worn = (await call('pet-use', { botId: writer.id, source: 'builtin', id: 'genie-clay' })).value
  assert.deepEqual(worn.avatar, { pet: { source: 'builtin', id: 'genie-clay', version: 2, sleep: true } })
  // A photo, uploaded over it, replaces it; a pet named outside what the team keeps is dropped.
  const photo = 'data:image/png;base64,iVBORw0KGgo='
  const pictured = (await call('update-bot', { id: writer.id, avatar: { ...worn.avatar, image: photo } })).value
  assert.deepEqual(pictured.avatar, { image: photo })
  const odd = (await call('update-bot', { id: writer.id, avatar: { pet: { source: 'codex', id: 'fox', version: 2 } } })).value
  assert.equal(odd.avatar, undefined)
  const missing = await call('pet-use', { botId: writer.id, source: 'team', id: 'nobody' })
  assert.equal(missing.ok, false)
})

const SOLVER_BY_PERSON = 'Only the person can make a Bot a Solver.'
const LOOK_INVALID = 'That look is not valid. Choose another character.'
const MAIN_ONLY = 'Could not create the Bot: Only the chief of staff can create Bots. Ask the chief of staff instead.'
const solverProfile = () => ({ role: 'Solver', instructions: solverInstructions() })

function lookRoster(t, team = OLD_TEAM, options) {
  const host = start(team, options)
  t.after(host.stop)
  const state = () => JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  const tool = (name, args, caller = 'm1') => rt.teamTools.find(item => item.name === name)
    .execute(args, { agent: { id: caller } })
  const create = t.mock.method(host.ctx.sessionController, 'create')
  return { ...host, state, tool, create }
}

const liveBots = () => structuredClone(rt.state.bots)
const botSnapshot = host => ({ disk: host.state().bots, live: liveBots() })
async function assertSameBots(host, before) {
  await rt.save()
  assert.deepEqual(host.state().bots, before.disk)
  assert.deepEqual(liveBots(), before.live)
}

function pause() {
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  return {
    entered: entered.promise,
    release: gate.resolve,
    wait: () => { entered.resolve(); return gate.promise },
  }
}

function seedReadScope(host) {
  const directory = join(host.home, 'session-read-scopes')
  const file = id => join(directory, `${createHash('sha256').update(id).digest('hex')}.json`)
  mkdirSync(directory)
  writeFileSync(file('m1'), JSON.stringify({ version: 1, id: 'm1', folder: host.home }))
  return { directory, file }
}

test('native update refuses to make a Solver from either an ordinary caller or a Main Bot', async t => {
  const host = lookRoster(t, { ...OLD_TEAM, mainBotIds: ['m1'], whaleStored: true })
  await rt.load()
  await rt.save()
  for (const [caller, target] of [['w2', {}], ['m1', { bot: rt.botOf('w2').name }]]) {
    const before = botSnapshot(host)
    const answer = await host.tool('update_bot', { ...target, ...solverProfile() }, caller)
    await assertSameBots(host, before)
    assert.equal(answer, `Could not update the Bot: ${SOLVER_BY_PERSON}`)
  }
})

test('native update allows a Solver to keep the method while editing its instructions', async t => {
  const host = lookRoster(t, { ...OLD_TEAM, bots: { ...OLD_TEAM.bots,
    w2: { ...OLD_TEAM.bots.w2, ...solverProfile(), avatar: { shape: 'frog' } } } })
  const instructions = `${solverInstructions()}\nKeep notes short.`
  assert.match(await host.tool('update_bot', { instructions }, 'w2'), /^Updated /)
  assert.equal(host.state().bots.w2.instructions, instructions)
})

test('native update refuses a photo for a Solver', async t => {
  const host = lookRoster(t, { ...OLD_TEAM, bots: { ...OLD_TEAM.bots,
    w2: { ...OLD_TEAM.bots.w2, ...solverProfile(), avatar: { shape: 'frog' } } } })
  await rt.load()
  await rt.save()
  const before = botSnapshot(host)
  const answer = await host.tool('update_bot', { avatar: PNG_DATA_URL }, 'w2')
  await assertSameBots(host, before)
  assert.equal(answer, `Could not update the Bot: ${LOOK_INVALID}`)
})

test('native create cannot make a Solver even for a Main Bot', async t => {
  const host = lookRoster(t)
  await rt.load()
  await rt.save()
  const before = botSnapshot(host)
  const answer = await host.tool('create_bot', { name: 'Candidate', ...solverProfile() })
  await assertSameBots(host, before)
  assert.equal(answer, `Could not create the Bot: ${SOLVER_BY_PERSON}`)
  assert.equal(host.create.mock.callCount(), 0)
})

for (const phase of ['folder approval', 'folder approval and deletion', 'read-scope reservation', 'workspace lookup']) {
  test(`native create rechecks its caller after ${phase}`, { timeout: 10000 }, async t => {
    const workspace = phase === 'workspace lookup' ? {} : { workspaceId: 'w-test' }
    const host = lookRoster(t, { ...OLD_TEAM, whaleStored: true, ...workspace })
    if (workspace.workspaceId !== undefined) {
      host.ctx.workspaceRegistry.get = () => ({ id: workspace.workspaceId, path: host.home })
    }
    const gate = pause()
    const args = { name: 'Candidate', role: 'Writer', instructions: 'Write notes.' }
    const scopeDir = join(host.home, 'session-read-scopes')
    let reserved
    let scopeFiles
    if (phase.startsWith('folder approval')) {
      args.work_dir = tempAvatarDir(t)
      rt.approveFolder = gate.wait
    } else if (phase === 'read-scope reservation') {
      host.ctx.sessions.get = id => id === 'm1' ? { id, header: { id } } : undefined
      const scopeFile = id => join(scopeDir, `${createHash('sha256').update(id).digest('hex')}.json`)
      mkdirSync(scopeDir, { recursive: true })
      writeFileSync(scopeFile('m1'), JSON.stringify({ version: 1, id: 'm1', folder: host.home }))
      scopeFiles = readdirSync(scopeDir).sort()
      const reserve = rt.reserveReadScope
      rt.reserveReadScope = async (...options) => {
        reserved = await reserve(...options)
        assert.equal(typeof reserved, 'string')
        assert.ok(existsSync(scopeFile(reserved)))
        await gate.wait()
        return reserved
      }
    } else {
      host.ctx.workspaceRegistry.resolveByPath = async () => { await gate.wait(); return undefined }
    }
    const workspaceCreate = t.mock.method(host.ctx.workspaceRegistry, 'create')
    await rt.load()
    await rt.save()
    const creating = host.tool('create_bot', args)
    let before
    let workspaceId
    let archives
    let saves
    try {
      await Promise.race([gate.entered, creating.then(answer => assert.fail(answer))])
      assert.equal((await host.call('set-chief', { id: 'w2' })).ok, true)
      assert.equal((await host.call('set-main', { id: 'm1', main: false })).ok, true)
      assert.equal(rt.isMain('m1'), false)
      if (phase.endsWith('deletion')) assert.equal((await host.call('delete-bot', { id: 'm1' })).ok, true)
      await rt.save()
      before = botSnapshot(host)
      workspaceId = host.state().workspaceId
      archives = structuredClone(host.archived)
      saves = t.mock.method(rt, 'save')
    } finally {
      gate.release()
    }
    const answer = await creating
    assert.equal(saves.mock.callCount(), 0)
    assert.deepEqual(host.archived, archives)
    assert.equal(host.create.mock.callCount(), 0)
    assert.equal(workspaceCreate.mock.callCount(), 0)
    await assertSameBots(host, before)
    assert.equal(host.state().workspaceId, workspaceId)
    assert.equal(answer, MAIN_ONLY)
    if (reserved !== undefined) {
      assert.equal(existsSync(join(scopeDir, `${createHash('sha256').update(reserved).digest('hex')}.json`)), false)
      assert.deepEqual(readdirSync(scopeDir).sort(), scopeFiles)
    }
  })
}

for (const hasWorkspace of [true, false]) {
  const scenario = hasWorkspace ? 'writes no reservation' : 'leaves the workspace and grants unchanged'
  test(`native create ${scenario} when the caller is lost during lineage lookup`, { timeout: 10000 }, async t => {
    const host = lookRoster(t, { ...OLD_TEAM, whaleStored: true, ...(hasWorkspace ? { workspaceId: 'w-test' } : {}) })
    if (hasWorkspace) host.ctx.workspaceRegistry.get = () => ({ id: 'w-test', path: host.home })
    const scope = seedReadScope(host)
    const gate = pause()
    const get = host.ctx.get
    host.ctx.get = name => name === 'sessionPersistence' ? { stat: async id => {
      if (id !== 'm1') return undefined
      await gate.wait()
      return { header: { id } }
    } } : get(name)
    await rt.load()
    await rt.save()
    const workspaceId = host.state().workspaceId
    const dropGrants = rt.dropAllShellGrants = t.mock.fn()
    const register = t.mock.method(host.ctx.workspaceRegistry, 'create')
    const open = fsp.open
    const scopeOpens = []
    fsp.open = (...args) => {
      if (String(args[0]).startsWith(`${scope.directory}/`) && args[1] === 'wx') scopeOpens.push(args[0])
      return open(...args)
    }
    syncBuiltinESMExports()
    t.after(() => { fsp.open = open; syncBuiltinESMExports() })
    const args = { name: 'Candidate', role: 'Writer', instructions: 'Write notes.' }
    const creating = host.tool('create_bot', args)
    let before
    let saves
    try {
      await Promise.race([gate.entered, creating.then(answer => assert.fail(answer))])
      assert.equal((await host.call('set-chief', { id: 'w2' })).ok, true)
      assert.equal((await host.call('set-main', { id: 'm1', main: false })).ok, true)
      assert.equal(rt.isMain('m1'), false)
      await rt.save()
      before = botSnapshot(host)
      saves = t.mock.method(rt, 'save')
    } finally {
      gate.release()
    }
    assert.equal(await creating, MAIN_ONLY)
    assert.equal(host.create.mock.callCount(), 0)
    assert.deepEqual(host.archived, [])
    assert.equal(saves.mock.callCount(), 0)
    if (!hasWorkspace) {
      assert.equal(rt.state.workspaceId, workspaceId, 'keep the live team workspace')
      assert.equal(host.state().workspaceId, workspaceId, 'keep the saved team workspace')
      assert.equal(dropGrants.mock.callCount(), 0)
      assert.equal(register.mock.callCount(), 1)
      const workspace = await host.ctx.workspaceRegistry.resolveByPath(rt.defaultTeamFolder())
      assert.equal(workspace?.path, rt.defaultTeamFolder())
      assert.ok(existsSync(workspace.path))
    }
    assert.deepEqual(scopeOpens, [], 'never open a reservation for writing')
    assert.deepEqual(readdirSync(scope.directory).map(name => join(scope.directory, name)), [scope.file('m1')])
    await assertSameBots(host, before)
  })
}

test('native create publishes the resolved workspace after Session allocation', { timeout: 10000 }, async t => {
  const host = lookRoster(t, { ...OLD_TEAM, whaleStored: true })
  await rt.load()
  await rt.save()
  const workspaceId = host.state().workspaceId
  const dropGrants = rt.dropAllShellGrants = t.mock.fn()
  const gate = pause()
  let place
  host.ctx.sessionController.create = async options => {
    place = options
    await gate.wait()
    return { sessionId: 'allocated' }
  }
  const creating = host.tool('create_bot', { name: 'Candidate', role: 'Writer', instructions: 'Write notes.' })
  let workspace
  try {
    await Promise.race([gate.entered, creating.then(answer => assert.fail(answer))])
    workspace = await host.ctx.workspaceRegistry.resolveByPath(rt.defaultTeamFolder())
    assert.equal(place.workspaceId, workspace.id)
    assert.equal(rt.state.workspaceId, workspaceId)
    assert.equal(host.state().workspaceId, workspaceId)
    assert.equal(dropGrants.mock.callCount(), 0)
  } finally {
    gate.release()
    await creating
  }
  assert.equal(host.state().bots.allocated.name, 'Candidate')
  assert.equal(rt.state.workspaceId, workspace.id)
  assert.equal(host.state().workspaceId, workspace.id)
  assert.equal(dropGrants.mock.callCount(), 1)
})

test('native create refuses empty, whitespace and non-string supplied photos before approval', async t => {
  const host = lookRoster(t)
  await rt.load()
  await rt.save()
  const approval = t.mock.method(rt, 'approveFolder')
  const args = { name: 'Candidate', role: 'Writer', instructions: 'Write notes.' }
  for (const avatar of ['', '   ']) {
    const before = botSnapshot(host)
    const answer = await host.tool('create_bot', { ...args, avatar })
    await assertSameBots(host, before)
    assert.match(answer, /^Could not create the Bot: Give an image path or a data URL\./)
  }
  const before = botSnapshot(host)
  await assert.rejects(host.tool('create_bot', { ...args, avatar: false }), { code: 'INVALID_ARGS' })
  await assertSameBots(host, before)
  assert.equal(approval.mock.callCount(), 0)
  assert.equal(host.create.mock.callCount(), 0)
})

test('native create treats an explicit null photo as omitted', async t => {
  const host = lookRoster(t)
  assert.match(await host.tool('create_bot', { name: 'Candidate', role: 'Writer', instructions: 'Write notes.', avatar: null }), /^Created /)
  assert.equal(host.create.mock.callCount(), 1)
  const created = Object.values(host.state().bots).find(bot => bot.id === 's1')
  assert.ok(created)
  assert.equal(created.avatar, undefined)
})

test('person create refuses unusable supplied avatars without a Bot or Session', async t => {
  const host = lookRoster(t)
  await rt.load()
  await rt.save()
  for (const profile of [solverProfile(), { role: 'Writer' }]) {
    for (const avatar of [null, {}, { shape: 'Bad!' }]) {
      const before = botSnapshot(host)
      const result = await host.call('create-bot', { name: 'Candidate', ...profile, avatar })
      await assertSameBots(host, before)
      assert.equal(result.error?.message, LOOK_INVALID)
    }
  }
  const created = await host.call('create-bot', { name: 'Candidate', role: 'Writer', avatar: { shape: 'frog' } })
  assert.equal(created.ok, true, created.error?.message)
  assert.deepEqual(host.state().bots[created.value.id].avatar, { shape: 'frog' })
  assert.equal(host.create.mock.callCount(), 1)
})

test('person create stores a Solver’s default or chosen shape and leaves an omitted ordinary avatar empty', async t => {
  const host = lookRoster(t)
  for (const [name, profile, avatar] of [
    ['Candidate one', solverProfile(), undefined],
    ['Candidate two', solverProfile(), { shape: 'frog' }],
    ['Candidate three', { role: 'Writer' }, undefined],
  ]) {
    const result = await host.call('create-bot', { name, ...profile, ...(avatar ? { avatar } : {}) })
    assert.equal(result.ok, true, result.error?.message)
    const id = result.value.id
    const expected = avatar ?? (profile.role === 'Solver' ? { shape: solverDefaultShape(id) } : undefined)
    assert.deepEqual(host.state().bots[id].avatar, expected)
  }
})

test('a refused create on an empty team does not bootstrap a Main Bot', async t => {
  const host = lookRoster(t, { version: 1, bots: {}, rooms: {}, mainBotIds: [] })
  await rt.load()
  await rt.save()
  const before = botSnapshot(host)
  const result = await host.call('create-bot', { name: 'Candidate', role: 'Writer', avatar: { shape: 'Bad!' } })
  await assertSameBots(host, before)
  assert.equal(result.error?.message, LOOK_INVALID)
  assert.deepEqual(host.state().mainBotIds, [])
  assert.deepEqual(host.state().bots, {})
  assert.equal(host.create.mock.callCount(), 0)
})

test('New Solver’s dedicated reviewer takes the ordinary create look rule', async t => {
  const host = lookRoster(t, { version: 1, bots: {}, rooms: {}, mainBotIds: [] })
  await rt.load()
  await rt.save()
  const reviewer = (name, look) => reviewerPayload({ name, look })
  const shared = await host.call('create-bot', reviewer('Candidate with Frog', { shape: 'frog', color: 'red' }))
  assert.equal(shared.ok, true, shared.error?.message)
  const frog = host.state().bots[shared.value.id]
  assert.equal(frog.role, 'Reviewer')
  assert.deepEqual(frog.avatar, { shape: 'frog' })
  assert.equal(frog.color, 'red')
  const ordinary = await host.call('create-bot', reviewer('Candidate', { shape: 'star', color: 'blue' }))
  assert.equal(ordinary.ok, true, ordinary.error?.message)
  const record = host.state().bots[ordinary.value.id]
  assert.equal(record.role, 'Reviewer')
  assert.deepEqual(record.avatar, { shape: 'star' })
  assert.equal(record.color, 'blue')
})

test('create rechecks a reviewer lost during Session allocation before publishing the Bot or section', { timeout: 10000 }, async t => {
  const host = lookRoster(t, { ...OLD_TEAM, mainBotIds: ['m1'] })
  const gate = pause()
  host.ctx.sessionController.create = async () => {
    await gate.wait()
    return { sessionId: 'allocated' }
  }
  const creating = host.call('create-bot', { name: 'Candidate', role: 'Solver', instructions: 'Plain',
    reviewerId: 'w2', section: 'Brand new', avatar: { shape: 'frog' } })
  try {
    await Promise.race([gate.entered, creating.then(result => assert.fail(JSON.stringify(result)))])
    assert.equal((await host.call('delete-bot', { id: 'w2' })).ok, true)
    await rt.save()
  } finally {
    gate.release()
  }
  const result = await creating
  assert.equal(result.ok, true, result.error?.message)
  assert.equal(result.value.id, 'allocated')
  await rt.save()
  for (const record of [host.state().bots.allocated, rt.botOf('allocated')]) {
    assert.equal(Object.hasOwn(record, 'reviewerId'), false)
    assert.equal(record.role, 'Solver')
    assert.deepEqual(record.avatar, { shape: 'frog' })
  }
  assert.equal(host.state().sections.filter(section => section.name === 'Brand new').length, 1)
  assert.ok(!host.archived.some(([id]) => id === 'allocated'))
})

test('a rejected existing-Session rename publishes neither the Bot nor its new section', async t => {
  const host = lookRoster(t, OLD_TEAM, { renameError: new Error('Rename refused') })
  await rt.load()
  await rt.save()
  const before = botSnapshot(host)
  const { titles } = host
  titles.set('existing', 'Original')
  const rename = host.ctx.sessionTitle.rename
  host.ctx.sessionTitle.rename = async (session, title) => {
    assert.equal(session.id, 'existing')
    assert.equal(title, 'Candidate')
    assert.equal(rt.botOf(session.id), undefined)
    assert.ok(!rt.state.sections?.some(section => section.name === 'Brand new'))
    await rename(session, title)
  }
  await assert.rejects(rt.createBot({ name: 'Candidate', existingSessionId: 'existing', section: 'Brand new' }), /Rename refused/)
  await assertSameBots(host, before)
  assert.ok(!host.state().sections?.some(section => section.name === 'Brand new'))
  assert.equal(titles.get('existing'), 'Original')
  assert.equal(host.create.mock.callCount(), 0)
  assert.deepEqual(host.archived, [])
})

test('a failed create rolls back its newly appended section and archives the Session', async t => {
  const host = lookRoster(t, { ...OLD_TEAM, agents: { standalone: { id: 'standalone', name: 'DSH agent' } } }, { models: ['v4'] })
  await rt.load()
  await rt.save()
  const before = botSnapshot(host)
  t.mock.method(rt, 'applyPermission', async () => { throw new Error('Permission refused') }, { times: 1 })
  await assert.rejects(rt.createBot({ name: 'Candidate', model: 'deepseek/v4', section: 'Brand new' }), /Permission refused/)
  await assertSameBots(host, before)
  assert.ok(!host.state().sections?.some(section => section.name === 'Brand new'))
  assert.deepEqual(host.archived.map(([id]) => id), ['s1'])

  const gate = pause()
  t.mock.method(rt, 'applyPermission', async () => {
    await gate.wait()
    throw new Error('Permission refused')
  }, { times: 1 })
  const creating = assert.rejects(rt.createBot({ name: 'Candidate', model: 'deepseek/v4', section: 'Brand new' }), /Permission refused/)
  let section
  try {
    await Promise.race([gate.entered, creating.then(() => assert.fail('Create ended before applying permission'))])
    section = rt.state.sections.find(entry => entry.name === 'Brand new')
    assert.equal((await host.call('set-flags', { id: 'standalone', sectionId: section.id })).ok, true)
  } finally {
    gate.release()
  }
  await creating
  await assertSameBots(host, before)
  assert.deepEqual(rt.state.sections.find(entry => entry.id === section.id), section)
  assert.deepEqual(host.state().sections.find(entry => entry.id === section.id), section)
  assert.equal(rt.state.agents.standalone.sectionId, section.id)
  assert.equal(host.state().agents.standalone.sectionId, section.id)
  assert.deepEqual(host.archived.map(([id]) => id), ['s1', 's2'])
})

for (const setup of ['reservation mismatch', 'agent resolution', 'title rename']) {
  test(`native create archives its Session and removes its reservation after ${setup} fails`, async t => {
    const host = lookRoster(t, { ...OLD_TEAM, whaleStored: true, workspaceId: 'w-test' })
    host.ctx.workspaceRegistry.get = () => ({ id: 'w-test', path: host.home })
    host.ctx.sessions.get = id => id === 'm1' ? { id, header: { id } } : undefined
    const scope = seedReadScope(host)
    let reserved
    let allocated
    host.ctx.sessionController.create = async ({ sessionId }) => {
      reserved = sessionId
      allocated = setup === 'reservation mismatch' ? 'different-session' : reserved
      return { sessionId: allocated }
    }
    const setupError = `${setup} failed`
    const resolveAgent = rt.resolveAgent
    if (setup === 'agent resolution') t.mock.method(rt, 'resolveAgent', async id => {
      if (id === allocated) throw new Error(setupError)
      return resolveAgent(id)
    })
    if (setup === 'title rename') t.mock.method(host.ctx.sessionTitle, 'rename', async () => { throw new Error(setupError) })
    await rt.load()
    await rt.save()
    const before = botSnapshot(host)
    const answer = await host.tool('create_bot', { name: 'Candidate', role: 'Writer', instructions: 'Write notes.' })
    assert.match(answer, setup === 'reservation mismatch' ? /DSH did not use the Session reserved/ : new RegExp(setupError))
    assert.equal(typeof reserved, 'string')
    assert.deepEqual(host.archived.map(([id]) => id), [allocated])
    assert.equal(existsSync(scope.file(reserved)), false)
    assert.ok(existsSync(scope.file('m1')))
    await assertSameBots(host, before)
  })
}

test('an adopted Session refuses a creator, reviewer or review guard before rename', async t => {
  const host = lookRoster(t)
  await rt.load()
  await rt.save()
  const renamed = t.mock.method(host.ctx.sessionTitle, 'rename')
  for (const options of [{ createdBy: 'm1' }, { reviewerId: 'w2' }, { reviewGuard: false }]) {
    const before = botSnapshot(host)
    await assert.rejects(rt.createBot({ name: 'Candidate', existingSessionId: 'existing', section: 'Brand new', ...options }),
      /An adopted Session takes no creator or reviewer\./)
    await assertSameBots(host, before)
  }
  assert.equal(renamed.mock.callCount(), 0)
  assert.ok(!host.state().sections?.some(section => section.name === 'Brand new'))
  assert.equal(host.create.mock.callCount(), 0)
})

test('pet-use refuses a Solver before any fetch, then installs the same pet for an ordinary Bot', async t => {
  const id = 'fixture-pet'
  const url = 'https://codex-pets.net/assets/fixture.webp'
  const sheet = Buffer.alloc(40)
  sheet.write('RIFF', 0, 'latin1')
  sheet.write('WEBP', 8, 'latin1')
  sheet.write('VP8X', 12, 'latin1')
  sheet.writeUIntLE(1536 - 1, 24, 3)
  sheet.writeUIntLE(1872 - 1, 27, 3)
  const fetch = t.mock.method(globalThis, 'fetch', async input => {
    if (input === url) return new Response(sheet)
    assert.equal(input, `https://codex-pets.net/api/pets/${id}`)
    return Response.json({ pet: { id, displayName: 'Fixture', spritesheetUrl: url } })
  })
  const host = lookRoster(t, { ...OLD_TEAM, bots: { ...OLD_TEAM.bots,
    w2: { ...OLD_TEAM.bots.w2, ...solverProfile(), avatar: { shape: 'frog' } } } })
  await rt.load()
  await rt.save()
  const before = botSnapshot(host)
  const pets = join(host.home, 'pets')
  const result = await host.call('pet-use', { botId: 'w2', source: 'market', id })
  await assertSameBots(host, before)
  assert.equal(result.error?.message, LOOK_INVALID)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(existsSync(join(pets, id)), false)
  assert.ok(!existsSync(pets) || !readdirSync(pets).some(name => name.startsWith(`.${id}.`) && name.endsWith('.tmp')))
  const ordinary = await host.call('pet-use', { botId: 'm1', source: 'market', id })
  assert.equal(ordinary.ok, true, ordinary.error?.message)
  assert.equal(fetch.mock.callCount(), 2)
  assert.deepEqual(host.state().bots.m1.avatar.pet, { source: 'team', id, version: 1 })
})

test('both Solver identities may wear a complete studio pet and reset when a shared pet is deleted', async t => {
  const { createPets } = await import('../src/host/pets.js')
  const { solverDefaultShape } = await import('../src/shared/solver-looks.js')
  const pin = { id: 'solver', version: '1.0.0', attachedAt: 'fixture', grants: [] }
  const host = lookRoster(t, { ...OLD_TEAM, bots: { ...OLD_TEAM.bots,
    w2: { ...OLD_TEAM.bots.w2, roles: [pin], avatar: { shape: 'frog' }, color: 'red' } } })
  await rt.load()
  await rt.save()
  const webp = (width, height) => {
    const bytes = Buffer.alloc(40)
    bytes.write('RIFF', 0, 'latin1')
    bytes.write('WEBP', 8, 'latin1')
    bytes.write('VP8X', 12, 'latin1')
    bytes.writeUIntLE(width - 1, 24, 3)
    bytes.writeUIntLE(height - 1, 27, 3)
    return bytes
  }
  const sheet = webp(1536, 2288), sleep = webp(1152, 208)
  const studio = { draft: 'd-0000000000000000', base: Buffer.from('base'), sheet: Buffer.from('poses') }
  const pets = createPets({ home: host.home, codexHome: join(host.home, 'fixture-library') })
  const { id } = await pets.create('Fixture creature', { description: 'A round figure', sheet, sleep, studio })
  assert.equal((await pets.adopt('team', id)).made, true)
  for (const botId of ['w2', 'm1']) {
    const worn = await host.call('pet-use', { botId, source: 'team', id })
    assert.equal(worn.ok, true, worn.error?.message)
    assert.equal(worn.value.avatar.pet.id, id)
  }
  const created = await host.call('create-bot', { name: 'Candidate', ...solverProfile(),
    avatar: { pet: { source: 'team', id, version: 1 } }, color: 'blue' })
  assert.equal(created.ok, true, created.error?.message)
  assert.equal(created.value.avatar.pet.version, 2)
  const updated = await host.call('update-bot', { id: created.value.id,
    avatar: { pet: { source: 'team', id, version: 1 } } })
  assert.equal(updated.ok, true, updated.error?.message)
  assert.equal(updated.value.avatar.pet.sleep, true)
  const deleted = await host.call('pet-delete', { id })
  assert.equal(deleted.ok, true, deleted.error?.message)
  for (const [idOfBot, color] of [['w2', 'red'], [created.value.id, 'blue']]) {
    assert.deepEqual(host.state().bots[idOfBot].avatar, { shape: solverDefaultShape(idOfBot) })
    assert.equal(host.state().bots[idOfBot].color, color)
  }
  assert.equal(host.state().bots.m1.avatar, undefined)
})

test('the host lets Bots and Solvers create and update through the shared character catalogue', async t => {
  const host = lookRoster(t)
  const shapes = Object.keys(CHARACTERS)
  for (const [name, profile] of [['Writer', { role: 'Writer' }], ['Solver', solverProfile()]]) {
    for (const [index, shape] of shapes.entries()) {
      const created = await host.call('create-bot', { name: `${name} look ${index + 1}`, ...profile, avatar: { shape }, color: 'red' })
      assert.equal(created.ok, true, `${name} ${shape}: ${created.error?.message}`)
      const id = created.value.id
      assert.deepEqual(host.state().bots[id].avatar, { shape })
      const nextShape = shapes[(index + 1) % shapes.length]
      const changed = await host.call('update-bot', { id, avatar: { shape: nextShape } })
      assert.equal(changed.ok, true, `${name} ${nextShape}: ${changed.error?.message}`)
      assert.deepEqual(host.state().bots[id].avatar, { shape: nextShape })
    }
  }
})

test('the host still refuses Solver photos, unverified pets and the reserved look', async t => {
  const host = lookRoster(t)
  const result = await host.call('create-bot', { name: 'Candidate', ...solverProfile(), avatar: { shape: 'frog' }, color: 'red' })
  assert.equal(result.ok, true, result.error?.message)
  for (const [avatar, color] of [
    [{ shape: 'frog', image: PNG_DATA_URL }, 'red'],
    [{ shape: 'frog', pet: { source: 'team', id: 'fixture', version: 1, made: true } }, 'red'],
    [{ shape: 'octopus' }, 'deepseek'],
  ]) {
    const before = botSnapshot(host)
    const create = await host.call('create-bot', { name: 'Refused candidate', ...solverProfile(), avatar, color })
    assert.equal(create.error?.message, LOOK_INVALID)
    await assertSameBots(host, before)
    const update = await host.call('update-bot', { id: result.value.id, avatar, color })
    assert.equal(update.error?.message, LOOK_INVALID)
    await assertSameBots(host, before)
  }
})

test('a Solver octopus update validates the color it would save', async t => {
  const host = lookRoster(t)
  const created = await host.call('create-bot', { name: 'Candidate', ...solverProfile(), avatar: { shape: 'frog' }, color: 'deepseek' })
  assert.equal(created.ok, true, created.error?.message)
  const { id } = created.value
  const before = botSnapshot(host)
  assert.equal(before.disk[id].color, 'deepseek')

  const avatar = { shape: 'octopus' }
  const refused = await host.call('update-bot', { id, avatar, color: 'not-a-colour' })
  assert.equal(refused.error?.message, LOOK_INVALID)
  await assertSameBots(host, before)

  const cleared = await host.call('update-bot', { id, avatar, color: null })
  assert.equal(cleared.ok, true, cleared.error?.message)
  for (const bot of [host.state().bots[id], liveBots()[id]]) {
    assert.deepEqual(bot.avatar, avatar)
    assert.equal(Object.hasOwn(bot, 'color'), false)
  }
})

test('shared host looks persist and open with the matching chooser tile pressed', async t => {
  const host = lookRoster(t)
  const code = await bundle("export { CharacterSelect } from './src/client/character-select.js'")
  const { CharacterSelect } = load(code, browser().globals)
  const actions = { updateBot: () => assert.fail('render must not save a look') }
  for (const [name, profile, shape] of [['Candidate Solver', solverProfile(), 'whale'], ['Candidate Bot', { role: 'Writer' }, 'bulb']]) {
    const result = await host.call('create-bot', { name, ...profile, avatar: { shape }, color: 'red' })
    assert.equal(result.ok, true, result.error?.message)
    const bot = host.state().bots[result.value.id]
    assert.deepEqual(bot.avatar, { shape })
    assert.equal(botLookOf(bot).shape, shape)
    const tree = CharacterSelect({ bot, actions })
    const pressed = nodes(tree).filter(node => node.props.className === 'bt-cs-tile' && node.props['aria-pressed'])
    assert.deepEqual(pressed.map(node => node.props['data-key']), [`shape:${shape}`])
    assert.ok(nodes(tree).filter(node => node.type === 'h3').every(node => node.props.children[0] !== 'Solvers'))
  }
})

function observeRoomSeat(host, id) {
  const names = new Set()
  const agent = { session: { id }, ctx: { tools: {
    register(def) { names.add(def.name); return () => names.delete(def.name) },
    restrict() { return () => {} },
  } } }
  const get = host.ctx.get
  host.ctx.get = key => key === 'agents' ? { list: () => [agent] } : get(key)
  rt.hideBotUnusedTools(agent)
  return { agent, names }
}

for (const version of [4, 5]) {
  test(`strict format ${version} keeps group membership on a refused write and retries after reopen`, async t => {
    const h = start({
      version, revision: 7, autoStamp: 7, stateActivations: ['w1-registry-pin-v1'],
      mainBotIds: ['a'], bots: {
        a: { id: 'a', name: 'Chief', sessionId: 'a', createdAt: 1 },
        b: { id: 'b', name: 'Member', sessionId: 'b', createdAt: 2 },
        c: { id: 'c', name: 'Other', sessionId: 'c', createdAt: 3 },
      },
      rooms: { r: { id: 'r', name: 'Team', named: true, members: ['a', 'b', 'c'], admin: 'a', sessions: { b: 'seat-b' } } },
      ...(version === 5 ? { connectors: { service: { custom: { env: {
        TOKEN: { enc: 'v1', kid: '1'.repeat(16), iv: 'AAAAAAAAAAAAAAAA', data: 'YQ==',
          tag: 'AAAAAAAAAAAAAAAAAAAAAA==', parts: [null] },
      } } } } } : {}),
    })
    t.after(h.stop)
    await rt.load()
    const path = join(h.home, 'state.json')
    const before = readFileSync(path)
    const live = rt.roomOf('r')
    const seat = observeRoomSeat(h, 'seat-b')
    const tools = [...seat.names]
    assert.ok(tools.includes('show_view'))
    const write = fsp.writeFile
    let injected = 0
    let replacement
    const restore = () => { fsp.writeFile = write; syncBuiltinESMExports() }
    t.after(restore)
    fsp.writeFile = async (target, ...args) => {
      if (typeof target === 'string' && target.startsWith(path + '.') && target.endsWith('.tmp')) {
        injected++
        if (!replacement) throw new Error('injected room write refusal')
        const result = await write(target, ...args)
        writeFileSync(path, replacement)
        return result
      }
      return write(target, ...args)
    }
    syncBuiltinESMExports()
    const remove = { id: 'r', remove: ['b'] }
    try {
      assert.equal((await h.call('update-room', remove)).ok, false)
      assert.equal(injected, 1)
      assert.deepEqual(readFileSync(path), before)
      assert.deepEqual(live.members, ['a', 'b', 'c'])
      assert.equal(live.sessions.b, 'seat-b')
      assert.deepEqual([...seat.names], tools)
      replacement = Buffer.from(JSON.stringify({ ...JSON.parse(before), revision: 81, autoStamp: 81, prefs: { accent: 'replacement' } }))
      assert.equal((await h.call('update-room', remove)).ok, false)
      assert.deepEqual(readFileSync(path), replacement)
      assert.deepEqual(rt.roomOf('r').members, ['a', 'b', 'c'])
      assert.deepEqual([...seat.names], tools)
    } finally { restore() }
    await h.stop()
    const reopened = start(JSON.parse(replacement))
    t.after(reopened.stop)
    await rt.load()
    assert.deepEqual(rt.roomOf('r').members, ['a', 'b', 'c'])
    assert.equal(JSON.parse(readFileSync(join(reopened.home, 'state.json'))).version, version)
    const reopenedSeat = observeRoomSeat(reopened, 'seat-b')
    assert.deepEqual([...reopenedSeat.names], tools)
    assert.equal((await reopened.call('update-room', remove)).ok, true)
    assert.equal(reopenedSeat.names.size, 0)
    assert.deepEqual(rt.roomOf('r').members, ['a', 'c'])
    assert.deepEqual(JSON.parse(readFileSync(join(reopened.home, 'state.json'))).rooms.r.members, ['a', 'c'])
    const reopenPath = join(reopened.home, 'state.json')
    const replaceMembers = async (revision, includeSeat) => {
      const next = JSON.parse(readFileSync(reopenPath))
      next.revision = next.autoStamp = revision
      next.rooms.r.members = includeSeat ? ['a', 'b', 'c'] : ['a', 'c']
      next.rooms.r.sessions = includeSeat ? { b: 'seat-b' } : {}
      writeFileSync(reopenPath, JSON.stringify(next))
      await rt.refresh()
    }
    await replaceMembers(100, true)
    assert.deepEqual([...reopenedSeat.names], tools)
    await replaceMembers(101, false)
    assert.equal(reopenedSeat.names.size, 0)

    await replaceMembers(102, true)
    const sync = rt.syncScopedTools
    rt.syncScopedTools = () => {
      if (!rt.roomOf('r').members.includes('b')) throw new Error('injected scope synchronization failure')
      sync()
    }
    try {
      assert.equal((await reopened.call('update-room', remove)).ok, false)
      assert.deepEqual(rt.roomOf('r').members, ['a', 'c'])
      assert.deepEqual(JSON.parse(readFileSync(reopenPath)).rooms.r.members, ['a', 'c'])
      const guard = reopened.ctx.listeners.get('tools/execute').find(fn => fn.name === 'omniTaskGuard')
      let executed = 0
      await assert.rejects(guard({ name: 'show_view', agent: reopenedSeat.agent }, async () => { executed++ }), /no longer belongs/)
      assert.equal(executed, 0)
    } finally { rt.syncScopedTools = sync }

  })
}

test('owner chief and legacy Main routes write one chief-first mirror', async t => {
  const h = start({
    version: 2, mainBotIds: ['a', 'b'], bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Beta', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Gamma', sessionId: 'c', createdAt: 3 },
    },
  })
  t.after(h.stop)
  await rt.load()
  const saved = () => JSON.parse(readFileSync(join(h.home, 'state.json')))
  assert.equal(saved().positions, 1)
  assert.equal(saved().chiefId, 'a')
  assert.ok(!Object.hasOwn(saved().bots.a, 'roles'))
  assert.equal(rt.legacyTaskAuthority('a'), true)
  assert.equal(rt.legacyTaskAuthority('b'), true)
  assert.equal(rt.legacyTaskAuthority('c'), false)
  assert.equal((await h.call('set-main', { id: 'b', main: false })).ok, true)
  assert.deepEqual(saved().legacyTaskStart, ['a'])
  assert.equal((await h.call('set_main', { id: 'b' })).ok, true)
  assert.equal(rt.legacyTaskAuthority('b'), false)
  assert.equal((await h.call('set_main', { id: 'c' })).ok, true)
  assert.equal(saved().chiefId, 'a')
  assert.deepEqual(saved().mainBotIds, ['a', 'b', 'c'])
  assert.equal(rt.legacyTaskAuthority('c'), false)
  const refused = await h.call('set-main', { id: 'a', main: false })
  assert.equal(refused.ok, false)
  const changed = await h.call('set_chief', { id: 'c' })
  assert.equal(changed.ok, true, JSON.stringify(changed))
  assert.equal(changed.value.chiefId, 'c')
  assert.deepEqual(changed.value.mainBotIds, ['c', 'a', 'b'])
  assert.equal(changed.value.bots.find(bot => bot.id === 'c').chief, true)
  assert.equal(saved().chiefId, 'c')
  assert.deepEqual(saved().positionsFrom.mainBotIds, ['a', 'b'])
  const bytes = readFileSync(join(h.home, 'state.json'))
  const backup = saved().positionsFrom.source.file
  const original = readFileSync(join(h.home, backup))
  await h.stop()
  const reopened = start(bytes)
  t.after(reopened.stop)
  writeFileSync(join(reopened.home, backup), original, { mode: 0o600 })
  await rt.load()
  assert.equal(rt.legacyTaskAuthority('a'), true)
  assert.equal(rt.legacyTaskAuthority('b'), false)
})

test('owner Omni preparation binds the approved Bot and switches to the durable attempt', async t => {
  const h = start({
    version: 2, mainBotIds: ['a'], bots: {
      a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Beta', sessionId: 'b', createdAt: 2, denyTools: ['read'], computer: { level: 'foreground' } },
    },
  })
  t.after(h.stop)
  await rt.load()
  const saved = () => JSON.parse(readFileSync(join(h.home, 'state.json')))
  assert.equal(saved().positions, 1)
  let accepted
  let serving = false
  let identity = { version: '1.0.0', source: 'fixture-source', archive: 'fixture-archive' }
  const service = {
    omniNamed: () => false,
    operatorPolicyIdentity: () => identity,
    prepareOperator: request => { accepted = request; return true },
    operatorPolicyReady: (attempt, policy) => serving && attempt === accepted.linkAttempt && policy.botId === accepted.botId,
  }
  const get = h.ctx.get
  h.ctx.get = name => name === 'omniChannels' ? service : get(name)
  const unregister = rt.hooks.role({ id: 'omni', name: 'Omni', version: '1.0.0', tools: [] })
  const request = { botId: 'b', switches: { terminal: false, files: false, computerUse: 'off' }, linkAttempt: 'fixture-attempt' }
  const path = join(h.home, 'state.json')
  const original = readFileSync(path)
  const refused = await h.call('prepare-omni-operator', request)
  assert.equal(refused.ok, true, JSON.stringify(refused))
  const write = fsp.writeFile
  fsp.writeFile = async (file, ...args) => {
    if (String(file).startsWith(path + '.') && String(file).endsWith('.tmp')) throw new Error('injected handoff write refusal')
    return write(file, ...args)
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(rt.commitOmniOperator(refused.value.token, request.linkAttempt), /injected handoff/)
  } finally {
    fsp.writeFile = write
    syncBuiltinESMExports()
  }
  assert.deepEqual(readFileSync(path), original)
  assert.equal(rt.botOf('b').computer.level, undefined)
  assert.equal(rt.botOf('b').shell, undefined)
  assert.equal(rt.omniRolePolicyReady('b'), false)
  const prepared = await h.call('prepare-omni-operator', request)
  assert.equal(prepared.ok, true, JSON.stringify(prepared))
  assert.deepEqual(accepted, request)
  assert.equal(saved().omniOperator, undefined)
  assert.equal(rt.omniRolePolicyReady('b'), false)
  await assert.rejects(rt.commitOmniOperator(prepared.value.token, 'wrong-attempt'), /Prepare/)
  assert.deepEqual(await rt.commitOmniOperator(prepared.value.token, request.linkAttempt), { botId: 'b' })
  assert.equal(saved().omniOperator.botId, 'b')
  assert.equal(saved().bots.b.shell, false)
  assert.equal(saved().bots.b.computer.level, undefined)
  assert.equal(saved().bots.b.permissionRev, 1)
  assert.deepEqual(saved().omniOperator.provider, identity)
  assert.ok(saved().bots.b.denyTools.includes('read'))
  assert.equal(saved().bots.b.roles[0].id, 'omni')
  assert.equal(rt.omniRolePolicyReady('a'), false)
  assert.equal(rt.omniRolePolicyReady('b'), false)
  serving = true
  assert.equal(rt.omniRolePolicyReady('b'), true)
  await assert.rejects(rt.commitOmniOperator(prepared.value.token, request.linkAttempt), /Prepare/)
  identity = { ...identity, version: '1.0.1' }
  assert.equal(rt.omniRolePolicyReady('b'), false)
  unregister()
  rt.hooks.role({ id: 'omni', name: 'Omni', version: '1.0.1', tools: [] })
  const retry = { ...request, linkAttempt: 'fixture-new-attempt' }
  const again = await h.call('prepare-omni-operator', retry)
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(rt.omniRolePolicyReady('b'), false)
  await rt.commitOmniOperator(again.value.token, retry.linkAttempt)
  assert.equal(rt.omniRolePolicyReady('b'), true)
  assert.equal(saved().bots.b.roles.length, 1)
  assert.deepEqual(saved().omniOperator.provider, identity)
  assert.equal(saved().omniOperator.version, '1.0.1')

  assert.equal((await h.call('delete-bot', { id: 'b' })).ok, true)
  assert.equal(rt.omniRolePolicyReady('b'), false)
  const successor = { ...request, botId: 'a', linkAttempt: 'fixture-successor-attempt' }
  const next = await h.call('prepare-omni-operator', successor)
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.equal(rt.omniRolePolicyReady('a'), false)
  await rt.commitOmniOperator(next.value.token, successor.linkAttempt)
  assert.equal(saved().omniOperator.botId, 'a')
  assert.equal(rt.omniRolePolicyReady('a'), true)
})

async function operatorFixture(t) {
  const h = start({ version: 2, mainBotIds: ['a'], bots: {
    a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Beta', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Gamma', sessionId: 'c', createdAt: 3 },
  } })
  t.after(h.stop)
  await rt.load()
  const service = {
    omniNamed: () => false,
    operatorPolicyIdentity: () => ({ version: '1', source: 'fixture', archive: 'fixture' }),
    prepareOperator: () => true,
    operatorPolicyReady: () => true,
  }
  const get = h.ctx.get
  h.ctx.get = key => key === 'omniChannels' ? service : get(key)
  rt.hooks.role({ id: 'omni', name: 'Omni', version: '1.0.0', tools: [] })
  const prepare = (botId, linkAttempt) => h.call('prepare-omni-operator', {
    botId, linkAttempt, switches: { terminal: false, files: false, computerUse: 'off' },
  })
  const handoff = async (botId, attempt) => {
    const reply = await prepare(botId, attempt)
    assert.equal(reply.ok, true, JSON.stringify(reply))
    return rt.commitOmniOperator(reply.value.token, attempt)
  }
  return { h, service, prepare, handoff, path: join(h.home, 'state.json') }
}

test('Omni handoff stays incomplete after a revision-only roster adoption', async t => {
  const { handoff, path } = await operatorFixture(t)
  const apply = rt.applyToolDeny
  rt.applyToolDeny = async () => { throw new Error('injected unfinished containment') }
  await assert.rejects(handoff('b', 'partial'), /unfinished containment/)
  rt.applyToolDeny = apply
  assert.equal(rt.omniRolePolicyReady('b'), false)
  const raw = JSON.parse(readFileSync(path))
  raw.autoStamp = ++raw.revision
  writeFileSync(path, JSON.stringify(raw))
  const previous = rt.state.omniOperator
  await rt.refresh()
  assert.notEqual(rt.state.omniOperator, previous)
  assert.equal(rt.omniRolePolicyReady('b'), false)
  await handoff('b', 'retry')
  assert.equal(rt.omniRolePolicyReady('b'), true)
})

test('adopting a second Omni pin holds the operator until the pin is removed', async t => {
  const { handoff, path } = await operatorFixture(t)
  await handoff('a', 'first')
  assert.equal(rt.omniRolePolicyReady('a'), true)
  const adoptRoles = async roles => {
    const saved = JSON.parse(readFileSync(path))
    saved.bots.c.roles = roles
    saved.autoStamp = ++saved.revision
    writeFileSync(path, JSON.stringify(saved))
    await rt.refresh()
    assert.deepEqual(rt.botOf('c').roles, roles)
  }
  const pin = { id: 'omni', version: '1.0.0', attachedAt: '2026-01-01T00:00:00.000Z', grants: [] }
  for (const other of [{ ...pin, source: 'registry' }, pin]) {
    await adoptRoles([other])
    assert.equal(rt.omniRolePolicyReady('a'), false)
    await adoptRoles([])
    assert.equal(rt.omniRolePolicyReady('a'), true)
  }
})

test('only an Omni handoff can move the operator pin and the prior Bot keeps its restrictions', async t => {
  const { h, service, prepare, handoff, path } = await operatorFixture(t)
  rt.hooks.role({ id: 'xrole', name: 'X', version: '1.0.0', tools: [] })
  await rt.attachRole('a', 'xrole')
  const originalRoles = structuredClone(rt.botOf('a').roles)
  await handoff('a', 'first')
  const before = readFileSync(path)
  assert.equal((await h.call('role-attach', { id: 'b', role: 'omni' })).ok, false)
  assert.deepEqual(readFileSync(path), before)
  await rt.attachRole('c', 'omni')
  assert.equal(rt.omniRolePolicyReady('a'), false)
  await rt.detachRole('c', 'omni')
  assert.equal(rt.omniRolePolicyReady('a'), true)
  service.operatorPolicyIdentity = () => ({ version: '2', source: 'fixture', archive: 'updated' })
  const pending = await prepare('b', 'contested')
  assert.equal(pending.ok, true)
  await rt.attachRole('c', 'omni')
  const contested = readFileSync(path)
  const refused = await prepare('b', 'competing')
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /Detach the existing Omni role/)
  await assert.rejects(rt.commitOmniOperator(pending.value.token, 'contested'), /Detach the existing Omni role/)
  assert.deepEqual(readFileSync(path), contested)
  await rt.detachRole('c', 'omni')
  await handoff('b', 'second')
  const state = JSON.parse(readFileSync(path))
  assert.deepEqual(state.bots.a.roles, originalRoles)
  assert.deepEqual(rt.botOf('a').roles, originalRoles)
  assert.equal(await rt.save({ required: true }), true)
  assert.deepEqual(JSON.parse(readFileSync(path)).bots.a.roles, originalRoles)
  assert.equal(state.bots.a.shell, false)
  assert.equal(rt.hasCommittedRole('a', 'omni'), false)
  assert.equal(rt.hasRole('a', 'omni'), false)
  assert.equal(rt.omniRolePolicyReady('b'), true)
  assert.equal((await h.call('role-detach', { id: 'b', role: 'omni' })).ok, true)
  assert.equal(rt.omniRolePolicyReady('b'), false)
})

test('Omni handoff requires provider-owned methods and supplies a frozen policy copy', async t => {
  const { service, prepare, handoff } = await operatorFixture(t)
  const methods = { ...service }
  Object.setPrototypeOf(service, methods)
  for (const name of ['operatorPolicyIdentity', 'prepareOperator']) {
    delete service[name]
    assert.equal((await prepare('a', name)).ok, false, name)
    service[name] = methods[name]
  }
  await handoff('a', 'owned')
  delete service.operatorPolicyReady
  assert.equal(rt.omniRolePolicyReady('a'), false)
  let received
  service.operatorPolicyReady = (_attempt, policy) => { received = policy; return true }
  assert.equal(rt.omniRolePolicyReady('a'), true)
  assert.notEqual(received, rt.state.omniOperator)
  assert.notEqual(received.provider, rt.state.omniOperator.provider)
  assert.ok(Object.isFrozen(received) && Object.isFrozen(received.provider))
})

// RFC 0050 amendment: the chief is never a legacy operator; a kind omni Bot carries the coverage.
test('linked legacy Omni keeps durable coverage after provider disappearance', async t => {
  const h = start({ version: 2, mainBotIds: ['a'], bots: {
    a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1, shell: true, denyTools: ['bash'], computer: { level: 'view' } },
    b: { id: 'b', name: 'Beta', sessionId: 'b', createdAt: 2 },
    o: { id: 'o', name: 'Omni', sessionId: 'o', createdAt: 3, kind: 'omni', shell: true, computer: { level: 'view' } },
  } })
  t.after(h.stop)
  let provider = { omniNamed: () => true }
  const get = h.ctx.get
  h.ctx.get = name => name === 'omniChannels' ? provider : get(name)
  await rt.load()
  const path = join(h.home, 'state.json')
  const saved = () => JSON.parse(readFileSync(path))
  assert.equal(saved().positions, 1)
  assert.deepEqual(saved().positionsFrom.omni.operators, ['o'])
  assert.deepEqual(saved().bots.a.denyTools, ['bash'])
  assert.equal(saved().bots.a.legacyOmniDenials, undefined)
  assert.equal(saved().bots.o.shell, true)
  assert.equal(saved().bots.o.computer.level, 'view')
  assert.ok(saved().bots.o.denyTools.includes('bash'))
  assert.equal(rt.legacyTaskAuthority('a'), false)
  const before = readFileSync(path)
  assert.equal((await h.call('set-chief', { id: 'b' })).ok, false)
  assert.deepEqual(readFileSync(path), before)
  provider = undefined
  assert.equal(rt.recordedOmniOperator('a'), false)
  assert.equal(rt.recordedOmniOperator('o'), true)
  assert.equal(rt.effectiveBotSwitches(rt.botOf('o')).files, false)
  const withoutBash = saved().bots.o.denyTools.filter(name => name !== 'bash')
  for (const patch of [{ switches: { files: true } }, { denyTools: [] }, { denyTools: null }, { denyTools: withoutBash }, { name: 'Omni', denyTools: [] }, { name: 'Omni', denyTools: withoutBash }]) {
    assert.equal((await h.call('update-bot', { id: 'o', ...patch })).ok, false)
  }
  assert.deepEqual(readFileSync(path), before)
})

const omniRetrySeed = () => ({
  version: 2, revision: 7, autoStamp: 7, capabilities: { items: {} },
  whaleStored: true, octopusStored: true, genieClayStored: true, claudeCodeMoved: true,
  reviewGuardMigrated: true, guardGroupMigrated: true, mainBotIds: ['a', 'b'], rooms: {}, agents: {}, prefs: {},
  bots: { a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1 }, b: { id: 'b', name: 'Beta', sessionId: 'b', createdAt: 2 }, c: { id: 'c', name: 'Gamma', sessionId: 'c', createdAt: 3 } },
})

test('late Omni registration retries durable positions and refreshes resolved tool scopes', async t => {
  // RFC 0050 amendment: the scopes narrow for the kind omni Bot, never for the chief.
  const seed = omniRetrySeed()
  seed.bots.c.kind = 'omni'
  const h = start(seed, { config: { omni: { url: 'http://127.0.0.1:1' } } })
  t.after(h.stop)
  let provider
  const installed = { omniNamed: () => true }
  const served = ['bash', 'office_render', 'start_task', 'fixture_noop']
  const masks = new Set()
  const scoped = id => {
    const held = new Set()
    return { held, agent: { id, session: { id }, ctx: { tools: {
      restrict({ deny }) {
        for (const name of deny) held.add(name)
        masks.add(held)
        return () => masks.delete(held)
      },
    } } } }
  }
  const omni = scoped('c')
  const chief = scoped('a')
  const agent = omni.agent
  const hidden = name => omni.held.has(name) && masks.has(omni.held)
  const get = h.ctx.get
  h.ctx.get = name => name === 'omniChannels' ? provider : name === 'agents' ? { list: () => [omni.agent, chief.agent] } : get(name)
  h.ctx.tools.view = () => ({ restrictableNames: served, knownNames: served })
  h.ctx.tools.schemas = () => served.filter(name => !hidden(name)).map(name => ({ name }))
  const path = join(h.home, 'state.json')
  await rt.load()
  const original = readFileSync(path)
  assert.equal(JSON.parse(original).version, 2)
  assert.equal(rt.positionReadiness(), 'unknown-omni-linkage')
  assert.equal(rt.isMain('a'), true)
  assert.equal(rt.omniPolicyUnavailable('a'), false)
  await rt.refresh()
  assert.deepEqual(readFileSync(path), original)
  assert.equal(hidden('bash'), false)

  const proof = rt.stateWriteProof
  rt.stateWriteProof = () => 'held'
  provider = installed
  await h.ctx.emitAsync('internal/service', 'omniChannels')
  assert.deepEqual(readFileSync(path), original)
  assert.equal(rt.positionReadiness(), 'unknown-omni-linkage')
  rt.stateWriteProof = proof
  let observerNames
  const stopObserving = rt.onSaved(() => {
    if (rt.state.positions === 1) observerNames = h.ctx.tools.schemas().map(row => row.name)
  })
  await h.ctx.emitAsync('internal/service', 'omniChannels')
  stopObserving()
  assert.deepEqual(observerNames, ['fixture_noop'])
  assert.equal(rt.positionReadiness(), null)
  const committed = readFileSync(path)
  const snapshot = JSON.parse(committed)
  assert.equal(snapshot.chiefId, 'a')
  assert.equal(snapshot.positions, 1)
  assert.deepEqual(snapshot.positionsFrom.omni.operators, ['c'])
  assert.equal(snapshot.bots.a.legacyOmniDenials, undefined)
  for (const name of ['bash', 'office_render', 'start_task']) assert.equal(chief.held.has(name), false, name)
  for (const name of ['bash', 'office_render', 'start_task']) assert.equal(hidden(name), true, name)
  assert.equal(hidden('fixture_noop'), false)
  const guard = h.ctx.listeners.get('tools/execute')[0]
  const taskGuard = h.ctx.listeners.get('tools/execute').find(fn => fn.name === 'omniTaskGuard')
  let dispatched = 0
  const noEffect = async () => { dispatched++; return 'ran' }
  const exec = name => ({ name, agent, callId: 'fixture', arguments: {} })
  await assert.rejects(guard(exec('bash'), noEffect), /bash/)
  await assert.rejects(guard(exec('office_render'), noEffect), /office_render/)
  assert.equal(await guard(exec('fixture_noop'), noEffect), 'ran')
  assert.equal(dispatched, 1)
  await assert.rejects(taskGuard(exec('start_task'), noEffect), /Omni policy/)
  assert.match(await h.ctx.registeredTools.get('start_task').execute({ title: '', instructions: '' }, exec('start_task')), /did not start/)
  provider = undefined
  await h.ctx.emitAsync('internal/service', 'omniChannels')
  for (const name of ['bash', 'office_render', 'start_task']) assert.equal(hidden(name), true, name)
  await assert.rejects(guard(exec('bash'), noEffect))
  await assert.rejects(taskGuard(exec('start_task'), noEffect), /Omni policy/)
  assert.match(await h.ctx.registeredTools.get('start_task').execute({ title: '', instructions: '' }, exec('start_task')), /did not start/)
  assert.equal(dispatched, 1)
  provider = installed
  await h.ctx.emitAsync('internal/service', 'omniChannels')
  for (const name of ['bash', 'office_render', 'start_task']) assert.equal(hidden(name), true, name)
  assert.deepEqual(readFileSync(path), committed)
})

test('deferred Main writes preserve the live Omni operator set at queue and rename', async t => {
  const h = start(omniRetrySeed())
  t.after(h.stop)
  let linked = true
  const provider = { omniNamed: () => linked }
  const get = h.ctx.get
  h.ctx.get = name => name === 'omniChannels' ? provider : get(name)
  rt.stateWriteProof = () => 'held'
  await rt.load()
  assert.equal(rt.state.positions, undefined)
  const path = join(h.home, 'state.json')
  const initial = readFileSync(path)
  for (const [endpoint, body] of [['set-main', { id: 'c' }], ['set_main', { id: 'c', replace: 'a' }], ['set-chief', { id: 'c' }]]) {
    const refused = await h.call(endpoint, body)
    assert.equal(refused.ok, false)
    assert.match(refused.error.message, /Update Omni or unlink/)
    assert.deepEqual(readFileSync(path), initial)
    assert.deepEqual(rt.state.mainBotIds, ['a', 'b'])
  }
  assert.equal((await h.call('set-chief', { id: 'b' })).ok, true)
  assert.deepEqual(rt.state.mainBotIds, ['b', 'a'])
  const before = readFileSync(path)
  linked = false
  const write = fsp.writeFile
  const restore = () => { fsp.writeFile = write; syncBuiltinESMExports() }
  t.after(restore)
  fsp.writeFile = async (target, ...args) => {
    const value = await write(target, ...args)
    if (typeof target === 'string' && target.startsWith(path + '.') && target.endsWith('.tmp')) linked = true
    return value
  }
  syncBuiltinESMExports()
  try {
    const outcome = await h.call('set-main', { id: 'c' })
    assert.equal(outcome.ok, false)
    assert.match(outcome.error.message, /Update Omni or unlink/)
    assert.deepEqual(readFileSync(path), before)
    assert.deepEqual(rt.state.mainBotIds, ['b', 'a'])
  } finally { restore() }
  linked = false
  const legacy = h.ctx.registeredTools.get('start_task')
  assert.match(await legacy.execute({ title: '', instructions: '' }, { agent: { id: 'b' } }), /needs a title and instructions/)
  assert.equal((await h.call('set-main', { id: 'c' })).ok, true)
  assert.deepEqual(rt.state.mainBotIds, ['b', 'a', 'c'])
})

test('incumbent reselect and the post-save retry share one positions publication', async t => {
  const config = { omni: { url: 'http://127.0.0.1:1' } }
  const prepared = start(omniRetrySeed(), { config })
  t.after(prepared.stop)
  await rt.load()
  await rt.save()
  const seed = JSON.parse(readFileSync(join(prepared.home, 'state.json')))
  await prepared.stop()
  seed.connectors = { local: { custom: { env: { TOKEN: 'synthetic-reselect-marker-27583' } } } }
  const host = start(seed, { config, vault: true })
  t.after(host.stop)
  const path = join(host.home, 'state.json')
  await rt.load()
  const get = host.ctx.get
  host.ctx.get = name => name === 'omniChannels' ? { omniNamed: () => false } : get(name)
  await host.ctx.emitAsync('internal/service', 'omniChannels')
  assert.equal(rt.positionReadiness(), 'credentials-unsealed')

  const observed = []
  t.after(rt.onSaved(() => observed.push(readFileSync(path))))
  const write = fsp.writeFile
  const pause = t.mock.method(fsp, 'writeFile', async (target, bytes, ...args) => {
    if (String(target).startsWith(path + '.') && JSON.parse(bytes).positions === 1) {
      await new Promise(resolve => setImmediate(resolve))
    }
    return write(target, bytes, ...args)
  })
  syncBuiltinESMExports()
  try {
    assert.equal((await host.call('set-chief', { id: 'a' })).ok, true)
  } finally { pause.mock.restore(); syncBuiltinESMExports() }
  assert.equal(rt.chiefOf(), 'a')
  assert.equal(rt.legacyTaskAuthority('a'), true)
  assert.equal(await rt.save({ required: true }), true)
  const [sealed, activation, ordinary] = observed.map(bytes => JSON.parse(bytes))
  assert.equal(observed.length, 3)
  assert.equal(sealed.version, 3)
  assert.equal(sealed.connectors.local.custom.env.TOKEN.enc, 'v1')
  assert.equal(activation.positions, 1)
  assert.equal(ordinary.revision, activation.revision + 1)
  const backups = readdirSync(host.home).filter(name => name.startsWith('state.json.pre-positions-'))
  assert.deepEqual({
    backups, refusedStage: host.warnings.some(line => /Bot positions were not committed/.test(line)),
  }, { backups: [activation.positionsFrom.source.file], refusedStage: false })
  assert.deepEqual(readFileSync(join(host.home, backups[0])), observed[0])
})

test('positions wait for an owner save to seal the exact connector preimage', async t => {
  const marker = 'synthetic-inline-marker-13791'
  const config = { omni: { url: 'http://127.0.0.1:1' } }
  const prepared = start(omniRetrySeed(), { config })
  t.after(prepared.stop)
  await rt.load()
  await rt.save()
  const seed = JSON.parse(readFileSync(join(prepared.home, 'state.json')))
  await prepared.stop()
  seed.connectors = { local: { custom: { name: 'Local', command: 'unused', env: { TOKEN: marker } } } }
  const h = start(seed, { config, vault: true })
  t.after(h.stop)
  const path = join(h.home, 'state.json')
  const backups = () => readdirSync(h.home).filter(name => name.startsWith('state.json.pre-positions-'))
  const before = readFileSync(path)
  assert.equal(before.includes(marker), true)
  await rt.load()
  assert.equal(readFileSync(path).equals(before), true)
  assert.equal(rt.positionReadiness(), 'unknown-omni-linkage')
  const get = h.ctx.get
  h.ctx.get = name => name === 'omniChannels' ? { omniNamed: () => false } : get(name)
  await h.ctx.emitAsync('internal/service', 'omniChannels')
  assert.equal(rt.positionReadiness(), 'credentials-unsealed')
  assert.match(rt.positionCredentialReason(), /Save the Bot team to seal it/)
  assert.equal(readFileSync(path).equals(before), true)
  assert.deepEqual(backups(), [])
  assert.equal(rt.legacyTaskAuthority('a'), false)

  // Use the ordinary connector owner path. Capture the sealed preimage before
  // the next roster refresh has a chance to commit positions.
  let activations = 0
  const stopObserving = rt.onSaved(() => { if (rt.state.positions === 1) activations++ })
  t.after(stopObserving)
  await rt.connectorEndpoint('connector-set', { id: 'local', readOnly: true })
  const sealed = readFileSync(path)
  assert.equal(sealed.includes(marker), false)
  const stored = JSON.parse(sealed)
  assert.equal(stored.version, 3)
  assert.equal(stored.connectors.local.custom.env.TOKEN.enc, 'v1')
  assert.deepEqual(backups(), [])
  await until(() => rt.chiefOf() === 'a')
  assert.equal(activations, 1)
  const [backup] = backups()
  assert.equal(backups().length, 1)
  assert.equal(readFileSync(join(h.home, backup)).equals(sealed), true)
  const key = readFileSync(join(h.home, 'connector-key'))
  const committed = readFileSync(path)
  assert.equal(committed.includes(marker), false)
  await h.stop()
  const restored = start(sealed, { config, connectorKey: key, vault: true, lateVault: true })
  t.after(restored.stop)
  await rt.load()
  await rt.loadSecrets()
  assert.equal(rt.state.connectors.local.custom.env.TOKEN === marker, true)
})

test('provider registration cannot advance positions past a failed required adoption', async t => {
  const h = start(omniRetrySeed(), { config: { omni: { url: 'http://127.0.0.1:1' } } })
  t.after(h.stop)
  let provider
  const get = h.ctx.get
  h.ctx.get = name => name === 'omniChannels' ? provider : get(name)
  await rt.load()
  assert.equal(rt.positionReadiness(), 'unknown-omni-linkage')
  const path = join(h.home, 'state.json')
  const replacement = omniRetrySeed()
  replacement.revision = replacement.autoStamp = 20
  delete replacement.guardGroupMigrated
  replacement.bots.a.reviewerId = 'b'
  replacement.bots.a.reviewGuard = true
  replacement.bots.a.reviewGuardNotice = { at: 1, sessionId: 'a' }
  replacement.rooms.r = { id: 'r', named: true, name: 'Working group', members: ['a', 'b'], admin: 'a', mode: 'everyone' }
  const original = Buffer.from(JSON.stringify(replacement))
  writeFileSync(path, original)
  let adopted = 0
  rt.onAdopted(() => { adopted++ })
  const write = fsp.writeFile
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  fsp.writeFile = async (file, ...args) => {
    if (String(file).startsWith(path + '.') && String(file).endsWith('.tmp')) {
      entered.resolve()
      await release.promise
      throw new Error('required adoption write refused')
    }
    return write(file, ...args)
  }
  syncBuiltinESMExports()
  const refreshing = rt.refresh()
  try {
    await Promise.race([entered.promise, refreshing.then(() => assert.fail('required write did not start'))])
    provider = { omniNamed: () => true }
    const registering = h.ctx.emitAsync('internal/service', 'omniChannels')
    release.resolve()
    await Promise.all([refreshing, registering])
    await rt.refresh()
    assert.deepEqual(readFileSync(path), original)
    assert.equal(JSON.parse(readFileSync(path)).revision, 20)
    assert.equal(rt.chiefOf(), null)
    assert.equal(adopted, 0)
    assert.deepEqual(readdirSync(h.home).filter(name => name.startsWith('state.json.pre-positions-')), [])
  } finally {
    release.resolve()
    fsp.writeFile = write
    syncBuiltinESMExports()
  }
  await rt.committedUpdate()
  assert.equal(rt.chiefOf(), 'a')
  assert.equal(adopted, 1)
  const saved = JSON.parse(readFileSync(path))
  assert.ok(saved.revision > 20)
  assert.equal(saved.guardGroupMigrated, true)
  assert.ok(saved.positionsFrom.source.file)
})

test('strict unnamed group removal retitles only after publication and survives same-home restart', async t => {
  const seed = omniRetrySeed()
  seed.rooms.r = { id: 'r', name: 'Alpha, Beta, Gamma', members: ['a', 'b', 'c'], admin: 'a', sessionId: 'r' }
  const h = start(seed)
  t.after(h.stop)
  await rt.load()
  const path = join(h.home, 'state.json')
  const original = readFileSync(path)
  const oldName = rt.roomOf('r').name
  const write = fsp.writeFile
  fsp.writeFile = async (file, ...args) => {
    if (String(file).startsWith(path + '.') && String(file).endsWith('.tmp')) throw new Error('group write refused')
    return write(file, ...args)
  }
  syncBuiltinESMExports()
  const remove = { id: 'r', remove: ['b'] }
  h.titles.clear()
  try {
    assert.equal((await h.call('update-room', remove)).ok, false)
    assert.deepEqual(readFileSync(path), original)
    assert.equal(rt.roomOf('r').name, oldName)
    assert.deepEqual(rt.roomOf('r').members, ['a', 'b', 'c'])
    assert.deepEqual([...h.titles], [])
  } finally {
    fsp.writeFile = write
    syncBuiltinESMExports()
  }
  const result = await h.call('update-room', remove)
  assert.equal(result.ok, true)
  const name = result.value.room.name
  assert.notEqual(name, oldName)
  assert.ok(result.value.changes.includes(`renamed it "${name}"`))
  assert.equal(h.titles.get('r'), name)
  const saved = readFileSync(path)
  await h.close()
  const reopened = start(undefined, { home: h.home })
  t.after(reopened.stop)
  await rt.load()
  assert.equal(rt.roomOf('r').name, name)
  assert.deepEqual(rt.roomOf('r').members, ['a', 'c'])
  assert.deepEqual(readFileSync(path), saved)
})

test('committed update retries required legacy publication before positions', async t => {
  const h = start({ ...omniRetrySeed(), version: 0 })
  t.after(h.stop)
  const path = join(h.home, 'state.json')
  const original = readFileSync(path)
  const blocker = join(h.home, `state.json.${process.pid}.tmp`)
  mkdirSync(blocker)
  await rt.load()
  assert.equal(rt.positionReadiness(), 'legacy-write-pending')
  await rt.committedUpdate()
  assert.equal(rt.chiefOf(), null)
  assert.deepEqual(readFileSync(path), original)
  assert.deepEqual(readdirSync(h.home).filter(name => name.startsWith('state.json.pre-positions-')), [])

  rmSync(blocker, { recursive: true })
  await rt.committedUpdate()
  const saved = JSON.parse(readFileSync(path))
  assert.equal(saved.chiefId, 'a')
  const backup = JSON.parse(readFileSync(join(h.home, saved.positionsFrom.source.file)))
  assert.equal(backup.version, 2)
  assert.equal(backup.positions, undefined)
})

for (const format of [4, 5]) {
  test(`format ${format} chief recovery holds an unsealed source across restart`, async t => {
    const marker = 'synthetic-recovery-marker-31791'
    const seed = healingSeed(format)
    seed.connectors = { local: { custom: { env: { TOKEN: format === 5 ? { literal: marker } : marker } } } }
    const h = start(seed)
    t.after(h.stop)
    const path = join(h.home, 'state.json')
    const source = readFileSync(path)
    const check = async host => {
      await rt.load()
      assert.equal(rt.chiefOf(), null)
      assert.equal(rt.teamLoaded(), false)
      assert.equal(rt.isMain('a'), false)
      assert.equal(rt.legacyTaskAuthority('a'), false)
      const view = await host.call('state', {})
      assert.equal(view.ok, true)
      assert.match(view.value.chiefRecovery.reason, /\["local","env","TOKEN"\]/)
      const refusal = await host.call('set-chief', { id: 'a' })
      assert.equal(refusal.ok, false)
      assert.match(refusal.error.message, /remove.*DSH_SECRET_/i)
      assert.equal(JSON.stringify({ refusal, warnings: host.warnings, recovery: view.value.chiefRecovery }).includes(marker), false)
      assert.equal(readFileSync(path).equals(source), true)
      assert.deepEqual(readdirSync(host.home).filter(name => /^(connector-key|state\.json\.)/.test(name)), [])
      for (const entry of readdirSync(host.home, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || join(entry.parentPath, entry.name) === path) continue
        assert.equal(readFileSync(join(entry.parentPath, entry.name)).includes(marker), false, entry.name)
      }
    }
    await check(h)
    await h.close()
    const reopened = start(undefined, { home: h.home })
    t.after(reopened.stop)
    await check(reopened)
  })
}

function healingSeed(version) {
  return { ...omniRetrySeed(), version, positions: 1, chiefId: 'c', legacyTaskStart: [], stateActivations: ['w1-positions-v1'], positionsFrom: { mainBotIds: ['a', 'b'], kinds: {}, omni: { linked: false, operators: [] } }, teams: {} }
}

test('chief recovery with a wrong connector key leaves no backup and succeeds with the matching key', async t => {
  const marker = 'synthetic-recovery-marker-51692'
  const h = start(omniRetrySeed(), { config: { omni: { url: 'http://127.0.0.1:1' } }, vault: true })
  t.after(h.stop)
  await rt.load()
  rt.state.connectors = { local: { custom: { env: { TOKEN: marker } } } }
  await rt.save({ required: true })
  const key = readFileSync(join(h.home, 'connector-key'))
  const sealed = JSON.parse(readFileSync(join(h.home, 'state.json')))
  const source = { ...healingSeed(5), connectors: sealed.connectors }
  assert.equal(JSON.stringify(source).includes(marker), false)
  const held = start(source, { connectorKey: Buffer.alloc(32, 7), vault: true })
  t.after(held.stop)
  const path = join(held.home, 'state.json')
  const original = readFileSync(path)
  const check = async host => {
    const refused = await host.call('set-chief', { id: 'a' })
    assert.equal(refused.ok, false)
    assert.match(refused.error.message, /matching connector key/)
    assert.equal(readFileSync(path).equals(original), true)
    assert.deepEqual(readdirSync(held.home).filter(name => name.startsWith('state.json.pre-')), [])
    assert.equal(rt.chiefOf(), null)
  }
  await check(held)
  await held.close()
  const stillHeld = start(undefined, { home: held.home, vault: true })
  t.after(stillHeld.stop)
  await check(stillHeld)
  await stillHeld.close()
  writeFileSync(join(held.home, 'connector-key'), key)
  const reopened = start(undefined, { home: held.home, vault: true })
  t.after(reopened.stop)
  assert.equal((await reopened.call('set-chief', { id: 'a' })).ok, true)
  const [backup] = readdirSync(held.home).filter(name => name.startsWith('state.json.pre-positions-'))
  assert.equal(readFileSync(join(held.home, backup)).equals(original), true)
  assert.equal(rt.chiefOf(), 'a')
})

test('legacy literal-shaped connector values use the legacy classifier during chief recovery', async t => {
  const seed = healingSeed(4)
  seed.connectors = { local: { custom: { env: { TOKEN: { literal: 'synthetic-literal-control-35791' } } } } }
  const h = start(seed)
  t.after(h.stop)
  const path = join(h.home, 'state.json')
  const original = readFileSync(path)
  assert.equal((await h.call('set-chief', { id: 'a' })).ok, true)
  const [backup] = readdirSync(h.home).filter(name => name.startsWith('state.json.pre-positions-'))
  assert.equal(readFileSync(join(h.home, backup)).equals(original), true)
  assert.equal(rt.chiefOf(), 'a')
})

test('duplicate numeric members defer automatic positions until an ordinary save', async t => {
  const config = { omni: { url: 'http://127.0.0.1:1' } }
  const seed = start(omniRetrySeed(), { config })
  t.after(seed.stop)
  await rt.load()
  await rt.save()
  const path = join(seed.home, 'state.json')
  const raw = Buffer.from('{"revision":1,' + readFileSync(path, 'utf8').slice(1))
  await seed.close()
  writeFileSync(path, raw)
  const h = start(undefined, { home: seed.home })
  t.after(h.stop)
  rt.positionOmniLink = () => false
  await rt.load()
  await rt.stagePositions()
  assert.equal(rt.positionReadiness(), 'state-ambiguous')
  assert.deepEqual(readFileSync(path), raw)
  const backups = () => readdirSync(h.home).filter(name => name.startsWith('state.json.pre-positions-'))
  assert.deepEqual(backups(), [])
  let clean
  t.after(rt.onSaved(() => { if (rt.state.positions !== 1) clean = readFileSync(path) }))
  assert.equal((await h.call('set-prefs', { theme: 'dark' })).ok, true)
  await until(() => rt.chiefOf() === 'a')
  assert.equal(backups().length, 1)
  assert.deepEqual(readFileSync(join(h.home, backups()[0])), clean)
})

test('duplicate numeric members require manual correction during marked chief recovery', async t => {
  const clean = Buffer.from(JSON.stringify(healingSeed(4)))
  const raw = Buffer.concat([Buffer.from('{"revision":1,'), clean.subarray(1)])
  const h = start(raw)
  t.after(h.stop)
  const path = join(h.home, 'state.json')
  const view = await h.call('state', {})
  assert.match(view.value.chiefRecovery.reason, /correct the duplicate names in the saved file/i)
  assert.equal(rt.teamLoaded(), false)
  assert.equal(rt.isMain('a'), false)
  assert.match((await h.call('set-chief', { id: 'a' })).error.message, /correct the duplicate names/i)
  assert.deepEqual(readFileSync(path), raw)
  assert.deepEqual(readdirSync(h.home).filter(name => name.startsWith('state.json.')), [])
  await h.close()
  writeFileSync(path, clean)
  const reopened = start(undefined, { home: h.home })
  t.after(reopened.stop)
  assert.equal((await reopened.call('set-chief', { id: 'a' })).ok, true)
  assert.equal(rt.chiefOf(), 'a')
})

test('a role change while a market pet is being adopted refuses wear at commit', async t => {
  const host = lookRoster(t)
  await rt.load()
  await rt.save()
  const id = 'fixture-pet'
  const sheet = Buffer.alloc(40)
  sheet.write('RIFF', 0)
  sheet.write('WEBPVP8X', 8)
  sheet.writeUIntLE(1536 - 1, 24, 3)
  sheet.writeUIntLE(1872 - 1, 27, 3)
  const held = Promise.withResolvers(), proceed = Promise.withResolvers()
  t.after(proceed.resolve)
  t.mock.method(globalThis, 'fetch', async input => {
    if (input === 'https://codex-pets.net/assets/fixture.webp') {
      held.resolve()
      await proceed.promise
      return new Response(sheet)
    }
    return Response.json({ pet: { id, displayName: 'Fixture', spritesheetUrl: 'https://codex-pets.net/assets/fixture.webp' } })
  })
  const selecting = host.call('pet-use', { botId: 'm1', source: 'market', id })
  await Promise.race([held.promise, selecting.then(() => assert.fail('adoption never reached its file read'))])
  rt.botOf('m1').roles = [{ id: 'solver', version: '1.0.0', attachedAt: 'fixture', grants: [] }]
  proceed.resolve()
  assert.equal((await selecting).error?.message, LOOK_INVALID)
  assert.equal(rt.botOf('m1').avatar?.pet, undefined)
  assert.equal((await host.call('pet-use', { botId: 'm1', source: 'team', id })).error?.message, LOOK_INVALID)
})

test('a Solver refuses a local library pet before and after ordinary adoption', async t => {
  const host = lookRoster(t, { ...OLD_TEAM, bots: { ...OLD_TEAM.bots,
    w2: { ...OLD_TEAM.bots.w2, ...solverProfile(), avatar: { shape: 'frog' } } } })
  rt.codexHome = join(host.home, 'fixture-library')
  const id = 'local-fixture'
  const location = join(rt.codexHome, 'pets', id)
  mkdirSync(location, { recursive: true })
  const sheet = Buffer.alloc(40)
  sheet.write('RIFF', 0)
  sheet.write('WEBPVP8X', 8)
  sheet.writeUIntLE(1536 - 1, 24, 3)
  sheet.writeUIntLE(1872 - 1, 27, 3)
  writeFileSync(join(location, 'pet.json'), JSON.stringify({ id, displayName: 'Fixture creature' }))
  writeFileSync(join(location, 'spritesheet.webp'), sheet)
  const local = await host.call('pet-use', { botId: 'w2', source: 'codex', id })
  assert.equal(local.error?.message, LOOK_INVALID)
  const ordinary = await host.call('pet-use', { botId: 'm1', source: 'codex', id })
  assert.equal(ordinary.ok, true, ordinary.error?.message)
  const adopted = await host.call('pet-use', { botId: 'w2', source: 'team', id })
  assert.equal(adopted.error?.message, LOOK_INVALID)
  assert.deepEqual(host.state().bots.w2.avatar, { shape: 'frog' })
})

// RFC 0050 amendment: linking Omni no longer covers the chief; its tools stay whole.
test('linking Omni after positions v1 leaves the Chief its tools in-process', async t => {
  const h = start()
  t.after(h.stop)
  let linked = false
  let provider = { omniNamed: () => linked }
  const served = ['bash', 'office_render', 'start_task', 'fixture_noop']
  const masks = new Set()
  const get = h.ctx.get
  let chiefId
  const agent = () => ({ id: chiefId, session: { id: chiefId }, ctx: { tools: {
    restrict({ deny }) {
      const held = new Set(deny)
      masks.add(held)
      return () => masks.delete(held)
    },
  } } })
  const hidden = name => [...masks].some(mask => mask.has(name))
  h.ctx.get = name => name === 'omniChannels' ? provider : name === 'agents' ? { list: () => chiefId ? [agent()] : [] } : get(name)
  h.ctx.tools.view = () => ({ restrictableNames: served, knownNames: served })
  h.ctx.tools.schemas = () => served.filter(name => !hidden(name)).map(name => ({ name }))
  await rt.load()
  await rt.bootstrap()
  chiefId = rt.chiefOf()
  assert.ok(chiefId)
  const path = join(h.home, 'state.json')
  assert.equal(JSON.parse(readFileSync(path)).positions, 1)
  assert.equal(rt.omniPolicyUnavailable(chiefId), false)

  const guard = h.ctx.listeners.get('tools/execute')[0]
  const taskGuard = h.ctx.listeners.get('tools/execute').find(fn => fn.name === 'omniTaskGuard')
  const exec = name => ({ name, agent: agent(), callId: 'fixture', arguments: {} })
  let dispatched = 0
  const noEffect = async () => { dispatched++; return 'ran' }

  // Omni links mid-process while omniChannels is already loaded (no restart, no internal/service).
  writeFileSync(join(h.home, 'omni.json'), JSON.stringify({ url: 'http://127.0.0.1:8882' }))
  linked = true
  assert.equal(rt.omniPolicyUnavailable(chiefId), false)
  assert.equal(await guard(exec('fixture_noop'), noEffect), 'ran')
  assert.equal(dispatched, 1)
  assert.equal(rt.recordedOmniOperator(chiefId), false)
  const kept = JSON.parse(readFileSync(path))
  assert.equal(kept.bots[chiefId].legacyOmniCovered, undefined)
  assert.equal(kept.bots[chiefId].legacyOmniDenials, undefined)
  assert.ok(!(kept.bots[chiefId].denyTools ?? []).includes('bash'))
  // Computer tools and start_task stay the chief's.
  assert.equal(await guard(exec('bash'), noEffect), 'ran')
  assert.equal(await guard(exec('office_render'), noEffect), 'ran')
  assert.equal(await taskGuard(exec('start_task'), noEffect), 'ran')
  assert.equal(dispatched, 4)
  for (const name of ['bash', 'office_render', 'start_task']) assert.equal(hidden(name), false, name)

  // Provider disappearance (even with omni.json absent) changes nothing for the chief.
  rmSync(join(h.home, 'omni.json'))
  provider = undefined
  // No Bot was ever covered: no legacy history, so the link reads as unlinked.
  assert.equal(rt.positionOmniLink(), false)
  assert.equal(rt.recordedOmniOperator(chiefId), false)
  assert.equal(rt.omniPolicyUnavailable(chiefId), false)
  assert.equal(await guard(exec('fixture_noop'), noEffect), 'ran')
  assert.equal(dispatched, 5)
})

// RFC 0050 amendment: the chief is never held while Omni's linkage is unknown.
test('omni.json without omniChannels does not hold the Chief, before or after the provider registers', async t => {
  const h = start()
  t.after(h.stop)
  let provider
  const get = h.ctx.get
  h.ctx.get = name => name === 'omniChannels' ? provider : get(name)
  await rt.load()
  await rt.bootstrap()
  const chiefId = rt.chiefOf()
  const path = join(h.home, 'state.json')
  const before = readFileSync(path)
  const guard = h.ctx.listeners.get('tools/execute')[0]
  const exec = name => ({ name, agent: { id: chiefId, session: { id: chiefId } }, callId: 'fixture', arguments: {} })
  const noEffect = async () => 'ran'

  writeFileSync(join(h.home, 'omni.json'), '{}')
  assert.equal(rt.omniPolicyUnavailable(chiefId), false)
  assert.equal(await guard(exec('fixture_noop'), noEffect), 'ran')
  assert.deepEqual(readFileSync(path), before)

  rmSync(join(h.home, 'omni.json'))
  assert.equal(rt.omniPolicyUnavailable(chiefId), false)
  assert.equal(await guard(exec('fixture_noop'), noEffect), 'ran')

  // Re-creating omni.json and registering omniChannels covers no one: the chief keeps bash.
  writeFileSync(join(h.home, 'omni.json'), '{}')
  provider = { omniNamed: () => true }
  await h.ctx.emitAsync('internal/service', 'omniChannels')
  assert.equal(rt.omniPolicyUnavailable(chiefId), false)
  assert.equal(await guard(exec('fixture_noop'), noEffect), 'ran')
  assert.equal(await guard(exec('bash'), noEffect), 'ran')
  assert.equal(JSON.parse(readFileSync(path)).bots[chiefId].legacyOmniCovered, undefined)
})

// RFC 0050 amendment: Main Bots are never covered, linked or not; a kind omni Bot carries the
// legacy coverage through unlink and re-link.
test('confirmed Omni unlink requires durable persistence, never covers Main Bots, and re-covers the omni Bot on re-link', async t => {
  const h = start({ version: 2, mainBotIds: ['a', 'b'], bots: {
    a: { id: 'a', name: 'Alpha', sessionId: 'a', createdAt: 1, shell: true, computer: { level: 'view' } },
    b: { id: 'b', name: 'Beta', sessionId: 'b', createdAt: 2, shell: true },
    o: { id: 'o', name: 'Omni', sessionId: 'o', createdAt: 3, kind: 'omni', shell: true },
  } })
  t.after(h.stop)
  let linked = true
  let provider = { omniNamed: () => linked }
  const get = h.ctx.get
  h.ctx.get = name => name === 'omniChannels' ? provider : get(name)
  await rt.load()
  const path = join(h.home, 'state.json')
  assert.equal(JSON.parse(readFileSync(path)).positions, 1)
  assert.equal(rt.recordedOmniOperator('a'), false)
  assert.equal(rt.recordedOmniOperator('b'), false)
  assert.equal(rt.recordedOmniOperator('o'), true)
  assert.equal((await h.call('set-main', { id: 'b', main: false })).ok, true)
  assert.equal(rt.recordedOmniOperator('b'), false)
  assert.equal((await h.call('update-bot', { id: 'o', switches: { files: true } })).ok, false)

  // While stateWriteProof is held, confirmed unlink cannot persist and must NOT lift restrictions.
  linked = false
  assert.equal(rt.omniConfirmedUnlinked(), true)
  const proof = rt.stateWriteProof
  rt.stateWriteProof = () => 'held'
  assert.equal((await h.call('update-bot', { id: 'o', switches: { files: true } })).ok, false)
  assert.equal(rt.recordedOmniOperator('o'), true)
  rt.stateWriteProof = proof

  // Once steady, owner updates persist legacyOmniFromRetired durably and succeed.
  const withoutBash = rt.botOf('o').denyTools.filter(name => name !== 'bash')
  assert.equal((await h.call('update-bot', { id: 'o', denyTools: withoutBash })).ok, true)
  assert.equal((await h.call('update-bot', { id: 'o', switches: { files: true } })).ok, true)
  assert.equal((await h.call('update-bot', { id: 'a', switches: { files: true } })).ok, true)
  const afterUnlink = JSON.parse(readFileSync(path))
  assert.equal(afterUnlink.legacyOmniFromRetired, true)
  assert.equal(afterUnlink.bots.o.legacyOmniCovered, undefined)
  assert.equal(afterUnlink.bots.a.legacyOmniCovered, undefined)

  // Removing the omniChannels plugin after confirmed unlink must not re-brick anyone.
  provider = undefined
  assert.equal(rt.positionOmniLink(), false)
  for (const id of ['a', 'b', 'o']) {
    assert.equal(rt.recordedOmniOperator(id), false, id)
    assert.equal(rt.omniPolicyUnavailable(id), false, id)
  }
  const guard = h.ctx.listeners.get('tools/execute')[0]
  const exec = (id, name) => ({ name, agent: { id, session: { id } }, callId: 'fixture', arguments: {} })
  for (const id of ['a', 'b', 'o']) assert.equal(await guard(exec(id, 'fixture_noop'), async () => 'ran'), 'ran', id)

  // Re-linking Omni covers the omni Bot again, never a Main Bot or the demoted b.
  provider = { omniNamed: () => true }
  await h.ctx.emitAsync('internal/service', 'omniChannels')
  const relinked = JSON.parse(readFileSync(path))
  assert.equal(relinked.legacyOmniFromRetired, true)
  assert.equal(relinked.bots.o.legacyOmniCovered, true)
  assert.ok(relinked.bots.o.denyTools.includes('bash'))
  assert.equal(relinked.bots.a.legacyOmniCovered, undefined)
  assert.equal(relinked.bots.b.legacyOmniCovered, undefined)
  for (const id of ['a', 'b', 'o']) assert.equal(rt.omniPolicyUnavailable(id), false, id)
  assert.equal(await guard(exec('a', 'bash'), async () => 'ran'), 'ran')
  assert.equal(await guard(exec('b', 'fixture_noop'), async () => 'ran'), 'ran')
  await assert.rejects(guard(exec('o', 'bash'), async () => 'ran'), /bash/)
})
