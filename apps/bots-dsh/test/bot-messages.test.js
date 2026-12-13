import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createSession } from './session-fixture.mjs'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { apply } from '../index.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'
import { install as installTurns } from '../src/host/turns.js'
import { install as installParts } from '../src/host/parts.js'
import { AUTO_SWITCH_RESUME_LIMIT, HANDOFF_ACK, SOURCE_KIND, SWITCH_CUT } from '../src/host/constants.js'
import { estimateTokens } from '../src/host/text.js'

let rt

// A two-Bot team, optionally with b in a group Session 'gb' of room 'Ops'.
function team({ group = false } = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Omni', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    },
    rooms: group ? { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { b: 'gb' } } } : {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

// Services for a full apply(): resolveAgent returns a per-Session agent that
// records followup/steer/inject/cancel calls.
async function start(seed, { services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-messages-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext({ services })
  const agents = new Map()
  const restricted = []
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      const agentCtx = {
        tools: {
          restrict: (filter) => {
            restricted.push({ sessionId, deny: [...filter.deny] })
            return () => {}
          },
        },
      }
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        ctx: agentCtx,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [] },
  })
  ctx.tools.getAll = () => ['bash', 'read', 'write', 'omni_send', 'omni_messages'].map(name => ({ name }))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  apply(ctx, { home })
  rt = ctx.provided.get('omniTeam')
  let seq = 0
  const emit = (id, type, data, extra) => {
    if (type === 'user/message') agentOf(id).session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
    if (type === 'assistant/message') agentOf(id).session.deriveMessages().push({ ...data.message, role: 'assistant' })
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data, ...extra })
    }
  }
  // Runs every registered waterfall listener; `next` settles the chain.
  const fire = (name, payload) => Promise.all((ctx.listeners.get(name) ?? []).map(listener => listener(payload, () => Promise.resolve(undefined))))
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const exchanges = async () => (await call('exchange', { a: 'a', b: 'b' })).value ?? []
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  // Loading once fills the Session-owner indexes turns.js filters events by.
  await tool('list_bots', {}, 'a')
  return { ctx, agents, agentOf, emit, fire, tool, call, exchanges, home, stop, restricted }
}

const textOf = content => content.map(block => block.text ?? '').join('\n')

test('message_bot steers by default; on an idle Bot it opens the next turn', async (t) => {
  const { agents, emit, tool, stop } = await start(team())
  t.after(stop)

  // Idle: the message goes to the Bot's own chat and starts its next turn.
  const idle = await tool('message_bot', { to: 'Writer', message: 'how are you' }, 'a')
  assert.equal(idle, 'Delivered to Writer. Its reply will arrive later as a new message; do not wait for it.')
  assert.deepEqual(agents.get('b').calls.map(([kind]) => kind), ['steer'])
  assert.match(textOf(agents.get('b').calls[0][1].content), /^\[Message from Omni\]/)
  assert.equal(agents.get('b').calls[0][1].source.role, 'request')

  // Running: the message cuts into that turn instead of queuing.
  emit('b', 'turn/start', { turn: 1 })
  const busy = await tool('message_bot', { to: 'Writer', message: 'watch out' }, 'a')
  assert.equal(busy, 'Delivered to Writer while it is working: it reads your message at its next step and answers once that work is done. Its reply will arrive later as a new message; do not wait for it. Writer now: working in its own chat for less than a minute, for the user; not read yet: 1 from Omni.')
  assert.deepEqual(agents.get('b').calls.map(([kind]) => kind), ['steer', 'steer'])
})

test('message_bot when "queue" waits for the current work, and reply_to "user" always queues', async (t) => {
  const { agents, emit, tool, stop } = await start(team())
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  const queued = await tool('message_bot', { to: 'Writer', message: 'later', when: 'queue' }, 'a')
  assert.equal(queued, 'Queued for Writer: it reads your message after its current work. Its reply will arrive later as a new message; do not wait for it. Writer now: working in its own chat for less than a minute, for the user.')
  assert.deepEqual(agents.get('b').calls.map(([kind]) => kind), ['followup'])

  const toUser = await tool('message_bot', { to: 'Writer', message: 'tell them', reply_to: 'user', when: 'now' }, 'a')
  assert.equal(toUser, 'Delivered to Writer. It will answer the user in its own chat; nothing comes back to you, so point the user to Writer\'s chat instead of relaying. Writer now: working in its own chat for less than a minute, for the user; not read yet: 1 from Omni.')
  assert.deepEqual(agents.get('b').calls.map(([kind]) => kind), ['followup', 'followup'])
  assert.equal(agents.get('b').calls[1][1].source.audience, 'user')
})

test('a Bot busy in a group gets the message in its own chat, and the sender is told', async (t) => {
  const seed = team({ group: true })
  seed.rooms.r1.sessions.a = 'ga'
  const { agents, emit, tool, stop } = await start(seed)
  t.after(stop)

  emit('gb', 'turn/start', { turn: 1 })
  const out = await tool('message_bot', { to: 'Writer', message: 'status?' }, 'a')
  assert.equal(out, 'Delivered to Writer. Its reply will arrive later as a new message; do not wait for it. Writer now: working in group "Ops" for less than a minute. Your message does not reach its work in group "Ops". If it must not go on there, use stop_bot.')
  assert.deepEqual(agents.get('b').calls.map(([kind]) => kind), ['steer'])
  assert.equal(agents.get('gb'), undefined)

  // A non-Main sender gets no stop_bot hint.
  emit('ga', 'turn/start', { turn: 1 })
  const back = await tool('message_bot', { to: 'Omni', message: 'done' }, 'b')
  assert.equal(back, 'Delivered to Omni. Its reply will arrive later as a new message; do not wait for it. Omni now: working in group "Ops" for less than a minute. Your message does not reach its work in group "Ops".')
})

