// The result of work a Bot handed on, when it is longer than state.json keeps: the
// whole result has to survive a restart, so the Bot that asked for it gets all of it.
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { until } from './until.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { RESUME_DELAY_MS } from '../src/host/resume.js'
import { readSelfUpdate, stateWriteProof } from '../src/host/self-update.js'
import { fixture as supervisorFixture, write as writeFixture } from './fixtures/supervisor.mjs'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { scopeTarget } from '@deepseek-ai/dsh-scope'

let rt

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
    d: { id: 'd', name: 'Editor', role: 'Edit', sessionId: 'd', createdAt: 4 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

// A host over the plugin's own folder. Starting the same folder again is a restart:
// the first host is closed before the second one starts.
async function startHost(home, team, history = {}) {
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined },
        id: sessionId,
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
      page: async ({ address }) => ({ records: (history[address.sessionId] ?? []).map(event => ({ event })), hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  // Scoped Cordis events (subagent lifecycle, tool results) reach the plugin
  // through a dispatch carrier DSH keys by the agent the event is for — that
  // carrier is what `this` is in a real listener call.
  const emitScoped = (parentId, name, ...args) => {
    const carrier = scopeTarget({}, agentOf(parentId))
    for (const listener of ctx.listeners.get(name) ?? []) listener.call(carrier, ...args)
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  // Loading once fills the Session-owner indexes turns.js filters events by.
  await tool('list_bots', {}, 'a')
  return { ctx, rt, agents, agentOf, emit, emitScoped, tool, call, home, stop: () => ctx.dispose() }
}

// The plugin folder of a test, and the hosts over it. A second host over the same
// folder is a restart. Everything is closed and removed when the test ends.
function bench(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-handoff-results-'))
  const hosts = []
  t.after(async () => {
    for (const host of hosts.reverse()) await host.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const start = async (team, history) => {
    const host = await startHost(home, team, history)
    hosts.push(host)
    return host
  }
  const startRecovering = async (team, history) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const host = await start(team, history)
    host.releaseRecovery = () => {
      t.mock.timers.tick(RESUME_DELAY_MS)
      t.mock.timers.reset()
    }
    return host
  }
  return { home, start, startRecovering }
}

const textBlock = content => [{ type: 'text', text: content }]
const assistantText = text => ({ message: { content: textBlock(text) } })
const textOf = content => content.map(block => block.text ?? '').join('\n')
const callsOf = (agents, id) => agents.get(id)?.calls ?? []
const settled = check => until(check, { poll: () => delay(5) })

// Each Session takes up the newest message it was sent as its next turn.
function turnTaker(agents, emit) {
  const turns = new Map()
  const open = (id, message) => {
    turns.set(id, (turns.get(id) ?? 0) + 1)
    emit(id, 'turn/start', { turn: turns.get(id) })
    emit(id, 'user/message', { content: message.content, source: message.source })
    return message
  }
  const take = id => open(id, agents.get(id).calls.at(-1)[1])
  const end = (id, text) => {
    if (text !== undefined) emit(id, 'assistant/message', assistantText(text))
    emit(id, 'turn/end', { turn: turns.get(id), reason: { kind: 'completed' } })
  }
  const userTurn = (id, text) => {
    turns.set(id, (turns.get(id) ?? 0) + 1)
    emit(id, 'turn/start', { turn: turns.get(id) })
    emit(id, 'user/message', { content: textBlock(text), source: { kind: 'user' } })
  }
  return { take, open, end, userTurn }
}

// The works the team file holds, once the saves made so far are done.
const worksIn = async ({ call, home }) => {
  await call('set-prefs', {})
  return JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).works ?? {}
}
const keptIn = home => (existsSync(join(home, 'handoff-results')) ? readdirSync(join(home, 'handoff-results')) : [])

// Chief asks Writer, which hands part of it on to Tester, which answers.
async function prepareHandoff(start, team, { sibling = false } = {}) {
  const first = await start(team)
  const { agents, emit, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  await tool('message_bot', { to: 'Tester', message: 'review my work' }, 'b')
  if (sibling) await tool('message_bot', { to: 'Editor', message: 'second review' }, 'b')
  turns.end('b', 'handed it on')
  turns.take('c')
  if (sibling) turns.take('d')
  return { first, turns }
}

async function handedOn({ start }, review, team = seed()) {
  const { first, turns } = await prepareHandoff(start, team)
  const { agents } = first
  turns.end('c', review)
  await settled(() => callsOf(agents, 'b').length === 2)
  return { first, agents, result: callsOf(agents, 'b')[1][1] }
}

const LONG = '审查意见。'.repeat(1000)

test('a result longer than 2,000 characters survives a restart before the Bot that asked for it answers', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start }, LONG)
  // The whole result is in a file of its own, and the team file names it.
  const works = await worksIn(first)
  const [work] = Object.values(works)
  assert.equal(work.results.length, 1)
  assert.equal(work.results[0].text.length, 2000)
  assert.equal(work.results[0].length, LONG.length)
  assert.deepEqual(keptIn(home), [`${work.results[0].id}.txt`])
  assert.equal(readFileSync(join(home, 'handoff-results', `${work.results[0].id}.txt`), 'utf8'), LONG)

  // The host restarts before the Writer answers.
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1)
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(answer.includes(LONG), 'the whole result goes up')
  assert.ok(!answer.includes('the rest was not kept'))
})

test('a short result stays in the team file, and no file of its own is made', async (t) => {
  const { home, start } = bench(t)
  const { first } = await handedOn({ start }, 'two things to fix')
  const works = await worksIn(first)
  const [work] = Object.values(works)
  assert.equal(work.results[0].text, 'two things to fix')
  assert.equal(work.results[0].length, undefined)
  assert.deepEqual(keptIn(home), [])
})

