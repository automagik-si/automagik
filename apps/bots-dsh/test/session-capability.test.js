import { enterSession } from './session-fixture.mjs'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
// A capability mounted into one Session (rt.mountCapability) for another plugin's thread, and
// an exact live grant for its references. The tool registry, its scopes, the tool pipeline and the
// MCP client are DSH's own from the pinned harness; the MCP server is a real stdio process.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as immediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { apply as applyToolExecutor, inject as toolExecutorInject } from '@deepseek-ai/dsh-tool-registry-native'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createRuntime } from '../index.js'
import { credentialShapes } from '../src/host/redact.js'
import { copySourceId, createSecretStore, STORE_FILE, STORE_KEY } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { verifiedSecretInput } from './fixtures/verified-secret-input.mjs'

const SERVER = fileURLToPath(new URL('./fixtures/mcp-key-server.mjs', import.meta.url))
const KEY = 'person-key-6c1f0e9a-value'
const OTHER_KEY = 'other-person-key-41d2-value'
const TOOL = 'mcp__person-space__read_key'
const PREFIX = 'mcp__person-space__'
const PUBLIC_TOOL = 'mcp__public-space__read_key'
const BOT_SESSIONS = ['chief', 'support', 'room-support', 'room-chief']

const secret = (name, value, scope, extra = {}) => ({ name, value, purpose: '', scope, requestedBy: null, createdAt: 1, updatedAt: 1, ...extra })
const team = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Omni', capabilities: [], createdAt: 1 },
    support: { id: 'support', sessionId: 'support', name: 'Support', capabilities: [], createdAt: 2 },
  },
  rooms: { room: { id: 'room', members: ['chief', 'support'], sessions: { chief: 'room-chief', support: 'room-support' }, admin: 'chief', mode: 'everyone' } },
  agents: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  works: {},
  questions: {},
  prefs: {},
  revision: 1,
  whaleStored: true,
})

function makeHome(secrets = [secret('PERSON_KEY', KEY, []), secret('OTHER_KEY', OTHER_KEY, [])]) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-session-capability-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team()))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ secrets }))
  return home
}
function savedSecret(home, name) {
  const storage = createSecretStore(home, { service: () => undefined })
  const snapshot = storage.snapshot()
  if (snapshot.doc === undefined) return JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8')).secrets.find(entry => entry.name === name)
  return storage.view(snapshot).rows.get(name)
}

// DSH's tool registry and native executor, with its Session store.
async function realDsh(t) {
  const dsh = new Context()
  t.after(() => dsh.fiber.dispose())
  for (const plugin of [SessionStore, MemorySessionDataService, SessionProjectionRegistry, ApprovalService, SystemPrompt, ToolRuntime]) await dsh.plugin(plugin)
  await dsh.plugin({ apply: applyToolExecutor, inject: toolExecutorInject })
  return dsh
}

// The team's runtime over `home`, whose Agents are real DSH scopes: each Agent is its scope's
// key, as a DSH Agent is, so a tool registered through agent.ctx is that Agent's alone.
async function setup(t, { home = makeHome(), dsh } = {}) {
  dsh ??= await realDsh(t)
  const shellEnv = { registered: [], register(contribution) { this.registered.push(contribution); return () => {} } }
  // DSH's own MCP client, with a record of every config it is started with.
  const started = []
  const loader = {
    import: async () => {
      const client = await import('@deepseek-ai/dsh-mcp-client')
      return { ...client, apply: (ctx, config) => { started.push(config); return client.apply(ctx, config) } }
    },
    unwrapExports: exports => exports,
  }
  const ctx = fakeContext({ services: { loader, shellEnv, secretSources: {} } })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  ctx.sessionTitle = { rename: async () => {} }
  const live = new Map()
  const nameInChat = verifiedSecretInput(rt, live)
  rt.resolveAgent = async (sessionId) => {
    const agent = live.get(sessionId)
    if (agent === undefined) throw new Error(`no Session ${sessionId}`)
    return agent
  }
  // The team's tool-result masking runs in DSH's own pipeline, as it does in DSH.
  const offRedaction = dsh.on('tools/execute', ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult'))
  await rt.load()
  await rt.loadSecrets()
  const prepare = ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')
  const agents = []
  const env = {
    home,
    dsh,
    ctx,
    rt,
    shellEnv,
    started,
    nameInChat,
    // A new Agent for a Session, as DSH makes one on load, a clear or a compaction.
    async open(sessionId) {
      const agent = { id: sessionId, session: dsh.get('sessions').get(sessionId) ?? enterSession(dsh.get('sessions'), sessionId) }
      const scope = createScope(dsh, agent)
      agent.ctx = scope.ctx
      agent.close = () => scope.dispose()
      live.set(sessionId, agent)
      agents.push(agent)
      await prepare({ agent })
      return agent
    },
    // DSH closes the Session: its Agent goes, then session/disposed.
    async close(agent) {
      await agent.close()
      live.delete(agent.id)
      ctx.emit('session/disposed', agent.session)
    },
    tools: agent => dsh.tools.getAll(agent).map(definition => definition.name),
    async call(agent, name = TOOL) {
      const batch = await dsh.tools.execute({ calls: [{ id: `call-${agent.id}`, name, arguments: '{}' }], agent, signal: new AbortController().signal })
      return batch.results[0].result
    },
    async stop() {
      offRedaction()
      await ctx.dispose()
      await Promise.all(agents.map(agent => agent.close()))
    },
  }
  t.after(() => env.stop())
  await rt.capabilitySave({
    name: 'person-space', kind: 'mcp', description: 'One person\'s space', transport: 'stdio',
    command: process.execPath, args: [SERVER], env: { PERSON_KEY: '$DSH_SECRET_PERSON_KEY' },
  }, { ui: true })
  // One with no secret: its tools must stay in their Session on their own, key or not.
  await rt.capabilitySave({ name: 'public-space', kind: 'mcp', description: 'No key', transport: 'stdio', command: process.execPath, args: [SERVER] }, { ui: true })
  return env
}
const textOf = result => (result.content ?? []).map(block => block.text ?? '').join('')
const grant = { secrets: ['PERSON_KEY'] }

async function setupPublication(t) {
  const home = makeHome([secret('PERSON_KEY', KEY, [])])
  const env = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await env.rt.deleteSecretIfUnchanged('OTHER_KEY', '')
  return env
}

test('readers keep the confirmed secrets while a Settings save publishes and switch together after it', async (t) => {
  // On 4064a3566 the old value and availability are lost, binding waits, and an empty mask is broadcast.
  const { home, rt } = await setupPublication(t)
  const before = rt.connectorDiagnosticRedactor()
  const proof = rt.secretStoreView()
  const changes = t.mock.method(rt, 'secretsChanged')

  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', { name: 'OTHER_KEY', value: OTHER_KEY, scope: [], store: proof })
  let secondRefused
  try {
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    assert.equal(rt.secretValue('PERSON_KEY'), KEY)
    assert.equal(rt.capabilitySecretAvailable('PERSON_KEY'), true)
    assert.equal(rt.secretValue('OTHER_KEY'), undefined)
    const pending = Symbol('pending')
    const binding = rt.bindSessionSecrets(['PERSON_KEY'], 'person-a')
    assert.equal(await Promise.race([binding.then(() => 'bound'), immediate(pending)]), 'bound')
    assert.strictEqual(rt.connectorDiagnosticRedactor(), before)
    assert.equal(before(KEY), '[secret:PERSON_KEY]')
    const model = rt.redactModelFields({ messages: [{ role: 'user', content: [{ type: 'text', text: KEY }] }] })
    assert.equal(JSON.stringify(model).includes(KEY), false)
    assert.equal(changes.mock.callCount(), 0)
    assert.equal(rt.secretStoreView().storeRev, proof.storeRev)

    const saving2 = rt.settingsSecretEndpoint('secret-set', {
      name: 'THIRD_KEY', value: 'third-person-key-88a3-value', scope: [], store: proof,
    })
    secondRefused = assert.rejects(saving2, /The secrets changed; reload and try again\./)
    assert.equal(rt.secretValue('THIRD_KEY'), undefined)

    allowCleanup()
    await saving
    await secondRefused
    assert.equal(rt.secretValue('OTHER_KEY'), OTHER_KEY)
    assert.equal(rt.secretValue('PERSON_KEY'), KEY)
    const after = rt.connectorDiagnosticRedactor()
    assert.notStrictEqual(after, before)
    assert.equal(after(OTHER_KEY), '[secret:OTHER_KEY]')
    assert.ok(changes.mock.callCount() >= 1)
  } finally {
    allowCleanup()
    await Promise.allSettled([saving, secondRefused])
    restore()
  }
})

test('a replaced key keeps its old value until the save is confirmed', async (t) => {
  // On 4064a3566 the first value assertion and the old-value mask assertion fail while cleanup is held.
  const { home, rt } = await setupPublication(t)
  const NEW_VALUE = 'replacement-person-key-7f09-value'
  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name: 'PERSON_KEY', value: NEW_VALUE, scope: [], store: rt.secretStoreView(),
  })
  try {
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    assert.equal(rt.secretValue('PERSON_KEY'), KEY)
    assert.notEqual(rt.secretValue('PERSON_KEY'), NEW_VALUE)
    assert.equal(rt.connectorDiagnosticRedactor()(KEY), '[secret:PERSON_KEY]')
    allowCleanup()
    await saving
    assert.equal(rt.secretValue('PERSON_KEY'), NEW_VALUE)
    assert.equal(rt.connectorDiagnosticRedactor()(NEW_VALUE), '[secret:PERSON_KEY]')
  } finally {
    allowCleanup()
    await Promise.allSettled([saving])
    restore()
  }
})