test('a request steered into a running turn is answered by that turn, once', async (t) => {
  const { agents, emit, tool, exchanges, stop } = await start(team())
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  await tool('message_bot', { to: 'Writer', message: 'which year is the data?' }, 'a')
  const steered = agents.get('b').calls[0][1]
  emit('b', 'user/message', { content: steered.content, source: steered.source })
  emit('b', 'assistant/message', assistantText('the letter, for the user'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settled(() => (agents.get('a')?.calls ?? []).length >= 1)

  // The turn's own text answers the request; it is not handed back for a second turn.
  assert.equal(agents.get('b').calls.length, 1)
  const [kind, reply] = agents.get('a').calls[0]
  assert.equal(kind, 'followup')
  assert.equal(textOf(reply.content), '[Reply from Writer]\nthe letter, for the user')
  assert.equal(reply.source.replyTo, steered.source.exchangeId)
  assert.deepEqual((await exchanges()).map(entry => entry.role), ['request', 'reply'])
})

// Issue #580: a queued message the user steers into the running turn restarts
// the activity row's clock from when it landed, not from the turn's start.
test('a user message steered into the running steps marks when it landed', async (t) => {
  const { emit, call, stop } = await start(team())
  t.after(stop)
  const steered = async () => (await call('state', {})).value.work.steered ?? {}
  const userMessage = id => ({ id, role: 'user', content: textBlock('还没好吗'), source: { kind: 'user' } })
  const spliced = (target, inserted, time, extra = {}) => emit('b', 'agent/inbox/spliced', { target, start: 0, inserted, ...extra }, { time })

  emit('b', 'turn/start', { turn: 1 })
  // Queued for the next turn first; only moving it into the running steps steers.
  spliced('next-turn', [userMessage('m1')], 2000)
  assert.deepEqual(await steered(), {})
  spliced('next-turn', [], 3000, { removedCount: 1, outcome: 'canceled' })
  spliced('next-step', [userMessage('m1')], 3001)
  assert.equal((await steered()).b, 3001)
  // A Bot's request spliced into the same place is not the user's input.
  spliced('next-step', [{ ...userMessage('m2'), source: replySource('request') }], 4000)
  assert.equal((await steered()).b, 3001)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(await steered(), {})

  // A turn a part switch cut short may see turn/start without a turn/end.
  emit('b', 'turn/start', { turn: 2 })
  spliced('next-step', [userMessage('m3')], 5000)
  emit('b', 'turn/start', { turn: 3 })
  assert.deepEqual(await steered(), {})
})

test('a request from a name with brackets keeps its body when replayed after the current work', async (t) => {
  const seed = team()
  seed.bots.a.name = 'R]2'
  const { agents, emit, tool, stop } = await start(seed)
  t.after(stop)
  const body = 'Check [notes](https://example.test)\n[Keep this line]'
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  await tool('message_bot', { to: 'Writer', message: body }, 'a')
  const steered = agents.get('b').calls[0][1]
  assert.equal(steered.source.senderName, 'R]2')
  emit('b', 'user/message', { content: steered.content, source: steered.source })
  // The turn writes nothing, so the one request it read comes back as a turn.
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settled(() => agents.get('b').calls.length === 2)
  const [kind, again] = agents.get('b').calls[1]
  assert.equal(kind, 'followup')
  assert.equal(again.source.exchangeId, steered.source.exchangeId)
  assert.equal(textOf(again.content), `[Message from R]2 · you read it during your last task; answer it now]\n${body}`)
})

test('a message its recipient has not read yet takes in the next one, however many come', async (t) => {
  const { ctx, agentOf, emit, tool, exchanges, stop } = await start(team())
  t.after(stop)
  // Writer's turn waits on something and never reaches its next step.
  const writer = agentOf('b')
  writer.steer = (message) => { writer.calls.push(['steer', message]); writer.inbox.nextStep.push(message) }
  emit('b', 'turn/start', { turn: 1 })

  await tool('message_bot', { to: 'Writer', message: 'task 1' }, 'a')
  const second = await tool('message_bot', { to: 'Writer', message: 'task 2', when: 'queue' }, 'a')
  assert.match(second, /Writer had not read your earlier message yet, so this one was added to it, and it answers both at once\. Writer now: working in its own chat for less than a minute, for the user; not read yet: 1 from Omni\.$/)
  for (let index = 3; index <= 12; index += 1) await tool('message_bot', { to: 'Writer', message: `task ${index}` }, 'a')
  // One message, still steered, under the first one's exchange.
  assert.equal(writer.inbox.nextStep.length, 1)
  const [waiting] = writer.inbox.nextStep
  assert.equal(textOf(waiting.content), `[Message from Omni]\n${Array.from({ length: 12 }, (_, index) => `task ${index + 1}`).join('\n\n')}`)
  assert.equal(waiting.source.exchangeId, writer.calls[0][1].source.exchangeId)
  assert.deepEqual((await exchanges()).map(entry => entry.text.split('\n\n').length), [12])
  assert.match(await tool('list_bots', {}, 'a'), /- Writer \(Write\)\n {2}now: working in its own chat for less than a minute, for the user; not read yet: 1 from Omni\n/)

  // Once a step takes it up, the next message is a new one.
  emit('b', 'user/message', { content: waiting.content, source: waiting.source })
  writer.inbox.nextStep.length = 0
  assert.match(await tool('message_bot', { to: 'Writer', message: 'task 13' }, 'a'), /^Delivered to Writer while it is working[^]*Writer now: working in its own chat for less than a minute, for Omni\.$/)
  assert.equal((await exchanges()).length, 2)

  // An approval the Bot waits for shows in what the sender is told.
  for (const listener of ctx.listeners.get('approval/request')) void listener({ agent: { session: { id: 'b' } }, toolName: 'bash', reason: 'rm' }, () => new Promise(() => {}))
  assert.match(await tool('message_bot', { to: 'Writer', message: 'task 14' }, 'a'), /Writer now: waiting for the user's approval to run bash in its own chat \(for less than a minute\); not read yet: 1 from Omni\.$/)
})

test('requests from two Bots, or for different work, stay apart', async (t) => {
  const seed = team()
  seed.bots.c = { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 }
  const { agentOf, emit, tool, stop } = await start(seed)
  t.after(stop)
  const writer = agentOf('b')
  writer.steer = (message) => { writer.calls.push(['steer', message]); writer.inbox.nextStep.push(message) }
  emit('b', 'turn/start', { turn: 1 })

  await tool('message_bot', { to: 'Writer', message: 'from Omni' }, 'a')
  assert.doesNotMatch(await tool('message_bot', { to: 'Writer', message: 'from Tester' }, 'c'), /added to it/)
  // Tester, now working on what Omni asked it for, writes for that work.
  await tool('message_bot', { to: 'Tester', message: 'check it' }, 'a')
  const ask = agentOf('c').calls.at(-1)[1]
  emit('c', 'turn/start', { turn: 1 })
  emit('c', 'user/message', { content: ask.content, source: ask.source })
  assert.doesNotMatch(await tool('message_bot', { to: 'Writer', message: 'for that check' }, 'c'), /added to it/)
  assert.equal(writer.inbox.nextStep.length, 3)
})

test('a non-Main Bot can steer a message to a Main Bot', async (t) => {
  const { agents, tool, stop } = await start(team())
  t.after(stop)

  const out = await tool('message_bot', { to: 'Omni', message: 'heads up' }, 'b')
  assert.equal(out, 'Delivered to Omni. Its reply will arrive later as a new message; do not wait for it.')
  assert.deepEqual(agents.get('a').calls.map(([kind]) => kind), ['steer'])
  assert.equal(agents.get('a').calls[0][1].source.senderSessionId, 'b')
})

test('stop_bot cancels the running turns and tells the Bot why in a new turn', async (t) => {
  const { agents, emit, tool, stop } = await start(team({ group: true }))
  t.after(stop)

  await assert.rejects(tool('stop_bot', { bot: 'Writer' }, 'a'), /not running/)
  assert.deepEqual(agents.get('b')?.calls ?? [], [])

  emit('b', 'turn/start', { turn: 1 })
  emit('gb', 'turn/start', { turn: 1 })
  const out = await tool('stop_bot', { bot: 'Writer', reason: 'that command deletes data' }, 'a')
  assert.match(out, /Stopped Writer in its own chat and group "Ops"/)
  assert.deepEqual(agents.get('b').calls.map(([kind]) => kind), ['cancel', 'followup'])
  assert.deepEqual(agents.get('b').calls[0][1], { kind: 'hook', reason: 'ds-bot/stopped' })
  assert.deepEqual(agents.get('gb').calls.map(([kind]) => kind), ['cancel'])
  const notice = agents.get('b').calls[1][1]
  assert.match(textOf(notice.content), /^\[Stopped by Omni\]\nthat command deletes data$/)
  assert.equal(notice.source.role, 'stopped')
})

test('stop_bot belongs to a Main Bot', async (t) => {
  const { tool, stop } = await start(team())
  t.after(stop)

  await assert.rejects(tool('stop_bot', { bot: 'Writer' }, 'b'), { message: 'Only the chief of staff can stop other Bots.' })
  await assert.rejects(tool('stop_bot', { bot: 'Omni' }, 'a'), { message: 'You cannot stop yourself.' })
  await assert.rejects(tool('stop_bot', { bot: 'Writer' }, 'a'), { message: 'Writer is not running right now, so there is nothing to stop. Use message_bot to reach it.' })
})

test('stop_task stops a task its Bot started', async (t) => {
  const seed = team({ group: true })
  seed.rooms.r1.sessions.a = 'ga'
  const taskRecord = (title, from = 'a') => ({ title, from, at: 1, status: 'working' })
  seed.tasks = { native: taskRecord('Gates'), acp: taskRecord('Gates'), queued: taskRecord('Queued work') }
  const interrupted = []
  const killed = []
  const services = {
    subagents: { interrupt: async (...args) => { interrupted.push(args) } },
    jobs: {
      list: id => id === 'native' ? [{ id: 'job-1', status: 'running' }] : [],
      kill: async (...args) => { killed.push(args); return 'killed' },
    },
  }
  const { ctx, agents, agentOf, emit, tool, stop } = await start(seed, { services })
  t.after(stop)
  services.agents = { list: () => [...agents.values()], get: id => agents.get(id) }

  const native = agentOf('native')
  native.status = 'running'
  const child = agentOf('child')
  child.status = 'running'
  child.session.header = { parentSession: 'native', origin: 'subagent' }
  const acp = agentOf('acp')
  acp.status = 'running'
  acp.session.requestHeader = () => ({ config: { provider: 'acp-fake' } })
  const queued = agentOf('queued')
  queued.inbox.hasPending = true
  const cancelQueued = queued.cancel.bind(queued)
  queued.cancel = cause => {
    cancelQueued(cause)
    queued.inbox.hasPending = false
  }
  const reports = []
  rt.deliver = async report => { reports.push(report) }

  const noTasks = { message: 'You have no running task, so there is nothing to stop.' }
  await assert.rejects(tool('stop_task', { task: 'native' }, 'b'), noTasks)
  rt.state.tasks.foreign = taskRecord('Private work', 'b')
  await assert.rejects(tool('stop_task', { task: 'Gate' }, 'a'), {
    message: 'No running task of yours matches "Gate". Your running tasks: "Gates" (native), "Gates" (acp), "Queued work" (queued)',
  })
  await assert.rejects(tool('stop_task', { task: 'gates' }, 'a'), {
    message: 'More than one running task is titled "gates". Pass the session id: "Gates" (native), "Gates" (acp)',
  })

  const stoppedResult = (title, id) => `Stopped task "${title}" (${id}). Its report, with its last words, comes back to you as a message; do not wait or poll.`
  const cancel = { kind: 'hook', reason: 'ds-bot/stopped' }
  const assertReport = (id, reason, expectedText) => {
    const task = rt.state.tasks[id]
    assert.equal(task.status, 'stopped')
    assert.equal(task.summary, `Stopped by Omni: ${reason}`)
    assert.deepEqual(reports.filter(report => report.taskSessionId === id).map(({ toId, role, text }) => ({ toId, role, text })), [
      { toId: 'a', role: 'task-done', text: expectedText },
    ])
  }

  emit('native', 'assistant/message', { message: { content: [{ type: 'text', text: 'First check finished.' }] } })
  assert.equal(await tool('stop_task', { task: 'native', reason: '  User\n asked  ' }, 'ga'), stoppedResult('Gates', 'native'))
  assert.deepEqual(native.calls, [['cancel', cancel]])
  assert.deepEqual(interrupted, [['child', { kind: 'user', parentSessionId: 'native' }]])
  assert.deepEqual(child.calls, [['cancel', { kind: 'user' }]])
  assert.deepEqual(killed, [['job-1', 'native', 'stopped by its Bot']])
  emit('native', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: cancel } })
  assertReport('native', 'User asked', 'You stopped it before it finished. Reason: User asked Its last words: First check finished.')

  assert.equal(await tool('stop_task', { task: '  gAtEs  ', reason: 'ACP stop' }, 'a'), stoppedResult('Gates', 'acp'))
  assert.deepEqual(acp.calls, [['cancel', cancel]])
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener(acp.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'ABORTED', message: 'Stopped' } } } })
  }
  assertReport('acp', 'ACP stop', 'You stopped it before it finished. Reason: ACP stop')

  assert.equal(await tool('stop_task', { task: 'queued', reason: 'Skip queued work' }, 'a'), stoppedResult('Queued work', 'queued'))
  assert.deepEqual(queued.calls, [['cancel', cancel]])
  assert.equal(queued.inbox.hasPending, false)
  assertReport('queued', 'Skip queued work', 'You stopped it before it finished. Reason: Skip queued work')
  await assert.rejects(tool('stop_task', { task: 'native' }, 'a'), noTasks)

  emit('b', 'turn/start', { turn: 1 })
  agentOf('b')
  assert.equal(await rt.stopChat('b'), true)
  assert.deepEqual(agents.get('b').calls, [['cancel', { kind: 'user' }]])
  await rt.save()
})

function turnsHost() {
  let listener
  const delivered = []
  const rt = {
    ctx: { on: (name, fn) => { if (name === 'session/event') listener = fn } },
    state: { exchangeTurns: {}, questions: {} },
    bots: { a: { id: 'a', name: 'Omni' }, b: { id: 'b', name: 'Writer' } },
    isBotSession: () => true,
    roomOf: () => undefined,
    groupOwners: new Map(),
    chatOwners: new Map(),
    botOf: id => rt.bots[id],
    selfOf: id => id,
    save: async () => {},
    deliver: async (args) => { delivered.push(args) },
    noteFailure() {},
    warn() {},
    switchJobs: () => [],
    userWrote() {},
  }
  installTurns(rt)
  let seq = 0
  const emit = (id, type, data) => listener({ id }, { type, seq: ++seq, data })
  return { rt, emit, delivered }
}

const replySource = (role, extra = {}) => ({ kind: SOURCE_KIND, role, senderSessionId: 'a', senderName: 'Omni', exchangeId: 'x1', ...extra })
const textBlock = (content) => [{ type: 'text', text: content }]
const assistantText = text => ({ message: { content: textBlock(text) } })

test('a stopped notice routes the acknowledgement back like a request', () => {
  const { rt, emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('[Stopped by Omni]\nwhy'), source: replySource('stopped', { exchangeId: 's1' }) })
  assert.deepEqual(rt.state.exchangeTurns.b, [1])
  emit('b', 'assistant/message', assistantText('understood'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].toId, 'a')
  assert.equal(delivered[0].role, 'reply')
  assert.equal(delivered[0].replyTo, 's1')
  assert.equal(delivered[0].text, 'understood')
})