test('a result inside a result survives a restart too', async (t) => {
  const { home, start } = bench(t)
  const first = await start(seed())
  const { agents, emit, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  await tool('message_bot', { to: 'Tester', message: 'review my work' }, 'b')
  turns.end('b', 'handed it on')
  turns.take('c')
  await tool('message_bot', { to: 'Editor', message: 'proofread it' }, 'c')
  turns.end('c', 'handed it on')
  turns.take('d')
  turns.end('d', LONG)
  await settled(() => callsOf(agents, 'c').length === 2)
  const fromEditor = callsOf(agents, 'c')[1][1]
  const works = await worksIn(first)
  const [testerId, tester] = Object.entries(works).find(([, work]) => work.to === 'c')
  assert.equal(tester.results.length, 1)
  assert.equal(tester.results[0].length, LONG.length)
  assert.deepEqual(keptIn(home), [`${tester.results[0].id}.txt`])

  // The host restarts before the Tester answers.
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('c', fromEditor)
  again.end('c', 'the review is done')
  await settled(() => callsOf(second.agents, 'b').length === 1)
  const toWriter = callsOf(second.agents, 'b')[0][1]
  assert.ok(textOf(toWriter.content).includes(LONG), 'the result inside the result goes up')
  // The old copy goes only after the replacement state has been saved.
  await settled(() => keptIn(home).length === 1 && keptIn(home)[0] === `${testerId}.txt`)
  assert.deepEqual(keptIn(home), [`${testerId}.txt`])

  // The Writer picks that up and answers the Chief.
  const last = turnTaker(second.agents, second.emit)
  last.open('b', toWriter)
  last.end('b', 'all done')
  await settled(() => callsOf(second.agents, 'a').length === 1)
  const toChief = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(toChief.includes(LONG), 'the result inside the result is still there')
  assert.ok(toChief.includes('the review is done'))
  await settled(() => keptIn(home).length === 0)
  assert.deepEqual(keptIn(home), [])
})

test('a result whose file is gone is reported, not passed on as if it were whole', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start }, LONG)
  rmSync(join(home, 'handoff-results'), { recursive: true, force: true })
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1)
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(answer.includes(LONG.slice(0, 2000)))
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

const strictSeed = () => ({ ...seed(), version: 4, stateActivations: ['w1-registry-pin-v1'] })

const readWorks = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).works
const awaitRecovery = async host => {
  host.releaseRecovery()
  const timeout = new AbortController()
  try {
    const result = await Promise.race([
      host.rt.resumesDone,
      delay(15_000, undefined, { signal: timeout.signal }).then(() => {
        throw new Error('The startup recovery pass did not finish')
      }),
    ])
    assert.equal(result.failed, undefined)
  } finally {
    timeout.abort()
  }
}
const recoveredReply = async (host, from = 'c') => {
  await awaitRecovery(host)
  const replies = callsOf(host.agents, 'b').map(([, message]) => message).filter(message =>
    message.source?.role === 'reply' && message.source.senderSessionId === from)
  assert.equal(replies.length, 1)
  return replies[0]
}

for (const missing of [false, true]) {
  test(`a strict handoff survives immediate stop with its result file ${missing ? 'missing' : 'intact'}`, async (t) => {
    const { home, start } = bench(t)
    const { first, result } = await handedOn({ start }, LONG, strictSeed())
    const readState = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    const checkSaved = () => {
      const saved = readState()
      assert.equal(saved.version, 4)
      assert.deepEqual(saved.stateActivations, ['w1-positions-v1', 'w1-registry-pin-v1'])
      const [work] = Object.values(saved.works)
      assert.equal(work.results.length, 1)
      assert.equal(work.results[0].text, LONG.slice(0, 2000))
      assert.equal(work.results[0].length, LONG.length)
      return work.results[0].file
    }
    const file = checkSaved()
    assert.equal(readFileSync(join(home, 'handoff-results', file), 'utf8'), LONG)
    if (missing) rmSync(join(home, 'handoff-results', file))
    await first.stop()
    assert.equal(checkSaved(), file)

    const reopened = await start()
    const turns = turnTaker(reopened.agents, reopened.emit)
    turns.open('b', result)
    turns.end('b', 'fixed both')
    await settled(() => callsOf(reopened.agents, 'a').length === 1)
    const answer = textOf(callsOf(reopened.agents, 'a')[0][1].content)
    assert.ok(answer.includes(LONG.slice(0, 2000)))
    assert.equal(answer.includes(LONG), !missing)
    assert.equal(answer.includes('[cut; 5000 characters in all, the rest was not kept]'), missing)
  })
}

test('strict handoff cannot publish through lock loss overlapping stop', async (t) => {
  const { home, start } = bench(t)
  const { first, turns } = await prepareHandoff(start, strictSeed())
  await worksIn(first)
  const statePath = join(home, 'state.json')
  const before = readFileSync(statePath, 'utf8')
  turns.end('c', LONG)
  const lockPath = join(home, 'state.lock')
  const foreign = JSON.stringify({ pid: 1, host: `${hostname()}-other`, token: 'foreign', since: Date.now() })
  writeFileSync(lockPath, foreign)
  await first.stop()
  assert.equal(callsOf(first.agents, 'b').length, 1)
  assert.equal(readFileSync(statePath, 'utf8'), before)
  assert.equal(readFileSync(lockPath, 'utf8'), foreign)
  const child = Object.entries(JSON.parse(before).works).find(([, work]) => work.to === 'c')[0]
  // The test owns the simulated foreign writer and releases its lock.
  rmSync(lockPath)
  const reopened = await start()
  assert.equal((await reopened.call('abandon-work', { id: child })).ok, true)
  await settled(() => callsOf(reopened.agents, 'b').length === 1)
  assert.match(textOf(callsOf(reopened.agents, 'b')[0][1].content), /gave up waiting/)
  assert.equal((await worksIn(reopened))[child], undefined)
})