function holdStoreStaging(t, home) {
  const tempPrefix = `${join(home, STORE_FILE)}.`
  const { promise: staging, resolve: startStaging } = Promise.withResolvers()
  const { promise: stagingAllowed, resolve: allowStaging } = Promise.withResolvers()
  const open = fsPromises.open
  const stagingMock = t.mock.method(fsPromises, 'open', async (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(tempPrefix) && file.endsWith('.tmp')) {
      startStaging(true)
      await stagingAllowed
    }
    return open(file, ...args)
  })
  syncBuiltinESMExports()
  return {
    staging, allowStaging,
    restore() {
      stagingMock.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

test('a deleted key is gone before its store file changes', async (t) => {
  // All assertions pass on 4064a3566. Skipping applyLocalRestrictions makes the first value assertion fail.
  const { home, rt } = await setupPublication(t)
  const { staging, allowStaging, restore } = holdStoreStaging(t, home)
  const deleting = rt.settingsSecretEndpoint('secret-delete', { name: 'PERSON_KEY', store: rt.secretStoreView() })
  try {
    assert.equal(await Promise.race([staging, deleting.then(() => false)]), true)
    assert.equal(rt.secretValue('PERSON_KEY'), undefined)
    assert.equal(rt.capabilitySecretAvailable('PERSON_KEY'), false)
    await assert.rejects(rt.bindSessionSecrets(['PERSON_KEY'], 'person-a'))
    allowStaging()
    await deleting
    assert.equal(rt.secretValue('PERSON_KEY'), undefined)
    assert.equal(rt.capabilitySecretAvailable('PERSON_KEY'), false)
  } finally {
    allowStaging()
    await Promise.allSettled([deleting])
    restore()
  }
})

function holdFirstStoreOpen(t, home) {
  const prefix = `${join(home, STORE_FILE)}.`
  const { promise: staging, resolve: startStaging } = Promise.withResolvers()
  const { promise: stagingAllowed, resolve: allowStaging } = Promise.withResolvers()
  const open = fsPromises.open
  let held = false
  const mock = t.mock.method(fsPromises, 'open', async (file, ...args) => {
    if (!held && typeof file === 'string' && file.startsWith(prefix) && file.endsWith('.tmp')) {
      held = true
      startStaging(true)
      await stagingAllowed
    }
    return open(file, ...args)
  })
  syncBuiltinESMExports()
  return {
    staging, allowStaging,
    restore() {
      mock.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

test('a host that loses the lock during its store write stops serving the keys it held', async t => {
  // On 822e40475 the deleted value and its availability survive lock loss, and OTHER_KEY stays usable.
  const home = makeHome()
  const { rt } = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await rt.deleteSecretIfUnchanged('ABSENT_KEY', '')

  const publication = holdFirstStoreOpen(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name: 'THIRD_KEY', value: 'third-person-key-88a3-value', scope: [], store: rt.secretStoreView(),
  })
  let lock
  try {
    assert.equal(await Promise.race([publication.staging, saving.then(() => false)]), true)
    assert.equal(rt.secretValue('PERSON_KEY'), KEY)
    lock = t.mock.method(rt, 'holdsLock', () => false)
    const successor = createSecretStore(home, { canWrite() {}, service: () => undefined })
    await successor.remove(successor.snapshot(), new Set(['PERSON_KEY']))
    assert.equal(rt.secretValue('PERSON_KEY'), undefined)
    assert.equal(rt.capabilitySecretAvailable('PERSON_KEY'), false)
    assert.equal(rt.secretValue('OTHER_KEY'), undefined)
    publication.allowStaging()
    await assert.rejects(saving)
    assert.equal(rt.secretValue('PERSON_KEY'), undefined)
  } finally {
    publication.allowStaging()
    await Promise.allSettled([saving])
    lock?.mock.restore()
    publication.restore()
  }
})

test('a host that takes the lock back during its store write does not serve a key the successor deleted', async t => {
  // On b212a5c70 secretValue('PERSON_KEY') returns KEY after the reclaim while staging is held.
  const home = makeHome()
  const { rt } = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await rt.deleteSecretIfUnchanged('ABSENT_KEY', '')
  assert.equal(rt.holdsLock(), true)
  const before = rt.teamGeneration()

  const publication = holdFirstStoreOpen(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name: 'THIRD_KEY', value: 'third-person-key-88a3-value', scope: [], store: rt.secretStoreView(),
  })
  let reclaiming
  try {
    assert.equal(await Promise.race([publication.staging, saving.then(() => false)]), true)
    assert.equal(rt.secretValue('PERSON_KEY'), KEY)
    const lockPath = join(home, 'state.lock')
    writeFileSync(lockPath, JSON.stringify({ pid: 1, host: 'successor-fixture-host', token: 'successor-fixture-token', since: Date.now() }))
    assert.equal(rt.holdsLock(), false)
    const successor = createSecretStore(home, { canWrite() {}, service: () => undefined })
    await successor.remove(successor.snapshot(), new Set(['PERSON_KEY']))
    rmSync(lockPath)

    reclaiming = rt.save()
    assert.equal(rt.holdsLock(), true)
    assert.notDeepEqual(rt.teamGeneration(), before)
    assert.equal(rt.secretStorePublishing(), true)
    assert.equal(rt.secretValue('PERSON_KEY'), undefined)
    assert.equal(rt.capabilitySecretAvailable('PERSON_KEY'), false)
    assert.equal(rt.connectorDiagnosticRedactor()?.(OTHER_KEY), '[secret:OTHER_KEY]')

    publication.allowStaging()
    await assert.rejects(saving)
    assert.equal(rt.secretValue('PERSON_KEY'), undefined)
    assert.equal(rt.secretValue('OTHER_KEY'), OTHER_KEY)
  } finally {
    publication.allowStaging()
    await Promise.allSettled([saving, reclaiming])
    publication.restore()
  }
})

test('a host whose store write the successor fenced serves the successor\'s keys once that write ends', async t => {
  // On b212a5c70 secretValue('OTHER_KEY') remains undefined after the write ends.
  const home = makeHome()
  const { rt } = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await rt.deleteSecretIfUnchanged('ABSENT_KEY', '')

  const publication = holdFirstStoreOpen(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name: 'THIRD_KEY', value: 'third-person-key-88a3-value', scope: [], store: rt.secretStoreView(),
  })
  let lock
  try {
    assert.equal(await Promise.race([publication.staging, saving.then(() => false)]), true)
    assert.equal(rt.secretValue('PERSON_KEY'), KEY)
    lock = t.mock.method(rt, 'holdsLock', () => false)
    const successor = createSecretStore(home, { canWrite() {}, service: () => undefined })
    await successor.remove(successor.snapshot(), new Set(['PERSON_KEY']))
    assert.equal(rt.secretValue('OTHER_KEY'), undefined)
    publication.allowStaging()
    await assert.rejects(saving)
    assert.equal(rt.secretValue('PERSON_KEY'), undefined)
    assert.equal(rt.secretValue('OTHER_KEY'), OTHER_KEY)
    assert.equal(rt.capabilitySecretAvailable('OTHER_KEY'), true)
  } finally {
    publication.allowStaging()
    await Promise.allSettled([saving])
    lock?.mock.restore()
    publication.restore()
  }
})

test('a save that fails verification is still refused', async (t) => {
  // On 4064a3566 the old value assertion fails while cleanup is held. The verification refusal still passes.
  const { home, rt } = await setupPublication(t)
  const path = join(home, STORE_FILE)
  const previous = readFileSync(path)
  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name: 'OTHER_KEY', value: OTHER_KEY, scope: [], store: rt.secretStoreView(),
  })
  try {
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    assert.equal(rt.secretValue('PERSON_KEY'), KEY)
    writeFileSync(path, previous)
    allowCleanup()
    await assert.rejects(saving, /could not be read/)
    assert.equal(rt.secretValue('PERSON_KEY'), undefined)
  } finally {
    allowCleanup()
    await Promise.allSettled([saving])
    restore()
  }
})

