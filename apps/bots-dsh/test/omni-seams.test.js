import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Omni', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    writer: {
      id: 'writer',
      name: 'Writer',
      role: 'Write',
      sessionId: 'writer-now',
      createdAt: 2,
      segments: [{ sessionId: 'writer-old', endedAt: 1 }],
    },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['chief', 'writer'],
      mode: 'admin',
      admin: 'chief',
      named: true,
      sessionId: 'room-r1',
      sessions: { writer: 'writer-group' },
      segments: { writer: [{ sessionId: 'writer-group-old', endedAt: 1 }] },
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

const CHOICES = { type: 'options', id: 'pick', options: [{ label: 'Alpha' }, { label: 'Beta' }] }
const FORM = {
  type: 'form',
  id: 'details',
  submitLabel: 'Save',
  fields: [{ id: 'title', label: 'Title' }],
}

async function start(options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'omni-seams-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const followups = []
  const prompts = []
  const roomLogs = []
  let flushError
  let promptHook

  Object.assign(ctx, {
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
      unarchiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({
        agent: {
          session: { id: sessionId },
          followup(message) { followups.push({ sessionId, message }) },
        },
      }),
      selectModel: async () => {},
      async prompt(request, signal) {
        prompts.push({ request, signal })
        if (promptHook) return promptHook(request, signal)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async () => {
        if (flushError !== undefined) throw flushError
        if (options.onFlush) await options.onFlush()
      },
    },
  })

  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (opts) => {
    route = opts
    return register(opts)
  }

  const rt = createRuntime(ctx, { home })
  await rt.load()
  const origLogRoom = rt.logRoom
  rt.logRoom = (room, line) => {
    roomLogs.push({ roomId: room.id, line })
    return origLogRoom(room, line)
  }

  const ask = async (sessionId, args, callId = 'call-q') => {
    let concluded = false
    const text = await rt.teamTools.find(d => d.name === 'ask_user').execute(args, {
      agent: { id: sessionId },
      callId,
      concludeTurn() { concluded = true },
    })
    return { text, concluded }
  }

  const show = async (sessionId, args, callId = 'call-v') => {
    let concluded = false
    const text = await rt.teamTools.find(d => d.name === 'show_view').execute(args, {
      agent: { id: sessionId },
      callId,
      concludeTurn() { concluded = true },
    })
    return { text, concluded }
  }

  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/omni-ui', {
    method: 'POST',
    body: JSON.stringify({ endpoint, payload }),
  }))).json()

  return {
    ctx,
    rt,
    followups,
    prompts,
    roomLogs,
    ask,
    show,
    call,
    setFlushError(err) { flushError = err },
    setPromptHook(fn) { promptHook = fn },
    stop: async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('answerView supports object & positional signatures, resolves parts, guards in-flight/stale, and is idempotent per requestId', async (t) => {
  const h = await start()
  t.after(h.stop)

  // Object form via Bot ID
  await h.show('writer-now', { title: 'Choose', view: CHOICES }, 'call-obj')
  const first = h.rt.state.views['writer-now']
  assert.ok(first)

  await assert.rejects(
    h.rt.answerView('writer', first.id, { action: 'pick', values: { selected: [] } }),
    { code: 'bot/invalid' },
  )
  assert.equal(h.rt.state.views['writer-now'].id, first.id)

  h.setFlushError(new Error('disk full'))
  await assert.rejects(
    h.rt.answerView('writer', first.id, { action: 'pick', values: { selected: ['Alpha'] } }, { requestId: 'req-v1' }),
    /disk full/,
  )
  // Failed attempt leaves the card open and does not consume requestId.
  assert.equal(h.rt.state.views['writer-now'].id, first.id)
  h.setFlushError(undefined)

  assert.equal(
    await h.rt.answerView('writer', first.id, { action: 'pick', values: { selected: ['Alpha'] } }, { requestId: 'req-v1' }),
    true,
  )
  assert.equal(h.rt.state.views['writer-now'], undefined)
  assert.equal(h.followups.length, 2)
  assert.equal(h.followups[1].message.source.rpcId, 'req-v1')

  // Same requestId replays idempotently without queuing a duplicate followup.
  assert.equal(
    await h.rt.answerView('writer-now', first.id, { action: 'pick', values: { selected: ['Alpha'] } }, { requestId: 'req-v1' }),
    true,
  )
  assert.equal(h.followups.length, 2)

  // Different requestId or missing requestId after settlement fails with bot/stale.
  await assert.rejects(
    h.rt.answerView('writer-now', first.id, { action: 'pick', values: { selected: ['Alpha'] } }, { requestId: 'req-v2' }),
    { code: 'bot/stale' },
  )

  // Reusing req-v1 for another view fails closed with bot/invalid.
  await h.show('writer-now', { title: 'Form', view: FORM }, 'call-pos')
  const second = h.rt.state.views['writer-now']
  await assert.rejects(
    h.rt.answerView('writer-old', second.id, 'details', { fields: { title: 'Hello' } }, 'req-v1'),
    { code: 'bot/invalid' },
  )

  // Positional form via earlier part and POST /api/omni-ui view-reply with requestId.
  assert.equal(
    await h.rt.answerView('writer-old', second.id, 'details', { fields: { title: 'Hello' } }, 'req-v3'),
    true,
  )
  assert.equal(h.followups.at(-1).sessionId, 'writer-now')
  assert.equal(h.followups.at(-1).message.source.rpcId, 'req-v3')

  await h.show('writer-now', { title: 'HTTP', view: CHOICES }, 'call-http')
  const third = h.rt.state.views['writer-now']
  const res = await h.call('view-reply', {
    sessionId: 'writer-now',
    viewId: third.id,
    action: 'pick',
    values: { selected: ['Beta'] },
    requestId: 'req-http-1',
  })
  assert.deepEqual(res, { ok: true, value: true })
  assert.equal(h.followups.at(-1).message.source.rpcId, 'req-http-1')
})

test('answerView and answerQuestion guard concurrent in-flight calls and support requestId deduplication', async (t) => {
  const h = await start()
  t.after(h.stop)

  // Pause resolveAgent so two concurrent answerQuestion calls overlap in-flight.
  const origResolve = h.ctx.sessionController.resolveAgent
  let releaseAgent
  h.ctx.sessionController.resolveAgent = async (sessionId) => {
    await new Promise(resolve => { releaseAgent = resolve })
    return origResolve(sessionId)
  }

  await h.ask('writer-now', { question: 'Which?', options: [{ label: 'One' }, { label: 'Two' }] }, 'q-conc')
  const q = h.rt.state.questions['writer-now']

  const first = h.rt.answerQuestion('writer', q.id, { selected: ['One'] }, { requestId: 'q-req-1' })
  // Concurrent retry with the SAME requestId awaits the in-flight call.
  const sameIdRetry = h.rt.answerQuestion('writer-now', q.id, { selected: ['One'] }, { requestId: 'q-req-1' })
  // Concurrent competing surface with a DIFFERENT requestId gets bot/stale.
  const otherSurface = assert.rejects(
    h.rt.answerQuestion('writer-now', q.id, { selected: ['Two'] }, { requestId: 'q-req-2' }),
    { code: 'bot/stale' },
  )

  await new Promise(resolve => setImmediate(resolve))
  releaseAgent()

  assert.equal(await first, true)
  assert.equal(await sameIdRetry, true)
  await otherSurface
  assert.equal(h.followups.length, 1)
  assert.equal(h.followups[0].message.source.rpcId, 'q-req-1')

  // Same in-flight guard on answerView.
  h.ctx.sessionController.resolveAgent = async (sessionId) => {
    await new Promise(resolve => { releaseAgent = resolve })
    return origResolve(sessionId)
  }
  await h.show('writer-now', { title: 'Pick', view: CHOICES }, 'v-conc')
  const v = h.rt.state.views['writer-now']

  const vFirst = h.rt.answerView('writer', v.id, { action: 'pick', values: { selected: ['Alpha'] } })
  const vRace = assert.rejects(
    h.rt.answerView('writer-now', v.id, { action: 'pick', values: { selected: ['Beta'] } }),
    { code: 'bot/stale' },
  )

  await new Promise(resolve => setImmediate(resolve))
  releaseAgent()

  assert.equal(await vFirst, true)
  await vRace
  assert.equal(h.followups.length, 2)
  h.ctx.sessionController.resolveAgent = origResolve

  // Invalid requestId (empty or > 256 chars) fails closed.
  await assert.rejects(
    h.rt.answerQuestion('writer', 'missing', { selected: ['One'] }, { requestId: '' }),
    { code: 'bot/invalid' },
  )
  await assert.rejects(
    h.rt.answerQuestion('writer', 'missing', { selected: ['One'] }, { requestId: 'x'.repeat(257) }),
    { code: 'bot/invalid' },
  )
  await assert.rejects(
    h.rt.answerView('writer', 'missing', { action: 'pick', values: { selected: ['Alpha'] } }, { requestId: 'y'.repeat(257) }),
    { code: 'bot/invalid' },
  )

  // Keying by (kind, cardId) keeps requestId idempotency across a part switch, up to 256 chars.
  const maxId = 'r'.repeat(256)
  await h.ask('writer-now', { question: 'Part switch?', options: [{ label: 'Yes' }, { label: 'No' }] }, 'q-part')
  const qPart = h.rt.state.questions['writer-now']
  assert.equal(await h.rt.answerQuestion('writer', qPart.id, { selected: ['Yes'] }, { requestId: maxId }), true)
  const beforeFollowups = h.followups.length
  const writer = h.rt.botOf('writer')
  writer.segments.push({ sessionId: 'writer-now', endedAt: 2 })
  writer.sessionId = 'writer-next'
  h.rt.indexSessions()
  assert.equal(await h.rt.answerQuestion('writer', qPart.id, { selected: ['Yes'] }, { requestId: maxId }), true)
  assert.equal(h.followups.length, beforeFollowups)
})

test('sendUser supports mode: steer, degrades hidden Bot turns to queue, and falls back on steer-unavailable', async (t) => {
  const h = await start()
  t.after(h.stop)

  await assert.rejects(
    h.rt.sendUser({ sessionId: 'writer', content: [{ type: 'text', text: 'hi' }], mode: 'bogus' }),
    { code: 'bot/invalid' },
  )

  // Default mode is 'queue'.
  await h.rt.sendUser({ sessionId: 'writer', content: [{ type: 'text', text: 'queued' }], requestId: 'm1' })
  assert.equal(h.prompts.at(-1).request.mode, 'queue')
  assert.equal(h.prompts.at(-1).request.sessionId, 'writer-now')

  // Explicit mode: 'steer' passes through for ordinary turns.
  await h.rt.sendUser({ sessionId: 'writer', content: [{ type: 'text', text: 'steered' }], requestId: 'm2', mode: 'steer' })
  assert.equal(h.prompts.at(-1).request.mode, 'steer')

  // Hidden Bot-to-Bot turn degrades steer to queue.
  h.rt.live.set('writer-now', { turn: 1, info: { kind: 'bot', role: 'request', senderSessionId: 'chief' } })
  await h.rt.sendUser({ sessionId: 'writer', content: [{ type: 'text', text: 'dont hijack' }], requestId: 'm3', mode: 'steer' })
  assert.equal(h.prompts.at(-1).request.mode, 'queue')
  h.rt.live.delete('writer-now')

  // session/steer-unavailable falls back cleanly to queue.
  let attempts = 0
  h.setPromptHook(async (req) => {
    attempts += 1
    if (req.mode === 'steer') throw Object.assign(new Error('not running'), { code: 'session/steer-unavailable' })
  })
  await h.rt.sendUser({ sessionId: 'writer', content: [{ type: 'text', text: 'race' }], requestId: 'm4', mode: 'steer' })
  assert.equal(attempts, 2)
  assert.deepEqual(h.prompts.slice(-2).map(entry => entry.request.mode), ['steer', 'queue'])

  // HTTP POST /api/omni-ui send forwards validated mode and rejects invalid mode.
  h.setPromptHook(undefined)
  const bad = await h.call('send', { sessionId: 'writer', text: 'bad', mode: 'invalid' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'bot/invalid')
  const ok = await h.call('send', { sessionId: 'writer', text: 'steer via http', mode: 'steer' })
  assert.deepEqual(ok, { ok: true, value: true })
  assert.equal(h.prompts.at(-1).request.mode, 'steer')
})

test('groupCards hook gates group ask_user and show_view, blocks allowCustom, and settles group cards via earlier/current refs', async (t) => {
  const h = await start()
  t.after(h.stop)

  // Default (no hook): group cards are refused.
  const qRefused = await h.ask('writer-group', { question: 'Pick?', options: [{ label: 'A' }] })
  assert.equal(qRefused.text, 'Question cards only work in your own chat. In a group, ask in your message instead.')
  assert.equal(qRefused.concluded, false)
  const vRefused = await h.show('writer-group', { title: 'Pick', view: CHOICES })
  assert.equal(vRefused.text, 'View cards only work in your own chat. In a group, ask in your message instead.')
  assert.equal(vRefused.concluded, false)

  // Register groupCards hook permitting channel-originated group turns on room r1.
  const dispose = h.rt.hooks.groupCards(({ roomId, roomSessionId }) => {
    if (roomId === 'r1' && roomSessionId === 'room-r1') {
      return { allowed: true, origin: { channel: 'chat', chatKey: 'grp-1' } }
    }
    return false
  })
  t.after(dispose)

  // allowCustom: true is still refused in group question cards.
  const customRefused = await h.ask('writer-group', { question: 'Pick?', options: [{ label: 'A' }], allowCustom: true })
  assert.match(customRefused.text, /Group question cards accept listed choices only/)
  assert.equal(customRefused.concluded, false)

  // Permitted group ask_user records roomId, botId, sanitized channelOrigin, logs to room, and concludes turn.
  const qOk = await h.ask('writer-group', { question: 'Deploy?', options: [{ label: 'Yes' }, { label: 'No' }] }, 'grp-q-1')
  assert.equal(qOk.concluded, true)
  const qCard = h.rt.state.questions['writer-group']
  assert.equal(qCard.roomId, 'r1')
  assert.equal(qCard.botId, 'writer')
  assert.deepEqual(qCard.channelOrigin, { channel: 'chat', chatKey: 'grp-1' })
  assert.equal(h.roomLogs.at(-1).line.questionId, qCard.id)

  // Answer group question via earlier group segment ref with requestId.
  assert.equal(
    await h.rt.answerQuestion('writer-group-old', qCard.id, { selected: ['Yes'] }, { requestId: 'grp-req-q1' }),
    true,
  )
  assert.equal(h.rt.state.questions['writer-group'], undefined)
  assert.equal(h.followups.at(-1).sessionId, 'writer-group')
  assert.equal(h.followups.at(-1).message.source.rpcId, 'grp-req-q1')

  // Permitted group show_view logs viewId and settles via answerView.
  const vOk = await h.show('writer-group', { title: 'Group Form', view: FORM }, 'grp-v-1')
  assert.equal(vOk.concluded, true)
  const vCard = h.rt.state.views['writer-group']
  assert.equal(vCard.roomId, 'r1')
  assert.equal(vCard.botId, 'writer')
  assert.deepEqual(vCard.channelOrigin, { channel: 'chat', chatKey: 'grp-1' })
  assert.equal(h.roomLogs.at(-1).line.viewId, vCard.id)

  assert.equal(
    await h.rt.answerView('writer-group', vCard.id, { action: 'details', values: { fields: { title: 'Shipped' } } }, { requestId: 'grp-req-v1' }),
    true,
  )
  assert.equal(h.rt.state.views['writer-group'], undefined)
  assert.equal(h.followups.at(-1).sessionId, 'writer-group')
  assert.equal(h.followups.at(-1).message.source.rpcId, 'grp-req-v1')

  // After disposer runs, group cards are refused again.
  dispose()
  const afterDispose = await h.ask('writer-group', { question: 'After?', options: [{ label: 'A' }] })
  assert.equal(afterDispose.concluded, false)
})

test('localReview privacy air-gap marks approvalsView and onApproval(open), and blocks im answers fail-closed', async (t) => {
  const h = await start()
  t.after(h.stop)

  const events = []
  const offApproval = h.rt.onApproval((kind, data) => events.push({ kind, data }))
  t.after(offApproval)

  const prevNote = h.rt.privateApprovalNote
  h.rt.privateApprovalNote = () => ({ tool: 'credential', reason: '' })
  t.after(() => { h.rt.privateApprovalNote = prevNote })

  const approvalListener = h.ctx.listeners.get('approval/request')[0]
  assert.equal(typeof approvalListener, 'function')
  const ac = new AbortController()
  const askPromise = approvalListener(
    {
      agent: { id: 'writer-now', session: { id: 'writer-now' } },
      toolName: 'bash',
      callId: 'priv-1',
      reason: 'Read secret token file',
      signal: ac.signal,
    },
    () => new Promise(() => {}),
  )

  await new Promise(resolve => setImmediate(resolve))
  const openEvent = events.find(event => event.kind === 'open')
  assert.ok(openEvent)
  assert.equal(openEvent.data.localReview, true)
  assert.equal(openEvent.data.tool, 'credential')
  assert.equal(openEvent.data.reason, '')
  assert.deepEqual(openEvent.data.detail, {})

  const [viewEntry] = h.rt.approvalsView()
  assert.equal(viewEntry.id, openEvent.data.id)
  assert.equal(viewEntry.localReview, true)
  assert.equal(viewEntry.tool, 'bash')
  assert.equal(viewEntry.reason, 'Read secret token file')

  assert.throws(
    () => h.rt.answerApproval(viewEntry.id, 'allow', 'im'),
    { code: 'bot/local-approval', message: 'Review this approval on your computer.' },
  )
  // Still open after failed IM answer; web/desktop approval succeeds.
  assert.equal(h.rt.approvalsView().length, 1)
  h.rt.answerApproval(viewEntry.id, 'allow', 'web')
  assert.equal(await askPromise, 'allowed-once')
})

test('group card lifecycle closes seat cards on room human message, member drop, room delete, and stale seat ownership', async (t) => {
  // 1. Human message in room closes open member seat cards across questions and views, while forwarded/synthetic messages do not.
  {
    const h = await start()
    t.after(h.stop)
    const dispose = h.rt.hooks.groupCards(() => ({ allowed: true, origin: { channel: 'chat', chatKey: 'grp-1' } }))
    t.after(dispose)

    await h.ask('writer-group', { question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }, 'q-room-msg')
    await h.show('writer-group', { title: 'Pick', view: CHOICES }, 'v-room-msg')
    assert.ok(h.rt.state.questions['writer-group'])
    assert.ok(h.rt.state.views['writer-group'])

    const emitRoomEvent = (event) => {
      for (const listener of h.ctx.listeners.get('session/event') ?? []) {
        listener({ id: 'room-r1' }, event)
      }
    }

    // Forwarded/synthetic user message must not prematurely close pending seat cards.
    emitRoomEvent({
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'forwarded' }], source: { kind: 'user', forwarded: true } },
    })
    assert.ok(h.rt.state.questions['writer-group'])
    assert.ok(h.rt.state.views['writer-group'])

    // Genuine human message in room closes all seat cards for that roomId as 'replied'.
    emitRoomEvent({
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'skip those, do X' }], source: { kind: 'user' } },
    })
    assert.equal(h.rt.state.questions['writer-group'], undefined)
    assert.equal(h.rt.state.views['writer-group'], undefined)
    assert.equal(h.rt.state.closedCards['writer-group']['q-room-msg'], 'replied')
    assert.equal(h.rt.state.closedCards['writer-group']['v-room-msg'], 'replied')
  }

  // 2. dropGroupSession closes pending seat cards with outcome 'dismissed'.
  {
    const h = await start()
    t.after(h.stop)
    const dispose = h.rt.hooks.groupCards(() => ({ allowed: true, origin: { channel: 'chat', chatKey: 'grp-1' } }))
    t.after(dispose)

    await h.ask('writer-group', { question: 'Drop?', options: [{ label: 'Yes' }] }, 'q-drop')
    await h.show('writer-group', { title: 'Drop view', view: CHOICES }, 'v-drop')
    h.rt.dropGroupSession(h.rt.roomOf('r1'), 'writer')

    assert.equal(h.rt.state.questions['writer-group'], undefined)
    assert.equal(h.rt.state.views['writer-group'], undefined)
    assert.equal(h.rt.state.closedCards['writer-group']['q-drop'], 'dismissed')
    assert.equal(h.rt.state.closedCards['writer-group']['v-drop'], 'dismissed')
  }

  // 3. deleteRoom (deleteRoomHeld) closes pending seat and segment cards with outcome 'dismissed'.
  {
    const h = await start()
    t.after(h.stop)
    const dispose = h.rt.hooks.groupCards(() => ({ allowed: true, origin: { channel: 'chat', chatKey: 'grp-1' } }))
    t.after(dispose)

    await h.ask('writer-group', { question: 'Delete room?', options: [{ label: 'Yes' }] }, 'q-del-room')
    await h.show('writer-group', { title: 'Delete view', view: CHOICES }, 'v-del-room')
    h.rt.state.questions['writer-group-old'] = { id: 'q-seg', callId: 'call-seg', roomId: 'r1', botId: 'writer', question: 'Old?', options: [{ label: 'A' }], multiSelect: false }

    await h.rt.deleteRoom('r1')
    assert.equal(h.rt.state.questions['writer-group'], undefined)
    assert.equal(h.rt.state.views['writer-group'], undefined)
    assert.equal(h.rt.state.questions['writer-group-old'], undefined)
    assert.equal(h.rt.state.closedCards['writer-group']['q-del-room'], 'dismissed')
    assert.equal(h.rt.state.closedCards['writer-group']['v-del-room'], 'dismissed')
    assert.equal(h.rt.state.closedCards['writer-group-old']['call-seg'], 'dismissed')
  }

  // 4. answerQuestion & answerView fail closed with bot/stale when groupOwners no longer matches { roomId, botId }.
  {
    const h = await start()
    t.after(h.stop)
    const dispose = h.rt.hooks.groupCards(() => ({ allowed: true, origin: { channel: 'chat', chatKey: 'grp-1' } }))
    t.after(dispose)

    await h.ask('writer-group', { question: 'Orphaned Q?', options: [{ label: 'Yes' }] }, 'q-orphan')
    await h.show('writer-group', { title: 'Orphaned V', view: CHOICES }, 'v-orphan')
    const q = h.rt.state.questions['writer-group']
    const v = h.rt.state.views['writer-group']

    // Remove seat ownership (simulating an orphaned card whose member left or room changed).
    h.rt.groupOwners.delete('writer-group')
    await assert.rejects(
      h.rt.answerQuestion('writer-group', q.id, { selected: ['Yes'] }, { requestId: 'orphan-q-1' }),
      { code: 'bot/stale' },
    )
    await assert.rejects(
      h.rt.answerView('writer-group', v.id, { action: 'pick', values: { selected: ['Alpha'] } }, { requestId: 'orphan-v-1' }),
      { code: 'bot/stale' },
    )
    assert.equal(h.followups.length, 0)

    // Reassign seat ownership to a different room -> also fails closed with bot/stale.
    h.rt.groupOwners.set('writer-group', { roomId: 'other-room', botId: 'writer' })
    await assert.rejects(
      h.rt.answerQuestion('writer-group', q.id, { selected: ['Yes'] }, { requestId: 'orphan-q-2' }),
      { code: 'bot/stale' },
    )
    await assert.rejects(
      h.rt.answerView('writer-group', v.id, { action: 'pick', values: { selected: ['Alpha'] } }, { requestId: 'orphan-v-2' }),
      { code: 'bot/stale' },
    )
    assert.equal(h.followups.length, 0)
  }
})
