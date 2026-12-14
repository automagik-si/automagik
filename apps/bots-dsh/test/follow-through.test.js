import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterRound } from './relay-rows.js'
import { setTimeout as realDelay } from 'node:timers/promises'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { immediate, until } from './until.js'
import { stripWrittenCalls, writesToolCall } from '../src/host/turns.js'
import { STEER_CUT } from '../src/host/constants.js'

// Omni in its own chat 'a'; Writer, the admin of group 'r1', speaks there from 'gb'.
const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Omni', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'gb' }, log: [], seq: 0, seen: {} } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

// One Omni host on `home`; a second start on the same home is a restart.
// Hosts by home: a home is removed only after its hosts stopped and their writes landed.
let rt
const started = new Map()

// The durable logs DSH keeps, by Session: what a Session's turns did and said.
// `inspect` stands in for DSH reading that log, when a test cannot read it.
async function start(home, logs, inspect) {
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const inbox = { nextStep: [], nextTurn: [], remove: () => false }
      const keep = (message) => { calls.push(message) }
      agents.set(sessionId, { session: { id: sessionId }, calls, inbox, followup: keep, steer: keep, cancel() {} })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      inspect: inspect ?? (async sessionId => ({ events: logs?.get(sessionId) ?? [] })),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  apply(ctx, { home })
  rt = ctx.provided.get('omniTeam')
  let seq = 0
  const emit = (id, type, data) => {
    // A Session already resolved by the test stands in for the one DSH emits, so a
    // test can give it a route or a size; otherwise only the id is known.
    const session = agents.get(id)?.session ?? { id }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, { type, seq: ++seq, data })
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...exec })
  const askApproval = sessionId => ctx.listeners.get('approval/request')[0]({ agent: { session: { id: sessionId } }, toolName: 'pwsh', reason: 'escalate sandbox' }, () => 'from-dsh')
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/omni-ui', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  await tool('list_bots', {}, 'a')
  const host = { ctx, rt, agentOf, emit, tool, call, askApproval, stop: () => ctx.dispose() }
  started.set(home, [...(started.get(home) ?? []), host])
  return host
}

const freshHome = (t, state = seed()) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-follow-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  t.after(async () => {
    await Promise.all((started.get(home) ?? []).map(host => host.stop()))
    started.delete(home)
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return home
}
const stateOf = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
// The team file is written in the background, and Windows may hold it busy for a
// moment: the retry waits on the clock, which the tests mock. Given `landed`
// (written below), the wait lasts until that write lands, however slow the disk.
const settleState = async (t, home, check, landed) => {
  let done = false
  landed?.then(() => { done = true })
  const deadline = performance.now() + 3000
  while (!check() && (landed === undefined ? performance.now() < deadline : !done)) {
    t.mock.timers.tick(100)
    await realDelay(10)
  }
  assert.ok(check(), 'condition not reached')
}
// The first team write of `host` after which `check` holds on disk. Each write syncs
// the file and waits behind the ones queued before it, which can take seconds on a
// busy disk.
const written = (host, check) => new Promise((resolve) => {
  const off = host.rt.onSaved(() => {
    if (!check()) return
    off()
    resolve()
  })
})
const settle = check => until(check, { poll: immediate })
const text = message => message.content.map(block => block.text ?? '').join('\n')
const notes = (home) => {
  try { return JSON.parse(readFileSync(join(home, 'inflight.json'), 'utf8')) } catch { return { turns: {}, queued: {} } }
}
// The diagnostics log, once the plugin's background write of it landed.
const readDiagnostics = async (home, wanted = () => true) => {
  const deadline = performance.now() + 3000
  while (performance.now() < deadline) {
    try {
      const text = readFileSync(join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
      const entries = text.trim() === '' ? [] : text.trim().split('\n').map(line => JSON.parse(line))
      // The log is written in the background: wait for the entry a test is after.
      if (wanted(entries)) return entries
    } catch {}
    await realDelay(10)
  }
  return []
}
const inflight = home => notes(home).turns ?? {}
// A message as DSH would replay it: the turn starts and takes it up.
const run = (host, sessionId, turn, message) => {
  host.emit(sessionId, 'turn/start', { turn })
  host.emit(sessionId, 'user/message', { content: message.content, source: message.source })
}

// Starts a round in 'r1' and opens Writer's turn in 'gb'.
async function openRoomTurn(t, host) {
  let result
  const stop = new AbortController()
  t.after(() => stop.abort())
  void host.tool('group_relay', {}, 'r1', { callId: 'c1', signal: stop.signal }).then(async (value) => { result = await afterRound(rt, 'r1', value) })
  await settle(() => host.agentOf('gb').calls.length === 1)
  run(host, 'gb', 1, host.agentOf('gb').calls[0])
  return () => result
}

test('a group turn cut off by a restart is picked up once, and the group is told', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  await openRoomTurn(t, first)
  void first.askApproval('gb')
  await settle(() => inflight(home).gb?.approval !== undefined)
  assert.deepEqual([inflight(home).gb.botId, inflight(home).gb.roomId, inflight(home).gb.trigger.role], ['b', 'r1', 'room'])
  await first.stop()

  const second = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('gb').calls.length === 1)
  const post = second.agentOf('r1').calls[0]
  assert.deepEqual([post.source.role, post.source.resumed, post.source.quiet, post.source.senderSessionId], ['post', true, true, 'b'])
  const resumed = second.agentOf('gb').calls[0]
  assert.deepEqual([resumed.source.role, resumed.source.resumed, resumed.source.roomId], ['room', true, 'r1'])
  assert.match(text(resumed), /^\[Group chat "Ops" · picking up after a restart\]/)
  assert.match(text(resumed), /approval to run pwsh \(escalate sandbox\)/)
  await settle(() => Object.keys(inflight(home)).length === 0)

  // The group shows the event, and the admin reads it on its next turn.
  second.emit('r1', 'user/message', { content: post.content, source: post.source })
  const relay = await afterRound(rt, 'r1', await second.tool('group_relay', {}, 'r1', { callId: 'c2', signal: new AbortController().signal }))
  assert.deepEqual(relay.replies.map(reply => [reply.kind, reply.name]), [['resumed', 'Writer']])
  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(state.rooms.r1.log.at(-1).kind, 'resumed')

  // Cut off again while picking it up: the group hears it, and the turn stays stopped.
  run(second, 'gb', 2, resumed)
  await settle(() => inflight(home).gb?.resumed === true)
  await second.stop()
  const third = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => third.agentOf('r1').calls.length === 1)
  assert.equal(third.agentOf('r1').calls[0].source.again, true)
  assert.equal(third.agentOf('gb').calls.length, 0)
})

test('a request cut off by a restart goes on under the same exchange; own-chat work resumes in the chat', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  run(first, 'b', 1, { content: [{ type: 'text', text: '[Message from Omni]\nDraft the plan' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'x1', senderName: 'Omni', senderSessionId: 'a', hop: 0 } })
  run(first, 'a', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  await settle(() => inflight(home).b?.trigger !== undefined && inflight(home).a !== undefined)
  await first.stop()

  const second = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('b').calls.length === 1 && second.agentOf('a').calls.length === 1)
  const request = second.agentOf('b').calls[0]
  assert.deepEqual([request.source.role, request.source.exchangeId, request.source.senderSessionId, request.source.resumed], ['request', 'x1', 'a', true])
  assert.match(text(request), /^\[Message from Omni · DeepSeek Harness restarted while you were working on it\]/)
  const own = second.agentOf('a').calls[0]
  assert.deepEqual([own.source.role, own.source.resumed], ['resume', true])
  assert.match(text(own), /^\[DeepSeek Harness restarted while you were working\]/)
  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(state.exchanges.length, 0)
})

