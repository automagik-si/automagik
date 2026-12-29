import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createSession } from './session-fixture.mjs'
import { apply } from '../index.js'
import { mailSecretName } from '../src/host/connectors/mail/presets.js'
import { createSecretStore } from '../src/host/secret-store.js'
import { fakeContext } from './fake-ctx.js'
import { namedVaultUse, needsName } from './fixtures/named-vault-use.mjs'
import { captureWaterfall } from './support/capture-waterfall.js'
import { verifyJobOutput } from './fixtures/secret-job-output.mjs'

for (const shell of ['bash', 'pwsh']) {
  test(`the ${shell} job masks both streams through final drain and later job_output`, { timeout: 15_000 }, async t => {
    await verifyJobOutput(t, shell)
  })
}

const main = 'fixture-main'
const other = 'fixture-other'
const canary = () => randomBytes(20).toString('hex')
const mapping = { provider: 'bitwarden', item: 'fixture-item', field: 'login.password', connection: 'fixture-connection', scope: [] }

async function fixture(t, { name = 'NAMED_KEY', installed = true, on = true, legacy = [], sources = {}, state = {}, github = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'd5a-named-'))
  const value = canary()
  const bot = id => ({ id, name: id, sessionId: id, role: 'Developer', lab: 'deepseek', instructions: '', createdAt: 1 })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, revision: 1, rooms: {}, exchanges: [], questions: {}, mainBotIds: [main],
    bots: { [main]: bot(main), [other]: bot(other) }, ...state,
  }))
  if (legacy.length > 0) writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    version: 1, secrets: legacy.map(key => ({ name: key, value, scope: [other] })),
  }), { mode: 0o600 })
  if (Object.keys(sources).length > 0) writeFileSync(join(home, 'vault-sources.json'), JSON.stringify({ version: 1, sources }))
  let reads = 0
  let beforeRead
  let managerOn = true
  const vault = {
    providers: ['bitwarden'],
    activeConnection: () => ({ provider: 'bitwarden', connection: mapping.connection }),
    status: () => ({ state: managerOn ? 'unlocked' : 'locked' }),
    read: async ref => {
      reads++
      assert.equal(ref.item, mapping.item)
      await beforeRead?.()
      return managerOn ? { ok: true, value } : { ok: false, code: 'locked' }
    },
  }
  const services = {
    ...(on ? { secretSources: vault } : {}),
    pluginManager: { listBundles: async () => installed ? [{ name: '@automagik/vault-dsh', installed }] : [] },
  }
  const ctx = fakeContext({ services })
  ctx.inject = (names, mount) => {
    if (Array.isArray(names) && names.every(service => Object.hasOwn(services, service))) mount({ ...services, effect: ctx.effect })
  }
  const shell = namedVaultUse(ctx, { id: main, name, value, cwd: home })
  const browser = { signal: new AbortController().signal }
  ctx.connection.browserPeer = browser
  services.connection = ctx.connection
  const controller = {
    prompt({ sessionId, requestId, content }) {
      const agent = shell.agent(sessionId)
      const { session } = agent
      const message = createUserMessage({ content, source: { kind: 'user', rpcId: requestId } })
      const input = session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
      ctx.emit('agent/inbox/inserted', { agent, message: input.data.inserted[0] })
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
      session.append('user/message', message, { surfaceOp: 'append' })
    },
  }
  services.sessionController = controller
  const prompt = (text, invocationKind) => {
    const request = { sessionId: main, requestId: canary(), content: [{ type: 'text', text }] }
    const invocation = invocationKind === 'internal' ? undefined : {
      peer: invocationKind === 'browser' ? browser : { signal: new AbortController().signal },
      signal: new AbortController().signal, service: 'sessionController', request: { namespace: 'session', method: 'prompt' },
    }
    return controller.prompt.call({ ctx: { invocation } }, request)
  }
  const stream = captureWaterfall(ctx, 'llm/stream')
  const delivered = []
  ctx.llm.stream = options => stream.waterfall(ctx.llm, 'llm/stream', options, () => {
    delivered.push(options)
    return (async function* () {})()
  })
  const commands = []
  ctx.tools.execute = async ({ calls, agent, signal }) => {
    assert.equal(calls.length, 1)
    const call = calls[0]
    const args = JSON.parse(call.arguments)
    commands.push(args.command)
    const prepare = ctx.listeners.get('tools/execute').find(listener => listener.name === 'prepareNamedShell')
    const redact = ctx.listeners.get('tools/execute').find(listener => listener.name === 'redactToolResult')
    const exec = { name: call.name, definition: ctx.tools.get(call.name, agent), callId: call.id, agent, arguments: args, signal }
    const result = await prepare(exec, () => redact(exec, () => {
      const secret = shell.env(exec)['DSH_SECRET_' + name]
      assert.equal(secret === value, true)
      if (args.command.startsWith('throw ')) throw new Error(secret)
      return { content: [{ type: 'text', text: secret }] }
    }))
    return { results: [{ result }] }
  }
  apply(ctx, { home, github, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const rt = ctx.get('omniTeam')
  await rt.load()
  await rt.loadSecrets()
  if (legacy.length > 0 && on) {
    const path = join(home, 'secrets.json')
    for (let attempt = 0; existsSync(path) && attempt < 100; attempt++) await delay(10)
    assert.equal(existsSync(path), false, 'legacy data has moved to the sealed store')
  }
  const save = async (key, secret = value, scope = [other]) => {
    const { teamTag, storeId, storeRev } = rt.secretStoreView()
    return rt.settingsSecretEndpoint('secret-set', { name: key, value: secret, scope, store: { teamTag, storeId, storeRev } })
  }
  const row = key => {
    const storage = createSecretStore(home, { service: () => undefined })
    return storage.view(storage.snapshot()).rows.get(key)
  }
  const pauseRead = () => {
    const entered = Promise.withResolvers()
    const released = Promise.withResolvers()
    beforeRead = () => {
      beforeRead = undefined
      entered.resolve()
      return released.promise
    }
    return { entered: entered.promise, release: released.resolve }
  }
  return { ...shell, ctx, rt, home, value, save, row, prompt, commands, delivered, pauseRead,
    reads: () => reads, lock: () => { managerOn = false } }
}

test('an old shared scope alone cannot inject a saved value into bash', async t => {
  const h = await fixture(t)
  await h.save('NAMED_KEY', h.value, 'all')
  const execution = { name: 'bash', agent: h.agent(), arguments: { command: 'echo "$DSH_SECRET_NAMED_KEY"' } }
  assert.equal(h.env(execution).DSH_SECRET_NAMED_KEY === undefined, true, 'the shell must receive no key without verified input')
  assert.equal(h.ctx.registeredTools.has('list_secrets'), false, 'the Bot has no enumeration tool')
})

test('verified input requires an exact key token in the same conversation and ignores stored scope', async t => {
  const h = await fixture(t, { name: 'GITHUB_TOKEN' })
  await h.save('GITHUB_TOKEN')
  assert.equal(h.ctx.registeredTools.has('list_secrets'), false)
  await h.send('github_token GITHUB_TOKEN_EXTRA éGITHUB_TOKEN')
  assert.match(await h.use(), needsName)
  assert.match(await h.use('github_token'), needsName)
  await h.assertNoRead()
  await h.send('Please use GITHUB_TOKEN.')
  assert.equal(await h.use(), 'Use it as $DSH_SECRET_GITHUB_TOKEN.')
  await h.assertRead()
  assert.match(await h.use('GITHUB_TOKEN', other), needsName)
  await h.assertNoRead({ sessionId: other })
  assert.deepEqual(h.row('GITHUB_TOKEN').scope, [other])
})

test('the controller admits browser prompt input and ignores internal and other peer input', async t => {
  const h = await fixture(t)
  await h.save('NAMED_KEY')
  // The fixture uses a single live Session for the inbox and for use_secret.
  await h.send('No key here.')
  await h.prompt('NAMED_KEY', 'internal')
  await h.prompt('NAMED_KEY', 'other peer')
  assert.match(await h.use(), needsName)
  await h.assertNoRead()
  await h.prompt('NAMED_KEY', 'browser')
  assert.equal(await h.use(), 'Use it as $DSH_SECRET_NAMED_KEY.')
  await h.assertRead()
})

test('task and subagent follow the opening conversation', async t => {
  const h = await fixture(t)
  await h.save('NAMED_KEY')
  await h.send()
  h.rt.state.tasks = {
    'main-task': { from: main, secretOpeningSession: main },
    'other-task': { from: main, secretOpeningSession: other },
    'legacy-task': { from: main },
  }
  for (const [id, parentSession] of [['main-child', 'main-task'], ['other-child', 'other-task']]) {
    const session = createSession(id, undefined, { version: 4, id, createdAt: 1, isSeeded: false, origin: 'subagent', parentSession })
    h.agents.set(id, { id, session })
  }
  for (const sessionId of ['main-task', 'main-child']) await h.assertRead({ sessionId })
  for (const sessionId of ['other-task', 'other-child', 'legacy-task']) await h.assertNoRead({ sessionId })
})

test('live mapping reaches only the named command, with masked chat, model and errors', async t => {
  const name = 'MAPPED_KEY'
  const h = await fixture(t, { name, sources: { [name]: mapping } })
  const command = 'echo "$DSH_SECRET_MAPPED_KEY"'
  const auditPath = join(h.home, 'vault-audit.jsonl')
  const use = cmd => h.ctx.registeredTools.get('use_secret').execute({ name, command: cmd }, { agent: h.agent() })
  assert.match(await use(command), needsName)
  assert.equal(h.reads(), 0)
  assert.equal(existsSync(auditPath), false)
  await h.send()
  assert.deepEqual(h.env(), {})
  const content = await use(command)
  assert.equal(content, '[secret:MAPPED_KEY]')
  for await (const _ of h.ctx.llm.stream({ messages: [{ role: 'tool', content: [{ type: 'text', text: content }] }] })) void _
  assert.deepEqual(h.commands, [command])
  assert.equal(h.delivered[0].messages[0].content[0].text, '[secret:MAPPED_KEY]')
  await assert.rejects(use('throw "$DSH_SECRET_MAPPED_KEY"'), { message: '[secret:MAPPED_KEY]' })
  assert.equal(h.reads(), 2)
  assert.equal(h.row(name), undefined)
  const audit = readFileSync(auditPath, 'utf8')
  assert.equal(audit.includes(h.value), false)
})

test('named use returns one fixed reason for each unavailable state', async t => {
  for (const [options, expected] of [
    [{ on: false, installed: false }, "I can't use NAMED_KEY: Vault is not installed."],
    [{ on: false }, "I can't use NAMED_KEY: Vault is off."],
    [{ sources: { NAMED_KEY: mapping } }, "I can't use NAMED_KEY: its password manager is off."],
    [{}, 'There is no key named NAMED_KEY.'],
  ]) {
    await t.test(expected, async t => {
      const h = await fixture(t, options)
      await h.send()
      h.lock()
      assert.equal(await h.use(), expected)
      assert.equal(h.reads(), 0)
    })
  }
})

test('feature writes and current feature references bar a named row', async t => {
  const orphan = 'CONNECTOR_X_TOKEN'
  const mail = mailSecretName('fixture@example.test', 'PASSWORD')
  const im = 'IM_FIXTURE_KEY'
  const remote = 'HERMES_REMOTE_CREDENTIAL'
  const h = await fixture(t, { name: orphan, legacy: [orphan, mail, im, remote] })
  await h.send([orphan, mail, im, remote].join(' '))
  await h.assertRead()
  assert.equal(await h.use(mail), 'Use it as $DSH_SECRET_' + mail + '.')
  h.rt.state.connectors = { x: {}, mail: { accounts: { fixture: { address: 'fixture@example.test' } } } }
  h.rt.state.im = { connections: { fixture: { secrets: { token: im } } } }
  h.rt.state.prefs = { ...h.rt.state.prefs, hermesRemote: { credentialRef: remote } }
  for (const key of [orphan, mail, im, remote]) assert.equal(await h.use(key), 'There is no key named ' + key + '.')
  await h.save('MAIL_PASSWORD')
  await h.send('MAIL_PASSWORD')
  assert.equal(await h.use('MAIL_PASSWORD'), 'Use it as $DSH_SECRET_MAIL_PASSWORD.')
  await h.rt.secretEndpoint('secret-set', { name: 'MAIL_PASSWORD', value: h.value })
  assert.equal(await h.use('MAIL_PASSWORD'), 'There is no key named MAIL_PASSWORD.')
})

test('verified group input opens a key to the group seats and their children only', async t => {
  const id = 'fixture-room'
  const room = { id, name: 'Fixture group', createdAt: 1, named: true, members: [main, other],
    admin: main, mode: 'everyone', sessions: { [main]: 'seat-main', [other]: 'seat-other' },
    segments: { [other]: [{ sessionId: 'past-seat' }] }, log: [] }
  const key = 'GROUP_LIVE'
  const h = await fixture(t, { sources: { [key]: mapping }, state: { rooms: { [id]: room } } })
  await h.save('NAMED_KEY')
  await h.assertNoRead({ sessionId: 'seat-main' })
  const text = 'NAMED_KEY ' + key
  const agent = await h.send(text, id)
  const current = h.rt.roomOf(id)
  const input = agent.session.ownEvents().findLast(event => event.type === 'user/message')
  const witness = h.rt.humanSecretAdmission.witnessRoom(agent.session, input)
  assert.ok(witness)
  const record = { seq: 1, kind: 'user', text, time: 1 }
  h.rt.ledger.append('group-' + id, record)
  h.rt.humanSecretAdmission.commitRoom(witness, current, record)
  await h.rt.ledger.written('group-' + id)
  h.rt.state.tasks = { 'group-child': { from: main, secretOpeningSession: 'seat-main' } }
  for (const sessionId of ['seat-main', 'seat-other', 'group-child']) await h.assertRead({ sessionId })
  for (const sessionId of [main, other]) await h.assertNoRead({ sessionId })
  await h.assertRead({ sessionId: 'past-seat', key })
  const child = 'live-subagent'
  const task = 'moving-group-task'
  const childAgent = { id: child, session: createSession(child, undefined, {
    version: 4, id: child, createdAt: 1, isSeeded: false, origin: 'subagent', parentSession: task, cwd: h.home,
  }) }
  h.agents.set(child, childAgent)
  h.rt.state.tasks[task] = { from: other, secretOpeningSession: 'seat-other' }
  await h.assertRead({ sessionId: child, key })

  const interrupted = async (change, stillInGroup = false) => {
    const before = h.reads()
    const paused = h.pauseRead()
    const pending = h.execute({ sessionId: child, key })
    try {
      await Promise.race([paused.entered, pending.then(() => assert.fail('the fake provider was not reached'))])
      change()
      assert.equal(h.agents.get(child), childAgent)
    } finally {
      paused.release()
    }
    const outcome = await pending
    assert.equal(h.reads(), before + 1)
    assert.equal(outcome.ran, false)
    assert.equal(outcome.observed, undefined)
    assert.equal(outcome.result.isError, true)
    assert.equal(JSON.stringify(outcome.result).includes(h.value), false)
    if (stillInGroup) await h.assertRead({ sessionId: child, key })
    else {
      await h.assertNoRead({ sessionId: child, key })
      assert.equal(h.reads(), before + 1)
    }
  }
  await interrupted(() => { h.rt.state.tasks[task].secretOpeningSession = 'seat-main' }, true)
  await interrupted(() => { h.rt.state.tasks[task].secretOpeningSession = other })
  h.rt.state.tasks[task].secretOpeningSession = 'seat-other'
  await interrupted(() => {
    current.members = [main]
    delete current.sessions[other]
    h.rt.indexSessions()
  })
  await h.assertRead({ sessionId: 'seat-main', key })
  await h.assertNoRead({ sessionId: 'past-seat', key })

})

test('the GitHub connector keeps its token row and verified named use', async t => {
  for (const existing of [false, true]) {
    await t.test(existing ? 'existing personal row' : 'first connector write', async t => {
      t.mock.method(globalThis, 'fetch', async url => {
        assert.equal(url, 'https://fixture.invalid/user')
        return Response.json({ login: 'fixture-owner' })
      })
      const name = 'GITHUB_TOKEN'
      const h = await fixture(t, { name, github: { api: 'https://fixture.invalid' } })
      if (existing) await h.save(name, canary(), [other])
      await h.rt.connectorEndpoint('connector-connect', { id: 'github', token: h.value })
      const row = h.row(name)
      assert.equal(row.value === h.value, true)
      assert.equal(row.owner, existing ? 'person' : undefined)
      assert.deepEqual(row.scope, existing ? [other] : [])
      const upstream = h.rt.connectorsInternals.upstreamOf('github')
      assert.equal(upstream.headers.Authorization === 'Bearer ' + h.value, true)
      assert.match(await h.use(), needsName)
      await h.send('github_token')
      await h.assertNoRead()
      await h.send(name)
      await h.assertRead()
      await h.assertNoRead({ sessionId: other })
    })
  }
})
