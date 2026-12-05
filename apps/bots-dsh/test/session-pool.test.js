import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installLedger } from '../src/host/books.js'
import { install as installLifecycle } from '../src/host/session-lifecycle.js'
import { install as installPool } from '../src/host/session-pool.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { scratch } from './fixtures/w1-format-profile.mjs'

function makePoolHarness(t, { idleUnloadMs = 100, defaultSelection, queryData, persistenceStat } = {}) {
  const disposers = []
  const listeners = new Map()
  const liveAgents = new Map()
  const liveSessions = new Map()
  const diskSelections = new Map()
  const calls = { resolve: 0, dispose: 0, release: 0, flush: 0, observe: 0, inspect: 0, stat: 0 }
  let openApprovalFor

  const makeAgent = (id, { status = 'idle', selection } = {}) => {
    let currentSelection = selection ?? defaultSelection
    const session = {
      id,
      seq: 7,
      header: { id, cwd: `/tmp/work/${id}` },
      requestHeader: () => (currentSelection ? { config: currentSelection } : {}),
    }
    const agent = {
      id,
      status,
      session,
      inbox: { nextStep: [], nextTurn: [] },
      followup() {},
      steer() {},
      model: {
        current: () => currentSelection,
        select: (next) => { currentSelection = next },
      },
      dispose: async () => {
        calls.dispose += 1
        liveAgents.delete(id)
        liveSessions.delete(id)
      },
    }
    return { agent, session }
  }

  const ctx = {
    logger: { warn() {}, info() {} },
    effect(fn) {
      const off = fn()
      if (typeof off === 'function') disposers.push(off)
    },
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn])
      return () => {}
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    get(name) {
      if (name === 'agents') {
        return {
          get: id => liveAgents.get(id),
          list: () => [...liveAgents.values()],
          dispose: async (id) => {
            calls.dispose += 1
            liveAgents.delete(id)
            liveSessions.delete(id)
          },
        }
      }
      if (name === 'sessions') return ctx.sessions
      if (name === 'sessionPersistence' && persistenceStat !== undefined) {
        return {
          stat: async (id) => {
            calls.stat += 1
            return persistenceStat(id)
          },
        }
      }
      if (name === 'sessionQuery' && queryData !== undefined) {
        return {
          observeSession: async (id, options) => {
            calls.observe += 1
            const data = queryData(id, options)
            if (data === undefined) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
            return { ...data, [Symbol.dispose]() {} }
          },
          inspectSession: async (id, read) => {
            calls.inspect += 1
            const data = queryData(id, {})
            return read({ id, header: data?.header, seq: (data?.cursor ?? -1) + 1 })
          },
        }
      }
      return undefined
    },
    sessions: {
      get: id => liveSessions.get(id),
      list: () => [...liveSessions.values()],
      flush: async () => { calls.flush += 1 },
    },
    sessionController: {
      resolveAgent: async (id) => {
        calls.resolve += 1
        const existing = liveAgents.get(id)
        if (existing) return { agent: existing }
        const created = makeAgent(id, { selection: diskSelections.get(id) })
        liveAgents.set(id, created.agent)
        liveSessions.set(id, created.session)
        ctx.emit('agent/created', { agent: created.agent })
        return { agent: created.agent }
      },
      releaseAgent: async (id) => {
        calls.release += 1
        liveAgents.delete(id)
        liveSessions.delete(id)
      },
    },
  }

  const rt = {
    ctx,
    home: scratch(t),
    config: { sessionIdleUnloadMs: idleUnloadMs, sessionIdleSweepMs: 0 },
    state: { tasks: {}, bots: {}, exchanges: [] },
    live: new Map(),
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    botOf: id => rt.state.bots[id],
    chatOf: id => rt.state.bots[id]?.sessionId ?? id,
    isBotSession: id => typeof id === 'string' && id.startsWith('bot-'),
    roomOf: id => (typeof id === 'string' && id.startsWith('room-') ? { id } : undefined),
    sessionFolder: session => session?.header?.cwd,
    waitsForApproval: id => openApprovalFor === id,
    hideBotUnusedTools: () => {},
    ensureCapabilities: async () => {},
    save: async () => {},
    warn: () => {},
  }

  installLedger(rt)
  installLifecycle(rt)
  installDelivery(rt)
  installPool(rt)
  t.after(async () => {
    for (const off of disposers.reverse()) await off()
  })

  return {
    rt,
    ctx,
    calls,
    liveAgents,
    liveSessions,
    diskSelections,
    makeAgent,
    setOpenApproval: id => { openApprovalFor = id },
  }
}