test('when only Omni restarts, a turn still running or finished meanwhile is not picked up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  run(first, 'b', 1, { content: [{ type: 'text', text: '[Message from Omni]\nDraft the plan' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'x1', senderName: 'Omni', senderSessionId: 'a', hop: 0 } })
  run(first, 'a', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  await settle(() => inflight(home).b?.trigger !== undefined && inflight(home).a !== undefined)
  await first.stop()

  // DSH went on: Writer is still at work, and Omni's turn ends before the pick-up.
  const second = await start(home)
  second.agentOf('b').status = 'running'
  second.emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  t.mock.timers.tick(3000)
  // One read per check: two reads can see the old notes and the cleared ones.
  await settle(() => {
    const noted = inflight(home)
    return noted.b?.trigger?.exchangeId === 'x1' && noted.a === undefined
  })
  await second.rt.resumesDone
  assert.deepEqual([second.agentOf('a').calls.length, second.agentOf('b').calls.length], [0, 0])

  // Writer's turn stays noted, so a real restart still picks it up.
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
  await second.stop()
  const third = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => third.agentOf('b').calls.length === 1)
  assert.deepEqual([third.agentOf('b').calls[0].source.exchangeId, third.agentOf('a').calls.length], ['x1', 0])
})

// Omni asks Writer for the plan; Writer's turn takes it up and the work waits.
const askWriter = async (host, home) => {
  await host.tool('message_bot', { to: 'Writer', message: 'Draft the plan' }, 'a')
  const request = host.agentOf('b').calls[0]
  run(host, 'b', 1, request)
  await settle(() => inflight(home).b?.trigger?.exchangeId === request.source.exchangeId)
  return request
}

// The durable log of Writer's Session: the turn that took the request up, and what it said.
const writerLog = (request, said, reason = { kind: 'completed' }, route) => [
  ...(route === undefined ? [] : [{ type: 'request/context', seq: 0, data: route }]),
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, data: { source: request.source, content: request.content } },
  ...(said === undefined ? [] : [{ type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: said }] } } }]),
  { type: 'turn/end', seq: 4, data: { turn: 1, reason } },
]

for (const role of ['reply', 'report', 'resume']) {
  test(`a completed ${role} turn hands its continued work back after a plugin restart`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const state = seed()
    state.bots.c = { id: 'c', name: 'Reviewer', sessionId: 'c', createdAt: 3 }
    state.works = { x1: { from: 'a', to: 'b', open: [], results: [{ id: 'y1', name: 'Reviewer', text: 'The numbers check out.' }], at: 1 } }
    const home = freshHome(t, state)
    const logs = new Map()
    const first = await start(home, logs)
    const request = { content: [{ type: 'text', text: 'Go on with the plan.' }], source: { kind: 'bot', form: 'relay', role, exchangeId: 'continuation-1', work: 'x1', ...(role === 'reply' ? { senderSessionId: 'c', replyTo: 'y1' } : {}) } }
    run(first, 'b', 1, request)
    await settle(() => inflight(home).b?.trigger?.work === 'x1')
    logs.set('b', writerLog(request, 'The final plan is ready.'))
    await first.stop()
    const second = await start(home, logs)
    second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    t.mock.timers.tick(3000)
    await settle(() => second.agentOf('a').calls.length === 1)
    const reply = second.agentOf('a').calls[0]
    assert.equal(reply.source.replyTo, 'x1')
    assert.match(text(reply), /The final plan is ready/)
    assert.match(text(reply), /The numbers check out/)
    assert.equal(second.agentOf('c').calls.length, 0)
    await settleState(t, home, () => stateOf(home).works?.x1 === undefined)
  })
}

test('an answer a turn produced while Omni was not watching goes to the Bot that waits for it, once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const logs = new Map()
  const first = await start(home, logs)
  const request = await askWriter(first, home)
  const exchangeId = request.source.exchangeId
  // Writer answers, and Omni restarts before it sees the end of that turn.
  logs.set('b', writerLog(request, 'The plan is ready.'))
  await first.stop()

  const second = await start(home, logs)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('a').calls.length === 1)
  const reply = second.agentOf('a').calls[0]
  assert.deepEqual([reply.source.role, reply.source.replyTo], ['reply', exchangeId])
  assert.match(text(reply), /The plan is ready\./)
  // The work is settled, and the request is not run again.
  await settleState(t, home, () => stateOf(home).works?.[exchangeId] === undefined)
  assert.equal(second.agentOf('b').calls.length, 0)

  // Omni reads the answer; another restart finds nothing left to settle.
  await settle(() => notes(home).queued?.a?.some(item => item.args.exchangeId === reply.source.exchangeId))
  await second.rt.resumesDone
  second.emit('a', 'user/message', { content: reply.content, source: reply.source })
  await settleState(t, home, () => Object.keys(notes(home).queued ?? {}).length === 0)
  await second.stop()
  const third = await start(home, logs)
  t.mock.timers.tick(3000)
  await third.rt.resumesDone
  assert.deepEqual([third.agentOf('a').calls.length, third.agentOf('b').calls.length], [0, 0])
})

test('a turn whose record cannot be read says the result is unknown, and is not run again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const logs = new Map()
  const first = await start(home, logs)
  const request = await askWriter(first, home)
  const exchangeId = request.source.exchangeId
  logs.set('b', writerLog(request, 'The plan is ready.'))
  await first.stop()

  // DSH cannot read that Session's record: whether the turn answered cannot be
  // established, so the sender is told that, and the work is not run again.
  const unreadable = async () => { throw new Error('session not found') }
  const second = await start(home, logs, unreadable)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('a').calls.length === 1)
  const reply = second.agentOf('a').calls[0]
  assert.deepEqual([reply.source.role, reply.source.replyTo], ['reply', exchangeId])
  assert.match(text(reply), /what it did is unknown/)
  // The work is settled, and the request is not run again.
  await settleState(t, home, () => stateOf(home).works?.[exchangeId] === undefined)
  assert.equal(second.agentOf('b').calls.length, 0)

  // Another restart finds nothing left to settle: nothing is said or run twice.
  await settle(() => notes(home).queued?.a?.some(item => item.args.exchangeId === reply.source.exchangeId))
  await second.rt.resumesDone
  second.emit('a', 'user/message', { content: reply.content, source: reply.source })
  await settleState(t, home, () => Object.keys(notes(home).queued ?? {}).length === 0)
  await second.stop()
  const third = await start(home, logs)
  t.mock.timers.tick(3000)
  await third.rt.resumesDone
  assert.deepEqual([third.agentOf('a').calls.length, third.agentOf('b').calls.length], [0, 0])
})

test('a turn that ended without saying anything says it finished', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const logs = new Map()
  const first = await start(home, logs)
  const request = await askWriter(first, home)
  const exchangeId = request.source.exchangeId
  logs.set('b', writerLog(request, undefined))
  await first.stop()

  const second = await start(home, logs)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('a').calls.length === 1)
  const reply = second.agentOf('a').calls[0]
  assert.deepEqual([reply.source.role, reply.source.replyTo], ['reply', exchangeId])
  assert.match(text(reply), /Writer finished without a reply\./)
  // The work is settled, and the request is not run again.
  await settleState(t, home, () => stateOf(home).works?.[exchangeId] === undefined)
  assert.equal(second.agentOf('b').calls.length, 0)
})

// A person's skill-only message ("/yolo", an inactive skill) cuts the turn that took a
// Bot's request: the next turn enters with no messages and completes without a model step.
const cutRequestThenEmptyTurn = async (host) => {
  host.rt.markSteerCut('b')
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: STEER_CUT } } })
  host.emit('b', 'turn/start', { turn: 2 })
  host.emit('b', 'user/message', { content: [{ type: 'text', text: '' }], source: { kind: 'user', automagikSkillParsed: true } })
  host.emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await realDelay(20)
}