test('a save that throws before the rename leaves readers on the old keys', async (t) => {
  // All assertions pass on 4064a3566. The next save would fail if the freeze were left in place.
  const { home, rt } = await setupPublication(t)
  const store = rt.secretStoreView()
  const path = join(home, STORE_FILE)
  const rename = fs.renameSync
  let failed = false
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && to === path && from.startsWith(`${path}.`) && from.endsWith('.tmp')) {
      failed = true
      throw new Error('fixture rename failure')
    }
    return rename(from, to)
  })
  const save = () => rt.settingsSecretEndpoint('secret-set', { name: 'OTHER_KEY', value: OTHER_KEY, scope: [], store })
  await assert.rejects(save(), /fixture rename failure/)
  assert.equal(rt.secretValue('PERSON_KEY'), KEY)
  assert.equal(rt.secretStoreView().storeRev, store.storeRev)
  await save()
  assert.equal(rt.secretValue('OTHER_KEY'), OTHER_KEY)
})

test('a Session mount puts its tools in that Session alone; another Session cannot call them or see the key', async (t) => {
  const env = await setup(t)
  t.after(() => rmSync(env.home, { recursive: true, force: true }))
  const a = await env.open('person-a')
  const b = await env.open('person-b')
  assert.deepEqual(await env.rt.mountCapability('person-a', 'person-space', grant),
    { sessionId: 'person-a', name: 'person-space', state: 'ready', toolPrefix: PREFIX })
  assert.equal((await env.rt.mountCapability('person-a', 'public-space')).state, 'ready')
  // Any save or secret change reconciles every tracked Agent, B's too.
  await env.rt.reconcileCapabilities()
  assert.ok(env.tools(a).includes(TOOL), 'A lists the mounted tool')
  assert.ok(env.tools(a).includes(PUBLIC_TOOL))
  assert.deepEqual(env.tools(b).filter(name => name.startsWith('mcp__')), [], 'B lists none of them')
  assert.deepEqual(env.tools().filter(name => name.startsWith('mcp__')), [], 'nor does the global list')
  assert.equal((await env.call(b, PUBLIC_TOOL)).isError, true, 'B naming a mounted tool with no key is refused too')

  const own = await env.call(a)
  assert.notEqual(own.isError, true)
  assert.equal(textOf(own), 'key: [secret:PERSON_KEY]', 'the key reached A\'s server and is masked in A\'s result')
  const other = await env.call(b)
  assert.equal(other.isError, true, 'B naming the tool is refused')
  assert.doesNotMatch(textOf(other), /key:/)
  for (const text of [JSON.stringify(own), JSON.stringify(other), JSON.stringify(b.session.snapshotEvents()), JSON.stringify(a.session.snapshotEvents())]) {
    assert.equal(text.includes(KEY), false)
  }
})

