// Two ends of an agent's session the adapter did not notice (#969, lifecycle review 6 and 8).
//
// - A turn that is not continued while the agent is still on its prompt. DSH can start a step
//   whose last message is a tool result that is not this agent's (the app restarted in the
//   middle, another result came last). The adapter then says the agent "was interrupted" and
//   ends the step, but the agent's prompt went on, unseen, until the person's next message.
//   It is now asked to stop then and there, and ended if it will not.
// - A bridge that closed or whose process detached. A respawn can re-attach with the same
//   credential. If the bridge is still gone on the next turn, the adapter starts a new
//   session with the chat replayed. The agent process exiting revokes the credential.
//
// The real adapter and Backchannel, and the fake agent over stdio, as adapter.test.js.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { Session } from '@deepseek-ai/dsh-session'
import { AgentRun } from '../src/host/acp.js'
import { AcpAdapter } from '../src/host/adapter.js'
import { Backchannel } from '../src/host/backchannel.js'
import { TOOL_NAME } from '../src/host/tool.js'

const FAKE = join(import.meta.dirname, '..', 'dev', 'fake-agent.mjs')
const user = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
function traceEvents(path, { live = false } = {}) {
  if (!existsSync(path)) return []
  const lines = readFileSync(path, 'utf8').split('\n')
  // Only a newline commits a live frame. Final reads also validate a nonempty tail.
  if (live || lines.at(-1) === '') lines.pop()
  return lines.map(line => JSON.parse(line))
}
const textIn = chunks => chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')

// Wait for a condition, looked at until it holds, for at most 20 s (another process is on the
// way, so no count of event-loop turns would do).
async function until(check, what) {
  const deadline = Date.now() + 20_000
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(check(), what)
}

// The adapter's clock, moved by the row: the time a cancel gets passes when the row says so.
function clock() {
  let now = 0
  let made = 0
  const waiting = new Map()
  return {
    setTimeout(fn, ms) { const timer = { id: ++made, at: now + ms, fn, unref: () => timer }; waiting.set(timer.id, timer); return timer },
    clearTimeout(timer) { if (timer !== undefined) waiting.delete(timer.id) },
    tick(ms) {
      now += ms
      for (const timer of [...waiting.values()].filter(entry => entry.at <= now).sort((a, b) => a.at - b.at || a.id - b.id)) if (waiting.delete(timer.id)) timer.fn()
    },
  }
}
const CANCEL_WAIT_MS = 5000

