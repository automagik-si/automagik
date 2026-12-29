import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { apply as applyExecutor, inject as executorInject } from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { createSession } from './session-fixture.mjs'
import { AgentRun } from '../src/host/acp.js'
import { AcpAdapter } from '../src/host/adapter.js'
import { Backchannel } from '../src/host/backchannel.js'
import { agyBridgeName, ompBridgeName } from '../src/host/names.js'
import { fakeContext } from '../../bots-dsh/test/fake-ctx.js'
import { AGY_OFF_CHECKED } from '../src/host/agy-off.js'
import { agyWorld, unixOnly } from './fixtures/agy-world.js'
import { ompWorld } from './fixtures/omp-world.js'

const SECRET = 'use_secret'
const HISTORY = 'read_own_chat'
const OMP = 'acp-omp'
const AGY = 'acp-antigravity'
const attachment = 'a'.repeat(32)
const args = { name: 'SAMPLE_KEY', command: 'printf "%s" "$DSH_SECRET_SAMPLE_KEY"' }
const masked = '[secret:SAMPLE_KEY]'
const definition = name => ({ name, description: name, parameters: { type: 'object' } })

function restrictedFixture(t, provider, { fullBridge = false, native = false } = {}) {
  const session = createSession('named-key-fixture')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('request/header', {
    header: { config: { provider, model: 'default' }, tools: [definition(HISTORY), definition(SECRET)] },
    reason: 'initial',
  })
  const agent = { session }
  const calls = []
  const ctx = {
    agents: { get: id => id === session.id ? agent : undefined, turnBoundaryOf: () => ({ lastTurn: 1 }) },
    sessions: { get: id => id === session.id ? session : undefined },
    get: key => services[key],
  }
  const services = {
    approval: { effectivePolicy: () => 'never' },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    permissionPresets: { current: () => 'full' },
    tools: {
      getAll: () => [HISTORY, SECRET, 'bash'].map(definition),
      async execute({ calls: dispatch, agent: scope }) {
        assert.equal(scope, agent)
        calls.push(...dispatch)
        return { results: [{ result: { content: [{ type: 'text', text: masked }], isError: false } }] }
      },
    },
  }
  const backchannel = new Backchannel({ ctx })
  t.after(() => backchannel.dispose())
  const adapter = Object.create(AcpAdapter.prototype)
  const providerRow = { bridge: false }
  Object.assign(adapter, {
    backchannel, ctx, agents: new Map([[provider, providerRow]]), live: new Map(),
    botIdentity: () => ({ needsDshTools: true }), dshTools: () => true,
  })
  const only = fullBridge ? undefined : adapter.restrictedTools(providerRow, session.id, provider)
  if (!fullBridge) {
    assert.deepEqual([...adapter.restrictedTools(providerRow, session.id, provider, true)], provider === OMP ? [HISTORY] : [])
    assert.deepEqual([...only], [HISTORY, SECRET])
  }
  const nativeSessionId = 'native-key-fixture'
  const run = new AgentRun({ provider, skillBridge: true, skillTools: only })
  run.sessionId = nativeSessionId
  let prompt
  function begin() {
    prompt?.abort()
    prompt = new AbortController()
    run.historySignal = prompt.signal
    run.prompting = Promise.resolve()
  }
  begin()
  const live = { provider, providerRow, open: true, run, nativeOff: false, twinsOff: native }
  adapter.live.set(session.id, live)
  const record = live.bridge = adapter.mintBridge(live, agent, only)
  run.spec.agyServer = record.serverName
  function observe(callId, name, sessionId = nativeSessionId, rawServer = record.serverName) {
    return run.onUpdate({
      sessionUpdate: 'tool_call', toolCallId: callId,
      name: provider === OMP ? ompBridgeName(name) : agyBridgeName(name, record.serverName),
      ...(provider === AGY && { rawInput: { server: rawServer, tool: name } }),
    }, sessionId)
  }

  // Drive the real host ingress with an in-memory HTTP-shaped transport.
  async function send(body, id = attachment, stream, path = record.path) {
    const request = {
      method: 'POST', url: path,
      headers: { authorization: 'Bearer ' + record.credential, 'x-dsh-bridge-attachment': id },
      resume() {},
      async *[Symbol.asyncIterator]() {
        if (stream) yield* stream
        else yield Buffer.from(JSON.stringify(body))
      },
    }
    const response = new EventEmitter()
    let status, payload
    response.writeHead = code => { status = code }
    response.end = json => {
      payload = JSON.parse(json)
      response.writableEnded = response.writableFinished = true
      response.emit('finish')
    }
    await backchannel.handle(request, response)
    return { status, payload }
  }
  return { agent, backchannel, ctx, record, services, session, calls, begin, observe, send }
}

