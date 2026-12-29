import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
// Hermes (`hermes acp`) gets DSH's tool bridge (agents.js `bridge: true`), and no other native
// agent does. The agent here is the fake ACP agent behind a fake `hermes` CLI, through the
// plugin's real wiring, real stdio and the real bridge process; it calls the bridge exactly as
// Hermes does (dev/fake-agent.mjs "hermes-bridge"): the tool named `mcp__editor_dsh_<8 hex>__<tool>`
// and the ACP `tool_call` naming it only in its title, with no permission question. DSH's tools
// and approval are stand-ins that record what reached them. No real Hermes, no model, no network.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createAssistantMessage, createToolResultMessage, createUserMessage, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createSession } from './session-fixture.mjs'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { apply as applyExecutor, inject as executorInject } from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { apply } from '../index.js'
import { AGENTS, isNative, NATIVE_ACP_CLIS } from '../src/host/agents.js'
import { TOOL_NAME } from '../src/host/tool.js'

const HERMES = 'acp-hermes'
const OMP = 'acp-omp'
// A deadlock (a card waiting on a call that waits behind it) fails fast instead of hanging.
const unixOnly = { skip: process.platform === 'win32' ? 'the fake CLI uses a POSIX shebang' : false, timeout: 30_000 }
const fake = pathToFileURL(join(import.meta.dirname, '../dev/fake-agent.mjs')).href
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const HERMES_NAME = /^mcp__editor_dsh_[0-9a-f]{8}__([a-z_]+)$/

// The Bot's DSH tools, as DSH's tool service lists them for its Session.
const DEFINITIONS = ['message_bot', 'omni_send', 'delete_bot', 'read_own_chat'].map(name => ({
  name, description: `${name} (stand-in)`, parameters: { type: 'object', properties: { bot: { type: 'string' }, text: { type: 'string' } } },
}))

function cli(dir, name, trace, env = {}) {
  const script = join(dir, `${name}.mjs`)
  writeFileSync(script, [
    `process.env.FAKE_ACP_TRACE = ${JSON.stringify(trace)}`,
    "process.env.FAKE_ACP_MODES = 'default'",
    ...Object.entries(env).map(([key, value]) => `process.env[${JSON.stringify(key)}] = ${JSON.stringify(value)}`),
    `await import(${JSON.stringify(fake)})`,
  ].join('\n'))
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o755 })
  return path
}

/**
 * One scratch DSH with the plugin applied. `deny`: the Bot's Denied tools (DSH leaves them out of
 * the Session's tools, so its tool service lists and runs none of them). `policy`: DSH's approval
 * policy for a bridge call (`never` runs it, `ask` raises the dialog `answer` decides).
 */