test('a request that joins a user-started turn is answered by that turn\'s text', () => {
  const { rt, emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  emit('b', 'assistant/message', assistantText('first half'))
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nmake it shorter'), source: replySource('request', { exchangeId: 'e1' }) })
  emit('b', 'assistant/message', assistantText('second half'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(delivered.map(job => [job.toId, job.role, job.replyTo, job.text]), [['a', 'reply', 'e1', 'first half\n\nsecond half']])
  assert.deepEqual(rt.state.exchangeTurns, {})
})

test('a request that joins a Bot-triggered turn gets the whole turn too', () => {
  const { rt, emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\ntask'), source: replySource('request', { exchangeId: 'e0' }) })
  emit('b', 'assistant/message', assistantText('first half'))
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nmore'), source: replySource('request', { exchangeId: 'e1' }) })
  emit('b', 'assistant/message', assistantText('second half'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(rt.state.exchangeTurns.b, [1])
  assert.deepEqual(delivered.map(job => [job.role, job.replyTo ?? job.exchangeId, job.text]), [['reply', 'e0', 'first half\n\nsecond half'], ['reply', 'e1', 'first half\n\nsecond half']])
})

test('a joined request in a stopped turn tells its sender, and is not handed back', () => {
  const { emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  emit('b', 'assistant/message', assistantText('first half'))
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nmore'), source: replySource('request', { exchangeId: 'e1' }) })
  emit('b', 'assistant/message', assistantText('second half'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].toId, 'a')
  assert.equal(delivered[0].replyTo, 'e1')
  assert.match(delivered[0].text, /was stopped before it could answer/)
})

test('a joined request gets the failure notice when the model call fails', () => {
  const { emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  emit('b', 'assistant/message', assistantText('first half'))
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nmore'), source: replySource('request', { exchangeId: 'e1' }) })
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', message: 'upstream busy', status: 503 } } })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].replyTo, 'e1')
  assert.match(delivered[0].text, /^Writer could not answer your message: its model call failed \(SERVER 503: upstream busy\)/)
})

test('a joined request answers in its turn and never claims the next one', () => {
  const { rt, emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nmore'), source: replySource('request', { exchangeId: 'e1' }) })
  emit('b', 'assistant/message', assistantText('answer'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('next task'), source: { kind: 'user' } })
  emit('b', 'assistant/message', assistantText('for the user'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.deepEqual(delivered.map(job => [job.role, job.replyTo, job.deferred]), [['reply', 'e1', undefined]])
  assert.deepEqual(rt.state.exchangeTurns, {})
})

test('a schedule-started turn stays visible when a request joins', () => {
  const { rt, emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('routine'), source: { kind: 'schedule' } })
  emit('b', 'assistant/message', assistantText('before'))
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nmore'), source: replySource('request', { exchangeId: 'e1' }) })
  emit('b', 'assistant/message', assistantText('after'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(delivered.map(job => [job.role, job.replyTo, job.text]), [['reply', 'e1', 'before\n\nafter']])
  assert.deepEqual(rt.state.exchangeTurns, {})
})

test('a duplicate exchangeId joins no second reply', () => {
  const { emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\ntask'), source: replySource('request', { exchangeId: 'e0' }) })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\ntask'), source: replySource('request', { exchangeId: 'e0' }) })
  emit('b', 'assistant/message', assistantText('answer'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].replyTo, 'e0')
})

test('a joined request crosses a part switch and is handed back in the new part', async (t) => {
  const { agents, agentOf, emit, fire, stop } = await start(team())
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\ntask'), source: replySource('request', { exchangeId: 'e0' }) })
  emit('b', 'assistant/message', assistantText('half'))
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nmore'), source: replySource('request', { exchangeId: 'e1' }) })
  // The model call hits the window: the turn stops and the part moves on.
  await fire('agent/request-error', { failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: AbortSignal.timeout(60_000), agent: agentOf('b') })
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED' } } })
  // Neither the trigger nor the joined request answers from the old part.
  for (let count = 0; count < 200 && agents.get('s1')?.calls.find(([, message]) => message.source?.handoff === true) === undefined; count += 1) await delay(5)
  const handoff = agents.get('s1').calls.find(([, message]) => message.source?.handoff === true)[1]
  assert.equal((agents.get('a')?.calls ?? []).filter(([, message]) => message.source?.role === 'reply').length, 0)
  assert.equal(handoff.source.exchangeId, 'e0')
  assert.deepEqual(handoff.source.joined.map(item => [item.info.exchangeId, item.text]), [['e1', 'more']])

  // The resumed turn answers its trigger and the request it read, both with its text.
  emit('s1', 'turn/start', { turn: 1 })
  emit('s1', 'user/message', { content: textBlock('[Handoff]\npackage'), source: handoff.source })
  emit('s1', 'assistant/message', assistantText('done'))
  emit('s1', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  for (let count = 0; count < 200 && (agents.get('a')?.calls ?? []).length < 2; count += 1) await delay(5)
  const replies = (agents.get('a')?.calls ?? []).filter(([, message]) => message.source?.role === 'reply')
  assert.deepEqual(replies.map(([, message]) => message.source.replyTo), ['e0', 'e1'])
  assert.equal(textOf(replies[0][1].content), '[Reply from Writer]\ndone')
  assert.equal(textOf(replies[1][1].content), '[Reply from Writer]\ndone')
  assert.equal(agents.get('s1').calls.find(([, message]) => message.source?.deferred === true), undefined)
})

// Each Session takes up the newest message it was sent as its next turn.
function turnTaker(agents, emit) {
  const turns = new Map()
  const take = (id) => {
    const [, message] = agents.get(id).calls.at(-1)
    turns.set(id, (turns.get(id) ?? 0) + 1)
    emit(id, 'turn/start', { turn: turns.get(id) })
    emit(id, 'user/message', { content: message.content, source: message.source })
    return message
  }
  const end = (id, text) => {
    if (text !== undefined) emit(id, 'assistant/message', assistantText(text))
    emit(id, 'turn/end', { turn: turns.get(id), reason: { kind: 'completed' } })
  }
  const userTurn = (id, text) => {
    turns.set(id, (turns.get(id) ?? 0) + 1)
    emit(id, 'turn/start', { turn: turns.get(id) })
    emit(id, 'user/message', { content: textBlock(text), source: { kind: 'user' } })
  }
  return { take, end, userTurn }
}
const settled = async (check) => {
  for (let count = 0; count < 200 && !check(); count += 1) await delay(5)
}
const threeBots = () => {
  const seed = team()
  seed.bots.c = { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 }
  return seed
}
const callsOf = (agents, id) => agents.get(id)?.calls ?? []
// What state.json holds once the saves made so far are done: a save waits for the earlier
// ones, and a read while one renames the file over makes that save fail on Windows.
const worksIn = async ({ call, home }) => {
  await call('set-prefs', {})
  return JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).works ?? {}
}

// Omni asks Writer, which hands part of it on to Tester.
async function handedOn({ agents, emit, tool }) {
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  const handed = await tool('message_bot', { to: 'Tester', message: 'review my work' }, 'b')
  return { ...turns, handed }
}

test('a Bot\'s answer waits for the work it handed on, and carries what came back', async (t) => {
  const team = await start(threeBots())
  t.after(team.stop)
  const { agents, tool, call } = team
  const shown = async () => { const { value } = await call('state', {}); return [value.activity.b === 'waiting', value.work.waiting] }
  const { take, end, handed } = await handedOn(team)
  assert.deepEqual(await shown(), [false, {}])
  assert.match(handed, /When you have handed on everything, end your turn: each reply brings you back to this work, and your answer goes to Omni once all of it is back\.$/)
  end('b', 'handed it to Tester')
  // Nothing goes up yet; Writer waits, and the team can see it.
  assert.match(await tool('list_bots', {}, 'a'), /- Writer \(Write\)\n {2}now: waiting for Tester to hand back work, for Omni\n/)
  assert.deepEqual(Object.values(await worksIn(team)).map(work => [work.from, work.to, work.open.length, work.held]), [['a', 'b', 1, 'handed it to Tester'], ['b', 'c', 0, undefined]])
  assert.deepEqual(callsOf(agents, 'a'), [])
  // Its mark shows it waits, its row whom for, and the menu names the wait to give up.
  const [, waitingWork] = await shown()
  const waits = waitingWork.b.waits
  assert.equal(waits.length, 1)
  assert.equal(typeof waits[0].id, 'string')
  assert.deepEqual([waits[0].to, waits[0].name], ['c', 'Tester'])
  delete waitingWork.b.waits
  assert.deepEqual(waitingWork, { b: { bots: ['c'], rooms: [], for: ['a'] } })

  take('c')
  end('c', 'two things to fix')
  await settled(() => callsOf(agents, 'b').length === 2)
  const back = take('b')
  assert.deepEqual(await shown(), [false, {}])
  assert.equal(textOf(back.content), '[Reply from Tester · for the work Omni asked you for; your answer goes to Omni once everything you handed on is back]\ntwo things to fix')
  end('b', 'fixed both')
  await settled(() => callsOf(agents, 'a').length === 1)
  assert.equal(textOf(callsOf(agents, 'a')[0][1].content), '[Reply from Writer]\nfixed both\n\n[Handed back to Writer for this work]\n\nTester:\ntwo things to fix')
  assert.match(await tool('list_bots', {}, 'a'), /- Writer \(Write\)\n {2}now: idle\n/)
  assert.deepEqual(await shown(), [false, {}])
  assert.deepEqual(await worksIn(team), {})
})

test('a Bot may take part in the same work again, but not message one that waits for its result', async (t) => {
  const team = await start(threeBots())
  t.after(team.stop)
  const { agents, tool } = team
  // Omni designs, Writer builds, Tester reviews; then Omni accepts.
  const { take, end } = await handedOn(team)
  end('b')
  take('c')
  // The guard answers with a result, not a failed call: the turn goes on with the
  // work, and the result says where its answer goes.
  const refused = /^Not sent: (Omni|Writer) is waiting for the result of the work you are doing, and your answer reaches it by itself once everything you handed on is back\./
  assert.match((await tool('message_bot', { to: 'Omni', message: 'please accept it' }, 'c')).text, refused)
  assert.match((await tool('message_bot', { to: 'Writer', message: 'it passes' }, 'c')).text, refused)
  assert.deepEqual(callsOf(agents, 'a'), [])
  assert.equal(callsOf(agents, 'b').length, 1)
  end('c', 'it passes')
  await settled(() => callsOf(agents, 'b').length === 2)
  take('b')
  end('b', 'built and reviewed')
  await settled(() => callsOf(agents, 'a').length === 1)
  take('a')
  // With the result in hand, Omni asks Tester again, and Tester may ask Writer.
  assert.match(await tool('message_bot', { to: 'Tester', message: 'check the last part once more' }, 'a'), /^Delivered to Tester/)
  end('a')
  take('c')
  assert.match(await tool('message_bot', { to: 'Writer', message: 'what did you change last?' }, 'c'), /^Delivered to Writer/)
  assert.match((await tool('message_bot', { to: 'Omni', message: 'done' }, 'c')).text, refused)
})

test('a message_bot refusal carries the host\'s reason as a result the chat can tell from a sent one', async (t) => {
  const team = await start(threeBots())
  t.after(team.stop)
  const { take, end } = await handedOn(team)
  end('b')
  take('c')
  const result = await team.tool('message_bot', { to: 'Omni', message: 'please accept it' }, 'c')
  assert.equal(typeof result, 'object')
  assert.equal(result.sent, false)
  assert.match(result.reason, /^Not sent: Omni is waiting for the result of the work you are doing, and your answer reaches it by itself once everything you handed on is back\./)
  assert.equal(result.text, result.reason)
  // The Bot still reads exactly the words it read before this change.
  const definition = rt.teamTools.find(item => item.name === 'message_bot')
  assert.equal(textOf(definition.output.render({}, result)), result.text)
  assert.deepEqual(definition.output.presentationMeta({}, result), { sent: false, reason: result.reason })
})

test('a message_bot delivery keeps its string result and is marked sent', async (t) => {
  const botTeam = await start(team())
  t.after(botTeam.stop)
  const definition = rt.teamTools.find(item => item.name === 'message_bot')
  const sent = await botTeam.tool('message_bot', { to: 'Writer', message: 'how are you' }, 'a')
  assert.equal(typeof sent, 'string')
  assert.equal(textOf(definition.output.render({}, sent)), sent)
  assert.deepEqual(definition.output.presentationMeta({}, sent), { sent: true })
})

test('a stopped turn answers at once, and what it handed on comes back to it alone', async (t) => {
  const team = await start(threeBots())
  t.after(team.stop)
  const { agents, emit } = team
  const { take, end } = await handedOn(team)
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  await settled(() => callsOf(agents, 'a').length === 1)
  assert.equal(textOf(callsOf(agents, 'a')[0][1].content), '[Reply from Writer]\nWriter was stopped before it could answer your message.')

  take('c')
  end('c', 'reviewed')
  await settled(() => callsOf(agents, 'b').length === 2)
  assert.equal(textOf(callsOf(agents, 'b')[1][1].content), '[Reply from Tester]\nreviewed')
  take('b')
  end('b', 'noted')
  await delay(20)
  assert.equal(callsOf(agents, 'a').length, 1)
})

test('a result read during other work comes back in a turn of its own and goes on with its work', async (t) => {
  const seed = threeBots()
  seed.bots.a.name = 'Omni [ops]'
  const team = await start(seed)
  t.after(team.stop)
  const { agents, emit } = team
  const { take, end, userTurn } = await handedOn(team)
  end('b', 'handed it on')
  take('c')
  end('c', 'reviewed')
  await settled(() => callsOf(agents, 'b').length === 2)
  const [, result] = callsOf(agents, 'b')[1]
  // The user's turn reads the result along with the user's message.
  userTurn('b', 'an unrelated question')
  emit('b', 'user/message', { content: result.content, source: result.source })
  end('b', 'the answer for the user')
  await settled(() => callsOf(agents, 'b').length === 3)
  const [kind, again] = callsOf(agents, 'b')[2]
  assert.equal(kind, 'followup')
  assert.equal(textOf(again.content), '[Reply from Tester · you read it during your last task; go on with the work it is for now · for the work Omni [ops] asked you for; your answer goes to Omni [ops] once everything you handed on is back]\nreviewed')
  assert.deepEqual(callsOf(agents, 'a'), [])
  take('b')
  end('b', 'done after the review')
  await settled(() => callsOf(agents, 'a').length === 1)
  assert.equal(textOf(callsOf(agents, 'a')[0][1].content), '[Reply from Writer]\ndone after the review\n\n[Handed back to Writer for this work]\n\nTester:\nreviewed')
})

test('deleting a Bot that waits for work it handed on tells the Bot that asked', async (t) => {
  const team = await start(threeBots())
  t.after(team.stop)
  const { agents, call } = team
  const { end } = await handedOn(team)
  end('b', 'handed it on')
  assert.equal((await call('delete-bot', { id: 'b' })).ok, true)
  await settled(() => callsOf(agents, 'a').length === 1)
  assert.equal(textOf(callsOf(agents, 'a')[0][1].content), '[Reply from Writer]\nWriter was deleted before it could answer your message.')
  assert.deepEqual(await worksIn(team), {})
})

test('an answer that grows past 20,000 characters with what came back goes as a file', async (t) => {
  const team = await start(threeBots())
  t.after(team.stop)
  const { ctx, agents } = team
  const store = fakeAttachments()
  ctx.get = name => (name === 'attachments' ? store : undefined)
  const { take, end } = await handedOn(team)
  end('b', 'handed it on')
  take('c')
  const review = '审查意见。'.repeat(3000)
  end('c', review)
  await settled(() => callsOf(agents, 'b').length === 2)
  take('b')
  end('b', '改好了。'.repeat(1500))
  await settled(() => callsOf(agents, 'a').length === 1)
  const [text, file] = callsOf(agents, 'a')[0][1].content
  const whole = `${'改好了。'.repeat(1500)}\n\n[Handed back to Writer for this work]\n\nTester:\n${review}`
  assert.ok(text.text.startsWith(`[Reply from Writer]\n[A long message: ${whole.length} characters.`))
  assert.equal(file.attachment.name, 'Answer from Writer.txt')
  assert.equal(new TextDecoder().decode(store.files.get(file.attachment.attachmentId)), whole)
})

test('Bots keep messaging and posting with no count of messages or rounds', async (t) => {
  const { agents, tool, stop } = await start(team({ group: true }))
  t.after(stop)
  for (let count = 0; count < 60; count += 1) assert.match(await tool('message_bot', { to: 'Writer', message: `ping ${count}` }, 'a'), /^Delivered to Writer/)
  for (let count = 0; count < 5; count += 1) assert.match(await tool('post_to_group', { group: 'Ops', message: `note ${count}` }, 'a'), /^Posted in "Ops"/)
  assert.equal(agents.get('b').calls.length, 60)
  assert.equal(agents.get('r1').calls.length, 5)
})

// A Writer whose earlier part b1 holds `events`.
function earlierParts(events) {
  const writer = { id: 'b', name: 'Writer', createdAt: 1, sessionId: 'b2', segments: [{ sessionId: 'b1', endedAt: 2 }] }
  const rt = {
    ctx: { on() {}, effect() {}, get() {}, sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) } },
    config: {},
    state: { exchangeTurns: {} },
    chatOwners: new Map([['b2', 'b']]),
    pastOwners: new Map([['b1', { botId: 'b' }]]),
    botOf: id => (id === 'b' ? writer : undefined),
    roomOf: () => undefined,
    chatOf: () => 'b2',
    resolveAgent: async id => ({ session: { id, seq: 3 } }),
  }
  installParts(rt)
  return rt
}

test('an earlier part keeps the request its Bot answered', async () => {
  const rt = earlierParts([
    { type: 'user/message', seq: 1, time: 10, data: { turn: 1, content: [{ type: 'text', text: '[Message from Omni]\nDo not delete that' }], source: replySource('request') } },
    { type: 'assistant/message', seq: 2, time: 11, data: { turn: 1, message: { content: [{ type: 'text', text: 'Understood, I stopped.' }] } } },
  ])
  const { items } = await rt.earlierPage('b2')
  assert.deepEqual(items.map(item => [item.kind, item.role ?? item.text]), [['event', 'request'], ['bot', 'Understood, I stopped.']])
  assert.equal(items[0].botId, 'a')
})

// #537: an archived earlier part may have no live agent to resolve; the page
// still loads from the stored events.
test('an earlier part loads when its agent is gone', async () => {
  const rt = earlierParts([
    { type: 'user/message', seq: 1, time: 10, data: { content: [{ type: 'text', text: 'still here' }], source: { kind: 'user' } } },
  ])
  rt.resolveAgent = async () => { throw Object.assign(new Error('Session unavailable'), { code: 'session/gone' }) }
  const { items } = await rt.earlierPage('b2')
  assert.deepEqual(items.map(item => [item.kind, item.text]), [['user', 'still here']])
})

// #537: a turn that spans a page boundary keeps its number on the newer page
// even when the part's agent is gone (no live projection to seed it).
test('an agentless part keeps the turn that opened on an older page', async () => {
  const events = [{ seq: 1, type: 'turn/start', time: 1, data: { turn: 6 } }]
  for (let seq = 2; seq <= 430; seq += 1) {
    events.push({ seq, type: 'user/message', time: seq, data: { content: [{ type: 'text', text: `m${seq}` }], source: { kind: 'user' } } })
  }
  const rt = earlierParts([])
  rt.ctx.sessionController.page = async ({ beforeSeq, maxMessages }) => {
    let list = events.filter(event => !Number.isInteger(beforeSeq) || event.seq < beforeSeq)
    const hasMore = list.length > maxMessages
    if (hasMore) list = list.slice(-maxMessages)
    return { records: list.map(event => ({ event })), hasMore }
  }
  rt.resolveAgent = async () => { throw Object.assign(new Error('Session unavailable'), { code: 'session/gone' }) }
  const { items } = await rt.earlierPage('b2')
  const first = items.find(item => item.kind !== 'divider')
  assert.equal(first?.kind, 'user')
  assert.equal(first?.turn, 6)
})

test('each text block of a Bot message is an entry of its own, as each is a bubble of its own', async () => {
  const rt = earlierParts([
    { type: 'assistant/message', seq: 1, time: 11, data: { turn: 1, message: { content: [{ type: 'text', text: 'First.' }, { type: 'tool-call', id: 'c1' }, { type: 'text', text: '  ' }, { type: 'text', text: 'Second.' }] } } },
  ])
  const { items } = await rt.earlierPage('b2')
  assert.deepEqual(items.map(item => [item.kind, item.text, item.time]), [['bot', 'First.', 11], ['bot', 'Second.', 11]])
})

test('earlier-part rows carry seq and the turn that turn/start opened', () => {
  const rt = earlierParts([])
  const items = rt.displayItems('b1', [
    { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'before' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, time: 2, data: { turn: 9, message: { content: [{ type: 'text', text: 'also before' }, { type: 'text', text: 'second bubble' }] } } },
    { type: 'turn/start', seq: 3, time: 3, data: { turn: 4 } },
    { type: 'user/message', seq: 4, time: 4, data: { content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 5, time: 5, data: { turn: 99, message: { content: [{ type: 'text', text: 'working' }] } } },
    { type: 'user/message', seq: 6, time: 6, data: { content: [{ type: 'text', text: '[Message from Omni]\nsteer' }], source: replySource('request') } },
    { type: 'user/message', seq: 7, time: 7, data: { content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } } },
    { type: 'turn/start', seq: 8, time: 8, data: { turn: 5 } },
    { type: 'user/message', seq: 9, time: 9, data: { content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } } },
    { type: 'assistant/message', time: 10, data: { message: { content: [{ type: 'text', text: 'no seq' }] } } },
  ])
  assert.deepEqual(items.map(item => [item.kind, item.text ?? item.role, item.seq, item.turn]), [
    ['user', 'before', 1, undefined],
    ['bot', 'also before', 2, undefined],
    ['bot', 'second bubble', 2, undefined],
    ['user', 'start', 4, 4],
    ['bot', 'working', 5, 4],
    ['event', 'request', 6, 4],
    ['user', 'queued', 7, 4],
    ['user', 'next', 9, 5],
    ['bot', 'no seq', undefined, 5],
  ])
  assert.equal(items[0].time, 1)
  assert.equal('turn' in items[0], false)
  assert.equal('turn' in items[1], false)
  assert.equal('seq' in items.at(-1), false)
  assert.equal(items[4].turn, 4)
  assert.equal(items[5].botId, 'a')
  assert.equal(items[5].name, 'Omni')
})

// One turn opened on the older page and still running on the newer one.
// The page holds 60 events, so the newer page starts after that turn/start.
test('one turn keeps its identity across two earlier pages', async (t) => {
  const log = [{ seq: 1, type: 'turn/start', time: 1, data: { turn: 6 } }]
  for (let seq = 2; seq <= 70; seq += 1) {
    log.push({ seq, type: 'user/message', time: seq, data: { content: [{ type: 'text', text: `m${seq}` }], source: { kind: 'user' } } })
  }
  const session = { id: 'cur', seq: 71, header: {}, inheritedEventCount: 0, snapshotEvents: () => log }
  const units = new Map()
  const services = {}
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-turn-page-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b'],
    revision: 1,
    bots: { b: { id: 'b', name: 'Writer', sessionId: 'cur', createdAt: 1, segments: [{ sessionId: 'old', endedAt: 50 }] } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext({ services })
  services.sessionProjections = {
    register(definition) {
      ctx.effect(() => {
        units.set(definition.key, definition)
        return () => { units.delete(definition.key) }
      }, 'sessionProjections.register()')
    },
    stateOf(target, key) {
      const definition = units.get(key)
      if (definition === undefined) return undefined
      let state = definition.init(target.header, target.inheritedEventCount)
      for (const event of target.snapshotEvents()) state = definition.apply(state, event)
      return state
    },
  }
  ctx.sessionController = {
    resolveAgent: async (sessionId) => ({ agent: { id: sessionId, session: sessionId === 'cur' ? session : { id: sessionId, seq: 1, snapshotEvents: () => [] } } }),
    page: async ({ address, throughSeq, beforeSeq, maxMessages }) => {
      if (address.sessionId !== 'cur') return { records: [], hasMore: false }
      let list = log.filter(event => event.seq <= throughSeq && (!Number.isInteger(beforeSeq) || event.seq < beforeSeq))
      const hasMore = list.length > maxMessages
      if (hasMore) list = list.slice(-maxMessages)
      return { records: list.map(event => ({ event })), hasMore }
    },
  }
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  apply(ctx, { home })
  rt = ctx.provided.get('omniTeam')
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const call = async (payload) => (await route.fetch(new Request('http://localhost/api/omni-ui', { method: 'POST', body: JSON.stringify({ endpoint: 'chat', payload }) }))).json()
  const newer = (await call({ botId: 'b' })).value
  const older = (await call({ botId: 'b', cursor: newer.cursor })).value
  assert.equal(newer.items.length, 60)
  assert.ok(newer.items[0].seq > 1)
  assert.equal(newer.items.every(item => item.kind === 'user' && item.turn === 6), true)
  assert.equal(older.items[0].kind, 'divider')
  assert.equal(older.items[0].time, 50)
  assert.equal('seq' in older.items[0], false)
  assert.equal('turn' in older.items[0], false)
  assert.equal(older.items.slice(1).every(item => item.kind === 'user' && item.turn === 6 && item.seq < newer.items[0].seq), true)
  assert.equal(older.items.some(item => item.seq === 2 && item.turn === 6), true)
})

test('an image offload failure moves the Bot on, without its latest messages the second time; other request failures do not', async (t) => {
  const { ctx, agents, agentOf, emit, fire, stop } = await start(team())
  t.after(stop)
  let made = 0
  ctx.sessionController.create = async () => ({ sessionId: `s${++made}` })
  // Per Session, the events Omni reads back; only the previous turn's end matters.
  const ends = new Map()
  const endedWith = (id, code) => ends.set(id, { 9: { type: 'turn/end', data: { reason: { kind: 'error', error: { code } } } } })
  const failTurn = async (id, code) => {
    const agent = agentOf(id)
    agent.session.seq = 10
    agent.session.eventAt = seq => ends.get(id)?.[seq]
    emit(id, 'turn/start', { turn: 1 })
    emit(id, 'user/message', { content: textBlock('look at this'), source: { kind: 'user' } })
    await fire('agent/request-error', { failure: { code }, signal: AbortSignal.timeout(60_000), agent })
    emit(id, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code } } })
  }
  const handoffIn = id => agents.get(id)?.calls.find(([, message]) => message.source?.handoff === true)?.[1]
  const waitFor = async (check) => {
    for (let count = 0; count < 200 && !check(); count += 1) await delay(5)
    assert.ok(check())
  }

  await failTurn('b', 'TRANSPORT')
  endedWith('b', 'INVALID_REQUEST')
  await failTurn('b', 'INVALID_REQUEST')
  for (const code of ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH']) await failTurn('b', code)
  await delay(30)
  assert.equal(made, 0)

  await failTurn('b', 'IMAGE_OFFLOAD_REQUIRED')
  await waitFor(() => handoffIn('s1') !== undefined)
  const first = textOf(handoffIn('s1').content)
  assert.match(first, /because a request in the previous part kept failing \(IMAGE_OFFLOAD_REQUIRED\)/)
  assert.match(first, /first tell the user in one short sentence that the last message could not be sent as it was/)

  endedWith('s1', 'IMAGE_OFFLOAD_REQUIRED')
  await failTurn('s1', 'IMAGE_OFFLOAD_REQUIRED')
  await waitFor(() => handoffIn('s2') !== undefined)
  const second = textOf(handoffIn('s2').content)
  assert.match(second, /so they are left out this time\. First tell the user/)
  assert.match(second, /## Latest messages[^#]*\(none\)/)

  // A part that already left the messages out stays where it is.
  endedWith('s2', 'IMAGE_OFFLOAD_REQUIRED')
  await failTurn('s2', 'IMAGE_OFFLOAD_REQUIRED')
  await delay(30)
  assert.equal(made, 2)
})

test('a failed turn past the hard line keeps the real error instead of switching in the background', async (t) => {
  const { ctx, agentOf, emit, stop } = await start(team())
  t.after(stop)
  let made = 0
  ctx.sessionController.create = async () => ({ sessionId: `s${++made}` })
  const get = ctx.get
  ctx.get = name => name === 'tokenMeter' ? { measure: () => ({ totalTokens: 120_000 }) } : get(name)
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 100_000 } })
  const agent = agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'custom', model: 'model' } })
  emit('b', 'assistant/message', assistantText('Earlier work'))
  const error = { code: 'MISSING_CREDENTIAL', message: 'No API key' }
  agent.session.seq = 2
  agent.session.eventAt = () => ({ type: 'turn/end', data: { reason: { kind: 'error', error } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await delay(50)
  assert.equal(made, 0)
  assert.equal(agent.session.eventAt(1).data.reason.error, error)
})

for (const contextWindow of [undefined, 128_000]) {
  for (const path of ['meter nodes', 'derived messages']) {
    test(`oversized re-injected context stays in the same part (${contextWindow ?? 'unknown window'}, ${path})`, async (t) => {
      const { ctx, agentOf, fire, stop } = await start(team())
      t.after(stop)
      const meterCtx = new Context()
      meterCtx.provide('sessionProjections', { register() {} })
      await meterCtx.plugin(TokenMeter)
      t.after(() => meterCtx.fiber.dispose())
      const meter = meterCtx.tokenMeter
      const get = ctx.get
      ctx.get = name => name === 'tokenMeter' ? {
        measure(session) {
          const { totalTokens, nodes } = meter.measure(session)
          return path === 'meter nodes' ? { totalTokens, nodes } : { totalTokens }
        },
        estimateMessage: message => meter.estimateMessage(message),
      } : get(name)
      ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow } })
      let made = 0
      ctx.sessionController.create = async () => ({ sessionId: `s${++made}` })
      const agent = agentOf('b')
      const bot = rt.botOf('b')

      for (const history of ['kickoff', 'handoff only', 'short request', 'overflow without handoff']) {
        const session = createSession(agent.id)
        agent.session = session
        const surface = { surfaceOp: 'append' }
        const user = (source, text) => session.append('user/message', { role: 'user', source, content: textBlock(text) }, surface)
        session.append('request/header', { header: { config: { provider: 'custom', model: 'model' } } })
        for (const kind of ['skill-catalog', 'agent-instructions', 'runtime-context']) user({ kind }, kind.padEnd(30_000, 'x'))
        bot.segments = history === 'kickoff' ? [] : [{ sessionId: 'old', tokens: 30_426, fallback: 'overflow', endedAt: 1 }]
        if (history === 'kickoff' || history === 'overflow without handoff') user({ kind: SOURCE_KIND, role: 'kickoff' }, 'Start setup.')
        if (history === 'handoff only') user({ kind: SOURCE_KIND, handoff: true, resume: true }, 'Reference. '.padEnd(8_000, 'x'))
        if (history === 'short request') {
          user({ kind: SOURCE_KIND, handoff: true, resume: true }, 'Previous part.')
          user({ kind: 'user' }, 'Continue.')
        }
        const system = { role: 'system', content: textBlock('x'.repeat(4 * (30_426 - meter.measure(session).totalTokens - 4))) }
        session.append('system/message', { turn: 1, step: 1, message: system }, surface)
        const tokens = meter.measure(session).totalTokens
        assert.equal(tokens, 30_426)
        const providerLimit = 30_000
        assert.ok(tokens > providerLimit && (contextWindow === undefined || tokens < contextWindow))
        const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'The provider rejected the request size.' }
        await fire('agent/request-error', { agent, failure, signal: AbortSignal.timeout(60_000) })
        const jobs = [...rt.switchJobs()]
        await Promise.all(jobs.map(job => job.finished))
        assert.equal(jobs.length, 0, history)
        assert.equal(bot.sessionId, agent.id, history)
        assert.equal(made, 0, history)
      }
    })
  }
}