test('a carried request whose next turn ran no model step stays carried, and the next real turn answers it', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  const request = await askWriter(host, home)
  const exchangeId = request.source.exchangeId
  await cutRequestThenEmptyTurn(host)
  // Nothing was done for the request: the asker is not told it finished.
  assert.equal(host.agentOf('a').calls.length, 0)
  assert.equal(host.rt.live.get('b').carry?.info?.exchangeId, exchangeId)
  // The next turn that runs answers it.
  host.emit('b', 'turn/start', { turn: 3 })
  host.emit('b', 'assistant/message', { turn: 3, message: { content: [{ type: 'text', text: 'The plan is drafted.' }] } })
  host.emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('a').calls.length === 1)
  const reply = host.agentOf('a').calls[0]
  assert.deepEqual([reply.source.role, reply.source.replyTo], ['reply', exchangeId])
  assert.match(text(reply), /The plan is drafted\./)
  assert.doesNotMatch(text(reply), /finished without a reply/)
})

test('control: a carried plain person turn that ran no model step keeps no carry and answers no one', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  run(host, 'b', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  await cutRequestThenEmptyTurn(host)
  assert.equal(host.rt.live.get('b').carry, undefined)
  assert.equal(host.agentOf('a').calls.length, 0)
})

test('control: a request turn that was not carried and ended silent still says it finished', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  const request = await askWriter(host, home)
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('a').calls.length === 1)
  const reply = host.agentOf('a').calls[0]
  assert.deepEqual([reply.source.role, reply.source.replyTo], ['reply', request.source.exchangeId])
  assert.match(text(reply), /Writer finished without a reply\./)
})

test('a turn that ended on the token limit gives what it said, marked as not complete', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const logs = new Map()
  const first = await start(home, logs)
  const request = await askWriter(first, home)
  const exchangeId = request.source.exchangeId
  logs.set('b', writerLog(request, 'The plan is ready, up to the limit.', { kind: 'max-tokens' }, { provider: 'gateway', model: 'step-5' }))
  await first.stop()

  const second = await start(home, logs)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('a').calls.length === 1)
  const reply = second.agentOf('a').calls[0]
  assert.deepEqual([reply.source.role, reply.source.replyTo], ['reply', exchangeId])
  assert.match(text(reply), /The plan is ready, up to the limit\./)
  // Half an answer is not passed on as a whole one.
  assert.match(text(reply), /\[cut off at the model's output limit; the answer is not complete\]$/)
  // The work is settled, and the request is not run again.
  await settleState(t, home, () => stateOf(home).works?.[exchangeId] === undefined)
  assert.equal(second.agentOf('b').calls.length, 0)
  // The diagnostics name the route, so a wrong contextWindow can be found from them.
  await second.stop()
  const entries = await readDiagnostics(home, list => list.some(entry => entry.code === 'MAX_TOKENS'))
  const cutOff = entries.filter(entry => entry.code === 'MAX_TOKENS')
  assert.equal(cutOff.length, 1)
  assert.match(cutOff[0].text, /answer is not complete \(gateway\/step-5\)/)
  assert.deepEqual([cutOff[0].level, cutOff[0].bot, cutOff[0].where], ['warn', 'Writer', 'own chat'])
})

test('a turn cut off on the token limit without any text is not reported as finished', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const logs = new Map()
  const first = await start(home, logs)
  const request = await askWriter(first, home)
  const exchangeId = request.source.exchangeId
  logs.set('b', writerLog(request, undefined, { kind: 'max-tokens' }, { provider: 'gateway', model: 'step-5' }))
  await first.stop()

  const second = await start(home, logs)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('a').calls.length === 1)
  const reply = second.agentOf('a').calls[0]
  assert.deepEqual([reply.source.role, reply.source.replyTo], ['reply', exchangeId])
  assert.match(text(reply), /\[cut off at the model's output limit before it wrote anything\]/)
  // Silence is not passed on as a deliberate finish.
  assert.doesNotMatch(text(reply), /finished without a reply/)
  await settleState(t, home, () => stateOf(home).works?.[exchangeId] === undefined)
  assert.equal(second.agentOf('b').calls.length, 0)
  await second.stop()
  const entries = await readDiagnostics(home, list => list.some(entry => entry.code === 'MAX_TOKENS'))
  const cutOff = entries.filter(entry => entry.code === 'MAX_TOKENS')
  assert.equal(cutOff.length, 1)
  assert.match(cutOff[0].text, /cut off at the output limit before it wrote anything/)
})

test('a watched turn cut off without text tells the asker instead of finishing silently', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  await askWriter(host, home)
  host.agentOf('b').session.requestHeader = () => ({ config: { provider: 'gateway', model: 'step-5' } })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await settle(() => host.agentOf('a').calls.length === 1)
  const reply = text(host.agentOf('a').calls[0])
  assert.match(reply, /\[cut off at the model's output limit before it wrote anything\]/)
  assert.doesNotMatch(reply, /finished without a reply/)
  // It is on record with the route that was over its window.
  const entries = await readDiagnostics(home, list => list.some(entry => entry.code === 'MAX_TOKENS'))
  const cutOff = entries.filter(entry => entry.code === 'MAX_TOKENS')
  assert.equal(cutOff.length, 1)
  assert.match(cutOff[0].text, /before it wrote anything \(gateway\/step-5\)/)
})

test('a watched turn cut off after writing text is passed on marked unfinished', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  await askWriter(host, home)
  host.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'The first half.' }] } })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await settle(() => host.agentOf('a').calls.length === 1)
  const reply = text(host.agentOf('a').calls[0])
  assert.match(reply, /The first half\./)
  assert.match(reply, /\[cut off at the model's output limit; the answer is not complete\]$/)
})

test('the answer that goes up keeps what came back for the work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = seed()
  // Writer handed the plan on; what came back for it is kept with the work.
  state.works = { x1: { from: 'a', to: 'b', open: [], results: [{ id: 'y1', name: 'Reviewer', text: 'The numbers check out.' }], at: 1 } }
  const home = freshHome(t, state)
  const logs = new Map()
  const first = await start(home, logs)
  const request = { content: [{ type: 'text', text: '[Message from Omni]\nDraft the plan' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'x1', senderName: 'Omni', senderSessionId: 'a', hop: 0 } }
  run(first, 'b', 1, request)
  await settle(() => inflight(home).b?.trigger?.exchangeId === 'x1')
  logs.set('b', writerLog(request, 'The plan is ready.'))
  await first.stop()

  const second = await start(home, logs)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('a').calls.length === 1)
  const reply = text(second.agentOf('a').calls[0])
  assert.match(reply, /The plan is ready\./)
  assert.match(reply, /Reviewer:\nThe numbers check out\./)
  // The work is settled, and the request is not run again.
  await settleState(t, home, () => stateOf(home).works?.x1 === undefined)
  assert.equal(second.agentOf('b').calls.length, 0)
})

test('an answer that already went up is not sent again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const logs = new Map()
  const first = await start(home, logs)
  const request = await askWriter(first, home)
  const exchangeId = request.source.exchangeId
  logs.set('b', writerLog(request, 'The plan is ready.'))
  // Omni already has the answer: another run delivered it.
  logs.set('a', [{ type: 'user/message', seq: 1, data: { source: { kind: 'bot', role: 'reply', replyTo: exchangeId, senderSessionId: 'b' }, content: [{ type: 'text', text: '[Reply from Writer]\nThe plan is ready.' }] } }])
  await first.stop()

  const second = await start(home, logs)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  t.mock.timers.tick(3000)
  await settleState(t, home, () => stateOf(home).works?.[exchangeId] === undefined)
  assert.deepEqual([second.agentOf('a').calls.length, second.agentOf('b').calls.length], [0, 0])
})

test('a work that still waits for what it handed on holds its text, and is not settled', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = seed()
  state.works = { x1: { from: 'a', to: 'b', open: ['y1'], results: [], at: 1 } }
  const home = freshHome(t, state)
  const logs = new Map()
  const first = await start(home, logs)
  const request = { content: [{ type: 'text', text: '[Message from Omni]\nDraft the plan' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'x1', senderName: 'Omni', senderSessionId: 'a', hop: 0 } }
  run(first, 'b', 1, request)
  await settle(() => inflight(home).b?.trigger?.exchangeId === 'x1')
  logs.set('b', writerLog(request, 'The plan is ready.'))
  await first.stop()

  const second = await start(home, logs)
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  t.mock.timers.tick(3000)
  await second.rt.resumesDone
  // The work waits for what Writer handed on: nothing is sent, and it stays open.
  assert.deepEqual([second.agentOf('a').calls.length, second.agentOf('b').calls.length], [0, 0])
  // What the turn said is held for it, until what it handed on comes back.
  await settleState(t, home, () => stateOf(home).works.x1.held !== undefined)
  assert.equal(stateOf(home).works.x1.held, 'The plan is ready.')
  assert.deepEqual(stateOf(home).works.x1.open, ['y1'])
})

