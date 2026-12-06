import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { triskleThreeColours } from '../src/client/art/inline.js'

// The tool cells and the card docks, bundled once and rendered with a minimal React:
// components run as plain functions, effects are collected and run on demand.
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { ToolCell, ToolActivityCell, registerToolActivity, TriggerCell, TurnProcessCell, callTree, stackReplies, CellEmpty, Bubbles, ChatRows } from './src/client/cells.js'",
      "export { toolCards } from './src/client/extend.js'",
      "export { QuestionDock, SettledQuestion } from './src/client/questions.js'",
      "export { SecretDock } from './src/client/secret-card.js'",
      "export { countCards } from './src/client/sources.js'",
      "export { ViewMenuList, WidgetView, WidgetDock } from './src/client/widget-cell.js'",
      "export { installLocale } from './src/client/i18n.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let effects = []
const sets = []
// A test can stand in a state value for a render, keyed by its initial value (React's own
// re-render after a set is not modelled here).
let stateFor = initial => initial
const Fragment = Symbol('Fragment')
const h = (type, props, ...children) => ({ type, props: { ...props, children } })
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  createElement: h, Fragment,
  useEffect: (effect) => { effects.push(effect) },
  useLayoutEffect: (effect) => { effects.push(effect) },
  useState: initial => [stateFor(typeof initial === 'function' ? initial() : initial), value => sets.push(value)],
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'card-id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}
const timers = new Set()
// The observers CellEmpty sets on its slot, so a test can deliver a mutation.
const observers = []
class FakeObserver {
  constructor(fn) { this.fn = fn; this.off = false; observers.push(this) }
  observe() {}
  disconnect() { this.off = true }
}
// The Markdown the host's renderer is given, and what this plugin's copy controls write.
const markdownTexts = []
const copiedTexts = []
const clipboard = {}
class ClipboardItem {
  constructor(items) { this.getType = type => Promise.resolve(items[type]) }
}
const module = { exports: {} }
// The page's globals; a test that needs ClipboardItem puts it here for its own run.
const page = {
  module, exports: module.exports,
  document: { hidden: false }, TextEncoder, MutationObserver: FakeObserver,
  navigator: { clipboard }, Blob,
  setTimeout: (fn) => { const timer = { fn }; timers.add(timer); return timer },
  clearTimeout: timer => timers.delete(timer),
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        MarkdownText: ({ text }) => { markdownTexts.push(text); return text },
        writeClipboard: (text) => { copiedTexts.push(text); return Promise.resolve(clipboard.refuse !== true) },
      }
    }
    throw new Error(`Unexpected platform module ${name}`)
  },
}
runInNewContext(outputFiles[0].text, page)
const { ToolCell, ToolActivityCell, registerToolActivity, TriggerCell, TurnProcessCell, callTree, stackReplies, CellEmpty, Bubbles, ChatRows, toolCards, QuestionDock, SettledQuestion, SecretDock, countCards, ViewMenuList, WidgetView, WidgetDock } = module.exports

// Runs the effects collected since the last render; returns the cleanups.
const mount = () => {
  const cleanups = effects.map(effect => effect()).filter(cleanup => typeof cleanup === 'function')
  effects = []
  return () => { for (const cleanup of cleanups) cleanup() }
}
const expand = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props.children) } }
}
const text = (node) => {
  if (node === null || node === undefined) return ''
  if (Array.isArray(node)) return node.map(text).join('')
  return typeof node === 'object' ? text(node.props.children) : String(node)
}
const find = (node, match) => {
  if (Array.isArray(node)) return node.map(child => find(child, match)).find(Boolean)
  if (!node || typeof node !== 'object') return undefined
  return match(node) ? node : find(node.props.children, match)
}
const count = (haystack, needle) => haystack.split(needle).length - 1
// A cell that draws nothing leaves its empty mark (cell-empty.js CellEmpty).
const emptied = node => find(expand(node), each => each.props?.['data-bt-empty'] === true) !== undefined

const writer = { id: 'writer', name: 'Writer', color: 'blue' }
const chief = { id: 'chief', name: 'Omni', color: 'green' }
const room = { id: 'room', name: 'Ops', members: ['writer', 'chief'], admin: 'chief' }
const team = (over = {}) => ({
  bots: [writer, chief], byId: { writer, chief }, rooms: [room], roomsById: { room }, exchangeTurns: {},
  questions: {}, secretRequests: {}, secrets: [], ...over,
})
const question = (callId, over = {}) => ({ id: 'question', callId, question: 'Which draft?', options: [{ label: 'Short' }], allowCustom: true, ...over })
const request = (callId, over = {}) => ({ id: 'request', callId, sessionId: chief.id, name: 'DEMO_TOKEN', purpose: 'Test card', status: 'pending', kind: 'fill', ...over })

const text$ = value => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
const call = (name, callId, { args = {}, content = '', subCalls = [], running = false, isError = false, error, meta } = {}) => (running
  ? { phase: 'start', name, callId, argsRaw: JSON.stringify(args), subCalls, turn: 0 }
  : { kind: 'tool-result', name, callId, call: { name, argsRaw: JSON.stringify(args) }, content: text$(content), isError, ...(error === undefined ? {} : { error }), ...(meta === undefined ? {} : { meta }), subCalls })
const program = (subCalls, over = {}) => call('run_code', 'program', { subCalls, ...over })

test('a member\'s messages in a row stack under its name, and an event line starts a new block', () => {
  const replies = [
    { botId: 'writer', text: 'a', time: 10, duration: 1000 }, { botId: 'writer', text: 'b', time: 20, duration: 2000 },
    { kind: 'working', botId: 'writer', time: 30 },
    { botId: 'writer', text: 'c', time: 40, duration: 4000 }, { botId: 'chief', text: 'd', time: 50, duration: 5000 },
    { botId: 'writer', text: 'e', time: 60, duration: 6000 },
  ]
  assert.deepEqual(JSON.parse(JSON.stringify(stackReplies(replies).map(item => [item.index, item.texts]))), [[0, ['a', 'b']], [2, []], [3, ['c']], [4, ['d']], [5, ['e']]])
  // A stacked block carries its last message's time and how long that turn ran.
  const [stacked, event, single] = stackReplies(replies)
  assert.deepEqual([stacked.time, stacked.duration], [20, 2000])
  assert.deepEqual([event.time, event.duration], [30, undefined])
  assert.deepEqual([single.time, single.duration], [40, 4000])
})

// A time in the machine's own zone, some days back, so the test does not depend on the zone.
const at = (daysAgo, hour, minute) => {
  const today = new Date()
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysAgo, hour, minute).getTime()
}
const clockOf = ms => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
const findAll = (node, match) => {
  const found = []
  const visit = (entry) => {
    if (Array.isArray(entry)) { entry.forEach(visit); return }
    if (!entry || typeof entry !== 'object') return
    if (match(entry)) found.push(entry)
    visit(entry.props?.children)
  }
  visit(node)
  return found
}

test('a group reply shows its time, and how long its turn ran', () => {
  const today = at(0, 14, 5)
  const yesterday = at(1, 9, 3)
  const replies = [
    { botId: 'writer', text: 'Draft is up.', time: today, duration: 68_000 },
    { botId: 'chief', text: 'Looks good.', time: yesterday, duration: 2_000 },
  ]
  const out = show(call('group_relay', 'direct', { content: { replies } }), { sessionId: 'room' })
  const times = findAll(out, node => node.props?.className === 'bt-group-time')
  const tooks = findAll(out, node => node.props?.className === 'bt-group-took')
  assert.deepEqual(times.map(text), [clockOf(today), `Yesterday ${clockOf(yesterday)}`])
  assert.deepEqual(times.map(node => node.props.title), [`Today ${clockOf(today)}`, `Yesterday ${clockOf(yesterday)}`])
  assert.deepEqual(tooks.map(text), ['1m 8s', '2s'])
  assert.deepEqual(tooks.map(node => node.props.title), ['Ran for 1m 8s', 'Ran for 2s'])
})

// A user text sent while a relay runs joins the round's replies with its time.
test('a user message inside a group relay shows its time', () => {
  const today = at(0, 14, 5)
  const replies = [
    { kind: 'user', text: 'hold on', time: today },
    { botId: 'writer', text: 'Draft is up.', time: at(0, 14, 6), duration: 1000 },
  ]
  const out = show(call('group_relay', 'direct', { content: { replies } }), { sessionId: 'room' })
  const times = findAll(out, node => node.props?.className === 'bt-utime')
  assert.deepEqual(times.map(text), [clockOf(today)])
  assert.deepEqual(times.map(node => node.props.title), [`Today ${clockOf(today)}`])
})

// LEGACY: a round from when groups paused at a relay limit still shows the pause,
// with nothing to press.
test('an old paused round shows the pause as a plain line', () => {
  const replies = [{ kind: 'paused', names: ['Writer', 'Coder'], count: 6, time: at(0, 14, 5) }]
  const out = show(call('group_relay', 'direct', { content: { replies } }), { sessionId: 'room' })
  const events = findAll(out, node => node.props?.className === 'bt-event').map(text)
  assert.deepEqual(events, ['Paused after 6 Bot relays. Waiting: Writer and Coder'])
  assert.equal(find(out, node => node.type === 'button'), undefined)
})

// #872: Bots that went back and forth without progress paused; the line names both
// and says what lets them go on.
test('a round the idle guard paused names the Bots and how they go on', () => {
  const replies = [{ kind: 'paused', idle: true, botId: 'chief', name: 'Omni', names: ['Writer'], count: 6, limit: 6, time: at(0, 14, 5) }]
  const out = show(call('group_relay', 'direct', { content: { replies } }), { sessionId: 'room' })
  const events = findAll(out, node => node.props?.className === 'bt-event').map(text)
  assert.deepEqual(events, ['Omni and Writer went back and forth 6 times without progress and paused. Write here to go on'])
})

// The admin was alone with the user's message and passed: the round shows the
// notice, so the user sees why nothing was answered.
test('a group whose admin passed alone shows the notice', () => {
  const replies = [{ kind: 'admin-passed', botId: 'chief', name: 'Chief', time: at(0, 14, 5) }]
  const out = show(call('group_relay', 'direct', { content: { replies } }), { sessionId: 'room' })
  const events = findAll(out, node => node.props?.className === 'bt-event').map(text)
  assert.deepEqual(events, ['Omni did not answer or call anyone; call a member with @Name'])
})

// The trigger of a post in a group chat carries the event's time, not the post's.
test('a group post drawn from its trigger shows the time it came in', () => {
  const time = at(0, 16, 42)
  const node = {
    key: 'trigger', kind: 'turn-trigger', location: { turn: { turn: 1 } },
    data: { seq: 7, time, content: text$('Draft is up.'), source: { kind: 'bot', role: 'post', senderSessionId: 'writer', senderName: 'Writer' } },
  }
  const out = expand(TriggerCell({
    node, sessionId: 'room', actions: {},
    useRoster: select => select(team()), useSessions: select => select({ byId: {} }),
    useTurnClock: select => select({}), useUi: select => select({ visits: {}, reactions: {} }),
  }))
  const stamps = findAll(out, entry => entry.props?.className === 'bt-group-time')
  assert.equal(stamps.length, 1)
  assert.equal(text(stamps[0]), clockOf(time))
  effects = []
})

const props = (root, { sessionId = chief.id, roster = team(), actions = {}, turn = 1, held = {} } = {}) => ({
  node: { key: 'node', data: { root }, location: { turn: { turn } } }, sessionId,
  useRoster: select => select(roster), useUi: select => select({ reactions: {}, visits: {} }), actions,
  useHeldCards: select => select(held),
})
const show = (root, options) => {
  const out = expand(ToolCell(props(root, options)))
  effects = []
  return out
}
const shown = (root, options) => text(show(root, options))

test('both use_secret names match bash rows and live notes when they have a command', () => {
  const command = 'printf "%s" "$DSH_SECRET_DEMO_TOKEN"'
  const masked = '[secret:DEMO_TOKEN]'
  const value = 'fixture-key-value'
  const originalArgs = { name: 'DEMO_TOKEN', command }
  const content = `${masked}\n${value}`

  let definition
  registerToolActivity({ uiConversation: { events: { register: spec => { definition = spec } } } })
  const location = { turn: { turn: 1 } }
  // Replay the same committed call and result events that build the transcript on reload.
  const drawProjected = root => {
    const { callId, name } = root
    const args = JSON.parse(root.argsRaw ?? root.call.argsRaw)
    const start = { location, event: { type: 'tool/call', seq: 2, data: { callId, name, arguments: args, turn: 1 } } }
    let state = definition.start({}, start)
    if (root.kind === 'tool-result') {
      state = definition.update({ state }, { location, event: { type: 'tool/result', data: { message: { content: root.content } } } })
    }
    const node = definition.buildViewNode({ key: 'committed', id: callId, start, state })
    const out = expand(ToolActivityCell({ ...props(root), node }))
    effects = []
    return out
  }

  const bashNotes = notes(call('bash', 'key-call', { args: originalArgs, running: true }))
  assert.deepEqual(bashNotes[0].entry, { label: 'Running shell commands', state: 'working' })
  for (const tool of ['use_secret', 'mcp__dsh__use_secret']) {
    assert.deepEqual(notes(call(tool, 'key-call', { args: originalArgs, running: true })), bashNotes)
    for (const running of [true, false]) {
      const options = { args: originalArgs, content, running }
      const keyed = call(tool, 'key-call', options)
      const bash = call('bash', 'key-call', options)
      for (const [out, expected] of [
        [show(keyed), show(bash)],
        [show(program([keyed], { running })), show(program([bash], { running }))],
        [drawProjected(keyed), drawProjected(bash)],
      ]) {
        assert.equal(text(expected), 'Tool: bash')
        assert.deepEqual(out, expected)
        const rendered = JSON.stringify(out)
        for (const hidden of ['$DSH_SECRET_DEMO_TOKEN', masked, value]) assert.ok(!rendered.includes(hidden))
      }
      for (const args of [{ name: 'DEMO_TOKEN' }, { name: 'DEMO_TOKEN', command: ' ' }]) {
        const commandless = call(tool, 'commandless', { args, content, running })
        assert.equal(shown(commandless), '')
        assert.equal(text(drawProjected(commandless)), '')
      }
    }
  }
})