// One Session on the fake agent. `bridge`: DSH's tools over the bridge (else the mirror tool).
function host(t, { bridge = false, env = {}, hostStopping = () => false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-dsh-969-'))
  const trace = join(dir, 'trace.ndjson')
  const session = Session.create('s1')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 0 })
  const definitions = [{ name: 'bash', description: 'Run a command', parameters: { type: 'object', properties: {} } }]
  const executed = []
  const warned = []
  const agent = { session, ctx: { tools: { register: () => () => {} } } }
  const ctx = {
    agents: { get: () => agent, turnBoundaryOf: () => ({ lastTurn: 1 }) },
    get: (name) => {
      if (name === 'tools') {
        return {
          definitions: () => [...definitions, { name: TOOL_NAME, description: 'mirror', parameters: { type: 'object' } }],
          executable: toolName => definitions.find(definition => definition.name === toolName),
          execute: async ({ calls }) => {
            executed.push(calls[0].name)
            return { results: [{ callId: calls[0].id, result: { content: [{ type: 'text', text: `ran ${calls[0].name}` }], isError: false } }] }
          },
        }
      }
      if (name === 'approval') return { effectivePolicy: () => 'ask', request: async () => 'allowed-once' }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
      if (name === 'agentPresets') return { presetForSession: () => 'standard' }
      return undefined
    },
    logger: { warn: message => warned.push(message), info: () => {} },
  }
  const spec = {
    name: 'Fake agent',
    catalog: { models: async () => [{ id: 'default', name: 'Fake agent' }], model: async () => undefined, ownEffort: () => undefined, dispose() {} },
    installed: () => true,
    spawn: () => ({ command: process.execPath, args: [FAKE], env: { FAKE_ACP_TRACE: trace, ...env } }),
  }
  const timers = clock()
  const backchannel = new Backchannel({ ctx })
  const adapter = new AcpAdapter(ctx, new Map([['acp-fake', spec]]), { dshTools: () => bridge, backchannel, cancelWaitMs: CANCEL_WAIT_MS, timers, hostStopping })
  let closed = false
  const close = () => { if (closed) return; closed = true; try { adapter.dispose() } finally { backchannel.dispose() } }
  t.after(() => { close(); rmSync(dir, { recursive: true, force: true }) })
  // One step, read to its end; a step that has not ended after 30 s fails the row and ends the
  // agent, so a regression is a failure and never a hung file.
  const step = async (messages, chunks = []) => {
    let giveUp
    const late = new Promise((_, fail) => { giveUp = setTimeout(() => { close(); fail(new Error('the step did not end within 30 s')) }, 30_000) })
    const reading = (async () => {
      for await (const chunk of adapter.stream(markAgentLoopRequest({ provider: 'acp-fake', model: 'default', sessionId: 's1', messages }))) chunks.push(chunk)
      return chunks
    })()
    try { return await Promise.race([reading, late]) } finally { clearTimeout(giveUp) }
  }
  const toolsService = ctx.get('tools')
  const approvalService = ctx.get('approval')
  const turn = async (messages) => {
    const conv = [...messages]
    const all = []
    for (let i = 0; i < 6; i += 1) {
      const chunks = await step(conv)
      all.push(...chunks)
      const content = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
      conv.push({ role: 'assistant', source: { kind: 'model', provider: 'acp-fake', model: 'default' }, content })
      const calls = content.filter(block => block.type === 'tool-call')
      if (calls.length === 0) return all
      for (const call of calls) {
        const decision = await approvalService.request({ toolName: call.name, callId: call.id })
        const allowed = decision === 'allowed-once' || decision === 'allowed'
        const exec = allowed
          ? await toolsService.execute({ calls: [{ id: call.id, name: call.name, arguments: call.arguments }], agent, signal: new AbortController().signal })
          : { results: [{ callId: call.id, result: { content: [{ type: 'text', text: 'Refused' }], isError: true } }] }
        const res = exec?.results?.[0]?.result ?? { content: [{ type: 'text', text: '' }], isError: false }
        conv.push({ role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: res.content, isError: res.isError === true })
      }
    }
    return all
  }
  return { adapter, backchannel, executed, warned, step, turn, close, tick: ms => timers.tick(ms), live: () => adapter.live.get('s1'), events: options => traceEvents(trace, options) }
}

const said = text => ({ role: 'assistant', source: { kind: 'model', provider: 'acp-fake', model: 'default' }, content: [{ type: 'text', text }] })
// A tool result that is not the answer to one of the agent's own calls.
const strangerResult = { role: 'tool', toolCallId: 'someone-elses-call', toolName: 'bash', content: [{ type: 'text', text: 'ran' }], isError: false }
const INTERRUPTED = /Fake agent was interrupted before it finished, so it is not answering this turn any more\./

test('#969: a turn that is not continued asks the agent to stop, and ends it when it does not', async (t) => {
  const h = host(t)
  // A step that ends on the agent's own tool call: its prompt is open, waiting on its question.
  const first = await h.step([user('run something')])
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  const call = first.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block
  const live = h.live()
  assert.equal(live.run.busy, true)
  const chunks = await h.step([user('run something'), { role: 'assistant', source: { kind: 'model', provider: 'acp-fake', model: 'default' }, content: [call] }, strangerResult])
  assert.match(textIn(chunks), INTERRUPTED)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  // The agent was told, once. This one cannot stop: it waits on a question nobody will answer.
  await until(() => h.events().some(event => event.event === 'cancel'), 'the agent was asked to stop')
  assert.equal(h.events().filter(event => event.event === 'cancel').length, 1)
  // Not before the time a cancel gets is over; then its session is ended.
  h.tick(CANCEL_WAIT_MS - 1)
  assert.equal(h.live(), live)
  assert.equal(live.run.alive, true)
  h.tick(1)
  assert.equal(h.live(), undefined)
  assert.equal(live.run.alive, false)
  assert.ok(h.warned.some(line => /did not stop its answer within/.test(line)))
  // Nothing of that run is left asking.
  assert.deepEqual([...live.run.tools.values()].filter(tool => tool.permission !== undefined), [])
})