for (const completion of ['handoff acknowledgement', 'pre-step takeover', 'model reply']) {
  test(`overflow recovery across a ${completion}`, async (t) => {
    const { ctx, agentOf, emit, fire, stop } = await start(team())
    t.after(stop)
    let made = 0
    ctx.sessionController.create = async () => ({ sessionId: `s${++made}` })
    const bot = rt.botOf('b')
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED' }
    const overflow = agent => fire('agent/request-error', { agent, failure, signal: AbortSignal.timeout(60_000) })
    const completed = { kind: 'completed' }
    const preStep = ctx.listeners.get('agent/pre-step').find(listener => listener.toString().includes('switchBeforeStep'))
    const acknowledge = ctx.listeners.get('llm/stream').find(listener => listener.toString().includes('HANDOFF_ACK'))
    const limit = AUTO_SWITCH_RESUME_LIMIT + (completion === 'model reply' ? 1 : 0)

    for (let attempt = 1; attempt <= limit; attempt += 1) {
      const id = bot.sessionId
      const agent = agentOf(id)
      const idle = Promise.withResolvers()
      if (completion === 'pre-step takeover') agent.whenIdle = () => idle.promise
      try {
        emit(id, 'turn/start', { turn: 2 })
        emit(id, 'user/message', { source: { kind: 'user' }, content: textBlock('New request. '.padEnd(8_000, 'x')) })
        await overflow(agent)
        emit(id, 'turn/end', { turn: 2, reason: { kind: 'error', error: failure } })
        if (completion === 'pre-step takeover') {
          emit(id, 'turn/start', { turn: 3 })
          const result = await preStep({ agent, step: 1, messages: [] }, async () => 'next')
          assert.deepEqual(result, { kind: 'enter', messages: [] })
          emit(id, 'turn/end', { turn: 3, reason: completed })
        }
      } finally { idle.resolve() }

      const next = `s${attempt}`
      await settled(() => bot.sessionId === next && [...rt.switchJobs()].length === 0)
      assert.equal(bot.sessionId, next)
      assert.equal(bot.segments.at(-1).fallback, 'overflow')
      const handoff = agentOf(next).calls.find(([, message]) => message.source?.handoff)?.[1]
      assert.ok(handoff)
      if (completion === 'handoff acknowledgement') {
        const opening = { ...handoff, source: { ...handoff.source, resume: false } }
        emit(next, 'turn/start', { turn: 1 })
        emit(next, 'user/message', opening)
        const stream = acknowledge({ sessionId: next, messages: [opening] }, () => assert.fail('synthetic handoff called the model'))
        const chunks = await Array.fromAsync(stream)
        const reply = chunks.find(chunk => chunk.type === 'text-delta')?.text
        assert.equal(reply, HANDOFF_ACK)
        emit(next, 'assistant/message', assistantText(reply))
        emit(next, 'turn/end', { turn: 1, reason: completed })
      } else {
        emit(next, 'user/message', handoff)
        if (completion === 'model reply' && attempt === 1) {
          emit(next, 'turn/start', { turn: 1 })
          emit(next, 'assistant/message', assistantText('Done.'))
          emit(next, 'turn/end', { turn: 1, reason: completed })
        }
      }
    }

    const id = bot.sessionId
    const agent = agentOf(id)
    agent.session.deriveMessages().push({ role: 'user', source: { kind: 'user' }, content: textBlock('Earlier request. '.padEnd(8_000, 'x')) })
    const greeting = { text: 'Start setup.' }
    bot.kickoff = greeting
    bot.model = 'custom/model'
    rt.waitForModel = async () => bot.model
    assert.equal(await rt.releaseKickoff(bot), true)
    const kickoffs = () => agent.calls.filter(([, message]) => message.source?.role === 'kickoff')
    await settled(() => kickoffs().length > 0)
    assert.equal(kickoffs().length, 1)
    emit(id, 'turn/start', { turn: 2 })
    emit(id, 'user/message', kickoffs()[0][1])
    await overflow(agent)
    emit(id, 'turn/end', { turn: 2, reason: { kind: 'error', error: failure } })
    await Promise.all([...rt.switchJobs()].map(job => job.finished))
    assert.equal(bot.blocked?.code, 'TURN_PAUSED_SWITCH_LIMIT')
    assert.deepEqual(bot.kickoff, greeting)
    assert.equal(kickoffs().length, 1)
    assert.equal(made, limit)
  })
}

