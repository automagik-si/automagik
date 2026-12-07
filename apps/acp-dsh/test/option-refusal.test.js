// An agent that refuses DSH's model, effort or speed says why in the turn's failure: its own words
// from the error's data rather than a bare "Internal error", and a used-up quota as the same
// usage-limit code a prompt gets (usage-limit.js).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { AcpAdapter, chooseSpeed } from '../src/host/adapter.js'
import { REASON_MAX, cleanReason, reasonOf, saidOf } from '../src/host/agent-reason.js'
import { usageLimitOf } from '../src/host/usage-limit.js'

const char = code => String.fromCharCode(code)
const select = (id, category, currentValue, values) => ({
  id, name: id, category, type: 'select', currentValue, options: values.map(value => ({ value, name: value })),
})
const CONFIG = [
  select('model', 'model', 'opus', ['opus', 'fable']),
  select('effort', 'thought_level', 'medium', ['low', 'medium', 'high']),
]
const MODELS = { currentModelId: 'opus', availableModels: [{ modelId: 'opus', name: 'Opus' }, { modelId: 'fable', name: 'Fable' }] }
const internalError = data => ({ code: -32603, message: 'Internal error', ...(data === undefined ? {} : { data }) })

// A fake agent over stdio (as in usage-limit.test.js) that refuses one config option or model
// with `error`, and otherwise takes what it is asked.
async function turnOn(t, { provider = 'acp-claude', refuse, error, model = 'fable', effort, own, sessionModels = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-option-refusal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'agent.mjs')
  writeFileSync(script, `
import { createInterface } from 'node:readline'
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\\n')
const sessionId = 'probe-session'
const config = ${JSON.stringify(sessionModels ? [] : CONFIG)}
const models = ${JSON.stringify(sessionModels ? MODELS : undefined)}
const refuse = ${JSON.stringify(refuse)}
const error = ${JSON.stringify(error)}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (method === 'session/new') return send({ id, result: { sessionId, configOptions: config, ...(models ? { models } : {}) } })
  if (method === 'session/set_config_option') {
    if (params.configId === refuse) return send({ id, error })
    for (const option of config) if (option.id === params.configId) option.currentValue = params.value
    return send({ id, result: { configOptions: config } })
  }
  if (method === 'session/set_model') {
    if (refuse === 'session/set_model') return send({ id, error })
    models.currentModelId = params.modelId
    return send({ id, result: {} })
  }
  if (method === 'session/prompt') return send({ id, result: { stopReason: 'end_turn' } })
  send({ id, error: { code: -32601, message: 'Method not found' } })
})
`)
  const dshAgent = { session: { id: 's1', header: { cwd: dir } }, ctx: { tools: { register: () => () => {} } } }
  const ctx = { agents: { get: id => id === 's1' ? dshAgent : undefined }, get: () => undefined }
  const agent = {
    name: 'Probe agent (ACP)',
    catalog: {
      models: async () => [{ id: 'opus', name: 'Opus' }, { id: 'fable', name: 'Fable' }],
      model: async () => undefined,
      ownEffort: () => own,
      dispose() {},
    },
    installed: () => true,
    spawn: () => ({ command: process.execPath, args: [script] }),
  }
  const adapter = new AcpAdapter(ctx, new Map([[provider, agent]]), { dshTools: () => false })
  t.after(() => adapter.dispose())
  const chunks = []
  for await (const chunk of adapter.stream(markAgentLoopRequest({
    provider, model, sessionId: 's1', ...(effort === undefined ? {} : { reasoningEffort: effort }),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }],
  }))) chunks.push(chunk)
  return chunks.at(-1).reason
}

const quota = "rate_limit: You've hit your usage limit · resets 5pm"

test('a quota used up as the agent takes the model fails with the usage-limit code and its words', async t => {
  const reason = await turnOn(t, { refuse: 'model', error: internalError({ details: quota }), effort: 'medium', own: 'medium' })
  assert.equal(reason.kind, 'error')
  assert.equal(reason.failure.code, 'ACP_CLAUDE_USAGE_LIMIT', reason.failure.message)
  assert.equal(reason.failure.message, "Probe agent's fable quota is used up: You've hit your usage limit · resets 5pm")
})

test('a quota used up as the agent takes the effort fails with the usage-limit code', async t => {
  const reason = await turnOn(t, { refuse: 'effort', error: internalError({ details: "You've hit your Fable limit · resets 4pm (UTC)" }), effort: 'high' })
  assert.equal(reason.failure.code, 'ACP_CLAUDE_USAGE_LIMIT', reason.failure.message)
  assert.equal(reason.failure.message, "Probe agent's fable quota is used up: You've hit your Fable limit · resets 4pm (UTC)")
})

test('a Codex quota on a switch has its own code, with no reason when the agent gave none', async t => {
  const reason = await turnOn(t, { provider: 'acp-codex', refuse: 'model', error: internalError({ codexErrorInfo: 'usageLimitExceeded' }) })
  assert.equal(reason.failure.code, 'ACP_CODEX_USAGE_LIMIT', reason.failure.message)
  assert.equal(reason.failure.message, "Probe agent's fable quota is used up")
})