for (const provider of [OMP, AGY]) {
  test(`${provider} accepts verified ACP or independently bound MCP identities for use_secret`, async t => {
    const h = restrictedFixture(t, provider)
    const call = extra => h.send({ op: 'call', name: SECRET, arguments: args, ...extra })
    const expectRefused = async request => {
      const before = h.calls.length
      const result = await request()
      assert.ok(result.status === 401 || result.payload.isError === true)
      assert.equal(h.calls.length, before)
    }

    const list = await h.send({ op: 'list' })
    assert.deepEqual(list.payload.tools.map(tool => tool.name), [HISTORY, SECRET])
    await expectRefused(() => call({}))
    await expectRefused(() => call({ callId: null, requestId: 1 }))
    await expectRefused(() => call({ callId: '', requestId: 1 }))
    await expectRefused(() => call({ callId: 'unknown', requestId: 1 }))
    await h.observe('wrong-operation', HISTORY)
    await expectRefused(() => call({ callId: 'wrong-operation', requestId: 1 }))
    await h.observe('wrong-session', SECRET, 'other-session')
    await expectRefused(() => call({ callId: 'wrong-session' }))
    if (provider === AGY) {
      await h.observe('wrong-pair', SECRET, undefined, 'foreign-server')
      await expectRefused(() => call({ callId: 'wrong-pair' }))
    }

    await h.observe('verified', SECRET)
    assert.equal((await call({ callId: 'verified' })).payload.content[0].text, masked)
    assert.equal((await call({ requestId: 1 })).payload.content[0].text, masked)
    assert.deepEqual(h.calls.map(entry => JSON.parse(entry.arguments)), [args, args])
    assert.deepEqual(h.session.snapshotEvents().filter(event => event.type === 'tool/result').map(event => event.data.message.content[0].text), [masked, masked])
    await expectRefused(() => call({ callId: 'verified' }))
    await expectRefused(() => call({ requestId: 1 }))
    await expectRefused(() => h.backchannel.call(h.record, { name: SECRET, arguments: args, historyRequest: { prompt: h.record.historyPrompt(), secretRequest: {} } })
      .then(payload => ({ status: 200, payload })))

    let deliverBody, enteredBody
    const entered = new Promise(resolve => { enteredBody = resolve })
    const body = new Promise(resolve => { deliverBody = resolve })
    const late = h.send(undefined, attachment, (async function* () {
      enteredBody()
      await body
      yield Buffer.from(JSON.stringify({ op: 'call', name: SECRET, arguments: args, requestId: 2 }))
    })())
    await entered
    h.begin()
    deliverBody()
    await expectRefused(() => late)
    await expectRefused(() => call({ requestId: 1 }))
    h.backchannel.detach(h.record)
    await expectRefused(() => call({ requestId: 3 }))
  })
}