test('each plain Session mounts independently and no Bot shell gains access', async (t) => {
  const env = await setup(t)
  t.after(() => rmSync(env.home, { recursive: true, force: true }))
  const a = await env.open('person-a')
  const b = await env.open('person-b')
  assert.equal((await env.rt.mountCapability('person-a', 'person-space', grant)).state, 'ready')
  assert.equal((await env.rt.mountCapability('person-b', 'person-space', grant)).state, 'ready')
  for (const agent of [a, b]) assert.equal(textOf(await env.call(agent)), 'key: [secret:PERSON_KEY]')
  assert.equal(savedSecret(env.home, 'PERSON_KEY').session, undefined)
  for (const sessionId of BOT_SESSIONS) {
    await env.open(sessionId)
    await assert.rejects(env.rt.mountCapability(sessionId, 'person-space', grant), /belongs to a Bot/, sessionId)
    await assert.rejects(env.rt.mountCapability(sessionId, 'public-space'), /belongs to a Bot/, sessionId)
  }
  for (const botId of ['support', 'chief']) await env.rt.changeCapabilityAttachment('attach', { name: 'person-space' }, botId)
  await env.rt.reconcileCapabilities()
  for (const botId of ['support', 'chief']) {
    assert.equal(env.rt.capabilityStatusesView()[botId]['person-space'].state, 'ready', botId)
    assert.equal(await env.rt.canUseSecret('PERSON_KEY', botId, botId), false)
  }
  for (const sessionId of BOT_SESSIONS) {
    const agent = await env.rt.resolveAgent(sessionId)
    const names = env.tools(agent)
    assert.equal(names.includes(TOOL), true, sessionId)
    assert.equal(names.includes(PUBLIC_TOOL), false, sessionId)
    const shell = env.shellEnv.registered.at(-1)
    assert.equal(Object.hasOwn(shell?.resolve({ agent, arguments: { command: 'echo $DSH_SECRET_PERSON_KEY' } }) ?? {}, 'DSH_SECRET_PERSON_KEY'), false)
  }
  assert.equal(env.rt.teamTools.some(tool => tool.name === 'list_secrets'), false)
  const asked = await env.rt.teamTools.find(tool => tool.name === 'request_secret').execute({ name: 'PERSON_KEY', purpose: 'x' }, { agent: await env.rt.resolveAgent('support') })
  assert.match(asked, /send the key's name/)
  assert.equal(env.rt.state.secretRequests?.support?.length ?? 0, 0)
})

test('an existing grant cannot authorize a capability edited to reference a different key', async (t) => {
  const home = makeHome([secret('PERSON_KEY', KEY, []), secret('SHARED_KEY', 'shared-key-5e7a-value', 'all')])
  const env = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const a = await env.open('person-a')
  await env.rt.mountCapability('person-a', 'person-space', grant)
  assert.ok(env.tools(a).includes(TOOL))
  await env.rt.capabilitySave({
    name: 'person-space', kind: 'mcp', transport: 'stdio', command: process.execPath, args: [SERVER],
    env: { PERSON_KEY: '$DSH_SECRET_SHARED_KEY' },
  }, { ui: true })
  await env.rt.reconcileCapabilities()
  assert.equal(env.tools(a).includes(TOOL), false, 'the old grant cannot start the edited mount')
  await assert.rejects(env.rt.mountCapability('person-a', 'person-space', grant), /uses SHARED_KEY; the grant must name it/)
  assert.equal((await env.rt.mountCapability('person-a', 'person-space', { secrets: ['SHARED_KEY'] })).state, 'ready')
})

test('previous Session scope and Bot list stay on disk without deciding access', async (t) => {
  const home = makeHome([secret('PERSON_KEY', KEY, 'all', { session: 'person-a' })])
  const env = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const botId of ['support', 'chief']) {
    assert.equal(await env.rt.canUseSecret('PERSON_KEY', botId, botId), false, botId)
    assert.equal(Object.hasOwn(env.shellEnv.registered.at(-1)?.resolve({ agent: { id: botId }, arguments: {} }) ?? {}, 'DSH_SECRET_PERSON_KEY'), false)
  }
  const b = await env.open('person-b')
  assert.equal((await env.rt.mountCapability('person-b', 'person-space', grant)).state, 'ready')
  assert.equal(textOf(await env.call(b)), 'key: [secret:PERSON_KEY]')
  assert.equal(savedSecret(home, 'PERSON_KEY').session, 'person-a')
  assert.equal(savedSecret(home, 'PERSON_KEY').scope, 'all')
})

test('a restart restores no Session mount and either Session can mount again', async (t) => {
  const home = makeHome()
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const first = await setup(t, { home })
  await first.open('person-a')
  await first.rt.mountCapability('person-a', 'person-space', grant)
  await first.stop()

  const env = await setup(t, { home })
  const a = await env.open('person-a')
  assert.equal(env.tools(a).includes(TOOL), false, 'nothing is mounted again by itself')
  const b = await env.open('person-b')
  assert.equal((await env.rt.mountCapability('person-b', 'person-space', grant)).state, 'ready')
  assert.equal((await env.rt.mountCapability('person-a', 'person-space', grant)).state, 'ready')
  for (const agent of [a, b]) assert.ok(env.tools(agent).includes(TOOL))
  assert.equal(savedSecret(home, 'PERSON_KEY').session, undefined)
})

test('a Session mount follows its Session to a new Agent and ends when the Session closes', async (t) => {
  const env = await setup(t)
  t.after(() => rmSync(env.home, { recursive: true, force: true }))
  const first = await env.open('person-a')
  await env.rt.mountCapability('person-a', 'person-space', grant)
  // A clear or a compaction: a new Agent for the same Session gets the mount before its first step.
  await first.close()
  const next = await env.open('person-a')
  assert.ok(env.tools(next).includes(TOOL))

  await env.close(next)
  assert.equal(env.tools(next).includes(TOOL), false)
  const reopened = await env.open('person-a')
  assert.equal(env.tools(reopened).includes(TOOL), false, 'a closed Session takes its mount with it')
  assert.equal(savedSecret(env.home, 'PERSON_KEY').session, undefined)
})

function holdStoreCleanup(t, home) {
  const tempPrefix = `${join(home, STORE_FILE)}.`
  const { promise: cleaning, resolve: startCleanup } = Promise.withResolvers()
  const { promise: cleanupAllowed, resolve: allowCleanup } = Promise.withResolvers()
  const unlink = fsPromises.unlink
  const cleanup = t.mock.method(fsPromises, 'unlink', async file => {
    if (typeof file === 'string' && file.startsWith(tempPrefix) && file.endsWith('.tmp')) {
      startCleanup(true)
      await cleanupAllowed
    }
    return unlink(file)
  })
  syncBuiltinESMExports()
  return {
    cleaning, allowCleanup,
    restore() {
      cleanup.mock.restore()
      syncBuiltinESMExports()
    },
  }
}

test('a saved key stays masked after a store write this host could not confirm', async t => {
  // On b212a5c70 the diagnostic redactor loses the mask for STORED after the failed write.
  const { home, rt } = await setupPublication(t)
  const STORED = 'stored-only-person-key-5b2e-value'
  await rt.settingsSecretEndpoint('secret-set', { name: 'STORED_KEY', value: STORED, scope: [], store: rt.secretStoreView() })
  assert.equal(rt.connectorDiagnosticRedactor()?.(STORED), '[secret:STORED_KEY]')

  const path = join(home, STORE_FILE)
  const previous = readFileSync(path)
  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name: 'OTHER_KEY', value: OTHER_KEY, scope: [], store: rt.secretStoreView(),
  })
  try {
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    writeFileSync(path, previous)
    allowCleanup()
    await assert.rejects(saving, /could not be read/)
    assert.equal(rt.secretValue('STORED_KEY'), undefined)
    assert.equal(rt.connectorDiagnosticRedactor()?.(STORED), '[secret:STORED_KEY]')
    const model = rt.redactModelFields({ messages: [{ role: 'user', content: [{ type: 'text', text: STORED }] }] })
    assert.equal(JSON.stringify(model).includes(STORED), false)
  } finally {
    allowCleanup()
    await Promise.allSettled([saving])
    restore()
  }
})

