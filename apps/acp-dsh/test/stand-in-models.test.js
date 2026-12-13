import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { createSession } from './session-fixture.mjs'
import { AcpAdapter, choose } from '../src/host/adapter.js'
import { AgentRun } from '../src/host/acp.js'
import { AGENTS } from '../src/host/agents.js'
import { USAGE_RECORD } from '../src/host/continuity.js'
import { Catalog } from '../src/host/catalog.js'

const PROVIDER = 'acp-claude'
const SESSION = 's1'
const ALIAS = 'sonnet'
const AGENT = AGENTS[PROVIDER]
const FAKE = join(import.meta.dirname, '..', 'dev', 'fake-agent.mjs')
const LINE = `[${AGENT.name} does not offer sonnet now, so this reply used its own model. Choose a model again for this Bot.]`
const LOG = "acp-dsh: acp-claude: sonnet is not offered; ran on the agent's own model"
const standIns = AGENT.fallback.filter(entry => entry.id !== 'default').map(entry => entry.id)

function recordingRun(models, { startModel = 'first', levels = ['low', 'high'], afterSwitch = levels } = {}) {
  const calls = []
  const options = new Map([['model', models], ['thought_level', levels]])
  return {
    calls, startModel, options,
    option(category) {
      const values = options.get(category)
      return values === undefined ? undefined : { options: values.map(value => ({ value })) }
    },
    async setOption(category, value) {
      const values = options.get(category)
      if (!values.includes(value)) throw new Error(`it offers no ${category} ${value} (it offers ${values.join(', ')})`)
      calls.push([category, value])
      if (category === 'model') options.set('thought_level', afterSwitch)
    },
  }
}

test('a missing stand-in uses an offered start model and its own effort after the switch', async () => {
  const run = recordingRun(['first', 'later'], { levels: ['high'], afterSwitch: ['low', 'high'] })
  const lookedUp = []
  const substitution = await choose(run, ALIAS, 'high', id => { lookedUp.push(id); return 'low' }, { standIns })
  assert.deepEqual(substitution, { model: ALIAS })
  assert.deepEqual(run.calls, [['model', 'first'], ['thought_level', 'low']])
  assert.deepEqual(lookedUp, ['first'])
})

test('an offered default takes priority and its default effort row is used', async () => {
  const run = recordingRun(['first', 'default'], { afterSwitch: ['default', 'high'] })
  assert.deepEqual(await choose(run, ALIAS, 'high', () => assert.fail('the agent has a default effort row'), { standIns }), { model: ALIAS })
  assert.deepEqual(run.calls, [['model', 'default'], ['thought_level', 'default']])
})

test('with one model and no known own effort there is nothing to switch', async () => {
  const run = recordingRun(undefined)
  assert.deepEqual(await choose(run, ALIAS, 'high', id => { assert.equal(id, 'first') }, { standIns }), { model: ALIAS })
  assert.deepEqual(run.calls, [])
})

test('offered stand-ins keep exact effort validation and the requested model lookup', async () => {
  const run = recordingRun(['first', ALIAS])
  assert.equal(await choose(run, ALIAS, 'high', undefined, { standIns }), undefined)
  assert.deepEqual(run.calls, [['model', ALIAS], ['thought_level', 'high']])
  await assert.rejects(choose(run, ALIAS, 'medium', undefined, { standIns }), { message: 'it offers no thought_level medium (it offers low, high)' })
  await choose(run, ALIAS, undefined, id => { assert.equal(id, ALIAS); return 'low' }, { standIns })
  assert.deepEqual(run.calls.at(-1), ['thought_level', 'low'])
})

test('unknown ids and a missing stand-in after the model list changes keep failing', async () => {
  const run = recordingRun([ALIAS], { startModel: ALIAS })
  await assert.rejects(choose(run, 'gone', undefined, undefined, { standIns }), { message: 'it offers no model gone (it offers sonnet)' })
  run.options.set('model', ['later'])
  await assert.rejects(choose(run, ALIAS, 'high', undefined, { standIns }), { message: 'it offers no model sonnet (it offers later)' })
  assert.deepEqual(run.calls, [])
})