test('Auto keeps use_secret and its command in the DSH executor and respects both policy and a supplied set', async t => {
  const h = restrictedFixture(t, OMP)
  // Share the ACP test's pinned DSH packages with the sibling Bots plugin.
  const botsUrl = new URL('../../bots-dsh/', import.meta.url).href
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(botsUrl)
        ? nextResolve(specifier, { ...context, parentURL: import.meta.url }) : nextResolve(specifier, context)
    },
  })
  t.after(() => hook.deregister())
  const { apply: applyTeam } = await import('../../bots-dsh/index.js')
  const { namedVaultUse } = await import('../../bots-dsh/test/fixtures/named-vault-use.mjs')
  const runtime = new Context()
  t.after(() => runtime.fiber.dispose())
  await runtime.plugin(MemorySessionDataService)
  await runtime.plugin(SessionProjectionRegistry)
  await runtime.plugin(SystemPrompt)
  await runtime.plugin(ToolRuntime)
  await runtime.plugin({ apply: applyExecutor, inject: executorInject })
  await runtime.inject(['tools'], ctx => { h.agent.ctx = createScope(ctx, h.agent).ctx })
  h.ctx.on = (event, listener, options) => runtime.on(event, listener, options)
  h.services.tools = runtime.tools
  h.services.approval = { effectivePolicy: () => 'ask' }
  h.services.permissionPresets = { current: () => 'auto' }

  const home = mkdtempSync(join(tmpdir(), 'acp-key-auto-'))
  const id = h.session.id
  const bot = { id, name: 'Fixture', sessionId: id, role: 'Fixture', lab: 'deepseek', instructions: '', createdAt: 1 }
  const privateDir = join(home, 'closed-fixture-folder')
  mkdirSync(privateDir)
  const privateBot = { ...bot, id: 'closed-bot', sessionId: 'closed-chat', name: 'Closed fixture', private: true, workDir: privateDir }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, revision: 1, rooms: {}, exchanges: [], questions: {}, mainBotIds: [id], bots: { [id]: bot, [privateBot.id]: privateBot },
  }))
  const connection = 'fixture-connection'
  const item = 'fixture-item'
  const value = 'fictional-secret-value-for-auto'
  writeFileSync(join(home, 'vault-sources.json'), JSON.stringify({ version: 1, sources: {
    SAMPLE_KEY: { provider: 'bitwarden', item, field: 'login.password', connection, scope: [] },
  } }))
  let reads = 0
  const team = fakeContext({ services: { secretSources: {
    providers: ['bitwarden'],
    activeConnection: () => ({ provider: 'bitwarden', connection }),
    status: () => ({ state: 'unlocked' }),
    read(ref) {
      assert.equal(ref.item, item)
      reads++
      return { ok: true, value }
    },
  } } })
  t.after(async () => {
    await team.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  team.workspaceRegistry = { get: () => undefined, list: () => [] }
  const on = team.on
  team.on = (event, listener, options) => event === 'tools/execute'
    ? runtime.on(event, listener, options) : on(event, listener, options)
  // Register the production team and its execute middleware, using a fake shell and Vault.
  const shell = namedVaultUse(team, { id, cwd: home, name: args.name, value })
  h.agent.id = id
  shell.agents.set(id, h.agent)
  team.tools.execute = input => runtime.tools.execute(input)
  team.tools.get = (...input) => runtime.tools.get(...input)
  applyTeam(team, { home, github: false, diagnosticsFile: false })
  const rt = team.get('omniTeam')
  await rt.load()
  await rt.loadSecrets()
  await shell.send()
  runtime.tools.register(rt.teamTools.find(tool => tool.name === SECRET))
  let shellRuns = 0
  const shellName = process.platform === 'win32' ? 'pwsh' : 'bash'
  const shellDefinition = {
    name: shellName,
    description: 'Synthetic shell with no subprocess.',
    parameters: { type: 'object' },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute(_, exec) {
      shellRuns++
      assert.equal(shell.env(exec).DSH_SECRET_SAMPLE_KEY === value, true)
      return value
    },
  }
  const removeShell = runtime.tools.register(shellDefinition)
  const reviewed = []
  const denied = '# fixture denied by shell policy'
  runtime.on('tools/pre-execute', (exec, next) => {
    reviewed.push(exec.name)
    if (exec.name === shellName && exec.arguments.command === denied) {
      return { kind: 'deny', reason: 'fixture command denied by shell policy', info: { name: 'ApprovalError', code: 'FIXTURE_DENIED' } }
    }
    return next()
  })
  const list = await h.send({ op: 'list' })
  assert.deepEqual(list.payload.tools.map(tool => tool.name), [SECRET])
  const invoke = (requestId, command) => h.send({ op: 'call', name: SECRET, arguments: { ...args, command }, requestId })
  const allowed = await invoke(1, args.command)
  assert.equal(allowed.payload.isError, false, JSON.stringify({ result: allowed.payload, reviewed, shellRuns, reads }).replaceAll(value, '[fixture masked]'))
  assert.equal(allowed.payload.content[0].text, masked)
  assert.equal(shellRuns, 1)
  assert.equal(reads, 1)
  assert.deepEqual(reviewed, [SECRET, shellName])
  const auditFile = join(home, 'vault-audit.jsonl')
  const audit = readFileSync(auditFile, 'utf8')
  assert.ok(audit.length > 0)

  const refused = await invoke(2, denied)
  assert.match(refused.payload.content[0].text, /fixture command denied by shell policy/)
  assert.equal(shellRuns, 1)
  assert.equal(reads, 1)
  assert.deepEqual(reviewed, [SECRET, shellName, SECRET, shellName])

  const forbidden = await invoke(5, `printf "%s" "$DSH_SECRET_SAMPLE_KEY" > "${join(privateDir, 'fake.txt')}"`)
  assert.match(forbidden.payload.content[0].text, /closed|private/i)
  assert.equal(shellRuns, 1)
  assert.equal(reads, 1)

  const toolStep = ToolStep.capture({ getAll: scope => [runtime.tools.get(SECRET, scope)] }, h.agent)
  const excluded = await runtime.tools.execute({
    agent: h.agent, toolStep, signal: t.signal, calls: [{ id: 'only-key', name: SECRET, arguments: JSON.stringify(args) }],
  })
  assert.match(excluded.results[0].result.content[0].text, /Unknown tool|not available/i)
  assert.equal(shellRuns, 1)
  assert.equal(reads, 1)
  removeShell()
  const unavailable = await invoke(3, args.command)
  assert.match(unavailable.payload.content[0].text, /Unknown tool|not available/i)
  runtime.tools.include({ get: (name, scope) => scope !== h.agent && name === shellName ? shellDefinition : undefined,
    getAll: scope => scope === h.agent ? [] : [shellDefinition] })
  const conditional = await invoke(4, args.command)
  assert.match(conditional.payload.content[0].text, /Unknown tool|not available/i)
  assert.equal(runtime.tools.get(shellName, h.agent), undefined)
  assert.equal(shellRuns, 1)
  assert.equal(reads, 1)
  assert.equal(readFileSync(auditFile, 'utf8'), audit)
  assert.equal(JSON.stringify([allowed, refused, excluded, unavailable, conditional, h.session.snapshotEvents()]).includes(value), false)
})