test('deleting either alias of a value that cannot be read keeps the value masked', async t => {
  // On 4d1b8f021 the diagnostic redactor exposes the value in the ALIAS_A subtest.
  for (const deleted of ['ALIAS_A', 'ALIAS_B']) await t.test(deleted, async t => {
    const { home, rt } = await setupPublication(t)
    const value = 'aliased-person-key-61c4-value'
    for (const name of ['ALIAS_A', 'ALIAS_B']) {
      await rt.settingsSecretEndpoint('secret-set', { name, value, scope: [], store: rt.secretStoreView() })
    }

    const path = join(home, STORE_FILE)
    const previous = readFileSync(path)
    const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
    const saving = rt.settingsSecretEndpoint('secret-set', {
      name: 'OTHER_KEY', value: OTHER_KEY, scope: [], store: rt.secretStoreView(),
    })
    try {
      assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
      writeFileSync(path, previous)
      allowCleanup()
      await assert.rejects(saving, /could not be read/)
    } finally {
      allowCleanup()
      await Promise.allSettled([saving])
      restore()
    }

    assert.equal(rt.secretValue('ALIAS_B'), undefined)
    await rt.settingsSecretEndpoint('secret-delete', { name: deleted, store: rt.secretStoreView() })
    assert.match(rt.connectorDiagnosticRedactor()?.(value), /^\[secret:ALIAS_[AB]\]$/)
    const model = rt.redactModelFields({ messages: [{ role: 'user', content: [{ type: 'text', text: value }] }] })
    assert.equal(JSON.stringify(model).includes(value), false)
  })
})

async function saveWhileKeyUnreadable(t, { name = 'OTHER_KEY', value = OTHER_KEY, before } = {}) {
  const { home, rt } = await setupPublication(t)
  await before?.(rt)
  const keyPath = join(home, STORE_KEY)
  assert.equal(fs.existsSync(keyPath), true)
  let unreadable = false
  const openSync = fs.openSync
  const keyMock = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (unreadable && file === keyPath) throw Object.assign(new Error('fixture key read failure'), { code: 'EIO' })
    return openSync(file, ...args)
  })
  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name, value, scope: [], store: rt.secretStoreView(),
  })
  try {
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    unreadable = true
    allowCleanup()
    await Promise.allSettled([saving])
  } finally {
    allowCleanup()
    await Promise.allSettled([saving])
    restore()
  }
  return { rt, readable() { unreadable = false; keyMock.mock.restore() } }
}

test('a confirmed key is masked even when its key file cannot be read at the switch', async t => {
  // On b212a5c70 the diagnostic redactor has no mask for OTHER_KEY while the key file is unreadable.
  const { rt, readable } = await saveWhileKeyUnreadable(t)
  try {
    assert.equal(rt.secretValue('OTHER_KEY'), undefined)
    assert.equal(rt.connectorDiagnosticRedactor()?.(OTHER_KEY), '[secret:OTHER_KEY]')
    const model = rt.redactModelFields({ messages: [{ role: 'user', content: [{ type: 'text', text: OTHER_KEY }] }] })
    assert.equal(JSON.stringify(model).includes(OTHER_KEY), false)
  } finally {
    readable()
  }
})

test('a key file that could not be read is read again without a reload', async t => {
  // On b212a5c70 secretValue('OTHER_KEY') stays undefined after key reads recover.
  const { rt, readable } = await saveWhileKeyUnreadable(t)
  readable()
  assert.equal(rt.secretValue('OTHER_KEY'), OTHER_KEY)
  assert.equal(rt.capabilitySecretAvailable('OTHER_KEY'), true)
})

test('a confirmed replacement drops the old value even when the key file cannot be read', async t => {
  // On 4d1b8f021 the diagnostic redactor still masks the first value.
  const first = 'stored-first-value-3a71-key'
  const second = 'stored-second-value-9c02-key'
  const { rt, readable } = await saveWhileKeyUnreadable(t, {
    name: 'STORED_KEY', value: second,
    before: rt => rt.settingsSecretEndpoint('secret-set', {
      name: 'STORED_KEY', value: first, scope: [], store: rt.secretStoreView(),
    }),
  })
  try {
    assert.equal(rt.connectorDiagnosticRedactor()?.(second), '[secret:STORED_KEY]')
    assert.equal(rt.connectorDiagnosticRedactor()(first), first)
  } finally {
    readable()
  }
})

test('rotating a legacy-only key leaves one remembered value', async t => {
  // On 4d1b8f021 mask(values[1]) still masks the first legacy value.
  const { home, rt } = await setupPublication(t)
  const values = ['', 'legacy-rotation-one-4f1a', 'legacy-rotation-second-8b2c', 'legacy-rotation-third-value-d93e']
  for (let i = 1; i < values.length; i++) {
    writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [
      { name: 'LEGACY_ONLY_KEY', value: values[i], scope: [], createdAt: 1, updatedAt: i },
    ] }))
    assert.equal(rt.secretValue('LEGACY_ONLY_KEY'), undefined)
  }
  const mask = rt.connectorDiagnosticRedactor()
  assert.equal(mask(values[1]), values[1])
  assert.equal(mask(values[2]), values[2])
  assert.equal(mask(values[3]), '[secret:LEGACY_ONLY_KEY]')
})

test('the handoff mask stays the confirmed one during a Settings save and changes in the same tick after it', async (t) => {
  const home = makeHome([secret('PERSON_KEY', KEY, [])])
  const { rt } = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await rt.deleteSecretIfUnchanged('OTHER_KEY', '')
  const store = rt.secretStoreView()
  const mask = () => rt.connectorDiagnosticRedactor() ?? credentialShapes
  const before = mask()
  assert.equal(before(KEY), '[secret:PERSON_KEY]')

  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  const saving = rt.settingsSecretEndpoint('secret-set', { name: 'OTHER_KEY', value: OTHER_KEY, scope: [], store })
  let refreshing
  try {
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    refreshing = saving.then(() => mask()(OTHER_KEY))
    assert.strictEqual(mask(), before)
    assert.equal(mask()(KEY), '[secret:PERSON_KEY]')
    allowCleanup()
    assert.equal(await refreshing, '[secret:OTHER_KEY]')
    await saving
    assert.notStrictEqual(mask(), before)
  } finally {
    allowCleanup()
    await Promise.allSettled([saving, refreshing])
    restore()
  }
})

test('a Session can bind its existing key throughout a Settings secret save', async (t) => {
  const home = makeHome([secret('PERSON_KEY', KEY, [])])
  const { rt } = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await rt.deleteSecretIfUnchanged('OTHER_KEY', '')
  const { teamTag, storeId, storeRev } = rt.secretStoreView()

  // Keep the post-rename cleanup pending until a binding has started in that window.
  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  let cleaningStore = false
  void cleaning.then(() => { cleaningStore = true })
  let settled = false
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name: 'OTHER_KEY', value: OTHER_KEY, scope: [], store: { teamTag, storeId, storeRev },
  }).finally(() => { settled = true })
  try {
    const refusals = []
    const bindWhileSaving = async () => {
      const bindings = []
      let checkedWhileCleaning = false
      while (!settled) {
        await immediate()
        if (settled) break
        bindings.push(rt.bindSessionSecrets(['PERSON_KEY'], 'person-a').catch(error => { refusals.push(error.message) }))
        if (cleaningStore && !checkedWhileCleaning) {
          checkedWhileCleaning = true
          assert.equal(rt.capabilitySecretAvailable('PERSON_KEY'), true)
          assert.equal(rt.secretValue('OTHER_KEY'), undefined)
          const pending = Symbol('pending')
          assert.equal(await Promise.race([bindings.at(-1).then(() => 'settled'), immediate(pending)]), 'settled')
          assert.deepEqual(refusals, [])
          allowCleanup()
        }
      }
      await Promise.all(bindings)
    }
    await Promise.all([saving, bindWhileSaving()])
    assert.equal(cleaningStore, true)
    assert.deepEqual(refusals, [])
  } finally {
    allowCleanup()
    await saving.catch(() => {})
    restore()
  }
})