test('a finished turn leaves nothing to pick up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  run(first, 'a', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  first.emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => Object.keys(inflight(home)).length === 0 && existsSync(join(home, 'inflight.json')))
  await first.stop()
  const second = await start(home)
  t.mock.timers.tick(3000)
  await second.rt.resumesDone
  assert.equal(second.agentOf('a').calls.length, 0)
})

test('a turn DSH stops as it shuts down stays noted; one the user stops does not', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  run(host, 'a', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  run(host, 'b', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  host.emit('a', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  await settle(() => inflight(home).a !== undefined && inflight(home).b === undefined)
})

// A Tasks Session as DSH reopens it: `events` is its log, newest last.
const withLog = (host, sessionId, events) => {
  const agent = host.agentOf(sessionId)
  agent.session = { id: sessionId, seq: events.length, eventAt: seq => events[seq] }
  agent.status = 'idle'
  return agent
}
const taskTeam = (home, extra = {}) => {
  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...state, agents: { t: { id: 't', name: 'Tasks', sessions: ['cut', 'done', 'old'], createdAt: 1 } }, ...extra }))
}

test('a restart heals the Tasks it cut off: each goes on once, finished and old ones stay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  taskTeam(home)
  const host = await start(home)
  const now = Date.now()
  withLog(host, 'cut', [{ type: 'turn/start', time: now - 60_000 }, { type: 'turn/end', time: now - 1000, data: { reason: { kind: 'interrupted' } } }])
  withLog(host, 'done', [{ type: 'turn/start', time: now - 60_000 }, { type: 'turn/end', time: now - 1000, data: { reason: { kind: 'completed' } } }])
  withLog(host, 'old', [{ type: 'turn/end', time: now - 2 * 24 * 60 * 60 * 1000, data: { reason: { kind: 'interrupted' } } }])
  t.mock.timers.tick(3000)
  await settle(() => host.agentOf('cut').calls.length === 1)
  const note = host.agentOf('cut').calls[0]
  assert.equal(note.source.kind, 'user')
  assert.match(text(note), /^\[DeepSeek Harness restarted\]\nDeepSeek Harness restarted while you were working on this/)
  assert.match(text(note), /Check what is already done/)
  assert.deepEqual([host.agentOf('done').calls.length, host.agentOf('old').calls.length], [0, 0])
  await host.stop()

  // Cut again and again: picked up twice in a day, then left stopped.
  for (let round = 2; round <= 3; round += 1) {
    const again = await start(home)
    withLog(again, 'cut', [{ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } }])
    t.mock.timers.tick(3000)
    await again.rt.resumesDone
    assert.equal(again.agentOf('cut').calls.length, round === 2 ? 1 : 0)
    assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).restartResumes.cut.count, 2)
    await again.stop()
  }
})

test('the restart pass resumes registered and run Sessions once, telling their owners first', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...state, subscriptionRuns: [{ id: 'r', sessionId: 'run', botId: 'a', task: 'Check the inbox', status: 'working' }] }))
  // The run's turn starts and a restart cuts it, with a thread another plugin owns.
  const first = await start(home)
  first.emit('run', 'turn/start', { turn: 1 })
  first.emit('run', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
  await new Promise(resolve => setImmediate(resolve))
  await first.stop()

  const second = await start(home)
  const team = second.ctx.get('omniTeam')
  // Omni's tests read rt.taskOwners as it is.
  assert.deepEqual(team.taskOwners.get('run'), { botId: 'a' })
  const bound = []
  team.resumable.register({ id: 'threads', sessions: () => ['thread', 'run'], onResume: ({ sessionId }) => bound.push([sessionId, second.agentOf(sessionId).calls.length]) })
  const now = Date.now()
  for (const id of ['thread', 'run']) withLog(second, id, [{ type: 'turn/start', time: now - 60_000 }, { type: 'turn/end', time: now - 1000, data: { reason: { kind: 'interrupted' } } }])
  t.mock.timers.tick(3000)
  const done = await team.resumesDone
  assert.deepEqual(done, { resumed: ['run', 'thread'], resent: [] })
  // Each owner heard before its post; the run went on as the Omni Bot's run, in its Session.
  assert.deepEqual(bound, [['run', 0], ['thread', 0]])
  const [run] = second.agentOf('run').calls
  assert.deepEqual([second.agentOf('run').calls.length, run.source.role, run.source.resumed], [1, 'resume', true])
  assert.equal(second.agentOf('a').calls.length, 0)
  const [thread] = second.agentOf('thread').calls
  assert.deepEqual([second.agentOf('thread').calls.length, thread.source], [1, { kind: 'user', resumed: true }])
  // A plugin that registers late gets the pass's outcome as it is.
  team.resumable.register({ id: 'late', sessions: () => ['thread'] })
  assert.equal(await team.resumesDone, done)
})

test('the restart pass settles when it only reads the team and when it fails', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const reader = await start(home)
  t.mock.timers.tick(3000)
  const read = await reader.ctx.get('omniTeam').resumesDone
  assert.match(read.readOnly, /open in another dsh/)
  assert.deepEqual([read.resumed, read.resent], [[], []])
  await reader.stop()

  rmSync(join(home, 'state.lock'))
  const host = await start(home)
  const team = host.ctx.get('omniTeam')
  team.load = async () => { throw new Error('disk gone') }
  t.mock.timers.tick(3000)
  assert.deepEqual(await team.resumesDone, { failed: 'disk gone', resumed: [], resent: [] })
})

test('a task a restart cut stays running and reports only when it really ends', async (t) => {
  const home = freshHome(t)
  taskTeam(home, { tasks: { cut: { title: 'Ranking', from: 'a', at: Date.now(), status: 'working' } } })
  const host = await start(home)
  host.emit('cut', 'turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).tasks.cut.status, 'working')
  assert.equal(host.agentOf('a').calls.length, 0)
  host.emit('cut', 'assistant/message', { message: { content: [{ type: 'text', text: 'Top 30 ready.' }] } })
  host.emit('cut', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.match(text(host.agentOf('a').calls[0]), /^\[Task "Ranking" finished/)
  const { exchangeId } = host.agentOf('a').calls[0].source
  await settle(() => notes(home).queued.a?.some(({ args }) => args.exchangeId === exchangeId && args.wake === true))
})

// #164. A task the restart pass does not set going has no other way to end: nothing is
// left to send its turn/end. `sessions` is the tasks record, oldest first.
const cutTasks = (home, sessions, tasks, extra = {}) => {
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...stateOf(home), agents: { t: { id: 't', kind: 'tasks', name: 'Tasks', sessions, createdAt: 1 } }, tasks, ...extra }))
}
const working = (title, at) => ({ title, from: 'a', at, status: 'working' })
const cutAt = time => [{ type: 'turn/start', time: time - 60_000 }, { type: 'turn/end', time, data: { reason: { kind: 'interrupted' } } }]