for (const version of [1, 4]) {
  test(`format ${version} restart recovers a handoff after its directory sync failed`, {
    skip: process.platform === 'win32',
  }, async (t) => {
    const { home, start, startRecovering } = bench(t)
    const { first, turns } = await prepareHandoff(start, version === 1 ? seed() : strictSeed())
    await worksIn(first)
    const open = fsp.open
    let faults = 0
    const spy = t.mock.method(fsp, 'open', (path, ...args) => {
      const disk = path === home && JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      if (disk && Object.values(disk.works).some(work => work.results.length > 0)) {
        faults += 1
        throw new Error('injected directory sync failure after state rename')
      }
      return open(path, ...args)
    })
    syncBuiltinESMExports()
    try {
      turns.end('c', LONG)
      await settled(() => faults > 0)
      assert.equal(faults, 1)
      await settled(() => !first.rt.holdsLock())
      assert.equal(first.rt.holdsLock(), false)
      await first.stop()
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(callsOf(first.agents, 'b').length, 1)
    const notesPath = join(home, 'inflight.json')
    const notes = JSON.parse(readFileSync(notesPath, 'utf8'))
    assert.equal(notes.queued.b.filter(item => item.args.handoffReply === true).length, 1)
    const [parent] = Object.values(readWorks(home))
    const [result] = parent.results
    assert.ok(parent.open.includes(result.id))
    const reopened = await startRecovering()
    const reply = await recoveredReply(reopened)
    assert.equal(reply.source.exchangeId, result.reply.exchangeId)
    assert.ok(textOf(reply.content).includes(LONG))

    // The recipient's durable log can be ahead of the team's acknowledgement.
    await reopened.stop()
    const acknowledged = await startRecovering(undefined, { b: [{ seq: 1, type: 'user/message', data: reply }] })
    await awaitRecovery(acknowledged)
    assert.equal(callsOf(acknowledged.agents, 'b').length, 0)
    const [after] = Object.values(await worksIn(acknowledged))
    assert.deepEqual(after.open, [])
  })
}

function stateTempWrites(t, home, hook) {
  const write = fsp.writeFile
  const spy = t.mock.method(fsp, 'writeFile', (path, bytes, ...args) => {
    if (typeof path === 'string' && path.startsWith(join(home, 'state.json.')) && typeof bytes === 'string') {
      const works = JSON.parse(bytes).works
      if (Object.values(works ?? {}).some(work => work.results?.length > 0)) return hook(() => write(path, bytes, ...args), works)
    }
    return write(path, bytes, ...args)
  })
  syncBuiltinESMExports()
  const restore = () => { spy.mock.restore(); syncBuiltinESMExports() }
  t.after(restore)
  return restore
}

for (const version of [1, 4]) {
  const team = version === 1 ? seed : strictSeed
  test(`format ${version} recovers a handed-on result that a later prefs save publishes`, async t => {
    const { home, start, startRecovering } = bench(t)
    const { first, turns } = await prepareHandoff(start, team())
    await worksIn(first)
    let failures = 0
    const restore = stateTempWrites(t, home, () => {
      failures++
      throw Object.assign(new Error('injected state temp failure'), { code: 'ENOSPC' })
    })
    turns.end('c', LONG)
    await settled(() => failures >= 2)
    assert.equal(failures, 2)
    restore()
    assert.equal(callsOf(first.agents, 'b').length, 1)
    const works = await worksIn(first)
    const [parent] = Object.values(works)
    const [result] = parent.results
    assert.ok(parent.open.includes(result.id))
    assert.ok(result.reply?.exchangeId)
    await first.stop()

    // Exercise the fallback for a home whose inflight note and result file are unavailable.
    rmSync(join(home, 'inflight.json'), { force: true })
    rmSync(join(home, 'handoff-results', result.file))
    const reopened = await startRecovering()
    const reply = await recoveredReply(reopened)
    assert.equal(reply.source.exchangeId, result.reply.exchangeId)
    assert.match(textOf(reply.content), /the rest was not kept/)
    const next = turnTaker(reopened.agents, reopened.emit)
    next.open('b', reply)
    next.end('b', 'fixed both')
    await settled(() => callsOf(reopened.agents, 'a').length === 1)
    assert.match(textOf(callsOf(reopened.agents, 'a')[0][1].content), /the rest was not kept/)
  })

  test(`format ${version} retries a transient save while two sibling replies are queued`, async t => {
    const { home, start } = bench(t)
    const { first, turns } = await prepareHandoff(start, team(), { sibling: true })
    await worksIn(first)
    let failures = 0
    stateTempWrites(t, home, write => {
      if (failures === 0) {
        failures++
        throw Object.assign(new Error('injected state temp failure'), { code: 'ENOSPC' })
      }
      return write()
    })
    turns.end('c', LONG)
    turns.end('d', 'editor result')
    await settled(() => callsOf(first.agents, 'b').length >= 3)
    assert.equal(failures, 1)
    const replies = callsOf(first.agents, 'b').slice(1)
    assert.deepEqual(replies.map(([, message]) => message.source.senderSessionId).sort(), ['c', 'd'])
    assert.deepEqual(replies.map(([method]) => method), ['inject', 'followup'])
    const [parent] = Object.values(readWorks(home))
    assert.equal(parent.results.length, 2)
    assert.equal(parent.open.length, 2)
  })

  test(`format ${version} recovers a handoff stopped at the state temp write`, async t => {
    const { home, start, startRecovering } = bench(t)
    const { first, turns } = await prepareHandoff(start, team())
    const works = await worksIn(first)
    const child = Object.entries(works).find(([, work]) => work.to === 'c')[0]
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(() => release.resolve())
    const restore = stateTempWrites(t, home, async write => {
      entered.resolve()
      await release.promise
      return write()
    })
    turns.end('c', LONG)
    await entered.promise
    const stopped = first.stop()
    release.resolve()
    await stopped
    restore()
    assert.equal(callsOf(first.agents, 'b').length, 1)
    const reopened = await startRecovering()
    const reply = await recoveredReply(reopened)
    assert.ok(textOf(reply.content).includes(LONG))
    assert.equal(readWorks(home)[child], undefined)
  })
}

test('the give-up route releases an older orphaned result and retains it', async t => {
  const { home, start } = bench(t)
  const team = strictSeed()
  team.works = { parent: { from: 'a', to: 'b', open: ['child'], results: [{ id: 'child', name: 'Tester', text: 'kept result' }] } }
  const reopened = await start(team)
  assert.equal((await reopened.call('abandon-work', { id: 'child' })).ok, true)
  await settled(() => callsOf(reopened.agents, 'b').length === 1)
  const reply = callsOf(reopened.agents, 'b')[0][1]
  assert.equal(reply.source.senderName, 'Tester')
  const parent = readWorks(home).parent
  assert.deepEqual(parent.open, [])
  assert.equal(parent.results[0].text, 'kept result')
})

for (const version of [1, 4]) {
  for (const failures of [1, 2]) test(`format ${version} give-up reports its durable outcome after ${failures} write refusal(s)`, async t => {
    const { home, start } = bench(t)
    const team = version === 1 ? seed() : strictSeed()
    team.works = {
      parent: { from: 'a', to: 'b', open: ['child', 'sibling'], results: [{ id: 'child', name: 'Tester', text: 'kept result' }] },
      sibling: { from: 'b', to: 'd', parent: 'parent', open: [], results: [] },
    }
    const host = await start(team)
    let refused = 0
    const restore = stateTempWrites(t, home, (write, works) => {
      if (works.parent.open.includes('child') || refused >= failures) return write()
      refused++
      throw Object.assign(new Error('injected give-up write refusal'), { code: 'ENOSPC' })
    })
    const attempt = await host.call('abandon-work', { id: 'child' })
    assert.equal(refused, failures)
    assert.equal(attempt.ok, failures === 1)
    if (failures === 2) assert.match(JSON.stringify(attempt), /could not be confirmed/)
    restore()
    const turns = turnTaker(host.agents, host.emit)
    turns.open('d', { content: textBlock('review this'), source: {
      kind: SOURCE_KIND, role: 'request', exchangeId: 'sibling', senderSessionId: 'b', senderName: 'Writer',
    } })
    turns.end('d', 'sibling result')
    await settled(() => callsOf(host.agents, 'b').some(([, message]) => message.source?.replyTo === 'sibling'))
    const { parent } = await worksIn(host)
    assert.equal(parent.open.includes('child'), failures === 2)
    assert.equal(parent.results[0].abandonedDelivery === true, failures === 1)
    assert.equal(parent.results.find(result => result.id === 'sibling').text, 'sibling result')
    if (failures === 2) {
      assert.equal((await host.call('abandon-work', { id: 'child' })).ok, true)
      await settled(() => callsOf(host.agents, 'b').some(([, message]) => message.source?.replyTo === 'child'))
    }
    const notices = callsOf(host.agents, 'b').filter(([, message]) => message.source?.replyTo === 'child')
    assert.equal(notices.length, 1)
    assert.match(textOf(notices[0][1].content), /kept result/)
  })
}

test('startup settles a stopped handoff note into its recipient group session', async t => {
  const { home, startRecovering } = bench(t)
  const team = strictSeed()
  team.rooms.r = { id: 'r', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'b', named: true,
    sessions: { b: 'gb' }, log: [], seq: 0, seen: {} }
  team.works = {
    parent: { from: 'a', to: 'b', open: ['child'], results: [], at: 1 },
    child: { from: 'b', to: 'c', fromRoom: 'r', parent: 'parent', open: [], results: [], at: 2 },
  }
  const args = { fromId: 'c', toId: 'b', sessionId: 'gb', text: 'group result', role: 'reply', exchangeId: 'reply',
    work: 'parent', replyTo: 'child', handoffReply: true, handoffAt: 2, handoffText: 'group result', handoffRoomId: 'r' }
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({ turns: {}, queued: { gb: [{ args, at: 3 }] } }))
  const host = await startRecovering(team)
  await awaitRecovery(host)
  assert.equal(callsOf(host.agents, 'b').length, 0)
  const [[, reply]] = callsOf(host.agents, 'gb')
  assert.equal(reply.source.exchangeId, 'reply')
  assert.equal(reply.source.senderSessionId, 'c')
  assert.match(textOf(reply.content), /group result/)
  assert.equal(readWorks(home).child, undefined)
})

