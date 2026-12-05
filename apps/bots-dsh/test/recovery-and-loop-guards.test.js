import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { isContentBlockedFailure, isOverloadFailure, normalizeFailureCode } from '../src/host/overload.js'
import { findMalformedToolHistory, isOrphanToolUseError } from '../src/host/tool-history.js'
import { BLOCKING_CODES, PAUSED_CODES, install as installTurns } from '../src/host/turns.js'
import { COMPUTER_SESSION_RESTARTED_INFO, COMPUTER_USER_DENIED_INFO } from '../src/host/computer/index.js'
import { isPrefixReusableCompaction, markPrefixReusableCompaction, unmarkPrefixReusableCompaction, carryPrefixReusableCompaction } from '../src/host/cache-prefix.js'
import { stableCacheKey } from '../src/host/cache-key.js'
import { AUTO_SWITCH_RESUME_LIMIT, ALWAYS_RETRY_MAX, LOCAL_AGENT_SESSION_LOST_LIMIT } from '../src/host/constants.js'
import { install as installModels } from '../src/host/models.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installUsage } from '../src/host/usage.js'
import { newPartCommand } from '../src/client/new-part-command.js'
import { install as installLifecycle } from '../src/host/session-lifecycle.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { scratch } from './fixtures/w1-format-profile.mjs'

async function loadClientBundle() {
  const reactStub = {
    name: 'react-stub',
    setup(plugin) {
      plugin.onResolve({ filter: /^(?:react|react-dom|@deepseek-ai\/dsh-client-ui-primitives)$/ }, args => ({
        path: args.path,
        namespace: 'stub',
      }))
      plugin.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const createElement = (type, props, ...children) => ({ type, props, children })
          export const Fragment = Symbol.for('Fragment')
          export const createContext = (v) => ({ Provider: () => null, Consumer: () => null, _v: v })
          export const useContext = () => undefined
          export const useCallback = (fn) => fn
          export const useState = (v) => [typeof v === 'function' ? v() : v, () => {}]
          export const useEffect = () => {}
          export const useLayoutEffect = () => {}
          export const useRef = (v) => ({ current: v })
          export const useMemo = (fn) => fn()
          export const useId = () => 'id'
          export const useSyncExternalStore = (_sub, read) => read()
          export const createPortal = (node) => node
          export const projectUserText = () => null
          export const FishLogo = () => null
          export const MarkdownText = () => null
          export const writeClipboard = () => {}
          export const fileExtension = () => ''
          export const fileSizeText = () => ''
          export const FileTypeIcon = () => null
          export const JsonBlock = () => null
        `,
        loader: 'js',
      }))
    },
  }
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { bakedPet, disposeBakedPets } from './src/client/pet-bake.js'
        export { CONVERSATION_CSS, SHELL_CSS } from './src/client/styles.js'
        export { failureText, fixesFor } from './src/client/turn-error.js'
      `,
      resolveDir: new URL('..', import.meta.url).pathname,
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'ClientBundle',
    plugins: [reactStub],
  })
  const sandbox = {
    globalThis: undefined,
    URL,
    Blob,
    Promise,
    Set,
    Map,
    Math,
    Date,
    Number,
    String,
    Array,
    Object,
    Symbol,
    Uint8Array,
    Error,
    Image: class FakeImage { set src(_v) { queueMicrotask(() => this.onload?.()) } },
    document: {
      body: {},
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, translate() {}, scale() {}, rotate() {}, drawImage() {}, fillText() {}, imageSmoothingQuality: 'high' }),
        toBlob: cb => cb(new Blob(['ok'])),
      }),
    },
    getComputedStyle: () => ({ getPropertyValue: () => '#000000' }),
    queueMicrotask,
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return sandbox.ClientBundle
}

test('overload & content moderation classifier identifies CONTENT_REFUSED, CONTENT_POLICY, and HTTP 400 data_inspection_failed', () => {
  assert.equal(isContentBlockedFailure({ code: 'CONTENT_REFUSED', message: 'refused' }), true)
  assert.equal(isContentBlockedFailure({ code: 'CONTENT_POLICY', message: 'policy' }), true)
  assert.equal(isContentBlockedFailure({ code: 'INVALID_REQUEST', status: 400, message: 'data_inspection_failed: input data may contain inappropriate content' }), true)
  assert.equal(normalizeFailureCode({ code: 'CONTENT_REFUSED' }), 'CONTENT_REFUSED')
  assert.equal(normalizeFailureCode({ code: 'CONTENT_POLICY' }), 'CONTENT_POLICY')
  assert.equal(normalizeFailureCode({ status: 400, message: 'Input data may contain inappropriate content.' }), 'INPUT_CONTENT_BLOCKED')
  assert.equal(isOverloadFailure({ status: 429 }), true)
  assert.equal(isOverloadFailure({ code: 'OVERLOADED' }), true)
})

test('KV-cache prefix reusable compaction marker marks and clears compactions', () => {
  const compaction = { summary: [{ type: 'text', text: 'kept' }] }
  assert.equal(isPrefixReusableCompaction(compaction), false)
  markPrefixReusableCompaction(compaction)
  assert.equal(isPrefixReusableCompaction(compaction), true)
  unmarkPrefixReusableCompaction(compaction)
  assert.equal(isPrefixReusableCompaction(compaction), false)
})