async function host(t, { env = {}, hostStopping } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'acp-stand-in-'))
  const ctx = new Context()
  const logs = []
  ctx.logger.exporter({ export: ({ type, args: [message] }) => {
    if (type === 'info' && typeof message === 'string' && message.startsWith(`acp-dsh: ${PROVIDER}: `)) logs.push(message)
  } })
  const session = createSession(SESSION, undefined, { version: 4, id: SESSION, createdAt: 0, isSeeded: false, cwd })
  const tools = new Map()
  const agent = { session, ctx: { tools: { include(registry) { const [tool] = registry.getAll(); tools.set(tool.name, tool); return () => tools.delete(tool.name) } } } }
  ctx.provide('agents', { get: id => id === SESSION ? agent : undefined, list: () => [agent] })
  const spawn = () => ({ command: process.execPath, args: [FAKE], env: { FAKE_ACP_NO_DEFAULT_EFFORT: '1', ...env } })
  const probeLogs = []
  const catalog = new Catalog({ name: AGENT.name, defaultName: AGENT.defaultName, fallback: [{ id: 'default', name: AGENT.defaultName }], key: () => 'fake', spawn, log: line => probeLogs.push(line) })
  const adapter = new AcpAdapter(ctx, new Map([[PROVIDER, { name: AGENT.name, catalog, spawn, imageInput: true }]]), { hostStopping })
  t.after(async () => {
    adapter.dispose()
    catalog.dispose()
    await ctx[Symbol.for('cordis.root')].fiber.dispose()
    rmSync(cwd, { recursive: true, force: true })
  })
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter([PROVIDER], adapter)
  catalog.kick()
  await catalog.probing
  catalog.spec.fallback = AGENT.fallback
  // An agent with no model menu (or one that refuses every session) offers no model to list.
  if (env.FAKE_ACP_NO_OPTIONS !== '1' && env.FAKE_ACP_AUTH === undefined) assert.ok(catalog.current().some(model => model.id === 'fake-large'), probeLogs.join('\n'))
  // One whose catalog could not be read offers its usual models instead.
  if (env.FAKE_ACP_AUTH === undefined) assert.equal(await catalog.model(ALIAS), undefined)
  return { ctx, adapter, logs, agent, tools, live: () => adapter.live.get(SESSION) }
}

const said = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const blocksIn = chunks => chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
const linesIn = chunks => blocksIn(chunks).filter(block => block.type === 'text').map(block => block.text)
const finishOf = chunks => chunks.at(-1)?.reason?.kind

async function step(h, messages, { model = ALIAS, effort = 'high', signal, onChunk } = {}) {
  const chunks = []
  const request = markAgentLoopRequest({ provider: PROVIDER, model, reasoningEffort: effort, sessionId: SESSION, messages, signal })
  for await (const chunk of h.ctx.llm.stream(request)) {
    chunks.push(chunk)
    onChunk?.(chunk)
  }
  return chunks
}

async function answerMirror(h, messages, chunks) {
  const content = blocksIn(chunks)
  const call = content.find(block => block.type === 'tool-call')
  assert.ok(call)
  const tool = h.tools.get(call.name)
  const args = JSON.parse(call.arguments)
  const value = await tool.execute(args, { agent: h.agent, callId: call.id, signal: new AbortController().signal })
  assert.equal(value.status, 'completed')
  messages.push(
    { role: 'assistant', source: { kind: 'model', provider: PROVIDER, model: ALIAS }, content },
    { role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: tool.output.render(args, value) },
  )
}

test('the LLM service accepts a missing stand-in at high and the agent answers on its start model', async t => {
  const h = await host(t)
  const entry = AGENT.fallback.find(item => item.id === ALIAS)
  assert.deepEqual(await h.adapter.resolveModel(PROVIDER, ALIAS), { provider: PROVIDER, ...entry, inputModalities: ['text', 'image'] })
  assert.equal(finishOf(await step(h, [said('plain')], { model: 'fake-small' })), 'stop')
  const chunks = await step(h, [said('plain again')])
  assert.equal(finishOf(chunks), 'stop')
  assert.match(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join(''), /On fake-large at medium effort/)
  assert.deepEqual(linesIn(chunks).slice(-1), [LINE])
  assert.equal(linesIn(chunks).filter(text => text === LINE).length, 1)
  assert.deepEqual(h.logs, [LOG])
})

