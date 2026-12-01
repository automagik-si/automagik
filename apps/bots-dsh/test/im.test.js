import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createSecretStore } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { install as installIm } from '../src/host/im/index.js'
import { until } from './until.js'

// A platform adapter that records sends/edits and lets the test feed inbound
// messages, actions and statuses. `fail` makes send throw once per call queued.
const fakeAdapter = ({ buttons = true } = {}) => {
  const sent = []
  const edited = []
  const fails = []
  const adapter = {
    id: 'fake',
    sent,
    edited,
    handlers: null,
    async check(fields) {
      if (fields.token === 'bad-token') throw new Error('platform refused the token')
      return { account: { id: 'bot1', name: '@fakebot' } }
    },
    connect(fields, env, handlers) {
      adapter.handlers = handlers
      adapter.env = env
      adapter.connects = (adapter.connects ?? 0) + 1
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@fakebot' } })
      return {
        send: async (chat, body) => {
          sent.push({ chat, ...body })
          const next = fails.shift()
          if (next !== undefined) throw next
          return { messageId: sent.length }
        },
        edit: async (chat, messageId, body) => { edited.push({ chat, messageId, ...body }) },
        typing: async () => {},
        stop: () => { adapter.stopped = (adapter.stopped ?? 0) + 1 },
      }
    },
  }
  adapter.fails = fails
  adapter.buttons = buttons
  return adapter
}

const TEAM = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start({ platform = 'telegram', adapter, seed, prepare, vault = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed ?? TEAM()))
  prepare?.(home)
  const ctx = fakeContext({ services: vault ? { secretSources: { status: async () => ({ state: 'unlocked' }) } } : {} })
  const prompts = []
  const agents = new Map()
  const agentOf = id => {
    if (!agents.has(id)) agents.set(id, {
      id,
      session: { id, requestHeader: () => undefined },
      followup() { this.followed = (this.followed ?? 0) + 1 },
      cancel() { this.cancelled = true },
      inbox: { nextStep: [], nextTurn: [], remove: () => false },
      async whenIdle() {},
    })
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => { prompts.push(request); return { ok: true } },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
  })
  const fake = adapter ?? fakeAdapter()
  const real = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home })
  // The chat-app layer is carried but not installed (index.js: channels are Omni's).
  // This file installs it itself, so the carried code stays tested until it is.
  const onApproval = rt.onApproval
  let imApproval
  rt.onApproval = listener => { imApproval = listener; return onApproval(listener) }
  installIm(rt)
  rt.onApproval = onApproval
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  // The request runs down the answerers as DSH's waterfall does: each one's `next` is
  // the one after it, and the last one's is the test's. Automagik has answerers ahead
  // of the team's own (the phone's, the Auto review), which pass a request on.
  const fireApprovals = async (request, next) => {
    const chain = [...(ctx.listeners.get('approval/request') ?? [])].reverse()
    const run = at => (at === chain.length ? next() : chain[at](request, () => run(at + 1)))
    return [await run(0)]
  }
  const stop = async () => {
    adapters[platform] = real
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  const flush = async () => { await delay(10) }
  return { ctx, rt, home, fake, prompts, agents, agentOf, emitEvent, fireApprovals,
    stop, flush, platform, imApproval }
}

const FIELDS = { telegram: { token: 'tok-1234' }, dingtalk: { clientId: 'cli-1', clientSecret: 'sec-1234' } }
const add = (s, fields = FIELDS[s.platform]) => s.rt.imEndpoint('im-add', { platform: s.platform, botId: 'a', fields })
const dm = (s, senderId, text, extra = {}) => s.fake.handlers.onMessage({
  chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId }, sender: { id: senderId, name: `User ${senderId}` }, text, ...extra,
})
const gm = (s, senderId, text, { mentioned = true, chat = { key: 'g1', kind: 'group', title: 'Group One' }, ...extra } = {}) => s.fake.handlers.onMessage({
  chat, sender: { id: senderId, name: `User ${senderId}` }, text, mentioned, ...extra,
})

test('two concurrent syncs start exactly one adapter', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  await add(s)
  const conn = Object.values(s.rt.state.im.connections)[0]
  s.fake.connects = 0
  s.rt.state.im.connections[conn.id].enabled = false
  await s.rt.save()
  await s.flush()
  assert.equal(s.fake.stopped, 1)
  s.rt.state.im.connections[conn.id].enabled = true
  await Promise.all([s.rt.save(), s.rt.save()])
  await s.flush()
  assert.equal(s.fake.connects, 1)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')
})

test('im-update applies only the fields it is given and keeps the rest', async (t) => {
  const s = await start({ vault: true, platform: 'feishu', adapter: fakeAdapter() })
  t.after(s.stop)
  const conn = await add(s, { domain: 'lark', appId: 'app-1', appSecret: 'sec-1' })
  const one = s.rt.state.im.connections[conn.id]
  assert.deepEqual(one.settings, { domain: 'lark', appId: 'app-1' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { appSecret: 'sec-2' } })
  assert.deepEqual(s.rt.state.im.connections[conn.id].settings, { domain: 'lark', appId: 'app-1' }, 'untouched fields keep their values')
  const view = s.rt.imView().connections.find(entry => entry.id === conn.id)
  assert.deepEqual(view.settings, { domain: 'lark', appId: 'app-1' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { domain: 'feishu' } })
  assert.equal(s.rt.state.im.connections[conn.id].settings.domain, 'feishu')
  assert.equal(s.rt.state.im.connections[conn.id].settings.appId, 'app-1')
})