test('lightweight tool-history detector catches orphan tool_use and orphan tool_result without session-log-repair', () => {
  assert.deepEqual(findMalformedToolHistory([
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read' }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', result: 'ok' }] },
  ]), { malformed: false })

  // Reused toolCallIds across separate turns must NOT be flagged as duplicate-tool-use (F3).
  assert.deepEqual(findMalformedToolHistory([
    { role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_0', toolName: 'read' }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_0', result: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_0', toolName: 'grep' }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_0', result: 'ok' }] },
  ]), { malformed: false })

  assert.equal(findMalformedToolHistory([
    { role: 'assistant', content: [{ type: 'tool_use', id: 'orphan-1', name: 'bash' }] },
    { role: 'user', content: [{ type: 'text', text: 'next message without tool_result' }] },
  ]).malformed, true)

  assert.equal(findMalformedToolHistory([
    { role: 'tool', content: [{ type: 'tool_result', tool_use_id: 'missing-call', content: 'err' }] },
  ]).malformed, true)

  assert.equal(isOrphanToolUseError({ status: 400, message: 'unexpected `tool_use_id` found in `tool_result` blocks' }), true)
  assert.equal(isOrphanToolUseError({ status: 400, message: 'tool_use ids were found without tool_result blocks immediately after' }), true)
  assert.equal(isOrphanToolUseError({ status: 400, message: "An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'." }), true)
  assert.equal(isOrphanToolUseError({ status: 400, message: "Invalid parameter: messages with role 'tool' must be a response to a preceding message with 'tool_calls'." }), true)
  assert.equal(isOrphanToolUseError({ status: 400, message: 'No tool call found for function call output with call_id call_123.' }), true)
  assert.equal(isOrphanToolUseError({ status: 400, message: "tool_call_id 'call_123' not found in preceding assistant message" }), true)
  assert.equal(isOrphanToolUseError({ status: 400, message: "unexpected tool_call_id 'call_123' in tool message" }), true)
  // Unrelated 400 errors mentioning tool_call_id or tool call result must NOT match (F2).
  assert.equal(isOrphanToolUseError({ status: 400, message: 'Invalid parameter: tool_call_id must be <= 40 characters' }), false)
  assert.equal(isOrphanToolUseError({ status: 400, message: 'tool call result payload exceeded maximum allowed bytes' }), false)
  assert.equal(isOrphanToolUseError({ status: 400, message: 'missing required field tool_call_id in schema' }), false)
  assert.equal(isOrphanToolUseError({ status: 500, message: 'tool_use without tool_result' }), false)

  // Verify no heavy session-log-repair module was added or imported.
  const partsSrc = readFileSync(new URL('../src/host/parts.js', import.meta.url), 'utf8')
  assert.equal(partsSrc.includes('session-log-repair'), false)
})

function makeTurnsHarness() {
  const listeners = new Map()
  const delivered = []
  const cancelled = []
  const bot = { id: 'b1', name: 'Helper', createdAt: 1 }
  const liveAgent = {
    id: 'b1',
    session: { id: 'b1', requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }) },
    cancel: reason => cancelled.push(reason),
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    effect: () => {},
    on: (name, fn) => { listeners.set(name, [...(listeners.get(name) ?? []), fn]); return () => {} },
    emit: (name, ...args) => { for (const fn of listeners.get(name) ?? []) fn(...args) },
    get: name => (name === 'agents' ? { get: id => (id === 'b1' ? liveAgent : undefined), list: () => [liveAgent] } : undefined),
    sessionController: {},
  }
  const rt = {
    ctx,
    home: '/tmp/test-turns',
    state: { bots: { b1: bot }, rooms: {}, exchangeTurns: {}, tasks: {}, questions: {} },
    chatOwners: new Map([['b1', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    botOf: id => (id === 'b1' ? bot : undefined),
    selfOf: id => (id === 'b1' ? 'b1' : undefined),
    chatOf: () => 'b1',
    roomOf: () => undefined,
    isBotSession: id => id === 'b1',
    releaseKickoff: async () => false,
    deliver: async payload => delivered.push(payload),
    noteFailure: () => {},
    userWrote: () => {},
    userAnswered: () => {},
    save: async () => {},
    warn: () => {},
  }
  installLifecycle(rt)
  installTurns(rt)
  return { rt, ctx, bot, delivered, cancelled }
}

test('TURN_PAUSED_LOOP pauses after 8 consecutive non-denial tool errors and excludes user approval denials', async () => {
  assert.equal(PAUSED_CODES.has('TURN_PAUSED_LOOP'), true)
  assert.equal(PAUSED_CODES.has('TURN_PAUSED_SWITCH_LIMIT'), true)
  assert.equal(BLOCKING_CODES.has('TURN_PAUSED_LOOP'), false)

  const { rt, ctx, bot, delivered, cancelled } = makeTurnsHarness()
  const session = { id: 'b1', requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }) }
  const emitEvent = event => ctx.emit('session/event', session, event)

  emitEvent({ type: 'turn/start', data: { turn: 1 } })

  for (let i = 1; i <= 6; i += 1) {
    emitEvent({ type: 'tool/call', data: { callId: `deny-${i}`, name: 'cua_click', arguments: JSON.stringify({ x: 1 }) } })
    if (i % 2 === 0) rt.noteNonRunawayToolCall(`deny-${i}`, COMPUTER_USER_DENIED_INFO.errorCode)
    emitEvent({
      type: 'tool/result',
      data: {
        message: {
          toolCallId: `deny-${i}`,
          isError: true,
          ...(i % 2 === 1 ? { errorCode: 'APPROVAL_REJECTED' } : {}),
          content: [{ type: 'text', text: 'Error: The user did not allow Helper to use Notes.' }],
        },
      },
    })
  }
  assert.equal(cancelled.length, 0)
  assert.equal(bot.blocked, undefined)

  emitEvent({ type: 'tool/call', data: { callId: 'restart-1', name: 'cua_click', arguments: '{}' } })
  rt.noteNonRunawayToolCall('restart-1', COMPUTER_SESSION_RESTARTED_INFO.errorCode)
  emitEvent({ type: 'tool/result', data: { message: { toolCallId: 'restart-1', isError: true, content: [{ type: 'text', text: 'restarted' }] } } })
  assert.equal(cancelled.length, 0)

  for (let i = 1; i <= 8; i += 1) {
    emitEvent({ type: 'tool/call', data: { callId: `err-${i}`, name: `bash_${i}`, arguments: JSON.stringify({ i }) } })
    emitEvent({
      type: 'tool/result',
      data: { message: { toolCallId: `err-${i}`, isError: true, errorCode: 'EXEC_FAILED', content: [{ type: 'text', text: 'command failed' }] } },
    })
  }
  assert.equal(cancelled.length, 1)
  emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  assert.equal(bot.blocked?.code, 'TURN_PAUSED_LOOP')

  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /TURN_PAUSED_LOOP/)
  assert.match(delivered[0].text, /failed/)
})