test('the substitution survives a mirror continuation, follows the stop line and is consumed once', async t => {
  const h = await host(t, { env: { FAKE_ACP_REVIEW_STOP: 'refusal' } })
  const messages = [said('unasked')]
  const first = await step(h, messages)
  assert.equal(finishOf(first), 'tool-calls')
  assert.equal(linesIn(first).includes(LINE), false)
  assert.deepEqual(h.logs, [])
  await answerMirror(h, messages, first)
  const last = await step(h, messages)
  assert.equal(finishOf(last), 'stop')
  assert.equal(linesIn(last).filter(text => text === LINE).length, 1)
  assert.deepEqual(h.logs, [LOG])
  const refused = await step(h, [said('reviewer denies 0')])
  assert.equal(finishOf(refused), 'stop')
  assert.deepEqual(linesIn(refused), [`[${AGENT.name} declined to go on with this request. Ask again in a new message.]`, LINE])
  const next = await step(h, [said('plain')], { model: 'fake-small' })
  assert.equal(finishOf(next), 'stop')
  assert.equal(linesIn(next).includes(LINE), false)
  assert.deepEqual(h.logs, [LOG, LOG])
})

test('vendor cancellation and a host abort leave no substitution notice for the next prompt', async t => {
  const h = await host(t)
  const cancelled = await step(h, [said('reviewer denies 0')])
  assert.equal(finishOf(cancelled), 'aborted')
  assert.equal(linesIn(cancelled).includes(LINE), false)
  const stopped = new AbortController()
  const aborted = await step(h, [said('hang')], { signal: stopped.signal, onChunk: chunk => {
    if (chunk.type === 'text-delta') stopped.abort()
  } })
  assert.equal(finishOf(aborted), 'aborted')
  assert.equal(linesIn(aborted).includes(LINE), false)
  const exact = await step(h, [said('plain')], { model: 'fake-small' })
  assert.equal(finishOf(exact), 'stop')
  assert.equal(linesIn(exact).includes(LINE), false)
  assert.deepEqual(h.logs, [])
  assert.equal(linesIn(await step(h, [said('plain again')])).filter(text => text === LINE).length, 1)
  assert.deepEqual(h.logs, [LOG])
})

test('a continuation already aborted when its end is queued shows no substitution', async t => {
  const h = await host(t)
  const messages = [said('unasked')]
  const first = await step(h, messages)
  assert.equal(finishOf(first), 'tool-calls')
  await answerMirror(h, messages, first)
  const { run } = h.live()
  await run.prompting
  assert.equal(run.queue.some(event => event.type === 'end'), true)
  const last = await step(h, messages, { signal: AbortSignal.abort() })
  assert.equal(finishOf(last), 'stop')
  assert.equal(linesIn([...first, ...last]).includes(LINE), false)
  assert.deepEqual(h.logs, [])
})

test('an errored prompt or a host interruption does not claim the agent answered', async t => {
  const errored = await host(t, { env: { FAKE_ACP_AUTH: 'prompt' } })
  const failed = await step(errored, [said('plain')])
  assert.equal(finishOf(failed), 'error')
  assert.equal(linesIn(failed).includes(LINE), false)
  assert.deepEqual(errored.logs, [])

  const stopping = await host(t, { hostStopping: () => true })
  const interrupted = await step(stopping, [said('reviewer denies 0')])
  assert.equal(finishOf(interrupted), 'error')
  assert.equal(linesIn(interrupted).includes(LINE), false)
  assert.deepEqual(stopping.logs, [])
})

test('a missing stand-in accepts an effort offered by another model and runs on the start model', async t => {
  const h = await host(t, { env: { FAKE_ACP_EXTRA_EFFORT: 'max' } })
  const { reasoning } = await h.adapter.resolveModel(PROVIDER, ALIAS)
  assert.deepEqual(reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'max'])
  assert.equal(reasoning.defaultEffort, undefined)
  const selection = { provider: PROVIDER, model: ALIAS, reasoningEffort: 'max' }
  assert.deepEqual(await h.ctx.llm.resolveCallConfig(selection), selection)

  const chunks = await step(h, [said('plain')], { effort: 'max' })
  assert.equal(finishOf(chunks), 'stop')
  assert.match(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join(''), /On fake-large at medium effort/)
  assert.equal(linesIn(chunks).filter(text => text === LINE).length, 1)
})

