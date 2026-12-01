import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bundleClient } from '../scripts/build-client.mjs'
import { CONVERSATION_MARK } from '../src/client/stage.js'
import { STORAGE } from '../src/client/storage.js'
import { browserFixture, source } from './onboarding-gate.test.js'

const task = 'acp-task'
const callId = 'bridge-fixture'
const text = value => [{ type: 'text', text: value }]
const developer = (seq, kind, content, surfaceOp = 'append') => ({
  type: 'developer/message', seq, time: seq, surfaceOp,
  data: { turn: 1, step: 1, message: { id: `message-${seq}`, role: 'developer', source: { kind }, content } },
})
const events = [
  { type: 'tool/call', seq: 1, time: 1, surfaceOp: 'append',
    data: { turn: 1, step: 1, callId, name: 'bash', arguments: '{"command":"printf fixture"}' } },
  developer(2, 'acp-bridge', [], { op: 'replace', startSeq: 0, endSeq: 0 }),
  developer(3, 'acp-bridge', text('Real bridge context')),
  developer(4, 'agent-instructions', text('Real agent context')),
  developer(5, 'session-reference', []),
  { type: 'tool/result', seq: 6, time: 6, surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId }, content: text('fixture') } } },
]

test('a plain ACP task omits only the empty bridge marker from native Chat', async t => {
  const browser = browserFixture(t)
  const { window, load, cleanups } = browser
  const { ConversationEventRegistry, ConversationViewRegistry, ConversationGroupRegistry, ConversationNodeAssembler,
    inspectSystemPrompt } =
    load('@deepseek-ai/dsh-client-ui-conversation', [
      'ConversationEventRegistry', 'ConversationViewRegistry', 'ConversationGroupRegistry', 'ConversationNodeAssembler',
      'inspectSystemPrompt',
    ])
  const { registerConversationNodes } = load('@deepseek-ai/dsh-client-ui-chat', ['registerConversationNodes'])
  const ctx = new browser.seeds['@deepseek-ai/cordis'].Context()
  cleanups.push(() => ctx.fiber.dispose())
  const definitions = new ConversationEventRegistry(ctx)
  const views = new ConversationViewRegistry(ctx)
  const groups = new ConversationGroupRegistry(ctx, views)
  const uiConversation = { events: definitions, views, groups, inspectSystemPrompt }
  registerConversationNodes({ uiConversation })

  function project(records) {
    const assembler = new ConversationNodeAssembler(definitions, views, groups)
    assembler.replaceWindow(records.map(event => ({ type: 'event', event })), false)
    assembler.activateTarget('chat')
    assembler.flush()
    return Array.from(assembler.get('chat').nodes.values(), ({ anchorSeq, kind, data }) => ({
      anchorSeq, kind, content: data.content ?? data.root?.content, tool: data.root?.name,
    }))
  }
  const stock = project(events)
  assert.deepEqual(stock.filter(row => row.kind === 'context').map(row => row.anchorSeq), [2, 3, 4, 5])
  assert.deepEqual(stock.find(row => row.kind === 'tool-call')?.content, text('fixture'))

  let client
  window.__ModuleLoader__ = { load: ({ id, factory }) => {
    if (id === '@automagik/bots-dsh') client = factory(name => browser.seeds[name] ?? load(name))
  } }
  browser.evaluate(await bundleClient())
  window.localStorage.setItem(STORAGE.agentSessions, JSON.stringify([task]))
  const sessions = source({ phase: 'ready', byId: { [task]: { id: task, retainedBy: { mainView: 1 } } } })
  client.apply({
    uiConversation,
    sessions: { list: sessions },
    uiWorkspace: {},
    layout: { panelInfo: source({}) },
    theme: { overrideTokens: () => () => {} },
    slots: { inject: () => () => {} },
    get: () => undefined,
    inject: () => ({ dispose() {} }),
    effect(fn, label) {
      if (['ds-bot: agent surface', 'ds-bot: surface'].includes(label)) cleanups.push(fn())
    },
  })
  const { actions, hooks } = client.omni.face()
  assert.equal(hooks.surface.getSnapshot().plain, true)
  assert.equal(window.document.documentElement.hasAttribute(CONVERSATION_MARK), false)
  const expected = stock.filter(row => row.anchorSeq !== 2)
  assert.deepEqual(project(events), expected)
  actions.setSurface('agent')
  assert.deepEqual(project(events), expected)
  actions.setSurface('bot')
  assert.deepEqual(project(events), expected)
})