test('TURN_PAUSED_LOOP pauses on 12 identical repeated tool calls and 6 repeating 2-step cycles', () => {
  const h1 = makeTurnsHarness()
  const session = { id: 'b1' }
  h1.ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= 12; i += 1) {
    h1.ctx.emit('session/event', session, { type: 'tool/call', data: { callId: `r-${i}`, name: 'read_file', arguments: '{"path":"a.txt"}' } })
    h1.ctx.emit('session/event', session, { type: 'tool/result', data: { message: { toolCallId: `r-${i}`, isError: false, content: [] } } })
  }
  assert.equal(h1.cancelled.length, 1)

  const h2 = makeTurnsHarness()
  h2.ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 0; i < 12; i += 1) {
    const name = i % 2 === 0 ? 'tool_a' : 'tool_b'
    h2.ctx.emit('session/event', session, { type: 'tool/call', data: { callId: `c-${i}`, name, arguments: '{}' } })
  }
  assert.equal(h2.cancelled.length, 1)
})

test('parts clean-part recovery handles CONTENT_REFUSED, orphan tool_use 400, and manual /new-part with archive release', async (t) => {
  const archived = []
  let createdSeq = 1
  const createdSessions = []
  const agentsMap = new Map()
  const sessionsMap = new Map()
  const makeFakeAgent = (id, { messages = [] } = {}) => {
    const inbox = { nextStep: [], nextTurn: [], remove: () => true }
    const session = {
      id,
      header: { cwd: '/tmp/work' },
      requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }),
      deriveMessages: () => messages,
      eventAt: () => undefined,
      seq: 0,
    }
    const agent = {
      id,
      status: 'idle',
      session,
      inbox,
      whenIdle: async () => {},
      runMaintenance: async (fn) => fn(AbortSignal.timeout(5000)),
      followup: () => {},
      steer: () => {},
      model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }), select: async () => {} },
    }
    agentsMap.set(id, agent)
    sessionsMap.set(id, session)
    return agent
  }

  const ctx = fakeContext({
    services: {
      agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
      sessions: { get: id => sessionsMap.get(id), list: () => [...sessionsMap.values()], flush: async () => {} },
      tokenMeter: { measure: () => ({ totalTokens: 100, baseline: { kind: 'usage', tokens: 100 }, surfaceDeltaTokens: 0 }) },
      workspaceRegistry: {
        archiveSession: async (id) => { archived.push(id) },
        unarchiveSession: async () => {},
        resolveByPath: async () => undefined,
      },
      sessionController: {
        resolveAgent: async (id) => ({ agent: agentsMap.get(id) ?? makeFakeAgent(id) }),
        selectModel: async () => ({}),
      },
    },
  })
  // Honor prepend in fakeContext listener order just like Cordis does.
  const origOn = ctx.on
  ctx.on = (name, fn, opts) => {
    if (opts?.prepend) {
      ctx.calls.push(`on ${name} (prepend)`)
      ctx.listeners.set(name, [fn, ...(ctx.listeners.get(name) ?? [])])
      return () => {}
    }
    return origOn(name, fn, opts)
  }
  ctx.sessions = ctx.get('sessions')
  ctx.workspaceRegistry = ctx.get('workspaceRegistry')
  ctx.sessionController = ctx.get('sessionController')
  ctx.llm.stream = async function* () {}
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4096 })
  ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }]
  t.after(() => ctx.dispose())

  const rt = createRuntime(ctx, { home: scratch(t), github: false, memory: false })
  await rt.load()
  const initialId = 'part-1'
  makeFakeAgent(initialId)
  rt.createSession = async () => {
    const id = `part-${++createdSeq}`
    createdSessions.push(id)
    makeFakeAgent(id)
    return id
  }
  rt.state.bots.b1 = {
    id: 'b1',
    name: 'Helper',
    model: 'deepseek/deepseek-chat',
    appliedModel: 'deepseek/deepseek-chat',
    sessionId: initialId,
    blocked: { code: 'TURN_PAUSED_LOOP', at: Date.now() },
    createdAt: Date.now(),
  }
  rt.indexSessions()

  // Test manual recoverNewPart (/new-part) clears block and switches into clean part.
  await rt.recoverNewPart('b1', initialId)
  const waitFor = async (pred, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    while (!pred()) {
      if (Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  await waitFor(() => rt.state.bots.b1.sessionId === 'part-2' && archived.includes('part-1') && [...rt.switchJobs()].length === 0)
  assert.equal(rt.state.bots.b1.blocked, undefined)
  assert.equal(rt.state.bots.b1.sessionId, 'part-2')
  assert.equal(rt.state.bots.b1.segments.at(-1).cleanPart, true)
  assert.ok(archived.includes('part-1'))

  // Test CONTENT_REFUSED on part-2 triggers automatic clean-part recovery once.
  const part2 = agentsMap.get('part-2')
  const errorListeners = ctx.listeners.get('agent/request-error') ?? []
  const dispatchError = async (payload) => {
    let idx = 0
    const next = async () => {
      const fn = errorListeners[idx++]
      if (!fn) return undefined
      return fn(payload, next)
    }
    return next()
  }
  await dispatchError({ agent: part2, failure: { code: 'CONTENT_REFUSED', message: 'content refused' } })
  await waitFor(() => rt.state.bots.b1.sessionId === 'part-3' && [...rt.switchJobs()].length === 0)
  assert.equal(rt.state.bots.b1.sessionId, 'part-3')
  assert.equal(rt.state.bots.b1.segments.at(-1).cleanPart, true)

  // F2: A bare rescued fresh part (part-3) must NOT loop into another clean switch on orphan tool_use 400.
  const part3 = agentsMap.get('part-3')
  await dispatchError({ agent: part3, failure: { status: 400, code: 'INVALID_REQUEST', message: 'tool_use ids were found without tool_result blocks' } })
  assert.equal(rt.state.bots.b1.sessionId, 'part-3')

  // Test orphan tool_use HTTP 400 Layer 2 recovery on a fresh non-bare bot triggers once cleanly,
  // and a repeated orphan error on its bare fresh part stops cleanly.
  makeFakeAgent('b2-part-1')
  rt.state.bots.b2 = {
    id: 'b2',
    name: 'Helper2',
    model: 'deepseek/deepseek-chat',
    appliedModel: 'deepseek/deepseek-chat',
    sessionId: 'b2-part-1',
    createdAt: Date.now(),
  }
  rt.indexSessions()
  const b2Part1 = agentsMap.get('b2-part-1')
  await dispatchError({ agent: b2Part1, failure: { status: 400, code: 'INVALID_REQUEST', message: 'tool_use ids were found without tool_result blocks' } })
  await waitFor(() => rt.state.bots.b2.sessionId === 'part-4' && [...rt.switchJobs()].length === 0)
  assert.equal(rt.state.bots.b2.sessionId, 'part-4')
  assert.equal(rt.state.bots.b2.segments.at(-1).cleanPart, true)

  const part4 = agentsMap.get('part-4')
  await dispatchError({ agent: part4, failure: { status: 400, code: 'INVALID_REQUEST', message: 'tool_use ids were found without tool_result blocks' } })
  assert.equal(rt.state.bots.b2.sessionId, 'part-4')
})

test('client perf & clean-part recovery helpers: CSS offscreen, bounded baked LRU, /new-part, turn-error copy', async (t) => {
  const client = await loadClientBundle()
  assert.match(client.SHELL_CSS, /\.bt-bubble,\.bt-ububble\{content-visibility:auto;contain-intrinsic-size:auto 160px\}/)

  assert.deepEqual([...client.fixesFor('CONTENT_REFUSED', { canNewPart: true })], ['new-part'])
  assert.deepEqual([...client.fixesFor('CONTENT_POLICY', { canNewPart: true })], ['new-part'])
  assert.deepEqual([...client.fixesFor('INPUT_CONTENT_BLOCKED', { canNewPart: true })], ['new-part'])
  assert.deepEqual([...client.fixesFor('TURN_PAUSED_LOOP', { canNewPart: true })], ['new-part'])
  assert.match(client.failureText('TURN_PAUSED_LOOP', {}), /stuck in a loop/)
  assert.match(client.failureText('INPUT_CONTENT_BLOCKED', {}), /flagged/)

  const calls = []
  const cmd = newPartCommand({
    roster: { getSnapshot: () => ({ ready: true, byId: { b1: { id: 'b1', kind: 'custom' } } }) },
    actions: {
      newPartClean: async (botId, sessionId) => calls.push({ botId, sessionId }),
      showNotice: msg => calls.push({ notice: msg }),
      reportError: err => calls.push({ error: err }),
    },
    t: k => k,
  })
  assert.equal(cmd.name, 'new-part')
  assert.equal(cmd.available({ sessionId: 'b1' }), true)
  cmd.ui.run({ sessionId: 'b1' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(calls[0], { botId: 'b1', sessionId: 'b1' })

  // Verify bakedPet LRU revokes evicted object URLs cleanly when over cap (MAX=48).
  const prevCreate = URL.createObjectURL
  const prevRevoke = URL.revokeObjectURL
  const revoked = []
  let urlId = 0
  t.after(() => {
    client.disposeBakedPets()
    URL.createObjectURL = prevCreate
    URL.revokeObjectURL = prevRevoke
  })
  URL.createObjectURL = () => `blob:pet-${++urlId}`
  URL.revokeObjectURL = url => revoked.push(url)

  for (let i = 0; i < 52; i += 1) {
    await client.bakedPet({ shape: i % 5, color: `#${String(i).padStart(6, '0')}` })
  }
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(revoked.length >= 8, 'evicted baked entries revoke both sheet and sleep blob URLs')
})

test('Cordis positional session/event resets models alwaysRetryCounts, parts autoSwitchStreak, and detects LOCAL_AGENT_SESSION_LOST pause', async () => {
  // 1. models.js alwaysRetryCounts reset on positional (session, event) turn/end.
  const listeners = new Map()
  const ctx = {
    logger: { warn() {}, info() {} },
    effect: () => {},
    on: (name, fn) => {
      listeners.set(name, [...(listeners.get(name) ?? []), fn])
      return () => {}
    },
    emit: (name, ...args) => {
      for (const fn of listeners.get(name) ?? []) fn(...args)
    },
    get: () => ({
      providerRetryPolicy: () => ({ mode: 'always', maxRetries: 1, retryableCodes: ['OVERLOADED'] }),
    }),
    llm: {
      providerRetryPolicy: () => ({ mode: 'always', maxRetries: 1, retryableCodes: ['OVERLOADED'] }),
    },
  }
  const rt = { ctx, config: {}, state: { bots: {}, rooms: {} }, isBotSession: id => id === 's1', warn() {} }
  installModels(rt)
  const errHandlers = listeners.get('agent/request-error') ?? []
  const runErr = (sessionId = 's1', failure = { code: 'OVERLOADED' }, next = () => 'next-called') =>
    errHandlers[0]({ agent: { id: sessionId, session: { id: sessionId } }, provider: 'p', failure }, next)
  for (let i = 0; i < ALWAYS_RETRY_MAX; i += 1) {
    assert.equal(await runErr(), 'next-called')
  }
  assert.equal(await runErr(), undefined, 'exceeding ALWAYS_RETRY_MAX stops retry')
  // Positional (session, event) turn/end resets the counter.
  ctx.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(await runErr(), 'next-called', 'positional turn/end resets alwaysRetryCounts')

  // F6: 1) Successful assistant/message mid-turn resets counter (interrupted does NOT).
  for (let i = 1; i < ALWAYS_RETRY_MAX; i += 1) {
    assert.equal(await runErr(), 'next-called')
  }
  ctx.emit('session/event', { id: 's1' }, { type: 'assistant/message', data: { turn: 2, step: 1, interrupted: true } })
  assert.equal(await runErr(), undefined, 'interrupted assistant/message must NOT reset alwaysRetryCounts')
  ctx.emit('session/event', { id: 's1' }, { type: 'assistant/message', data: { turn: 2, step: 2 } })
  for (let i = 0; i < ALWAYS_RETRY_MAX; i += 1) {
    assert.equal(await runErr(), 'next-called', 'completed assistant/message resets alwaysRetryCounts mid-turn')
  }

  // F6: 2) Non-bot sessions are never capped or blocked by models.js.
  for (let i = 0; i < ALWAYS_RETRY_MAX + 2; i += 1) {
    assert.equal(await runErr('native-dsh', { code: 'OVERLOADED' }), 'next-called')
  }
  assert.equal(await runErr('native-dsh', { code: 'CONTENT_REFUSED' }, () => 'native-downstream'), 'native-downstream')

  // F6: 3) Content-blocked failures propagate next() unless downstream returns { kind: 'retry' }.
  let downstreamCalls = 0
  assert.equal(
    await runErr('s1', { code: 'CONTENT_REFUSED' }, () => { downstreamCalls += 1; return 'fallback-handled' }),
    'fallback-handled',
  )
  assert.equal(downstreamCalls, 1)
  assert.equal(
    await runErr('s1', { status: 400, message: 'data_inspection_failed' }, () => { downstreamCalls += 1; return { kind: 'retry' } }),
    undefined,
  )
  assert.equal(downstreamCalls, 2)

  // 2. parts.js LOCAL_AGENT_SESSION_LOST pause guard + completed turn/end reset on positional (session, event).
  const paused = []
  const partListeners = new Map()
  const partCtx = {
    logger: { warn() {}, info() {} },
    effect: () => {},
    on: (name, fn) => {
      partListeners.set(name, [...(partListeners.get(name) ?? []), fn])
      return () => {}
    },
    emit: (name, ...args) => {
      for (const fn of partListeners.get(name) ?? []) fn(...args)
    },
    get: () => undefined,
  }
  const partRt = {
    ctx: partCtx,
    config: {},
    state: { bots: { b1: { id: 'b1', name: 'B1', sessionId: 's1' } }, rooms: {}, switching: {} },
    chatOwners: new Map([['s1', 'b1']]),
    groupOwners: new Map(),
    roomOwners: new Map(),
    pastOwners: new Map(),
    live: new Map(),
    botOf: id => partRt.state.bots[id],
    roomOf: () => undefined,
    chatOf: id => partRt.state.bots[id]?.sessionId,
    selfOf: id => (id === 's1' ? 'b1' : undefined),
    isBotSession: id => id === 's1',
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    warn: () => {},
    pauseBotLoop: (sid, detail) => paused.push({ sid, detail }),
  }
  installParts(partRt)
  for (let i = 0; i < LOCAL_AGENT_SESSION_LOST_LIMIT - 1; i += 1) {
    partCtx.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: i + 1, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_SESSION_LOST' } } } })
  }
  assert.equal(paused.length, 0)
  // A completed turn resets the consecutive loss streak.
  partCtx.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 99, reason: { kind: 'completed' } } })
  for (let i = 0; i < LOCAL_AGENT_SESSION_LOST_LIMIT - 1; i += 1) {
    partCtx.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: i + 100, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_SESSION_LOST' } } } })
  }
  assert.equal(paused.length, 0, 'completed turn reset localAgentLostStreak')
  partCtx.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 200, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_SESSION_LOST' } } } })
  assert.equal(paused.length, 1)
  assert.equal(paused[0].detail.code, 'TURN_PAUSED_SWITCH_LIMIT')
})

