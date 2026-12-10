import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { coverLegacyOmni, LEGACY_OMNI_DENIALS } from '../src/host/positions.js'
import { FILE_TOOLS, filesMirrorState } from '../src/shared/computer-settings.js'
import { DENY_MAX } from '../src/shared/positions.js'
import { fakeContext } from './fake-ctx.js'
import { until } from './until.js'

// create_bot can make a native DSH Bot (kind "dsh") on a named agent preset. The chief of
// staff's own denials (a creator whose denied tools have the shape of the Omni-operator strip:
// no shell tools, Files off) and any tool only the preset serves are withheld unless the person
// approves on a card; a create that would withhold tools without a choice is refused with their
// names, never a silently crippled Bot.

// The tool surface DSH builds each Session from, by the preset it was made on. The Main Bot's
// chat runs on the standard preset; cordis also serves a plugin manager.
const BASE = [...new Set(['bash', 'read', 'write', 'edit', 'grep', 'glob', 'subagent', 'subagent_fork', 'workflow',
  'job_kill', 'job_list', 'job_output', 'todo_write', 'working_directory', ...FILE_TOOLS, 'web_search'])]
const SURFACES = { standard: BASE, cordis: [...BASE, 'plugin_manager'], plain: BASE }

const operator = (extra = {}) => {
  const bot = coverLegacyOmni({ id: 'chief', sessionId: 'chief', name: 'Omni', role: 'Lead', instructions: '', createdAt: 1, ...extra }, DENY_MAX)
  delete bot.legacyOmniDenials
  return bot
}

function liveAgent(id) {
  return {
    id,
    status: 'idle',
    session: { id, requestHeader: () => ({ config: {} }), deriveMessages: () => [], toolHistory: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => true },
    followup: () => {},
    inject: () => {},
    send: async () => {},
    whenIdle: async () => {},
    runMaintenance: async work => work(new AbortController().signal),
  }
}