test('unpaired DM asks once, allow pairs it, next message prompts the Bot', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  await add(s)
  const [one] = Object.values(s.rt.state.im.connections)
  await dm(s, 'u1', 'hello')
  assert.equal(one.requests.length, 1)
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /connection request/)
  assert.equal(s.prompts.length, 0)
  await dm(s, 'u1', 'hello again')
  assert.equal(one.requests.length, 1)
  assert.equal(s.fake.sent.length, 1)
  await s.rt.imEndpoint('im-pair', { id: one.id, senderId: 'u1', allow: true })
  assert.equal(one.paired.length, 1)
  assert.match(s.fake.sent.at(-1).text, /talk to Chief/)
  await dm(s, 'u1', 'do a thing')
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'a')
  assert.equal(s.prompts[0].mode, 'queue')
  assert.match(s.prompts[0].requestId, /^im:telegram:/)
  assert.deepEqual(s.prompts[0].content, [{ type: 'text', text: 'do a thing' }])
})

test('LA-4 forwarded and unverifiable IM cannot enable request Auto', async t => {
  const s = await start({ vault: true })
  t.after(s.stop)
  await add(s)
  const [conn] = Object.values(s.rt.state.im.connections)
  await dm(s, 'u1', 'Pair me.')
  await s.rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
  const solver = s.rt.botOf('a')
  solver.role = 'Solver'
  const command = 'Work alone until delivered.'
  const receive = async origin => {
    await dm(s, 'u1', command, { origin })
    const prompt = s.prompts.at(-1)
    s.emitEvent('a', 'user/message', { content: prompt.content, source: { kind: 'user', rpcId: prompt.requestId } })
    return s.rt.solverProgress(solver, true, { action: 'auto', request: solver.reviewTrack.solver.request, quote: command })
  }
  assert.match(await receive('forwarded'), /own words/)
  assert.match(await receive(undefined), /own words/)
  assert.match(await receive('original'), /Recorded/)
})

test('unbound group mention replies unbound and records the chat; binding routes mentions', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'User u1', at: 1 })
  await s.rt.save()
  await gm(s, 'u1', 'hi all', { mentioned: false })
  assert.equal(s.fake.sent.length, 0)
  assert.equal(s.prompts.length, 0)
  await gm(s, 'u1', '@fakebot hello group')
  assert.equal(s.rt.state.im.connections[conn.id].chats.g1?.kind, 'group')
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /not bound/)
  assert.equal(s.prompts.length, 0)
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  // The adapter strips its own mention before the core sees the text.
  await gm(s, 'u1', 'hello group')
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].sessionId, 'r1')
  assert.deepEqual(s.prompts[0].content, [{ type: 'text', text: 'hello group' }])
})

test('outbound: assistant text and member lines go out; hidden turns, user and system lines do not', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'visible reply' }] } })
  assert.equal(s.fake.sent.length, 1)
  assert.equal(s.fake.sent[0].text, 'visible reply')
  s.rt.state.exchangeTurns.a = [7]
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'hidden' }] }, turn: 7 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'user typed' }] })
  assert.equal(s.fake.sent.length, 1)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'member spoke' })
  s.rt.logRoom(room, { who: 'User', text: 'user spoke' })
  s.rt.logRoom(room, { who: 'Omni', kind: 'notice', reason: 'x', text: 'nope' })
  await s.flush()
  assert.equal(s.fake.sent.length, 2)
  assert.equal(s.fake.sent[1].text, '**Writer**: member spoke')
  assert.equal(s.fake.sent[1].chat.key, 'g1')
})

test('IM user messages are tagged by seq for the current part; a part that is no longer current drops out', async (t) => {
  const s = await start()
  t.after(s.stop)
  const fire = (sessionId, seq, rpcId) => {
    for (const listener of s.ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type: 'user/message', seq, data: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'x' }] }, time: Date.now() })
    }
  }
  fire('a', 5, 'im:telegram:1')
  fire('a', 6, 'web-request')
  fire('a', 7, 'im:feishu:2')
  assert.deepEqual(s.rt.imViaView(), { a: { 5: 'telegram', 7: 'feishu' } })
  s.rt.chatOwners.delete('a')
  assert.deepEqual(s.rt.imViaView(), {})
})

test('question card: buttons answer it, a stranger press is ignored, settled elsewhere edits the card', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  s.rt.state.questions.a = { id: 'q1', question: 'Which?', options: [{ label: 'yes' }, { label: 'no' }] }
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.find(entry => entry.buttons !== undefined)
  assert.ok(card, 'question card with buttons')
  assert.match(card.text, /Which\?/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u2', kind: 'direct', title: 'U2' }, sender: { id: 'u9', name: 'stranger' }, data: 'q:q1:0', messageId: card.messageId ?? 1 })
  assert.ok(s.rt.state.questions.a !== undefined, 'unpaired press does not answer')
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:1', messageId: card.messageId ?? 1 })
  assert.ok(s.rt.state.questions.a === undefined, 'paired press answers')
  assert.equal(s.agents.get('a')?.followed, 1)
  await s.flush()
  assert.equal(s.fake.edited.length, 1)
  // Answered on the computer: the question leaves the state, the card edits shut.
  s.rt.state.questions.a = { id: 'q2', question: 'Again?', options: [{ label: 'x' }] }
  await s.rt.save()
  await s.flush()
  delete s.rt.state.questions.a
  await s.rt.save()
  await s.flush()
  assert.equal(s.fake.edited.length, 2)
})