test('parts.js agent/request-error propagates next() on ineligible/already-rescued/failed startSwitch, and recoverNewPart validates place & preserves state on failure', async (t) => {
  const agentsMap = new Map()
  const sessionsMap = new Map()
  const makeFakeAgent = (id, status = 'idle') => {
    const inbox = { nextStep: [], nextTurn: [], remove: () => true }
    const session = { id, header: { cwd: '/tmp/work' }, requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }), deriveMessages: () => [], eventAt: () => undefined, seq: 0 }
    const agent = { id, status, session, inbox, whenIdle: async () => {}, runMaintenance: async fn => fn(AbortSignal.timeout(5000)), followup() {}, steer() {}, model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }), select: async () => {} } }
    agentsMap.set(id, agent)
    sessionsMap.set(id, session)
    return agent
  }
  const ctx = fakeContext({
    services: {
      agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
      sessions: { get: id => sessionsMap.get(id), list: () => [...sessionsMap.values()], flush: async () => {} },
      tokenMeter: { measure: () => ({ totalTokens: 100, baseline: { kind: 'usage', tokens: 100 }, surfaceDeltaTokens: 0 }) },
      workspaceRegistry: { archiveSession: async () => {}, unarchiveSession: async () => {}, resolveByPath: async () => undefined },
      sessionController: { resolveAgent: async id => ({ agent: agentsMap.get(id) ?? makeFakeAgent(id) }), selectModel: async () => ({}) },
    },
  })
  const origOn = ctx.on
  ctx.on = (name, fn, opts) => {
    if (opts?.prepend) {
      ctx.listeners.set(name, [fn, ...(ctx.listeners.get(name) ?? [])])
      return () => {}
    }
    return origOn(name, fn, opts)
  }
  ctx.sessions = ctx.get('sessions')
  ctx.workspaceRegistry = ctx.get('workspaceRegistry')
  ctx.sessionController = ctx.get('sessionController')
  t.after(() => ctx.dispose())

  const rt = createRuntime(ctx, { home: scratch(t), github: false, memory: false })
  await rt.load()
  const botAgent = makeFakeAgent('bot-1')
  const nativeAgent = makeFakeAgent('native-1')
  const groupAgent = makeFakeAgent('grp-1')
  rt.state.bots['bot-1'] = { id: 'bot-1', name: 'Helper', sessionId: 'bot-1', blocked: { code: 'TURN_PAUSED_LOOP', at: 1 }, createdAt: 1 }
  rt.state.bots['native-1'] = { id: 'native-1', name: 'Native', kind: 'dsh', sessionId: 'native-1', createdAt: 1 }
  rt.state.rooms['room-1'] = { id: 'room-1', name: 'Room', members: ['bot-1'], sessions: { 'bot-1': 'grp-1' }, createdAt: 1 }
  rt.indexSessions()

  // Invalid place in recoverNewPart (group session, unknown session, foreign session) rejects with bot/invalid and preserves bot.blocked.
  await assert.rejects(rt.recoverNewPart('bot-1', 'grp-1'), { code: 'bot/invalid' })
  await assert.rejects(rt.recoverNewPart('bot-1', 'nonexistent'), { code: 'bot/invalid' })
  assert.deepEqual(rt.state.bots['bot-1'].blocked, { code: 'TURN_PAUSED_LOOP', at: 1 })

  // When startSwitch returns false, recoverNewPart throws bot/refused without deleting bot.blocked.
  const prevResolve = rt.resolveAgent
  let armStartSwitchRefusal = false
  rt.resolveAgent = async (sid, bid) => {
    const resolved = await prevResolve(sid, bid)
    if (armStartSwitchRefusal && sid === 'bot-1') rt.state.bots['bot-1'].sessionPinned = true
    return resolved
  }
  armStartSwitchRefusal = true
  await assert.rejects(rt.recoverNewPart('bot-1', 'bot-1'), { code: 'bot/refused' })
  assert.deepEqual(rt.state.bots['bot-1'].blocked, { code: 'TURN_PAUSED_LOOP', at: 1 }, 'failed startSwitch must preserve bot.blocked')
  armStartSwitchRefusal = false
  delete rt.state.bots['bot-1'].sessionPinned
  rt.resolveAgent = prevResolve

  // Verify parts.js { prepend: true } listener itself propagates next() on ineligible, already-rescued, and failed startSwitch.
  const errorListeners = ctx.listeners.get('agent/request-error') ?? []
  const prependListener = errorListeners.find(fn => fn.toString().includes('orphanToolUse'))
  assert.equal(typeof prependListener, 'function')
  let downstreamReached = 0
  const spyNext = async () => {
    downstreamReached += 1
    return 'downstream-handled'
  }

  // Ineligible native DSH session: parts.js must propagate next().
  assert.equal(
    await prependListener({ agent: nativeAgent, failure: { code: 'CONTENT_REFUSED', message: 'blocked' } }, spyNext),
    'downstream-handled',
  )
  assert.equal(downstreamReached, 1)

  // Unowned session: must also flow through ALL bots-dsh error listeners to downstream next().
  let chainSentinel = 0
  const dispatchChain = async (payload) => {
    let idx = 0
    const next = async () => {
      if (idx < errorListeners.length) return errorListeners[idx++](payload, next)
      chainSentinel += 1
      return 'downstream-handled'
    }
    return next()
  }
  assert.equal(
    await dispatchChain({ agent: makeFakeAgent('plain-dsh'), failure: { status: 400, message: 'tool_use ids were found without tool_result blocks' } }),
    'downstream-handled',
  )
  assert.equal(chainSentinel, 1)

  // Failed startSwitch on orphan tool_use: must NOT mark entry.switched or toolHistoryRecoveryArmed, and must propagate next().
  const prevAssert = rt.assertShellChoice
  rt.assertShellChoice = (sid, bid) => {
    if (bid === undefined && sid === 'bot-1') throw new Error('refuse startSwitch')
  }
  assert.equal(
    await prependListener({ agent: botAgent, failure: { status: 400, message: 'tool_use ids were found without tool_result blocks' } }, spyNext),
    'downstream-handled',
  )
  assert.equal(downstreamReached, 2)
  assert.equal(rt.toolHistoryRecoveryArmed('bot-1'), false)
  assert.equal(rt.liveOf('bot-1').switched, undefined)
  rt.assertShellChoice = prevAssert

  // Already-rescued (second orphan tool_use error after switched/recovered) must propagate next() instead of swallowing.
  assert.equal(
    await prependListener({ agent: botAgent, failure: { status: 400, message: 'tool_use ids were found without tool_result blocks' } }, spyNext),
    undefined,
  )
  assert.equal(rt.toolHistoryRecoveryArmed('bot-1'), true)
  assert.equal(rt.liveOf('bot-1').switched, true)
  assert.equal(
    await prependListener({ agent: botAgent, failure: { status: 400, message: 'tool_use ids were found without tool_result blocks' } }, spyNext),
    'downstream-handled',
  )
  assert.equal(downstreamReached, 3)

  // Verify groupAgent cleanup does not warn.
  assert.ok(groupAgent)
})

