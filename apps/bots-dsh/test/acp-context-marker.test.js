import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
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
  { type: 'assistant/message', seq: 1, time: 1, surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { role: 'assistant',
      source: { kind: 'model', provider: 'acp-claude', bridge: true, synthetic: 'acp-bridge' },
      content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{"command":"printf fixture"}' }],
    } } },
  { type: 'tool/call', seq: 2, time: 2, surfaceOp: 'append',
    data: { turn: 1, step: 1, callId, name: 'bash', arguments: '{"command":"printf fixture"}' } },
  { ...developer(3, 'acp-bridge', [], { op: 'replace', startSeq: 1, endSeq: 1 }), sourceEventSeqs: [1] },
  developer(4, 'acp-bridge', text('Real bridge context')),
  developer(5, 'agent-instructions', text('Real agent context')),
  developer(6, 'skill-invocation', text('Real skill context')),
  developer(7, 'session-reference', text('Real session reference')),
  developer(8, 'session-reference', []),
  { type: 'tool/result', seq: 9, time: 9, surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId }, content: text('fixture') } } },
]

test('a plain ACP task omits only the empty bridge marker from native Chat', async t => {
  const browser = browserFixture(t)
  const { window, load, cleanups } = browser
  if (window.document.readyState !== 'complete') {
    await new Promise(resolve => window.addEventListener('load', resolve, { once: true }))
  }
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
  const contextRows = rows => rows.filter(row => row.kind === 'context').map(row => row.anchorSeq)
  assert.deepEqual(contextRows(stock), [3, 4, 5, 6, 7, 8])
  assert.deepEqual(stock.find(row => row.kind === 'tool-call')?.content, text('fixture'))

  let client
  window.__ModuleLoader__ = { load: ({ id, factory }) => {
    if (id === '@automagik/bots-dsh') client = factory(name => browser.seeds[name] ?? load(name))
  } }
  browser.evaluate(readFileSync(new URL('../client.js', import.meta.url), 'utf8'))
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
  const expected = stock.filter(row => !(row.kind === 'context' && row.anchorSeq === 3))
  const fixed = project(events)
  assert.deepEqual(fixed, expected)
  t.diagnostic(`Native Chat context event sequences: before [${contextRows(stock)}], after [${contextRows(fixed)}]; Bash result preserved`)
  actions.setSurface('agent')
  assert.deepEqual(project(events), expected)
  actions.setSurface('bot')
  assert.deepEqual(project(events), expected)
})
