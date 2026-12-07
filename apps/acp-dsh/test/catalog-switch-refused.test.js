// A probe reads each model's efforts by switching the agent to it. Hermes refuses some switches
// outside a turn: a guarded pick asks a permission the probe never answers (no turn, no card), a
// declined one fails with model_switch_cancelled, and a model it lists but cannot resolve fails
// with model_resolution_failed, both as JSON-RPC -32603 "Internal error". Each leaves that one
// model with no effort levels: the rest are read and the catalog is still kept.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Catalog } from '../src/host/catalog.js'

const FAKE = join(import.meta.dirname, '..', 'dev', 'fake-agent.mjs')
const MODELS = 'm-start,m-refused,m-after'

function probeWith(t, refusal) {
  const home = mkdtempSync(join(tmpdir(), 'acp-dsh-catalog-refused-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const traceFile = join(home, 'trace.jsonl')
  const env = { ...process.env, FAKE_ACP_MODELS: MODELS, FAKE_ACP_START_MODEL: 'm-start', FAKE_ACP_TRACE: traceFile, ...refusal }
  const logs = []
  const warns = []
  const made = new Catalog({
    id: 'acp-test', name: 'Test agent', defaultName: 'Test agent', fallback: [{ id: 'default', name: 'Stand-in' }], home,
    key: () => 'v1', spawn: () => ({ command: process.execPath, args: [FAKE], env }),
    log: line => logs.push(line), warn: line => warns.push(line),
  })
  t.after(() => made.dispose())
  const traced = () => {
    try { return readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) } catch { return [] }
  }
  return { made, home, logs, warns, traced }
}

async function assertKeptWithout(t, refusal, why) {
  const { made, home, logs, warns, traced } = probeWith(t, refusal)
  made.kick()
  await made.probing
  // The probe did not fail: no "could not read" line, and it is not asked again in 10 minutes.
  assert.deepEqual(logs.filter(line => line.startsWith('could not read')), [], `the probe failed: ${logs.join(' | ')}`)
  assert.equal(made.failedAt, undefined)
  let kept
  try { kept = JSON.parse(readFileSync(join(home, 'acp-test.json'), 'utf8')) } catch (error) { assert.fail(`no catalog file was written (${error.code}); logs: ${logs.join(' | ')}`) }
  const byId = Object.fromEntries(kept.models.map(model => [model.id, model]))
  assert.deepEqual(Object.keys(byId), ['default', 'm-start', 'm-refused', 'm-after'])
  assert.equal(byId['m-refused'].reasoning, undefined, 'the model that would not switch has no effort levels')
  assert.deepEqual(byId['m-start'].reasoning?.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
  assert.deepEqual(byId['m-after'].reasoning?.efforts.map(effort => effort.id), ['low', 'medium', 'high'], 'the model after it is still read')
  // One warn names the model and why; it carries no link.
  assert.equal(warns.length, 1, `warns: ${warns.join(' | ')}`)
  assert.match(warns[0], /m-refused/)
  assert.match(warns[0], why)
  assert.doesNotMatch(warns[0], /https?:\/\//)
  return traced()
}

test('a guarded switch whose question the probe never answers leaves that model with no efforts', async (t) => {
  // The probe opens no turn: acp-dsh keeps the agent's question for a card nobody shows, so the
  // switch goes unanswered until the request wait (15 s) ends it.
  const trace = await assertKeptWithout(t, { FAKE_ACP_SWITCH_GUARDED: 'm-refused' }, /did not answer while taking its model/)
  assert.equal(trace.filter(entry => entry.event === 'switch-ask' && entry.value === 'm-refused').length, 1, 'the agent asked')
  assert.equal(trace.some(entry => entry.event === 'switch-asked' && entry.outcome?.optionId === 'allow_once'), false, 'nobody approved it')
})

test('a switch the agent declines (model_switch_cancelled, "Internal error") leaves that model with no efforts', async (t) => {
  const trace = await assertKeptWithout(t, { FAKE_ACP_SWITCH_CANCELLED: 'm-refused' }, /Internal error \(model_switch_cancelled\)/)
  assert.equal(trace.filter(entry => entry.event === 'switch-cancelled').length, 1)
})

test('a listed model the agent cannot resolve (model_resolution_failed, "Internal error") leaves that model with no efforts', async (t) => {
  const trace = await assertKeptWithout(t, { FAKE_ACP_SWITCH_FAIL: 'm-refused' }, /Internal error \(model_resolution_failed\)/)
  assert.equal(trace.filter(entry => entry.event === 'switch-fail').length, 1)
})