for (const id of ['b', 'gb']) {
  test(`model-priced images after a handoff can make room by switching (${id})`, async (t) => {
    const seed = team({ group: true })
    const segment = { sessionId: 'old', note: 'Keep working on the request.', endedAt: 1 }
    if (id === 'gb') seed.rooms.r1.segments = { b: [segment] }
    else seed.bots.b.segments = [segment]
    const { ctx, agentOf, emit, fire, stop } = await start(seed)
    t.after(stop)
    const meterCtx = new Context()
    meterCtx.provide('sessionProjections', { register() {} })
    meterCtx.provide('llm', {
      imageRequestPricing: () => ({ priceImages: images => images.map(() => ({ visualTokens: 2_000, text: '' })) }),
    })
    await meterCtx.plugin(TokenMeter)
    t.after(() => meterCtx.fiber.dispose())
    const meter = meterCtx.tokenMeter
    const get = ctx.get
    ctx.get = name => name === 'tokenMeter' ? meter : get(name)
    ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 50_000 } })
    let made = 0
    ctx.sessionController.create = async () => ({ sessionId: `s${++made}` })
    const agent = agentOf(id)
    const session = createSession(id)
    agent.session = session
    const events = []
    const record = (type, data, surface) => {
      events.push(session.append(type, data, surface ? { surfaceOp: 'append' } : undefined))
      emit(id, type, data)
    }
    ctx.sessionController.page = async ({ address, beforeSeq }) => ({
      records: address.sessionId === id ? events.filter(event => beforeSeq === undefined || event.seq < beforeSeq).map(event => ({ event })) : [],
      hasMore: false,
    })
    const header = { config: { provider: 'custom', model: 'image-model' } }
    const system = { role: 'system', content: textBlock('System instructions. '.padEnd(36_000, 's')) }
    record('request/header', { header })
    record('system/message', { turn: 1, step: 1, message: system }, true)
    record('user/message', { source: { kind: SOURCE_KIND, handoff: true }, content: textBlock('Earlier context. '.padEnd(12_000, 'x')) }, true)
    record('step/start', { turn: 1, step: 1 })
    record('assistant/message', { turn: 1, step: 1, ...assistantText('Ready to work with the images.'), stream: [] }, true)
    record('step/end', { turn: 1, step: 1 })
    record('user/message', {
      source: { kind: 'user' },
      content: [
        ...textBlock('Inspect these images.'),
        ...Array.from({ length: 30 }, () => ({ type: 'image', attachment: { attachmentId: `sha256:${'1'.repeat(64)}`, mediaType: 'image/png', bytes: 100, width: 1600, height: 1600 } })),
      ],
    }, true)
    const before = meter.measure(session)
    const history = before.nodes.filter(node => session.eventAt(node.seq).type !== 'system/message').reduce((total, node) => total + node.tokens, 0)
    const heuristic = session.deriveMessages().filter(message => message.role !== 'system').reduce((total, message) => total + meter.estimateMessage(message), 0)
    assert.ok(before.totalTokens > 50_000)
    assert.ok(history > 60_000)
    assert.ok(before.totalTokens - heuristic > 50_000, 'structural image references cannot stand in for the removed visual tokens')

    await fire('agent/request-error', { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: AbortSignal.timeout(60_000) })
    for (let count = 0; count < 200 && !agentOf('s1').calls.some(([, message]) => message.source?.handoff); count += 1) await delay(5)
    const handoff = agentOf('s1').calls.find(([, message]) => message.source?.handoff)?.[1]
    assert.ok(handoff, 'the shorter part can replace the model-priced images')
    assert.equal(made, 1)
    const replacement = createSession('replacement')
    replacement.append('request/header', { header })
    replacement.append('system/message', { turn: 1, step: 1, message: system }, { surfaceOp: 'append' })
    replacement.append('user/message', handoff, { surfaceOp: 'append' })
    const after = meter.measure(replacement).totalTokens
    assert.ok(after < 50_000, 'the same system prompt and the real handoff fit')
    assert.ok(after < before.totalTokens)
    t.diagnostic(`pressure ${before.totalTokens} -> ${after}; replaced history ${history} (heuristic ${heuristic}); new parts ${made}`)
  })

  test(`a fresh part with oversized tools stops until the replacement context can fit (${id})`, async (t) => {
    const { ctx, agentOf, emit, fire, stop } = await start(team({ group: true }))
    t.after(stop)
    let made = 0
    let tokens = 272_000
    ctx.sessionController.create = async () => ({ sessionId: `s${++made}` })
    const get = ctx.get
    ctx.get = name => name === 'tokenMeter' ? {
      measure: () => ({ totalTokens: tokens }),
      estimateMessage: message => estimateTokens(textOf(message.content)),
    } : get(name)
    ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 192_000 } })
    const preStep = async (agent) => {
      agent.session.requestHeader = () => ({ config: { provider: 'custom', model: 'model' } })
      return ctx.listeners.get('agent/pre-step').find(listener => listener.toString().includes('switchBeforeStep'))({ agent, messages: [], step: 1, signal: AbortSignal.timeout(60_000) }, async () => 'next')
    }
    const overflow = agent => fire('agent/request-error', { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Tools exceed the context window' }, signal: AbortSignal.timeout(60_000) })
    const waitForHandoff = async (sessionId) => {
      for (let count = 0; count < 200 && !agentOf(sessionId).calls.some(([, message]) => message.source?.handoff); count += 1) await delay(5)
      const handoff = agentOf(sessionId).calls.find(([, message]) => message.source?.handoff)?.[1]
      assert.ok(handoff)
      emit(sessionId, 'user/message', handoff)
    }

    // A grown conversation still gets its normal overflow recovery.
    emit(id, 'assistant/message', assistantText('Earlier work'))
    await overflow(agentOf(id))
    await waitForHandoff('s1')
    assert.equal(await preStep(agentOf('s1')), 'next')
    // A larger tool set can cross the growth line without adding any conversation.
    tokens += 192_000
    assert.equal(await preStep(agentOf('s1')), 'next')
    await overflow(agentOf('s1'))
    await delay(30)
    assert.equal(made, 1, 'replacing an unchanged handoff cannot make room')

    // An idle handoff acknowledgement is synthetic, not evidence the model works.
    emit('s1', 'assistant/message', assistantText(HANDOFF_ACK))
    ctx.emit('agent/status', { agent: agentOf('s1'), status: 'idle' })
    await delay(30)
    assert.equal(made, 1)

    // A model reply alone does not fix a tool set that still exceeds the window.
    emit('s1', 'assistant/message', assistantText('A short reply'))
    await overflow(agentOf('s1'))
    await delay(30)
    assert.equal(made, 1)

    // Once the tool set fits, shortening the conversation can help again.
    tokens = 1_000
    await overflow(agentOf('s1'))
    await waitForHandoff('s2')
    assert.equal(made, 2)
  })

  for (const pending of [false, true]) {
    test(`a long ${pending ? 'pending' : 'admitted'} request after a handoff can recover without a model reply (${id})`, async (t) => {
      const seed = team({ group: true })
      const segment = { sessionId: 'old', note: 'Keep working on the request.', endedAt: 1 }
      if (id === 'gb') seed.rooms.r1.segments = { b: [segment] }
      else seed.bots.b.segments = [segment]
      const { ctx, agentOf, emit, fire, stop } = await start(seed)
      t.after(stop)
      let made = 0
      ctx.sessionController.create = async () => ({ sessionId: `s${++made}` })
      const get = ctx.get
      ctx.get = name => name === 'tokenMeter' ? {
        measure: session => ({ totalTokens: 9_000 + estimateTokens(session.deriveMessages().map(message => textOf(message.content)).join('\n')) }),
        estimateMessage: message => estimateTokens(textOf(message.content)),
      } : get(name)
      ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 50_000 } })
      ctx.llm.stream = async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Context window exceeded' } } }
      }
      const agent = agentOf(id)
      agent.session.requestHeader = () => ({ config: { provider: 'custom', model: 'model' } })
      agent.session.toolHistory = () => []
      const events = []
      const record = (type, data) => {
        events.push({ type, data, seq: events.length, time: 1 })
        agent.session.seq = events.length
        emit(id, type, data)
      }
      ctx.sessionController.page = async ({ address, beforeSeq }) => ({
        records: address.sessionId === id ? events.filter(event => beforeSeq === undefined || event.seq < beforeSeq).map(event => ({ event })) : [],
        hasMore: false,
      })
      record('user/message', { source: { kind: SOURCE_KIND, handoff: true }, content: textBlock('Earlier context. '.padEnd(120_000, 'x')) })
      record('assistant/message', assistantText(HANDOFF_ACK))
      const input = { role: 'user', source: { kind: 'user' }, content: textBlock('New request. '.padEnd(20_000, 'y')) }
      assert.ok(estimateTokens(textOf(input.content)) < 50_000, 'the new request fits on its own')
      assert.ok(ctx.get('tokenMeter').measure(agent.session).totalTokens + estimateTokens(textOf(input.content)) > 50_000, 'it overflows together with the handoff')

      if (pending) {
        const decision = await ctx.listeners.get('agent/pre-step').find(listener => listener.toString().includes('switchBeforeStep'))({ agent, messages: [input], step: 1, signal: AbortSignal.timeout(60_000) }, async () => 'next')
        assert.deepEqual(decision, { kind: 'enter', messages: [] })
      } else {
        record('user/message', input)
        await fire('agent/request-error', { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: AbortSignal.timeout(60_000) })
      }
      const ready = () => agentOf('s1').calls.some(([, message]) => message.source?.handoff)
        && (!pending || agentOf('s1').calls.some(([, message]) => textOf(message.content) === textOf(input.content)))
      for (let count = 0; count < 200 && !ready(); count += 1) await delay(5)
      assert.ok(ready(), 'the shorter part gets the handoff and any still-pending input')
      assert.equal(made, 1)
      const handoff = agentOf('s1').calls.find(([, message]) => message.source?.handoff)[1]
      assert.ok(textOf(handoff.content).length < 10_000, 'the handoff replaces the 140k-character context')
    })
  }
}