test('a task the restart pass leaves cut reads stopped from the time it was cut; the others stay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const now = Date.now()
  const twoDays = 2 * 24 * 60 * 60 * 1000
  const newer = Array.from({ length: 7 }, (_, at) => `newer-${at}`)
  const tasks = Object.fromEntries(['past-twelve', 'twice', 'stale', 'fresh', 'running', 'not-cut'].map(id => [id, working(id, now - 3 * twoDays)]))
  cutTasks(home, ['past-twelve', ...newer, 'twice', 'stale', 'fresh', 'running', 'not-cut'], tasks, { restartResumes: { twice: { count: 2, at: now - 1000 } } })
  const host = await start(home)
  withLog(host, 'past-twelve', cutAt(now - 1000))
  withLog(host, 'twice', cutAt(now - 2000))
  withLog(host, 'stale', cutAt(now - twoDays))
  withLog(host, 'fresh', cutAt(now - 3000))
  withLog(host, 'running', cutAt(now - 4000)).status = 'running'
  withLog(host, 'not-cut', [{ type: 'turn/start', time: now - 5000 }])
  t.mock.timers.tick(3000)
  const done = await host.ctx.get('omniTeam').resumesDone
  assert.deepEqual(done, { resumed: ['fresh'], resent: [] })
  const saved = stateOf(home).tasks
  const ending = id => [saved[id].status, saved[id].endedAt, saved[id].summary]
  const cut = 'A restart cut this task off and it was not picked up again.'
  // Past the twelve newest, past two resumes, past a day: resume.js will not go back to it.
  assert.deepEqual(ending('past-twelve'), ['stopped', now - 1000, cut])
  assert.deepEqual(ending('twice'), ['stopped', now - 2000, cut])
  assert.deepEqual(ending('stale'), ['stopped', now - twoDays, cut])
  for (const id of ['fresh', 'running', 'not-cut']) assert.deepEqual(ending(id), ['working', undefined, undefined], id)
  // Its Session stays where it was, and no Bot is woken at the start for an old task.
  assert.equal(stateOf(home).agents.t.sessions.length, 13)
  assert.equal(host.agentOf('a').calls.length, 0)
})

test('an ACP task cut by a restart stays working and is resumed, not failed and reported', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const now = Date.now()
  taskTeam(home, { tasks: { cut: working('Reviewer #1570', now - 60_000) } })
  // What acp-dsh records when the host's SIGTERM reaches its agent before DSH stops the turn.
  const interrupted = { kind: 'error', error: { message: 'Claude Code was interrupted before it finished.', code: 'AGENT_INTERRUPTED' } }
  const first = await start(home)
  first.emit('cut', 'turn/end', { turn: 1, reason: interrupted })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([stateOf(home).tasks.cut.status, first.agentOf('a').calls.length], ['working', 0])
  await first.stop()

  const second = await start(home)
  withLog(second, 'cut', [{ type: 'turn/start', time: now - 60_000 }, { type: 'turn/end', time: now - 1000, data: { reason: interrupted } }])
  t.mock.timers.tick(3000)
  const done = await second.ctx.get('omniTeam').resumesDone
  assert.deepEqual(done.resumed, ['cut'])
  const note = second.agentOf('cut').calls[0]
  assert.deepEqual([note.source.kind, note.source.resumed], ['user', true])
  assert.match(text(note), /^\[DeepSeek Harness restarted\]\n/)
  assert.equal(stateOf(home).tasks.cut.status, 'working')
})

test('an ACP task the person stopped reads stopped, not failed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  taskTeam(home, { tasks: { cut: working('Reviewer', Date.now() - 60_000) } })
  const host = await start(home)
  // The task's Session runs on an ACP agent: a prompt cancelled there ends as the ABORTED error.
  host.agentOf('cut').session.requestHeader = () => ({ config: { provider: 'acp-claude', model: 'opus' } })
  host.emit('cut', 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'Stopped', code: 'ABORTED' } } })
  await settleState(t, home, () => stateOf(home).tasks.cut.status === 'stopped')
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.deepEqual(
    [stateOf(home).tasks.cut.status, stateOf(home).tasks.cut.summary],
    ['stopped', 'Stopped before it finished.'],
  )
  assert.match(text(host.agentOf('a').calls[0]), /was stopped before it finished/)
  assert.doesNotMatch(text(host.agentOf('a').calls[0]), /It failed:/)
})

test('a task that really ends while the pass opens its Session keeps its real end', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const now = Date.now()
  const newer = Array.from({ length: 12 }, (_, at) => `newer-${at}`)
  cutTasks(home, ['far', ...newer], { far: working('Long report', now - 3_600_000) })
  const host = await start(home)
  withLog(host, 'far', cutAt(now - 1000))
  const team = host.ctx.get('omniTeam')
  const open = host.ctx.sessionController.resolveAgent
  let reached
  let release
  const atGate = new Promise((resolve) => { reached = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  // Past the twelve newest, so only the look for a cut task opens it.
  host.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'far') {
      reached()
      await gate
    }
    return open(id)
  }
  t.mock.timers.tick(3000)
  await Promise.race([atGate, team.resumesDone])
  host.emit('far', 'assistant/message', { message: { content: [{ type: 'text', text: 'All done.' }] } })
  host.emit('far', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  release()
  await team.resumesDone
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.deepEqual([team.state.tasks.far.status, team.state.tasks.far.summary], ['done', 'All done.'])
})

test('a stop in a Session with no task record writes nothing for it and tells no Bot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  cutTasks(home, ['no-record'], {})
  const host = await start(home)
  withLog(host, 'no-record', [{ type: 'turn/start', time: Date.now() - 1000 }])
  host.emit('no-record', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  t.mock.timers.tick(3000)
  await host.ctx.get('omniTeam').resumesDone
  assert.deepEqual([stateOf(home).tasks, stateOf(home).agents.t.sessions], [{}, ['no-record']])
  assert.equal(host.agentOf('a').calls.length, 0)
})

test('a message a shutdown cancelled is sent again once; one still waiting, taken up, withdrawn or for a Session no Bot owns is not', async (t) => {
  const home = freshHome(t)
  const first = await start(home)
  const send = message => first.tool('message_bot', { to: 'Writer', message, when: 'queue' }, 'a')
  await send('Draft the plan')
  await send('Check the numbers')
  await send('Read the notes')
  await send('Never mind')
  const [plan, numbers, notesMessage, withdrawn] = first.agentOf('b').calls
  // Taken up by a turn, or withdrawn while Omni runs (the user stopped the Bot).
  first.emit('b', 'user/message', { content: notesMessage.content, source: notesMessage.source })
  for (const listener of first.ctx.listeners.get('agent/inbox/discarded')) listener({ message: withdrawn })
  // A run's Session whose record is gone by the restart: no Bot owns it any more.
  await first.ctx.get('omniTeam').deliver({ toId: 'b', sessionId: 'gone', role: 'task', note: 'Inbox', text: 'Check the inbox' })
  await settle(() => (notes(home).queued.b ?? []).length === 2 && notes(home).queued.gone?.length === 1)
  const original = (await first.call('exchange', { a: 'a', b: 'b' })).value.find(entry => entry.id === plan.source.exchangeId)
  await first.stop()

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const second = await start(home)
  // A hard stop keeps the inbox: that message runs when the Session wakes.
  second.agentOf('b').inbox.nextTurn.push(numbers)
  t.mock.timers.tick(3000)
  assert.deepEqual((await second.ctx.get('omniTeam').resumesDone).resent, ['b'])
  assert.equal(second.agentOf('gone').calls.length, 0)
  const [again, ...rest] = second.agentOf('b').calls
  assert.equal(rest.length, 0)
  assert.deepEqual([again.source.exchangeId, again.source.role], [plan.source.exchangeId, 'request'])
  assert.match(text(again), /^\[Message from Omni · DeepSeek Harness restarted before it could reach you\]\nDraft the plan$/)
  // The resend is the same exchange, not a new one.
  const exchanges = (await second.call('exchange', { a: 'a', b: 'b' })).value
  assert.equal(exchanges.length, 4)
  assert.deepEqual(exchanges.find(entry => entry.id === plan.source.exchangeId), original)
  await second.stop()

  // Neither the resend nor a message kept in the inbox is lost at another restart.
  const third = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => third.agentOf('b').calls.length === 2)
  assert.deepEqual(third.agentOf('b').calls.map(message => message.source.exchangeId), [plan, numbers].map(message => message.source.exchangeId))
})

