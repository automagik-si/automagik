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

test('the Claude review launch reports false and the memory launch is unavailable', async t => {
  const world = asideWorld(t, { provider: 'acp-claude', reply: { traceInitialize: true } })
  // Keep the model catalog's own session out of the capability probe trace.
  t.mock.method(world.cli.catalog, 'refresh', async () => {})
  await world.service.accountConfirm(world.provider)
  assert.equal(await check(world), undefined)
  assert.equal(await check(world, 'review'), false)
  assert.equal(await check(world, 'review'), false)
  assert.deepEqual(wire(world), ['start', 'initialize'])
})

test('an unconfirmed account and an unchecked Antigravity version are unavailable', async t => {
  const unconfirmed = asideWorld(t, { confirm: false })
  assert.equal(await check(unconfirmed), undefined)
  assert.deepEqual(wire(unconfirmed), [])
  const agy = asideWorld(t, { provider: 'acp-antigravity', version: '0.0.0',
    reply: { canReadImages: true, traceInitialize: true } })
  assert.equal(await check(agy), undefined)
  assert.deepEqual(wire(agy), ['start', 'initialize'])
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