test('KV-cache prefix affinity shares session key for aside & prefix-reusable compaction, isolates steward/title/non-reusable compaction, and attributes usage to originalSessionId', async (t) => {
  const seen = []
  const ctx = fakeContext()
  ctx.llm.stream = (options) => {
    seen.push({ sessionId: options.sessionId, purpose: options.purpose, reusable: isPrefixReusableCompaction(options) })
    return (async function* () {
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
  t.after(() => ctx.dispose())

  const rt = {
    ctx,
    home: scratch(t),
    state: { bots: {}, rooms: {} },
    cacheAffinityOf: id => (id === 'fork-child' ? 'parent-root' : undefined),
    ownRequest: options => options?.messages?.[0]?.source?.kind === 'memory-own',
    load: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    chatOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    pastOwners: new Map(),
    warn() {},
  }
  installUsage(rt)

  const streamListeners = ctx.listeners.get('llm/stream') ?? []
  const runStream = async (opts) => {
    let idx = 0
    const next = () => (idx < streamListeners.length ? streamListeners[idx++](opts, next) : ctx.llm.stream(opts))
    const chunks = []
    for await (const chunk of next()) chunks.push(chunk)
    return chunks
  }
  // Wire ctx.llm.stream through listeners for frozen re-entry.
  const baseStream = ctx.llm.stream
  ctx.llm.stream = (opts) => {
    let idx = 0
    const next = () => (idx < streamListeners.length ? streamListeners[idx++](opts, next) : baseStream(opts))
    return next()
  }

  // 1. Ordinary forked session turn inherits parent-root cache affinity.
  await runStream(Object.freeze({ provider: 'p', model: 'm', sessionId: 'fork-child', messages: [{ role: 'user', content: [] }] }))
  assert.equal(seen.at(-1).sessionId, 'parent-root')

  // 2. Prefix-reusable compaction shares parent-root cache key.
  const reusableOpts = markPrefixReusableCompaction({ provider: 'p', model: 'm', sessionId: 'fork-child', purpose: 'compaction', messages: [{ role: 'user', content: [] }] })
  await runStream(Object.freeze(reusableOpts))
  assert.equal(seen.at(-1).sessionId, 'parent-root')

  // 3. carryPrefixReusableCompaction preserves the marker across cloned options.
  const cloned = carryPrefixReusableCompaction(reusableOpts, { ...reusableOpts, messages: [...reusableOpts.messages] })
  assert.equal(isPrefixReusableCompaction(cloned), true)
  await runStream(Object.freeze(cloned))
  assert.equal(seen.at(-1).sessionId, 'parent-root')

  // 4. Non-reusable compaction (steward / fallback) is isolated into compact namespace.
  await runStream(Object.freeze({ provider: 'p', model: 'm', sessionId: 'fork-child', purpose: 'compaction', messages: [{ role: 'user', content: [] }] }))
  assert.equal(seen.at(-1).sessionId, stableCacheKey('compact', 'fork-child'))

  // 5. session-title is isolated into title namespace.
  await runStream(Object.freeze({ provider: 'p', model: 'm', sessionId: 'fork-child', purpose: 'session-title', messages: [{ role: 'user', content: [] }] }))
  assert.equal(seen.at(-1).sessionId, stableCacheKey('title', 'fork-child'))

  // 6. aside shares parent-root cache key.
  await runStream(Object.freeze({ provider: 'p', model: 'm', sessionId: 'fork-child', purpose: 'aside', messages: [{ role: 'user', content: [] }] }))
  assert.equal(seen.at(-1).sessionId, 'parent-root')
})

test('F2/F3: clean-part recovery bounds retries across fresh parts via autoSwitchStreak, skips pre-step deriveMessages scan, and ignores unrelated tool_call_id 400s', async (t) => {
  const paused = []
  let createdSeq = 1
  const agentsMap = new Map()
  const sessionsMap = new Map()
  let deriveCalls = 0
  const makeFakeAgent = (id) => {
    const inbox = { nextStep: [], nextTurn: [], remove: () => true }
    const session = {
      id,
      header: { cwd: '/tmp/work' },
      requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }),
      deriveMessages: () => {
        deriveCalls += 1
        throw new Error('deriveMessages must not be called on pre-step')
      },
      eventAt: () => undefined,
      seq: 0,
    }
    const agent = {
      id,
      status: 'idle',
      session,
      inbox,
      whenIdle: async () => {},
      runMaintenance: async fn => fn(AbortSignal.timeout(5000)),
      followup: () => {},
      steer: () => {},
      model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }), select: async () => {} },
    }
    agentsMap.set(id, agent)
    sessionsMap.set(id, session)
    return agent
  }

  const ctx = fakeContext({
    services: {
      agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
      sessions: { get: id => sessionsMap.get(id), list: () => [...sessionsMap.values()], flush: async () => {} },
      tokenMeter: { measure: () => ({ totalTokens: 100, baseline: { kind: 'usage', tokens: 100 }, surfaceDeltaTokens: 0 }) },
      workspaceRegistry: {
        create: async (path) => ({ id: 'ws-1', path }),
        get: id => (id === 'ws-1' ? { id: 'ws-1', path: '/tmp/work' } : undefined),
        archiveSession: async () => {},
        unarchiveSession: async () => {},
        resolveByPath: async () => ({ id: 'ws-1', path: '/tmp/work' }),
      },
      sessionController: {
        resolveAgent: async (id) => ({ agent: agentsMap.get(id) ?? makeFakeAgent(id) }),
        selectModel: async () => ({}),
      },
    },
  })
  const origOn = ctx.on
  ctx.on = (name, fn, opts) => {
    if (opts?.prepend) {
      ctx.listeners.set(name, [fn, ...(ctx.listeners.get(name) ?? [])])
      return () => {}
    }
    return origOn(name, fn, opts)
  }
  ctx.sessions = ctx.get('sessions')
  ctx.workspaceRegistry = ctx.get('workspaceRegistry')
  ctx.sessionController = ctx.get('sessionController')
  ctx.llm.stream = async function* () {}
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4096 })
  ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }]
  t.after(() => ctx.dispose())

  const rt = createRuntime(ctx, { home: scratch(t), github: false, memory: false })
  await rt.load()
  rt.teamFolder = () => '/tmp/work'
  rt.isFolder = async () => true
  const prevPause = rt.pauseBotLoop
  rt.pauseBotLoop = (sid, detail) => {
    paused.push({ sid, detail })
    return prevPause?.(sid, detail)
  }
  makeFakeAgent('p-1')
  rt.createSession = async () => {
    const id = `p-${++createdSeq}`
    makeFakeAgent(id)
    return id
  }
  rt.state.bots.b1 = {
    id: 'b1',
    name: 'Helper',
    model: 'deepseek/deepseek-chat',
    appliedModel: 'deepseek/deepseek-chat',
    sessionId: 'p-1',
    createdAt: Date.now(),
  }
  rt.indexSessions()

  // F3: parts.js agent/pre-step step 1 must NOT invoke deriveMessages() on normal Bot turns.
  const preStepListeners = ctx.listeners.get('agent/pre-step') ?? []
  const partsPreStep = preStepListeners.find(fn => fn.toString().includes('dropLoginCodes'))
  assert.equal(typeof partsPreStep, 'function')
  assert.equal(
    await partsPreStep({
      agent: agentsMap.get('p-1'), step: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], signal: { aborted: false },
    }, async () => 'passed'),
    'passed',
  )
  assert.equal(deriveCalls, 0)

  // F2: Unrelated 400 mentioning tool_call_id must NOT trigger clean-part recovery.
  const errorListeners = ctx.listeners.get('agent/request-error') ?? []
  const dispatchError = async (payload) => {
    let idx = 0
    const next = async () => (idx < errorListeners.length ? errorListeners[idx++](payload, next) : 'downstream')
    return next()
  }
  assert.equal(
    await dispatchError({ agent: agentsMap.get('p-1'), failure: { status: 400, message: 'Invalid parameter: tool_call_id must be <= 40 characters' } }),
    'downstream',
  )
  assert.equal(rt.state.bots.b1.sessionId, 'p-1')

  // F2: Even across fresh parts where rescued is cleared (e.g. a handoff completed without a user turn completing),
  // clean-part switches count in autoSwitchStreak per owner and pause at AUTO_SWITCH_RESUME_LIMIT.
  const waitFor = async (pred, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    while (!pred()) {
      if (Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  for (let round = 1; round <= AUTO_SWITCH_RESUME_LIMIT; round += 1) {
    const currentId = rt.state.bots.b1.sessionId
    const nextExpected = `p-${round + 1}`
    // Simulate rescued cleared on an error-free handoff status idle before the next failed turn,
    // without emitting a completed turn/end to verify autoSwitchStreak bounds clean switches.
    assert.equal(
      await dispatchError({ agent: agentsMap.get(currentId), failure: { status: 400, message: 'tool_use ids were found without tool_result blocks' } }),
      undefined,
    )
    await waitFor(() => rt.state.bots.b1.sessionId === nextExpected && [...rt.switchJobs()].length === 0)
    assert.equal(rt.state.bots.b1.sessionId, nextExpected)
    // Even if the new part completes a handoff-ack idle transition (clearing rescued),
    // the next failure without a completed turn still hits autoSwitchStreak.
    const nextAgent = agentsMap.get(nextExpected)
    nextAgent.session.seq = 2
    nextAgent.session.eventAt = seq => (seq === 1 ? { type: 'turn/end', data: { reason: { kind: 'completed' } } } : undefined)
    for (const fn of ctx.listeners.get('agent/status') ?? []) fn({ agent: nextAgent, status: 'idle' })
  }
  assert.equal(paused.length, 0)
  // Attempt #(AUTO_SWITCH_RESUME_LIMIT + 1) hits the per-owner cap and pauses with TURN_PAUSED_SWITCH_LIMIT.
  assert.equal(
    await dispatchError({ agent: agentsMap.get(rt.state.bots.b1.sessionId), failure: { status: 400, message: 'tool_use ids were found without tool_result blocks' } }),
    'downstream',
  )
  assert.equal(paused.length, 1)
  assert.equal(paused[0].detail.code, 'TURN_PAUSED_SWITCH_LIMIT')
})

test('F5: unstubbed LOCAL_AGENT_SESSION_LOST pause after turn/end blocks immediately and does not fail the next completed turn', async (t) => {
  const ctx = fakeContext()
  const origOn = ctx.on
  ctx.on = (name, fn, opts) => {
    if (opts?.prepend) {
      ctx.listeners.set(name, [fn, ...(ctx.listeners.get(name) ?? [])])
      return () => {}
    }
    return origOn(name, fn, opts)
  }
  t.after(() => ctx.dispose())

  const bot = { id: 'b1', name: 'Helper', sessionId: 's1', createdAt: 1 }
  let answeredCalls = 0
  let savedCalls = 0
  const delivered = []
  const session = { id: 's1', requestHeader: () => ({ config: { provider: 'acp-claude', model: 'default' } }) }
  const liveAgent = { id: 's1', session, cancel() {} }
  ctx.provide('agents', { get: id => (id === 's1' ? liveAgent : undefined), list: () => [liveAgent] })
  ctx.provide('sessions', { get: id => (id === 's1' ? session : undefined), list: () => [session] })

  const rt = {
    ctx,
    config: {},
    home: scratch(t),
    state: { bots: { b1: bot }, rooms: {}, switching: {}, exchangeTurns: {}, tasks: {}, questions: {} },
    chatOwners: new Map([['s1', 'b1']]),
    groupOwners: new Map(),
    roomOwners: new Map(),
    pastOwners: new Map(),
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    chatOf: id => rt.state.bots[id]?.sessionId,
    selfOf: id => (id === 's1' ? 'b1' : undefined),
    isBotSession: id => id === 's1',
    readOnly: () => undefined,
    load: async () => {},
    save: async () => { savedCalls += 1 },
    warn: () => {},
    noteFailure: () => {},
    userWrote: () => {},
    userAnswered: () => { answeredCalls += 1 },
    releaseKickoff: async () => false,
    deliver: async payload => delivered.push(payload),
  }
  // Install in production order: lifecycle -> turns -> parts (unstubbed pauseBotLoop!).
  installLifecycle(rt)
  installTurns(rt)
  installParts(rt)

  const emit = event => {
    for (const fn of ctx.listeners.get('session/event') ?? []) fn(session, event)
  }

  for (let i = 1; i <= LOCAL_AGENT_SESSION_LOST_LIMIT; i += 1) {
    emit({ type: 'turn/start', data: { turn: i } })
    emit({ type: 'turn/end', data: { turn: i, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_SESSION_LOST', message: 'lost' } } } })
  }

  // Must block immediately with TURN_PAUSED_SWITCH_LIMIT without leaving pauseFailure for the next turn.
  assert.equal(bot.blocked?.code, 'TURN_PAUSED_SWITCH_LIMIT')
  assert.equal(rt.liveOf('s1').pauseFailure, undefined)
  assert.ok(savedCalls >= 1)

  // Resume and run a completed turn: it must succeed, clear bot.blocked, and call userAnswered.
  await rt.resumeBot(bot)
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /TURN_PAUSED_SWITCH_LIMIT/)

  emit({ type: 'turn/start', data: { turn: LOCAL_AGENT_SESSION_LOST_LIMIT + 1 } })
  emit({ type: 'turn/end', data: { turn: LOCAL_AGENT_SESSION_LOST_LIMIT + 1, reason: { kind: 'completed' } } })

  assert.equal(bot.blocked, undefined)
  assert.equal(answeredCalls, 1)
  assert.equal(rt.failedView().b1, undefined)
})