test('another refusal says the agent\'s reason, not "Internal error", and no default effort', async t => {
  const said = 'model_overloaded: try again, it\'s busy at 4:05pm'
  const own = await turnOn(t, { refuse: 'model', error: internalError({ details: said }), effort: 'medium', own: 'medium' })
  assert.equal(own.failure.message, `Probe agent (ACP) would not take fable: ${said}`)
  assert.notEqual(own.failure.code, 'ACP_CLAUDE_USAGE_LIMIT')
  const chosen = await turnOn(t, { refuse: 'model', error: internalError({ details: said }), effort: 'high', own: 'medium' })
  assert.equal(chosen.failure.message, `Probe agent (ACP) would not take fable at high effort: ${said}`)
  // The effort the agent refused is named even when it is the model's own.
  const effort = await turnOn(t, { refuse: 'effort', error: internalError({ details: 'no' }), effort: 'low', own: 'low' })
  assert.equal(effort.failure.message, 'Probe agent (ACP) would not take fable at low effort: no')
})

test('an API error body the SDK parsed into the data gives its message', async t => {
  const reason = await turnOn(t, { refuse: 'model', error: internalError({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }) })
  assert.equal(reason.failure.message, 'Probe agent (ACP) would not take fable: Overloaded')
})

test('a session model list refusal keeps a long reason whole', async t => {
  const said = "The model fable isn't available on your plan right now, please pick another one, or upgrade at any time (code 4021)."
  assert.ok(said.length > 80)
  const reason = await turnOn(t, { refuse: 'session/set_model', error: internalError({ details: said }), sessionModels: true })
  assert.equal(reason.failure.message, `Probe agent (ACP) would not take fable: it could not switch to fable: ${said}`)
})

test('a refusal never repeats a secret the agent put in its reason', async t => {
  const key = ['sk', 'ant', 'api03', 'Abc123DefGhi456JklMno789'].join('-')
  const reason = await turnOn(t, { refuse: 'model', error: internalError({ details: `bad key ${key}${char(7)} for fable` }) })
  assert.equal(reason.failure.message, 'Probe agent (ACP) would not take fable: bad key [redacted] for fable')
})

test('cleanReason keeps sentences, strips control characters and redacts secret-like strings', () => {
  assert.equal(cleanReason("You've hit your Fable limit · resets 4pm (UTC), sorry."), "You've hit your Fable limit · resets 4pm (UTC), sorry.")
  assert.equal(cleanReason(['a', 'b', 'c', '[31md', 'e'].join(char(0)).replace('c' + char(0), 'c' + char(27)).replace('d' + char(0), 'd' + char(0x2028))), 'a b c [31md e')
  assert.equal(cleanReason(`line one${char(10)}line two`), 'line one line two')
  assert.equal(cleanReason(`token ${['gh', 'p_'].join('')}${'A'.repeat(36)} here`), 'token [redacted] here')
  assert.equal(cleanReason(`Authorization: ${['Bear', 'er'].join('')} abc.def-ghi`), 'Authorization: Bearer [redacted]')
  assert.equal(cleanReason(`blob ${'aB3+/'.repeat(10)}== end`), 'blob [redacted] end')
  assert.equal(cleanReason(`hash ${'0123456789abcdef'.repeat(2)}`), 'hash [redacted]')
  assert.equal(cleanReason('word '.repeat(100)).length, REASON_MAX)
  assert.ok(cleanReason('word '.repeat(100)).endsWith('…'))
  assert.equal(cleanReason(' \n '), undefined)
  assert.equal(cleanReason(17), undefined)
})

test('reasonOf reads details, messages and labels, and saidOf replaces only a bare "Internal error"', () => {
  assert.equal(reasonOf(internalError({ details: 'why' })), 'why')
  assert.equal(reasonOf(internalError({ message: 'said' })), 'said')
  assert.equal(reasonOf(internalError({ errorCode: 'model_not_found' })), 'model_not_found')
  assert.equal(reasonOf(internalError({ errorKind: 'rate_limit', rateLimit: { status: 'rejected' } })), 'rate_limit')
  assert.equal(reasonOf({ message: "Internal error: You've hit your limit" }), "You've hit your limit")
  assert.equal(reasonOf(internalError()), undefined)
  assert.equal(reasonOf({ get data() { throw new Error('bad') } }), undefined)
  assert.equal(saidOf(internalError({ details: 'why' })), 'why')
  assert.equal(saidOf({ message: 'Unknown model', data: { details: 'gone' } }), 'Unknown model (gone)')
  assert.equal(saidOf({ message: 'it has no speed setting' }), 'it has no speed setting')
  assert.equal(saidOf(internalError()), 'Internal error')
})

test('a bare "Internal error" with the quota only in its data is a Claude usage limit', () => {
  assert.equal(usageLimitOf('acp-claude', internalError({ details: quota })), true)
  assert.equal(usageLimitOf('acp-claude', internalError({ error: { type: 'rate_limit_error', message: "You've reached your limit" } })), true)
  assert.equal(usageLimitOf('acp-claude', internalError({ details: 'Example: You\'ve hit your limit' })), false)
  assert.equal(usageLimitOf('acp-claude', { message: 'Unknown model', data: { details: quota } }), false)
  assert.equal(usageLimitOf('acp-claude', internalError({ errorKind: 'authentication_failed', details: quota })), false)
  assert.equal(usageLimitOf('acp-claude', { usageLimit: true }), true)
  assert.equal(usageLimitOf('acp-probe', { usageLimit: true }), false)
})

test('a Fast mode refusal keeps the quota signal', async () => {
  const refusal = Object.assign(new Error("You've hit your limit"), { category: 'speed', usageLimit: true, reason: "You've hit your limit" })
  const run = {
    sessionId: 's', option: () => select('fast', 'speed', 'off', ['off', 'on']),
    setOption: async () => { throw refusal },
  }
  await assert.rejects(chooseSpeed(run, 'fast'), error => error.speed === 'fast' && error.usageLimit === true
    && error.reason === "You've hit your limit" && error.category === 'speed')
})