test('startup keeps the saved review receipt and recorded binding on a handoff reply', async t => {
  const { home, startRecovering } = bench(t)
  const team = strictSeed()
  team.works = {
    parent: { from: 'a', to: 'b', open: ['child'], results: [], at: 1 },
    child: { from: 'b', to: 'c', parent: 'parent', open: [], results: [], at: 2 },
  }
  const reviewReply = { requestAt: 1, workAt: 2, request: 'plan', receipt: 'receipt' }
  const args = { fromId: 'c', toId: 'b', text: 'review result', role: 'reply', exchangeId: 'reply',
    work: 'parent', replyTo: 'child', handoffReply: true, handoffAt: 2, handoffText: 'review result',
    reviewReceipt: 'receipt', reviewReply }
  writeFileSync(join(home, 'inflight.json'), JSON.stringify({ turns: {}, queued: { b: [{ args, at: 3 }] } }))
  const host = await startRecovering(team)
  const reply = await recoveredReply(host)
  assert.equal(reply.source.reviewReceipt, 'receipt')
  assert.deepEqual(host.rt.unreadReviewReplies('b')[0]?.reviewReply, reviewReply)
  assert.equal(readWorks(home).parent.results[0].reply.reviewReceipt, 'receipt')
})

for (const version of [1, 4]) {
  const team = version === 1 ? seed : strictSeed
  test(`format ${version} retries a transient reply-note write and delivers the answer once`, async t => {
    const { home, start } = bench(t)
    const { first, turns } = await prepareHandoff(start, team())
    const write = fsp.writeFile
    let failures = 0
    const spy = t.mock.method(fsp, 'writeFile', (path, bytes, ...args) => {
      if (failures === 0 && typeof path === 'string' && path.startsWith(join(home, '.inflight-'))
        && typeof bytes === 'string' && bytes.includes(LONG)) {
        failures++
        throw Object.assign(new Error('injected reply-note ENOSPC'), { code: 'ENOSPC' })
      }
      return write(path, bytes, ...args)
    })
    syncBuiltinESMExports()
    t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })
    turns.end('c', LONG)
    await settled(() => callsOf(first.agents, 'b').length >= 2)
    assert.equal(failures, 1)
    const replies = callsOf(first.agents, 'b').slice(1)
    assert.equal(replies.length, 1)
    assert.ok(textOf(replies[0][1].content).includes(LONG))
    const notes = JSON.parse(readFileSync(join(home, 'inflight.json'), 'utf8'))
    assert.ok(notes.queued.b.some(({ args }) => args.exchangeId === replies[0][1].source.exchangeId))
  })

  test(`format ${version} retains an accepted inbox reply on plugin reload without another send`, async t => {
    const { start, startRecovering } = bench(t)
    const { first, result } = await handedOn({ start }, LONG, team())
    assert.match(first.rt.statusOf('b'), /whose results came back/)
    assert.equal((await first.call('abandon-work', { id: result.source.replyTo })).ok, false)
    assert.equal(callsOf(first.agents, 'b').length, 2)
    await first.stop()
    const reopened = await startRecovering()
    reopened.agentOf('b').inbox.nextTurn.push(result)
    await awaitRecovery(reopened)
    assert.match(reopened.rt.statusOf('b'), /whose results came back/)
    assert.deepEqual(reopened.rt.waitingView(), {})
    assert.equal((await reopened.call('abandon-work', { id: result.source.replyTo })).ok, false)
    assert.equal(callsOf(reopened.agents, 'b').length, 0)
    assert.deepEqual(reopened.agentOf('b').inbox.nextTurn, [result])
  })
}

