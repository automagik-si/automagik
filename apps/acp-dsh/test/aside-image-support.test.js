import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { asideWorld } from './fixtures/aside-world.mjs'

const check = (world, purpose) => world.service.asideImageSupport?.(world.provider, purpose)
const wire = world => world.events().map(row => row.event)

test('a tools-off check initializes only, caches true, and refreshes for a changed CLI', async t => {
  const world = asideWorld(t, { reply: { canReadImages: true, traceInitialize: true } })
  await world.ready()
  assert.equal(await check(world), true)
  assert.deepEqual(wire(world), ['start', 'initialize'])
  world.setReply({ traceInitialize: true })
  assert.equal(await check(world), true)
  assert.deepEqual(wire(world), ['start', 'initialize'])
  appendFileSync(join(world.dir, 'fake-cli'), '# updated fixture CLI\n')
  assert.equal(await check(world), false)
  assert.deepEqual(wire(world), ['start', 'initialize', 'start', 'initialize'])
})

test('the Claude review launch reports native image support and the memory launch is unavailable', async t => {
  const world = asideWorld(t, { provider: 'acp-claude', reply: { traceInitialize: true } })
  // Keep the model catalog's own session out of the capability probe trace.
  t.mock.method(world.cli.catalog, 'refresh', async () => {})
  await world.service.accountConfirm(world.provider)
  assert.equal(await check(world), undefined)
  assert.equal(await check(world, 'review'), true)
  assert.equal(await check(world, 'review'), true)
  assert.deepEqual(wire(world), ['start', 'initialize'])
})

test('an unconfirmed account is unavailable and Antigravity checks the OFF load on other versions', async t => {
  const unconfirmed = asideWorld(t, { confirm: false })
  assert.equal(await check(unconfirmed), undefined)
  assert.deepEqual(wire(unconfirmed), [])
  const agy = asideWorld(t, { provider: 'acp-antigravity', version: '0.0.0',
    reply: { canReadImages: true, traceInitialize: true } })
  assert.equal(await check(agy), true)
  assert.deepEqual(wire(agy).slice(0, 4), ['start', 'initialize', 'new', 'agy-off'])
  assert.equal(wire(agy).includes('prompt'), false)
  const refused = asideWorld(t, { provider: 'acp-antigravity', version: '0.0.0',
    reply: { canReadImages: true, agySettingsFailed: true } })
  assert.equal(await check(refused), undefined)
  assert.ok(wire(refused).includes('agy-off'))
  assert.equal(wire(refused).includes('prompt'), false)
})

test('image support uses the default, honors custom deadlines and clamps both ends', async t => {
  const world = asideWorld(t)
  await world.ready()
  const actualTimeout = AbortSignal.timeout
  const deadline = t.mock.method(AbortSignal, 'timeout', ms => actualTimeout(Math.min(ms, 20)))
  const spawn = t.mock.method(world.cli, 'spawn', () => new Promise(() => {}))
  const keep = setTimeout(() => {}, 1_000)
  try {
    for (const [options, bound] of [
      [undefined, 8_000], [{ timeoutMs: 12_345 }, 12_345], [{ timeoutMs: 1 }, 1_000],
      [{ timeoutMs: 70_000 }, 60_000], [{ timeoutMs: '12000' }, 8_000],
    ]) {
      deadline.mock.resetCalls()
      assert.equal(await world.service.asideImageSupport(world.provider, 'memory', options), undefined)
      assert.equal(deadline.mock.calls[0].arguments[0], bound)
    }
    assert.equal(spawn.mock.callCount(), 5)
    assert.deepEqual(wire(world), [])
  } finally { clearTimeout(keep) }
})

test('switching accounts drops the previous capability even when its generation is unchanged', async t => {
  const world = asideWorld(t, { reply: { canReadImages: true, traceInitialize: true } })
  await world.ready()
  assert.equal(await check(world), true)
  world.setReply({ traceInitialize: true })
  await world.signInAs('different-fixture-account')
  assert.equal(await check(world), false)
  assert.deepEqual(wire(world), ['start', 'initialize', 'start', 'initialize'])
})

test('image support forwards cancellation into a pending launch and skips a pre-aborted launch', async t => {
  const world = asideWorld(t)
  await world.ready()
  const entered = Promise.withResolvers()
  const launch = t.mock.method(world.cli, 'spawn', ({ signal }) => {
    entered.resolve(signal)
    return new Promise(() => {})
  })
  const controller = new AbortController()
  const checking = world.service.asideImageSupport(world.provider, 'memory', {
    timeoutMs: 60_000, signal: controller.signal,
  })
  const signal = await entered.promise
  controller.abort()
  assert.equal(signal.aborted, true)
  assert.equal(await checking, undefined)
  assert.equal(await world.service.asideImageSupport(world.provider, 'memory', { signal: controller.signal }), undefined)
  assert.equal(launch.mock.callCount(), 1)
})