test('unmountCapability ends only a live mount and preserves a legacy session field', async (t) => {
  const home = makeHome([secret('PERSON_KEY', KEY, [], { session: 'old-session' })])
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const first = await setup(t, { home })
  const a = await first.open('person-a')
  await first.rt.mountCapability('person-a', 'person-space', grant)
  assert.equal(await first.rt.unmountCapability('person-a', 'person-space'), true)
  assert.equal(first.tools(a).includes(TOOL), false)
  assert.equal(savedSecret(home, 'PERSON_KEY').session, 'old-session')
  assert.equal(await first.rt.unmountCapability('person-a', 'person-space'), false)
  const b = await first.open('person-b')
  assert.equal((await first.rt.mountCapability('person-b', 'person-space', grant)).state, 'ready')
  assert.ok(first.tools(b).includes(TOOL))
  await first.stop()

  const env = await setup(t, { home })
  assert.equal(await env.rt.unmountCapability('person-b', 'person-space'), false)
  assert.equal(savedSecret(home, 'PERSON_KEY').session, 'old-session')
  assert.deepEqual(savedSecret(home, 'PERSON_KEY').scope, [])
})

test('mountCapability refuses what it cannot hold to one Session', async (t) => {
  const home = makeHome([
    secret('PERSON_KEY', KEY, []), secret('SHARED_KEY', 'shared-key-5e7a-value', 'all'),
    secret('SUPPORT_KEY', 'support-key-90b3-value', ['support']), secret('SHORT_KEY', 'abc', []),
    secret('FEATURE_KEY', 'feature-key-4b81-value', [], { owner: 'feature' }),
  ])
  const env = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await env.open('person-a')
  const save = (name, key) => env.rt.capabilitySave({ name, kind: 'mcp', transport: 'stdio', command: process.execPath, args: [SERVER], env: { PERSON_KEY: `$DSH_SECRET_${key}` } }, { ui: true })
  await save('shared-space', 'SHARED_KEY')
  await save('support-space', 'SUPPORT_KEY')
  await save('short-space', 'SHORT_KEY')
  await save('feature-space', 'FEATURE_KEY')
  await save('missing-space', 'NO_SUCH_KEY')
  await env.rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'A guide', content: 'Do it.' }, { ui: true })
  for (const [name, given, reason] of [
    ['nothing', grant, /No capability named nothing/],
    ['guide', {}, /not an MCP server/],
    ['person-space', {}, /uses PERSON_KEY; the grant must name it/],
    ['person-space', { secrets: ['PERSON_KEY', 'OTHER_KEY'] }, /does not use OTHER_KEY/],
    ['person-space', { secrets: 'PERSON_KEY' }, /must be a list/],
    ['feature-space', { secrets: ['FEATURE_KEY'] }, /No secret named FEATURE_KEY\. Save it in Settings → Secrets first\./],
    ['short-space', { secrets: ['SHORT_KEY'] }, /held/],
    ['missing-space', { secrets: ['NO_SUCH_KEY'] }, /No secret named NO_SUCH_KEY\. Save it in Settings → Secrets first\./],
  ]) {
    await assert.rejects(env.rt.mountCapability('person-a', name, given), reason, name)
  }
  await assert.rejects(env.rt.mountCapability('nobody', 'person-space', grant), /Session nobody is not available/)
  for (const [name, key] of [['shared-space', 'SHARED_KEY'], ['support-space', 'SUPPORT_KEY']]) {
    assert.equal((await env.rt.mountCapability('person-a', name, { secrets: [key] })).state, 'ready')
  }
  env.rt.readOnly = () => 'The Bot team is open in another dsh.'
  assert.equal((await env.rt.mountCapability('person-a', 'person-space', grant)).state, 'ready')
  assert.equal(savedSecret(home, 'PERSON_KEY').session, undefined)
})

// A Bot save may resolve an eligible key after the person names it in that conversation.
const botSave = (env, botId, name, key, args = [SERVER, '--bot']) => env.rt.capabilitySave({
  name, kind: 'mcp', description: '', transport: 'stdio', command: process.execPath, args,
  env: key === undefined ? {} : { PERSON_KEY: `$DSH_SECRET_${key}` },
}, { botId, sessionId: botId })

test('a capability a Bot saves may use only keys named in its conversation', async (t) => {
  const home = makeHome([secret('PERSON_KEY', KEY, []), secret('SUPPORT_KEY', 'support-key-90b3-value', ['support'])])
  const env = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const a = await env.open('person-a')
  await env.rt.mountCapability('person-a', 'person-space', grant)
  const before = structuredClone(env.rt.state.capabilities.items['person-space'])
  const notYours = /Not saved: .* not saved for you/
  // A Main Bot changing the person's capability, and a Bot making its own, around a Session's key.
  await assert.rejects(botSave(env, 'chief', 'person-space', 'PERSON_KEY'), notYours)
  await assert.rejects(botSave(env, 'support', 'made-by-support', 'PERSON_KEY'), notYours)
  // Another Bot's key, and a key that is not saved at all.
  await assert.rejects(botSave(env, 'chief', 'chief-space', 'SUPPORT_KEY'), notYours)
  await assert.rejects(botSave(env, 'chief', 'chief-space', 'NO_SUCH_KEY'), notYours)
  assert.deepEqual(env.rt.state.capabilities.items['person-space'], before)
  for (const name of ['made-by-support', 'chief-space']) assert.equal(env.rt.state.capabilities.items[name], undefined)
  await env.rt.reconcileCapabilities()
  assert.equal(textOf(await env.call(a)), 'key: [secret:PERSON_KEY]', 'the mount still runs what the person saved')
  // Deleted and saved again under its name: still not with the Session's key.
  await env.rt.capabilityDelete('person-space', { botId: 'chief' })
  await assert.rejects(botSave(env, 'chief', 'person-space', 'PERSON_KEY'), notYours)
  // The person names the key in Support's conversation.
  await env.open('support')
  await env.nameInChat('support', 'SUPPORT_KEY')
  assert.equal((await botSave(env, 'support', 'support-space', 'SUPPORT_KEY')).name, 'support-space')
})