test('a persistently refused reply-note write recovers from the confirmed team snapshot', async t => {
  const { home, start, startRecovering } = bench(t)
  const { first, turns } = await prepareHandoff(start, strictSeed())
  const write = fsp.writeFile
  let faults = 0
  const spy = t.mock.method(fsp, 'writeFile', (path, bytes, ...args) => {
    if (typeof path === 'string' && path.startsWith(join(home, '.inflight-'))
      && typeof bytes === 'string' && bytes.includes(LONG)) {
      faults++
      throw Object.assign(new Error('fixture reply note refused'), { code: 'ENOSPC' })
    }
    return write(path, bytes, ...args)
  })
  syncBuiltinESMExports()
  try {
    turns.end('c', LONG)
    await settled(() => callsOf(first.agents, 'b').length === 2)
    assert.ok(faults >= 2)
    const [[, reply]] = callsOf(first.agents, 'b').slice(1)
    const [result] = Object.values(readWorks(home)).flatMap(work => work.results)
    assert.equal(result.text, LONG)
    assert.equal(reply.source.exchangeId, result.reply.exchangeId)
    assert.ok(!readFileSync(join(home, 'inflight.json'), 'utf8').includes(result.reply.exchangeId))
    await first.stop()
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
  }
  const reopened = await startRecovering()
  const replay = await recoveredReply(reopened)
  assert.ok(textOf(replay.content).includes(LONG))
  assert.equal(replay.source.exchangeId, Object.values(readWorks(home))[0].results[0].reply.exchangeId)
})

for (const allowsState of [true, false]) {
  test(`during a sidecar hold, ${allowsState ? 'the authorized team snapshot recovers the handoff' : 'a refused team write cannot confirm delivery'}`, async t => {
    const { home, start, startRecovering } = bench(t)
    const { first, turns } = await prepareHandoff(start, strictSeed())
    const { profileDir, store, env } = supervisorFixture(t)
    first.ctx.provided.set('profileContext', { dir: profileDir })
    const bootId = 'unchanged-host'
    const runId = 'held-handoff'
    const announce = id => writeFixture(join(store, 'supervisor.json'), { version: 1, bootId, runId: id })
    const phase = (phase, reason) => writeFixture(join(store, 'state.json'), {
      version: 1, bootId, runId, phase, reason, from: '3.178.19', to: '3.178.20', sequence: 12, requestId: 'owner-request',
      startedBy: 'owner-route', startedAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    })
    await first.rt.flushUpdateNotes()
    const notesPath = join(home, 'inflight.json')
    const priorNotes = readFileSync(notesPath)
    const ledgerPath = join(home, 'ledger', 'pair-b-c.jsonl')
    const priorLedger = readFileSync(ledgerPath)
    announce(runId)
    phase('health', null)
    const proofEnv = { ...env, AUTOMAGIK_BOTS_HOME: home, AUTOMAGIK_SUPERVISOR_BOOT: bootId,
      AUTOMAGIK_SUPERVISOR_VERSION: '3.178.20', AUTOMAGIK_SUPERVISOR_RUN: runId }
    first.rt.stateWriteProof = stateWriteProof(first.rt, proofEnv)
    const heldVerdict = readSelfUpdate({ profileDir, bootId })
    assert.equal(heldVerdict.run?.phase, 'health', JSON.stringify(heldVerdict))
    assert.equal(first.rt.stateWriteProof(), 'held')
    assert.equal(first.rt.sidecarWritable({ legacy: true }), false)

    // Keep the first host's recipient unavailable until it has stopped.
    const release = Promise.withResolvers()
    let attemptedDelivery = false
    t.after(() => release.resolve())
    const resolveAgent = first.ctx.sessionController.resolveAgent
    first.ctx.sessionController.resolveAgent = async id => {
      if (id === 'b') {
        attemptedDelivery = true
        await release.promise
      }
      return resolveAgent(id)
    }
    let refused = 0
    const restore = allowsState ? undefined : stateTempWrites(t, home, () => {
      refused++
      throw Object.assign(new Error('fixture state write refused'), { code: 'ENOSPC' })
    })
    turns.end('c', LONG)
    await settled(() => allowsState ? attemptedDelivery : refused >= 2)
    const result = Object.values(readWorks(home)).flatMap(work => work.results)[0]
    if (allowsState) {
      assert.equal(attemptedDelivery, true)
      assert.equal(result?.text, LONG)
      assert.equal(result.file, undefined)
    } else {
      assert.ok(refused >= 2)
      assert.equal(attemptedDelivery, false)
      assert.equal(result, undefined)
      assert.ok(Object.values(readWorks(home)).some(work => work.to === 'c'))
    }
    assert.deepEqual(keptIn(home), [])
    assert.deepEqual(readFileSync(notesPath), priorNotes)
    assert.deepEqual(readFileSync(ledgerPath), priorLedger)
    assert.equal(callsOf(first.agents, 'b').length, 1)
    await first.stop()
    release.resolve()
    restore?.()

    phase('healthy', 'health-check-finished')
    writeFixture(join(store, 'current.json'), { version: 1, live: { version: '3.178.20', sequence: 12 }, kept: null, lastSequence: 12 })
    const verdict = readSelfUpdate({ profileDir, bootId })
    assert.equal(verdict.problem, null)
    assert.equal(verdict.run?.phase, 'healthy')
    assert.equal(verdict.current?.live?.sequence, 12)
    assert.equal(first.rt.statePath, join(home, 'state.json'))
    assert.equal(first.rt.stateWriteProof(), 'steady')
    const reopened = await startRecovering()
    reopened.ctx.provided.set('profileContext', { dir: profileDir })
    reopened.rt.stateWriteProof = stateWriteProof(reopened.rt, proofEnv)
    assert.equal(reopened.rt.stateWriteProof(), 'steady')
    if (!allowsState) {
      await awaitRecovery(reopened)
      assert.equal(callsOf(reopened.agents, 'b').length, 0)
      return
    }
    const reply = await recoveredReply(reopened)
    assert.equal(reply.source.exchangeId, result.reply.exchangeId)
    assert.ok(textOf(reply.content).includes(LONG))
    await reopened.stop()
    const acknowledged = await startRecovering(undefined, { b: [{ seq: 1, type: 'user/message', data: reply }] })
    await awaitRecovery(acknowledged)
    assert.equal(callsOf(acknowledged.agents, 'b').length, 0)
  })
}

