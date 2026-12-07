// A probe reads each model's efforts by switching the agent to it. Hermes refuses some switches
// outside a turn: a guarded pick asks a permission the probe answers cancelled at once (no turn,
// no card), and the switch then fails with model_switch_cancelled, as a declined one does; a
// model it lists but cannot resolve fails with model_resolution_failed, both as JSON-RPC -32603
// "Internal error" with the reason only in the error's data. Each leaves that one model with no
// effort levels: the rest are read, the catalog is still kept, and the warn says the agent's reason.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Catalog, STALE_MS } from '../src/host/catalog.js'

const FAKE = join(import.meta.dirname, '..', 'dev', 'fake-agent.mjs')
const MODELS = 'm-start,m-refused,m-after'

function probeWith(t, refusal, { now, home: given, models = MODELS, key = () => 'v1' } = {}) {
  const home = given ?? mkdtempSync(join(tmpdir(), 'acp-dsh-catalog-refused-'))
  if (given === undefined) t.after(() => rmSync(home, { recursive: true, force: true }))
  const traceFile = join(home, 'trace.jsonl')
  const env = { ...process.env, FAKE_ACP_MODELS: models, FAKE_ACP_START_MODEL: 'm-start', FAKE_ACP_TRACE: traceFile, ...refusal }
  const logs = []
  const warns = []
  const made = new Catalog({
    id: 'acp-test', name: 'Test agent', defaultName: 'Test agent', fallback: [{ id: 'default', name: 'Stand-in' }], home,
    key, spawn: () => ({ command: process.execPath, args: [FAKE], env }),
    log: line => logs.push(line), warn: line => warns.push(line), ...(now ? { now } : {}),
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
  // One warn names the model and the agent's own reason, not the SDK's bare "Internal error";
  // it carries no link.
  assert.equal(warns.length, 1, `warns: ${warns.join(' | ')}`)
  assert.match(warns[0], /m-refused/)
  assert.match(warns[0], why)
  assert.doesNotMatch(warns[0], /Internal error/)
  assert.doesNotMatch(warns[0], /https?:\/\//)
  return traced()
}

test('a guarded switch asks a question the probe cancels at once, and that model has no efforts', async (t) => {
  // The probe opens no turn, so no card will ever ask the agent's question: it is answered
  // cancelled at once, the agent refuses the switch (model_switch_cancelled), and the next
  // switch is sent only after that answer, never while the agent still waits on one.
  const began = performance.now()
  const trace = await assertKeptWithout(t, { FAKE_ACP_SWITCH_GUARDED: 'm-refused' }, /: model_switch_cancelled$/)
  const took = performance.now() - began
  assert.ok(took < 1000, `the probe took ${Math.round(took)} ms`)
  assert.equal(trace.filter(entry => entry.event === 'switch-ask' && entry.value === 'm-refused').length, 1, 'the agent asked')
  const asked = trace.filter(entry => entry.event === 'switch-asked' && entry.value === 'm-refused')
  assert.deepEqual(asked.map(entry => entry.outcome), [{ outcome: 'cancelled' }], 'the question was answered cancelled')
  const order = trace.map(entry => entry.event === 'set-config' ? `set:${entry.value}` : entry.event)
  assert.ok(order.indexOf('switch-asked') < order.indexOf('set:m-after'), `order: ${order.join(' ')}`)
})

test('a switch the agent declines (model_switch_cancelled, "Internal error") leaves that model with no efforts', async (t) => {
  const trace = await assertKeptWithout(t, { FAKE_ACP_SWITCH_CANCELLED: 'm-refused' }, /: model_switch_cancelled$/)
  assert.equal(trace.filter(entry => entry.event === 'switch-cancelled').length, 1)
})

test('a listed model the agent cannot resolve (model_resolution_failed, "Internal error") leaves that model with no efforts', async (t) => {
  const trace = await assertKeptWithout(t, { FAKE_ACP_SWITCH_FAIL: 'm-refused' }, /: model_resolution_failed$/)
  assert.equal(trace.filter(entry => entry.event === 'switch-fail').length, 1)
})

test('an agent whose output closes during a switch fails the whole probe, not that one model', async (t) => {
  // Its exit has not come yet: the closed output alone says the connection is gone. Every
  // switch after it would fail the same way, so no model is read as refusing and nothing is kept.
  const { made, home, logs, warns, traced } = probeWith(t, { FAKE_ACP_SWITCH_CLOSE: 'm-refused' })
  made.kick()
  await made.probing
  assert.equal(traced().filter(entry => entry.event === 'switch-close').length, 1, 'the output closed during the switch')
  assert.notEqual(made.failedAt, undefined, 'the probe failed')
  assert.match(logs.join('\n'), /could not read Test agent's models/)
  assert.deepEqual(warns, [], 'no model is reported as refusing its switch')
  assert.throws(() => readFileSync(join(home, 'acp-test.json')), { code: 'ENOENT' })
})

test('a switch that fails keeps the effort levels already known for that model', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'acp-dsh-catalog-refused-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const known = { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' }
  writeFileSync(join(home, 'acp-test.json'), `${JSON.stringify({ key: 'v0', at: 1, start: 'm-start', models: [
    { id: 'm-start', name: 'm-start' }, { id: 'm-refused', name: 'm-refused', reasoning: known },
  ] })}\n`)
  const { made, warns } = probeWith(t, { FAKE_ACP_SWITCH_FAIL: 'm-refused' }, { home })
  made.kick()
  await made.probing
  assert.equal(made.failedAt, undefined)
  const kept = JSON.parse(readFileSync(join(home, 'acp-test.json'), 'utf8'))
  assert.deepEqual(kept.models.find(model => model.id === 'm-refused').reasoning, known, 'the known levels are kept')
  assert.equal(kept.unread, undefined, 'nothing is missing')
  assert.deepEqual(made.current().find(model => model.id === 'm-refused').reasoning, known)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /m-refused/)
})

test('a switch that fails with nothing known marks the catalog partial, read again within ten minutes', async (t) => {
  let now = 1_000_000
  let spawned = 0
  const { made, home } = probeWith(t, { FAKE_ACP_SWITCH_FAIL: 'm-refused' }, { now: () => now })
  const spawn = made.spec.spawn
  made.spec.spawn = () => { spawned++; return spawn() }
  made.kick()
  await made.probing
  assert.equal(spawned, 1)
  const kept = JSON.parse(readFileSync(join(home, 'acp-test.json'), 'utf8'))
  assert.deepEqual(kept.unread, ['m-refused'], 'the kept file names the model it could not read')
  now += 5 * 60 * 1000
  made.kick()
  assert.equal(made.probing, undefined, 'not read again within five minutes')
  now += 6 * 60 * 1000
  made.kick()
  assert.notEqual(made.probing, undefined, 'read again after ten minutes, not a day')
  await made.probing
  assert.equal(spawned, 2)
  // A restart reads the partial mark from disk and also asks again within ten minutes.
  made.dispose()
  const next = probeWith(t, { FAKE_ACP_SWITCH_FAIL: 'm-refused' }, { home, now: () => now + 11 * 60 * 1000 })
  next.made.kick()
  assert.notEqual(next.made.probing, undefined, 'a partial file is read again after a restart')
  await next.made.probing
})

// B4: a model that can never be read must not bring the probe (Hermes with all its tools) back
// every ten minutes for good.
const TEN_MIN = 10 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000
const keptFile = home => JSON.parse(readFileSync(join(home, 'acp-test.json'), 'utf8'))
const limitWarns = warns => warns.filter(line => /reads in a row/.test(line))

test('a guarded switch the probe itself cancelled is settled: not unread, and not read again in ten minutes', async (t) => {
  let now = 1_000_000
  const { made, home, warns } = probeWith(t, { FAKE_ACP_SWITCH_GUARDED: 'm-refused' }, { now: () => now })
  let spawned = 0
  const spawn = made.spec.spawn
  made.spec.spawn = () => { spawned++; return spawn() }
  made.kick()
  await made.probing
  assert.equal(spawned, 1)
  assert.equal(made.failedAt, undefined)
  const kept = keptFile(home)
  assert.equal(kept.unread, undefined, `the guarded model is not unread: ${JSON.stringify(kept.unread)}`)
  assert.equal(kept.models.find(model => model.id === 'm-refused').reasoning, undefined, 'it has no effort levels')
  assert.equal(warns.length, 1)
  now += TEN_MIN + 60_000
  made.kick()
  assert.equal(made.probing, undefined, 'no new probe ten minutes later')
  assert.equal(spawned, 1)
  // Nor after a restart.
  made.dispose()
  const next = probeWith(t, { FAKE_ACP_SWITCH_GUARDED: 'm-refused' }, { home, now: () => now })
  next.made.kick()
  assert.equal(next.made.probing, undefined, 'no new probe after a restart')
})

test('a model never readable for another reason stops the ten-minute retry at the third partial read, with one warning', async (t) => {
  let now = 1_000_000
  let release = 'v1'
  const { made, home, warns } = probeWith(t, { FAKE_ACP_SWITCH_FAIL: 'm-refused' }, { now: () => now, key: () => release })
  let spawned = 0
  const spawn = made.spec.spawn
  made.spec.spawn = () => { spawned++; return spawn() }
  for (let read = 1; read <= 3; read++) {
    made.kick()
    assert.notEqual(made.probing, undefined, `partial read ${read} starts`)
    await made.probing
    assert.equal(spawned, read)
    assert.deepEqual(keptFile(home).unread, ['m-refused'])
    assert.equal(keptFile(home).partialReads?.count, read, `the file counts partial read ${read}`)
    now += TEN_MIN + 60_000
  }
  made.kick()
  assert.equal(made.probing, undefined, 'ten minutes after the third partial read no new probe starts')
  assert.equal(spawned, 3)
  assert.equal(limitWarns(warns).length, 1, `one limit warning: ${warns.join(' | ')}`)
  assert.match(limitWarns(warns)[0], /m-refused/)
  // A day later it is read again, still once a day, with no second limit warning.
  now += DAY
  made.kick()
  assert.notEqual(made.probing, undefined, 'read again a day later')
  await made.probing
  assert.equal(spawned, 4)
  assert.equal(keptFile(home).partialReads?.count, 4)
  now += TEN_MIN + 60_000
  made.kick()
  assert.equal(made.probing, undefined)
  assert.equal(limitWarns(warns).length, 1, 'still one limit warning')
  // A new release reads again at once and starts the count over.
  release = 'v2'
  made.kick()
  assert.notEqual(made.probing, undefined, 'a new release is read at once')
  await made.probing
  assert.equal(keptFile(home).partialReads?.count, 1, 'a new release resets the count')
  now += TEN_MIN + 60_000
  made.kick()
  assert.notEqual(made.probing, undefined, 'below the limit again: read again after ten minutes')
  await made.probing
})

test('the count of partial reads survives a restart', async (t) => {
  let now = 1_000_000
  const home = mkdtempSync(join(tmpdir(), 'acp-dsh-catalog-refused-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const refusal = { FAKE_ACP_SWITCH_FAIL: 'm-refused' }
  let first = probeWith(t, refusal, { home, now: () => now })
  for (let read = 1; read <= 2; read++) {
    first.made.kick()
    await first.made.probing
    now += TEN_MIN + 60_000
  }
  first.made.dispose()
  // A new instance reads the count from the saved file: its third partial read is the limit.
  const second = probeWith(t, refusal, { home, now: () => now })
  second.made.kick()
  assert.notEqual(second.made.probing, undefined, 'the partial catalog is read again after the restart')
  await second.made.probing
  assert.equal(keptFile(home).partialReads?.count, 3)
  assert.equal(limitWarns(second.warns).length, 1)
  now += TEN_MIN + 60_000
  second.made.kick()
  assert.equal(second.made.probing, undefined, 'ten minutes later no new probe starts')
  second.made.dispose()
  const third = probeWith(t, refusal, { home, now: () => now })
  third.made.kick()
  assert.equal(third.made.probing, undefined, 'nor after another restart')
  assert.equal(limitWarns(third.warns).length, 0)
})

test('at the limit the partial list replaces the last whole one, keeping the effort levels known', async (t) => {
  let now = 100 * DAY
  const home = mkdtempSync(join(tmpdir(), 'acp-dsh-catalog-refused-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const known = { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' }
  const gone = { efforts: [{ id: 'max', name: 'max' }] }
  // A whole list of this same release, a day old: m-gone is no longer offered and m-new is new.
  writeFileSync(join(home, 'acp-test.json'), `${JSON.stringify({ key: 'v1', at: now - DAY - 1, start: 'm-start', models: [
    { id: 'default', name: 'Test agent' }, { id: 'm-start', name: 'm-start' },
    { id: 'm-known', name: 'm-known', reasoning: known }, { id: 'm-gone', name: 'm-gone', reasoning: gone },
  ] })}\n`)
  const { made, warns } = probeWith(t, { FAKE_ACP_SWITCH_FAIL: 'm-known,m-new' }, { home, now: () => now, models: 'm-start,m-known,m-new' })
  for (let read = 1; read <= 2; read++) {
    made.kick()
    assert.notEqual(made.probing, undefined, `read ${read} starts`)
    await made.probing
    const kept = keptFile(home)
    assert.deepEqual(kept.models.map(model => model.id), ['default', 'm-start', 'm-known', 'm-gone'], `read ${read} keeps the whole list`)
    assert.equal(kept.partialReads?.count, read)
    now += TEN_MIN + 60_000
  }
  made.kick()
  await made.probing
  const kept = keptFile(home)
  assert.deepEqual(kept.models.map(model => model.id), ['default', 'm-start', 'm-known', 'm-new'], 'the partial list replaces the whole one')
  assert.deepEqual(kept.models.find(model => model.id === 'm-known').reasoning, known, 'the known effort levels are kept')
  assert.equal(kept.models.find(model => model.id === 'm-new').reasoning, undefined)
  assert.deepEqual(kept.unread, ['m-new'])
  assert.deepEqual(made.current().map(model => model.id), ['default', 'm-start', 'm-known', 'm-new'])
  assert.equal(limitWarns(warns).length, 1)
  now += TEN_MIN + 60_000
  made.kick()
  assert.equal(made.probing, undefined, 'ten minutes later no new probe starts')
})

test('partial reads that leave different models unread still stop the ten-minute retry at the third, with one warning', async (t) => {
  // Transient failures leave a different set unread each read (a model read once keeps its
  // levels, so the set shrinks): the count is per release, not per unread set, so it still
  // reaches the limit and the retry ends.
  let now = 1_000_000
  const { made, home, warns } = probeWith(t, {}, { now: () => now, models: 'm-start,m-a,m-b,m-c' })
  const failing = ['m-a,m-b,m-c', 'm-b,m-c', 'm-c']
  let spawned = 0
  const spawn = made.spec.spawn
  made.spec.spawn = () => {
    const launch = spawn()
    const fail = failing[Math.min(spawned, failing.length - 1)]
    spawned++
    return { ...launch, env: { ...launch.env, FAKE_ACP_SWITCH_FAIL: fail } }
  }
  for (let read = 1; read <= 3; read++) {
    made.kick()
    assert.notEqual(made.probing, undefined, `partial read ${read} starts`)
    await made.probing
    assert.equal(spawned, read)
    assert.deepEqual(keptFile(home).unread, failing[read - 1].split(','), `read ${read} left ${failing[read - 1]} unread`)
    assert.equal(keptFile(home).partialReads?.count, read, `the file counts partial read ${read}, whatever was unread`)
    now += TEN_MIN + 60_000
  }
  made.kick()
  assert.equal(made.probing, undefined, 'ten minutes after the third partial read no new probe starts')
  assert.equal(spawned, 3)
  assert.equal(limitWarns(warns).length, 1, `one limit warning: ${warns.join(' | ')}`)
  assert.match(limitWarns(warns)[0], /m-c/)
})

test('a complete read clears the count of partial reads, and the next read waits a day', async (t) => {
  // Two partial reads, then a whole one: the count goes from the file, so a later partial read
  // starts over at one, and the whole list is read again only after a day, not ten minutes.
  let now = 1_000_000
  const { made, home } = probeWith(t, {}, { now: () => now })
  const failing = ['m-refused', 'm-refused', '']
  let spawned = 0
  const spawn = made.spec.spawn
  made.spec.spawn = () => {
    const launch = spawn()
    const fail = failing[Math.min(spawned, failing.length - 1)]
    spawned++
    return { ...launch, env: { ...launch.env, FAKE_ACP_SWITCH_FAIL: fail } }
  }
  for (let read = 1; read <= 2; read++) {
    made.kick()
    assert.notEqual(made.probing, undefined, `partial read ${read} starts`)
    await made.probing
    assert.equal(keptFile(home).partialReads?.count, read, `the file counts partial read ${read}`)
    now += TEN_MIN + 60_000
  }
  made.kick()
  assert.notEqual(made.probing, undefined, 'the complete read starts')
  await made.probing
  assert.equal(spawned, 3)
  const kept = keptFile(home)
  assert.equal(kept.unread, undefined, 'the third read is complete')
  assert.equal('partialReads' in kept, false, `a complete read clears the count: ${JSON.stringify(kept.partialReads)}`)
  now += TEN_MIN + 60_000
  made.kick()
  assert.equal(made.probing, undefined, 'ten minutes after a complete read no new probe starts')
  now += STALE_MS - TEN_MIN - 2 * 60_000
  made.kick()
  assert.equal(made.probing, undefined, 'a minute short of a day no new probe starts')
  now += 2 * 60_000
  made.kick()
  assert.notEqual(made.probing, undefined, 'a day after the complete read it is read again')
  await made.probing
  assert.equal(spawned, 4)
})