// #206: a message between Bots used to go whole into state.json, which is written whole
// on every save; an empty one started a turn on nothing.
test('message_bot turns down an empty message', async (t) => {
  const { agentOf, tool, exchanges, stop } = await start(team())
  t.after(stop)
  for (const message of ['', '   \n\t ']) assert.equal((await tool('message_bot', { to: 'Writer', message }, 'a')).text, 'Write a message to send.')
  assert.deepEqual(agentOf('b').calls, [])
  assert.deepEqual(await exchanges(), [])
})

// A message between Bots is in the book of the pair, whole; state.json does not hold it.
test('a long message between Bots is kept whole in the book of the pair, not in state.json', async (t) => {
  const { agentOf, tool, call, exchanges, home, stop } = await start(team())
  t.after(stop)
  const long = `${'长'.repeat(15_000)}结尾`
  await tool('message_bot', { to: 'Writer', message: long }, 'a')
  const [, delivered] = agentOf('b').calls.find(([kind]) => kind === 'steer' || kind === 'followup')
  assert.ok(delivered.content[0].text.endsWith(long), 'the recipient gets it whole')
  const [entry] = await exchanges()
  assert.equal(entry.text.length, 2000)
  assert.equal(entry.length, long.length)
  const file = join(home, 'state.json')
  await delay(100)
  const saved = readFileSync(file, 'utf8')
  assert.ok(!saved.includes('长'.repeat(100)), 'state.json does not hold the message')
  assert.ok(!saved.includes('\n'), 'state.json is written without indentation')
  const book = readFileSync(join(home, 'ledger', 'pair-a-b.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row))
  assert.deepEqual(book.map(record => [record.event ?? record.role, record.id]), [['request', entry.id], ['delivered', entry.id]])
  assert.equal(book[0].text, long)

  // The dialog reads it whole from the book, with no Session to read back.
  assert.deepEqual((await call('exchange-text', { id: entry.id, a: 'a', b: 'b' })).value, { text: long, whole: true })
})

test('a team saved with long messages whole keeps only their start after it loads', async (t) => {
  const seed = team()
  seed.exchanges = [{ id: 'x1', from: 'a', to: 'b', text: 'y'.repeat(5000), role: 'request', time: 1 }]
  const { exchanges, stop } = await start(seed)
  t.after(stop)
  const [entry] = await exchanges()
  assert.equal(entry.text, 'y'.repeat(2000))
  assert.equal(entry.length, 5000)
})

// #206: a message past 20,000 characters went whole into every Session it reached and
// into the model's context at once. It now goes as a DSH file the recipient reads.
test('a message past 20,000 characters goes as a file, which the exchange dialog reads back', async (t) => {
  const { ctx, agentOf, tool, call, exchanges, stop } = await start(team())
  t.after(stop)
  const store = fakeAttachments()
  ctx.get = name => (name === 'attachments' ? store : undefined)
  const lines = Array.from({ length: 400 }, (_, at) => `第 ${at + 1} 行：${'长消息的一行。'.repeat(8)}`)
  const long = `${lines.join('\n')}\n结尾`
  assert.ok(long.length > 20_000)
  const answer = await tool('message_bot', { to: 'Writer', message: long }, 'a')
  assert.match(answer, /^Delivered to Writer/)
  const [, delivered] = agentOf('b').calls.find(([kind]) => kind === 'steer' || kind === 'followup')
  const [text, file] = delivered.content
  assert.ok(text.text.startsWith(`[Message from Omni]\n[A long message: ${long.length} characters. Its start is below; all of it is in the attached file. Read the file before you act on it.]\n第 1 行`))
  assert.ok(!text.text.includes('shell command'), 'no line is past what the read tool shows')
  assert.ok(text.text.length < 1200)
  assert.equal(file.type, 'file')
  assert.equal(file.attachment.name, 'Message from Omni.txt')
  assert.equal(new TextDecoder().decode(store.files.get(file.attachment.attachmentId)), long)

  const [entry] = await exchanges()
  assert.equal(entry.length, long.length)
  assert.deepEqual(entry.files, [file.attachment])
  assert.deepEqual((await call('exchange-text', { id: entry.id, a: entry.from, b: entry.to })).value, { text: long, whole: true })
  assert.deepEqual((await call('file-text', { file: file.attachment })).value, { text: long, whole: true })
})

test('a long message with a line past what the read tool shows says how to read it', async (t) => {
  const { ctx, agentOf, tool, stop } = await start(team())
  t.after(stop)
  ctx.get = name => (name === 'attachments' ? fakeAttachments() : undefined)
  await tool('message_bot', { to: 'Writer', message: 'x'.repeat(25_000) }, 'a')
  const [, delivered] = agentOf('b').calls.find(([kind]) => kind === 'steer' || kind === 'followup')
  assert.match(delivered.content[0].text, /Some lines are longer than the 2000 characters the read tool shows of a line; read those with a shell command\./)
})

test('without file storage a message past 20,000 characters is not sent', async (t) => {
  const { agentOf, tool, exchanges, stop } = await start(team())
  t.after(stop)
  const answer = await tool('message_bot', { to: 'Writer', message: 'x'.repeat(20_001) }, 'a')
  assert.equal(answer.text, 'Not sent: the message has 20001 characters, more than 20000, and this DeepSeek Harness cannot send it as a file. Write it to a file in your working folder and send its path instead.')
  assert.equal(answer.sent, false)
  assert.deepEqual(agentOf('b').calls, [])
  assert.deepEqual(await exchanges(), [])
  // 20,000 characters still go as they are.
  await tool('message_bot', { to: 'Writer', message: 'x'.repeat(20_000) }, 'a')
  assert.equal(agentOf('b').calls.length, 1)
})

test('a fresh part gets its Bot\'s deny list before the handoff turn', async (t) => {
  const seed = team()
  seed.bots.b.denyTools = ['bash']
  const { agents, agentOf, emit, fire, stop, restricted } = await start(seed)
  t.after(stop)
  const agent = agentOf('b')
  agent.session.seq = 10
  agent.session.eventAt = () => ({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'IMAGE_OFFLOAD_REQUIRED' } } } })
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('work'), source: { kind: 'user' } })
  await fire('agent/request-error', { failure: { code: 'IMAGE_OFFLOAD_REQUIRED' }, signal: AbortSignal.timeout(60_000), agent })
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'IMAGE_OFFLOAD_REQUIRED' } } })
  for (let count = 0; count < 200 && agents.get('s1')?.calls.find(([, message]) => message.source?.handoff === true) === undefined; count += 1) await delay(5)
  assert.ok(agents.get('s1')?.calls.some(([, message]) => message.source?.handoff === true), 'the Bot moved on to a fresh part')
  const applied = restricted.filter(entry => entry.sessionId === 's1')
  assert.ok(applied.length > 0, 'the fresh part was restricted before its handoff turn')
  assert.deepEqual(applied.at(-1).deny, ['bash'])
})