test('a confirmed held handoff binds the reviewer verdict without updating the ledger', async t => {
  const { home, start } = bench(t)
  const { first, turns } = await prepareHandoff(start, strictSeed())
  first.rt.designatedReplyRequest = () => ({})
  const unread = new Map()
  function remember(id, entry) {
    unread.set(id, entry)
    return () => { if (unread.get(id) === entry) unread.delete(id) }
  }
  first.rt.reviewVerdict = (_from, _to, _room, _text, _at, reply) => Object.assign(
    id => remember(id, { receipt: reply.reviewReceipt }),
    { begin: id => remember(id, { pending: true }) },
  )
  const ledger = join(home, 'ledger', 'pair-b-c.jsonl')
  const before = readFileSync(ledger)
  first.rt.stateWriteProof = () => 'held'
  assert.equal(first.rt.sidecarWritable({ legacy: true }), false)
  turns.end('c', LONG)
  await settled(() => callsOf(first.agents, 'b').length === 2)
  const { source } = callsOf(first.agents, 'b')[1][1]
  assert.ok(source.reviewReceipt)
  assert.deepEqual([...unread], [[source.exchangeId, { receipt: source.reviewReceipt }]])
  assert.deepEqual(readFileSync(ledger), before)
  await first.stop()
})

test('a failed-delivery notice keeps the original review exchange, receipt and recorded binding', async t => {
  const { home, start, startRecovering } = bench(t)
  const { first, turns } = await prepareHandoff(start, strictSeed())
  first.rt.designatedReplyRequest = () => ({})
  let original
  let binding
  let released = 0
  first.rt.reviewVerdict = (_from, _to, _room, _text, workAt, reply) => {
    original = reply
    binding = { requestAt: 1, workAt, request: 'fixture-plan', receipt: reply.reviewReceipt }
    return id => {
      first.rt.noteReviewReply(id, binding)
      return () => { released++; first.rt.forgetDelivery(id) }
    }
  }
  const resolveAgent = first.ctx.sessionController.resolveAgent
  let refuses = true
  first.ctx.sessionController.resolveAgent = async id => {
    if (id === 'b' && refuses) {
      refuses = false
      throw new Error('fixture recipient unavailable')
    }
    return resolveAgent(id)
  }
  turns.end('c', LONG)
  await settled(() => callsOf(first.agents, 'b').length >= 2)
  const replies = callsOf(first.agents, 'b').slice(1)
  assert.equal(replies.length, 1)
  const [, notice] = replies[0]
  assert.match(textOf(notice.content), /could not send its reply/)
  assert.ok(textOf(notice.content).includes(LONG))
  assert.equal(notice.source.exchangeId, original.exchangeId)
  assert.equal(notice.source.reviewReceipt, original.reviewReceipt)
  assert.equal(released, 0)
  const notes = JSON.parse(readFileSync(join(home, 'inflight.json'), 'utf8'))
  const [saved] = notes.queued.b.filter(({ args }) => args.exchangeId === original.exchangeId)
  assert.deepEqual(saved.args.reviewReply, binding)

  await first.stop()
  // The state fallback must retain the same identity even without the note.
  rmSync(join(home, 'inflight.json'))
  const reopened = await startRecovering()
  const replay = await recoveredReply(reopened)
  assert.match(textOf(replay.content), /could not send its reply/)
  assert.equal(replay.source.exchangeId, original.exchangeId)
  assert.equal(replay.source.reviewReceipt, original.reviewReceipt)
  assert.deepEqual(reopened.rt.unreadReviewReplies('b')[0]?.reviewReply, binding)
})

test('handoff restart retains encrypted format 5 and its usable credential', async t => {
  const { home, start, startRecovering } = bench(t)
  const key = randomBytes(32)
  t.after(() => key.fill(0))
  const iv = randomBytes(12)
  const value = JSON.stringify(['synthetic-test-credential9'])
  const aad = Buffer.from(JSON.stringify(['v1', 'service', 'env', 'TOKEN', [null]]))
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const envelope = {
    enc: 'v1', kid: createHash('sha256').update(key).digest('hex').slice(0, 16), parts: [null],
    iv: iv.toString('base64'), data: Buffer.concat([cipher.update(value), cipher.final()]).toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  }
  writeFileSync(join(home, 'connector-key'), key, { mode: 0o600 })
  const team = { ...strictSeed(), version: 5,
    connectors: { service: { custom: { command: 'fixture-never-exec', env: { TOKEN: envelope } } } } }
  const { first } = await handedOn({ start }, LONG, team)
  await first.stop()
  const reopened = await startRecovering()
  assert.ok(textOf((await recoveredReply(reopened)).content).includes(LONG))
  await worksIn(reopened)
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.version, 5)
  const output = saved.connectors.service.custom.env.TOKEN
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(output.iv, 'base64'))
  decipher.setAAD(aad)
  decipher.setAuthTag(Buffer.from(output.tag, 'base64'))
  assert.ok(Buffer.concat([decipher.update(Buffer.from(output.data, 'base64')), decipher.final()]).equals(Buffer.from(value)))
})