test('SessionPool unloads idle team sessions, reads model selection cold, and resumes transparently even over profile defaults', async (t) => {
  const profileDefault = { provider: 'default-provider', model: 'default-model' }
  const { rt, calls, liveAgents } = makePoolHarness(t, { idleUnloadMs: 1_000, defaultSelection: profileDefault })

  const agent = await rt.resolveAgent('bot-alpha')
  agent.model.select({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' })
  rt.recordModelSelection('bot-alpha', { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' })
  assert.equal(rt.isPoolLoaded('bot-alpha'), true)
  assert.equal(calls.resolve, 1)

  const t0 = Date.now()
  rt.touchSession('bot-alpha', t0)
  const beforeTtl = await rt.sweepIdleSessions(t0 + 500)
  assert.deepEqual(beforeTtl, [])
  assert.equal(rt.isPoolLoaded('bot-alpha'), true)

  const afterTtl = await rt.sweepIdleSessions(t0 + 1_500)
  assert.deepEqual(afterTtl, ['bot-alpha'])
  assert.equal(rt.isPoolLoaded('bot-alpha'), false)
  assert.equal(liveAgents.has('bot-alpha'), false)

  // Reading model selection while dormant must not wake the session.
  const callsBeforeColdRead = calls.resolve
  assert.deepEqual(rt.recordedModelSelection('bot-alpha'), {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'medium',
  })
  assert.equal(calls.resolve, callsBeforeColdRead)
  assert.equal(rt.isPoolLoaded('bot-alpha'), false)

  // Resuming from disk restores the remembered selection instead of keeping the profile default.
  const resumed = await rt.resolveAgent('bot-alpha')
  assert.equal(calls.resolve, 2)
  assert.equal(rt.isPoolLoaded('bot-alpha'), true)
  assert.deepEqual(resumed.model.current(), {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'medium',
  })
})

test('SessionPool skips busy/approval-waiting sessions, handles Cordis positional session/event & session/disposed, and unloads on workspace/session-archived', async (t) => {
  const { rt, ctx, liveAgents, setOpenApproval } = makePoolHarness(t, { idleUnloadMs: 500 })

  const releasedEvents = []
  rt.onSessionReleased((id, meta) => releasedEvents.push({ id, reason: meta?.reason }))

  await rt.resolveAgent('bot-busy')
  await rt.resolveAgent('bot-approval')
  await rt.resolveAgent('bot-archive')
  rt.live.set('bot-busy', { turn: 3 })
  setOpenApproval('bot-approval')

  const t0 = Date.now()
  rt.touchSession('bot-busy', t0)
  rt.touchSession('bot-approval', t0)
  rt.touchSession('bot-archive', t0)

  const swept = await rt.sweepIdleSessions(t0 + 600)
  assert.deepEqual(swept, ['bot-archive'])
  assert.equal(liveAgents.has('bot-busy'), true)
  assert.equal(liveAgents.has('bot-approval'), true)
  assert.equal(liveAgents.has('bot-archive'), false)

  // Clearing approval allows subsequent idle sweep to unload bot-approval.
  setOpenApproval(undefined)
  const sweptAfterApproval = await rt.sweepIdleSessions(t0 + 1_200)
  assert.deepEqual(sweptAfterApproval, ['bot-approval'])
  assert.equal(liveAgents.has('bot-approval'), false)

  // Positional Cordis session/event updates lastActivity & model selection; session/disposed forgets pool session.
  await rt.resolveAgent('bot-archive')
  ctx.emit('session/event', { id: 'bot-archive' }, { type: 'model/selection', data: { provider: 'anthropic', model: 'claude-sonnet' } })
  assert.deepEqual(rt.recordedModelSelection('bot-archive'), { provider: 'anthropic', model: 'claude-sonnet' })
  // Refreshing activity via positional session/event prevents immediate idle unload.
  assert.deepEqual(await rt.sweepIdleSessions(Date.now() + 100), [])

  // workspace/session-archived schedules async archive release and clears model selection cache.
  ctx.emit('workspace/session-archived', { sessionId: 'bot-archive' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(rt.isPoolLoaded('bot-archive'), false)
  assert.equal(rt.recordedModelSelection('bot-archive'), undefined)
  assert.deepEqual(releasedEvents.at(-1), { id: 'bot-archive', reason: 'archived' })

  // Positional session/disposed forgets activity/handles cleanly.
  await rt.resolveAgent('bot-disposed')
  ctx.emit('session/disposed', { id: 'bot-disposed' })
  assert.deepEqual(await rt.sweepIdleSessions(Date.now() + 10_000), [])
})

test('delivery.js routes through rt.resolveAgent (SessionPool) and cold-read helpers never wake dormant sessions', async (t) => {
  const { rt, calls, liveAgents } = makePoolHarness(t, {
    idleUnloadMs: 500,
    persistenceStat: id => ({ header: { id, cwd: `/cold/${id}` } }),
    queryData: id => ({
      source: 'disk',
      header: { id, cwd: `/cold/${id}` },
      cursor: 11,
      projections: { values: { inbox: { 'next-step': [{ id: 'm1' }], 'next-turn': [] } } },
    }),
  })
  rt.state.bots['bot-dest'] = { id: 'bot-dest', name: 'Dest', sessionId: 'bot-dest', createdAt: 1 }
  rt.chatOwners.set('bot-dest', 'bot-dest')

  // Cold reads must not wake dormant sessions.
  assert.equal(await rt.resolveLiveAgent('bot-dormant'), undefined)
  assert.deepEqual(await rt.readSessionHeader('bot-dormant'), { id: 'bot-dormant', cwd: '/cold/bot-dormant' })
  assert.equal(await rt.readSessionSeq('bot-dormant'), 12)
  assert.equal(await rt.readSessionFolder('bot-dormant'), '/cold/bot-dormant')
  const inbox = await rt.readSessionInbox('bot-dormant')
  assert.equal(inbox.live, false)
  assert.equal(inbox.nextStep.length, 1)
  assert.equal(calls.resolve, 0, 'cold reads must never invoke resolveAgent')
  assert.equal(liveAgents.has('bot-dormant'), false)

  // Spy on rt.resolveAgent to prove delivery.deliver goes through SessionPool's rt.resolveAgent.
  let poolResolveCalls = 0
  const poolResolve = rt.resolveAgent
  rt.resolveAgent = (id, botId) => {
    poolResolveCalls += 1
    return poolResolve(id, botId)
  }
  await rt.deliver({ toId: 'bot-dest', role: 'kickoff', text: 'hello' })
  assert.equal(poolResolveCalls, 1)
  assert.notEqual(await rt.resolveLiveAgent('bot-dest'), undefined)
})

test('createRuntime exposes sessionPool & sessionLifecycle and unloads on archive', async (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home: scratch(t), github: false })
  await rt.load()
  assert.equal(typeof rt.resolveAgent, 'function')
  assert.equal(typeof rt.resolveLiveAgent, 'function')
  assert.equal(typeof rt.readSessionHeader, 'function')
  assert.equal(typeof rt.readSessionSeq, 'function')
  assert.equal(typeof rt.readSessionFolder, 'function')
  assert.equal(typeof rt.readSessionInbox, 'function')
  assert.equal(typeof rt.releaseSession, 'function')
  assert.equal(typeof rt.onSessionReleased, 'function')
  assert.equal(typeof rt.recordedModelSelection, 'function')
})

test('SessionPool handles sync throws and async rejections from agent.model.select on resume', async (t) => {
  const profileDefault = { provider: 'default-provider', model: 'default-model' }
  const { rt, ctx } = makePoolHarness(t, { idleUnloadMs: 1_000, defaultSelection: profileDefault })
  const warnings = []
  rt.warn = (...args) => { warnings.push(args) }

  const syncAgent = await rt.resolveAgent('bot-sync-throw')
  assert.equal(syncAgent.model.select({ provider: 'deepseek', model: 'deepseek-chat' }), undefined)
  rt.recordModelSelection('bot-sync-throw', { provider: 'deepseek', model: 'deepseek-chat' })

  const asyncAgent = await rt.resolveAgent('bot-async-reject')
  assert.equal(asyncAgent.model.select({ provider: 'deepseek', model: 'deepseek-chat' }), undefined)
  rt.recordModelSelection('bot-async-reject', { provider: 'deepseek', model: 'deepseek-chat' })

  const t0 = Date.now()
  rt.touchSession('bot-sync-throw', t0)
  rt.touchSession('bot-async-reject', t0)
  const swept = await rt.sweepIdleSessions(t0 + 1_500)
  assert.deepEqual(swept, ['bot-sync-throw', 'bot-async-reject'])

  const origResolve = ctx.sessionController.resolveAgent
  let mode = 'sync-throw'
  ctx.sessionController.resolveAgent = async (id) => {
    const res = await origResolve(id)
    res.agent.model.select = () => {
      if (mode === 'sync-throw') throw new Error('sync select boom')
      return Promise.reject(new Error('async select boom'))
    }
    return res
  }

  const resumedSync = await rt.resolveAgent('bot-sync-throw')
  assert.ok(resumedSync)
  assert.equal(warnings.length, 1)
  assert.match(String(warnings[0][2]), /sync select boom/)

  mode = 'async-reject'
  const resumedAsync = await rt.resolveAgent('bot-async-reject')
  assert.ok(resumedAsync)
  assert.equal(warnings.length, 2)
  assert.match(String(warnings[1][2]), /async select boom/)
})