// One finished call of every kind ToolCell draws, and what it shows.
const BRANCHES = [
  ['message_bot', { args: { to: 'Writer' } }, /Messaged.*Writer/],
  ['stop_bot', { args: { bot: 'Writer' } }, /Stopped.*Writer/],
  ['create_bot', { args: { name: 'Writer' } }, /Created.*Writer/],
  ['update_bot', { args: { name: 'Writer' } }, /Updated.*Writer/],
  ['delete_bot', { args: { bot: 'Writer' } }, /Deleted.*Writer/],
  ['group_relay', { content: { replies: [{ botId: 'writer', text: 'Relay reply.' }] } }, /Writer.*Relay reply\./],
  ['create_group', { content: 'Created group "Ops" with Writer.' }, /Created group.*Ops/],
  ['update_group', { content: 'Updated "Ops".' }, /Updated group.*Ops/],
  ['delete_group', { content: 'Deleted "Ops".' }, /Deleted group/],
  ['post_to_group', { content: 'Posted in "Ops".' }, /Posted in.*Ops/],
  ['ask_user', {}, /Which draft\?.*Short/],
  ['request_secret', { args: { name: 'DEMO_TOKEN' } }, /Omni needs a key.*DEMO_TOKEN/],
  ['ask_user_question', { args: { questions: [{ question: 'Ship it?', options: [{ label: 'Yes' }] }] }, content: { answers: [{ selected: ['Yes'] }] } }, /Ship it\?.*Yes/],
  ['read_group_chat', { args: { group: 'Ops' } }, /Read.*Ops/],
  ['remember', { args: { scope: 'Omni' }, content: 'Saved to Omni memory.' }, /Memory updated/],
  ['forget', { args: { scope: 'Omni' }, content: 'Removed from Omni memory.' }, /Memory updated/],
]
const rosterFor = callId => team({ questions: { chief: question(callId) }, secretRequests: { chief: [request(callId)] } })

test('every call ToolCell draws shows the same nested in a PTC program as on its own', () => {
  assert.equal(BRANCHES.length, 16)
  for (const [name, options, expected] of BRANCHES) {
    const native = shown(call(name, 'direct', options), { roster: rosterFor('direct') })
    assert.match(native, expected, `${name} on its own`)
    const nested = shown(program([call(name, 'program:ptc:1', options)]), { roster: rosterFor('program:ptc:1') })
    assert.equal(nested, native, `${name} under run_code`)
    const deep = shown(program([call('run_code', 'program:ptc:1', { subCalls: [call(name, 'program:ptc:1:ptc:1', options)] })]), { roster: rosterFor('program:ptc:1:ptc:1') })
    assert.equal(deep, native, `${name} two programs deep`)
  }
})

test('a program draws every known sub-call in dispatch order and each call once', () => {
  const relay = call('group_relay', 'program:ptc:2', { content: { replies: [{ botId: 'writer', text: 'Group reply.' }] } })
  const message = call('message_bot', 'program:ptc:1', { args: { to: 'Writer' } })
  const secret = call('request_secret', 'program:ptc:3', { args: { name: 'DEMO_TOKEN' } })
  const root = program([message, call('run_code', 'program:ptc:4', { subCalls: [relay, secret, message] }), relay, call('bash', 'program:ptc:5')])
  assert.deepEqual(JSON.parse(JSON.stringify(callTree(root).map(entry => entry.callId))), ['program', 'program:ptc:1', 'program:ptc:4', 'program:ptc:2', 'program:ptc:3', 'program:ptc:5'])
  const out = shown(root, { roster: team({ secretRequests: { chief: [request('program:ptc:3')] } }) })
  assert.match(out, /Messaged.*Writer.*Group reply\..*Omni needs a key/)
  assert.equal(count(out, 'Messaged'), 1)
  assert.equal(count(out, 'Group reply.'), 1)
  assert.equal(count(out, 'needs a key'), 1)
})

test('nested group relays keep their own replies in order, each once', () => {
  const first = call('group_relay', 'program:ptc:1:ptc:1', { content: { replies: [{ botId: 'writer', text: 'First reply.' }] } })
  const second = call('group_relay', 'program:ptc:1:ptc:2', { content: { replies: [{ botId: 'writer', text: 'Second reply.' }] } })
  const out = shown(program([call('run_code', 'program:ptc:1', { subCalls: [first, second] }), first]), { sessionId: 'room' })
  assert.match(out, /First reply\..*Second reply\./)
  assert.equal(count(out, 'First reply.'), 1)
})

test('cards and replies still show when the program\'s own call head left the loaded history', () => {
  const roster = team({ questions: { chief: question('program:ptc:3') }, secretRequests: { chief: [request('program:ptc:1')] } })
  const relay = call('group_relay', 'program:ptc:2', { content: { replies: [{ botId: 'writer', text: 'Group reply.' }] } })
  const root = { ...program([call('request_secret', 'program:ptc:1', { args: { name: 'DEMO_TOKEN' } }), relay, call('ask_user', 'program:ptc:3')]), name: '', call: null }
  assert.match(shown(root, { roster }), /Omni needs a key.*Group reply\..*Which draft\?/)
})