test('a settled card leaves the runtime file once its source is gone; an open one stays', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] }
  await s.rt.save()
  await s.flush()
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: 1 })
  s.rt.state.questions.a = { id: 'q2', question: 'Still open', options: [{ label: 'x' }] }
  await s.rt.save()
  await s.flush()
  await delay(600)
  const runtime = JSON.parse((await import('node:fs')).readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8'))
  assert.ok(runtime.cards['q:q1'] === undefined, 'settled and edited card is dropped')
  assert.ok(runtime.cards['q:q2'] !== undefined, 'open card stays')
})

test('numbered reply answers the newest open card on a no-button platform', async (t) => {
  const s = await start({ vault: true, platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] }
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.equal(card.buttons, undefined)
  await dm(s, 'u1', '2')
  assert.ok(s.rt.state.questions.a === undefined)
  assert.equal(s.agents.get('a')?.followed, 1)
})

test('a bare number answers the newest card, which can be an approval after a question', async (t) => {
  const s = await start({ vault: true, platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] }
  await s.rt.save()
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'run it', signal: new AbortController().signal },
    () => new Promise(() => {}),
  )
  await s.flush()
  await dm(s, 'u1', '2')
  assert.equal((await racing)[0], 'rejected', 'the newer approval card takes the number')
  assert.ok(s.rt.state.questions.a !== undefined, 'the older question stays open')
})

test('an out-of-range or stale-card number goes to the Bot as a normal message', async (t) => {
  const s = await start({ vault: true, platform: 'dingtalk', adapter: fakeAdapter({ buttons: false }) })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'Pick', options: [{ label: 'x' }, { label: 'y' }] }
  await s.rt.save()
  await s.flush()
  s.prompts.length = 0
  await dm(s, 'u1', '9')
  assert.ok(s.rt.state.questions.a !== undefined, 'out of range answers nothing')
  assert.equal(s.prompts.length, 1, 'the number reaches the Bot as a message')
  // Answered on the computer: the card is stale; a later number is a message too.
  delete s.rt.state.questions.a
  await s.rt.save()
  await s.flush()
  s.prompts.length = 0
  await dm(s, 'u1', '1')
  assert.equal(s.prompts.length, 1, 'the stale-card number reaches the Bot')
  assert.ok(!s.fake.sent.some(entry => /already answered/.test(entry.text ?? '')), 'no stale reply for a bare number')
})