test('#969: a turn that is not continued with no agent on a prompt asks nothing', async (t) => {
  const h = host(t)
  // A whole turn first, so a session exists and is idle.
  assert.equal((await h.step([user('plain words')])).at(-1).reason.kind, 'stop')
  assert.equal(h.live().run.busy, false)
  const chunks = await h.step([user('plain words'), said('x'), strangerResult])
  assert.match(textIn(chunks), INTERRUPTED)
  h.tick(CANCEL_WAIT_MS * 2)
  assert.equal(h.events().filter(event => event.event === 'cancel').length, 0)
  assert.ok(h.live() !== undefined, 'the idle session stays')
  // With no session at all (the app restarted in the middle), the same words and nothing else.
  const fresh = host(t)
  const alone = await fresh.step([user('x'), strangerResult])
  assert.match(textIn(alone), INTERRUPTED)
  assert.equal(fresh.events().length, 0, 'no agent was started')
})

test('#969: a turn that finds its bridge closed starts a new session, with DSH\'s tools and the chat so far', async (t) => {
  const h = host(t, { bridge: true })
  const opening = 'The word to remember is walnut. bridge bash'
  const first = await h.turn([user(opening)])
  assert.equal(first.at(-1).reason.kind, 'stop')
  assert.deepEqual(h.executed, ['bash'])
  const before = h.live()
  // The host revoked the bridge credential while the agent was idle.
  h.backchannel.revoke(before.bridge)
  assert.equal(before.bridge.closed, true)
  const second = await h.turn([user(opening), said('done'), user('bridge bash')])
  assert.equal(second.at(-1).reason.kind, 'stop', JSON.stringify(second.at(-1)))
  // A new agent process and session (each process numbers its sessions from one), with a
  // bridge of its own that listed its tools, and the tool ran through it.
  assert.equal(h.events().filter(event => event.event === 'start').length, 2, 'a new agent process')
  assert.equal(h.events().filter(event => event.event === 'new-session').length, 2)
  const after = h.live()
  assert.notEqual(after, before)
  assert.equal(after.bridge.closed, false)
  assert.notEqual(after.bridge, before.bridge)
  assert.equal(before.run.alive, false, 'the session that lost its bridge is over')
  assert.equal(h.events().filter(event => event.event === 'mcp-list' && event.server === 'dsh').length, 2, "the new session's bridge listed")
  assert.deepEqual(h.executed, ['bash', 'bash'])
  assert.match(textIn(second), /The bridge said: ran bash/)
  // The chat came with it: what the new session was sent holds the turn before it.
  const prompts = h.events().filter(event => event.event === 'prompt')
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].text, /walnut/, 'the earlier turn was replayed to the new session')
  assert.equal(h.warned.filter(line => /lost its dsh bridge/i.test(line)).length, 1)
})

test('#969 8b: a bridge respawn runs a tool in the same ACP session', async (t) => {
  const h = host(t, { bridge: true })
  const initial = (await h.step([user('plain words')])).at(-1).reason
  assert.equal(initial.kind, 'stop', initial.failure?.message)
  const live = h.live()
  const { bridge, run } = live
  const { sessionId } = run
  const first = bridge.attachment
  assert.match(first, /^[0-9a-f]{32}$/)

  const chunks = await h.turn([user('bridge-respawn bash')])
  assert.equal(chunks.at(-1).reason.kind, 'stop', chunks.at(-1).reason.failure?.message)
  assert.match(textIn(chunks), /The bridge said: ran bash/)
  assert.deepEqual(h.executed, ['bash'])
  assert.equal(h.live(), live)
  assert.equal(run.sessionId, sessionId)
  assert.equal(live.bridge, bridge)
  assert.match(bridge.attachment, /^[0-9a-f]{32}$/)
  assert.notEqual(bridge.attachment, first)
  assert.ok(bridge.retired.has(first))
  assert.deepEqual(h.events().filter(e => e.event === 'mcp-list').map(e => e.sessionId), [sessionId, sessionId])
  assert.equal(h.events().filter(e => e.event === 'new-session').length, 1)
})

test('#969 8b: a bridge child exit rejects its pending MCP call', async t => {
  const h = host(t, { bridge: true })
  const first = await h.step([user('bridge bash')])
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  const { run, bridge } = h.live()
  assert.ok(bridge.calls > 0 || bridge.sseStreams?.size > 0)
  // Trigger bridge-drop via direct prompt while SSE call is parked on run, simulating child exit.
  const drop = run.conn.prompt({ sessionId: run.sessionId, prompt: [{ type: 'text', text: 'bridge-drop' }] })
  await until(() => bridge.disconnected === true || bridge.closed === true, 'bridge detached on child exit')
  await drop
  assert.equal(bridge.disconnected, true)
  const blocks = first.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  const call = blocks.find(block => block.type === 'tool-call')
  const second = await h.step([
    user('bridge bash'),
    { role: 'assistant', source: { kind: 'model', provider: 'acp-fake', model: 'default' }, content: blocks },
    { role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: [{ type: 'text', text: 'cancelled' }], isError: true },
  ])
  assert.match(textIn(second), /bridge failed: dsh exited/)
})