test('a Bot MCP mount keeps its existing key when a second Settings save overlaps the grant lookup', async (t) => {
  const home = makeHome([secret('PERSON_KEY', KEY, [])])
  const env = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { rt } = env
  await rt.deleteSecretIfUnchanged('OTHER_KEY', '')
  const bot = await env.open('support')
  await env.nameInChat(bot.id, 'PERSON_KEY')
  const { name } = await botSave(env, bot.id, 'support-space', 'PERSON_KEY')
  await rt.capabilityEndpoint('capability-approve', { name })
  await rt.changeCapabilityAttachment('attach', { name }, bot.id)
  const tool = `mcp__${name}__read_key`
  const save = (name, value) => rt.settingsSecretEndpoint('secret-set', { name, value, scope: [], store: rt.secretStoreView() })
  await save('OTHER_KEY', OTHER_KEY)
  await rt.reconcileCapabilities()
  assert.ok(env.tools(bot).includes(tool))

  const { promise: readingGrants, resolve: startGrantLookup } = Promise.withResolvers()
  const { promise: grantAllowed, resolve: allowGrant } = Promise.withResolvers()
  const grantsFor = rt.humanSecretAdmission.grantsFor
  const lookup = t.mock.method(rt.humanSecretAdmission, 'grantsFor', async sessionId => {
    const grants = await grantsFor(sessionId)
    startGrantLookup(true)
    await grantAllowed
    return grants
  })
  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  const reconciling = rt.reconcileCapabilities()
  let saving
  try {
    assert.equal(await Promise.race([readingGrants, reconciling.then(() => false)]), true)
    saving = save('THIRD_KEY', 'third-person-key-88a3-value')
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    // The grant check should run while cleanup is held and still find the confirmed key.
    const { promise: checkedAvailability, resolve: recordCheck } = Promise.withResolvers()
    const capabilitySecretAvailable = rt.capabilitySecretAvailable
    const available = t.mock.method(rt, 'capabilitySecretAvailable', name => {
      const result = capabilitySecretAvailable(name)
      recordCheck(true)
      return result
    })
    allowGrant()
    assert.equal(await Promise.race([checkedAvailability, reconciling.then(() => false)]), true)
    assert.ok(available.mock.callCount() > 0)
    assert.ok(available.mock.calls.every(call => call.result === true))
    allowCleanup()
    await Promise.all([saving, reconciling])
    assert.equal(rt.capabilityStatusesView()[bot.id][name].state, 'ready')
    assert.ok(env.tools(bot).includes(tool))
  } finally {
    allowGrant()
    allowCleanup()
    await Promise.allSettled([saving, reconciling])
    lookup.mock.restore()
    restore()
  }
})

test('a Bot MCP mount starts and becomes ready inside a Settings save\'s window', { timeout: 30_000 }, async (t) => {
  // On 4064a3566 reconcile waits for publication and times out before the ready and tool assertions.
  const env = await setupPublication(t)
  const { home, rt } = env
  const bot = await env.open('support')
  await env.nameInChat(bot.id, 'PERSON_KEY')
  const { name } = await botSave(env, bot.id, 'support-space', 'PERSON_KEY')
  await rt.capabilityEndpoint('capability-approve', { name })
  await rt.changeCapabilityAttachment('attach', { name }, bot.id)
  await rt.reconcileCapabilities()
  const tool = `mcp__${name}__read_key`
  assert.equal(rt.capabilityStatusesView()[bot.id][name].state, 'ready')
  assert.ok(env.tools(bot).includes(tool))

  const { cleaning, allowCleanup, restore } = holdStoreCleanup(t, home)
  t.signal.addEventListener('abort', allowCleanup, { once: true })
  const saving = rt.settingsSecretEndpoint('secret-set', {
    name: 'THIRD_KEY', value: 'third-person-key-88a3-value', scope: [], store: rt.secretStoreView(),
  })
  try {
    assert.equal(await Promise.race([cleaning, saving.then(() => false)]), true)
    await rt.changeCapabilityAttachment('detach', { name }, bot.id)
    await rt.reconcileCapabilities()
    assert.equal(env.tools(bot).includes(tool), false)

    const available = t.mock.method(rt, 'capabilitySecretAvailable')
    await rt.changeCapabilityAttachment('attach', { name }, bot.id)
    await rt.reconcileCapabilities()
    assert.equal(rt.capabilityStatusesView()[bot.id][name].state, 'ready')
    assert.ok(env.tools(bot).includes(tool))
    assert.ok(available.mock.callCount() >= 2)
    assert.ok(available.mock.calls.every(call => call.result === true))
    allowCleanup()
    await saving
  } finally {
    t.signal.removeEventListener('abort', allowCleanup)
    allowCleanup()
    await Promise.allSettled([saving])
    restore()
  }
})

test('a verified Bot grant follows a copied row through refresh and expires on replacement', async (t) => {
  const home = makeHome([])
  const env = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bot = await env.open('support')
  const store = createSecretStore(home, { canWrite() {}, service: () => undefined })
  const source = { provider: 'bitwarden', connection: 'bw:https://vault.bitwarden.com#00000000-0000-4000-8000-000000000001', updatedAt: 1 }
  const sourceId = copySourceId(source)
  const name = 'COPIED_KEY'
  const row = secret(name, KEY, [], {
    owner: 'person', source: sourceId, item: '00000000-0000-4000-8000-000000000002', field: 'login.password',
  })
  const sources = { [sourceId]: source }
  const write = (base, row) => store.save(base, new Map([[name, row]]), { sources })
  const use = () => env.rt.teamTools.find(tool => tool.name === 'use_secret').execute({ name }, { agent: bot })
  // Mentions recorded before an import must not authorize the new copy either.
  await env.nameInChat(bot.id, name)
  // The copy is still absent, so this only waits behind the host's startup maintenance.
  await env.rt.deleteSecretIfUnchanged(name, '')
  const first = await write(store.snapshot(), row)
  const session = await env.open('person-a')
  await env.rt.capabilitySave({
    name: 'copied-settings-space', kind: 'mcp', transport: 'stdio', command: process.execPath, args: [SERVER],
    env: { PERSON_KEY: '$DSH_SECRET_COPIED_KEY' },
  }, { ui: true })
  const mount = () => env.rt.mountCapability(session.id, 'copied-settings-space', { secrets: [name] })
  const sessionTool = 'mcp__copied-settings-space__read_key'
  assert.equal((await mount()).state, 'ready')
  assert.match(await use(), /send the key's name/)
  await env.nameInChat(bot.id, name)
  const grant = await env.rt.humanSecretAdmission.grantsFor(bot.id)
  assert.equal(grant.has(name), true)
  assert.match(await use(), /DSH_SECRET_COPIED_KEY/)
  const current = store.view(first).rows.get(name)
  const refreshed = await write(first, { ...current, value: OTHER_KEY, updatedAt: 2 })
  assert.equal(grant.has(name), true)
  await env.rt.reconcileCapabilities()
  assert.equal(textOf(await env.call(session, sessionTool)), 'key: [secret:COPIED_KEY]')
  assert.equal(await env.rt.canUseSecret(name, bot.id, bot.id), true)
  await store.remove(refreshed, new Set([name]))
  await write(store.snapshot(), { ...row, value: OTHER_KEY })
  await env.rt.reconcileCapabilities()
  assert.equal(env.tools(session).includes(sessionTool), false)
  assert.equal((await mount()).state, 'ready')
  assert.equal(textOf(await env.call(session, sessionTool)), 'key: [secret:COPIED_KEY]')
  assert.equal(grant.has(name), false)
  assert.equal(await env.rt.canUseSecret(name, bot.id, bot.id), false)
  assert.match(await use(), /send the key's name/)
  await assert.rejects(botSave(env, bot.id, 'copied-space', name), /not saved for you/)
  await env.nameInChat(bot.id, name)
  assert.equal(await env.rt.canUseSecret(name, bot.id, bot.id), true)
  assert.match(await use(), /DSH_SECRET_COPIED_KEY/)
  assert.equal((await botSave(env, bot.id, 'copied-space', name)).name, 'copied-space')
})

// A Streamable HTTP MCP server with one tool, answering in JSON; it counts what reaches it.
async function httpMcp(t) {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      server.hits += 1
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      let message
      try { message = JSON.parse(body) } catch { response.writeHead(400).end(); return }
      if (message.id === undefined) { response.writeHead(202).end(); return }
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ds-bot-http', version: '1.0.0' } }
        : message.method === 'tools/list' ? { tools: [{ name: 'read_key', description: 'Read the key', inputSchema: { type: 'object', properties: {} } }] } : {}
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })
  })
  server.hits = 0
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  server.url = `http://127.0.0.1:${server.address().port}/mcp`
  return server
}