test('a missing stand-in still refuses an effort absent from the known catalog and stand-in', async t => {
  const h = await host(t)
  await assert.rejects(h.ctx.llm.resolveCallConfig({ provider: PROVIDER, model: ALIAS, reasoningEffort: 'max' }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
})

test('a listed model still refuses an effort offered only by another model', async t => {
  const h = await host(t)
  await assert.rejects(h.ctx.llm.resolveCallConfig({ provider: PROVIDER, model: 'fake-small', reasoningEffort: 'medium' }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
})

test('the efforts of a missing stand-in follow the ladder, with minimal before low', async t => {
  const h = await host(t, { env: { FAKE_ACP_EXTRA_EFFORT: 'minimal' } })
  const { reasoning } = await h.adapter.resolveModel(PROVIDER, ALIAS)
  assert.deepEqual(reasoning.efforts.map(effort => effort.id), ['minimal', 'low', 'medium', 'high'])
})

test('a default missing from the kept catalog keeps the fallback default efforts', async t => {
  const { writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'acp-stand-in-kept-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const models = [{ id: 'opus', name: 'Opus', reasoning: { efforts: [{ id: 'max', name: 'Max' }], defaultEffort: 'max' } }]
  writeFileSync(join(home, `${PROVIDER}.json`), JSON.stringify({ key: 'v1', models }))
  const catalog = new Catalog({ id: PROVIDER, name: AGENT.name, fallback: AGENT.fallback, home, key: () => undefined })
  const ctx = new Context()
  const adapter = new AcpAdapter(ctx, new Map([[PROVIDER, { name: AGENT.name, catalog }]]))
  t.after(async () => {
    adapter.dispose()
    catalog.dispose()
    await ctx[Symbol.for('cordis.root')].fiber.dispose()
  })
  assert.deepEqual(await catalog.models(), models)
  const entry = AGENT.fallback.find(item => item.id === 'default')
  assert.deepEqual(await adapter.resolveModel(PROVIDER, 'default'), { provider: PROVIDER, ...entry })
})

test('a missing stand-in merges one catalog snapshot, keeps first effort metadata and stable unknown effort order', async t => {
  const ctx = new Context()
  const fallback = { id: ALIAS, name: 'Sonnet', description: 'Stand-in', reasoning: {
    efforts: [{ id: 'low', name: 'Stand-in low' }, { id: 'custom-a', name: 'Stand-in custom' }],
    defaultEffort: 'low',
  } }
  const models = [
    { id: 'first', name: 'First', reasoning: { efforts: [{ id: 'max', name: 'Max' }, { id: 'low', name: 'Catalog low' }, { id: 'custom-b', name: 'Custom B' }] } },
    { id: 'second', name: 'Second', reasoning: { efforts: [{ id: 'minimal', name: 'Minimal' }, { id: 'custom-c', name: 'Custom C' }, { id: 'custom-b', name: 'Later B' }] } },
  ]
  let reads = 0
  const catalog = { spec: { fallback: [fallback] }, models: async () => { reads++; return models }, dispose() {} }
  const adapter = new AcpAdapter(ctx, new Map([[PROVIDER, { name: AGENT.name, catalog }]]))
  t.after(async () => { adapter.dispose(); await ctx[Symbol.for('cordis.root')].fiber.dispose() })
  const found = await adapter.resolveModel(PROVIDER, ALIAS)
  assert.equal(reads, 1)
  assert.equal(found.description, 'Stand-in')
  assert.deepEqual(found.reasoning, { efforts: [
    { id: 'minimal', name: 'Minimal' },
    { id: 'low', name: 'Stand-in low' },
    { id: 'max', name: 'Max' },
    { id: 'custom-a', name: 'Stand-in custom' },
    { id: 'custom-b', name: 'Custom B' },
    { id: 'custom-c', name: 'Custom C' },
  ] })

  catalog.spec.fallback = [{ id: ALIAS, name: 'Sonnet' }]
  models.splice(0, models.length, { id: 'plain', name: 'Plain' })
  assert.deepEqual(await adapter.resolveModel(PROVIDER, ALIAS), { provider: PROVIDER, id: ALIAS, name: 'Sonnet' })
})

test('a prompt\'s usage record names the model it ran on: the agent\'s own for a missing stand-in, across a mirror continuation', async t => {
  const h = await host(t, { env: { FAKE_ACP_PROMPT_USAGE: '1' } })
  const models = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => event.data.model)
  assert.equal(finishOf(await step(h, [said('plain')], { model: 'fake-small' })), 'stop')
  assert.deepEqual(models(), ['fake-small'])
  const messages = [said('unasked')]
  const first = await step(h, messages)
  assert.equal(finishOf(first), 'tool-calls')
  await answerMirror(h, messages, first)
  // The continuation asks for another model, but goes on with the prompt already sent, which the
  // stand-in (not offered) sent on the agent's own model.
  assert.equal(finishOf(await step(h, messages, { model: 'fake-small' })), 'stop')
  assert.deepEqual(models(), ['fake-small', 'fake-large'])
})

test('a missing stand-in on an agent with no model menu is recorded under the agent\'s default, never the model it does not offer', async t => {
  const h = await host(t, { env: { FAKE_ACP_NO_OPTIONS: '1', FAKE_ACP_PROMPT_USAGE: '1' } })
  const chunks = await step(h, [said('plain')])
  assert.equal(finishOf(chunks), 'stop')
  assert.deepEqual(linesIn(chunks).slice(-1), [LINE])
  assert.deepEqual(h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => event.data.model), ['default'])
})

test('every prompt the agent got is recorded, with no counts when it reported none, under the model it ran on', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.model, event.data.completeness])
  assert.equal(finishOf(await step(h, [said('plain')], { model: 'fake-small' })), 'stop')
  assert.deepEqual(records(), [['fake-small', 'absent']], 'a prompt with nothing to report is still a prompt')
  assert.deepEqual(linesIn(await step(h, [said('plain again')])).slice(-1), [LINE])
  assert.deepEqual(records(), [['fake-small', 'absent'], ['fake-large', 'absent']])
})