test('a result file that was cut short is reported as well', async (t) => {
  const { home, start } = bench(t)
  const { first, result } = await handedOn({ start }, LONG)
  const works = await worksIn(first)
  const [work] = Object.values(works)
  writeFileSync(join(home, 'handoff-results', `${work.results[0].id}.txt`), LONG.slice(0, 100), 'utf8')
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1)
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('a result that could not be written is not claimed, and is reported after a restart', async (t) => {
  const { home, start } = bench(t)
  // A file where the folder of the results should be: the write cannot succeed.
  writeFileSync(join(home, 'handoff-results'), 'not a folder', 'utf8')
  const { first, result } = await handedOn({ start }, LONG)
  const works = await worksIn(first)
  const [work] = Object.values(works)
  assert.equal(work.results[0].length, LONG.length)
  assert.equal(work.results[0].file, undefined)
  await first.stop()
  const second = await start()
  const again = turnTaker(second.agents, second.emit)
  again.open('b', result)
  again.end('b', 'fixed both')
  await settled(() => callsOf(second.agents, 'a').length === 1)
  const answer = textOf(callsOf(second.agents, 'a')[0][1].content)
  assert.ok(!answer.includes(LONG))
  assert.match(answer, /\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('closing or dropping work retains result files until its state save succeeds', async (t) => {
  const { home } = bench(t)
  const rt = { home, state: { works: {} }, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => true }
  installHandoffs(rt)
  rt.openWork('parent', { from: 'a', to: 'b' })
  rt.openWork('child', { from: 'b', to: 'c', parent: 'parent' })
  rt.closeWork('child', 'Tester', LONG)
  await delay(0)
  const saved = JSON.parse(JSON.stringify(rt.state))
  writeFileSync(join(home, 'state.json'), JSON.stringify(saved))
  assert.deepEqual(keptIn(home), ['child.txt'])
  let rejectSave
  rt.save = () => new Promise((resolve, reject) => { rejectSave = reject })
  rt.closeWork('parent', 'Writer', LONG)
  assert.deepEqual(keptIn(home), ['child.txt'])
  rejectSave(new Error('disk full'))
  await delay(0)
  assert.deepEqual(keptIn(home), ['child.txt'])
  const restarted = { ...rt, state: saved, save: async () => {} }
  installHandoffs(restarted)
  assert.ok(restarted.answerText('parent', 'done', 'Writer').includes(LONG))
  let finishSave
  restarted.save = () => new Promise(resolve => { finishSave = resolve })
  restarted.dropWork('parent')
  assert.deepEqual(keptIn(home), ['child.txt'])
  writeFileSync(join(home, 'state.json'), JSON.stringify(restarted.state))
  finishSave(true)
  await delay(0)
  assert.deepEqual(keptIn(home), [])
})

test('a save that resolves without writing during shutdown keeps the durable result', async (t) => {
  const { home } = bench(t)
  const rt = { home, state: { works: {} }, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
  installHandoffs(rt)
  rt.openWork('parent', { from: 'a', to: 'b' })
  rt.openWork('child', { from: 'b', to: 'c', parent: 'parent' })
  rt.closeWork('child', 'Tester', LONG)
  await delay(0)
  const saved = JSON.parse(JSON.stringify(rt.state))
  writeFileSync(join(home, 'state.json'), JSON.stringify(saved))
  rt.closeWork('parent', 'Writer', LONG)
  await delay(0)
  assert.deepEqual(keptIn(home), ['child.txt'])
  const restarted = { ...rt, state: saved }
  installHandoffs(restarted)
  assert.ok(restarted.answerText('parent', 'done', 'Writer').includes(LONG))
})

test('a team saved before the result was kept whole still answers, and says what is missing', async (t) => {
  const { start } = bench(t)
  const old = seed()
  old.works = { w1: { from: 'a', to: 'b', open: [], results: [{ id: 'w2', name: 'Tester', text: 'x'.repeat(2000), length: 5000 }], at: Date.now() } }
  const first = await start(old)
  const turns = turnTaker(first.agents, first.emit)
  turns.open('b', {
    content: textBlock('[Reply from Tester]\nthe review'),
    source: { kind: SOURCE_KIND, role: 'reply', exchangeId: 'x9', senderSessionId: 'c', senderName: 'Tester', work: 'w1', replyTo: 'w2' },
  })
  turns.end('b', 'fixed both')
  await settled(() => callsOf(first.agents, 'a').length === 1)
  const answer = textOf(callsOf(first.agents, 'a')[0][1].content)
  assert.match(answer, /Tester:\nx{2000}\n\[cut; 5000 characters in all, the rest was not kept\]/)
})

test('a subagent a Bot delegated to hands its result into the work the turn answered', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  // Writer delegates part of the work to a subagent instead of another Bot.
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The answer waits while the sub-work is out, like a handed-on request.
  const works = await worksIn(first)
  assert.equal(callsOf(agents, 'a').length, 0)
  const [work] = Object.values(works).filter(entry => entry.to === 'b')
  assert.deepEqual(work.open, ['r1'])
  // The child settles; its closing message is the sub-work's result. DSH opens
  // the turn first, then records the notice that filled its inbox.
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('reviewed: three findings') })
  assert.match(first.rt.statusOf('b'), /whose results came back/)
  assert.deepEqual(first.rt.waitingView(), {})
  assert.equal((await first.call('abandon-work', { id: 'r1' })).ok, false)
  assert.equal(callsOf(agents, 'b').length, 1)
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nreviewed: three findings'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit('b', 'assistant/message', assistantText('all reviewed'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1)
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('all reviewed'), `own reply goes up: ${answer}`)
  assert.ok(answer.includes('subagent deep review'), `result is named: ${answer}`)
  assert.ok(answer.includes('reviewed: three findings'), `result text goes up: ${answer}`)
  const after = await worksIn(first)
  assert.equal(Object.keys(after).length, 0)
})

// The user can give up the wait for a subagent run. When the run ends afterwards, its
// closing text still reaches the Bot that waited, marked late, and settles nothing a
// second time.
test('a subagent that ends after its wait was given up still hands over its closing text', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool, call } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  const before = callsOf(agents, 'b').length
  const started = await worksIn(first)
  const [parentId] = Object.entries(started).find(([, work]) => work.to === 'b')
  assert.deepEqual(started[parentId].open, ['r1'])

  // The user gives up the wait for the run.
  assert.equal((await call('abandon-work', { id: 'r1' })).ok, true)
  await settled(() => callsOf(agents, 'b').length === before + 1)
  assert.match(textOf(callsOf(agents, 'b').at(-1)[1].content), /^\[Waiting given up · subagent deep review did not hand back this work/)

  // The run finishes after that: its closing text arrives, marked late.
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('reviewed: three findings') })
  await settled(() => callsOf(agents, 'b').length === before + 2)
  const late = callsOf(agents, 'b').at(-1)[1]
  const body = textOf(late.content)
  assert.match(body, /^\[Reply from subagent deep review\]\n\[Late answer: the user had already given up waiting for this work/)
  assert.match(body, /reviewed: three findings/)
  assert.equal(late.source.work, undefined)
  // It settles nothing twice: the one given-up result stays, and no wait is back.
  const after = await worksIn(first)
  assert.equal(after.r1, undefined)
  assert.equal(after[parentId].results.length, 1)
  assert.equal(after[parentId].results[0].abandoned, true)
  assert.deepEqual(after.abandonedWorks ?? {}, {})
  assert.equal((await call('state', {})).value.work.waiting.b, undefined)
})

test('a subagent started on a turn that answers no work changes nothing', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { emit, emitScoped } = first
  const turns = turnTaker(first.agents, first.emit)
  turns.userTurn('b', 'summarize this')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'a summary', prompt: 'summarize' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  turns.end('b', 'done')
  const works = await worksIn(first)
  assert.deepEqual(works, {})
})

for (const stopReason of ['aborted', 'error']) test(`a subagent ending with ${stopReason} hands up its partial work and reason`, async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The child was stopped with partial output: the result says so, it does not
  // read like a finished answer.
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason, lastAssistantMessage: textBlock('two of three findings') })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 was stopped before it finished.'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 was stopped before it finished.', senderSessionId: 'sub1' } })
  emit('b', 'assistant/message', assistantText('the review was stopped'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1)
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes(`ended (${stopReason}) before it finished`), `the stop is in the result: ${answer}`)
  assert.ok(answer.includes('two of three findings'), `partial output stays: ${answer}`)
})