test('a Session mount takes only a capability the person saved in Settings, and stops when a Bot changes it', async (t) => {
  const env = await setup(t)
  t.after(() => rmSync(env.home, { recursive: true, force: true }))
  const a = await env.open('person-a')
  await botSave(env, 'support', 'support-space')
  await assert.rejects(env.rt.mountCapability('person-a', 'support-space'), /last saved by a Bot/)
  const first = await httpMcp(t)
  const second = await httpMcp(t)
  const web = url => ({ name: 'public-web', kind: 'mcp', transport: 'streamable-http', url, headers: {} })
  const WEB_TOOL = 'mcp__public-web__read_key'
  await env.rt.capabilitySave(web(first.url), { ui: true })
  assert.equal((await env.rt.mountCapability('person-a', 'public-web')).state, 'ready')
  assert.ok(env.tools(a).includes(WEB_TOOL))
  // A Main Bot may change a capability that uses no key, and an HTTP one needs no approval;
  // the Session's mount stops instead of following it.
  await env.rt.capabilitySave(web(second.url), { botId: 'chief' })
  const afterSave = second.hits
  await env.rt.reconcileCapabilities()
  assert.equal(env.tools(a).includes(WEB_TOOL), false)
  assert.equal(second.hits, afterSave, 'the Session\'s mount never reached what the Bot saved')
  assert.equal(env.started.some(config => config.url === second.url), false)
  await assert.rejects(env.rt.mountCapability('person-a', 'public-web'), /last saved by a Bot/)
  // Saved again by the person, it runs again.
  await env.rt.capabilitySave(web(first.url), { ui: true })
  await env.rt.reconcileCapabilities()
  assert.ok(env.tools(a).includes(WEB_TOOL))
})

test('unmountCapability for a missing capability keeps every legacy scope', async (t) => {
  const home = makeHome([
    secret('PERSON_KEY', KEY, [], { session: 'person-a' }),
    secret('OTHER_KEY', OTHER_KEY, ['support'], { session: 'person-b' }),
  ])
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const first = await setup(t, { home })
  await first.rt.capabilitySave({ name: 'other-space', kind: 'mcp', transport: 'stdio', command: process.execPath, args: [SERVER], env: { PERSON_KEY: '$DSH_SECRET_OTHER_KEY' } }, { ui: true })
  await first.open('person-a')
  await first.rt.mountCapability('person-a', 'person-space', grant)
  await first.rt.mountCapability('person-a', 'other-space', { secrets: ['OTHER_KEY'] })
  await first.stop()

  const env = await setup(t, { home })
  assert.equal(await env.rt.unmountCapability('person-a', 'no-such-space'), false)
  await env.rt.capabilityDelete('other-space', { ui: true })
  assert.equal(await env.rt.unmountCapability('person-a', 'other-space'), false)
  assert.equal(savedSecret(home, 'PERSON_KEY').session, 'person-a')
  assert.equal(savedSecret(home, 'OTHER_KEY').session, 'person-b')
  assert.deepEqual(savedSecret(home, 'OTHER_KEY').scope, ['support'])
})

test('a value rewrite preserves legacy scope while a live grant belongs only to its mount', async (t) => {
  const home = makeHome([
    secret('PERSON_KEY', KEY, [], { session: 'legacy-person' }),
    secret('OTHER_KEY', OTHER_KEY, ['support'], { session: 'person-b' }),
  ])
  const env = await setup(t, { home })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await env.rt.capabilitySave({ name: 'other-space', kind: 'mcp', transport: 'stdio', command: process.execPath, args: [SERVER], env: { PERSON_KEY: '$DSH_SECRET_OTHER_KEY' } }, { ui: true })
  const a = await env.open('person-a')
  const b = await env.open('person-b')
  await env.rt.mountCapability('person-a', 'person-space', grant)
  await env.rt.mountCapability('person-b', 'other-space', { secrets: ['OTHER_KEY'] })
  assert.equal(await env.rt.unmountCapability('person-a', 'person-space'), true)
  assert.equal(env.tools(a).includes(TOOL), false)
  assert.equal(textOf(await env.call(b, 'mcp__other-space__read_key')), 'key: [secret:OTHER_KEY]')
  assert.equal(savedSecret(home, 'OTHER_KEY').session, 'person-b')
  assert.equal(savedSecret(home, 'PERSON_KEY').value, KEY)
  const updated = 'fake-rewritten-person-key'
  await env.rt.settingsSecretEndpoint('secret-set', { name: 'PERSON_KEY', value: updated, store: env.rt.secretStoreView() })
  const stored = savedSecret(home, 'PERSON_KEY')
  assert.equal(stored.session, 'legacy-person')
  assert.deepEqual(stored.scope, [])
  assert.equal(stored.value, updated)
  assert.equal(await env.rt.canUseSecret('PERSON_KEY', 'support', 'support'), false)
  await env.open('support')
  await env.nameInChat('support', 'PERSON_KEY')
  assert.equal(await env.rt.canUseSecret('PERSON_KEY', 'support', 'support'), true)
})

test('the native MCP fleet registers, probes and withdraws a Bot gateway without its upstream secret', async t => {
  const { default: Manager } = await import('@deepseek-ai/dsh-mcp-manager')
  const { until } = await import('./until.js')
  const dsh = await realDsh(t)
  await dsh.plugin(Manager, {})
  const manager = dsh.get('mcpManager')
  const server = await httpMcp(t)
  const home = makeHome([])
  const ctx = fakeContext({ services: { mcpManager: manager, mcpClientHost: dsh.get('mcpClientHost'), secretSources: {} } })
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  for (const listener of ctx.listeners.get('mcp-manager/status')) dsh.on('mcp-manager/status', listener)
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Example', url: server.url, token: KEY })
  const row = () => rt.connectorsView().connectors.find(entry => entry.id === 'example')
  await until(() => row()?.state === 'ready')
  assert.equal(row().tools, 1)
  assert.ok(dsh.tools.get('mcp__example__read_key'))
  const probed = await manager.probe('example', { timeoutMs: 5000 })
  assert.equal(probed.ok, true)
  assert.deepEqual(probed.toolNames, ['read_key'])
  assert.equal(JSON.stringify([manager.list(), row(), probed]).includes(KEY), false)
  await rt.connectorEndpoint('connector-remove', { id: 'example' })
  await until(() => manager.list().length === 0)
  assert.equal(dsh.tools.get('mcp__example__read_key'), undefined)

  // Local commands must bypass the manager's credential-template interpreter.
  const view = await rt.connectorEndpoint('connector-add', {
    name: 'Local', command: process.execPath, args: [SERVER], env: { PERSON_KEY: KEY + '${literal}' },
  })
  assert.equal(view.connectors.find(entry => entry.id === 'local').state, 'ready')
  assert.ok(dsh.tools.get('mcp__local__read_key'))
  assert.equal(JSON.stringify(view).includes(KEY), false)
  assert.deepEqual(manager.list(), [])
  await rt.connectorEndpoint('connector-remove', { id: 'local' })
  assert.equal(dsh.tools.get('mcp__local__read_key'), undefined)
})