test('a queued request kept over a restart is sent again however old, and the asker is told it was late', async (t) => {
  const home = freshHome(t)
  const first = await start(home)
  await first.tool('message_bot', { to: 'Writer', message: 'Draft the plan', when: 'queue' }, 'a')
  await settle(() => (notes(home).queued.b ?? []).length === 1)
  const [plan] = first.agentOf('b').calls
  await settle(() => stateOf(home).works?.[plan.source.exchangeId] !== undefined)
  await first.stop()

  // The note waited through a long stop: it is still sent again, not dropped.
  const file = join(home, 'inflight.json')
  const noted = notes(home)
  noted.queued.b[0].at = Date.now() - 25 * 60 * 60 * 1000
  writeFileSync(file, JSON.stringify(noted))

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const second = await start(home)
  const marked = () => stateOf(home).works?.[plan.source.exchangeId]?.late === true
  const markLanded = written(second, marked)
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('b').calls.length === 1)
  const [again] = second.agentOf('b').calls
  assert.deepEqual([again.source.exchangeId, again.source.role], [plan.source.exchangeId, 'request'])
  assert.match(text(again), /^\[Message from Omni · DeepSeek Harness restarted before it could reach you\]/)

  // The work is marked, so the answer that goes up says the request arrived late.
  await settleState(t, home, marked, markLanded)
  run(second, 'b', 1, again)
  second.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'The plan is ready.' }] } })
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => second.agentOf('a').calls.length === 1)
  const reply = text(second.agentOf('a').calls[0])
  assert.match(reply, /^\[Reply from Writer\]\n\[This request reached Writer only after DeepSeek Harness restarted\.\]/)
  assert.match(reply, /The plan is ready\./)
})

test('queued deliveries are kept whole, not cut at fifty', async (t) => {
  const home = freshHome(t)
  const first = await start(home)
  for (let at = 1; at <= 55; at += 1) await first.tool('message_bot', { to: 'Writer', message: `Task ${at}`, when: 'queue' }, 'a')
  await settle(() => (notes(home).queued.b ?? []).length === 55)
  await first.stop()

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const second = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('b').calls.length === 55)
})

test('a delivery that fails is not recorded as delivered, and stays queued for the next start', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  const flushing = first.ctx.sessions.flush
  first.ctx.sessions.flush = async (session) => {
    if (session?.id === 'b') throw Object.assign(new Error('Session sess-b is gone'), { code: 'session/not-found' })
    return flushing(session)
  }
  await assert.rejects(first.tool('message_bot', { to: 'Writer', message: 'Draft the plan' }, 'a'), /sess-b is gone/)
  // Nothing is shown as delivered; the delivery stays queued, and the work it
  // opened stays with it.
  await settleState(t, home, () => (stateOf(home).exchanges ?? []).length === 0 && Object.keys(stateOf(home).works ?? {}).length === 1)
  await settle(() => (notes(home).queued.b ?? []).length === 1)
  await first.stop()

  const second = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('b').calls.length === 1)
  assert.equal(second.agentOf('b').calls[0].source.role, 'request')
})

test('a reply that fails to reach the asker reaches it as a failure notice carrying the answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = seed()
  // Omni asked Writer; Writer handed part of it to Reviewer.
  state.bots.c = { id: 'c', name: 'Reviewer', sessionId: 'c', createdAt: 3 }
  state.works = {
    x1: { from: 'a', to: 'b', open: ['y1'], results: [], at: 1 },
    y1: { from: 'b', to: 'c', parent: 'x1', open: [], results: [], at: 2 },
  }
  const home = freshHome(t, state)
  const host = await start(home)
  // Reviewer finished; its reply to Writer fails once, so the failure reaches
  // Writer as a notice instead, carrying what Reviewer answered.
  let fails = 1
  const resolving = host.ctx.sessionController.resolveAgent
  host.ctx.sessionController.resolveAgent = async (sessionId) => {
    if (sessionId === 'b' && fails > 0) {
      fails -= 1
      throw Object.assign(new Error('Session sess-b is gone'), { code: 'session/not-found' })
    }
    return resolving(sessionId)
  }
  run(host, 'c', 1, { content: [{ type: 'text', text: '[Message from Writer]\nCheck the numbers' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'y1', senderName: 'Writer', senderSessionId: 'b', hop: 0 } })
  host.emit('c', 'assistant/message', { message: { content: [{ type: 'text', text: 'The numbers check out.' }] } })
  host.emit('c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('b').calls.length === 1)
  const notice = host.agentOf('b').calls[0]
  assert.deepEqual([notice.source.role, notice.source.replyTo, notice.source.work], ['reply', 'y1', 'x1'])
  assert.match(text(notice), /^\[Reply from Reviewer · for the work Omni asked you for; your answer goes to Omni once everything you handed on is back\]\nReviewer could not send its reply to you \(session\/not-found: Session sess-b is gone\); what it had answered:\nThe numbers check out\.$/)
  // The wait stays until the notice is read; the kept result is marked.
  await settleState(t, home, () => stateOf(home).works?.x1?.results[0]?.failed === true)
  assert.deepEqual(stateOf(home).works.x1.open, ['y1'])

  // Writer reads the notice, the wait ends, and the answer that goes up names it.
  run(host, 'b', 2, notice)
  host.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'The plan is ready.' }] } })
  host.emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('a').calls.length === 1)
  const reply = text(host.agentOf('a').calls[0])
  assert.match(reply, /The plan is ready\./)
  assert.match(reply, /Reviewer could not send its reply to you; what it had answered:\nThe numbers check out\./)
  // Nothing of the lost reply is sent again: the notice carried it.
  await settle(() => (notes(home).queued.b ?? []).length === 0)
})

test('a failure notice that cannot reach the asker stays queued and wakes it after restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = seed()
  state.bots.c = { id: 'c', name: 'Reviewer', sessionId: 'c', createdAt: 3 }
  state.works = {
    x1: { from: 'a', to: 'b', open: ['y1'], results: [], at: 1 },
    y1: { from: 'b', to: 'c', parent: 'x1', open: [], results: [], at: 2 },
  }
  const home = freshHome(t, state)
  const first = await start(home)
  first.ctx.sessionController.resolveAgent = async sessionId => sessionId === 'b'
    ? { error: { code: 'session/not-found', message: 'Session sess-b is gone' } }
    : { agent: first.agentOf(sessionId) }
  run(first, 'c', 1, { content: [{ type: 'text', text: '[Message from Writer]\nCheck the numbers' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'y1', senderName: 'Writer', senderSessionId: 'b' } })
  first.emit('c', 'assistant/message', { message: { content: [{ type: 'text', text: 'The numbers check out.' }] } })
  first.emit('c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => {
    const queued = notes(home).queued.b ?? []
    return queued.length === 1 && /could not send its reply/.test(queued[0].args.text)
  })
  await settleState(t, home, () => stateOf(home).works?.x1?.results[0]?.failed === true)
  await first.stop()

  const second = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('b').calls.length === 1)
  const [notice] = second.agentOf('b').calls
  assert.deepEqual([notice.source.role, notice.source.replyTo, notice.source.work], ['reply', 'y1', 'x1'])
  assert.match(text(notice), /could not send its reply.*\nThe numbers check out\.$/)
  run(second, 'b', 2, notice)
  second.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'The plan is ready.' }] } })
  second.emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => second.agentOf('a').calls.length === 1)
  assert.match(text(second.agentOf('a').calls[0]), /Reviewer could not send its reply to you; what it had answered:\nThe numbers check out\./)
})

test('new deliveries before recovery do not overwrite the saved queue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  await first.tool('message_bot', { to: 'Writer', message: 'Task before shutdown', when: 'queue' }, 'a')
  await settle(() => notes(home).queued.b?.length === 1)
  await first.stop()

  const second = await start(home)
  await second.tool('message_bot', { to: 'Writer', message: 'Task before recovery', when: 'queue' }, 'a')
  await settle(() => notes(home).queued.b?.length === 2)
  await second.stop()
  assert.equal(notes(home).queued.b.length, 2)

  const third = await start(home)
  t.mock.timers.tick(3000)
  await third.rt.resumesDone
  assert.equal(third.agentOf('b').calls.length, 2)
  assert.match(text(third.agentOf('b').calls[0]), /Task before shutdown$/)
  assert.match(text(third.agentOf('b').calls[1]), /Task before recovery$/)
})