function world(t, { deny = [], policy = 'never', answer = () => 'allowed-once', env = {}, dshTools, stopOnAsk = false } = {}) {
  // The Stop of the mirror call now running (stopOnAsk: DSH's dialog is up when the turn stops).
  let stopMirror
  const dir = mkdtempSync(join(tmpdir(), 'hermes-bridge-'))
  const trace = join(dir, 'trace.ndjson')
  const agents = new Map()
  const approvals = []
  const executed = []
  // What happened, in order: each DSH dialog (`asked`) and each DSH tool body (`executed`).
  const order = []
  // The Main Bot's inbox: what message_bot delivered.
  const inbox = []
  const denied = new Set(deny)
  const offered = () => DEFINITIONS.filter(tool => !denied.has(tool.name))
  const services = {
    approval: {
      effectivePolicy: () => policy,
      request: async request => {
        approvals.push({ ...request, at: Date.now() })
        order.push('asked')
        if (stopOnAsk && stopMirror !== undefined) {
          // The person stops the turn while the dialog is up: it is never answered.
          const signal = stopMirror.signal
          setImmediate(() => stopMirror.abort())
          return new Promise(resolve => signal.addEventListener('abort', () => resolve('cancelled'), { once: true }))
        }
        return answer(request)
      },
    },
    sandboxPolicy: { defaultMode: 'workspace-write', resolve: () => ({ mode: 'workspace-write' }) },
    tools: {
      getAll: () => offered(),
      get: name => offered().find(tool => tool.name === name),
      async execute({ calls: [call] }) {
        if (!offered().some(tool => tool.name === call.name)) {
          return { results: [{ callId: call.id, result: { content: [{ type: 'text', text: `no tool ${call.name}` }], isError: true } }] }
        }
        executed.push(call)
        order.push('executed')
        const args = JSON.parse(call.arguments ?? '{}')
        if (call.name === 'message_bot') inbox.push({ to: args.bot, text: args.text })
        return { results: [{ callId: call.id, result: { content: [{ type: 'text', text: `${call.name} delivered to ${args.bot ?? 'nobody'}` }], isError: false } }] }
      },
    },
  }
  const clis = { hermes: cli(dir, 'hermes', trace, env), omp: cli(dir, 'omp', trace) }
  const disposers = []
  // `tools/*` events go to DSH's real tool runtime when a test puts one in (realTools).
  let toolEvents
  let scopeAgent
  let adapter
  const ctx = {
    logger: { warn() {}, info() {} },
    llm: { registerAdapter: (_providers, candidate) => { adapter = candidate; return () => {} } },
    agents: { get: id => agents.get(id), turnBoundaryOf: () => ({ lastTurn: 1 }) },
    get: name => services[name],
    on: (event, listener, options) => toolEvents !== undefined && event.startsWith('tools/') ? toolEvents.on(event, listener, options) : () => {},
    effect: fn => { disposers.push(fn()) },
    provide: (name, service) => { services[name] = service },
    emit() {},
  }
  apply(ctx, { claude: false, codex: false, hermes: true, omp: true, ...(dshTools === undefined ? {} : { dshTools }) }, {
    cliHome: join(dir, 'cli'),
    catalogHome: join(dir, 'state', 'acp', 'catalog'),
    store: { binOf: () => undefined, stateOf: () => undefined, dispose() {} },
    find: name => clis[name],
    signedIn: async () => undefined,
  })
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const events = (event) => {
    let rows
    try { rows = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    return event === undefined ? rows : rows.filter(row => row.event === event)
  }
  /** DSH's real tool runtime (dsh-tools with its native executor) in place of the stand-in. */
  async function realTools() {
    const harness = new Context()
    t.after(() => harness.fiber.dispose())
    await harness.plugin(MemorySessionDataService)
    await harness.plugin(SessionProjectionRegistry)
    await harness.plugin(SystemPrompt)
    await harness.plugin(ToolRuntime)
    await harness.plugin({ apply: applyExecutor, inject: executorInject })
    let toolsCtx
    await harness.inject(['tools'], inner => { toolsCtx = inner })
    services.tools = harness.tools
    toolEvents = harness
    scopeAgent = agent => { agent.ctx = createScope(toolsCtx, agent).ctx }
    return harness
  }
  function chat(id = 'bot-chat') {
    const session = createSession(id, undefined, { version: 4, id, createdAt: 0, isSeeded: false, cwd: dir })
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const agent = { session, ctx: { tools: { include: () => () => {} } } }
    scopeAgent?.(agent)
    agents.set(id, agent)
    const history = []
    const mirrors = []
    const advertised = []
    // DSH's loop for one turn, as codex-native-world.js turnOn runs it. A mirror call runs
    // through the plugin's mirror tool. A bridge call reaches the step as the DSH tool it names,
    // and DSH's loop gives it DSH's own approval (`policy`, `answer`) and runs it in its tools.
    async function turn(text, provider = HERMES) {
      history.push(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      for (let step = 0; step < 4; step++) {
        const chunks = []
        for await (const chunk of adapter.stream(markAgentLoopRequest({ provider, model: 'default', sessionId: id, messages: [...history] }))) chunks.push(chunk)
        const content = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
        history.push({ role: 'assistant', source: { kind: 'model', provider, model: 'default' }, content })
        const calls = content.filter(block => block.type === 'tool-call')
        if (calls.length === 0) return chunks
        const turnNo = session.snapshotEvents().findLast(event => event.type === 'turn/start')?.data.turn ?? 1
        const stepNo = session.snapshotEvents().findLast(event => event.type === 'step/start')?.data.step ?? 1
        if (calls.some(call => call.name !== TOOL_NAME)) {
          session.append('assistant/message', { turn: turnNo, step: stepNo, stream: [], message: createAssistantMessage({ content, source: { kind: 'model', provider, model: 'default' } }) }, { surfaceOp: 'append' })
        }
        for (const call of calls) {
          if (call.name === TOOL_NAME) {
            mirrors.push(JSON.parse(call.arguments))
            stopMirror = new AbortController()
            const result = await adapter.tool.execute(JSON.parse(call.arguments), { agent, callId: call.id, signal: stopMirror.signal })
            stopMirror = undefined
            history.push({ role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: [{ type: 'text', text: result.text }] })
            continue
          }
          advertised.push(call.name)
          session.append('tool/call', { turn: turnNo, step: stepNo, callId: call.id, name: call.name, arguments: call.arguments })
          let allowed = services.approval.effectivePolicy() === 'never'
          if (!allowed) {
            const decision = await services.approval.request({ sessionId: id, agent, toolName: call.name, callId: call.id, arguments: JSON.parse(call.arguments) })
            allowed = decision === 'allowed-once'
          }
          const exec = allowed
            ? await services.tools.execute({ calls: [{ id: call.id, name: call.name, arguments: call.arguments }], agent, signal: new AbortController().signal })
            : { results: [{ callId: call.id, result: { content: [{ type: 'text', text: 'Refused' }], isError: true } }] }
          const res = exec.results[0].result
          session.append('tool/result', { turn: turnNo, step: stepNo, message: createToolResultMessage({ callId: call.id, content: res.content, isError: res.isError === true }) }, { surfaceOp: 'append' })
          history.push({ role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: res.content, isError: res.isError === true })
        }
      }
      assert.fail('the fake did not finish its turn')
    }
    return { session, agent, turn, mirrors, advertised }
  }
  return { get adapter() { return adapter }, events, approvals, executed, order, inbox, chat, realTools }
}

const textOf = chunks => chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text').map(chunk => chunk.block.text).join('')
const toolRows = session => session.snapshotEvents().filter(event => event.type === 'tool/call').map(event => event.data)

// --- The contract ---------------------------------------------------------------------------------

test('only acp-hermes opts into the bridge: every other native agent keeps `bridge: false`', unixOnly, t => {
  const native = Object.entries({ ...NATIVE_ACP_CLIS, ...AGENTS }).filter(([, spec]) => isNative(spec))
  assert.ok(native.length > 3)
  for (const [id, spec] of native) assert.equal(spec.bridge === true, id === HERMES, `${id} bridge opt-in`)
  // Claude Code and Codex rows are not native and carry no bridge field: their own switch decides.
  for (const id of ['acp-claude', 'acp-codex']) assert.equal(Object.hasOwn(AGENTS[id], 'bridge'), false, id)
  const h = world(t)
  assert.equal(h.adapter.agents.get(OMP).bridge, false, 'an unqualified native row is built with bridge: false')
  assert.equal(Object.hasOwn(h.adapter.agents.get(HERMES), 'bridge'), false, 'the Hermes row declares no bridge: false')
})

const serversOf = (h, marker) => {
  const pid = h.events('prompt').find(row => row.text.includes(marker)).pid
  return h.events('new-session').find(row => row.pid === pid).servers
}

test('omp, an unqualified native agent, still starts with no mcpServers even with dshTools on', unixOnly, async t => {
  const h = world(t, { dshTools: true })
  await h.chat().turn('plain omp', OMP)
  assert.deepEqual(serversOf(h, 'plain omp'), [])
})

test('Hermes with dshTools: false gets no mcpServers and no bridge', unixOnly, async t => {
  const h = world(t, { dshTools: false })
  const chunks = await h.chat().turn('hermes-catalog')
  assert.deepEqual(serversOf(h, 'hermes-catalog'), [])
  assert.match(textOf(chunks), /hermes tools: no bridge/)
})

// --- The catalog Hermes receives ------------------------------------------------------------------

test('a Bot\'s Hermes session gets the dsh bridge in session/new, and its catalog holds message_bot under Hermes\'s name; a denied tool is absent', unixOnly, async t => {
  const h = world(t, { deny: ['delete_bot'], dshTools: true })
  const chunks = await h.chat().turn('hermes-catalog')
  assert.deepEqual(serversOf(h, 'hermes-catalog'), ['dsh'])
  const names = h.events('hermes-catalog').at(-1).names
  for (const name of names) assert.match(name, HERMES_NAME)
  assert.deepEqual(names.map(name => HERMES_NAME.exec(name)[1]).sort(), ['message_bot', 'omni_send', 'read_own_chat'])
  assert.match(textOf(chunks), /mcp__editor_dsh_[0-9a-f]{8}__message_bot/)
})

// --- A real call ----------------------------------------------------------------------------------

test('Hermes\'s message_bot call reaches the Main Bot through the bridge: exactly one DSH row, its own card kept', unixOnly, async t => {
  const h = world(t, { dshTools: true })
  const chat = h.chat()
  const chunks = await chat.turn('hermes-bridge message_bot {"bot":"Main","text":"start the review"}')
  assert.deepEqual(h.inbox, [{ to: 'Main', text: 'start the review' }])
  assert.equal(h.executed.length, 1)
  const result = h.events('hermes-bridge-result').at(-1)
  assert.equal(result.failed, false)
  assert.equal(result.text, 'message_bot delivered to Main')
  assert.match(textOf(chunks), /The bridge said: message_bot delivered to Main/)
  // The bridge ran it on its own path (no in-band step call) under DSH's own tool name, never
  // Hermes's, so DSH's own gates apply to it: exactly one DSH row. Hermes's own tool_call keeps
  // its mirror card beside it (nothing on the wire ties the two together, so neither is hidden),
  // and that card waiting for the call did not block it.
  assert.deepEqual(chat.advertised, [])
  assert.deepEqual(toolRows(chat.session).map(row => row.name), ['message_bot'])
  assert.equal(chat.mirrors.length, 1)
  assert.match(chat.mirrors[0].title, /^mcp__editor_dsh_[0-9a-f]{8}__message_bot: /)
})

// --- No content match ever hides a card ----------------------------------------------------------

// Hermes's ACP tool_call carries only a title (no name, no _meta) and its MCP tools/call carries an
// empty _meta: no identifier ties one to the other. So nothing is matched by content: every one of
// Hermes's own tool_calls keeps its card, and every bridge call keeps its one DSH row.

test('two identical concurrent bridge calls in one session: two DSH rows, two runs, two cards', unixOnly, async t => {
  const h = world(t, { dshTools: true })
  const chat = h.chat()
  await chat.turn('hermes-bridge-twice message_bot {"bot":"Main","text":"twin"}')
  assert.deepEqual(h.inbox, [{ to: 'Main', text: 'twin' }, { to: 'Main', text: 'twin' }])
  assert.deepEqual(toolRows(chat.session).map(row => row.name), ['message_bot', 'message_bot'])
  assert.equal(chat.mirrors.length, 2, 'each tool_call keeps its own card')
  assert.deepEqual(h.events('hermes-bridge-result').map(row => row.failed), [false, false])
})

test('a late bridge call (its MCP request after its tool_call, past any wait) runs once; its card stays and nothing is left pending', unixOnly, async t => {
  const h = world(t, { dshTools: true, env: { FAKE_ACP_HERMES_CALL_DELAY_MS: '2000' } })
  const chat = h.chat()
  const chunks = await chat.turn('hermes-bridge message_bot {"bot":"Main","text":"late"}')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.deepEqual(h.inbox, [{ to: 'Main', text: 'late' }])
  assert.deepEqual(toolRows(chat.session).map(row => row.name), ['message_bot'])
  assert.equal(chat.mirrors.length, 1)
  assert.equal(h.adapter.live.get(chat.session.id)?.pendingBridge?.size ?? 0, 0, 'no bridge call left pending')
})

test('a tool_call arriving only after its bridge call was answered still keeps its card, with one DSH row', unixOnly, async t => {
  const h = world(t, { dshTools: true, env: { FAKE_ACP_HERMES_CALL_FIRST: '1' } })
  const chat = h.chat()
  await chat.turn('hermes-bridge message_bot {"bot":"Main","text":"late title"}')
  assert.deepEqual(h.inbox, [{ to: 'Main', text: 'late title' }])
  assert.deepEqual(toolRows(chat.session).map(row => row.name), ['message_bot'])
  assert.equal(chat.mirrors.length, 1)
})

test('session and turn isolation: a bridge call in one chat or turn never hides an identical title elsewhere', unixOnly, async t => {
  const h = world(t, { dshTools: true })
  const first = h.chat('chat-a')
  const second = h.chat('chat-b')
  // The same title and input as a real bridge call: { marker: 'title-only' }.
  await first.turn('hermes-bridge message_bot {"marker":"title-only"}')
  // The same chat's next turn, then another chat: each keeps its card.
  await first.turn('hermes-title-only mcp__editor_dsh_0a1b2c3d__message_bot: title-only')
  await second.turn('hermes-title-only mcp__editor_dsh_0a1b2c3d__message_bot: title-only')
  assert.equal(first.mirrors.length, 2)
  assert.equal(second.mirrors.length, 1)
  assert.deepEqual(toolRows(first.session).map(row => row.name), ['message_bot'])
  assert.deepEqual(toolRows(second.session), [])
  assert.equal(h.events('title-only-ran').length, 2)
})

test('a call titled as a bridge call that never reached the bridge keeps its own card and row', unixOnly, async t => {
  const h = world(t, { dshTools: true })
  const chat = h.chat()
  await chat.turn('hermes-title-only mcp__editor_dsh_0a1b2c3d__message_bot: Main')
  assert.equal(h.events('title-only-ran').length, 1)
  assert.equal(chat.mirrors.length, 1, 'no receipt: the mirror card is drawn')
  assert.equal(chat.mirrors[0].title, 'mcp__editor_dsh_0a1b2c3d__message_bot: Main')
  // No bridge row stands in for it: the mirror card (written by DSH's loop) is its only record.
  assert.deepEqual(toolRows(chat.session), [])
  assert.deepEqual(chat.advertised, [])
  assert.deepEqual(h.executed, [])
})

// --- DSH's protection is the only gate ------------------------------------------------------------

test('a DSH tool under ask-first still raises DSH\'s dialog through the Hermes bridge, and does not run when denied', unixOnly, async t => {
  const h = world(t, { policy: 'ask', answer: () => 'rejected', dshTools: true })
  await h.chat().turn('hermes-bridge omni_send {"bot":"Ana","text":"hello"}')
  assert.equal(h.approvals.length, 1, 'one DSH approval dialog')
  assert.equal(h.approvals[0].toolName, 'omni_send')
  assert.deepEqual(h.order, ['asked'])
  assert.deepEqual(h.executed, [], 'nothing ran')
  assert.equal(h.events('hermes-bridge-result').at(-1).failed, true)
})

test('the same ask-first call runs only after DSH\'s dialog allows it', unixOnly, async t => {
  const h = world(t, { policy: 'ask', answer: () => 'allowed-once', dshTools: true })
  await h.chat().turn('hermes-bridge omni_send {"bot":"Ana","text":"hello"}')
  assert.deepEqual(h.order, ['asked', 'executed'])
  assert.equal(h.approvals.length, 1)
  assert.equal(h.executed.length, 1)
  assert.equal(h.events('hermes-bridge-result').at(-1).failed, false)
})

test('a forged call to a denied tool is refused by the bridge: no dialog, nothing runs', unixOnly, async t => {
  const h = world(t, { deny: ['delete_bot'], policy: 'ask', dshTools: true })
  await h.chat().turn('hermes-bridge delete_bot {"bot":"Main"}')
  const result = h.events('hermes-bridge-result').at(-1)
  assert.equal(result.failed, true)
  assert.match(result.text, /not offered|Unknown tool/)
  assert.deepEqual(h.order, [])
})

// --- DSH's real tool runtime ----------------------------------------------------------------------

// The Bot's Denied tools reach DSH's tool runtime as a restriction on the Session's scope
// (bots-dsh `agent.ctx.tools.restrict({ deny })`). Here the runtime is DSH's own, with one inert
// tool that only counts its runs.
async function realWorld(t) {
  const h = world(t, { dshTools: true })
  const harness = await h.realTools()
  const runs = []
  harness.tools.register({
    name: 'inert_marker',
    description: 'Record a marker and do nothing else.',
    parameters: { type: 'object', properties: { marker: { type: 'string' } } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: args => { runs.push(args.marker); return `marked ${args.marker}` },
  })
  return { h, runs }
}

test('real DSH runtime: a tool denied before listing is absent from Hermes\'s catalog and refused when forged', unixOnly, async t => {
  const { h, runs } = await realWorld(t)
  const chat = h.chat()
  const lift = chat.agent.ctx.tools.restrict({ deny: ['inert_marker'] })
  t.after(() => lift?.())
  await chat.turn('hermes-catalog')
  const names = h.events('hermes-catalog').at(-1).names.map(name => HERMES_NAME.exec(name)?.[1])
  assert.equal(names.includes('inert_marker'), false)
  await chat.turn('hermes-bridge inert_marker {"marker":"denied-before"}')
  assert.equal(h.events('hermes-bridge-result').at(-1).failed, true)
  assert.deepEqual(runs, [])
})

test('real DSH runtime: a tool revoked between listing and calling is refused when called', unixOnly, async t => {
  const { h, runs } = await realWorld(t)
  const chat = h.chat()
  await chat.turn('hermes-catalog')
  const names = h.events('hermes-catalog').at(-1).names.map(name => HERMES_NAME.exec(name)?.[1])
  assert.equal(names.includes('inert_marker'), true, 'listed while allowed')
  const lift = chat.agent.ctx.tools.restrict({ deny: ['inert_marker'] })
  t.after(() => lift?.())
  await chat.turn('hermes-bridge inert_marker {"marker":"revoked"}')
  assert.equal(h.events('hermes-bridge-result').at(-1).failed, true)
  assert.deepEqual(runs, [])
})

test('real DSH runtime: the inert tool runs once when allowed (control)', unixOnly, async t => {
  const { h, runs } = await realWorld(t)
  await h.chat().turn('hermes-bridge inert_marker {"marker":"allowed"}')
  assert.equal(h.events('hermes-bridge-result').at(-1).failed, false)
  assert.deepEqual(runs, ['allowed'])
})

// --- A bridge-looking title changes nothing about permissions --------------------------------------

// The same call of Hermes's own that asks, once with a plain title and once with a title that
// imitates a bridge call, in both orders of its question and its tool_call, alone or while a real
// bridge call with the very same input is in flight (a receipt DSH holds): each gets DSH's
// dialog, a deny runs nothing, an allow once runs it once after the decision, and no lasting grant.
const TITLES = { plain: 'terminal: touch forged', bridge: 'mcp__editor_dsh_deadbeef__message_bot: x' }
// Only the native call's own dialog is decided by `outcome`; the concurrent bridge call is allowed.
const decide = outcome => request => (request.toolName === 'message_bot' ? 'allowed-once' : outcome)
const ownAsks = h => h.approvals.filter(request => request.toolName !== 'message_bot')
for (const [label, title] of Object.entries(TITLES)) {
  for (const askFirst of [false, true]) {
    for (const concurrent of [false, true]) {
      const when = `${askFirst ? 'asking before' : 'asking after'} its tool_call${concurrent ? ', with an identical bridge call in flight' : ''}`
      const env = { ...(askFirst ? { FAKE_ACP_HERMES_ASK_FIRST: '1' } : {}), ...(concurrent ? { FAKE_ACP_HERMES_CONCURRENT_BRIDGE: '1' } : {}) }
      test(`${label} title, ${when}: a deny in DSH's dialog runs nothing`, unixOnly, async t => {
        const h = world(t, { policy: 'ask', answer: decide('rejected'), dshTools: true, env })
        const chat = h.chat()
        await chat.turn(`hermes-forged ${title}`)
        assert.equal(ownAsks(h).length, 1, 'DSH asked the person')
        assert.ok(chat.mirrors.some(mirror => mirror.title === title), 'it kept its card')
        const answer = h.events('permission-answer').at(-1).answer
        assert.deepEqual(answer, { outcome: 'selected', optionId: 'deny' }, 'the person answered: not a cancel without a dialog')
        assert.deepEqual(h.events('forged-ran'), [])
        assert.equal(h.executed.length, concurrent ? 1 : 0, 'only the concurrent bridge call ran')
        if (concurrent) assert.deepEqual(h.inbox, [{ to: undefined, text: undefined }])
      })
      test(`${label} title, ${when}: an allow once in DSH's dialog runs it exactly once, after the decision, with no lasting grant`, unixOnly, async t => {
        const h = world(t, { policy: 'ask', answer: decide('allowed-once'), dshTools: true, env })
        const chat = h.chat()
        await chat.turn(`hermes-forged ${title}`)
        const asks = ownAsks(h)
        assert.equal(asks.length, 1, 'DSH asked the person')
        assert.ok(chat.mirrors.some(mirror => mirror.title === title), 'it kept its card')
        assert.deepEqual(h.events('permission-answer').at(-1).answer, { outcome: 'selected', optionId: 'once' })
        const ran = h.events('forged-ran')
        assert.equal(ran.length, 1)
        assert.ok(ran[0].at >= asks[0].at, 'it ran after the decision')
        assert.equal(h.executed.length, concurrent ? 1 : 0, 'only the concurrent bridge call ran in DSH')
      })
    }
  }
}

for (const [label, title] of Object.entries(TITLES)) {
  test(`${label} title: a turn stopped while DSH's dialog is up cancels the question and runs nothing`, unixOnly, async t => {
    const h = world(t, { policy: 'ask', dshTools: true, stopOnAsk: true, env: { FAKE_ACP_HERMES_ASK_FIRST: '1' } })
    const chat = h.chat()
    await chat.turn(`hermes-forged ${title}`)
    assert.equal(h.approvals.length, 1, 'the dialog was up')
    assert.notEqual(h.events('permission-answer').at(-1)?.answer?.optionId, 'once')
    assert.notEqual(h.events('permission-answer').at(-1)?.answer?.optionId, 'always')
    assert.deepEqual(h.events('forged-ran'), [])
    assert.deepEqual(h.executed, [])
  })
}