test('a prompt the agent got before it exited is recorded, with no counts', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.model, event.data.completeness, event.data.ordinal])
  assert.equal(finishOf(await step(h, [said('exit-mid-prompt')], { model: 'fake-small' })), 'error')
  assert.deepEqual(records(), [['fake-small', 'absent', 1]])
})

test('a missing stand-in\'s mirrored prompt that reported nothing is recorded under the model it ran on, whatever the continuation asks', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.model, event.data.completeness])
  const messages = [said('unasked')]
  const first = await step(h, messages)
  assert.equal(finishOf(first), 'tool-calls')
  await answerMirror(h, messages, first)
  // The continuation asks for the very model the agent ran on.
  assert.equal(finishOf(await step(h, messages, { model: 'fake-large' })), 'stop')
  assert.deepEqual(records(), [['fake-large', 'absent']])
})

test('a step whose prompt never reached the agent (its session was refused) writes no usage record', async t => {
  const h = await host(t, { env: { FAKE_ACP_AUTH: 'session' } })
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD)
  assert.equal(finishOf(await step(h, [said('plain')], { model: 'fake-small' })), 'error')
  assert.deepEqual(records(), [])
})

test('a prompt the agent answered before a Stop is recorded once, with no counts', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.model, event.data.completeness, event.data.ordinal])
  const stop = new AbortController()
  await step(h, [said('hang')], { model: 'fake-small', signal: stop.signal, onChunk: () => stop.abort() })
  // The record is written as the prompt settles, which a Stop does not wait for.
  for (let i = 0; i < 200 && records().length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(records(), [['fake-small', 'absent', 1]])
})

test('an answer that is only a cancellation is no prompt the agent got: it writes no usage record', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD)
  await step(h, [said('reviewer denies 0')], { model: 'fake-small' })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(records(), [])
})

test('a usage record says which DSH turn sent its prompt; a bare cancellation leaves no usage notice', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.turn, event.data.completeness])
  const notices = () => h.agent.session.snapshotEvents().filter(event => event.data?.message?.source?.notice === 'usage' || event.data?.source?.notice === 'usage').length
  h.agent.session.append('turn/start', { turn: 4 })
  await step(h, [said('usage-demo')], { model: 'fake-small' })
  assert.deepEqual(records(), [[4, 'complete']])
  assert.equal(notices(), 1)
  await step(h, [said('reviewer denies 0')], { model: 'fake-small' })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(notices(), 1, 'a bare cancellation has no usage to show')
})