test('a resend that cannot open the Session keeps the whole queue for the next start', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  for (const message of ['Task 1', 'Task 2', 'Task 3']) await first.tool('message_bot', { to: 'Writer', message, when: 'queue' }, 'a')
  await settle(() => (notes(home).queued.b ?? []).length === 3)
  await first.stop()

  // The Session cannot be opened at this start: all three stay queued, none is
  // silently dropped.
  const warnings = []
  const second = await start(home)
  second.ctx.logger.warn = (...args) => warnings.push(args.join(' '))
  second.ctx.sessionController.resolveAgent = async (sessionId) => {
    if (sessionId === 'b') throw Object.assign(new Error('Session sess-b is gone'), { code: 'session/not-found' })
    return { agent: second.agentOf(sessionId) }
  }
  t.mock.timers.tick(3000)
  await settle(() => warnings.some(line => /sending again/.test(line)))
  await second.stop()
  assert.equal((notes(home).queued.b ?? []).length, 3)

  // The next start delivers all three.
  const third = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => third.agentOf('b').calls.length === 3)
})

test('a request kept for retry keeps its work, and the result flows up after the restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = seed()
  state.bots.c = { id: 'c', name: 'Reviewer', sessionId: 'c', createdAt: 3 }
  state.works = { x1: { from: 'a', to: 'b', open: [], results: [], at: 1 } }
  const home = freshHome(t, state)
  const first = await start(home)
  // Writer is doing the work Omni gave it and hands part of it to Reviewer; the
  // send fails before it reaches Reviewer, so it stays queued for the next start.
  run(first, 'b', 1, { content: [{ type: 'text', text: '[Message from Omni]\nDraft the plan' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'x1', senderName: 'Omni', senderSessionId: 'a', hop: 0 } })
  const flushing = first.ctx.sessions.flush
  first.ctx.sessions.flush = async (session) => {
    if (session?.id === 'c') throw Object.assign(new Error('Session sess-c is gone'), { code: 'session/not-found' })
    return flushing(session)
  }
  await assert.rejects(first.tool('message_bot', { to: 'Reviewer', message: 'Check the numbers' }, 'b'), /sess-c is gone/)
  // Writer ends its turn waiting for what it handed on.
  first.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'Reviewer is on the numbers.' }] } })
  first.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // The delivery stays queued, so the work it opened stays too.
  await settleState(t, home, () => Object.values(stateOf(home).works ?? {}).some(work => work.to === 'c' && work.parent === 'x1'))
  const handed = Object.entries(stateOf(home).works).find(([, work]) => work.to === 'c' && work.parent === 'x1')
  await settle(() => (notes(home).queued.c ?? []).length === 1)
  await first.stop()

  const second = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('c').calls.length === 1)
  // Reviewer answers; the result goes back up the work tree to Writer.
  run(second, 'c', 1, second.agentOf('c').calls[0])
  second.emit('c', 'assistant/message', { message: { content: [{ type: 'text', text: 'The numbers check out.' }] } })
  second.emit('c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => second.agentOf('b').calls.length === 1)
  const reply = second.agentOf('b').calls[0]
  assert.deepEqual([reply.source.role, reply.source.work, reply.source.replyTo], ['reply', 'x1', handed[0]])
  run(second, 'b', 2, reply)
  second.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'The plan is ready.' }] } })
  second.emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => second.agentOf('a').calls.length === 1)
  assert.match(text(second.agentOf('a').calls[0]), /Reviewer.*numbers check out/s)
})

test('a resend whose first send never landed records the exchange once it arrives', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  const flushing = first.ctx.sessions.flush
  first.ctx.sessions.flush = async (session) => {
    if (session?.id === 'b') throw Object.assign(new Error('Session sess-b is gone'), { code: 'session/not-found' })
    return flushing(session)
  }
  await assert.rejects(first.tool('message_bot', { to: 'Writer', message: 'Draft the plan' }, 'a'), /sess-b is gone/)
  await settle(() => (notes(home).queued.b ?? []).length === 1)
  await first.stop()

  const second = await start(home)
  t.mock.timers.tick(3000)
  await second.rt.resumesDone
  // The first send never reached the Session: the exchange shows once the resend lands.
  assert.equal(second.agentOf('b').calls.length, 1)
  const [again] = second.agentOf('b').calls
  const [entry] = (await second.call('exchange', { a: 'a', b: 'b' })).value
  assert.deepEqual([entry.id, entry.role, entry.from, entry.to], [again.source.exchangeId, 'request', 'a', 'b'])
})

const WRITTEN = 'Checking now.\n<tool_call>\n<function=pwsh>\n<parameter=command>\nGet-ChildItem E:\\\n</parameter>\n</function>\n</tool_call>'
// A reply cut off inside the model's own call template keeps only its closing tags,
// as the group report shows (it pasted the CJK brackets the model wrote).
const ORPHAN_TAGS = '＜/parameter＞\n＜/function＞\n＜/tool_call＞'
const MIXED_TAGS = '＜/parameter＞ ＜parameter=name＞length"＞15 Hi, everyone.'

test('a tool call written as text gets one more turn on the same round slot', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  const result = await openRoomTurn(t, host)
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: WRITTEN }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('gb').calls.length === 2)
  const retry = host.agentOf('gb').calls[1]
  assert.deepEqual([retry.source.role, retry.source.retried, retry.source.exchangeId], ['room', true, host.agentOf('gb').calls[0].source.exchangeId])
  assert.match(text(retry), /^\[Group chat "Ops" · your tool call did not run\]/)
  assert.equal(result(), undefined)

  // Written again: the text goes on without the call.
  run(host, 'gb', 2, retry)
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: WRITTEN }] } })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => result() !== undefined)
  assert.deepEqual(result().replies.map(reply => reply.text), ['Checking now.'])
  assert.equal(host.agentOf('gb').calls.length, 2)
})

test('a group member that leaves only the call tags gets the same retry, and never posts the tags', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  const result = await openRoomTurn(t, host)
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: ORPHAN_TAGS }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('gb').calls.length === 2)
  const retry = host.agentOf('gb').calls[1]
  assert.deepEqual([retry.source.role, retry.source.retried, retry.source.exchangeId], ['room', true, host.agentOf('gb').calls[0].source.exchangeId])
  assert.match(text(retry), /^\[Group chat "Ops" · your tool call did not run\]/)
  assert.equal(result(), undefined)

  // Leftover tags again: the round gets one readable line, no markup.
  run(host, 'gb', 2, retry)
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: ORPHAN_TAGS }] } })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => result() !== undefined)
  assert.deepEqual(result().replies.map(reply => reply.text), ['Tried to run a tool but wrote the call as text, so it did not run.'])
  assert.equal(host.agentOf('gb').calls.length, 2)
})

test('call tags mixed into the text are stripped, and the readable part still goes out', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  const result = await openRoomTurn(t, host)
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: MIXED_TAGS }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('gb').calls.length === 2)
  const retry = host.agentOf('gb').calls[1]
  assert.equal(retry.source.retried, true)
  assert.equal(result(), undefined)

  // Written again: what was said around the tags goes on, without them.
  run(host, 'gb', 2, retry)
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: MIXED_TAGS }] } })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => result() !== undefined)
  const [reply] = result().replies.map(entry => entry.text)
  assert.match(reply, /Hi, everyone\./)
  assert.doesNotMatch(reply, /parameter|function|tool_call/)
})

test('a group member cut off on the token limit is not counted as a silent pass', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  const result = await openRoomTurn(t, host)
  // The turn wrote nothing: the round must not read it as the member having passed.
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await settle(() => result() !== undefined)
  assert.deepEqual(result().replies.map(reply => reply.text), ['[cut off at the model\'s output limit before it wrote anything]'])
  assert.equal(host.agentOf('gb').calls.length, 1)
})

