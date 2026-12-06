// A Bot whose model menu its plugin owns (rt.hooks.botModels, host-models.js): the menu comes
// from the plugin only, only the person picks, and the team never selects a DSH model for it.
// Without a registration the team answers exactly as before.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { cleanMenu } from '../src/host/host-models.js'
import { fakeContext } from './fake-ctx.js'

function start(extraBots = {}, services = {}) {
  const home = mkdtempSync(join(tmpdir(), 'omni-host-models-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['m1'], revision: 1,
    bots: {
      m1: { id: 'm1', name: 'Omni', role: 'Orchestrator', instructions: '', createdAt: 1 },
      a1: { id: 'a1', name: 'Alex', role: 'Alex, inside DSH', instructions: '', createdAt: 2, kind: 'alex', model: 'luna/gpt-5.6', appliedModel: 'luna/gpt-5.6' },
      ...extraBots,
    },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }))
  const ctx = fakeContext({ services })
  if (services.llm) ctx.llm = services.llm
  if (services.sessionController) ctx.sessionController = services.sessionController
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  apply(ctx, { home })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/omni-ui', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt: ctx.provided.get('omniTeam'), call, stop }
}

const MENU = {
  entries: [
    { id: 'granite', label: 'Granite 4.1 3B', group: 'Alex', privacy: { kind: 'local', device: 'Mac' }, answering: true },
    { id: 'deepseek', label: 'DeepSeek V4.1 Flash', group: 'Alex', current: true, privacy: { kind: 'direct', provider: 'DeepSeek', memories: true }, levels: [{ id: 'auto', name: 'Auto' }, { id: 'off', name: 'Off' }] },
  ],
  level: 'auto',
  status: { kind: 'after-reply' },
}

function fakeSource(menu = MENU) {
  const picks = []
  let refreshed = 0
  return {
    picks,
    refreshed: () => refreshed,
    snapshot: () => menu,
    async pick(bot, pick) { picks.push([bot.id, pick]) },
    async refresh() { refreshed += 1 },
  }
}

// The state answer without its live clock fields, which change between two reads.
const stable = (value) => {
  const { activity: _activity, work: _work, liveKey: _liveKey, ...rest } = value
  return JSON.stringify(rest)
}

test('without a registration the state answer is the same bytes, and a registration that goes leaves none', async (t) => {
  const { rt, call, stop } = start()
  t.after(stop)
  // The first read starts the chat index, which then gives each row its last time and preview: the answer
  // compared is the one after that has settled.
  await call('state')
  await new Promise(resolve => setTimeout(resolve, 20))
  const before = (await call('state')).value
  assert.equal('hostModels' in before, false)
  // A registration for a kind no Bot has adds nothing either.
  const offOther = rt.hooks.botModels('genie', fakeSource())
  assert.equal(stable((await call('state')).value), stable(before))
  offOther()
  const off = rt.hooks.botModels('alex', fakeSource())
  assert.ok('hostModels' in (await call('state')).value)
  off()
  assert.equal(stable((await call('state')).value), stable(before))
  assert.equal((await call('state', { since: before.revision, models: before.modelsKey })).value.hostModels, undefined)
})

test('the state carries the plugin\'s menu for its Bots, and opening a menu reads it again', async (t) => {
  const { rt, call, stop } = start()
  t.after(stop)
  const source = fakeSource()
  t.after(rt.hooks.botModels('alex', source))
  const state = (await call('state')).value
  assert.deepEqual(Object.keys(state.hostModels), ['a1'])
  assert.deepEqual(state.hostModels.a1, cleanMenu(MENU))
  assert.equal(state.hostModels.a1.entries[1].current, true)
  // An unchanged answer carries it too: it is live, not part of the revision.
  assert.deepEqual((await call('state', { since: state.revision, models: state.modelsKey })).value.hostModels.a1, cleanMenu(MENU))
  await call('models')
  assert.equal(source.refreshed(), 1)
})

test('the person\'s pick goes to the plugin; a Bot\'s is refused; no DSH model is selected', async (t) => {
  const { rt, call, stop } = start()
  t.after(stop)
  const source = fakeSource()
  t.after(rt.hooks.botModels('alex', source))
  assert.equal((await call('update-bot', { id: 'a1', model: 'granite' })).ok, true)
  assert.equal((await call('update-bot', { id: 'a1', effort: 'off' })).ok, true)
  assert.equal((await call('update-bot', { id: 'a1', model: 'openai/gpt', ack: true })).ok, true)
  assert.deepEqual(source.picks, [['a1', { id: 'granite' }], ['a1', { effort: 'off' }], ['a1', { id: 'openai/gpt', ack: true }]])
  // The saved DSH model is left as it was: the pick is the plugin's.
  assert.equal(rt.botOf('a1').model, 'luna/gpt-5.6')
  await assert.rejects(rt.updateBot('a1', { model: 'granite' }, 'm1'), /Only the user picks the model Alex answers with/)
  await assert.rejects(rt.updateBot('a1', { name: 'Other', effort: 'off' }, 'm1'), /Only the user/)
  assert.equal(rt.botOf('a1').name, 'Alex')
  assert.equal(source.picks.length, 3)
  // The fake context has no session controller: a selection would throw.
  assert.equal(await rt.desiredModel(rt.botOf('a1')), undefined)
  assert.equal(await rt.applyModel(rt.botOf('a1'), { force: true }), undefined)
})

test('a plugin\'s failed pick reaches the person as the refusal', async (t) => {
  const { rt, call, stop } = start()
  t.after(stop)
  t.after(rt.hooks.botModels('alex', { snapshot: () => MENU, pick: async () => { throw new Error('That model is not offered right now') } }))
  const answer = await call('update-bot', { id: 'a1', model: 'granite' })
  assert.equal(answer.ok, false)
  assert.match(answer.error.message, /not offered/)
})