test('a plan that is the agent\'s only answer before a Stop is a prompt it got: one record, no counts', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.model, event.data.completeness])
  const plans = () => h.agent.session.snapshotEvents().filter(event => event.type === 'plugin:acp-dsh/plan').length
  const stop = new AbortController()
  const running = step(h, [said('plan-hang')], { model: 'fake-small', signal: stop.signal })
  for (let i = 0; i < 300 && plans() === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(plans() > 0, 'the plan was written before the Stop')
  stop.abort()
  await running
  for (let i = 0; i < 200 && records().length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(records(), [['fake-small', 'absent']])
})

test('a context report that is the agent\'s only answer before a Stop is a prompt it got: one record, no counts', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.model, event.data.completeness, event.data.context?.used])
  const stop = new AbortController()
  const running = step(h, [said('usage-hang')], { model: 'fake-small', signal: stop.signal })
  for (let i = 0; i < 300 && h.live()?.run?.context?.used !== 4321; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(h.live()?.run?.context?.used, 4321, 'the context report came before the Stop')
  stop.abort()
  await running
  for (let i = 0; i < 200 && records().length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(records(), [['fake-small', 'absent', 4321]])
})

test('a plan the chat already shows is still the answer of the prompt that sent it again', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.model, event.data.completeness])
  const plans = () => h.agent.session.snapshotEvents().filter(event => event.type === 'plugin:acp-dsh/plan').length
  const stopped = async (messages, model, ready) => {
    const stop = new AbortController()
    const running = step(h, messages, { model, signal: stop.signal })
    for (let i = 0; i < 300 && !ready(); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
    stop.abort()
    await running
  }
  await stopped([said('plan-hang')], 'fake-small', () => plans() > 0)
  for (let i = 0; i < 200 && records().length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  // The second prompt's plan is the same plan: the chat writes nothing new for it. It has no
  // sign of its own to wait on, so the Stop comes once the agent had ample time to send it.
  const started = Date.now()
  await stopped([said('plan-hang'), said('plan-hang once more')], 'fake-large', () => Date.now() - started > 500)
  for (let i = 0; i < 200 && records().length < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(plans(), 1, 'the second plan changed nothing the chat shows')
  assert.deepEqual(records(), [['fake-small', 'absent'], ['fake-large', 'absent']])
})

test('a question the agent asks while its prompt is open is its answer: the prompt was delivered', async () => {
  const asked = (run, params) => AgentRun.prototype.onElicitation.call(run, params, new AbortController().signal)
  const runOf = () => {
    const run = { sessionId: 'native-1', quarantine: undefined, spec: { onElicitation: async () => ({ action: 'cancel' }) }, delivered: 0 }
    run.confirmPromptDelivery = () => { run.delivered += 1 }
    return run
  }
  const run = runOf()
  await asked(run, { sessionId: 'native-1' })
  assert.equal(run.delivered, 1)
  // Another session's question, or one while history loads, is no answer to this prompt.
  const other = runOf()
  await asked(other, { sessionId: 'native-2' })
  const loading = { ...runOf(), quarantine: {} }
  loading.confirmPromptDelivery = () => { loading.delivered += 1 }
  await asked(loading, { sessionId: 'native-1' })
  assert.deepEqual([other.delivered, loading.delivered], [0, 0])
})

test('a permission request that is the agent\'s only answer before a Stop is a prompt it got: one record, no counts', async t => {
  const h = await host(t)
  const records = () => h.agent.session.snapshotEvents().filter(event => event.type === USAGE_RECORD).map(event => [event.data.model, event.data.completeness])
  const seen = []
  const asked = () => seen.some(chunk => JSON.stringify(chunk).includes('permission-first'))
  const stop = new AbortController()
  const running = step(h, [said('omp-permission-first')], { model: 'fake-small', signal: stop.signal, onChunk: chunk => seen.push(chunk) })
  for (let i = 0; i < 300 && !asked(); i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(asked(), `the permission request reached the chat before the Stop: ${JSON.stringify(seen).slice(0, 600)}`)
  // A Stop leaves the question waiting; ending the chat withdraws it, and the prompt settles.
  stop.abort()
  await running
  h.adapter.endSession(SESSION)
  for (let i = 0; i < 200 && records().length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(records(), [['fake-small', 'absent']])
})
