import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { inject as BOTS_INJECT } from '../index.js'
import { install as installModels } from '../src/host/models.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default
const DEEPSEEK = { provider: 'deepseek', model: 'sample-model' }

async function realStore(root) {
  const host = new Context()
  await host.plugin(Storage)
  await host.plugin(StorageJson, { root: join(root, 'storage') })
  await host.plugin(StorageDomain, { backend: 'json' })
  await host.plugin(SessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  return host
}

function turnEvents(route, turn = 1) {
  const seq = (turn - 1) * 4
  return [
    { type: 'turn/start', seq, time: seq + 1, data: { turn } },
    { type: 'request/header', seq: seq + 1, time: seq + 2, data: { header: { config: route } } },
    { type: 'user/message', seq: seq + 2, time: seq + 3, surfaceOp: 'append', data: { content: [{ type: 'text', text: 'sample message' }], role: 'user', id: `m-${turn - 1}`, source: { kind: 'user' } } },
    { type: 'turn/end', seq: seq + 3, time: seq + 4, data: { turn, reason: { kind: 'stop' } } },
  ]
}

async function writeSession(host, id, route) {
  const handle = await host.get('sessionPersistence').create({ version: 4, id, createdAt: 1, isSeeded: false })
  try {
    await handle.append(turnEvents(route))
    await handle.flush()
  } finally {
    await handle.close()
  }
}

async function storedTeam(t, routes) {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-carried-followups-'))
  let host
  t.after(async () => {
    try { await host?.fiber.dispose() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  host = await realStore(root)
  for (const [id, route] of Object.entries(routes)) await writeSession(host, id, route)
  await host.fiber.dispose()
  host = await realStore(root)
  return host
}

async function runtime(host, { model = 'deepseek/sample-model', groups = [] } = {}) {
  const selected = []
  const bot = { id: 'b1', name: 'Sample Bot', model, appliedModel: model }
  const services = {
    sessions: { get: () => undefined, list: () => [] },
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'sample-model' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: 8000 }),
    },
    sessionController: { selectModel: async ({ sessionId, provider, model }) => { selected.push(`${sessionId}:${provider}/${model}`) } },
    tools: {}, systemPrompt: {}, sessionTitle: {}, workspaceRegistry: {}, connection: {},
  }
  for (const name of BOTS_INJECT) { host.provide(name); host.set(name, services[name]) }
  let rt
  // The real store and this consumer are sibling plugins. Use the production inject list;
  // sessionPersistence must remain accessible through ctx.get without an added injection.
  await host.plugin({
    name: 'bots-dsh-carried-followups-probe', inject: BOTS_INJECT,
    apply: ctx => {
      rt = { ctx, state: { bots: { b1: bot } }, chatOf: id => id, groupSessionsOf: () => groups, save: async () => {}, warn() {} }
      installModels(rt)
    },
  })
  assert.ok(rt, 'the probe plugin applied')
  return { rt, bot, selected }
}

function countOpens(t, rt) {
  const store = rt.ctx.get('sessionPersistence')
  const original = store.open
  const opened = []
  store.open = function (id, access, options) {
    if (access === 'read') opened.push(id)
    return original.call(this, id, access, options)
  }
  t.after(() => { store.open = original })
  return opened
}

test('4b: a forced apply selects DeepSeek for own and group chats without opening any log', async t => {
  const host = await storedTeam(t, { b1: { provider: 'deepseek', model: 'previous' }, 'group-1': { provider: 'deepseek', model: 'previous' } })
  const { rt, bot, selected } = await runtime(host, { model: 'deepseek/sample-model', groups: ['group-1'] })
  const opened = countOpens(t, rt)
  await rt.applyModel(bot, { force: true })
  assert.deepEqual(opened, [])
  assert.deepEqual(selected, ['b1:deepseek/sample-model', 'group-1:deepseek/sample-model'])
})

test('6: a non-forced apply skips an already applied group selection before opening its log', async t => {
  const host = await storedTeam(t, { b1: DEEPSEEK, 'group-1': DEEPSEEK })
  const { rt, bot, selected } = await runtime(host, { groups: ['group-1'] })
  const opened = countOpens(t, rt)
  // Seed the real selection bookkeeping without reading a stored route. Selecting
  // a model precedes its next request/header, so its stored header can still be DeepSeek.
  await rt.selectSessionModel('group-1', DEEPSEEK)
  assert.deepEqual(selected, ['group-1:deepseek/sample-model'])
  assert.deepEqual(opened, [])
  selected.length = 0
  await rt.applyModel(bot)
  assert.deepEqual(opened, [], 'neither the unchanged own chat nor the already applied group needs a route read')
  assert.deepEqual(selected, [])
})

test('real cordis, loader topology: the store and the bots-dsh-inject plugin are siblings under one group', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tester2-cordis-group-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const host = new Context()
  t.after(() => host.fiber.dispose())
  const services = {
    llm: { listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], listModels: async () => [{ id: 'sample-model' }], resolveModelInfo: async () => ({ context: { contextWindow: 200_000 } }) },
    sessions: { get: () => undefined, list: () => [] },
    sessionController: { selectModel: async () => {} },
    tools: {}, systemPrompt: {}, sessionTitle: {}, workspaceRegistry: {}, connection: {},
  }
  let rt, store, viaGet
  await host.plugin({ name: 'profile-root-group', apply: async ctx => {
    await ctx.plugin(Storage); await ctx.plugin(StorageJson, { root: join(root, 'storage') }); await ctx.plugin(StorageDomain, { backend: 'json' }); await ctx.plugin(SessionPersistence, { root: join(root, 'sessions') })
    for (const name of BOTS_INJECT) { ctx.provide(name); ctx.set(name, services[name]) }
    await ctx.plugin({ name: 'dsh-own-consumer', inject: ['sessionPersistence'], apply: c => { store = c.sessionPersistence } })
    await ctx.plugin({ name: 'bots-dsh-inject-probe', inject: BOTS_INJECT, apply: c => {
      viaGet = typeof c.get?.('sessionPersistence')?.open
      rt = { ctx: c, state: { bots: { b1: { id: 'b1', name: 'Sample Bot', model: 'deepseek/sample-model', appliedModel: 'deepseek/sample-model' } } }, chatOf: id => id, groupSessionsOf: () => [], save: async () => {}, warn: () => {} }
      installModels(rt)
    } })
  } })
  assert.ok(store, 'a DSH plugin that injects sessionPersistence gets it')
  assert.ok(rt, 'the probe plugin applied')
  let outcome = 'resolved'
  try { await rt.applyModel(rt.state.bots.b1, { force: true }) } catch (error) { outcome = `threw: ${error?.message}` }
  t.diagnostic(`group topology, unloaded chat: applyModel ${outcome}; ctx.get('sessionPersistence').open in the same plugin: ${viaGet}`)
  assert.equal(outcome, 'resolved')
})