test('a kind is served by one plugin, and a source needs snapshot and pick', async (t) => {
  const { rt, stop } = start()
  t.after(stop)
  const off = rt.hooks.botModels('alex', fakeSource())
  assert.throws(() => rt.hooks.botModels('alex', fakeSource()), /already served/)
  assert.throws(() => rt.hooks.botModels('other', { snapshot: () => MENU }), /snapshot\(\) and pick\(\)/)
  assert.throws(() => rt.hooks.botModels('', fakeSource()), /Bot kind/)
  off()
  rt.hooks.botModels('alex', fakeSource())()
})

test('the menu the browser gets keeps the documented fields only', () => {
  assert.deepEqual(cleanMenu(undefined), { entries: [], loading: true })
  assert.deepEqual(cleanMenu({
    entries: [
      { id: ' a ', label: 'A', secret: 'x', current: 'yes', levels: [{ id: 'low' }, { name: 'no id' }], privacy: { kind: 'elsewhere' } },
      { label: 'no id' },
      { id: 'b', privacy: { kind: 'relay', provider: 'ChatGPT', via: 'Alex Automagik', memories: 'no', token: 't' }, confirm: true, answering: true },
    ],
    level: 7,
    status: { kind: 'later', answering: 'Granite' },
    error: '',
    key: 'k',
  }), {
    entries: [
      { id: 'a', label: 'A', levels: [{ id: 'low', name: 'low' }] },
      { id: 'b', label: 'b', privacy: { kind: 'relay', provider: 'ChatGPT', via: 'Alex Automagik' }, confirm: true, answering: true },
    ],
  })
})

test('list_bots names what a host-owned Bot answers with, never its saved DSH model', async (t) => {
  const { rt, stop } = start()
  t.after(stop)
  t.after(rt.hooks.botModels('alex', fakeSource()))
  await rt.load()
  const listBots = rt.ctx.registeredTools.get('list_bots')
  const text = await listBots.execute({}, { agent: { id: 'm1' } })
  const line = text.split('\n').find(row => row.startsWith('- Alex'))
  assert.match(line, /answers with Granite 4\.1 3B/)
  assert.doesNotMatch(text, /luna|gpt-5\.6/)
  assert.equal(rt.hostAnsweringOf(rt.botOf('a1')), 'Granite 4.1 3B')
  assert.equal(rt.hostAnsweringOf(rt.botOf('m1')), undefined)
})

test('an ordinary Bot with attached role alex is not hostOwned while the kind:alex Bot is', async (t) => {
  const selected = []
  const { rt, call, stop } = start({
    b1: { id: 'b1', name: 'Helper', role: 'Assistant', instructions: '', createdAt: 3, sessionId: 'b1-session', model: 'luna/gpt-5.6', appliedModel: 'luna/gpt-5.6' },
  }, {
    llm: {
      listProviders: () => [{ id: 'luna', name: 'Luna' }, { id: 'deepseek', name: 'DeepSeek' }],
      listModels: async provider => (provider === 'luna' ? [{ id: 'gpt-5.6' }] : [{ id: 'chat' }]),
    },
    sessionController: {
      async selectModel({ sessionId, provider, model }) {
        selected.push([sessionId, `${provider}/${model}`])
        return { selected: { provider, model } }
      },
    },
  })
  t.after(stop)
  const offRole = rt.hooks.role({ id: 'alex', name: 'Alex', version: '1.0.0' })
  t.after(offRole)
  const alexSource = fakeSource(MENU)
  t.after(rt.hooks.botModels('alex', alexSource))

  await rt.load()
  assert.equal(rt.hostOwned(rt.botOf('a1')), true)
  assert.equal(rt.hostOwned(rt.botOf('b1')), false)

  await rt.attachRole('b1', 'alex')
  assert.equal(rt.hasRole('b1', 'alex'), true)
  // Attaching the alex role does not make an ordinary Bot hostOwned or route its model picks to Alex.
  assert.equal(rt.hostOwned(rt.botOf('b1')), false)
  assert.equal(rt.hostOwned(rt.botOf('a1')), true)

  const state = (await call('state')).value
  assert.deepEqual(Object.keys(state.hostModels), ['a1'])
  assert.deepEqual(state.hostModels.a1, cleanMenu(MENU))
  assert.equal(state.hostModels.b1, undefined)
  assert.equal(rt.hostAnsweringOf(rt.botOf('a1')), 'Granite 4.1 3B')
  assert.equal(rt.hostAnsweringOf(rt.botOf('b1')), undefined)

  // Picking a model on the kind:alex Bot goes to the plugin; updating the role-holder keeps its DSH model selection on DSH.
  selected.length = 0
  assert.equal((await call('update-bot', { id: 'a1', model: 'granite' })).ok, true)
  assert.deepEqual(alexSource.picks, [['a1', { id: 'granite' }]])
  assert.deepEqual(selected, [])
  assert.equal((await call('update-bot', { id: 'b1', model: 'deepseek/chat' })).ok, true)
  assert.deepEqual(alexSource.picks, [['a1', { id: 'granite' }]])
  assert.deepEqual(selected, [['b1-session', 'deepseek/chat']])
  assert.equal(rt.botOf('b1').model, 'deepseek/chat')
  assert.equal(await rt.desiredModel(rt.botOf('a1')), undefined)
  assert.equal(await rt.desiredModel(rt.botOf('b1')), 'deepseek/chat')
})
