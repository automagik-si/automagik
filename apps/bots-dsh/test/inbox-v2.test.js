import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSession } from './session-fixture.mjs'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'

test('Derived Unified Inbox aggregates real host state, SSE events, and skips idle deriveItems', async t => {
  const home = mkdtempSync(join(tmpdir(), 'inbox-real-host-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    mainBotIds: ['b1'],
    bots: {
      b1: {
        id: 'b1',
        sessionId: 's-b1',
        name: 'Alpha',
        role: 'Ops',
        instructions: '',
        model: 'deepseek/v4',
        blocked: { code: 'TURN_PAUSED_LOOP', pauseNote: 'Loop detected on bash', at: 150 },
        createdAt: 1,
      },
      b2: {
        id: 'b2',
        sessionId: 's-b2',
        name: 'Beta',
        role: 'Dev',
        instructions: '',
        model: 'deepseek/v4',
        blocked: 'Need working folder',
        updatedAt: 120,
        createdAt: 2,
      },
      b3: {
        id: 'b3',
        sessionId: 's-b3',
        name: 'Gamma',
        role: 'Mail',
        instructions: '',
        model: 'deepseek/v4',
        createdAt: 3,
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops Room',
        named: true,
        members: ['b1', 'b3'],
        admin: 'b1',
        mode: 'everyone',
        sessions: { b1: 'g-b1', b3: 'g-b3' },
        goal: { status: 'drafting', createdAt: 70 },
        idlePaused: { from: 'b3', at: 75 },
        log: [],
      },
      r2: {
        id: 'r2',
        name: 'Idle Goal Room',
        named: true,
        members: ['b3'],
        admin: 'b3',
        mode: 'everyone',
        sessions: { b3: 'g2-b3' },
        goal: { status: 'active', idle: true, createdAt: 72 },
        log: [],
      },
      r3: {
        id: 'r3',
        name: 'Running Goal Room',
        named: true,
        members: ['b3'],
        admin: 'b3',
        mode: 'everyone',
        sessions: { b3: 'g3-b3' },
        goal: { status: 'active', idle: false, createdAt: 73 },
        log: [],
      },
    },
    questions: {
      's-b3': {
        id: 'q1',
        callId: 'cq1',
        question: 'Pick target env',
        askedAt: 110,
      },
    },
    views: {
      's-b3': {
        id: 'v1',
        callId: 'cv1',
        title: 'Preview form ready',
        at: 90,
      },
    },
    secretRequests: {
      b1: [
        {
          id: 'sr-live',
          name: 'DEPLOY_KEY',
          purpose: 'Deploy service',
          status: 'pending',
          sessionId: 'g-b1',
          roomId: 'r1',
          groupPrivate: true,
          askedAt: 140,
        },
        {
          id: 'sr-stale',
          name: 'STALE_KEY',
          purpose: 'Deleted room ask',
          status: 'pending',
          sessionId: 'gone-session',
          roomId: 'deleted-room',
          groupPrivate: true,
          askedAt: 141,
        },
        {
          id: 'sr-settled',
          name: 'OLD_KEY',
          purpose: 'Done',
          status: 'saved',
          askedAt: 10,
        },
      ],
    },
    connectorRequests: {
      b3: [
        {
          id: 'cr1',
          connectorId: 'github',
          name: 'GitHub',
          purpose: 'Issues access',
          status: 'pending',
          askedAt: 115,
        },
      ],
    },
    mailRequests: {
      b3: [
        {
          id: 'mr1',
          subject: 'Weekly digest',
          to: 'team@example.com',
          status: 'pending',
          askedAt: 125,
        },
      ],
    },
    connectors: {
      mail: {
        accounts: {
          m1: { id: 'm1', address: 'ops@example.com', provider: 'imap', auth: 'password', createdAt: 1 },
        },
      },
    },
  }))

  mkdirSync(join(home, 'learning'), { recursive: true })
  writeFileSync(join(home, 'learning', 'state.json'), JSON.stringify({
    version: 1,
    pending: {},
    agentsPending: {},
    proposals: {
      l1: {
        id: 'l1',
        botId: 'b3',
        kind: 'skill',
        name: 'deploy-flow',
        description: 'Learn deploy flow',
        content: '# Deploy',
        at: 40,
      },
    },
    settled: {},
    declined: [],
  }))

  const routes = new Map()
  const ctx = fakeContext({ services: { secretSources: {} } })
  ctx.provide('loader', { import: async () => ({}), unwrapExports: x => x })
  ctx.sessionController = {
    resolveAgent: async sessionId => ({
      agent: {
        id: sessionId,
        session: createSession(sessionId),
        followup: () => {},
      },
    }),
  }
  ctx.sessions = { flush: async () => {} }
  ctx.connection.fetch.register = (options) => {
    routes.set(options.path, options)
    return () => routes.delete(options.path)
  }

  apply(ctx, { home })
  const rt = ctx.provided.get('omniTeam')
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  await rt.load()

  // With zero SSE clients, zero taps, and zero inbox listeners, inboxChanged() skips deriveItems().
  let sourceCalls = 0
  const removeSpySource = rt.addInboxSource(() => {
    sourceCalls++
    return []
  })
  rt.inboxChanged()
  assert.equal(sourceCalls, 0, 'inboxChanged skips deriveItems when no listener or SSE feed is attached')

  // Direct read still derives full view on demand from real host modules.
  const view = rt.inboxView()
  assert.equal(sourceCalls, 1)

  const kinds = new Set(view.items.map(i => i.kind))
  assert.equal(kinds.has('question'), true)
  assert.equal(kinds.has('view'), true)
  assert.equal(kinds.has('secret'), true)
  assert.equal(kinds.has('connector'), true)
  assert.equal(view.items.some(i => i.id === 'mail-request:mr1'), true)
  assert.equal(view.items.some(i => i.id === 'mail:m1'), true)
  assert.equal(kinds.has('goal'), true)
  assert.equal(kinds.has('paused'), true)
  assert.equal(kinds.has('blocked'), true)
  assert.equal(kinds.has('room-paused'), true)
  assert.equal(kinds.has('learning'), true)

  // Stale group secret request in deleted room is filtered by actionableGroupSecretSession.
  assert.equal(view.items.some(i => i.requestId === 'sr-live' && i.groupPrivate === true), true)
  assert.equal(view.items.some(i => i.requestId === 'sr-stale'), false)
  assert.equal(view.items.some(i => i.requestId === 'sr-settled'), false)

  // Paused code on b1 emits kind 'paused' without duplicating as 'blocked'; b2 emits 'blocked'.
  const pausedItem = view.items.find(i => i.kind === 'paused' && i.botId === 'b1')
  assert.equal(pausedItem?.code, 'TURN_PAUSED_LOOP')
  assert.equal(view.items.some(i => i.kind === 'blocked' && i.botId === 'b1'), false)
  assert.equal(view.items.some(i => i.kind === 'blocked' && i.botId === 'b2'), true)

  // Goals: 'drafting' (r1) and 'active' + idle (r2) included; 'active' + !idle (r3) excluded.
  assert.equal(view.items.some(i => i.id === 'goal:r1'), true)
  assert.equal(view.items.some(i => i.id === 'goal:r2'), true)
  assert.equal(view.items.some(i => i.id === 'goal:r3'), false)

  // Real mail-account error shape from rt.mailView().
  const mailAcctItem = view.items.find(i => i.kind === 'mail' && i.accountId === 'm1')
  assert.ok(mailAcctItem)
  assert.match(mailAcctItem.title, /ops@example\.com/)

  // Real learningView() map by botId.
  const learningItem = view.items.find(i => i.kind === 'learning' && i.requestId === 'l1')
  assert.equal(learningItem?.botId, 'b3')
  assert.equal(learningItem?.category, 'suggest')

  // Channel state endpoint includes the derived inbox snapshot.
  const channelRoute = routes.get('/api/omni-ui')
  assert.ok(channelRoute)
  const stateRes = await (await channelRoute.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'state', payload: {} }),
  }))).json()
  assert.equal(stateRes.value.inbox.counts.all, view.counts.all)

  // Real feed.js SSE route subscribes onInboxChanged/onInboxAdded only while clients listen.
  const feedRoute = routes.get('/api/omni-ui/feed')
  assert.ok(feedRoute)
  const sseRes = await feedRoute.fetch(new Request('http://localhost/api/omni-ui/feed'))
  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()

  const readEventChunk = async () => {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    return decoder.decode(value)
  }

  const helloChunk = await readEventChunk()
  assert.match(helloChunk, /^event: hello\n/)

  // Triggering a real computer hold emits both inbox-added and inbox over SSE without any unsolicited initial inbox burst!
  await rt.computerEndpoint('takeover', { botId: 'b3' })
  const evt1 = await readEventChunk()
  const evt2 = await readEventChunk()
  const combined = evt1 + evt2
  assert.match(combined, /event: inbox-added\n/)
  assert.match(combined, /computer-hold:b3/)
  assert.match(combined, /event: inbox\n/)

  // Closing SSE stream unsubscribes feed listeners so idle inboxChanged() skips deriveItems() again.
  await reader.cancel()
  const callsBeforeIdle = sourceCalls
  rt.inboxChanged()
  assert.equal(sourceCalls, callsBeforeIdle, 'after SSE disconnect, idle inboxChanged skips deriveItems')

  removeSpySource()
})