test('parallel delegations get each call\'s own description for its child', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'deep review', prompt: 'review the plan' }) })
  emit('b', 'tool/call', { callId: 'call2', name: 'subagent_fork', arguments: JSON.stringify({ description: 'draft summary', prompt: 'summarize the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r2', provider: 'spawn', id: 'sub2', local: true })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  // Publication order differs from call order, and one child even settles before
  // its call returns. Only the result's child id identifies the right description.
  emitScoped('b', 'subagent/end', { runId: 'r2', provider: 'spawn', id: 'sub2', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('a summary') })
  emitScoped('b', 'tools/result', { callId: 'call2', name: 'subagent_fork', arguments: { description: 'draft summary', prompt: 'summarize the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub2' } })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'deep review', prompt: 'review the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  emit('b', 'tool/result', { callId: 'call2', message: { callId: 'call2', content: textBlock('started subagent sub2'), isError: false } })
  turns.end('b', 'subagents are on it')
  const works = await worksIn(first)
  assert.equal(Object.values(works).find(work => work.child === 'sub1').name, 'subagent deep review')
  assert.equal(Object.values(works).find(work => work.to === 'b').results.find(result => result.child === 'sub2').name, 'subagent draft summary')
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub2 finished.\nIts closing message:\na summary'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub2 finished.', senderSessionId: 'sub2' } })
  emit('b', 'assistant/message', assistantText('summary back, review still out'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  const waiting = Object.values(await worksIn(first)).find(work => work.to === 'b')
  assert.ok(waiting.held, 'the completed turn is held until the outstanding subagent finishes')
  assert.equal(callsOf(agents, 'a').length, 0)
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('three findings') })
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nthree findings'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit('b', 'assistant/message', assistantText('all back'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1)
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('subagent draft summary:\na summary'), `first child's own name: ${answer}`)
  assert.ok(answer.includes('subagent deep review:\nthree findings'), `second child's own name: ${answer}`)
})

// A child that finished can be sent more to do: DSH starts a fresh run on the
// same child id, with a new runId. Each run's result is its own, so the first
// one's is not lost to the second's.
test('a continued subagent hands up each run\'s own result', async (t) => {
  const { start } = bench(t)
  const first = await start(seed())
  const { agents, emit, emitScoped, tool } = first
  const turns = turnTaker(agents, emit)
  turns.userTurn('a', 'have Writer do it')
  await tool('message_bot', { to: 'Writer', message: 'carry out the plan' }, 'a')
  turns.end('a', 'asked Writer')
  turns.take('b')
  emit('b', 'tool/call', { callId: 'call1', name: 'subagent', arguments: JSON.stringify({ description: 'checks', prompt: 'check the plan' }) })
  emitScoped('b', 'subagent/start', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true })
  emitScoped('b', 'tools/result', { callId: 'call1', name: 'subagent', arguments: { description: 'checks', prompt: 'check the plan' }, agent: agents.get('b') }, { isError: false, value: { kind: 'activation', subagentId: 'sub1' } })
  emit('b', 'tool/result', { callId: 'call1', message: { callId: 'call1', content: textBlock('started subagent sub1'), isError: false } })
  turns.end('b', 'subagent is on it')
  // The first run settles and the Bot reads its notice, then sends the same
  // child more work: DSH opens a second run on the same child id.
  emitScoped('b', 'subagent/end', { runId: 'r1', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('COST: 42') })
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nCOST: 42'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emitScoped('b', 'subagent/start', { runId: 'r2', provider: 'spawn', id: 'sub1', local: true })
  emit('b', 'assistant/message', assistantText('sent it the schedule too'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  // The answer still waits while the second run is out.
  const waiting = Object.values(await worksIn(first)).find(work => work.to === 'b')
  assert.ok(waiting.held, 'the completed turn is held until the outstanding subagent finishes')
  assert.equal(callsOf(agents, 'a').length, 0)
  emitScoped('b', 'subagent/end', { runId: 'r2', provider: 'spawn', id: 'sub1', local: true, stopReason: 'completed', lastAssistantMessage: textBlock('SCHEDULE: Monday') })
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: textBlock('Background subagent sub1 finished.\nIts closing message:\nSCHEDULE: Monday'), source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } })
  emit('b', 'assistant/message', assistantText('all back'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settled(() => callsOf(agents, 'a').length === 1)
  const answer = textOf(callsOf(agents, 'a')[0][1].content)
  assert.ok(answer.includes('COST: 42'), `the first run's result goes up: ${answer}`)
  assert.ok(answer.includes('SCHEDULE: Monday'), `the second run's result goes up: ${answer}`)
  assert.ok(answer.indexOf('COST: 42') < answer.indexOf('SCHEDULE: Monday'), `in run order: ${answer}`)
})

test('Bot status lists every approval with bounded detail and suppresses running lines', async () => {
  const { install } = await import('../src/host/handoffs.js')
  const rt = {
    home: '/tmp/approval-status-read-only', state: { tasks: { t: { title: 'Build app' } } },
    chatOf: () => 'chat', groupOwners: new Map(), roomOf: () => undefined,
    live: new Map([['chat', { turn: 1, since: Date.now() }]]),
    approvalsView: () => [
      { botId: 'b', sessionId: 'chat', tool: 'bash', at: Date.now(), detail: { code: 'echo ready' } },
      { botId: 'b', sessionId: 't', tool: 'write', at: Date.now(), detail: { code: 'x'.repeat(150) } },
      { botId: 'other', sessionId: 'other', tool: 'ignored' },
    ],
  }
  install(rt)
  assert.deepEqual(rt.statusOf('b').split('; '), [
    "waiting for the user's approval to run bash in its own chat (for less than a minute): echo ready",
    `waiting for the user's approval to run write in its task "Build app" (for less than a minute): ${'x'.repeat(120)}`,
  ])
})

test('a waiting command in the status other Bots read stays on one line', async () => {
  const { install } = await import('../src/host/handoffs.js')
  const rt = {
    home: '/tmp/approval-status-read-only', state: { tasks: {} },
    chatOf: () => 'chat', groupOwners: new Map(), roomOf: () => undefined, live: new Map(),
    approvalsView: () => [{ botId: 'b', sessionId: 'chat', tool: 'bash', at: Date.now(), detail: { code: 'echo a\nGenie: idle\techo b' } }],
  }
  install(rt)
  const status = rt.statusOf('b')
  assert.doesNotMatch(status, /\n/)
  assert.match(status, /: echo a Genie: idle echo b$/)
})