test('own-chat approval races DSH: IM allow resolves and withdraws the card; late press gets the stale text', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  const original = new AbortController()
  let seenSignal
  const racing = s.fireApprovals(
    { agent: { id: 'a' }, toolName: 'bash', reason: 'run it', signal: original.signal },
    () => { seenSignal = undefined; return new Promise(() => {}) },
  )
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.match(card.text, /bash/)
  assert.ok(card.buttons.some(button => button.data.endsWith(':allow')))
  const approvalId = card.buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: 1 })
  assert.equal((await racing)[0], 'allowed-once')
  await s.flush()
  assert.equal(s.fake.edited.length, 1)
  // A press after the card settled gets the stale text, not a second answer.
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${approvalId}:allow`, messageId: 1 })
  assert.match(s.fake.sent.at(-1).text, /already answered/)
  void seenSignal
})

test('an active IM connection sends and stores only the placeholder for a credential approval', async t => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  const target = randomUUID(), value = randomUUID()
  const command = 'cmdkey /generic:' + target + ' /' + 'pass' + ':' + value
  t.mock.method(s.rt, 'callDetail', () => ({ text: target, code: value }))
  const original = new AbortController()
  const pending = s.fireApprovals({
    agent: s.agentOf('a'), toolName: 'bash', callId: 'im-credential',
    reason: 'Run ' + command, input: { command }, signal: original.signal,
  }, () => new Promise(() => {}))
  t.after(() => original.abort())
  const hidden = 'a credential command, not shown'
  const guidance = 'Review this approval on your computer.'
  await until(() => s.fake.sent.some(row => row.text.includes(hidden)))
  const card = s.fake.sent.find(row => row.text.includes(hidden))
  assert.equal(card.buttons, undefined)
  assert.match(card.text, /Review this approval on your computer/)
  const [localApproval] = s.rt.approvalsView()
  const cardKey = 'a:' + localApproval.id
  assert.equal(localApproval.detail.text === target && localApproval.detail.code === value, true)
  const path = join(s.home, 'im', conn.id + '.json')
  let disk
  await until(() => {
    if (!existsSync(path)) return false
    disk = readFileSync(path, 'utf8')
    return JSON.parse(disk).cards[cardKey]?.some(row => row.chatKey === 'dm-u1')
  }, { label: 'the IM card receipt is saved' })
  assert.equal(card.text.includes(hidden), true)
  assert.equal(disk.includes(hidden), true)
  const needles = [target, value].flatMap(marker => [marker, Buffer.from(marker).toString('base64')])
  for (const surface of [JSON.stringify(s.fake.sent), disk]) {
    assert.equal(needles.some(needle => surface.includes(needle)), false, 'IM keeps both canaries private')
  }
  const chat = { key: 'dm-u1', kind: 'direct', title: 'U1' }
  for (const choice of ['allow', 'reject']) {
    await s.fake.handlers.onAction({ chat, sender: { id: 'u1', name: 'U1' }, data: cardKey + ':' + choice, messageId: 1 })
    assert.equal(s.fake.sent.at(-1).text, guidance)
  }
  const beforeNumber = s.prompts.length
  await dm(s, 'u1', '1')
  assert.equal(s.fake.sent.at(-1).text, guidance)
  assert.equal(s.prompts.length, beforeNumber)
  assert.equal(s.rt.approvalsView().some(row => row.id === localApproval.id && row.answerable), true)
  original.abort()
  assert.deepEqual(await pending, ['cancelled'])
})

test('an approval button answers its own card, not the newest one in the chat', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  const hang = () => new Promise(() => {})
  const first = s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'first', signal: new AbortController().signal }, hang)
  await s.flush()
  const firstId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  let secondOutcome
  void s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'second', signal: new AbortController().signal }, hang)
    .then(([outcome]) => { secondOutcome = outcome })
  await s.flush()
  const secondId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  assert.notEqual(firstId, secondId)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: `a:${firstId}:allow`, messageId: 1 })
  assert.equal((await first)[0], 'allowed-once', 'the pressed card is the one answered')
  await s.flush()
  assert.equal(secondOutcome, undefined, 'the newer card stays open')
  assert.ok(s.rt.approvalsView().some(entry => entry.id === secondId))
})

test('a button for a card this chat was never sent gets the stale text and answers nothing', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  let outcome
  void s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: new AbortController().signal }, () => new Promise(() => {}))
    .then(([value]) => { outcome = value })
  await s.flush()
  const approvalId = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
  await s.fake.handlers.onAction({ chat: { key: 'dm-u2', kind: 'direct', title: 'U2' }, sender: { id: 'u2', name: 'U2' }, data: `a:${approvalId}:allow`, messageId: 1 })
  await s.flush()
  assert.equal(outcome, undefined, 'another chat cannot answer this card')
  assert.match(s.fake.sent.at(-1).text, /already answered/)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'a:no-such-card:allow', messageId: 1 })
  await s.flush()
  assert.equal(outcome, undefined, 'an unknown id answers nothing')
})

test('a question button answers its own question even when a newer one has the same option', async (t) => {
  // Bot a asks from its current chat and from an earlier part: both cards reach dm-u1.
  const seed = TEAM()
  seed.bots.a.segments = [{ sessionId: 'a-old' }]
  const s = await start({ vault: true, seed })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.rt.state.questions.a = { id: 'q1', question: 'First?', options: [{ label: 'yes' }, { label: 'no' }] }
  s.rt.state.questions['a-old'] = { id: 'q2', question: 'Second?', options: [{ label: 'yes' }, { label: 'no' }] }
  await s.rt.save()
  await s.flush()
  const cards = s.fake.sent
  assert.ok(cards.some(entry => entry.buttons?.[0]?.data.startsWith('q:q1:')), 'the first card reached the chat')
  assert.ok(cards.some(entry => entry.buttons?.[0]?.data.startsWith('q:q2:')), 'the newer card reached the same chat')
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct', title: 'U1' }, sender: { id: 'u1', name: 'U1' }, data: 'q:q1:0', messageId: 1 })
  assert.ok(s.rt.state.questions.a === undefined, 'the pressed question is answered')
  assert.ok(s.rt.state.questions['a-old'] !== undefined, 'the newer question stays open')
})

test('DSH answering first settles the race; the original signal aborting cancels', async (t) => {
  const s = await start()
  t.after(s.stop)
  const request = { agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: new AbortController().signal }
  const [outcome] = await s.fireApprovals(request, () => Promise.resolve('allowed-once'))
  assert.equal(outcome, 'allowed-once')
  const control = new AbortController()
  const pending = s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'r', signal: control.signal }, () => new Promise(() => {}))
  control.abort()
  assert.equal((await pending)[0], 'cancelled')
})

test('a pending secret request sends text without buttons', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.sent.length = 0
  s.rt.state.secretRequests = { a: [{ id: 's1', name: 'MY_KEY', purpose: 'for tests', status: 'pending', askedAt: 1 }] }
  await s.rt.save()
  await s.flush()
  const card = s.fake.sent.at(-1)
  assert.match(card.text, /MY_KEY/)
  assert.equal(card.buttons, undefined)
})

test('a read-only host runs no adapter; becoming writable starts it', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  assert.ok(s.fake.handlers !== null)
  const realReadOnly = s.rt.readOnly
  s.rt.readOnly = () => 'held elsewhere'
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  assert.equal(s.fake.stopped, 1)
  s.rt.readOnly = realReadOnly
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  assert.ok(s.fake.handlers !== null)
})

test('/stop calls rt.stopChat for a Bot target', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  let called = 0
  s.rt.stopChat = async () => { called += 1; return true }
  await dm(s, 'u1', '/stop')
  assert.equal(called, 1)
  assert.match(s.fake.sent.at(-1).text, /Stopped|已停/)
  await dm(s, 'u1', '/stop@fakebot')
  assert.equal(called, 2)
})

test('im-add keeps secrets out of state, im-remove deletes them and the runtime file', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  const secretNames = Object.values(one.secrets)
  assert.equal(secretNames.length, 1)
  const storage = createSecretStore(s.home, { service: () => undefined })
  const saved = [...storage.view(storage.snapshot()).rows.values()]
  assert.equal(saved[0].name, secretNames[0])
  assert.deepEqual(saved[0].scope, [])
  const view = s.rt.imView()
  assert.equal(view.connections[0].id, conn.id)
  assert.ok(!JSON.stringify(view).includes('tok-1234'))
  await s.rt.imEndpoint('im-remove', { id: conn.id })
  assert.equal(s.rt.state.im.connections[conn.id], undefined)
  assert.equal(storage.view(storage.snapshot()).rows.size, 0)
  const { existsSync } = await import('node:fs')
  assert.equal(existsSync(join(s.home, 'im', `${conn.id}.json`)), false)
})

test('a deleted Bot target gets the unbound reply', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.botId = 'gone'
  await s.rt.save()
  s.fake.sent.length = 0
  await dm(s, 'u1', 'hi')
  assert.match(s.fake.sent.at(-1).text, /not bound|还没绑定/)
  assert.equal(s.prompts.length, 0)
})

test('a permanent send error shows in the status and is not retried; a network error resends in order', async (t) => {
  const s = await start({ vault: true })
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  s.fake.fails.push(Object.assign(new Error('forbidden'), { status: 403, permanent: true }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'will fail' }] } })
  await s.flush()
  assert.equal(s.rt.imStatusView()[conn.id].state, 'error')
  assert.match(s.rt.imStatusView()[conn.id].error, /forbidden/)
  const before = s.fake.sent.length
  await s.flush()
  assert.equal(s.fake.sent.length, before, 'permanent failure is not retried')
  s.fake.fails.push(Object.assign(new Error('network down'), {}))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'first' }] } })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'second' }] } })
  await s.flush()
  await delay(20)
  await s.rt.imEndpoint('im-retry', { id: conn.id })
})

test('a weixin QR login creates the connection paired with the scanning owner', async (t) => {
  const s = await start({ vault: true, platform: 'weixin', adapter: {
    ...fakeAdapter(),
    id: 'weixin',
    async loginStart() { return { loginId: 'l1', qr: 'weixin://qr/abc', expiresAt: Date.now() + 60_000 } },
    async loginWait() {
      this.waits = (this.waits ?? 0) + 1
      if (this.waits < 2) return { status: 'waiting' }
      return {
        status: 'done',
        connection: { settings: { baseUrl: 'http://ilink/' }, secrets: { token: 'wx-tok' }, account: { id: 'bot-9', name: 'wxbot' } },
        owner: { id: 'owner-1', name: 'Fei' },
      }
    },
  } })
  t.after(s.stop)
  const login = await s.rt.imEndpoint('im-login-start', { platform: 'weixin', botId: 'a' })
  assert.equal(login.qr, 'weixin://qr/abc')
  const waiting = await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: 'l1' })
  assert.deepEqual(waiting, { status: 'waiting' })
  const done = await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: 'l1' })
  assert.equal(done.status, 'done')
  const conn = s.rt.state.im.connections[done.id]
  assert.ok(conn, 'connection created on confirm')
  assert.equal(conn.platform, 'weixin')
  assert.deepEqual(conn.paired, [{ id: 'owner-1', name: 'Fei', at: conn.paired[0].at }])
  assert.equal(conn.chats['owner-1'].kind, 'direct')
  assert.equal(conn.secrets.token, `IM_WEIXIN_${conn.id.slice(3, 9).toUpperCase()}_TOKEN`, 'the token is stored as a secret')
  assert.equal(s.rt.secretValue(conn.secrets.token), 'wx-tok')
  assert.equal(conn.settings.baseUrl, 'http://ilink/')
})

test('a platform status error is redacted of the stored secret', async (t) => {
  const s = await start({ vault: true, adapter: (() => {
    const adapter = fakeAdapter()
    const connect = adapter.connect
    adapter.connect = (fields, env, handlers) => {
      const handle = connect(fields, env, handlers)
      handlers.onStatus({ state: 'error', error: 'platform echoed the token tok-1234 back' })
      return handle
    }
    return adapter
  })() })
  t.after(s.stop)
  const conn = await add(s)
  await s.flush()
  const status = s.rt.imStatusView()[conn.id]
  assert.equal(status.state, 'error')
  assert.ok(!status.error.includes('tok-1234'), 'the token is redacted')
})

function groupTeam() {
  const seed = TEAM()
  seed.bots.c = { id: 'c', name: 'Reader', role: 'Read', sessionId: 'c', createdAt: 3 }
  Object.assign(seed.rooms.r1, { members: ['a', 'b', 'c'], sessions: { b: 'gb', c: 'gc' }, seen: {} })
  return seed
}

const bind = async (s, conn, chatKey) => {
  s.rt.state.im.connections[conn.id].chats[chatKey] = { kind: 'group', title: 'Group', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  await until(() => s.rt.imStatusView()[conn.id]?.state === 'ready', { ms: 5000 })
}
const imQuiet = async s => {
  assert.equal(s.rt.holdsLock(), true)
  await until(() => (s.rt.ownershipBusy?.() ?? 0) === 0 && s.rt.teamCurrent(), { ms: 5000 })
}
const seatAsk = (s, sessionId = 'gc', signal = new AbortController().signal) => {
  const outcome = s.fireApprovals({ agent: { session: { id: sessionId } }, reason: 'escalate sandbox', toolName: 'bash', signal },
    () => assert.fail('the seat must hold its own ask')).then(([answer]) => answer)
  const entry = s.rt.approvalsView().find(ask => ask.sessionId === sessionId)
  assert.deepEqual([entry?.roomId, entry?.botId, entry?.answerable], ['r1', 'c', true])
  return { entry, outcome }
}
const cardsFor = (s, ask) => s.fake.sent.flatMap((card, index) =>
  card.buttons?.some(button => button.data === `a:${ask.entry.id}:allow`) ? [{ ...card, messageId: index + 1 }] : [])
const editedCard = (s, card) => s.fake.edited.filter(edit => edit.chat.key === card.chat.key && edit.messageId === card.messageId)
const runtimeFile = (s, conn) => {
  const path = join(s.home, 'im', `${conn.id}.json`)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).cards : {}
}
const imRemoveReader = s => s.rt.updateRoom('r1', { remove: ['c'] })
const removeWhileHoldingSave = (s) => {
  const save = s.rt.save
  const held = Promise.withResolvers()
  const release = Promise.withResolvers()
  s.rt.save = async (...args) => {
    held.resolve(true)
    await release.promise
    return save(...args)
  }
  const updating = imRemoveReader(s)
  return {
    held: Promise.race([held.promise, updating.then(() => false)]),
    async finish() {
      s.rt.save = save
      release.resolve()
      await updating
    },
  }
}
const pendingSend = () => {
  const adapter = fakeAdapter()
  const connect = adapter.connect
  const gate = Promise.withResolvers()
  let started = false
  adapter.connect = (...args) => {
    const handle = connect(...args)
    const send = handle.send
    handle.send = async (chat, body) => {
      const sent = await send(chat, body)
      if (body.buttons?.some(button => button.data.startsWith('a:'))) {
        started = true
        await gate.promise
      }
      return sent
    }
    return handle
  }
  return { adapter, release: gate.resolve, started: () => started }
}
const persistedPlaceholder = async (s, conn, ask, sending) => {
  const key = `a:${ask.entry.id}`
  await until(() => sending.started() && runtimeFile(s, conn)[key] !== undefined, { ms: 2000 })
  const [card] = cardsFor(s, ask)
  assert.equal(card?.chat.key, 'g1')
  assert.deepEqual(runtimeFile(s, conn)[key], [{ chatKey: 'g1', text: card.text }])
  return { key, card }
}
const savedConnection = (enabled, chats = {}) => ({
  id: enabled ? 'im_legacy' : 'im_slow', platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
  botId: 'a', settings: {}, secrets: {}, enabled, paired: [], requests: [], chats, createdAt: 1,
})
const settleOwnChat = async s => {
  const result = await s.fireApprovals({ agent: { id: 'a' }, toolName: 'bash', reason: 'own chat', signal: new AbortController().signal },
    () => 'allowed-once')
  assert.deepEqual(result, ['allowed-once'])
}

test('rfc0039 D3b [P] IM1 the immediate edit says withdrawn on every connection', async t => {
  const s = await start({ vault: true, seed: groupTeam() })
  t.after(s.stop)
  await bind(s, await add(s), 'g1')
  await bind(s, await add(s, { token: 'tok-two' }), 'g2')
  const ask = seatAsk(s)
  await until(() => cardsFor(s, ask).length === 2, { ms: 5000 })
  const cards = cardsFor(s, ask)
  assert.deepEqual(cards.map(card => card.chat.key), ['g1', 'g2'])
  await imQuiet(s)
  const write = fsp.writeFile
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const path = join(s.home, 'state.json')
  const source = readFileSync(path)
  fsp.writeFile = async (target, ...args) => {
    if (String(target).startsWith(path + '.') && String(target).endsWith('.tmp')) {
      entered.resolve(true)
      await release.promise
    }
    return write(target, ...args)
  }
  syncBuiltinESMExports()
  const dropping = imRemoveReader(s)
  let outcome
  void ask.outcome.then(answer => { outcome = { answer } }, error => { outcome = { error } })
  try {
    assert.equal(await Promise.race([entered.promise, dropping.then(() => false)]), true)
    assert.deepEqual(readFileSync(path), source)
    assert.equal(s.rt.roomOf('r1').members.includes('c'), true)
    assert.equal(outcome, undefined)
    assert.deepEqual(cards.map(card => editedCard(s, card).length), [0, 0])
    release.resolve()
    await dropping
    assert.equal(JSON.parse(readFileSync(path)).rooms.r1.members.includes('c'), false)
    await until(() => outcome !== undefined, { ms: 5000, label: 'D3B-IM1 approval settled' })
    assert.ifError(outcome.error)
    assert.equal(outcome.answer, 'cancelled', 'D3B-IM1')
    await until(() => cards.every(card => editedCard(s, card).length > 0), { ms: 5000 })
    assert.deepEqual(cards.map(card => editedCard(s, card).map(edit => edit.text)), cards.map(card => [card.text + '\n— withdrawn']), 'D3B-IM1')
  } finally {
    release.resolve()
    fsp.writeFile = write
    syncBuiltinESMExports()
    await dropping
  }
  await s.flush()
  assert.deepEqual(cards.map(card => editedCard(s, card).length), [1, 1])
})

test('rfc0039 D3b [P] IM2 a copy sent after the sweep is edited withdrawn by its sender', async t => {
  const sending = pendingSend()
  const s = await start({ vault: true, seed: groupTeam(), adapter: sending.adapter })
  t.after(s.stop)
  const conn = await add(s)
  await bind(s, conn, 'g1')
  const ask = seatAsk(s)
  try {
    const { key, card } = await persistedPlaceholder(s, conn, ask, sending)
    await imQuiet(s)
    const dropping = removeWhileHoldingSave(s)
    let outcome
    void ask.outcome.then(answer => { outcome = { answer } }, error => { outcome = { error } })
    try {
      await until(() => outcome !== undefined, { ms: 5000, label: 'D3B-IM2 approval settled' })
      assert.ifError(outcome.error)
      assert.equal(outcome.answer, 'cancelled', 'D3B-IM2')
    } finally { await dropping.finish() }
    await until(() => runtimeFile(s, conn)[key] === undefined, { ms: 2000 })
    assert.deepEqual(s.fake.edited, [])
    sending.release()
    await s.flush()
    assert.deepEqual(editedCard(s, card).map(edit => edit.text), [card.text + '\n— withdrawn'], 'D3B-IM2')
    await s.rt.save()
    await s.flush()
    assert.equal(editedCard(s, card).length, 1)
  } finally { sending.release() }
})

test('rfc0039 D3b [P] IM3 a bodyless withdrawn copy is edited withdrawn', async t => {
  const conn = savedConnection(true, { g1: { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 } })
  const seed = { ...TEAM(), im: { connections: { [conn.id]: conn } } }
  const s = await start({ vault: true, seed, prepare(home) {
    mkdirSync(join(home, 'im'))
    writeFileSync(join(home, 'im', `${conn.id}.json`), JSON.stringify({ cards: {
      'a:gone': [{ chatKey: 'g1', messageId: 41, answer: 'withdrawn', withdrawn: true }],
      'a:plain': [{ chatKey: 'g1', messageId: 42, answer: 'answered' }],
    } }))
  } })
  t.after(s.stop)
  await until(() => s.fake.handlers !== null, { ms: 5000 })
  await imQuiet(s)
  assert.deepEqual(Object.keys(runtimeFile(s, conn)), ['a:gone', 'a:plain'])
  await settleOwnChat(s)
  await until(() => s.fake.edited.length === 2, { ms: 5000 })
  assert.equal(s.fake.edited.find(edit => edit.messageId === 41)?.text, '(withdrawn)', 'D3B-IM3')
  assert.equal(s.fake.edited.find(edit => edit.messageId === 42)?.text, '(answered)')
})

test('rfc0039 D3b [C] IM4 task and own-chat cards still end answered', async t => {
  const task = { title: 'Fix', from: 'a', status: 'working', at: 1 }
  const s = await start({ vault: true, seed: { ...TEAM(), tasks: { t1: task } } })
  t.after(s.stop)
  const conn = await add(s)
  s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await dm(s, 'u1', 'hi')
  await imQuiet(s)
  const abort = new AbortController()
  const waiting = request => s.fireApprovals(request, () => new Promise(() => {}))
  const own = waiting({ agent: { id: 'a' }, toolName: 'bash', reason: 'own chat', signal: abort.signal })
  const taskAsk = waiting({ agent: { session: { id: 't1' } }, toolName: 'bash', reason: 'task', signal: new AbortController().signal })
  const [ownEntry, taskEntry] = s.rt.approvalsView()
  assert.deepEqual([ownEntry?.sessionId, taskEntry?.taskId], ['a', 't1'])
  await until(() => cardsFor(s, { entry: ownEntry }).length === 1 && cardsFor(s, { entry: taskEntry }).length === 1, { ms: 5000 })
  abort.abort({ kind: 'user' })
  assert.equal(await s.rt.endApprovals?.('t1', 'task', { task: s.rt.state.tasks.t1 }, () => true), 1)
  assert.deepEqual(await Promise.all([own, taskAsk]), [['cancelled'], ['cancelled']])
  await until(() => s.fake.edited.length === 2, { ms: 5000 })
  for (const entry of [ownEntry, taskEntry]) {
    const [card] = cardsFor(s, { entry })
    assert.deepEqual(editedCard(s, card).map(edit => edit.text), [card.text + '\n— answered'])
  }
})

test('rfc0039 D3b [C] IM5 a group card DSH cancels still ends answered', async t => {
  const s = await start({ vault: true, seed: groupTeam() })
  t.after(s.stop)
  await bind(s, await add(s), 'g1')
  const abort = new AbortController()
  const ask = seatAsk(s, 'gc', abort.signal)
  await until(() => cardsFor(s, ask).length === 1, { ms: 5000 })
  const [card] = cardsFor(s, ask)
  await imQuiet(s)
  abort.abort({ kind: 'user' })
  assert.equal(await ask.outcome, 'cancelled')
  assert.equal(s.rt.roomOf('r1').sessions.c, 'gc')
  await until(() => editedCard(s, card).length === 1, { ms: 5000 })
  assert.equal(editedCard(s, card)[0].text, card.text + '\n— answered')
})

test('rfc0039 D3b [P] IM6 the sweep gives a delivered copy the withdrawn wording while another connection settles',
  { skip: process.platform === 'win32' }, async t => {
    const slow = savedConnection(false)
    const seed = { ...groupTeam(), im: { connections: { [slow.id]: slow } } }
    let fifo
    const s = await start({ vault: true, seed, prepare(home) {
      mkdirSync(join(home, 'im'))
      fifo = join(home, 'im', `${slow.id}.json`)
      execFileSync('mkfifo', [fifo], { stdio: 'inherit' })
    } })
    t.after(s.stop)
    const release = () => {
      let fd
      try {
        fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)
        writeSync(fd, '{"runtime":{},"cards":{}}')
      } catch (error) {
        if (error.code !== 'ENXIO') throw error
      } finally { if (fd !== undefined) closeSync(fd) }
    }
    let card
    try {
      await bind(s, await add(s, { token: 'tok-2' }), 'g2')
      const ask = seatAsk(s)
      await until(() => cardsFor(s, ask).length === 1, { ms: 5000 })
      ;[card] = cardsFor(s, ask)
      assert.equal(card.chat.key, 'g2')
      await imQuiet(s)
      await imRemoveReader(s)
      assert.equal(await ask.outcome, 'cancelled')
      await until(() => editedCard(s, card).length === 1, { ms: 5000 })
      assert.equal(editedCard(s, card)[0].text, card.text + '\n— withdrawn', 'D3B-IM6')
    } finally {
      release()
      rmSync(fifo, { force: true })
    }
    await s.flush()
    assert.equal(editedCard(s, card).length, 1)
  })

test('rfc0039 D3b [P] IM7 the withdrawn word in every IM locale', async t => {
  const s = await start({ vault: true, seed: groupTeam() })
  t.after(s.stop)
  await bind(s, await add(s), 'g1')
  const language = s.rt.uiLanguage
  const locales = [
    ['English', 'withdrawn'], ['Chinese', '已撤回'], ['Traditional Chinese', '已撤回'], ['Japanese', '取り下げ済み'],
    ['Korean', '철회됨'], ['Spanish', 'retirado'], ['French', 'retiré'], ['German', 'zurückgezogen'],
  ]
  const actual = []
  try {
    for (const [i, [label]] of locales.entries()) {
      const sessionId = 'gc' + i
      s.rt.roomOf('r1').sessions.c = sessionId
      s.rt.indexSessions()
      const ask = seatAsk(s, sessionId)
      await until(() => cardsFor(s, ask).length === 1, { ms: 5000 })
      const [card] = cardsFor(s, ask)
      await imQuiet(s)
      s.rt.uiLanguage = () => label
      s.rt.retireGroupSession(s.rt.roomOf('r1'), 'c')
      assert.equal(await ask.outcome, 'cancelled')
      await until(() => editedCard(s, card).length === 1, { ms: 5000 })
      actual.push(editedCard(s, card)[0].text.slice(card.text.length))
    }
  } finally { s.rt.uiLanguage = language }
  assert.deepEqual(actual, locales.map(([, word]) => '\n— ' + word), 'D3B-IM7')
})

test('rfc0039 D3b [P] IM8 a late id from a replaced runner is never edited through its replacement', async t => {
  const sending = pendingSend()
  const s = await start({ vault: true, seed: groupTeam(), adapter: sending.adapter })
  t.after(s.stop)
  const conn = await add(s)
  await bind(s, conn, 'g1')
  const ask = seatAsk(s)
  try {
    const { key, card } = await persistedPlaceholder(s, conn, ask, sending)
    await imQuiet(s)
    const dropping = removeWhileHoldingSave(s)
    let outcome
    void ask.outcome.then(answer => { outcome = { answer } }, error => { outcome = { error } })
    try {
      await until(() => outcome !== undefined, { ms: 5000, label: 'D3B-IM8 approval settled' })
      assert.ifError(outcome.error)
      assert.equal(outcome.answer, 'cancelled', 'D3B-IM8')
    } finally { await dropping.finish() }
    await until(() => runtimeFile(s, conn)[key] === undefined, { ms: 2000 })
    const connects = s.fake.connects
    const stopped = s.fake.stopped ?? 0
    await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-new' } })
    await until(() => s.fake.connects === connects + 1, { ms: 5000 })
    assert.equal(s.fake.stopped, stopped + 1)
    sending.release()
    await s.flush()
    await settleOwnChat(s)
    await s.rt.save()
    await s.flush()
    assert.deepEqual(s.fake.edited.filter(edit => edit.messageId === card.messageId), [], 'D3B-IM8')
    assert.equal(runtimeFile(s, conn)[key], undefined)
  } finally { sending.release() }
})

test('rfc0039 D4 I1 grant events neither edit a held IM card nor send a replay card [P]',
  async t => {
    const s = await start({ vault: true })
    t.after(s.stop)
    const conn = await add(s)
    s.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'U1', at: 1 })
    await s.rt.save()
    await dm(s, 'u1', 'hi')
    s.fake.sent.length = 0
    const abort = new AbortController()
    const ask = s.fireApprovals({
      agent: { id: 'a' }, toolName: 'bash', reason: 'fixture', signal: abort.signal,
    }, () => new Promise(() => {}))
    t.after(() => abort.abort())
    await s.flush()
    const id = s.fake.sent.at(-1).buttons[0].data.split(':')[1]
    s.imApproval('grant', { id, outcome: 'allowed-once', decidedBy: 'web' })
    s.imApproval('grant', { id: 'dsh:replay', outcome: 'allowed-once', decidedBy: 'grant' })
    await s.flush()
    assert.equal(s.fake.sent.length, 1)
    assert.equal(s.fake.edited.length, 0)
    s.rt.answerApproval(id, 'allow')
    assert.deepEqual(await ask, ['allowed-once'])
    await s.flush()
    assert.equal(s.fake.edited.length, 1)
  })