test('#969 8b: a bridge left detached is replaced on the next turn with replay', async (t) => {
  const h = host(t, { bridge: true })
  const opening = 'Remember walnut. bridge-drop'
  const first = await h.step([user(opening)])
  assert.equal(first.at(-1).reason.kind, 'stop', first.at(-1).reason.failure?.message)
  const before = h.live()
  assert.equal(before.bridge.disconnected, true)
  assert.equal(before.bridge.closed, false)
  assert.equal(h.warned.filter(line => /lost its dsh bridge/i.test(line)).length, 0)

  const second = await h.turn([user(opening), said('done'), user('bridge bash')])
  assert.equal(second.at(-1).reason.kind, 'stop', second.at(-1).reason.failure?.message)
  assert.match(textIn(second), /The bridge said: ran bash/)
  assert.deepEqual(h.executed, ['bash'])
  assert.notEqual(h.live(), before)
  assert.equal(before.bridge.closed, true)
  assert.equal(h.events().filter(e => e.event === 'new-session').length, 2)
  const prompts = h.events().filter(e => e.event === 'prompt')
  assert.match(prompts[1].text, /walnut/)
  assert.equal(h.warned.filter(line => /lost its dsh bridge/i.test(line)).length, 1)
})

test('#969 8b: an idle agent process exit revokes its bridge without another turn', async (t) => {
  const h = host(t, { bridge: true })
  const initial = (await h.step([user('plain words')])).at(-1).reason
  assert.equal(initial.kind, 'stop', initial.failure?.message)
  const { run, bridge } = h.live()
  const list = async () => await fetch(h.backchannel.urlFor(bridge), {
    method: 'POST',
    headers: { authorization: `Bearer ${bridge.credential}` },
    body: JSON.stringify({ op: 'list' }),
  })
  assert.equal((await list()).status, 200)
  assert.equal(run.busy, false)
  assert.equal(run.child.kill('SIGKILL'), true)
  await until(() => !run.alive, 'the idle agent exited')
  assert.equal(bridge.closed, true)
  assert.equal(h.backchannel.records.has(bridge.credential), false)
  assert.equal((await list()).status, 401)
})

test('#969 8b: agent exit revokes its current bridge even after its live entry changes', async t => {
  const h = host(t, { bridge: true })
  const initial = (await h.step([user('plain words')])).at(-1).reason
  assert.equal(initial.kind, 'stop', initial.failure?.message)
  const state = h.live()
  const { run } = state
  const replacement = h.backchannel.mint({ sessionId: 's1', agent: state.bridge.agent, name: 'Fake agent' })
  state.bridge = replacement
  h.adapter.live.delete('s1')
  assert.equal(run.child.kill('SIGKILL'), true)
  await until(() => replacement.closed, 'the exited run revoked its current bridge')
  assert.equal(h.backchannel.records.has(replacement.credential), false)
})

test('#969: a bridge that is open leaves the session as it is', async (t) => {
  const h = host(t, { bridge: true })
  await h.turn([user('bridge bash')])
  const before = h.live()
  const second = await h.turn([user('bridge bash'), said('done'), user('bridge bash')])
  assert.equal(second.at(-1).reason.kind, 'stop')
  assert.equal(h.live(), before, 'the same session')
  assert.equal(h.events().filter(event => event.event === 'new-session').length, 1)
  const prompts = h.events().filter(event => event.event === 'prompt')
  assert.doesNotMatch(prompts[1].text, /Fake agent, turn|done/, 'nothing is replayed to a session that has the chat')
  assert.deepEqual(h.warned.filter(line => /lost its/.test(line)), [])
})

test('the cancel fixture waits for a complete prompt trace record', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-cancel-trace-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'trace.ndjson')
  const prompt = { event: 'prompt' }
  writeFileSync(path, JSON.stringify(prompt))
  assert.deepEqual(traceEvents(path, { live: true }), [])
  writeFileSync(path, `${JSON.stringify(prompt)}\n{"event":`)
  assert.deepEqual(traceEvents(path, { live: true }), [prompt])
  assert.throws(() => traceEvents(path), SyntaxError)
  writeFileSync(path, 'broken\n{"event":')
  assert.throws(() => traceEvents(path, { live: true }), SyntaxError)
})

