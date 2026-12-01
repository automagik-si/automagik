import assert from 'node:assert/strict'
import { test } from 'node:test'
import { characterMarkup, defaultShape, MASK_ID } from '../src/client/characters.js'
import { browser, bundle, element, load, nodes } from './viewer-fixture.js'

const code = await bundle("export { VoiceMode, watchReply } from './src/client/voice.js'")
const { VoiceMode, watchReply } = load(code, browser().globals)

test('a reply published synchronously during subscribe is spoken once', () => {
  const consumed = []
  // DSH's target publishes on subscribe, before watch() returns the disposer.
  const watch = (listener) => { listener(); return () => {} }
  const off = watchReply(() => 'the answer', watch, text => consumed.push(text))
  assert.deepEqual(consumed, ['the answer'])
  off()
})

test('watchReply waits for the reply, speaks it once, then stops', () => {
  const consumed = []
  const calls = []
  let text
  const listeners = new Set()
  const off = watchReply(
    () => text,
    (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    (value) => { calls.push('consume'); consumed.push(value) })
  assert.deepEqual(consumed, [])
  text = 'first'
  for (const listener of listeners) listener()
  assert.deepEqual(consumed, ['first'])
  assert.equal(listeners.size, 0)
  // A later publish must not speak the same reply again.
  text = 'again'
  assert.deepEqual(consumed, ['first'])
  assert.equal(calls.length, 1)
  off()
})

test('the voice overlay draws the Solver character and the ordinary default in the stored color', () => {
  for (const reviewerId of ['r', undefined]) {
    const bot = { id: 'b', name: 'Fixture', role: 'Solver', reviewerId, avatar: { shape: 'frog' }, color: 'aurora' }
    const tree = VoiceMode({
      sessionId: bot.id, roster: { byId: { b: bot }, roomsById: {} },
      actions: { speech: () => null },
      useSessions: select => select({ byId: {} }),
      useSessionStatus: select => select(new Map()),
    })
    const orb = nodes(tree).find(node => node.props.className === 'bt-voice-orb')
    const mark = orb.props.children.find(node => node?.type?.name === 'BotMark')
    const drawn = mark.type(mark.props)
    const face = drawn.type(drawn.props)
    const shape = bot.avatar?.shape ?? defaultShape(bot.id)
    assert.equal(face.props['data-shape'], shape)
    assert.equal(face.props.children[0].props.dangerouslySetInnerHTML.__html.replace(/bt-mark-\d+/g, MASK_ID), characterMarkup(shape, bot.color))
  }
})

test('VoiceMode clears waiting state, resets phase, and shows note when actions.send rejects', async () => {
  const slots = []
  let at = 0
  let dirty = true
  let tree
  let effects = []
  let outline = []
  const listeners = new Set()
  const effect = (run, deps) => {
    const i = at++
    const prev = slots[i]
    if (!prev || deps.some((v, idx) => v !== prev.deps[idx])) {
      effects.push(() => { prev?.cleanup?.(); slots[i] = { deps, cleanup: run() } })
    }
  }
  const hooks = {
    createElement: element,
    Fragment: 'fragment',
    createContext: value => ({ value }),
    useContext: ctx => ctx.value,
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'v-id',
    useRef: (current) => { const i = at++; return slots[i] ??= { current } },
    useState: (init) => {
      const i = at++
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], (val) => {
        const next = typeof val === 'function' ? val(slots[i]) : val
        if (slots[i] !== next) { slots[i] = next; dirty = true }
      }]
    },
    useEffect: (run, deps = []) => effect(run, deps),
    useLayoutEffect: (run, deps = []) => effect(run, deps),
    useSyncExternalStore: (_sub, snap) => snap(),
  }
  let recognition
  const g = browser({ hooks })
  g.globals.document.querySelector = () => null
  g.globals.navigator = {}
  g.globals.window.SpeechRecognition = class {
    constructor() { recognition = this }
    start() {}
    stop() {}
    abort() {}
  }
  const spoken = []
  g.globals.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
  g.globals.window.speechSynthesis = { cancel() {}, speak(u) { spoken.push(u.text) } }
  const mod = load(code, g.globals)
  let sendImpl = async () => { throw new Error('send RPC error') }
  const bot = { id: 'b', name: 'Fixture', role: 'Solver', avatar: { shape: 'frog' }, color: 'aurora' }
  const props = {
    sessionId: 'b',
    roster: { byId: { b: bot }, roomsById: {} },
    actions: {
      speech: () => null,
      send: (...args) => sendImpl(...args),
      closingReply: () => 'unexpected reply',
      watchTurns: (id, fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      closeVoice() {},
    },
    useSessions: select => select({ byId: {}, projectionsBySession: { b: { values: { turnOutline: outline } } } }),
    useSessionStatus: select => select(new Map()),
  }
  const render = () => {
    while (dirty) {
      dirty = false
      at = 0
      effects = []
      tree = mod.VoiceMode(props)
      for (const run of effects) run()
    }
  }
  render()
  await new Promise(resolve => setTimeout(resolve, 280))
  assert.ok(recognition, 'SpeechRecognition should have started')
  recognition.onresult({
    resultIndex: 0,
    results: [Object.assign([{ transcript: 'hello' }], { isFinal: true })],
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  render()
  const noteNode = nodes(tree).find(n => n.props?.className === 'bt-voice-note')
  assert.ok(noteNode, 'expected voice error note after send failure')
  assert.match(JSON.stringify(noteNode.props.children), /send RPC error/)
  const stage = nodes(tree).find(n => n.props?.className === 'bt-voice-stage')
  assert.equal(stage.props['data-phase'], 'listening')
  // Subsequent unrelated outline change must not speak as a reply to the failed send (waiting.current cleared).
  outline = [{ turn: 1 }]
  dirty = true
  render()
  assert.deepEqual(spoken, [])

  // T03: a stale send rejection from an earlier turn must NOT clear waiting.current of a newer turn.
  let rejectFirst
  sendImpl = () => new Promise((_resolve, reject) => { rejectFirst = reject })
  recognition.onresult({
    resultIndex: 0,
    results: [Object.assign([{ transcript: 'first utterance' }], { isFinal: true })],
  })
  render()
  // Pause (increments turn.current), resume, then submit a second utterance.
  const pauseBtn = nodes(tree).find(n => n.type === 'button' && n.props?.['aria-label'] === 'Pause')
  assert.ok(pauseBtn, 'expected pause button while thinking')
  pauseBtn.props.onClick()
  render()
  const resumeBtn = nodes(tree).find(n => n.type === 'button' && n.props?.['aria-label'] === 'Resume listening')
  assert.ok(resumeBtn, 'expected resume button while paused')
  resumeBtn.props.onClick()
  render()
  sendImpl = async () => {}
  recognition.onresult({
    resultIndex: 0,
    results: [Object.assign([{ transcript: 'second utterance' }], { isFinal: true })],
  })
  render()
  // Now the stale first send rejects: it must NOT clear waiting.current or reset phase.
  rejectFirst(new Error('stale failure'))
  await new Promise(resolve => setTimeout(resolve, 20))
  render()
  assert.equal(nodes(tree).find(n => n.props?.className === 'bt-voice-stage').props['data-phase'], 'thinking')
  // When the second utterance's reply arrives, waiting.current is still intact so it speaks!
  outline = [{ turn: 1 }, { turn: 2 }]
  props.actions.closingReply = () => 'fresh reply'
  dirty = true
  render()
  assert.deepEqual(spoken, ['fresh reply'])
})