function start(t, { chief = { id: 'chief', sessionId: 'chief', name: 'Omni', role: 'Lead', instructions: '', createdAt: 1 }, outcome = 'allowed-once', policy = 'ask', approvalService = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-native-dsh-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['chief'], revision: 1, whaleStored: true, bots: { chief }, rooms: {},
    exchanges: [], exchangeTurns: {}, questions: {},
  }))
  const asked = []
  const approval = { config: { policy }, request: async (request) => { asked.push(request); return outcome } }
  const services = {
    agentPresets: { list: async () => [{ id: 'standard' }, { id: 'cordis' }, { id: 'plain' }] },
    ...(approvalService ? { approval } : {}),
  }
  const ctx = fakeContext({ services })
  const created = []
  const archived = []
  const presetOf = new Map([['chief', 'standard']])
  ctx.tools.schemas = agent => (SURFACES[presetOf.get(agent?.session?.id ?? agent?.id)] ?? []).map(name => ({ name, description: '', parameters: {} }))
  Object.assign(ctx, {
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async (id) => { archived.push(id) },
    },
    sessionController: {
      create: async (request) => {
        created.push(request)
        const sessionId = `new${created.length}`
        presetOf.set(sessionId, request.agentPreset ?? 'standard')
        return { sessionId }
      },
      resolveAgent: async id => ({ agent: liveAgent(id) }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  apply(ctx, { home })
  const rt = ctx.provided.get('omniTeam')
  rt.warn = () => {}
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  // The Main Bot's turn: by default the person typed the message that started it.
  const turn = { messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Make a plugin creator.' }] }] }
  const createBot = args => ctx.registeredTools.get('create_bot').execute(
    { role: 'Make', instructions: 'Build plugins.', ...args },
    { agent: { id: 'chief', session: { id: 'chief', deriveMessages: () => turn.messages } }, name: 'create_bot', callId: 'call-1' })
  const named = name => Object.values(rt.state.bots).find(bot => bot.name === name)
  // The person-only card create_bot raises, once it is open.
  const card = async () => {
    await until(() => rt.approvalsView().some(entry => entry.personOnly === true))
    return rt.approvalsView().find(entry => entry.personOnly === true)
  }
  return { rt, ctx, created, archived, asked, turn, card, createBot, named, surfaceOf: id => new Set(SURFACES[presetOf.get(id)] ?? []) }
}

// What a Bot can reach through DSH: its preset's surface less what it is denied.
const reach = (surface, bot) => new Set([...surface].filter(name => !(bot.denyTools ?? []).includes(name)
  && !(bot.shell === false && ['bash', 'job_kill', 'job_list', 'job_output'].includes(name))))

test('create_bot declares kind "dsh", a preset and request_tools', async (t) => {
  const { ctx } = start(t)
  const { properties } = ctx.registeredTools.get('create_bot').parameters
  assert.deepEqual(properties.kind.enum, ['dsh'])
  assert.equal(properties.preset.type, 'string')
  assert.equal(properties.request_tools.type, 'boolean')
})

test('the Main Bot creates a native DSH Bot on the cordis preset', async (t) => {
  // A Main Bot with no denials whose own Session already serves everything cordis does.
  const chief = { id: 'chief', sessionId: 'chief', name: 'Omni', role: 'Lead', instructions: '', createdAt: 1 }
  const { rt, created, asked, createBot, named } = start(t, { chief })
  SURFACES.standard = SURFACES.cordis
  t.after(() => { SURFACES.standard = BASE })
  await rt.load()
  const answer = await createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis' })
  assert.match(answer, /^Created Maker\. It is a native DSH Bot on the cordis preset\./, answer)
  const bot = named('Maker')
  assert.equal(bot.kind, 'dsh')
  assert.equal(bot.profile, 'cordis')
  assert.equal(bot.createdBy, 'chief')
  assert.equal(bot.denyTools, undefined)
  assert.equal(created.at(-1).agentPreset, 'cordis')
  assert.deepEqual(asked, [])
})

test('request_tools false keeps the creator\'s denials and withholds what only the preset serves', async (t) => {
  const { rt, created, asked, createBot, named, surfaceOf } = start(t, { chief: operator() })
  await rt.load()
  const chief = rt.botOf('chief')
  assert.equal(filesMirrorState(chief), 'off')
  const answer = await createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis', request_tools: false })
  assert.match(answer, /^Created Maker\. It is a native DSH Bot on the cordis preset\..* It never gets these tools: .*plugin_manager/, answer)
  const bot = named('Maker')
  assert.equal(bot.kind, 'dsh')
  assert.equal(bot.profile, 'cordis')
  assert.equal(created.at(-1).agentPreset, 'cordis')
  for (const name of [...LEGACY_OMNI_DENIALS, ...FILE_TOOLS, 'plugin_manager']) assert.ok(bot.denyTools.includes(name), name)
  // web_search is a tool the creator has: the child keeps it.
  assert.equal(bot.denyTools.includes('web_search'), false)
  // The Files switch reads off on the child, as on its creator.
  assert.equal(filesMirrorState(bot), 'off')
  assert.deepEqual(asked, [])
  // No route through DSH: what the child reaches is within what its creator reaches.
  const own = reach(surfaceOf(bot.id), bot)
  const creators = reach(surfaceOf('chief'), chief)
  for (const name of own) assert.ok(creators.has(name), `${name} reaches past the creator`)
  // No native route: the agent's own tools stay off for this Bot.
  assert.notEqual(rt.nativeToolsBlock(bot), undefined)
})

test('a shell-less creator\'s native Bot has no shell without the person\'s approval', async (t) => {
  const { rt, createBot, named, asked } = start(t, { chief: { id: 'chief', sessionId: 'chief', name: 'Omni', role: 'Lead', instructions: '', createdAt: 1, shell: false } })
  await rt.load()
  const refused = await createBot({ name: 'Maker', kind: 'dsh', preset: 'plain' })
  assert.match(refused, /^Could not create the Bot: Maker would not get these tools, because Omni does not have them: a shell\. .*request_tools: true.*request_tools: false.*Nothing was created\.$/)
  assert.equal(named('Maker'), undefined)
  await createBot({ name: 'Maker', kind: 'dsh', preset: 'plain', request_tools: false })
  assert.equal(named('Maker').shell, false)
  assert.deepEqual(asked, [])
})

test('withheld tools and no choice: a clear refusal, never a crippled Bot', async (t) => {
  const { rt, created, archived, createBot, named } = start(t, { chief: operator() })
  await rt.load()
  // The creator's own denials are known before a Session exists: none is made.
  const before = created.length
  const refused = await createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis' })
  assert.match(refused, /^Could not create the Bot: Maker would not get these tools, because Omni does not have them: .*bash.*read.*\. Call create_bot again with request_tools: true/, refused)
  assert.equal(created.length, before)
  assert.equal(named('Maker'), undefined)

  // A creator with no denials still refuses a preset that serves more than it has, and
  // archives the Session it had to make to see that surface.
  const plain = start(t)
  await plain.rt.load()
  const gained = await plain.createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis' })
  assert.match(gained, /because Omni does not have them: plugin_manager\./, gained)
  assert.equal(plain.named('Maker'), undefined)
  assert.deepEqual(plain.archived, [plain.created.at(-1) && 'new1'].filter(Boolean))
  assert.equal(archived.length, 0)
})

test('a preset this DSH does not serve is refused with the ones it does', async (t) => {
  const { rt, created, createBot, named } = start(t)
  await rt.load()
  const before = created.length
  assert.equal(await createBot({ name: 'Maker', kind: 'dsh', preset: 'nope' }),
    'Could not create the Bot: There is no preset named nope in this DSH. Choose one of: standard, cordis, plain.')
  assert.equal(created.length, before)
  assert.equal(named('Maker'), undefined)
  assert.equal(await createBot({ name: 'Maker', kind: 'dsh' }),
    'Could not create the Bot: A native DSH Bot needs preset: the agent preset its chat runs on, e.g. "cordis".')
  await assert.rejects(createBot({ name: 'Maker', kind: 'omni', preset: 'cordis' }), /must be one of \["dsh"\]/)
  assert.equal(await createBot({ name: 'Maker', preset: 'cordis' }),
    'Could not create the Bot: preset and request_tools go with kind "dsh".')
  assert.equal(await createBot({ name: 'Maker', request_tools: true }),
    'Could not create the Bot: preset and request_tools go with kind "dsh".')
  assert.equal(created.length, before)
})

test('request_tools true shows a person-only card; one click allows exactly the listed tools', async (t) => {
  // Full access: DSH's approval policy is "never", and still only the person decides.
  const { rt, asked, card, createBot, named } = start(t, { chief: operator({ shell: false }), policy: 'never' })
  await rt.load()
  const pending = createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis', request_tools: true, deny_tools: ['web_search'], brief: 'Build "plugins"\nnow' })
  const open = await card()
  assert.equal(open.tool, 'create_bot')
  assert.equal(open.callId, 'call-1')
  assert.equal(open.botId, 'chief')
  assert.equal(open.sessionId, 'chief')
  assert.ok(open.expiresAt > Date.now())
  assert.match(open.reason, /^Omni asks to create Maker\. This Bot will have tools Omni does not have: /)
  for (const name of ['bash', 'read', 'write', 'plugin_manager', 'a shell']) assert.ok(open.reason.includes(name), `${name} in ${open.reason}`)
  assert.equal(open.reason.includes('web_search'), false)
  assert.match(open.reason, /Preset: cordis\. Working folder: the team workspace\. Reason given: "Build 'plugins' now"$/)
  assert.ok(rt.isFolderApproval(open.id), 'a group member never answers it for the person')
  // Neither DSH's approval service nor a non-click client answers it.
  assert.deepEqual(asked, [])
  for (const client of ['im', 'system', 'dsh', 'sdk', 'relay']) assert.throws(() => rt.answerApproval(open.id, 'allow', client), /Automagik window or Pocket/)
  rt.answerApproval(open.id, 'allow', 'desktop')
  assert.match(await pending, /^Created Maker\./)
  // Once: the card is gone, a second click is stale.
  assert.throws(() => rt.answerApproval(open.id, 'allow', 'desktop'), /no longer open/)
  const bot = named('Maker')
  assert.equal(bot.kind, 'dsh')
  assert.equal(bot.profile, 'cordis')
  assert.equal(bot.shell, true)
  assert.deepEqual(bot.denyTools, ['web_search'])
  assert.equal(bot.filesMirror, undefined)
})

test('a tainted turn never shows the card: a specific refusal and nothing made', async (t) => {
  const BOT_TURN = [{ role: 'user', source: { kind: 'bot', role: 'request', fromId: 'other' }, content: [] }]
  const CHANNEL_TURN = [{ role: 'user', source: { kind: 'user', via: 'whatsapp' }, content: [] }]
  const SCHEDULE_TURN = [{ role: 'user', source: { kind: 'schedule', scheduleId: 's1' }, content: [] }]
  for (const [label, prepare] of [
    ['memory taint (outside message)', ({ rt }) => rt.markTainted('chief', 'outside:whatsapp')],
    ['turn started by another Bot', ({ turn }) => { turn.messages = BOT_TURN }],
    ['turn started from a channel', ({ turn }) => { turn.messages = CHANNEL_TURN }],
    ['turn started by a schedule', ({ turn }) => { turn.messages = SCHEDULE_TURN }],
    ['no readable turn', ({ turn }) => { turn.messages = undefined }],
  ]) {
    const team = start(t, { chief: operator() })
    await team.rt.load()
    prepare(team)
    const before = team.created.length
    const answer = await team.createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis', request_tools: true })
    assert.match(answer, /^Could not create the Bot: This turn has outside or untrusted input .* no card was shown\. Nothing was created\./, label)
    assert.deepEqual(team.rt.approvalsView(), [], label)
    assert.deepEqual(team.asked, [], label)
    assert.equal(team.created.length, before, label)
    assert.equal(team.named('Maker'), undefined, label)
  }
})

test('a rejected, expired or cancelled card creates no Bot', async (t) => {
  for (const [label, decide, pattern] of [
    ['rejected', (rt, open) => rt.answerApproval(open.id, 'reject', 'web'), /^Could not create the Bot: The person did not give Maker those tools, so nothing was created\./],
    ['expired', undefined, /^Could not create the Bot: Nobody answered the card in time, so Maker was not created\./],
    ['withdrawn', rt => rt.cancelApprovals?.('chief'), /^Could not create the Bot: The approval was cancelled, so nothing was created\.$/],
  ]) {
    const { rt, card, createBot, named, archived, created } = start(t, { chief: operator() })
    await rt.load()
    if (label === 'expired') {
      const ask = rt.askPersonOnly
      rt.askPersonOnly = options => ask({ ...options, ttlMs: 30 })
    }
    const pending = createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis', request_tools: true })
    const open = await card()
    // A grant claim or any other path closes it only unallowed.
    assert.equal(open.answerable, true)
    decide?.(rt, open)
    assert.match(await pending, pattern, label)
    assert.equal(named('Maker'), undefined, label)
    assert.deepEqual(rt.approvalsView(), [], label)
    assert.deepEqual(archived, created.map((_, index) => `new${index + 1}`), label)
  }
})

test('the card\'s view hands out no way to answer it; Pocket\'s reject closes it', async (t) => {
  const { rt, card, createBot, named } = start(t, { chief: operator() })
  await rt.load()
  const pending = createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis', request_tools: true })
  const open = await card()
  const ask = rt.approvalsView().find(entry => entry.id === open.id)
  assert.equal(ask.answer, undefined, 'the view hands out no answer function')
  rt.answerApproval(open.id, 'reject', 'pocket')
  await pending
  assert.equal(named('Maker'), undefined)
})

test('an ordinary create_bot is unchanged: the creator\'s denials carry over as before', async (t) => {
  const { rt, created, asked, createBot, named } = start(t, { chief: operator() })
  await rt.load()
  const answer = await createBot({ name: 'Helper' })
  assert.match(answer, /^Created Helper\..* It never gets the tools Omni does not have: bash, /, answer)
  const bot = named('Helper')
  assert.equal(bot.kind, undefined)
  assert.equal(bot.profile, undefined)
  assert.equal(created.at(-1).agentPreset, undefined)
  for (const name of [...LEGACY_OMNI_DENIALS, ...FILE_TOOLS]) assert.ok(bot.denyTools.includes(name), name)
  assert.deepEqual(asked, [])
})

test('in a multi-user team only the owner sees and answers the tools card', async (t) => {
  const { rt, card, createBot, named } = start(t, { chief: operator() })
  await rt.load()
  const pending = createBot({ name: 'Maker', kind: 'dsh', preset: 'cordis', request_tools: true })
  const open = await card()
  assert.equal(rt.approvalsView({ ownerOnly: false }).some(entry => entry.id === open.id), false)
  assert.equal(rt.approvalsView({ ownerOnly: true }).some(entry => entry.id === open.id), true)
  assert.throws(
    () => rt.answerApproval(open.id, 'allow', 'web', { ownerOnly: false }),
    { code: 'bot/refused', message: 'Only the owner can answer this approval.' },
  )
  // Refusal leaves the card open for the owner.
  assert.equal(rt.approvalsView({ ownerOnly: true }).some(entry => entry.id === open.id), true)
  assert.equal(named('Maker'), undefined)
  rt.answerApproval(open.id, 'allow', 'web', { ownerOnly: true })
  assert.match(await pending, /^Created Maker\./)
  const bot = named('Maker')
  assert.equal(bot.kind, 'dsh')
  assert.equal(bot.profile, 'cordis')
})