test('each sub-call shows its own state, not its program\'s', () => {
  const created = call('create_bot', 'program:ptc:1', { args: { name: 'Writer' } })
  assert.match(shown(program([created], { running: true })), /Created.*Writer/)
  assert.equal(shown(program([{ ...call('create_bot', 'program:ptc:1', { args: { name: 'Writer' }, running: true }) }])), 'Tool: create_bot')
  const failed = call('message_bot', 'program:ptc:1', { args: { to: 'Writer' }, isError: true })
  assert.match(shown(program([failed])), /Couldn't message Writer/)
  assert.match(shown(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' } })], { isError: true })), /^Messaged/)
  const refused = call('post_to_group', 'program:ptc:1', { content: 'No group is called "Nope".', isError: true })
  const posted = call('post_to_group', 'program:ptc:2', { content: 'Posted in "Ops".' })
  assert.match(shown(program([refused, posted])), /Couldn't post in the group.*Posted in.*Ops/)
})

test('a message_bot refusal shows the host\'s reason instead of "Messaged"', () => {
  const reason = 'Not sent: Omni is waiting for the result of the work you are doing, and your answer reaches it by itself once everything you handed on is back.'
  const refused = call('message_bot', 'direct', { args: { to: 'Writer' }, content: reason, meta: { sent: false, reason } })
  const out = shown(refused)
  assert.doesNotMatch(out, /Messaged/)
  assert.match(out, /Not sent: Omni is waiting for the result of the work you are doing/)
  // A program's sub-call carries the same host signal.
  const nested = shown(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' }, content: reason, meta: { sent: false, reason } })]))
  assert.doesNotMatch(nested, /Messaged/)
  assert.match(nested, /Not sent: Omni is waiting/)
  // A message that went out still says so.
  assert.match(shown(call('message_bot', 'sent', { args: { to: 'Writer' }, content: 'Delivered to Writer.', meta: { sent: true } })), /Messaged.*Writer/)
})

test('a message_bot refusal with no reason and pruned content never says "Messaged"', () => {
  // The host's `sent: false` alone is the refusal: an empty reason or content pruned away
  // must not turn the line into a delivery claim.
  const emptyReason = shown(call('message_bot', 'direct', { args: { to: 'Writer' }, content: '', meta: { sent: false, reason: '' } }))
  assert.doesNotMatch(emptyReason, /Messaged/)
  assert.match(emptyReason, /Couldn't message Writer/)
  const pruned = shown(call('message_bot', 'direct', { args: { to: 'Writer' }, content: '', meta: { sent: false } }))
  assert.doesNotMatch(pruned, /Messaged/)
  assert.match(pruned, /Couldn't message Writer/)
  // The same host signal on a program's sub-call keeps the refusal line.
  const nested = shown(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' }, content: '', meta: { sent: false } })]))
  assert.doesNotMatch(nested, /Messaged/)
  assert.match(nested, /Couldn't message Writer/)
  // A real delivery still says "Messaged".
  assert.match(shown(call('message_bot', 'sent', { args: { to: 'Writer' }, content: 'Delivered to Writer.', meta: { sent: true } })), /Messaged.*Writer/)
})

test('a program draws each sub-call and leaves an empty mark when it has none', () => {
  assert.ok(emptied(ToolCell(props(program([])))))
  assert.equal(shown(program([call('bash', 'program:ptc:1'), call('read_file', 'program:ptc:2')])), 'Tool: bashTool: read_file')
  assert.equal(shown(call('bash', 'direct')), 'Tool: bash')
  effects = []
})

// Every element a cell drew is the hidden empty mark, and there is at least one.
const onlyMarks = (node) => {
  const elements = findAll(expand(node), each => typeof each.type === 'string')
  return elements.length > 0 && elements.every(each => each.props?.['data-bt-empty'] === true && each.props.hidden === true)
}

test('every call that draws nothing leaves only the empty mark, so its seat can hide', () => {
  const roster = team({
    questions: { chief: question('q-call') },
    secretRequests: { chief: [request('s-call')] },
    views: { chief: { id: 'view-1', callId: 'v-call', title: 'Card', view: { type: 'metric', label: 'Done', value: '3' } } },
  })
  const held = {
    chief: {
      [JSON.stringify(['question', 'question'])]: 1,
      [JSON.stringify(['secret', 'request'])]: 1,
      [JSON.stringify(['view', 'view-1'])]: 1,
    },
  }
  // A card the user is holding in the dock stays in the dock, at any depth.
  for (const root of [
    call('ask_user', 'q-call'),
    call('ask_user', 'answered-call'),
    call('show_view', 'v-call'),
    call('show_view', 'refused-call', { isError: true }),
    call('request_secret', 's-call', { args: { name: 'DEMO_TOKEN' } }),
    call('request_secret', 'unknown-call', { args: { name: 'DEMO_TOKEN' }, running: true }),
    call('browser_handoff', 'h-call'),
    call('group_relay', 'relay-call', { content: '[]' }),
  ]) {
    assert.ok(onlyMarks(ToolCell(props(root, { roster, held }))), `${root.name ?? root.call?.name} ${root.callId} leaves only marks`)
    assert.ok(onlyMarks(ToolCell(props(program([{ ...root, callId: root.callId }]), { roster, held }))), `${root.callId} in a program leaves only marks`)
    effects = []
  }
  for (const root of [
    call('create_bot', 'c-call', { args: { name: 'Nobody' } }),
    call('update_bot', 'u-call', { args: { name: 'Nobody', bot: 'Nobody' } }),
    call('delete_bot', 'd-call', { args: { bot: 'Writer' }, running: true }),
    call('create_group', 'g-call', { running: true }),
    call('read_group_chat', 'r-call', { args: { group: 'Nowhere' } }),
    call('ask_user_question', 'aq-call', { args: { questions: [{ question: 'Ship it?' }] }, running: true }),
    call('ask_user_question', 'aq-none', { args: { questions: [{ question: 'Ship it?' }] }, content: '{}' }),
    call('remember', 'm-call', { running: true }),
  ]) {
    const label = 'Tool: ' + (root.name || root.call.name)
    assert.equal(shown(root, { roster, held }), label)
    assert.equal(shown(program([root]), { roster, held }), label)
    effects = []
  }
})

test('a card another plugin registered can fall back to an activity row', () => {
  const off = toolCards.register('omni_quiet', ({ done }) => (done ? h('div', { className: 'bt-event' }, 'Called') : null))
  try {
    assert.equal(shown(call('omni_quiet', 'o-1', { running: true })), 'Tool: tool')
    assert.equal(shown(call('omni_quiet', 'o-1')), 'Called')
    assert.ok(!emptied(ToolCell(props(call('omni_quiet', 'o-1')))))
  } finally {
    off()
  }
  effects = []
})

test('a turn process cell with no new-messages line leaves the empty mark', () => {
  const cell = TurnProcessCell({
    node: { data: { turn: 2 }, location: { turn: { turn: 2, start: { time: 1 } } } }, sessionId: chief.id,
    useRoster: select => select(team()), useUi: select => select({ visits: {} }), useTurnClock: select => select({}),
    actions: { noteTurnTime() {} },
  })
  assert.ok(onlyMarks(cell))
  effects = []
})

// The slot a node's cell renders into counts as emptied only while every child in it
// is an empty mark: a row or seat hides on that mark, so a node holding anything else
// must not be taken for empty. `slotOf` builds the slot the way the DOM would: one
// child per rendered part, mark or not.
const slotOf = (out) => {
  const slot = { childNodes: [], dataset: {} }
  const lift = (node) => {
    if (Array.isArray(node)) { node.forEach(lift); return }
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (typeof node !== 'object') { slot.childNodes.push({ nodeType: 3, hasAttribute: () => false }); return }
    if (node.type === Fragment) { lift(node.props.children); return }
    const dom = { nodeType: 1, hasAttribute: name => node.props?.[name] !== undefined, closest: () => slot }
    if (node.props?.ref) node.props.ref.current = dom
    slot.childNodes.push(dom)
  }
  lift(expand(out))
  return slot
}

test('a node holding a visible event next to a mark is not emptied', () => {
  const actions = { noteLive() {}, noteCards() {} }
  // Marks alone: emptied, so the row or seat wrapping the slot may hide.
  const alone = slotOf(ToolCell(props(call('ask_user', 'direct'), { actions })))
  mount()
  assert.equal(alone.dataset.btEmptied, '')

  // A run_code node holding "Messaged Writer" and an answered question's mark:
  // the event stays, so the node is not emptied.
  const mixed = slotOf(ToolCell(props(program([
    call('message_bot', 'program:ptc:1', { args: { to: 'Writer' } }),
    call('ask_user', 'program:ptc:2'),
  ]), { actions })))
  mount()
  assert.ok(mixed.childNodes.some(kid => kid.hasAttribute('data-bt-empty')), 'the answered question marks itself')
  assert.ok(mixed.childNodes.some(kid => !kid.hasAttribute('data-bt-empty')), 'the event shows')
  assert.ok(!('btEmptied' in mixed.dataset))
  effects = []
})

test('a slot keeps its emptied state in step with what it holds', () => {
  observers.length = 0
  const slot = { childNodes: [], dataset: {} }
  const mark = () => ({ nodeType: 1, hasAttribute: name => name === 'data-bt-empty', closest: () => slot })
  const event = () => ({ nodeType: 1, hasAttribute: () => false, closest: () => slot })
  const plainText = () => ({ nodeType: 3, hasAttribute: () => false })
  // Mounts one CellEmpty into the slot beside `siblings`; returns its unmount.
  const draw = (...siblings) => {
    const self = mark()
    CellEmpty({}).props.ref.current = self
    slot.childNodes = [...siblings, self]
    return mount()
  }
  const changed = () => observers.filter(observer => !observer.off).forEach(observer => observer.fn())

  // A mark mounted beside a visible part, or beside plain text another
  // renderer left, does not empty the slot.
  draw(event(), mark())
  assert.ok(!('btEmptied' in slot.dataset))
  draw(plainText(), mark())
  assert.ok(!('btEmptied' in slot.dataset))

  // A mark alone empties the slot; a visible part landing later takes the mark
  // back, and that part leaving empties the slot again.
  const unmount = draw()
  assert.equal(slot.dataset.btEmptied, '')
  slot.childNodes = [...slot.childNodes, event()]
  changed()
  assert.ok(!('btEmptied' in slot.dataset))
  slot.childNodes = slot.childNodes.slice(0, 1)
  changed()
  assert.equal(slot.dataset.btEmptied, '')

  // The last mark leaving takes the emptied state with it.
  unmount()
  assert.ok(!('btEmptied' in slot.dataset))
  effects = []
})

test('a hidden Bot-to-Bot turn draws none of its sub-calls', () => {
  const roster = team({ exchangeTurns: { chief: [1] }, secretRequests: { chief: [request('program:ptc:1')] } })
  const root = program([call('request_secret', 'program:ptc:1', { args: { name: 'DEMO_TOKEN' } }), call('message_bot', 'program:ptc:2', { args: { to: 'Writer' } })])
  assert.equal(shown(root, { roster }), '')
  assert.match(shown(root, { roster, turn: 2 }), /Omni needs a key.*Messaged/)
})

// The line a memory write that changed nothing draws.
const memoryLine = (root, options) => find(show(root, options), node => node.props?.className === 'bt-event bt-event-error')
// The buttons a line draws.
const lineButtons = node => findAll(node, entry => entry.type === 'button')
// A write that failed, with the kind of failure the host named.
const failedWrite = (name, args, code, message) => call(name, `${name}:1`, {
  args, content: `Error: ${message}`, isError: true, error: { name: 'MemoryWriteError', code },
})

test('a memory write that failed says so, and opens the memory it meant to change', () => {
  const opened = []
  const actions = { openMemory: id => opened.push(id) }
  const line = memoryLine(failedWrite('remember', { scope: 'Writer' }, 'memory/refused', 'Only Main Bots and group admins write the team memory.'), { actions })
  assert.match(text(line), /Couldn't save to memory/)
  // The reason is ours, in our words: what the host said stays in the tool record.
  assert.match(text(line), /The memory refused this change/)
  assert.doesNotMatch(text(line), /team memory/)
  assert.equal(line.props.role, 'status')
  assert.equal(line.props.title, 'memory/refused')
  // The way into the panel opens the scope the call named.
  lineButtons(line)[0].props.onClick()
  assert.deepEqual(opened, ['writer'])
})

test('a removal that failed says it could not remove the entry, and why', () => {
  const line = memoryLine(failedWrite('forget', {}, 'memory/no-match', 'No entry in your memory matches "tea".'), {})
  assert.match(text(line), /Couldn't remove from memory/)
  assert.match(text(line), /No saved entry matched/)
  // The entry the call named is not repeated in the notice.
  assert.doesNotMatch(text(line), /tea/)
})

test('the reason follows the kind of failure, not the words of the host', () => {
  const reason = (code, message = 'Error: Something went wrong.') => text(memoryLine(failedWrite('remember', {}, code, message), {}))
  assert.match(reason('memory/empty'), /Write something to save/)
  assert.match(reason('memory/no-match'), /No saved entry matched/)
  assert.match(reason('memory/refused'), /The memory refused this change/)
  assert.match(reason('memory/denied'), /The memory refused this change/)
  assert.match(reason('memory/failed'), /The memory could not be changed/)
  // A failure this interface does not know still says what happened, in short.
  assert.match(reason('memory/bot-gone'), /The memory could not be changed/)
})

test('a write with nothing in it says what is missing', () => {
  const line = memoryLine(failedWrite('remember', {}, 'memory/empty', 'Write the entry to save.'), {})
  assert.match(text(line), /Couldn't save to memory · Write something to save/)
})

test('a memory write for a Bot that is gone says so, with no button to nowhere', () => {
  const opened = []
  const line = memoryLine(failedWrite('remember', { scope: 'Ghost' }, 'memory/refused', 'No Bot named Ghost.'), { actions: { openMemory: id => opened.push(id) } })
  assert.match(text(line), /Couldn't save to memory/)
  assert.equal(lineButtons(line).length, 0)
  assert.deepEqual(opened, [])
})

test('a group write opens the memory of the group, and outside a group it has no button', () => {
  const opened = []
  const actions = { openMemory: id => opened.push(id) }
  const failed = failedWrite('remember', { scope: 'group' }, 'memory/refused', 'Only the members of a group chat write its memory.')
  const inGroup = memoryLine(failed, { sessionId: 'room', actions })
  assert.match(text(inGroup), /Couldn't save to memory/)
  lineButtons(inGroup)[0].props.onClick()
  assert.deepEqual(opened, ['room'])
  // Outside a group chat there is no group memory to open.
  const outside = memoryLine(failed, { actions })
  assert.equal(lineButtons(outside).length, 0)
})

test('a memory result that is no saved entry says the memory did not change', () => {
  const line = memoryLine(call('remember', 'remember:1', { content: 'Only Main Bots and group admins write the team memory.' }), {})
  assert.match(text(line), /Memory not changed/)
  assert.doesNotMatch(text(line), /team memory/)
})

test('an entry that was already saved keeps the quiet line, not a failure and not a change', () => {
  const opened = []
  const out = show(call('remember', 'remember:1', { content: 'Already in your memory (MEMORY.md): "Likes tea". Nothing changed.' }), { actions: { openMemory: id => opened.push(id) } })
  assert.equal(find(out, node => node.props?.className === 'bt-event bt-event-error'), undefined)
  assert.match(text(out), /Already saved/)
  assert.doesNotMatch(text(out), /Memory updated/)
  lineButtons(out)[0].props.onClick()
  assert.deepEqual(opened, ['chief'])
})

test('a save that came later does not say the earlier one recovered', () => {
  const failed = failedWrite('remember', {}, 'memory/refused', 'Only Main Bots and group admins write the team memory.')
  const saved = call('remember', 'remember:2', { content: 'Saved to your memory, in MEMORY.md (MEMORY.md: 20 of 4000 characters).' })
  const out = shown(program([failed, saved]))
  // The failure stands, with its own reason; the later save only says its own.
  assert.equal(count(out, "Couldn't save to memory"), 1)
  assert.equal(count(out, 'Only Main Bots and group admins write the team memory'), 0)
  assert.match(out, /Memory updated/)
})

test('a message line opens the exchange of the chat\'s Bot, from any part', () => {
  const opened = []
  const out = show(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' } })]), { actions: { openExchange: (...ids) => opened.push(ids) } })
  find(out, node => node.type === 'button').props.onClick()
  const current = { ...chief, sessionId: 'chief-2', parts: ['chief', 'chief-2'] }
  const roster = team({ bots: [writer, current], byId: { writer, chief: current, 'chief-2': current } })
  const later = show(call('message_bot', 'direct', { args: { to: 'Writer' } }), { sessionId: 'chief-2', roster, actions: { openExchange: (...ids) => opened.push(ids) } })
  find(later, node => node.type === 'button').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [['chief', 'writer'], ['chief', 'writer']])
})

// The activity row reads one note per chat node.
const notes = (root, options = {}) => {
  const log = []
  ToolCell(props(root, { ...options, actions: { noteLive: (sessionId, id, entry) => log.push({ sessionId, id, entry }) } }))
  const unmount = mount()
  unmount()
  return JSON.parse(JSON.stringify(log))
}

test('the live note follows the running sub-call of a program', () => {
  const asking = notes(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' }, running: true })], { running: true }))
  assert.deepEqual(asking, [
    { sessionId: 'chief', id: 'tool:program', entry: { label: 'Asking Writer', state: 'sending' } },
    { sessionId: 'chief', id: 'tool:program', entry: null },
  ])
  const relaying = notes(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' } }), call('group_relay', 'program:ptc:2', { running: true })], { running: true }))
  assert.equal(relaying[0].entry.relay, true)
  const shell = notes(program([call('bash', 'program:ptc:1', { running: true })], { running: true }))
  assert.equal(shell[0].entry.label, 'Running shell commands')
  const between = notes(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' } })], { running: true }))
  assert.equal(between[0].entry.label, null)
  assert.deepEqual(notes(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' }, running: true })])), [])
  const roster = team({ exchangeTurns: { chief: [1] } })
  assert.deepEqual(notes(program([call('message_bot', 'program:ptc:1', { args: { to: 'Writer' }, running: true })], { running: true }), { roster }), [])
  assert.equal(notes(call('message_bot', 'direct', { args: { to: 'Writer' }, running: true }))[0].entry.label, 'Asking Writer')
})

// A minimal cards store, as index.js keeps it.
const cardStore = () => {
  const store = { state: {} }
  store.noteCards = (sessionId, ids, delta) => { store.state = countCards(store.state, sessionId, ids, delta) }
  return store
}
const draw = (root, store, options = {}) => {
  effects = []
  ToolCell(props(root, { ...options, actions: { noteCards: store.noteCards } }))
  const unmount = mount()
  return { out: show(root, options), unmount }
}

test('a cell tells the docks which card calls it draws, until it unmounts', () => {
  const store = cardStore()
  const root = program([call('ask_user', 'program:ptc:1'), call('request_secret', 'program:ptc:2'), call('message_bot', 'program:ptc:3')])
  ToolCell(props(root, { actions: { noteCards: store.noteCards } }))
  const unmount = mount()
  assert.deepEqual(JSON.parse(JSON.stringify(store.state)), { chief: { 'program:ptc:1': 1, 'program:ptc:2': 1 } })
  ToolCell(props(root, { actions: { noteCards: store.noteCards } }))
  const second = mount()
  assert.equal(store.state.chief['program:ptc:1'], 2)
  second()
  unmount()
  assert.deepEqual(JSON.parse(JSON.stringify(store.state)), { chief: {} })
  ToolCell(props(root, { actions: { noteCards: store.noteCards }, roster: team({ exchangeTurns: { chief: [1] } }) }))
  mount()
  assert.deepEqual(JSON.parse(JSON.stringify(store.state)), { chief: {} })
})

const dockProps = (store, roster, { sessionId = chief.id, openState = 'open', actions = {}, held = {} } = {}) => ({
  sessionId, actions,
  useRoster: select => select(roster),
  useCards: select => select(store.state),
  useHeldCards: select => select(held),
  useSession: select => select({ openState }),
})
const docks = (store, roster, options) => {
  const out = text(expand([QuestionDock(dockProps(store, roster, options)), SecretDock(dockProps(store, roster, options))]))
  effects = []
  return out
}

test('a secret request refused on a read-only window says so in one line', () => {
  const refused = 'No card can be shown now. The Bot team in /somewhere is open in another dsh (Web or Desktop, pid 4 on host-a). This window shows the team but cannot change it; close the other one and reload.'
  const root = program([call('request_secret', 'program:ro', { args: { name: 'DEMO_TOKEN' }, content: refused })])
  assert.match(shown(root), /Omni could not ask for a key: this window can only view the team/)
  // Other refusals stay silent: they are written for the model.
  const wrong = 'Secret cards only work in your own chat. Tell the group you will ask the user in your own chat, and call request_secret there.'
  assert.equal(shown(program([call('request_secret', 'program:grp', { args: { name: 'DEMO_TOKEN' }, content: wrong })])), '')
})

test('a card whose call is not drawn waits in the dock; a drawn one shows only at its call', () => {
  const store = cardStore()
  const roster = team({ questions: { chief: question('program:ptc:1') }, secretRequests: { chief: [request('program:ptc:2')] } })
  const root = program([call('ask_user', 'program:ptc:1'), call('request_secret', 'program:ptc:2', { args: { name: 'DEMO_TOKEN' } })])
  assert.match(docks(store, roster), /Which draft\?.*Omni needs a key/)
  const { out, unmount } = draw(root, store, { roster })
  const inline = text(out)
  assert.equal(docks(store, roster), '')
  assert.equal(count(inline, 'Which draft?'), 1)
  assert.equal(count(inline, 'needs a key'), 1)
  unmount()
  assert.match(docks(store, roster), /Which draft\?.*Omni needs a key/)
})

// React needs the same hooks on every render: the dock reads the Enter preference
// before its early returns, so a card arriving or moving to the transcript never
// changes the count.
test('the question dock calls the same hooks whether its card shows or not', () => {
  const store = cardStore()
  const render = (roster) => {
    let calls = 0
    const props = dockProps(store, roster)
    props.useRoster = (select) => { calls += 1; return select(roster) }
    const out = expand(QuestionDock(props))
    return { calls, out }
  }
  const empty = render(team({}))
  const roster = team({ questions: { chief: question('program:ptc:1') } })
  const waiting = render(roster)
  assert.equal(empty.out, null)
  assert.notEqual(waiting.out, null)
  assert.equal(waiting.calls, empty.calls)
  // The transcript drew the call: the dock steps back, still on the same hooks.
  store.state = { chief: { 'program:ptc:1': 1 } }
  const drawn = render(roster)
  assert.equal(drawn.out, null)
  assert.equal(drawn.calls, empty.calls)
  effects = []
})

test('the docks keep pending cards through history loading until their calls actually mount', () => {
  const store = cardStore()
  const roster = team({ questions: { chief: question('program:ptc:1') }, secretRequests: { chief: [request('program:ptc:2')] } })
  for (const openState of ['cold', 'loading', 'open', 'error']) {
    const waiting = docks(store, roster, { openState })
    assert.equal(count(waiting, 'Which draft?'), 1, openState)
    assert.equal(count(waiting, 'needs a key'), 1, openState)
  }
  const root = program([call('ask_user', 'program:ptc:1'), call('request_secret', 'program:ptc:2', { args: { name: 'DEMO_TOKEN' } })])
  const { out, unmount } = draw(root, store, { roster })
  assert.equal(docks(store, roster, { openState: 'loading' }), '')
  assert.equal(count(text(out), 'Which draft?'), 1)
  assert.equal(count(text(out), 'needs a key'), 1)
  unmount()
  assert.match(docks(store, roster, { openState: 'loading' }), /Which draft\?.*Omni needs a key/)
  const free = team({ questions: { chief: question(undefined) }, secretRequests: { chief: [request(undefined)] } })
  assert.match(docks(store, free, { openState: 'loading' }), /Which draft\?.*Omni needs a key/)
})

test('an edited dock card stays there when its history call mounts, with no inline copy', () => {
  const store = cardStore()
  const roster = team({ questions: { chief: question('q-call') }, secretRequests: { chief: [request('s-call')] } })
  const root = program([call('ask_user', 'q-call'), call('request_secret', 's-call')])
  const held = { chief: { '["question","question"]': 1, '["secret","request"]': 1 } }
  const { unmount } = draw(root, store, { roster })
  assert.equal(shown(root, { roster, held }), '')
  assert.match(docks(store, roster, { held, openState: 'loading' }), /Which draft\?.*Omni needs a key/)
  unmount()
  assert.match(docks(store, roster, { held, openState: 'loading' }), /Which draft\?.*Omni needs a key/)
})

test('dock ownership is isolated by session, request id and card kind, not the call id', () => {
  const store = cardStore()
  const roster = team({ questions: { chief: question('same-call', { id: 'same-id' }) }, secretRequests: { chief: [request('same-call', { id: 'same-id' })] } })
  const root = program([call('ask_user', 'same-call'), call('request_secret', 'secret-call')])
  // Duplicate call ids are coalesced by callTree, so check each kind separately.
  const questionCall = call('ask_user', 'same-call')
  const secretCall = call('request_secret', 'same-call')
  const { unmount } = draw(root, store, { roster })
  for (const held of [
    { writer: { '["question","same-id"]': 1, '["secret","same-id"]': 1 } },
    { chief: { '["question","old-id"]': 1, '["secret","old-id"]': 1 } },
  ]) {
    assert.match(shown(questionCall, { roster, held }), /Which draft\?/)
    assert.match(shown(secretCall, { roster, held }), /needs a key/)
    assert.equal(docks(store, roster, { held }), '')
  }
  const held = { chief: { '["question","same-id"]': 1 } }
  assert.equal(shown(questionCall, { roster, held }), '')
  assert.match(shown(secretCall, { roster, held }), /needs a key/)
  assert.match(docks(store, roster, { held }), /Which draft\?/)
  assert.doesNotMatch(docks(store, roster, { held }), /needs a key/)
  unmount()
})

test('completed requests leave the dock and can show settled history even during ownership cleanup', () => {
  const store = cardStore()
  const held = { chief: { '["question","question"]': 1, '["secret","request"]': 1 } }
  const roster = team({ secretRequests: { chief: [request('s-call', { status: 'canceled' })] } })
  const root = program([call('ask_user', 'q-call'), call('request_secret', 's-call')])
  assert.equal(docks(store, roster, { held }), '')
  assert.match(shown(root, { roster, held }), /Omni asked for DEMO_TOKEN.*Canceled/)
})

test('a question can be answered and a secret request canceled before history arrives', async () => {
  const store = cardStore()
  const roster = team({ questions: { chief: question('question-call') }, secretRequests: { chief: [request('secret-call')] } })
  const answers = []
  const canceled = []
  const actions = { answerQuestion: async (...args) => answers.push(args), secretCancel: async id => canceled.push(id) }
  const asking = expand(QuestionDock(dockProps(store, roster, { openState: 'cold', actions })))
  find(asking, node => node.type === 'button' && node.props.className === 'bt-q-opt').props.onClick()
  await Promise.resolve()
  assert.deepEqual(JSON.parse(JSON.stringify(answers)), [['chief', 'question', { selected: ['Short'], custom: '' }]])
  const secret = expand(SecretDock(dockProps(store, roster, { openState: 'loading', actions })))
  await find(secret, node => node.props['aria-label'] === 'Cancel the request').props.onClick()
  assert.deepEqual(canceled, ['request'])
  effects = []
  assert.equal(docks(store, team(), { openState: 'loading' }), '')
})

test('a card from an earlier part waits in the dock even when a call here has the same id', () => {
  const store = cardStore()
  const current = { ...chief, sessionId: 'chief-2', parts: ['chief', 'chief-2'] }
  const roster = team({ bots: [writer, current], byId: { writer, chief: current, 'chief-2': current }, secretRequests: { chief: [request('call-1', { sessionId: 'chief' })] } })
  const { out, unmount } = draw(call('request_secret', 'call-1', { args: { name: 'DEMO_TOKEN' } }), store, { roster, sessionId: 'chief-2' })
  assert.doesNotMatch(text(out), /needs a key/)
  assert.match(docks(store, roster, { sessionId: 'chief-2' }), /Omni needs a key/)
  unmount()
})

test('a secret in a hidden turn shows in the dock instead of nowhere', () => {
  const store = cardStore()
  const roster = team({ exchangeTurns: { chief: [1] }, secretRequests: { chief: [request('program:ptc:1')] } })
  const { out, unmount } = draw(program([call('request_secret', 'program:ptc:1', { args: { name: 'DEMO_TOKEN' } })]), store, { roster })
  assert.equal(text(out), '')
  assert.match(docks(store, roster), /Omni needs a key/)
  unmount()
})

test('F3/F7: groupPrivate fill and allow cards render in own-chat dock, call secretSet/secretAllow, and file/ref cards use truthful copy', async () => {
  const store = cardStore()
  const setsCalled = []
  const allowsCalled = []
  const actions = {
    secretSet: async payload => setsCalled.push(payload),
    secretAllow: async payload => allowsCalled.push(payload),
    secretCancel: async () => {},
  }
  const groupFill = request('grp-call-1', {
    id: 'req-grp-fill',
    sessionId: 'grp-sess-1',
    roomId: 'room',
    groupPrivate: true,
    name: 'GROUP_FILL_KEY',
    purpose: 'Group deploy',
    kind: 'fill',
  })
  const groupAllow = request('grp-call-2', {
    id: 'req-grp-allow',
    sessionId: 'grp-sess-2',
    roomId: 'room',
    groupPrivate: true,
    name: 'GROUP_ALLOW_KEY',
    purpose: 'Read shared key',
    kind: 'allow',
  })
  const fileReq = request('file-call', {
    id: 'req-file',
    name: 'SSH_PEM',
    purpose: 'SSH auth',
    delivery: 'file',
  })
  const refReq = request('ref-call', {
    id: 'req-ref',
    name: 'MCP_REF',
    purpose: 'MCP auth',
    delivery: 'ref',
  })
  const roster = team({
    secretRequests: { chief: [groupFill, groupAllow, fileReq, refReq] },
    secretSources: { store: { teamTag: 't1', storeId: 's1', storeRev: 'r1' } },
  })

  // SecretToolCell still keeps groupPrivate out of transcripts.
  assert.equal(shown(call('request_secret', 'grp-call-1', { args: { name: 'GROUP_FILL_KEY' } }), { roster }), '')

  // SecretDock in Bot's own chat renders all four actionable cards, including groupPrivate fill & allow!
  const dockOut = docks(store, roster, { actions })
  assert.match(dockOut, /GROUP_FILL_KEY/)
  assert.match(dockOut, /GROUP_ALLOW_KEY/)
  assert.match(dockOut, /Asked privately from Ops\. Only you can see or approve this\./)
  assert.match(dockOut, /Omni wants to use a saved key/)

  // Clicking Allow on the groupPrivate allow card calls actions.secretAllow with requestId and store proof.
  const expanded = expand(SecretDock(dockProps(store, roster, { actions })))
  const allowBtn = findAll(expanded, node => node.type === 'button' && text(node) === 'Allow')[0]
  assert.ok(allowBtn)
  allowBtn.props.onClick()
  await Promise.resolve()
  assert.deepEqual(JSON.parse(JSON.stringify(allowsCalled)), [{ requestId: 'req-grp-allow', store: { teamTag: 't1', storeId: 's1', storeRev: 'r1' } }])

  // F7: file card copy does NOT claim "never sees the value" or $DSH_SECRET_, and explains 0600 temp file + 24h TTL.
  const fileDockText = docks(store, team({ secretRequests: { chief: [fileReq] } }), { actions })
  assert.doesNotMatch(fileDockText, /never sees the value|\$DSH_SECRET_/)
  assert.match(fileDockText, /private 0600 temporary file \(24-hour TTL\) that Omni can read or pass by path/)

  // F5/F7: ref card copy describes one-time secret-ref handle and 24h 0600 disk fallback when Vault is off.
  const refDockText = docks(store, team({ secretRequests: { chief: [refReq] } }), { actions })
  assert.doesNotMatch(refDockText, /\$DSH_SECRET_/)
  assert.match(refDockText, /one-time secret-ref handle \(24-hour TTL\)/)
  assert.match(refDockText, /Pending refs and Vault-off admitted ref secrets are stored encrypted on disk with 0600 permissions for up to 24 hours/)
  effects = []
  void setsCalled
})

// #139: the group screen showed DSH's raw `group_relay` tool card instead of the reply
// bubbles. A result projected as a bare string (the relay's output schema is a string)
// and a malformed replies array must not throw in the team cell: DSH abdicates a
// throwing shadow entry and draws its own tool card in its place.
test('a group relay from a bare string and malformed replies never falls back', () => {
  const bare = {
    kind: 'tool-result', name: 'group_relay', callId: 'bare', call: { name: 'group_relay' },
    content: JSON.stringify({ replies: [{ botId: 'writer', text: 'From a bare string.' }] }),
  }
  assert.match(shown(bare, { sessionId: 'room' }), /Writer.*From a bare string\./)
  const junk = call('group_relay', 'junk', { content: { replies: 'not a list' } })
  assert.doesNotThrow(() => show(junk, { sessionId: 'room' }))
  const mixed = call('group_relay', 'mixed', { content: { replies: [null, 42, { text: 'Kept as a reply.' }] } })
  assert.match(shown(mixed, { sessionId: 'room' }), /Kept as a reply\./)
})

// 公开#557: compaction prunes the middle of a long relay result, leaving invalid
// JSON — draw the replies that survived, or a marker row, never a blank turn.
test('a pruned group relay still draws the replies that survived', () => {
  const pruned = '{"replies":[{"botId":"writer","text":"Still here."},{"botId":"chief","text":"[... tool result middle pruned ...'
  const out = show(call('group_relay', 'direct', { content: pruned }), { sessionId: 'room' })
  assert.match(text(out), /Writer.*Still here\./)
  const gone = show(call('group_relay', 'direct', { content: '{"replies":[{"botId":"writer","text":"cut' }), { sessionId: 'room' })
  assert.match(text(gone), /The group replies could not be shown/)
})

// The prune marker's "]" must not end the scan, and a cut inside a string must
// not hide the replies after it either.
test('a group relay recovers replies after the prune marker with and without a roundId', () => {
  const between = '{"replies":[{"botId":"writer","text":"First."}[... tool result middle pruned ...],{"botId":"chief","text":"Last."}]}'
  const out = show(call('group_relay', 'direct', { content: between }), { sessionId: 'room' })
  assert.match(text(out), /Writer.*First\..*Omni.*Last\./)
  const inside = '{"replies":[{"botId":"writer","text":"First."},{"botId":"chief","text":"cut[... tool result middle pruned ...]{"botId":"writer","text":"Last."}]}'
  for (const args of [{}, { roundId: 'round-2' }]) {
    const out = show(call('group_relay', 'direct', { args, content: between }), { sessionId: 'room' })
    assert.match(text(out), /Writer.*First\..*Omni.*Last\./)
    const out2 = show(call('group_relay', 'direct', { args, content: inside }), { sessionId: 'room' })
    assert.match(text(out2), /Writer.*First\..*Last\./)
    assert.doesNotMatch(text(out2), /round-2/)
  }
})

// Only the compactor's own marker splits the text: a reply that quotes a
// bracketed ellipsis stays whole.
test('a reply quoting a bracketed ellipsis is not mistaken for a prune marker', () => {
  const quoted = '{"replies":[{"botId":"writer","text":"Step [... details ...] done."}[... tool result middle pruned ...]{"botId":"chief","text":"Last."}]}'
  const out = show(call('group_relay', 'direct', { content: quoted }), { sessionId: 'room' })
  assert.match(text(out), /Step \[... details ...] done\..*Omni.*Last\./)
})

// #38: a PTC group round's replies vanished once the round ended.
test('a PTC group relay shows its replies from the sub-call, live and after reload', async () => {
  const replies = [{ botId: 'writer', text: 'Hello from Writer.' }, { botId: 'chief', text: 'Hello from Omni.' }]
  const finished = program([call('group_relay', 'call-1-1:ptc:1', { content: { replies } })])
  const reloaded = shown(finished, { sessionId: 'room' })
  assert.match(reloaded, /Writer.*Hello from Writer\..*Omni.*Admin.*Hello from Omni\./)
  const headless = { ...finished, name: '', call: null }
  assert.equal(shown(headless, { sessionId: 'room' }), reloaded)

  const progress = [{ callId: 'other', replies: [{ botId: 'chief', text: 'Not this round.' }] }, { callId: 'call-1-1:ptc:1', replies: replies.slice(0, 1), speaking: ['chief'] }]
  const asked = []
  const actions = { roomProgress: async (id) => { asked.push(id); return progress } }
  const running = program([call('group_relay', 'call-1-1:ptc:1', { running: true })], { running: true })
  const relay = find(ToolCell(props(running, { sessionId: 'room', actions })), node => node.type?.name === 'GroupReplies')
  effects = []
  sets.length = 0
  relay.type(relay.props)
  const stop = mount()
  await new Promise(resolve => setImmediate(resolve))
  stop()
  timers.clear()
  assert.deepEqual(asked, ['room'])
  assert.deepEqual(JSON.parse(JSON.stringify(sets)), [{ replies: replies.slice(0, 1), speaking: ['chief'] }])
})

// #105: the secret and question cards of a PTC program showed nowhere.
test('PTC secret and question cards show at their sub-calls and act on their own requests', async () => {
  const roster = team({ questions: { chief: question('call-1-2:ptc:1') }, secretRequests: { chief: [request('call-2-1:ptc:1')] } })
  const answers = []
  const canceled = []
  const actions = { answerQuestion: async (...args) => answers.push(args), secretCancel: async id => canceled.push(id) }
  const asking = show(program([call('ask_user', 'call-1-2:ptc:1')]), { roster, actions })
  assert.match(text(asking), /Which draft\?/)
  find(asking, node => node.type === 'button' && node.props.className === 'bt-q-opt').props.onClick()
  await Promise.resolve()
  assert.deepEqual(JSON.parse(JSON.stringify(answers)), [['chief', 'question', { selected: ['Short'], custom: '' }]])

  const secret = show(program([call('request_secret', 'call-2-1:ptc:1', { args: { name: 'DEMO_TOKEN' }, running: true })], { running: true }), { roster, actions })
  assert.match(text(secret), /Omni needs a key/)
  await find(secret, node => node.props['aria-label'] === 'Cancel the request').props.onClick()
  assert.deepEqual(canceled, ['request'])

  const settled = team({ secretRequests: { chief: [request('call-2-1:ptc:1', { status: 'canceled' })] } })
  const after = shown(program([call('request_secret', 'call-2-1:ptc:1', { args: { name: 'DEMO_TOKEN' } })]), { roster: settled })
  assert.match(after, /Omni asked for DEMO_TOKEN.*Canceled/)
  assert.doesNotMatch(after, /Paste or type the key/)
  assert.doesNotMatch(shown(program([call('ask_user', 'call-0-1:ptc:1')]), { roster }), /Which draft\?/)
  assert.equal(shown(program([call('ask_user', 'call-1-2:ptc:1')]), { roster: team() }), '')
})

// #133: a DSH goal round showed its raw <goal_round> prompt as an event line.
test('a goal round draws nothing, while another unknown trigger keeps its event line', () => {
  const trigger = source => expand(TriggerCell({
    node: { key: 'node', data: { source, turn: 2, content: text$('<goal_round>Keep going</goal_round>') }, location: { turn: { turn: 2 } } },
    sessionId: 'room',
    useRoster: select => select(team()),
    useSessions: select => select({ byId: {} }),
    useTurnClock: select => select({}),
    useUi: select => select({ visits: {} }),
    actions: {},
  }))
  assert.ok(emptied(trigger({ kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 })))
  assert.match(text(trigger({ kind: 'webhook' })), /<goal_round>Keep going/)
})

// #212: the chat hands a trigger its event (seq, content, source) but no turn, so every post
// in a group chat shared one reaction entry: a reaction on one showed on all of them.
test('a reaction on a group post stays on that post, also after it draws again', () => {
  const ui = { visits: {}, reactions: {} }
  const actions = {
    toggleReaction: (key, index, emoji) => {
      const entry = { ...ui.reactions[key] }
      const list = entry[index] ?? []
      entry[index] = list.includes(emoji) ? list.filter(item => item !== emoji) : [...list, emoji]
      if (entry[index].length === 0) delete entry[index]
      ui.reactions = { ...ui.reactions, [key]: entry }
    },
  }
  // The trigger node the chat builds for a user/message from a Bot.
  const post = (seq, turn, from, words) => ({
    key: `turn-trigger:${seq}`, kind: 'turn-trigger', anchorSeq: seq, location: { turn: { turn } },
    data: { kind: 'context', seq, time: 1, content: text$(words), source: { kind: 'bot', role: 'post', senderSessionId: from, senderName: from }, producer: {}, form: null },
  })
  const draw = node => TriggerCell({
    node, sessionId: 'room', actions,
    useRoster: select => select(team()), useSessions: select => select({ byId: {} }),
    useTurnClock: select => select({}), useUi: select => select(ui),
  })
  // The handler a bubble's reaction menu calls, read before the menu draws.
  const reactOf = (node) => {
    if (Array.isArray(node)) return node.map(reactOf).find(Boolean)
    if (!node || typeof node !== 'object') return undefined
    if (typeof node.props?.react === 'function') return node.props.react
    if (typeof node.type === 'function') return reactOf(node.type(node.props))
    return reactOf(node.props?.children)
  }
  const chips = node => count(JSON.stringify(expand(node)), '"aria-label":"Remove reaction')
  const first = post(41, 3, 'writer', 'Draft is up')
  const sameTurn = post(44, 3, 'chief', 'Looks good')
  const later = post(57, 5, 'writer', 'Second draft')

  reactOf(draw(first))('👍')
  assert.deepEqual([chips(draw(first)), chips(draw(sameTurn)), chips(draw(later))], [1, 0, 0])
  // A fresh node for the same event, as after a reload, finds the reaction again.
  assert.equal(chips(draw(post(41, 3, 'writer', 'Draft is up'))), 1)
  reactOf(draw(later))('❤️')
  reactOf(draw(first))('👍')
  assert.deepEqual([chips(draw(first)), chips(draw(sameTurn)), chips(draw(later))], [0, 0, 1])
})

test('a question or view card closed without an answer on it stays at its call, read-only, with how it closed', () => {
  const asked = { question: 'Which draft?', detail: 'Pick one', options: [{ label: 'Short', description: 'One page' }, 'Long'] }
  const pick = { title: 'Pick a lane', view: { type: 'options', id: 'lane', options: [{ label: 'Ship now' }, { label: 'One more pass' }] } }
  const roster = team({ questions: {}, views: {}, closedCards: { [chief.id]: { 'q-dismissed': 'dismissed', 'q-replied': 'replied', 'v-dismissed': 'dismissed' } } })
  const dismissed = show(call('ask_user', 'q-dismissed', { args: asked }), { roster })
  assert.equal(find(dismissed, node => node.props?.className === 'bt-q-gone'), undefined)
  assert.equal(text(find(dismissed, node => node.props?.className === 'bt-q-badge')), 'Dismissed')
  // Compact: the question and the badge, no options and nothing to press.
  assert.equal(text(dismissed), 'Which draft?Dismissed')
  assert.equal(find(dismissed, node => node.type === 'button'), undefined)
  const replied = show(call('ask_user', 'q-replied', { args: asked }), { roster })
  assert.equal(text(find(replied, node => node.props?.className === 'bt-q-badge')), 'Answered by message')
  // Answered on the card: the reply message carries the card, the call leaves no gap.
  const answered = show(call('ask_user', 'q-answered', { args: asked }), { roster })
  assert.ok(find(answered, node => node.props?.className === 'bt-q-gone') !== undefined)
  const view = show(call('show_view', 'v-dismissed', { args: pick }), { roster })
  assert.equal(text(view), 'Pick a laneDismissed')
  assert.equal(find(view, node => node.type === 'button'), undefined)
  assert.ok(find(show(call('show_view', 'v-answered', { args: pick }), { roster }), node => node.props?.className === 'bt-q-gone') !== undefined)
})

test('a hidden-turn card floats in the dock while pending, then leaves the dock and settles at its turn when closed', () => {
  const store = cardStore()
  const asked = { question: 'Which draft?', options: [{ label: 'Short' }] }
  const pick = { title: 'Pick a lane', view: { type: 'options', id: 'lane', options: [{ label: 'Ship now' }] } }
  const meter = { title: 'Hidden meter', view: { type: 'metric', label: 'Done', value: '3' } }
  const root = program([
    call('message_bot', 'm-hidden', { args: { to: 'Writer' } }),
    call('show_view', 'm-view', { args: meter }),
    call('ask_user', 'q-hidden', { args: asked }),
    call('show_view', 'v-hidden', { args: pick }),
  ])
  const pendingRoster = team({
    exchangeTurns: { [chief.id]: [1] },
    questions: { [chief.id]: { id: 'q-1', callId: 'q-hidden', ...asked } },
    views: { [chief.id]: { id: 'v-1', callId: 'v-hidden', ...pick } },
  })
  // While pending, the hidden turn draws nothing and marks no cards, so the docks show both.
  const pendingCell = draw(root, store, { roster: pendingRoster })
  assert.equal(text(pendingCell.out), '')
  assert.deepEqual(store.state, {})
  const pendingViewDock = expand(WidgetDock(dockProps(store, pendingRoster)))
  const pendingQuestionDock = expand(QuestionDock(dockProps(store, pendingRoster)))
  assert.match(text(pendingViewDock), /Pick a lane/)
  assert.match(text(pendingQuestionDock), /Which draft\?/)
  pendingCell.unmount()

  // Once closed by message or dismiss, both docks empty and the hidden turn draws only the settled cards.
  const closedRoster = team({
    exchangeTurns: { [chief.id]: [1] },
    questions: {},
    views: {},
    closedCards: { [chief.id]: { 'q-hidden': 'dismissed', 'v-hidden': 'replied' } },
  })
  assert.equal(expand(WidgetDock(dockProps(store, closedRoster))), null)
  assert.equal(expand(QuestionDock(dockProps(store, closedRoster))), null)
  const settledCell = show(root, { roster: closedRoster })
  assert.equal(text(settledCell), 'Which draft?DismissedPick a laneAnswered by message')
  assert.equal(find(settledCell, each => each.type === 'button'), undefined)

  // A card carried from an earlier part stays in the dock even if the current part drew the same call id.
  store.noteCards(chief.id, ['same-call'], 1)
  const carriedRoster = team({
    views: { [chief.id]: { id: 'v-2', callId: 'same-call', callSessionId: 'chief-old', ...pick } },
  })
  assert.match(text(expand(WidgetDock(dockProps(store, carriedRoster)))), /Pick a lane/)
  assert.ok(find(show(call('show_view', 'same-call', { args: pick }), { roster: carriedRoster }), each => each.props?.className === 'bt-q-gone') !== undefined)
})

test('an answered question card keeps only the chosen rows, each under its card letter, and the own answer after them', () => {
  const question = { id: 'q', question: 'Which draft?', options: [{ label: 'Short' }, { label: 'Long' }, { label: 'None' }] }
  const out = expand(SettledQuestion({ question, answer: { selected: ['Long'], custom: 'Both, really' } }))
  assert.match(out.props.className, /bt-q-answered/)
  const rows = findAll(out, node => node.props?.className === 'bt-q-opt')
  assert.deepEqual(rows.map(row => [text(find(row, node => node.props?.className === 'bt-key')), text(find(row, node => node.props?.className === 'bt-q-label'))]), [['B', 'Long'], ['D', 'Both, really']])
  assert.equal(find(out, node => node.props?.className === 'bt-q-badge'), undefined)
})

test('a show_view call the host refused draws nothing; a display-only card draws with the trimmed title', () => {
  const cell = (title, view, extra = {}) => show(call('show_view', 'view-call', { args: { title, view, ...extra } }), { roster: team({ views: {} }) })
  const gone = (node) => {
    assert.ok(find(node, each => each.props?.className === 'bt-q-gone') !== undefined, 'the call leaves the hidden mark')
    assert.equal(text(node), '')
  }
  // Refusals the host returned as text reach the cell as a done call; the shared
  // check hides them so the model's retry stays the only card.
  gone(cell('Card', { type: 'nope' }))
  gone(cell('x'.repeat(8192), { type: 'text', text: 'hi' }))
  gone(cell('Pick', { type: 'options', id: 'o', options: [{ label: 'A' }] }))
  gone(cell('Meter', { type: 'metric', label: 'Done', value: '3' }, { await_reply: true }))
  const card = cell('  Status  ', { type: 'metric', label: 'Done', value: '3' })
  const title = find(card, node => node.props?.className === 'dv-view-title')
  assert.ok(title !== undefined)
  assert.equal(text(title), 'Status')
  // A view needs no title: it then draws without a heading.
  const bare = cell('  ', { type: 'text', text: 'hi' })
  assert.equal(find(bare, node => node.props?.className === 'dv-view-title'), undefined)
  assert.ok(find(bare, node => typeof node.props?.className === 'string' && node.props.className.includes('dv-view-bare')) !== undefined)
})

test('a display-only call still draws when the args come through the value accessor', () => {
  // DSH's PartialArguments reads strings through text() — value() returns
  // undefined for them — so the title has to go through the string accessor.
  const data = { title: 'Status', view: { type: 'metric', label: 'Done', value: '3' } }
  const callNode = {
    kind: 'tool-result', name: 'show_view', callId: 'view-call', isError: false,
    args: { text: key => (typeof data[key] === 'string' ? data[key] : undefined), value: key => (typeof data[key] === 'string' ? undefined : data[key]) },
    call: { name: 'show_view', argsRaw: JSON.stringify(data) }, content: text$('The view is on screen.'), subCalls: [],
  }
  const node = show(callNode, { roster: team({ views: {} }) })
  const title = find(node, item => item.props?.className === 'dv-view-title')
  assert.ok(title !== undefined, 'the card draws')
  assert.equal(text(title), 'Status')
})

test('a view works its formulas out, draws a chart, and keeps html in a sandboxed frame', () => {
  const cell = view => show(call('show_view', 'view-call', { args: { view } }), { roster: team({ views: {} }) })
  const classed = (node, name) => find(node, item => typeof item.props?.className === 'string' && item.props.className.split(' ').includes(name))
  const calculator = {
    type: 'stack', let: { cost: 'req * 2' },
    children: [
      { type: 'slider', id: 'req', label: 'Requests', min: 0, max: 100, value: 30 },
      { type: 'metric', label: 'Cost', value: { '=': "'¥' + cost" }, tone: { '=': "cost > 50 ? 'bad' : 'good'" } },
    ],
  }
  const live = cell(calculator)
  assert.equal(text(classed(live, 'dv-widget-metric-value')), '¥60')
  assert.equal(classed(live, 'dv-widget-metric').props['data-tone'], 'bad')
  assert.ok(classed(live, 'dv-q') !== undefined, 'a view with inputs wears a light frame')
  assert.equal(find(live, item => item.type === 'input' && item.props.type === 'range').props.value, 30)

  const chart = cell({ type: 'chart', kind: 'bar', categories: ['A', 'B'], series: [{ values: [3, 5] }], unit: 'ms' })
  assert.ok(classed(chart, 'dv-view-bare') !== undefined, 'a view that only shows has no frame')
  assert.ok(find(chart, item => item.type === 'svg') !== undefined)
  const figure = find(chart, item => item.type === 'figure')
  assert.equal(figure.props['data-kind'], 'bar')
  // The ⋯ menu sits in the card's head, not on the chart's axes (#476).
  const head = classed(chart, 'dv-view-head')
  assert.ok(find(head, item => typeof item.props?.className === 'string' && item.props.className.includes('dv-view-more')) !== undefined, 'the card head has the menu button')
  assert.equal(find(figure, item => typeof item.props?.className === 'string' && (item.props.className.includes('bt-chart-more') || item.props.className.includes('bt-chart-tools'))), undefined, 'the chart itself has no menu')
  // A view without a chart has no ⋯ button.
  const metric = cell({ type: 'metric', label: 'Done', value: '3' })
  assert.equal(find(metric, item => typeof item.props?.className === 'string' && item.props.className.includes('dv-view-more')), undefined)
  for (const kind of ['hbar', 'line', 'area', 'donut']) {
    assert.ok(find(cell({ type: 'chart', kind, categories: ['A', 'B'], series: [{ values: [3, 5] }] }), item => item.type === 'svg') !== undefined, kind)
  }

  // The ⋯ menu groups per chart when the view holds more than one (#476).
  const handle = (label, asTable = false) => ({ label, asTable, toggleTable: () => {}, copy: () => {}, save: () => {} })
  const menuItems = node => findAll(node, item => item.props?.role === 'menuitem').map(text)
  const single = expand(ViewMenuList({ charts: [handle('Revenue')], pick: run => run }))
  assert.equal(findAll(single, item => item.props?.className === 'dv-view-menu-label').length, 0, 'one chart needs no group label')
  assert.deepEqual(menuItems(single), ['View as table', 'Copy data', 'Download image'])
  const pair = expand(ViewMenuList({ charts: [handle('Revenue'), handle(null, true), handle('Costs')], pick: run => run }))
  const labels = findAll(pair, item => item.props?.className === 'dv-view-menu-label').map(text)
  assert.deepEqual(labels, ['Revenue', 'Chart 2', 'Costs'], 'each group is named after its chart')
  assert.equal(findAll(pair, item => item.props?.className === 'dv-menu-sep').length, 2, 'groups are separated')
  assert.deepEqual(menuItems(pair), [
    'View as table', 'Copy data', 'Download image',
    'View as chart', 'Copy data', 'Download image',
    'View as table', 'Copy data', 'Download image',
  ], 'each chart keeps its three actions and its table state')
  // A table switch must not re-register the chart: the groups keep mount order,
  // so the toggled chart stays first and its item reads back as the table (#476).
  const ordered = []
  expand(WidgetView({
    view: {
      type: 'stack',
      children: [
        { type: 'chart', kind: 'bar', categories: ['A'], series: [{ values: [1] }], caption: 'One' },
        { type: 'chart', kind: 'bar', categories: ['A'], series: [{ values: [2] }], caption: 'Two' },
        { type: 'chart', kind: 'bar', categories: ['A'], series: [{ values: [3] }] },
      ],
    },
    registerChart: (key, handle) => { ordered.push(handle); return () => { ordered.splice(ordered.indexOf(handle), 1) } },
  }))
  mount()
  assert.equal(ordered.length, 3)
  ordered[0].toggleTable()
  const orderedMenu = expand(ViewMenuList({ charts: ordered, pick: run => run }))
  assert.deepEqual(findAll(orderedMenu, item => item.props?.className === 'dv-view-menu-label').map(text), ['One', 'Two', 'Chart 3'], 'the toggled chart keeps its group position')
  assert.deepEqual(menuItems(orderedMenu).slice(0, 3), ['View as chart', 'Copy data', 'Download image'], 'the first group shows the table state')

  const frame = find(cell({ type: 'html', html: '<b>hi</b>', summary: 'A greeting' }), item => item.type === 'iframe')
  assert.equal(frame.props.sandbox, 'allow-scripts')
  assert.match(frame.props.srcDoc, /Content-Security-Policy" content="default-src 'none'/)
  assert.ok(frame.props.srcDoc.indexOf('Content-Security-Policy') < frame.props.srcDoc.indexOf('<b>hi</b>'), 'the policy comes before the markup')
  assert.equal(frame.props.title, 'A greeting')
})

// An image a Bot's agent makes with its own tool (acp-dsh's mirror call of Codex's image tool):
// the image card shows the chat's Bot painting while it is made (Omni here), then the image, or
// why it was not made.
const omni = { id: 'omni', name: 'Omni', kind: 'omni', color: 'deepseek', avatar: { shape: 'octopus' } }
const genie = { id: 'genie', name: 'Genie', kind: 'genie' }
const painters = team({ bots: [writer, chief, omni, genie], byId: { writer, chief, omni, genie } })
const omniChat = { sessionId: omni.id, roster: painters }
const omniPaints = (node) => {
  const paint = find(node, child => child.props?.className === 'bt-img-paint')
  if (!paint || paint.props['data-painter'] !== 'omni') return undefined
  const kids = paint.props.children.flat()
  return {
    paint,
    dabs: kids.filter(child => child?.props?.className === 'bt-img-dab').length,
    omni: find(paint, child => child.props?.className === 'bt-img-omni'),
    clay: find(paint, child => child.props?.className === 'bt-clay bt-clay-omni'),
  }
}

test('an agent\'s image call draws the image card: Omni paints, then the image, or the failure', () => {
  const args = { id: 'ig-1', title: 'Image generation', kind: 'other', input: { id: 'ig-1' }, image: true }
  const running = show(call('acp_tool', 'acp_1', { args, running: true }), omniChat)
  const card = find(running, node => node.type === 'figure')
  assert.ok(card, 'the image card is drawn while the agent makes the image')
  assert.equal(card.props['data-state'], 'drawing')
  // No card behind Omni while it paints: the frame takes no image shape yet.
  const frame = find(running, node => node.props?.className === 'bt-img-frame')
  assert.equal(frame.props.style, undefined)
  const painting = omniPaints(running)
  assert.ok(painting, 'Omni paints in the card')
  assert.equal(painting.paint.props['aria-hidden'], true)
  assert.equal(painting.dabs, 4, 'four dabs of colour pop around Omni')
  assert.equal(painting.omni.props['data-face'], 'focused')
  assert.equal(painting.clay.props.style['--bt-face-at'], 3, 'Omni\'s focused face in the team\'s own clay atlas')
  const caption = find(running, node => node.props?.className === 'bt-img-caption')
  assert.equal(text(caption), 'Painting your image…')
  assert.match(text(find(running, node => node.props?.className === 'bt-img-time')), /^\d+s$/)
  assert.equal(find(running, node => node.props?.role === 'status').type, 'figcaption')

  // The image is kept: it loads where Omni is, and Omni stays until it has loaded.
  const kept = show(call('acp_tool', 'acp_1', { args, content: 'Image generated and saved as /team/images/img-1234abcd-ef.png. It is on screen in the chat, so do not describe it back.' }), omniChat)
  assert.equal(find(kept, node => node.type === 'figure').props['data-state'], 'arriving')
  const image = find(kept, node => node.type === 'img' && node.props.className === 'bt-img-final')
  assert.equal(image.props.src, 'api/omni-ui/image?id=img-1234abcd-ef')
  assert.equal(typeof image.props.onLoad, 'function')
  assert.ok(omniPaints(kept), 'Omni holds the place until the image has loaded')

  const failed = show(call('acp_tool', 'acp_1', { args, content: 'Codex could not make this image. Try again, or describe it differently.' }), omniChat)
  assert.match(text(failed), /The image was not made.*Codex could not make this image/)
  assert.equal(omniPaints(failed), undefined)
  const stopped = show(call('acp_tool', 'acp_1', { args, content: 'The image was stopped before it was finished.', isError: true }), omniChat)
  assert.match(text(stopped), /The image was not made.*stopped before it was finished/)

  // Another agent's call that answered with an image draws once it ends; its other calls do not.
  const other = { id: 'c-1', title: 'Render chart', kind: 'other', input: {} }
  assert.ok(find(show(call('acp_tool', 'acp_2', { args: other, content: 'Image generated and saved as /team/images/img-abcdef12.png.' })), node => node.type === 'figure'))
  assert.equal(shown(call('acp_tool', 'acp_3', { args: other, running: true })), 'Tool: tool')
  const plain = show(call('acp_tool', 'acp_4', { args: { ...other, title: 'Run ls' }, content: 'images/img-abcdef12.png' }))
  assert.equal(text(plain), 'Tool: tool')
  assert.equal(find(plain, node => node.type === 'figure' || node.type === 'img'), undefined)
})

test('a finished image that does not load says it is gone, and Omni stops painting', () => {
  const args = { id: 'ig-1', title: 'Image generation', kind: 'other', input: { id: 'ig-1' }, image: true }
  const kept = call('acp_tool', 'acp_1', { args, content: 'Image generated and saved as /team/images/img-1234abcd-ef.png.' })
  const image = find(show(kept, omniChat), node => node.type === 'img' && node.props.className === 'bt-img-final')
  sets.length = 0
  image.props.onError()
  assert.deepEqual(sets, ['lost'], 'an image that fails to load marks the card lost')

  stateFor = initial => (initial === 'loading' ? 'lost' : initial)
  effects = []
  let lost
  try { lost = expand(ToolCell(props(kept, omniChat))) } finally { stateFor = initial => initial }
  // The face timer stays off: this context has no setInterval, so a running timer would throw.
  mount()()
  const card = find(lost, node => node.props?.role === 'status')
  assert.equal(card.props['data-state'], 'lost')
  assert.match(text(card), /The image could not be shown.*no longer in the team folder/)
  assert.equal(omniPaints(lost), undefined, 'Omni no longer paints')
  assert.equal(find(lost, node => node.props?.className === 'bt-img-caption'), undefined, 'no painting caption')
  assert.equal(find(lost, node => node.props?.className === 'bt-img-time'), undefined, 'no running time')
  assert.equal(find(lost, node => node.type === 'img'), undefined)
})

test('a generate_image call paints with the same Omni card', () => {
  const running = show(call('generate_image', 'gi_1', { args: { prompt: 'A black octopus', size: '1024x1024' }, running: true }), omniChat)
  assert.equal(find(running, node => node.type === 'figure').props['data-state'], 'drawing')
  assert.equal(omniPaints(running).dabs, 4)
  assert.equal(text(find(running, node => node.props?.className === 'bt-img-caption')), 'Painting your image…')
  const kept = show(call('generate_image', 'gi_1', { args: { prompt: 'A black octopus', size: '1536x1024' }, content: 'Drew the image and saved it as /w/images/img-1234abcd-ef.png.' }))
  assert.equal(find(kept, node => node.type === 'img' && node.props.className === 'bt-img-final').props.alt, 'A black octopus')
})

// The finished image opens over the whole window (image-viewer.js): from a click on it or from
// its Open tool, with Save, Close and a field that asks this same chat for changes.
const keptImage = (tool = 'generate_image') => (tool === 'generate_image'
  ? call('generate_image', 'gi_1', { args: { prompt: 'A black octopus' }, content: 'Drew the image and saved it as /w/images/img-1234abcd-ef.png.' })
  : call('acp_tool', 'acp_1', { args: { id: 'ig-1', title: 'Image generation', kind: 'other', input: { prompt: 'A black octopus' }, image: true }, content: 'Image generated and saved as /team/images/img-1234abcd-ef.png.' }))
// The card as it stands with these states in place of their first values.
const imageCard = (root, options, states) => {
  stateFor = initial => states[initial] ?? initial
  try { return show(root, options) } finally { stateFor = initial => initial }
}
const labelled = (node, label) => find(node, child => child.props?.['aria-label'] === label)
const viewerOf = node => find(node, child => child.props?.role === 'dialog')

test('a finished image opens in the viewer from a click on it or from its Open tool', () => {
  // Until the image has loaded there is nothing to open.
  const arriving = show(keptImage(), omniChat)
  assert.equal(find(arriving, node => node.props?.className === 'bt-img-final').props.onClick, undefined)
  assert.equal(labelled(arriving, 'Open image'), undefined)

  const card = imageCard(keptImage(), omniChat, { loading: 'loaded' })
  assert.equal(viewerOf(card), undefined, 'closed until asked')
  const tools = find(card, node => node.props?.className === 'bt-img-tools').props.children.filter(Boolean)
  assert.deepEqual(tools.map(tool => tool.props['aria-label']), ['Open image', 'Save image'], 'Open comes first, beside the card\'s own tools')
  const open = labelled(card, 'Open image')
  assert.equal(open.type, 'button')
  assert.equal(open.props['aria-haspopup'], 'dialog')
  for (const opener of [open, find(card, node => node.props?.className === 'bt-img-final')]) {
    sets.length = 0
    opener.props.onClick()
    assert.deepEqual(sets, ['open'])
  }
})

test('the viewer shows the image with Save, Close and a field to ask for changes', () => {
  const card = imageCard(keptImage(), { ...omniChat, actions: { send: async () => true } }, { loading: 'loaded', closed: 'open' })
  const viewer = viewerOf(card)
  assert.equal(viewer.props['aria-modal'], true)
  assert.equal(viewer.props['aria-label'], 'Image viewer')
  const image = find(viewer, node => node.type === 'img')
  assert.equal(image.props.src, 'api/omni-ui/image?id=img-1234abcd-ef')
  assert.equal(image.props.alt, 'A black octopus')
  const save = labelled(viewer, 'Save image')
  assert.equal(save.type, 'a')
  assert.equal(save.props.href, 'api/omni-ui/image?id=img-1234abcd-ef')
  assert.equal(save.props.download, 'img-1234abcd-ef.png')
  const field = labelled(viewer, 'Ask for changes to this image')
  assert.equal(field.type, 'input')
  assert.equal(field.props.placeholder, 'Ask for changes…')
  assert.equal(labelled(viewer, 'Send').props.disabled, true, 'nothing to send yet')
  // The app's own pieces: the scrim, the card's tools and the memory dialog's ask row.
  const layer = find(card, node => node.props?.className === 'bt-imgv-layer')
  assert.equal(typeof find(layer, node => node.props?.className === 'bt-scrim').props.onMouseDown, 'function')
  assert.equal(save.props.className, 'bt-img-tool')
  assert.match(find(viewer, node => node.type === 'form').props.className, /\bbt-mem-ask\b/)
  assert.equal(field.props.className, 'bt-mem-input')

  // Close, and the scrim, close it.
  sets.length = 0
  labelled(viewer, 'Close image').props.onClick()
  find(layer, node => node.props?.className === 'bt-scrim').props.onMouseDown()
  assert.deepEqual(sets, ['closed', 'closed'])

  // Its own copy of the image failing to load says the image is gone.
  sets.length = 0
  image.props.onError()
  assert.deepEqual(sets, ['lost'])
  const lost = viewerOf(imageCard(keptImage(), omniChat, { loading: 'loaded', closed: 'open', shown: 'lost' }))
  assert.match(text(find(lost, node => node.props?.role === 'status')), /The image could not be shown.*no longer in the team folder/)
  assert.equal(find(lost, node => node.type === 'img'), undefined)
  assert.equal(labelled(lost, 'Save image'), undefined, 'a lost image has nothing to save')
  assert.ok(labelled(lost, 'Close image'))

  // A chat that cannot be written to offers no field.
  const readOnly = viewerOf(imageCard(keptImage(), omniChat, { loading: 'loaded', closed: 'open' }))
  assert.equal(find(readOnly, node => node.type === 'form'), undefined)
  assert.ok(labelled(readOnly, 'Close image'))
  // Nor does a window that can only view the team, though it has a send action.
  const viewOnly = viewerOf(imageCard(keptImage(), { ...omniChat, roster: { ...painters, readOnly: 'This window can only view the team.' }, actions: { send: async () => assert.fail('sent from a read-only window') } }, { loading: 'loaded', closed: 'open' }))
  assert.equal(find(viewOnly, node => node.type === 'form'), undefined)
  assert.ok(labelled(viewOnly, 'Save image'))
})

test('the viewer\'s field sends the request to the same chat, naming the image', async () => {
  const typed = { loading: 'loaded', closed: 'open', '': 'Make it blue ' }
  for (const [tool, sessionId] of [['generate_image', omni.id], ['acp_tool', omni.id], ['generate_image', room.id]]) {
    const sent = []
    const viewer = viewerOf(imageCard(keptImage(tool), { sessionId, roster: painters, actions: { send: async (...args) => { sent.push(args) } } }, typed))
    assert.equal(labelled(viewer, 'Send').props.disabled, false)
    sets.length = 0
    await find(viewer, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    assert.deepEqual(sent, [[sessionId, 'About the image images/img-1234abcd-ef.png: Make it blue']], `${tool} in ${sessionId}`)
    assert.deepEqual(sets, ['sending', null, 'closed'], 'the viewer closes once the request is sent')
  }

  // A request the host refuses keeps the viewer open and says why.
  const refused = viewerOf(imageCard(keptImage(), { ...omniChat, actions: { send: async () => { throw new Error('This Bot is not answering.') } } }, typed))
  sets.length = 0
  await find(refused, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(sets, ['sending', null, 'This Bot is not answering.', 'idle'])
  const told = viewerOf(imageCard(keptImage(), { ...omniChat, actions: { send: async () => true } }, { ...typed, null: 'This Bot is not answering.' }))
  assert.equal(text(find(told, node => node.props?.role === 'alert')), 'This Bot is not answering.')

  // One request at a time.
  const busy = viewerOf(imageCard(keptImage(), { ...omniChat, actions: { send: async () => assert.fail('sent twice') } }, { ...typed, idle: 'sending' }))
  assert.equal(labelled(busy, 'Send').props.disabled, true)
  await find(busy, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
})

const painterOf = node => find(node, child => child.props?.className === 'bt-img-paint')
const imageCall = () => call('generate_image', 'gi_2', { args: { prompt: 'A lamp' }, running: true })

test('Genie paints from the lamp in a Genie\'s chat: photo cards puff out of the spout', () => {
  const running = show(imageCall(), { sessionId: genie.id, roster: painters })
  const paint = painterOf(running)
  assert.equal(paint.props['data-painter'], 'genie')
  assert.equal(paint.props['aria-hidden'], true)
  assert.equal(omniPaints(running), undefined, 'no octopus in a Genie\'s chat')
  assert.equal(findAll(paint, child => child.props?.className === 'bt-img-dab').length, 0)
  const lamp = find(paint, child => child.type === 'img')
  assert.match(lamp.props.className, /\bbt-img-lamp\b/)
  assert.match(lamp.props.src, /^data:image\//)
  const clay = find(paint, child => child.props?.className === 'bt-clay bt-clay-genie')
  assert.equal(clay.props.style['--bt-face-at'], 3, 'Genie\'s focused face')
  assert.equal(clay.props.style.filter, undefined, 'a Genie with no colour is drawn as painted')
  const cards = findAll(paint, child => child.type === 'svg' && child.props.className === 'bt-img-pic')
  assert.equal(cards.length, 4, 'four photo cards leave the spout')
  assert.equal(findAll(cards[0], child => child.props?.className === 'bt-img-pic-sun').length, 1)
  assert.equal(findAll(cards[0], child => child.type === 'path').length, 2, 'two hills')
  assert.equal(text(find(running, node => node.props?.className === 'bt-img-caption')), 'Painting your image…')

  // A Genie in its own colour wears it in the scene, as its mark does.
  const blue = { ...genie, color: 'blue' }
  const tinted = show(imageCall(), { sessionId: genie.id, roster: team({ bots: [blue], byId: { genie: blue } }) })
  assert.match(find(tinted, child => child.props?.className === 'bt-clay bt-clay-genie').props.style.filter, /^hue-rotate\(/)
})

test('every other Bot paints with the Automagik mark, and so does a chat with no known Bot', () => {
  const logoOf = (options) => {
    const paint = painterOf(show(imageCall(), options))
    assert.equal(paint.props['data-painter'], 'logo')
    assert.equal(paint.props['aria-hidden'], true)
    assert.equal(findAll(paint, child => child.props?.className === 'bt-img-dab').length, 4, 'Omni\'s four dabs')
    assert.equal(find(paint, child => child.props?.className === 'bt-clay bt-clay-omni'), undefined)
    assert.equal(find(paint, child => child.type === 'svg'), undefined, 'no photo cards')
    const sway = find(paint, child => /\bbt-img-omni\b/.test(child.props?.className ?? ''))
    assert.match(sway.props.className, /\bbt-img-logo\b/)
    const mark = find(sway, child => child.type === 'img')
    assert.match(mark.props.className, /\bomni-mark\b/)
    assert.equal(mark.props.src, triskleThreeColours)
    assert.equal(mark.props.width, 126)
    assert.equal(mark.props.height, 126)
    return mark
  }
  // An ordinary Bot's chat.
  const mark = logoOf({ sessionId: writer.id, roster: painters })
  assert.equal(mark.props.alt, '')
  // A group chat: the session is the room, no Bot of its own.
  logoOf({ sessionId: room.id, roster: painters })
  // A Bot the roster no longer knows.
  logoOf({ sessionId: 'gone', roster: painters })

  // The Bot the team draws as the clay octopus (Omni's look) keeps Omni's scene; a photo does not.
  const looks = { ...writer, color: 'deepseek', avatar: { shape: 'octopus' } }
  assert.ok(omniPaints(show(imageCall(), { sessionId: writer.id, roster: team({ byId: { writer: looks } }) })))
  const photo = { ...looks, avatar: { shape: 'octopus', image: 'me.png' } }
  assert.equal(omniPaints(show(imageCall(), { sessionId: writer.id, roster: team({ byId: { writer: photo } }) })), undefined)

  // The finished image is the same card whoever painted: the painter holds the place, then leaves.
  const kept = show(call('generate_image', 'gi_2', { args: { prompt: 'A lamp', size: '1536x1024' }, content: 'Drew the image and saved it as /w/images/img-1234abcd-ef.png.' }), { sessionId: genie.id, roster: painters })
  assert.equal(find(kept, node => node.type === 'figure').props['data-state'], 'arriving')
  assert.equal(painterOf(kept).props['data-painter'], 'genie')
  assert.equal(find(kept, node => node.type === 'img' && node.props.className === 'bt-img-final').props.src, 'api/omni-ui/image?id=img-1234abcd-ef')
})

test('a refused bash call draws the reason once, on its first call in that Session', () => {
  const entry = { why: 'sandbox', tool: 'bash', count: 2, calls: [{ sessionId: 'ada', callId: 'x' }, { sessionId: 'ada', callId: 'y' }] }
  const draw = (callId, stops) => expand(ToolCell({ ...props(call('bash', callId, { isError: true }), { sessionId: 'ada' }), useWork: select => select({ stops }) }))
  const tree = draw('x', [entry])
  const lines = findAll(tree, node => node.props?.className === 'bt-event bt-event-error')
  assert.equal(lines.length, 1)
  assert.equal(text(lines[0]), '2 steps did not run: the sandbox blocked it')
  assert.equal(lines[0].props.role, 'status')
  assert.equal(lines[0].props.title, 'sandbox')
  // Activity on the other calls leaves the single refusal line on its original call.
  assert.equal(text(draw('y', [entry])), 'Tool: bash')
  assert.equal(text(draw('x', [])), 'Tool: bash')
  effects = []
})

// RFC 0048 (#2056 F2): a call the review guard refused in a hidden Bot-request turn draws its
// stop line in the Solver's chat, and nothing else of the call.
const K10 = "write did not run: the review guard waits for the reviewer's verdict on the plan; you can turn it off in Details"
const K14 = "write did not run: the review guard waits for the reviewer's verdict on a new plan, because another Bot sent a new request; you can turn it off in Details"
const stopDraw = (root, stops, { hidden = true } = {}) => {
  const roster = team({ exchangeTurns: hidden ? { chief: [1] } : {} })
  return expand(ToolCell({ ...props(root, { roster }), useWork: select => select({ stops }) }))
}
const stopOf = (why, callId, extra = {}) => ({ why, tool: 'write', calls: [{ sessionId: 'chief', callId }], ...extra })
const errorLines = tree => findAll(tree, node => node.props?.className === 'bt-event bt-event-error')

test('start_task shows the whole translated retry list and the guard remedy on visible and hidden turns', () => {
  const pt = JSON.parse(readFileSync(new URL('../../locale-pt-br-dsh/src/client/locales/pt-BR/omni-ui.json', import.meta.url), 'utf8'))
  const undo = module.exports.installLocale({
    register() {},
    bind: () => (key, params) => (pt[key] ?? key).replace(/\{(\w+)\}/g, (token, name) => params?.[name] ?? token),
  })
  try {
    const models = Array.from({ length: 20 }, (_, index) => `fixture-provider/model-${index}`).join(', ')
    const invalid = call('start_task', 'bad-model', {
      content: `The task did not start: The model nope/none is not in the list of models.\nModels you may name: ${models} and 4 more.`,
    })
    assert.match(text(show(invalid)), /O modelo nope\/none não está na lista de modelos/)
    assert.ok(text(show(invalid)).includes(`Modelos que podem ser indicados: ${models} e mais 4.`))
    const refused = call('start_task', 'held-task', {
      isError: true,
      content: "Error: Fixture cannot use start_task: its review guard is on. Do the work in your own chat, or ask the person to turn the review guard off in Fixture's Details.",
    })
    const stop = stopOf('guard-launch', 'held-task', { tool: 'start_task' })
    assert.match(text(stopDraw(refused, [stop], { hidden: false })), /nos Detalhes de Fixture\./)
    const hidden = stopDraw(refused, [stop])
    assert.equal(errorLines(hidden).length, 1)
    assert.match(text(hidden), /Você pode desligá-la em Detalhes/)
    const result = call('start_task', 'failed-task', { content: 'Started task "Fixture" (session-failed) under your row.' })
    const roster = team({ tasks: { 'session-failed': { status: 'failed', summary: 'fixture-provider/model could not be selected for the task.' } } })
    assert.match(text(show(result, { roster })), /Não foi possível selecionar fixture-provider\/model para a tarefa/)
  } finally {
    undo()
    effects = []
  }
})

test('a hidden Bot-request turn draws the review guard\'s stop line, and no tool row', () => {
  for (const [why, line] of [['guard-request', K14], ['guard', K10]]) {
    const refused = call('write', 'w1', { args: { file_path: 'bom.md' }, isError: true, content: 'held' })
    const tree = stopDraw(refused, [stopOf(why, 'w1')])
    const lines = errorLines(tree)
    assert.equal(lines.length, 1, why)
    assert.equal(text(lines[0]), line)
    assert.equal(lines[0].props.title, why)
    assert.equal(lines[0].props.role, 'status')
    assert.equal(text(tree), line, 'nothing else of the call is drawn')
    assert.equal(find(tree, node => node.props?.['data-bt-empty'] === true), undefined, 'no tool row or mark beside it')
    // Inside a program, the refused sub-call draws its line the same way.
    const nested = stopDraw(program([call('read', 'program:ptc:1'), call('write', 'program:ptc:2', { isError: true })]), [stopOf(why, 'program:ptc:2')])
    assert.deepEqual(errorLines(nested).map(text), [line])
    assert.equal(text(nested), line)
    effects = []
  }
})

test('a hidden turn keeps every other stop and call out of the chat; a visible turn is unchanged', () => {
  const refused = call('write', 'w1', { args: { file_path: 'bom.md' }, isError: true })
  for (const why of ['sandbox', 'tool', 'level', 'review']) assert.ok(onlyMarks(stopDraw(refused, [stopOf(why, 'w1')])), why)
  assert.ok(onlyMarks(stopDraw(refused, [])))
  assert.ok(onlyMarks(stopDraw(refused, [stopOf('guard', 'other')])), 'a stop on another call')
  // A visible turn draws the call as before, with the line under it.
  const visible = stopDraw(refused, [stopOf('guard', 'w1')], { hidden: false })
  assert.deepEqual(errorLines(visible).map(text), [K10])
  assert.ok(find(visible, node => node.props?.['data-bt-empty'] === true), 'the call\'s own seat stays, as today')
  // A count-2 entry draws once, on its first call (hidden or not).
  const twice = stopOf('guard-request', 'x', { count: 2, calls: [{ sessionId: 'chief', callId: 'x' }, { sessionId: 'chief', callId: 'y' }] })
  assert.deepEqual(errorLines(stopDraw(call('write', 'x', { isError: true }), [twice])).map(text),
    ["2 steps did not run: the review guard waits for the reviewer's verdict on a new plan, because another Bot sent a new request; you can turn it off in Details"])
  assert.ok(onlyMarks(stopDraw(call('write', 'y', { isError: true }), [twice])))
  effects = []
})

test('a permission-stop group reply draws the round reason', () => {
  const replies = [{ kind: 'permission-stop', botId: 'ada', name: 'ada', why: 'review', count: 2, time: 1 }]
  const tree = show(call('group_relay', 'x', { content: { replies } }), { sessionId: 'room' })
  const lines = findAll(tree, node => node.props?.className === 'bt-event bt-event-error')
  assert.equal(lines.length, 1)
  assert.equal(text(lines[0]), 'ada stopped on a permission: Auto review refused it')
})

// A folded message's cut code block is drawn by the cell, so no copy control exists that
// holds only the part shown; the cell's own is bound to the whole block, and a short
// block keeps the host's normal rendering and copy.
const codeLines = count => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')
const copyOf = node => findAll(node, item => item.type === 'button' && item.props?.className === 'bt-fold-copy')
const bubbleOf = (texts, extra = {}) => expand(Bubbles({
  texts, roster: team(), selfId: chief.id, sessionId: chief.id, actions: {},
  useUi: select => select({ reactions: {} }), ...extra,
}))

test('a folded code block leaves no copy of only its shown part', async () => {
  const inner = codeLines(40)
  markdownTexts.length = 0
  copiedTexts.length = 0
  const out = bubbleOf([`Here:\n\`\`\`js\n${inner}\n\`\`\``])
  // The Markdown the host renders holds no fence, so it can draw no copy of the part.
  assert.deepEqual(markdownTexts, ['Here:'])
  // The cell draws the part the preview keeps, and its copy holds the whole block.
  assert.equal(text(find(out, item => item.type === 'pre')), codeLines(8))
  const [copy] = copyOf(out)
  assert.equal(copyOf(out).length, 1)
  assert.equal(text(copy), 'Copy')
  sets.length = 0
  await copy.props.onClick()
  assert.deepEqual(copiedTexts, [inner])
  assert.deepEqual(sets.splice(0), [true], 'the control says Copied')

  // A message that opens with the block gives the host nothing to render.
  markdownTexts.length = 0
  const bare = bubbleOf([`\`\`\`js\n${inner}\n\`\`\``])
  assert.deepEqual(markdownTexts, [])
  assert.equal(copyOf(bare).length, 1)

  // A short block goes to the host whole, with the host's own copy and none of ours.
  markdownTexts.length = 0
  copiedTexts.length = 0
  const short = bubbleOf(['```js\none\n```'])
  assert.deepEqual(markdownTexts, ['```js\none\n```'])
  assert.equal(copyOf(short).length, 0)
  // So does a long message whose fold cuts no code block.
  markdownTexts.length = 0
  assert.equal(copyOf(bubbleOf([`\`\`\`js\none\n\`\`\`\n${codeLines(40)}`])).length, 0)
  assert.ok(markdownTexts[0].startsWith('```js\none\n```'))
  effects = []
})

test('a copy the clipboard refuses is reported, and the control does not say Copied', async () => {
  const errors = []
  copiedTexts.length = 0
  sets.length = 0
  clipboard.refuse = true
  try {
    const out = bubbleOf([`\`\`\`js\n${codeLines(40)}\n\`\`\``], { actions: { reportError: (error, where) => errors.push([error.message, where]) } })
    await copyOf(out)[0].props.onClick()
  } finally {
    delete clipboard.refuse
  }
  assert.deepEqual(errors, [['Could not copy the code block', 'copy']])
  assert.deepEqual(sets.splice(0), [])
  effects = []
})

test('an earlier user message folded on a code block copies the whole block too', async () => {
  const inner = codeLines(40)
  copiedTexts.length = 0
  markdownTexts.length = 0
  const rows = expand(ChatRows({
    items: [{ kind: 'user', text: `Run this:\n\`\`\`sh\n${inner}\n\`\`\`` }],
    sessionId: chief.id, roster: team(), actions: {},
  }))
  assert.deepEqual(markdownTexts, ['Run this:'])
  await copyOf(rows)[0].props.onClick()
  assert.deepEqual(copiedTexts, [inner])
  sets.length = 0
  effects = []
})

test('a reply with a canvas keeps the host rendering when it folds', () => {
  // A canvas reply never folds by length; kept only in part it does, and its cut fence
  // stays in the Markdown the bubble hands on, as before.
  const start = `Chart:\n\`\`\`openui-lang\n${codeLines(20)}`
  markdownTexts.length = 0
  const out = bubbleOf([start], { whole: { length: 90_000, load: async () => undefined } })
  assert.equal(copyOf(out).length, 0)
  assert.equal(findAll(out, item => item.props?.className === 'bt-fold-block').length, 0)
  // The lines the fold kept are still drawn, by the Markdown the bubble hands on: with
  // no block of its own to hold them, taking them out of that text would lose them.
  assert.ok(markdownTexts.some(text => text.includes('line 1')), 'the cut fence stays in the Markdown')
  effects = []
})

test('a preview of a message kept as a file copies its full code and never writes a partial read', async () => {
  const inner = codeLines(4000)
  const full = `\`\`\`js\n${inner}\n\`\`\``
  let whole = true
  const errors = []
  const bubble = () => bubbleOf([full.slice(0, 1000)], {
    actions: { reportError: error => errors.push(error.message) },
    whole: { length: full.length, load: async () => ({ text: full, whole }) },
  })
  markdownTexts.length = 0
  copiedTexts.length = 0
  await copyOf(bubble())[0].props.onClick()
  assert.deepEqual(copiedTexts, [inner])
  assert.ok(markdownTexts.every(given => !given.includes('```')))
  copiedTexts.length = 0
  whole = false
  await copyOf(bubble())[0].props.onClick()
  assert.deepEqual(copiedTexts, [])
  assert.deepEqual(errors, ['Could not read the whole code block'])
  sets.length = 0
  effects = []
})

test('a message kept as a file starts the clipboard write inside its click, before the text loads', async (t) => {
  const inner = codeLines(4000)
  const full = `\`\`\`js\n${inner}\n\`\`\``
  let release
  const loaded = new Promise((resolve) => { release = resolve })
  let writing = false
  clipboard.write = async (items) => {
    writing = true
    const blob = await items[0].getType('text/plain')
    copiedTexts.push(await blob.text())
  }
  page.ClipboardItem = ClipboardItem
  t.after(() => { delete clipboard.write; delete page.ClipboardItem; effects = []; sets.length = 0 })
  const out = bubbleOf([full.slice(0, 1000)], { whole: { length: full.length, load: () => loaded } })
  copiedTexts.length = 0
  const copying = copyOf(out)[0].props.onClick()
  assert.equal(writing, true, 'write is called synchronously in the gesture')
  assert.deepEqual(copiedTexts, [], 'nothing is written before the full read')
  release({ text: full, whole: true })
  await copying
  assert.deepEqual(copiedTexts, [inner])
})

// The repair card's Retry reaches the Bot as a plugin trigger; the chat shows that it went
// on, never the note to the Bot or the user's message again.
test('a Retry after a failed turn shows as one event line', () => {
  const out = expand(TriggerCell({
    node: { key: 'trigger', kind: 'turn-trigger', location: { turn: { turn: 4 } }, data: { seq: 9, time: 1, content: text$('[Retry after a failed turn]\nYour last turn failed (AUTH) and the user has fixed it.'), source: { kind: 'bot', role: 'continue', exchangeId: 'c1' } } },
    sessionId: chief.id, actions: {},
    useRoster: select => select(team()), useSessions: select => select({ byId: {} }),
    useTurnClock: select => select({}), useUi: select => select({ visits: {}, reactions: {} }),
  }))
  assert.equal(text(out), 'Went on after the failed turn')
})