// Hold only the SDK prompt send. AgentRun still marks the request in flight, and
// both prompt and cancel travel over the real connection to the same fake.
async function heldHang(t) {
  const h = host(t, { hostStopping: () => true })
  const gate = Promise.withResolvers()
  const prompt = AgentRun.prototype.prompt
  let run
  t.mock.method(AgentRun.prototype, 'prompt', function (blocks) {
    const send = this.conn.prompt
    t.mock.method(this.conn, 'prompt', async params => {
      run = this
      if (!await gate.promise) throw new Error('fixture closed before prompt send')
      return send(params)
    })
    return prompt.call(this, blocks)
  })

  const chunks = []
  const reading = h.step([user('hang')], chunks)
  const settled = Promise.allSettled([reading])
  t.after(async () => {
    gate.resolve(false)
    h.close()
    await settled
  })
  await until(() => run !== undefined, 'the request to reach the prompt gate')
  const events = options => h.events(options).filter(e => e.pid === run.child.pid && e.sessionId === run.sessionId
    && (e.event === 'prompt' || e.event === 'cancel'))
  return { run, release: () => gate.resolve(true), events, chunks, reading }
}

test('#1575 control: a cancel sent on local readiness is lost when the fake enters its prompt', async t => {
  const { run, release, events, chunks, reading } = await heldHang(t)
  assert.ok(run.prompting !== undefined, 'the original readiness predicate passes')
  assert.deepEqual(events({ live: true }), [])
  const cancel = () => run.conn.cancel({ sessionId: run.sessionId })
  await cancel()
  await until(() => events({ live: true }).some(e => e.event === 'cancel'), 'the fake to handle the early cancel')
  release()

  // The last update before the fake waits for cancellation. Have the same fake
  // answer another request after that update, while its prompt and step remain open.
  await until(() => textIn(chunks).includes('you said "hang".'), 'the fake to stream its post-reset reply')
  const { protocolVersion } = run.init
  const reply = await Promise.race([
    run.conn.initialize({ protocolVersion, clientCapabilities: {} }),
    reading.then(() => assert.fail('the step ended before the second cancel')),
  ])
  assert.equal(reply.protocolVersion, protocolVersion)
  assert.ok(run.prompting !== undefined)
  assert.ok(!chunks.some(chunk => chunk.type === 'finish'))
  assert.deepEqual(events({ live: true }).map(e => e.event), ['cancel', 'prompt'])
  t.diagnostic(`After the fake echoed hang and answered initialize, prompt pending: ${run.prompting !== undefined}`)
  await cancel()
  const reason = (await reading).at(-1).reason
  assert.equal(reason.failure.code, 'AGENT_INTERRUPTED')
  assert.deepEqual(events().map(e => e.event), ['cancel', 'prompt', 'cancel'])
  t.diagnostic(JSON.stringify({ events: events(), reason }))
})

// #1575: a prompt the host stopped from outside the app (its process got SIGTERM with the
// host) ends as an interruption, not as the person's Stop. bots-dsh reads the code by name to
// resume the task instead of marking it failed, so the exact code is the contract.
test('#1575: a prompt cancelled from outside the app ends as interrupted, not as a Stop', async (t) => {
  const { run, release, events, reading } = await heldHang(t)
  const cancel = t.mock.method(run.conn, 'cancel')
  // Check readiness with the wire still closed. A locally ready sender will have
  // called cancel before the next event-loop turn, even if the fake has yet to see it.
  const cancelsBeforeRelease = new Promise(resolve => setImmediate(() => {
    resolve(cancel.mock.callCount())
    release()
  }))
  await until(() => events({ live: true }).some(e => e.event === 'prompt' && e.turns === 1 && e.text === 'hang'),
    'the fake to receive this prompt')
  await run.conn.cancel({ sessionId: run.sessionId })
  const earlyCancels = await cancelsBeforeRelease
  assert.equal(earlyCancels, 0, 'no cancel may be issued before the prompt gate opens')
  const chunks = await reading
  assert.equal(cancel.mock.callCount(), 1)
  assert.deepEqual(events().map(e => e.event), ['prompt', 'cancel'])
  assert.deepEqual(chunks.at(-1).reason, {
    kind: 'error',
    failure: {
      message: 'Fake agent was interrupted before it finished.',
      code: 'AGENT_INTERRUPTED',
    },
  })
  t.diagnostic(JSON.stringify({ earlyCancels, events: events(), reason: chunks.at(-1).reason }))
})