test('a group member cut off on the token limit keeps what it said and marks it unfinished', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  const result = await openRoomTurn(t, host)
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Half of the answer.' }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await settle(() => result() !== undefined)
  assert.deepEqual(result().replies.map(reply => reply.text), ['Half of the answer.\n\n[cut off at the model\'s output limit; the answer is not complete]'])
  assert.equal(host.agentOf('gb').calls.length, 1)
})

test('in its own chat, a Bot that wrote a tool call as text is asked to make it', async (t) => {
  const home = freshHome(t)
  const host = await start(home)
  run(host, 'b', 1, { content: [{ type: 'text', text: 'move the docs' }], source: { kind: 'user' } })
  // A call made for real, with or without text around it, is no retry.
  host.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'On it.' }, { type: 'tool-call', id: 'k1', name: 'pwsh', arguments: '{}' }] } })
  host.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: WRITTEN }] } })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('b').calls.length === 1)
  const retry = host.agentOf('b').calls[0]
  assert.deepEqual([retry.source.role, retry.source.retried], ['retry', true])
  assert.match(text(retry), /^\[Your last reply wrote a tool call as text, so nothing ran\]/)
})

test('a written tool call is told apart from text about one', () => {
  assert.equal(writesToolCall(WRITTEN), true)
  assert.equal(writesToolCall('<function=read>\n<parameter=path>a.md</parameter></function>'), true)
  assert.equal(writesToolCall('Models such as Step write `<tool_call>` tags in their template.'), false)
  assert.equal(writesToolCall(undefined), false)
  assert.equal(stripWrittenCalls(WRITTEN), 'Checking now.')

  // A call cut off before its opening tags is still one.
  assert.equal(writesToolCall('</parameter>\n</function>\n</tool_call>'), true)
  assert.equal(writesToolCall(ORPHAN_TAGS), true)
  assert.equal(writesToolCall(MIXED_TAGS), true)
  assert.equal(stripWrittenCalls('</parameter>\n</function>\n</tool_call>'), '')
  assert.equal(stripWrittenCalls(ORPHAN_TAGS), '')
  assert.equal(stripWrittenCalls(MIXED_TAGS), 'length"＞15 Hi, everyone.')
  assert.equal(stripWrittenCalls('Checking </parameter> now.'), 'Checking now.')

  // Ordinary text keeps its marks, also when it talks about the tags.
  assert.equal(stripWrittenCalls('plain <text> with an angle or two'), 'plain <text> with an angle or two')
  assert.equal(writesToolCall('plain <text> with an angle or two'), false)
  assert.equal(stripWrittenCalls('a < b or c > d'), 'a < b or c > d')
})

// A handed-back batch cut by a restart keeps every request it answers: the batch message
// was taken up already, so the note of the turn is the only place the others are kept.
test('a handed-back batch cut by a restart goes on with every request, and each gets the answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  const joined = [{ info: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'x2', senderName: 'Omni', senderSessionId: 'a' }, text: 'and the second' }]
  run(first, 'b', 1, { content: [{ type: 'text', text: '[Messages from Omni · you read them during your last task; answer them now]\nOmni:\nthe first\n\nOmni:\nand the second' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'x1', senderName: 'Omni', senderSessionId: 'a', deferred: true, joined } })
  await settle(() => inflight(home).b?.trigger !== undefined)
  assert.deepEqual(inflight(home).b.trigger.joined.map(item => item.info.exchangeId), ['x2'])
  await first.stop()

  const second = await start(home)
  t.mock.timers.tick(3000)
  await settle(() => second.agentOf('b').calls.length === 1)
  const resumed = second.agentOf('b').calls[0]
  assert.deepEqual([resumed.source.role, resumed.source.exchangeId, resumed.source.resumed], ['request', 'x1', true])
  assert.deepEqual(resumed.source.joined.map(item => item.info.exchangeId), ['x2'])
  assert.match(text(resumed), /^\[Messages from Omni · DeepSeek Harness restarted while you were working on them\]/)
  run(second, 'b', 1, resumed)
  second.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'both done' }] } })
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => second.agentOf('a').calls.length === 2)
  assert.deepEqual(second.agentOf('a').calls.map(message => message.source.replyTo).sort(), ['x1', 'x2'])
})

// A message that owes no reply owes none after a restart either.
test('a no-reply turn cut by a restart goes on owing no reply', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  run(first, 'b', 1, { content: [{ type: 'text', text: '[Message from Omni · no reply needed]\nhold the deploy' }], source: { kind: 'bot', form: 'relay', role: 'request', exchangeId: 'x3', senderName: 'Omni', senderSessionId: 'a', noReply: true } })
  await settle(() => inflight(home).b?.trigger !== undefined)
  assert.equal(inflight(home).b.trigger.noReply, true)
  await first.stop()

  const second = await start(home)
  t.mock.timers.tick(3000)
  await second.rt.resumesDone
  assert.equal(second.agentOf('b').calls.length, 1)
  const resumed = second.agentOf('b').calls[0]
  assert.deepEqual([resumed.source.role, resumed.source.exchangeId, resumed.source.noReply, resumed.source.resumed], ['request', 'x3', true, true])
  assert.match(text(resumed), /^\[Message from Omni · no reply needed · DeepSeek Harness restarted while you were working on it\]/)
  run(second, 'b', 1, resumed)
  await settle(() => inflight(home).b?.trigger?.exchangeId === 'x3')
  const deliver = t.mock.method(second.rt, 'deliver')
  second.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'holding' }] } })
  second.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => inflight(home).b === undefined)
  assert.equal(deliver.mock.calls.some(({ arguments: [args] }) => args.toId === 'a'), false)
  assert.equal(second.agentOf('a').calls.length, 0)
})

for (const early of [true, false]) test(`native resumption ${early ? 'before' : 'after'} the pass keeps a waiting Bot's reply route`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  const first = await start(home)
  const request = await askWriter(first, home)
  await first.stop()

  const second = await start(home)
  second.ctx.provided.set('sessionAutoResume', {
    async *watch() { yield { items: [{ sessionId: 'b', status: early ? 'resumed' : 'awaiting-decision' }] } },
  })
  const resume = () => run(second, 'b', 2, { source: { kind: 'session-auto-resume' }, content: [] })
  if (early) resume()
  t.mock.timers.tick(3000)
  const outcome = await second.rt.resumesDone
  assert.equal(outcome.failed, undefined)
  assert.deepEqual(outcome.resumed, early ? ['b'] : [])
  assert.equal(second.agentOf('b').calls.length, 0)
  if (!early) resume()
  second.emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'One plan.' }] } })
  second.emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => second.agentOf('a').calls.length === 1)
  assert.equal(second.agentOf('a').calls[0].source.replyTo, request.source.exchangeId)
  assert.match(text(second.agentOf('a').calls[0]), /One plan/)
  assert.equal(second.agentOf('b').calls.length, 0)
})

test('a dismissed ordinary chat stays stopped while an ACP Session without a task resumes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const home = freshHome(t)
  taskTeam(home)
  const first = await start(home)
  run(first, 'a', 1, { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  const reason = { kind: 'error', error: { code: 'AGENT_INTERRUPTED' } }
  first.emit('cut', 'turn/end', { turn: 1, reason })
  await settle(() => inflight(home).cut?.stoppedBy === 'acp' && inflight(home).a)
  await first.stop()

  const second = await start(home)
  second.ctx.provided.set('sessionAutoResume', { async *watch() { yield { items: [] } } })
  withLog(second, 'cut', [{ type: 'turn/end', time: Date.now(), data: { reason } }])
  withLog(second, 'a', cutAt(Date.now()))
  t.mock.timers.tick(3000)
  assert.deepEqual((await second.rt.resumesDone).resumed, ['cut'])
  assert.equal(second.agentOf('a').calls.length, 0)
  assert.equal(second.agentOf('cut').calls.length, 1)
})