for (const provider of ['acp-claude', 'acp-codex']) {
  test(`${provider} keeps its full bridge route for DSH commands`, async t => {
    for (const native of [false, true]) {
      const h = restrictedFixture(t, provider, { fullBridge: true, native })
      const offered = (await h.send({ op: 'list' })).payload.tools.map(tool => tool.name)
      assert.equal(offered.includes(SECRET), true)
      assert.equal(offered.includes('bash'), !native)
      const name = native ? SECRET : 'bash'
      const result = await h.send({ op: 'call', name, arguments: native ? args : { command: args.command } })
      assert.equal(result.payload.content[0].text, masked)
      assert.deepEqual(h.calls.map(call => call.name), [name])
    }
  })
}

for (const provider of [OMP, AGY]) {
  for (const locale of ['en', 'pt-BR']) {
    test(`${provider} OFF in ${locale} sends the person's prompt unchanged and offers no secret tool`, unixOnly, async t => {
      const h = provider === OMP ? ompWorld(t) : agyWorld(t, {
        version: AGY_OFF_CHECKED, env: { FAKE_ACP_SYSTEM_PROMPT: '1' },
      })
      h.service.botIdentity(() => ({
        name: 'Fixture', nativeTools: false, nativeToolsAgent: provider, needsDshTools: true, solverPolicy: { state: 'none' },
      }))
      h.services.omniTeam = { uiLocale: () => locale }
      h.services.tools = { getAll: () => [HISTORY, SECRET, 'bash'].map(definition) }
      const chat = h.chat()
      const chunks = await chat.turn('plain named key SAMPLE_KEY')
      assert.equal(h.conversation('named key SAMPLE_KEY').prompt, 'plain named key SAMPLE_KEY')
      assert.equal(h.events('new-session').at(-1).systemPrompt, undefined)
      assert.equal(chunks.at(-1).reason.kind, 'stop')
      assert.equal(h.adapter.live.get(chat.session.id).nativeOff, true)
      assert.notEqual(h.adapter.live.get(chat.session.id).bridge?.only?.has(SECRET), true)
      assert.equal(h.events('mcp-list').some(event => event.tools.includes(SECRET)), false)
    })
  }
}


for (const provider of [OMP, AGY]) {
  test(`${provider} ON carries both identity forms through the stdio bridge and returns its masked answer`, unixOnly, async t => {
    const h = provider === OMP ? ompWorld(t) : agyWorld(t)
    h.service.botIdentity(() => ({
      name: 'Fixture', nativeTools: true, nativeToolsAgent: provider, needsDshTools: true, solverPolicy: { state: 'none' },
    }))
    const chat = h.chat()
    h.adapter.ctx.sessions = new Map([[chat.session.id, chat.session]])
    const dispatched = []
    h.services.tools = {
      getAll: () => [HISTORY, SECRET, 'bash'].map(definition),
      async execute({ calls }) {
        dispatched.push(...calls)
        return { results: [{ result: { content: [{ type: 'text', text: masked }], isError: false } }] }
      },
    }
    for (const suffix of ['', '-without-id']) {
      const prompt = provider === OMP ? `omp-key${suffix} ${JSON.stringify(args)}`
        : `agy-bridge${suffix} ${SECRET} ${JSON.stringify(args)}`
      const chunks = await chat.turn(prompt)
      assert.equal(chunks.at(-1)?.reason.kind, 'stop')
      const response = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text').map(chunk => chunk.block.text).join('')
      assert.ok(response.includes(masked), response)
    }
    assert.deepEqual(h.events('mcp-list').map(row => row.tools), [[HISTORY, SECRET]])
    assert.deepEqual(h.events('mcp-key-result').map(row => row.answer.isError), [false, false])
    assert.deepEqual(dispatched.map(call => [call.name, JSON.parse(call.arguments)]), [[SECRET, args], [SECRET, args]])
  })
}