// A request merged with another the recipient had not read goes out under the same id. If
// the merged text never reaches the recipient, the dialog keeps the text that did.
test('a merged request that does not go out leaves the delivered text in the dialog', async (t) => {
  const { ctx, exchanges, stop } = await start(team())
  t.after(stop)
  await rt.deliver({ fromId: 'a', toId: 'b', role: 'request', text: 'Draft the plan', exchangeId: 'x-merge' })
  const flush = ctx.sessions.flush
  ctx.sessions.flush = async () => { throw new Error('Session is gone') }
  await assert.rejects(rt.deliver({ fromId: 'a', toId: 'b', role: 'request', text: 'Draft the plan\n\nAnd the budget', exchangeId: 'x-merge', merged: true }), /Session is gone/)
  ctx.sessions.flush = flush
  assert.deepEqual((await exchanges()).map(entry => [entry.id, entry.text]), [['x-merge', 'Draft the plan']])
})

// The book is written before the message goes out: one it cannot keep is not sent.
test('a message between Bots that the book cannot keep is not sent', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const { agentOf, tool, exchanges, home, stop } = await start(team())
  t.after(stop)
  mkdirSync(join(home, 'ledger'), { recursive: true })
  chmodSync(join(home, 'ledger'), 0o500)
  try {
    await assert.rejects(tool('message_bot', { to: 'Writer', message: 'Hello' }, 'a'))
    assert.equal(agentOf('b').calls.filter(([kind]) => kind === 'steer' || kind === 'followup').length, 0)
  } finally {
    chmodSync(join(home, 'ledger'), 0o700)
  }
  assert.deepEqual(await exchanges(), [])
})

// A no-reply message is read where it lands, and its sender is never woken with an answer.
test('message_bot reply_to "none" delivers to a busy Bot and owes no reply', async (t) => {
  const { agents, emit, tool, stop } = await start(team())
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  const out = await tool('message_bot', { to: 'Writer', message: 'hold the deploy until the review lands', reply_to: 'none' }, 'a')
  assert.match(out, /no reply comes back/i)
  const [kind, delivered] = agents.get('b').calls[0]
  assert.equal(kind, 'steer')
  assert.equal(delivered.source.role, 'request')
  assert.equal(delivered.source.noReply, true)
  assert.match(textOf(delivered.content), /^\[Message from Omni · no reply needed\]/)
  // It opens no work, so nothing is owed and nothing is handed back.
  assert.equal((rt.state.works ?? {})[delivered.source.exchangeId], undefined)

  emit('b', 'user/message', { content: delivered.content, source: delivered.source })
  emit('b', 'assistant/message', assistantText('noted, holding the deploy'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(60)
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)
  assert.equal(agents.get('b').calls.length, 1)
})

test('an idle Bot reads a no-reply message without opening a reply turn', async (t) => {
  const { agents, emit, tool, stop } = await start(team())
  t.after(stop)

  const out = await tool('message_bot', { to: 'Writer', message: 'the review is on its way', reply_to: 'none' }, 'a')
  assert.match(out, /no reply comes back/i)
  const [kind, delivered] = agents.get('b').calls[0]
  assert.equal(kind, 'steer')
  assert.equal(delivered.source.noReply, true)
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: delivered.content, source: delivered.source })
  emit('b', 'assistant/message', assistantText('ok'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(60)
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)
  assert.equal(agents.get('b').calls.length, 1)
})

// A request read inside a running turn is answered by that turn's own text: the turn
// answers everything it read, instead of handing each request back for another turn.
test('a request that joins a running turn is answered by that turn, not handed back', () => {
  const { rt, emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  emit('b', 'assistant/message', assistantText('first half'))
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nmake it shorter'), source: replySource('request', { exchangeId: 'e1' }) })
  emit('b', 'assistant/message', assistantText('second half'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(delivered.map(job => [job.toId, job.role, job.replyTo, job.text]), [['a', 'reply', 'e1', 'first half\n\nsecond half']])
  assert.deepEqual(rt.state.exchangeTurns, {})
})

test('two requests read in one turn are both answered by that one turn', () => {
  const { emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\ntask'), source: replySource('request', { exchangeId: 'e0' }) })
  emit('b', 'user/message', { content: textBlock('[Message from Writer]\nmore'), source: replySource('request', { exchangeId: 'e1', senderSessionId: 'c', senderName: 'Writer' }) })
  emit('b', 'assistant/message', assistantText('both done'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(delivered.map(job => [job.role, job.replyTo, job.text]).sort(), [
    ['reply', 'e0', 'both done'],
    ['reply', 'e1', 'both done'],
  ])
})

// With no text to share, the requests a turn read still need an answer: they come back
// as one turn, and its one answer reaches every sender.
test('joined requests a turn cannot answer arrive as one turn and each gets the answer', () => {
  const { emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nfirst'), source: replySource('request', { exchangeId: 'e1' }) })
  emit('b', 'user/message', { content: textBlock('[Message from Writer]\nsecond'), source: replySource('request', { exchangeId: 'e2', senderSessionId: 'c', senderName: 'Writer' }) })
  // The turn wrote nothing, so there is no shared answer to carry them.
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(delivered.length, 1)
  const [handedBack] = delivered
  assert.equal(handedBack.role, 'request')
  assert.equal(handedBack.deferred, true)
  assert.equal(handedBack.exchangeId, 'e1')
  assert.equal(handedBack.fromId, 'a')
  assert.deepEqual(handedBack.joined.map(item => item.info.exchangeId), ['e2'])
  assert.match(handedBack.text, /first/)
  assert.match(handedBack.text, /second/)

  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', {
    content: textBlock(`[Messages from Omni, Writer · you read them during your last task; answer them now]\n${handedBack.text}`),
    source: replySource('request', { exchangeId: 'e1', deferred: true, joined: handedBack.joined }),
  })
  emit('b', 'assistant/message', assistantText('both done'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.deepEqual(delivered.slice(1).map(job => [job.role, job.replyTo, job.text]).sort(), [
    ['reply', 'e1', 'both done'],
    ['reply', 'e2', 'both done'],
  ])
})

// Replies waiting for one Bot go in together: one turn reads them all, and every request
// keeps its own answer and its own exchange.
test('replies waiting for the same Bot arrive in one turn', async (t) => {
  const { agents, stop } = await start(team())
  t.after(stop)
  const first = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'first answer', exchangeId: 'r1', replyTo: 'q1' })
  const second = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'second answer', exchangeId: 'r2', replyTo: 'q2' })
  await Promise.all([first, second])
  const calls = agents.get('a').calls
  assert.deepEqual(calls.map(([kind]) => kind).sort(), ['followup', 'inject'])
  assert.deepEqual(calls.map(([, message]) => message.source.replyTo).sort(), ['q1', 'q2'])
  assert.deepEqual(calls.map(([, message]) => textOf(message.content)).sort(), ['[Reply from Writer]\nfirst answer', '[Reply from Writer]\nsecond answer'])
})

// One turn answers one work, so replies for different works keep their own turns:
// the merge only covers what one answer can carry.
test('replies for different works keep their own turns', async (t) => {
  const { agents, stop } = await start(team())
  t.after(stop)
  await Promise.all([
    rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'first answer', exchangeId: 'r1', replyTo: 'q1', work: 'w1' }),
    rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'second answer', exchangeId: 'r2', replyTo: 'q2', work: 'w2' }),
  ])
  const calls = agents.get('a').calls
  assert.equal(calls.filter(([kind]) => kind === 'followup').length, 2)
  assert.deepEqual(calls.map(([, message]) => message.source.replyTo).sort(), ['q1', 'q2'])
})

test('replies that arrive while the Bot is working wait and then share one turn', async (t) => {
  const { agents, emit, stop } = await start(team())
  t.after(stop)
  emit('a', 'turn/start', { turn: 1 })
  const first = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'first answer', exchangeId: 'r1', replyTo: 'q1' })
  const second = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'second answer', exchangeId: 'r2', replyTo: 'q2' })
  // The exchange must reach disk before delivery resolves its Agent.
  await settled(() => agents.has('a'))
  await delay(60)
  assert.equal(agents.get('a').calls.length, 0)
  emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await Promise.all([first, second])
  assert.deepEqual(agents.get('a').calls.map(([kind]) => kind).sort(), ['followup', 'inject'])
})

// The measured case: two messages to a busy Bot are read in its turn and answered by it,
// and the two answers reach the sender together, in one turn.
test('two messages to a busy Bot cost one answer turn and one reply turn', async (t) => {
  const { agents, emit, tool, stop } = await start(team())
  t.after(stop)

  emit('b', 'turn/start', { turn: 1 })
  await tool('message_bot', { to: 'Writer', message: 'check the first table' }, 'a')
  await tool('message_bot', { to: 'Writer', message: 'and the second one' }, 'a')
  const [first, second] = agents.get('b').calls.map(([, message]) => message)
  assert.equal(agents.get('b').calls.length, 2)

  emit('b', 'user/message', { content: first.content, source: first.source })
  emit('b', 'user/message', { content: second.content, source: second.source })
  emit('b', 'assistant/message', assistantText('both tables check out'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // The answers reach 'a' through saves on disk, so wait for them rather than for a fixed time,
  // then keep the same quiet window, so a third call to either Bot still fails the test.
  await settled(() => callsOf(agents, 'a').length >= 2)
  await delay(80)
  assert.equal(agents.get('b').calls.length, 2)
  assert.deepEqual(callsOf(agents, 'a').map(([kind]) => kind).sort(), ['followup', 'inject'])
  assert.deepEqual(callsOf(agents, 'a').map(([, message]) => message.source.replyTo).sort(), [first.source.exchangeId, second.source.exchangeId].sort())
  assert.equal(new Set(callsOf(agents, 'a').map(([, message]) => textOf(message.content))).size, 1)
})

// A reply that waits for a busy Bot belongs to the Bot, not to the part it was sent to:
// a part switch while it waits sends it to the part that took over, never to the old one.
test('replies waiting for a busy Bot reach its new part after a part switch', async (t) => {
  const { agents, emit, stop } = await start(team())
  t.after(stop)
  emit('a', 'turn/start', { turn: 1 })
  const first = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'first answer', exchangeId: 'r1', replyTo: 'q1' })
  const second = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'second answer', exchangeId: 'r2', replyTo: 'q2' })
  // The exchange must reach disk before delivery resolves its Agent.
  await settled(() => agents.has('a'))
  await delay(60)
  assert.equal(agents.get('a').calls.length, 0)
  // The switch moves the Bot's chat to 'a2' the way parts.js does, then ends the old turn.
  const bot = rt.botOf('a')
  bot.sessionId = 'a2'
  rt.chatOwners.delete('a')
  rt.chatOwners.set('a2', 'a')
  rt.pastOwners.set('a', { botId: 'a' })
  emit('a', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await Promise.all([first, second])
  assert.deepEqual(agents.get('a').calls, [])
  assert.deepEqual(agents.get('a2').calls.map(([kind]) => kind).sort(), ['followup', 'inject'])
  assert.deepEqual(agents.get('a2').calls.map(([, message]) => message.source.replyTo).sort(), ['q1', 'q2'])
})

// A new part that is already working when the old turn ends takes the replies once its
// own turn ends.
test('replies moved to a new part that is working wait for that part\'s turn', async (t) => {
  const { agents, emit, stop } = await start(team())
  t.after(stop)
  emit('a', 'turn/start', { turn: 1 })
  const reply = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'the answer', exchangeId: 'r1', replyTo: 'q1' })
  await delay(30)
  const bot = rt.botOf('a')
  bot.sessionId = 'a2'
  rt.chatOwners.delete('a')
  rt.chatOwners.set('a2', 'a')
  rt.pastOwners.set('a', { botId: 'a' })
  emit('a2', 'turn/start', { turn: 1 })
  emit('a', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await delay(60)
  assert.equal(agents.get('a').calls.length, 0)
  assert.equal(agents.get('a2')?.calls.length ?? 0, 0)
  emit('a2', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await reply
  assert.deepEqual(agents.get('a2').calls.map(([kind, message]) => [kind, message.source.replyTo]), [['followup', 'q1']])
})

// A Bot held for a shell choice while replies wait takes none of them: not through the Agent
// the queue already resolved for its part, nor through a new part a switch gave it.
test('replies waiting for a Bot that becomes shell-held are not sent, cached Agent or new part', async (t) => {
  const { agents, emit, home, stop } = await start(team())
  t.after(stop)
  // The update path refuses a shell-off Bot on a coding CLI, so the hold comes from the saved
  // team: an outside edit of state.json, adopted the way the store adopts any (the next write
  // finds the file changed), which holds the Bot at adoption.
  const hold = async () => {
    await rt.save()
    const path = join(home, 'state.json')
    const disk = JSON.parse(readFileSync(path, 'utf8'))
    Object.assign(disk.bots.a, { shell: false, appliedModel: 'acp-fake/m1' })
    writeFileSync(path, JSON.stringify(disk))
    await rt.save().catch(() => {})
    await rt.refresh()
    assert.deepEqual(rt.botOf('a').shellHeld, { cli: 'acp-fake', model: 'acp-fake/m1' })
  }
  // The owner's refusal: code bot/shell, and a message naming both ways out.
  const refused = error => error.code === 'bot/shell'
    && /has no shell, so it cannot run on acp-fake/.test(error.message)
    && /Pick a model that uses DeepSeek Harness's tools, or turn its shell on/.test(error.message)

  // Same part: the reply resolved and cached the part's Agent before the hold.
  emit('a', 'turn/start', { turn: 1 })
  const cached = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'the answer', exchangeId: 'r1', replyTo: 'q1' })
  await delay(60)
  assert.ok(agents.has('a'), 'the queued reply resolved its Agent')
  await hold()
  emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await assert.rejects(cached, refused)
  assert.deepEqual(agents.get('a').calls, [])

  // Part switch: the reply was queued for the old part, the hold and the switch came after.
  // The person's shell toggle lifts the first hold.
  await rt.updateBot('a', { shell: true })
  assert.equal(rt.botOf('a').shellHeld, undefined)
  emit('a', 'turn/start', { turn: 2 })
  const moved = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'the next answer', exchangeId: 'r2', replyTo: 'q2' })
  await delay(60)
  await hold()
  const bot = rt.botOf('a')
  bot.sessionId = 'a2'
  rt.chatOwners.delete('a')
  rt.chatOwners.set('a2', 'a')
  rt.pastOwners.set('a', { botId: 'a' })
  emit('a', 'turn/end', { turn: 2, reason: { kind: 'aborted' } })
  await assert.rejects(moved, refused)
  assert.deepEqual(agents.get('a').calls, [])
  assert.equal(agents.has('a2'), false, 'no Agent was resolved for the held Bot\'s new part')
})

// An agent that has ended its turn but not yet gone idle is waited for without spinning:
// the replies go in once it reports idle.
test('replies for an agent still settling wait for it to go idle, without spinning', async (t) => {
  const { ctx, agents, agentOf, stop } = await start(team())
  t.after(stop)
  const agent = agentOf('a')
  let status = 'running'
  let reads = 0
  Object.defineProperty(agent, 'status', { get: () => { reads += 1; return status }, configurable: true })
  const reply = rt.deliver({ fromId: 'b', toId: 'a', role: 'reply', text: 'the answer', exchangeId: 'r1', replyTo: 'q1' })
  await delay(80)
  assert.equal(agents.get('a').calls.length, 0)
  // One look at a running agent, not one every tick.
  assert.ok(reads <= 2, `status read ${reads} times while the agent was running`)
  status = 'idle'
  for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  await reply
  assert.deepEqual(agents.get('a').calls.map(([kind, message]) => [kind, message.source.replyTo]), [['followup', 'q1']])
})

// Every request a handed-back turn answers is closed the way its trigger is: a turn that
// says nothing hands none of them back again, so no sender is dropped while the others
// cost one more turn each.
test('a handed-back batch that says nothing closes every request alike', () => {
  const { emit, delivered } = turnsHost()
  const joined = [
    { info: replySource('request', { exchangeId: 'e2', senderSessionId: 'c', senderName: 'Writer' }), text: 'second' },
    { info: replySource('request', { exchangeId: 'e3' }), text: 'third' },
  ]
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', {
    content: textBlock('[Messages from Omni, Writer · you read them during your last task; answer them now]\nOmni:\nfirst'),
    source: replySource('request', { exchangeId: 'e1', deferred: true, joined }),
  })
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(delivered, [])
})

test('a handed-back batch that answers closes every request with the one answer', () => {
  const { emit, delivered } = turnsHost()
  const joined = [{ info: replySource('stopped', { exchangeId: 's2' }), text: 'stop that' }]
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', {
    content: textBlock('[Messages from Omni · you read them during your last task; answer them now]\nOmni:\nfirst'),
    source: replySource('request', { exchangeId: 'e1', deferred: true, joined }),
  })
  emit('b', 'assistant/message', assistantText('done'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(delivered.map(job => [job.role, job.replyTo, job.text]).sort(), [['reply', 'e1', 'done'], ['reply', 's2', 'done']])
})

// A stopped notice that is handed back stays a stopped notice.
test('a handed-back stopped notice keeps its role', () => {
  const { emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  emit('b', 'user/message', { content: textBlock('[Stopped by Omni]\nwhy'), source: replySource('stopped', { exchangeId: 's1' }) })
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(delivered.map(job => [job.role, job.exchangeId, job.deferred]), [['stopped', 's1', true]])

  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('write the letter'), source: { kind: 'user' } })
  emit('b', 'user/message', { content: textBlock('[Stopped by Omni]\nwhy'), source: replySource('stopped', { exchangeId: 's2' }) })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nand this'), source: replySource('request', { exchangeId: 'e2' }) })
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const batch = delivered.at(-1)
  assert.deepEqual([batch.role, batch.exchangeId, batch.joined.map(item => [item.info.role, item.info.exchangeId])], ['stopped', 's2', [['request', 'e2']]])
})

// A turn opened by a message that owes no reply is a Bot-to-Bot exchange like the others,
// so the user does not see it in the recipient's chat.
test('a turn opened by a no-reply message is hidden from the user', () => {
  const { rt, emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('[Message from Omni · no reply needed]\nhold the deploy'), source: replySource('request', { exchangeId: 'n1', noReply: true }) })
  emit('b', 'assistant/message', assistantText('holding'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(rt.state.exchangeTurns.b, [1])
  assert.deepEqual(delivered, [])
  // One the user is meant to read stays visible.
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('[Message from Omni · the user sees your reply here]\nsay hi'), source: replySource('request', { exchangeId: 'n2', noReply: true, audience: 'user' }) })
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.deepEqual(rt.state.exchangeTurns.b, [1])
})

// T13 (#2061, MX-10): a turn the person's agent switch cut (SWITCH_CUT) goes on with the new
// agent, so its sender is never told it was stopped, and the requests that joined it go back.
test('a request in a turn cut for an agent switch is not told "stopped"; what joined is handed back', () => {
  const { rt, emit, delivered } = turnsHost()
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\ntask'), source: replySource('request', { exchangeId: 'e0' }) })
  emit('b', 'assistant/message', assistantText('half'))
  emit('b', 'user/message', { content: textBlock('[Message from Omni]\nlater'), source: replySource('reply', { exchangeId: 'e9', work: 'w-other', replyTo: 'r1' }) })
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: SWITCH_CUT } } })
  assert.equal(delivered.some(job => /was stopped before it could answer/.test(job.text ?? '')), false)
  assert.equal(delivered.some(job => job.replyTo === 'e0'), false)
  assert.deepEqual(delivered.filter(job => job.exchangeId === 'e9').map(job => [job.toId, job.deferred]), [['b', true]])
  void rt
})

// T4 (MX-2, MX-11): the outgoing agent's handoff-note turn is hidden and is never a reply: no
// answer, no failure row, even when it fails.
test('a handoff-note turn is hidden and answers nobody, even when it fails', () => {
  for (const reason of [{ kind: 'completed' }, { kind: 'error', error: { code: 'SERVER', message: 'down' } }]) {
    const { rt, emit, delivered } = turnsHost()
    const noted = []
    const failures = []
    rt.markNoteTurn = (id, turn) => noted.push([id, turn])
    rt.handoffNoteTurn = (id, turn) => noted.some(([seen, at]) => seen === id && (turn === undefined || at === turn))
    rt.noteFailure = entry => failures.push(entry)
    emit('b', 'turn/start', { turn: 4 })
    emit('b', 'user/message', { content: textBlock('write a handoff note'), source: { kind: SOURCE_KIND, form: 'relay', role: 'handoff-note', exchangeId: 'e-note', senderName: 'Omni' } })
    emit('b', 'assistant/message', assistantText('## Goals\n- carry on'))
    emit('b', 'turn/end', { turn: 4, reason })
    assert.deepEqual(noted, [['b', 4]], reason.kind)
    assert.deepEqual(rt.state.exchangeTurns.b, [4], reason.kind)
    assert.deepEqual(delivered, [], reason.kind)
    assert.deepEqual(failures, [], reason.kind)
  }
})

// MD-1 (#2061): a fresh part's failed first turn that its agent switch takes back, with the
// stopped reply going on in the old part (parts.js switchResumes), answers no sender: the
// resumed turn does. Any other failure still tells the sender.
test('a failed first turn that an agent switch takes back and resumes answers no sender', () => {
  for (const resumes of [true, false]) {
    const { rt, emit, delivered } = turnsHost()
    const asked = []
    rt.switchResumes = (id, reason) => { asked.push([id, reason.kind]); return resumes }
    emit('b', 'turn/start', { turn: 1 })
    emit('b', 'user/message', { content: textBlock('[Handoff · part 2]'), source: replySource('request', { exchangeId: 'e-cut', handoff: true, resume: true }) })
    emit('b', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MODEL_ACCESS_REQUIRED', message: 'Sign in' } } })
    assert.deepEqual(asked, [['b', 'error']], String(resumes))
    if (resumes) assert.deepEqual(delivered, [])
    else {
      assert.equal(delivered.length, 1)
      assert.equal(delivered[0].replyTo, 'e-cut')
      assert.match(delivered[0].text, /^Writer could not answer your message: its model call failed/)
    }
  }
})

test('D2 an exact stored reviewer ID cannot fall back to a different Bot name', async t => {
  const seed = team()
  Object.assign(seed.bots.a, {
    role: 'Researcher', reviewerId: 'reviewer-id',
    roles: [{ id: 'solver', version: '3.1.2', attachedAt: '2026-11-24T00:00:00Z', grants: [] }],
  })
  seed.bots.b.name = 'reviewer-id'
  const { tool, agentOf, stop } = await start(seed)
  t.after(stop)
  const result = await tool('message_bot', { to: 'reviewer-id', message: 'Review the fixture' }, 'a')
  assert.match(result.text, /^No Bot named reviewer-id\./)
  assert.deepEqual(agentOf('b').calls, [])
  assert.match(await tool('message_bot', { to: 'b', message: 'Ordinary ID addressing' }, 'a'), /^Delivered to reviewer-id/)
})
