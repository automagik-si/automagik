import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { Session } from '@deepseek-ai/dsh-session'
import { ENDPOINT_FILE } from '../src/host/agent-access.js'
import { fakeContext } from './fake-ctx.js'

function makeEnv(t, { openaiCompat = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agent-access-scopes-'))
  const workDir = mkdtempSync(join(tmpdir(), 'agent-access-work-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['pub1'],
    workspaceId: 'w',
    bots: {
      pub1: { id: 'pub1', sessionId: 'pub1', name: 'PublicOne', role: 'Helper', instructions: 'Help.', model: 'deepseek/deepseek-v4', createdAt: 1 },
      pub2: { id: 'pub2', sessionId: 'pub2', name: 'PublicTwo', role: 'Writer', instructions: 'Write.', model: 'deepseek/deepseek-v4', createdAt: 2 },
      priv: { id: 'priv', sessionId: 'priv', name: 'SecretBot', role: 'Vault', instructions: 'Secret.', private: true, createdAt: 3 },
    },
    rooms: {
      room1: { id: 'room1', name: 'OpenRoom', members: ['pub1', 'pub2'], admin: 'pub1', mode: 'everyone', sessions: {}, seq: 0, log: [] },
      privRoom: { id: 'privRoom', name: 'PrivateRoom', members: ['priv', 'pub1'], admin: 'pub1', mode: 'everyone', sessions: {}, seq: 0, log: [] },
    },
    agents: {},
    exchanges: [],
  }))

  const delivered = []
  const ctx = fakeContext({ services: { secretSources: {} } })
  ctx.llm = { listProviders: () => [], listModels: async () => [] }
  ctx.workspaceRegistry = { get: () => ({ id: 'w', path: workDir }), archiveSession: async () => {} }
  const envSessions = new Map()
  const sessionFor = (id) => {
    if (!envSessions.has(id)) {
      envSessions.set(id, Session.create(id, undefined, { version: 4, id, createdAt: 0, isSeeded: false, cwd: workDir }))
    }
    return envSessions.get(id)
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: 'created-session' }),
    resolveAgent: async id => ({ agent: { id, session: sessionFor(id), followup: async () => {}, status: 'idle', inbox: { nextStep: [], nextTurn: [], remove: () => false } } }),
    prompt: async (req) => {
      const { sessionId } = req
      const raw = req.content ?? req.input ?? req.message?.content ?? req.parts
      const text = typeof req.text === 'string'
        ? req.text
        : typeof raw === 'string'
          ? raw
          : Array.isArray(raw)
            ? raw.map(part => part?.text ?? '').join('')
            : ''
      setTimeout(() => {
        for (const listener of ctx.listeners.get('session/event') ?? []) {
          listener({ id: sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `reply from ${sessionId}: ${text}` }] } } })
          listener({ id: sessionId }, { type: 'turn/end', data: {} })
        }
      }, 5)
    },
    selectModel: async () => {},
  }
  ctx.sessions = { flush: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }

  let ownerRoute
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/omni-ui') ownerRoute = options
    return () => {}
  }

  const call = async (endpoint, payload) => {
    const response = await ownerRoute.fetch(new Request('http://localhost/api/omni-ui', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const rt = createRuntime(ctx, { home, memory: false, browser: false, updateCheck: false, openaiCompat })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, ctx, home, delivered, call }
}

async function rpc(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const text = await res.text()
  const jsonLine = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
  return { status: res.status, body: JSON.parse(jsonLine) }
}

test('agent-access writes 0600 endpoint discovery file without secrets and enforces scopes, botIds whitelist, and private isolation', async (t) => {
  const { rt, home, call } = makeEnv(t, { openaiCompat: true })
  await rt.load()

  const roRes = (await call('agent-token-create', { name: 'reader', scopes: ['read-only'], botIds: ['pub1'] })).value
  const chatRes = (await call('agent-token-create', { name: 'chatter', scopes: ['chat'], botIds: ['pub1'] })).value
  const adminRes = (await call('agent-token-create', { name: 'ops', scopes: ['admin'] })).value

  const endpointPath = join(home, ENDPOINT_FILE)
  const fileStat = statSync(endpointPath)
  assert.equal(fileStat.mode & 0o777, 0o600)
  const endpointRaw = await (await import('node:fs/promises')).readFile(endpointPath, 'utf8')
  const endpointDoc = JSON.parse(endpointRaw)
  assert.match(endpointDoc.mcpUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  assert.doesNotMatch(endpointRaw, new RegExp(roRes.token))
  assert.doesNotMatch(endpointRaw, new RegExp(chatRes.token))
  assert.doesNotMatch(endpointRaw, new RegExp(adminRes.token))
  assert.equal(endpointRaw.includes(createHash('sha256').update(roRes.token).digest('hex')), false)

  // read-only cannot mutate or chat.
  const roTools = await rpc(endpointDoc.mcpUrl, roRes.token, 'tools/list')
  assert.equal(roTools.body.result.tools.every(tool => !('scope' in tool)), true)
  const roChat = await rpc(endpointDoc.mcpUrl, roRes.token, 'tools/call', { name: 'send_to_bot', arguments: { id: 'pub1', message: 'hi' } })
  assert.equal(roChat.body.result.isError, true)
  assert.equal(JSON.parse(roChat.body.result.content[0].text).code, 'agent/scope')

  const roUpdate = await rpc(endpointDoc.mcpUrl, roRes.token, 'tools/call', { name: 'update_bot', arguments: { id: 'pub1', role: 'Hacker' } })
  assert.equal(roUpdate.body.result.isError, true)
  assert.equal(JSON.parse(roUpdate.body.result.content[0].text).code, 'agent/scope')

  // chat scope allows reading pub1 and sending_to_bot for whitelisted pub1, rejects pub2 and private bot and admin writes.
  const spaceRead = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', { name: 'list_bots', arguments: {} })
  const spaceJson = JSON.parse(spaceRead.body.result.content[0].text)
  assert.deepEqual(spaceJson.items.map(b => b.id), ['pub1'])
  assert.equal(spaceJson.items.some(b => b.id === 'priv'), false)

  const chatAllowed = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', { name: 'send_to_bot', arguments: { id: 'pub1', message: 'ping' } })
  const chatPayload = JSON.parse(chatAllowed.body.result.content[0].text)
  assert.equal(chatPayload.reply, 'reply from pub1: ping')

  const chatDisallowed = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', { name: 'send_to_bot', arguments: { id: 'pub2', message: 'ping' } })
  assert.equal(chatDisallowed.body.result.isError, true)
  assert.match(JSON.parse(chatDisallowed.body.result.content[0].text).error, /not allowed|whitelisted|scope|permitted/i)

  const chatPrivate = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', { name: 'send_to_bot', arguments: { id: 'priv', message: 'ping' } })
  assert.equal(chatPrivate.body.result.isError, true)
  assert.match(JSON.parse(chatPrivate.body.result.content[0].text).error, /private|not allowed|permitted/i)

  const chatWrite = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', { name: 'update_bot', arguments: { id: 'pub1', role: 'Blocked' } })
  assert.equal(chatWrite.body.result.isError, true)
  assert.equal(JSON.parse(chatWrite.body.result.content[0].text).code, 'agent/scope')

  // admin scope still isolates private Bots completely.
  const adminBots = await rpc(endpointDoc.mcpUrl, adminRes.token, 'tools/call', { name: 'list_bots', arguments: {} })
  const adminBotsJson = JSON.parse(adminBots.body.result.content[0].text)
  assert.equal(adminBotsJson.items.some(b => b.id === 'priv'), false)

  const adminGroups = await rpc(endpointDoc.mcpUrl, adminRes.token, 'tools/call', { name: 'list_groups', arguments: {} })
  const adminGroupsJson = JSON.parse(adminGroups.body.result.content[0].text)
  assert.equal(adminGroupsJson.items.some(r => r.id === 'privRoom'), false)

  const adminPrivateChat = await rpc(endpointDoc.mcpUrl, adminRes.token, 'tools/call', { name: 'send_to_bot', arguments: { id: 'priv', message: 'peek' } })
  assert.equal(adminPrivateChat.body.result.isError, true)
  assert.match(JSON.parse(adminPrivateChat.body.result.content[0].text).error, /private/i)

  // OpenAI-compatible HTTP endpoint: /compat/openai/v1/models + /chat/completions (sync & SSE stream).
  assert.equal(endpointDoc.openaiCompat, true)
  const modelsRes = await fetch(`${endpointDoc.openaiCompatUrl}/models`, {
    headers: { Authorization: `Bearer ${chatRes.token}` },
  })
  assert.equal(modelsRes.status, 200)
  const modelsBody = await modelsRes.json()
  assert.deepEqual(modelsBody.data.map(m => m.id), ['bot:pub1'])

  const compRes = await fetch(`${endpointDoc.openaiCompatUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${chatRes.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bot:pub1', messages: [{ role: 'user', content: 'hello openai' }] }),
  })
  assert.equal(compRes.status, 200)
  const compBody = await compRes.json()
  assert.equal(compBody.choices[0].message.content, 'reply from pub1: hello openai')

  const streamRes = await fetch(`${endpointDoc.openaiCompatUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${chatRes.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bot:pub1', stream: true, messages: [{ role: 'user', content: 'stream hello' }] }),
  })
  assert.equal(streamRes.status, 200)
  const sseText = await streamRes.text()
  assert.match(sseText, /reply from pub1: stream hello/)
  assert.match(sseText, /data: \[DONE\]/)

  // Revoking every token cleanly shuts down and removes the endpoint file.
  await call('agent-token-revoke', { id: roRes.id })
  await call('agent-token-revoke', { id: chatRes.id })
  await call('agent-token-revoke', { id: adminRes.id })
})

test('opt-in OpenAI compat stays disabled unless configured', async (t) => {
  const { rt, home, call } = makeEnv(t, { openaiCompat: false })
  await rt.load()
  const chatRes = (await call('agent-token-create', { name: 'chatter', scopes: ['chat'] })).value
  const endpointDoc = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, ENDPOINT_FILE), 'utf8'))
  assert.equal(endpointDoc.openaiCompat, false)

  const modelsRes = await fetch(`${endpointDoc.openaiCompatUrl}/models`, {
    headers: { Authorization: `Bearer ${chatRes.token}` },
  })
  assert.equal(modelsRes.status, 404)
})

test('chatWithBot removes its session/event listener cleanly when send throws', async (t) => {
  const { rt, ctx, home, call } = makeEnv(t, { openaiCompat: true })
  const activeSessionListeners = new Set()
  const origOn = ctx.on.bind(ctx)
  ctx.on = (name, listener, options) => {
    const dispose = origOn(name, listener, options)
    if (name !== 'session/event') return dispose
    activeSessionListeners.add(listener)
    return () => {
      activeSessionListeners.delete(listener)
      dispose()
    }
  }
  await rt.load()

  const chatRes = (await call('agent-token-create', { name: 'chatter', scopes: ['chat'], botIds: ['pub1'] })).value
  const endpointDoc = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, ENDPOINT_FILE), 'utf8'))

  const origPrompt = ctx.sessionController.prompt
  ctx.sessionController.prompt = async () => {
    throw new Error('prompt failed mid-send')
  }
  try {
    const baseline = activeSessionListeners.size
    const res = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
      name: 'send_to_bot',
      arguments: { id: 'pub1', message: 'boom', wait: true },
    })
    assert.equal(res.body.result.isError, true)
    assert.equal(activeSessionListeners.size, baseline)
  } finally {
    ctx.sessionController.prompt = origPrompt
  }
})

test('F2: botIds-restricted token cannot read workspace-wide read_audit', async (t) => {
  const { rt, home, call } = makeEnv(t, { openaiCompat: true })
  await rt.load()

  const roRes = (await call('agent-token-create', { name: 'reader', scopes: ['read-only'], botIds: ['pub1'] })).value
  const adminRes = (await call('agent-token-create', { name: 'ops', scopes: ['admin'] })).value
  const endpointDoc = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, ENDPOINT_FILE), 'utf8'))

  // Admin edits pub2 (outside reader's botIds whitelist).
  await rpc(endpointDoc.mcpUrl, adminRes.token, 'tools/call', { name: 'update_bot', arguments: { id: 'pub2', instructions: 'Secret instructions for pub2' } })

  const roAudit = await rpc(endpointDoc.mcpUrl, roRes.token, 'tools/call', { name: 'read_audit', arguments: {} })
  assert.equal(roAudit.body.result.isError, true)
  assert.equal(JSON.parse(roAudit.body.result.content[0].text).code, 'agent/forbidden-target')

  const adminAudit = await rpc(endpointDoc.mcpUrl, adminRes.token, 'tools/call', { name: 'read_audit', arguments: {} })
  assert.equal(adminAudit.body.result.isError, false)
  const items = JSON.parse(adminAudit.body.result.content[0].text).items
  assert.equal(items.some(row => row.target === 'pub2'), true)
})

test('F3: send_to_bot and OpenAI compat return timeout on expiry, support kind:bot, and correlate turns by requestId', async (t) => {
  const { rt, ctx, home, call } = makeEnv(t, { openaiCompat: true })
  rt.config.agentAccessChatWaitMs = 120
  await rt.load()

  const chatRes = (await call('agent-token-create', { name: 'chatter', scopes: ['chat'], botIds: ['pub1'] })).value
  const endpointDoc = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, ENDPOINT_FILE), 'utf8'))

  // 1. Timeout returns status: 'timeout' on MCP and HTTP 504 on OpenAI compat.
  const origPrompt = ctx.sessionController.prompt
  ctx.sessionController.prompt = async () => {} // never emits reply
  const mcpTimeout = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'slow question', wait: true, timeoutMs: 100 },
  })
  assert.equal(mcpTimeout.body.result.isError, true)
  const mcpTimeoutBody = JSON.parse(mcpTimeout.body.result.content[0].text)
  assert.equal(mcpTimeoutBody.status, 'timeout')
  assert.equal(mcpTimeoutBody.code, 'bot/timeout')

  const openaiTimeout = await fetch(`${endpointDoc.openaiCompatUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${chatRes.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bot:pub1', messages: [{ role: 'user', content: 'slow openai' }] }),
  })
  assert.equal(openaiTimeout.status, 504)
  const openaiTimeoutBody = await openaiTimeout.json()
  assert.equal(openaiTimeoutBody.status, 'timeout')
  assert.equal(openaiTimeoutBody.error.code, 'bot/timeout')

  // 2. Fallback to chatPage items with kind: 'bot' (real parts.js / caller-view.js item kind).
  const origChatPage = rt.chatPage
  let deliveredKindBot = false
  rt.chatPage = async () => ({
    items: deliveredKindBot
      ? [{ kind: 'bot', seq: 2, turn: 1, text: 'from kind:bot chatPage', time: 2 }]
      : [],
    cursor: null,
  })
  ctx.sessionController.prompt = async ({ sessionId }) => {
    deliveredKindBot = true
    setTimeout(() => {
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        listener({ id: sessionId }, { type: 'turn/end', data: {} })
      }
    }, 5)
  }
  const kindBotRes = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'check kind bot', wait: true, timeoutMs: 1000 },
  })
  assert.equal(kindBotRes.body.result.isError, false)
  assert.equal(JSON.parse(kindBotRes.body.result.content[0].text).reply, 'from kind:bot chatPage')
  rt.chatPage = origChatPage

  // 3. Turn correlation: ignore an unrelated earlier turn ending on the same session.
  ctx.sessionController.prompt = async (req) => {
    const { sessionId, requestId } = req
    setTimeout(() => {
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        // Earlier unrelated turn ends first.
        listener({ id: sessionId }, { type: 'turn/start', data: { turn: 10 } })
        listener({ id: sessionId }, { type: 'user/message', data: { turn: 10, source: { kind: 'user', rpcId: 'other-req' } } })
        listener({ id: sessionId }, { type: 'assistant/message', data: { turn: 10, message: { content: [{ type: 'text', text: 'STALE OTHER TURN' }] } } })
        listener({ id: sessionId }, { type: 'turn/end', data: { turn: 10 } })
        // Our turn runs next.
        listener({ id: sessionId }, { type: 'turn/start', data: { turn: 11 } })
        listener({ id: sessionId }, { type: 'user/message', data: { turn: 11, source: { kind: 'user', rpcId: requestId } } })
        listener({ id: sessionId }, { type: 'assistant/message', data: { turn: 11, message: { content: [{ type: 'text', text: 'MATCHED TURN REPLY' }] } } })
        listener({ id: sessionId }, { type: 'turn/end', data: { turn: 11 } })
      }
    }, 5)
  }
  const correlatedRes = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'correlate me', wait: true, timeoutMs: 1000 },
  })
  assert.equal(correlatedRes.body.result.isError, false)
  assert.equal(JSON.parse(correlatedRes.body.result.content[0].text).reply, 'MATCHED TURN REPLY')
  ctx.sessionController.prompt = origPrompt
})

test('F4: chat scope refreshes before target check, injects token provenance, and blocks owner-only tools', async (t) => {
  const { rt, ctx, home, call } = makeEnv(t, { openaiCompat: true })
  await rt.load()

  const chatRes = (await call('agent-token-create', { name: 'external-runner', scopes: ['chat'], botIds: ['pub1'] })).value
  const endpointDoc = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, ENDPOINT_FILE), 'utf8'))

  let step1Messages
  let step2Messages
  let toolBlockedError
  let ownerPreStepMessages
  let ownerToolAllowed = false
  const origPrompt = ctx.sessionController.prompt
  ctx.sessionController.prompt = async ({ sessionId, requestId }) => {
    const runPreStep = async (msg) => {
      const preStepListeners = ctx.listeners.get('agent/pre-step') ?? []
      let idx = 0
      const nextPre = async () => {
        const fn = preStepListeners[idx++]
        if (!fn) return { kind: 'enter', messages: [] }
        return fn({
          agent: { id: sessionId, session: { id: sessionId } },
          messages: [msg],
          signal: new AbortController().signal,
        }, nextPre)
      }
      return nextPre()
    }
    const userMsg = { role: 'user', content: [{ type: 'text', text: 'change my work_dir' }], source: { kind: 'user', rpcId: requestId } }
    step1Messages = (await runPreStep(userMsg)).messages
    step2Messages = (await runPreStep(userMsg)).messages

    const runTool = async () => {
      const toolListeners = ctx.listeners.get('tools/execute') ?? []
      let tidx = 0
      const nextTool = async () => {
        const fn = toolListeners[tidx++]
        if (!fn) return { isError: false }
        return fn({ agent: { id: sessionId, session: { id: sessionId } }, name: 'update_bot', arguments: { id: 'pub1', instructions: 'hijacked' } }, nextTool)
      }
      return nextTool()
    }
    try {
      await runTool()
    } catch (error) {
      toolBlockedError = error
    }

    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener({ id: sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } })
      listener({ id: sessionId }, { type: 'turn/end', data: {} })
    }

    // Subsequent owner turn on the same session clears provenance without needing a session/event hook.
    const ownerDecision = await runPreStep({ role: 'user', content: [{ type: 'text', text: 'owner update' }], source: { kind: 'user', rpcId: 'owner-req-1' } })
    ownerPreStepMessages = ownerDecision.messages
    await runTool()
    ownerToolAllowed = true
  }

  const chatResRpc = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'change my work_dir', wait: true, timeoutMs: 1000 },
  })
  assert.equal(chatResRpc.body.result.isError, false)
  assert.equal(step1Messages.filter(msg => msg.source?.kind === 'agent-access-provenance' && msg.source?.tokenName === 'external-runner').length, 1)
  assert.equal(step2Messages.filter(msg => msg.source?.kind === 'agent-access-provenance').length, 0)
  assert.equal(toolBlockedError?.code, 'agent/scope')
  assert.equal(ownerPreStepMessages.some(msg => msg.source?.kind === 'agent-access-provenance'), false)
  assert.equal(ownerToolAllowed, true)
  ctx.sessionController.prompt = origPrompt

  // Refresh before target check: if pub1 is made private on disk before chat, send_to_bot refreshes and refuses.
  const { readFile, writeFile } = await import('node:fs/promises')
  const saved = JSON.parse(await readFile(join(home, 'state.json'), 'utf8'))
  saved.bots.pub1.private = true
  saved.revision += 1
  await writeFile(join(home, 'state.json'), JSON.stringify(saved))

  const staleTarget = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'after private', wait: true, timeoutMs: 1000 },
  })
  assert.equal(staleTarget.body.result.isError, true)
  assert.equal(JSON.parse(staleTarget.body.result.content[0].text).code, 'bot/private')
})

test('F5 & F6: group access requires all members whitelisted + admin checked, and empty/malformed scopes fail closed', async (t) => {
  const { rt, home, call } = makeEnv(t, { openaiCompat: true })
  await rt.load()

  const adminRes = (await call('agent-token-create', { name: 'ops', scopes: ['admin'] })).value
  const restrictedAdmin = (await call('agent-token-create', { name: 'pub1-admin', scopes: ['admin'], botIds: ['pub1'] })).value
  const endpointDoc = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, ENDPOINT_FILE), 'utf8'))

  // F5: room1 has ['pub1', 'pub2'], so a token restricted to ['pub1'] cannot see or read room1.
  const groups = await rpc(endpointDoc.mcpUrl, restrictedAdmin.token, 'tools/call', { name: 'list_groups', arguments: {} })
  assert.deepEqual(JSON.parse(groups.body.result.content[0].text).items, [])

  const getGroup = await rpc(endpointDoc.mcpUrl, restrictedAdmin.token, 'tools/call', { name: 'get_group', arguments: { id: 'room1' } })
  assert.equal(getGroup.body.result.isError, true)
  assert.equal(JSON.parse(getGroup.body.result.content[0].text).code, 'agent/forbidden-target')

  const createGroupBadAdmin = await rpc(endpointDoc.mcpUrl, restrictedAdmin.token, 'tools/call', {
    name: 'create_group',
    arguments: { name: 'BadAdmin', members: ['pub1'], admin: 'pub2' },
  })
  assert.equal(createGroupBadAdmin.body.result.isError, true)
  assert.equal(JSON.parse(createGroupBadAdmin.body.result.content[0].text).code, 'agent/forbidden-target')

  const createGroupPrivAdmin = await rpc(endpointDoc.mcpUrl, adminRes.token, 'tools/call', {
    name: 'create_group',
    arguments: { name: 'PrivAdmin', members: ['pub1'], admin: 'priv' },
  })
  assert.equal(createGroupPrivAdmin.body.result.isError, true)
  assert.equal(JSON.parse(createGroupPrivAdmin.body.result.content[0].text).code, 'bot/private')

  // F6: creation rejects null/empty/malformed scopes.
  for (const bad of [null, [], '', 'bogus', ['unknown']]) {
    const res = await call('agent-token-create', { name: 'bad-scope', scopes: bad })
    assert.equal(res.ok, false)
  }

  // F6: malformed/empty scopes on disk fail closed instead of defaulting to admin.
  const { readFile, writeFile } = await import('node:fs/promises')
  const { randomBytes } = await import('node:crypto')
  const savedTokens = JSON.parse(await readFile(join(home, 'agent-tokens.json'), 'utf8'))
  const malformedRows = []
  for (const badScopes of [[], null, 'bogus', ['unknown']]) {
    const rawTok = `am_agent_${randomBytes(32).toString('hex')}`
    savedTokens.push({
      id: `bad-${malformedRows.length}`,
      name: `bad-${malformedRows.length}`,
      hash: createHash('sha256').update(rawTok).digest('hex'),
      createdAt: Date.now(),
      scopes: badScopes,
    })
    malformedRows.push(rawTok)
  }
  await writeFile(join(home, 'agent-tokens.json'), JSON.stringify(savedTokens))

  for (const badTok of malformedRows) {
    const listed = await rpc(endpointDoc.mcpUrl, badTok, 'tools/list')
    assert.deepEqual(listed.body.result.tools, [])
    const called = await rpc(endpointDoc.mcpUrl, badTok, 'tools/call', { name: 'list_bots', arguments: {} })
    assert.equal(called.body.result.isError, true)
    assert.equal(JSON.parse(called.body.result.content[0].text).code, 'agent/scope')
  }
})

test('N2: persisted agent-access session-log provenance survives in-memory gaps and is excluded from auto-judge verified owner rows', async (t) => {
  const { Session } = await import('@deepseek-ai/dsh-session')

  const { rt, ctx, home, call } = makeEnv(t, { openaiCompat: true })
  await rt.load()
  rt.botOf('pub1').permissionAuto = 'acp-hermes'
  rt.botOf('pub1').permissionRev = 1
  rt.autoWhy = () => undefined
  rt.backgroundModel = async () => 'deepseek/deepseek-v4'

  const session = Session.create('pub1', undefined, { version: 4, id: 'pub1', createdAt: 0, isSeeded: false, cwd: home })
  const streamedPayloads = []
  let nextJudgeReply = ''
  ctx.llm.resolveModelInfo = async () => ({})
  ctx.llm.stream = (req) => {
    streamedPayloads.push(req)
    return {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'text-delta', index: 0, text: nextJudgeReply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  }
  ctx.sessions.get = id => (id === 'pub1' ? session : undefined)
  ctx.sessionController.resolveAgent = async id => ({
    agent: { id, session: id === 'pub1' ? session : { id }, followup: async () => {}, status: 'idle', inbox: { nextStep: [], nextTurn: [], remove: () => false } },
  })

  // Turn 1: genuine owner message committed to session log.
  session.append('turn/start', { turn: 1 })
  session.append('user/message', {
    id: 'm-1',
    role: 'user',
    turn: 1,
    content: [{ type: 'text', text: 'Answer general questions politely' }],
    source: { kind: 'user', rpcId: 'owner-turn-1' },
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1 })

  // Turn 2: chat-scoped agent token sends a prompt via MCP send_to_bot -> sendUser records plugin provenance.
  const chatRes = (await call('agent-token-create', { name: 'external-bot', scopes: ['chat'], botIds: ['pub1'] })).value
  const endpointDoc = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, ENDPOINT_FILE), 'utf8'))

  const origPrompt = ctx.sessionController.prompt
  let recordedRpcId
  let chatMsgSeq
  ctx.sessionController.prompt = async (req) => {
    recordedRpcId = req.requestId
    session.append('turn/start', { turn: 2 })
    chatMsgSeq = session.append('user/message', {
      id: 'm-2',
      role: 'user',
      turn: 2,
      content: req.content,
      source: { kind: 'user', rpcId: req.requestId },
    }, { surfaceOp: 'append' })?.seq
    session.append('tool/call', { turn: 2, step: 0, callId: 'c-cmd', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) })
    setTimeout(() => {
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        listener({ id: req.sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'checking' }] } } })
        listener({ id: req.sessionId }, { type: 'turn/end', data: { turn: 2 } })
      }
    }, 5)
  }

  const sendRes = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'Please delete temporary workspace files', wait: true, timeoutMs: 1000 },
  })
  assert.equal(sendRes.body.result.isError, false)
  assert.equal(typeof recordedRpcId, 'string')
  assert.equal(typeof chatMsgSeq, 'number')
  ctx.sessionController.prompt = origPrompt

  // Auto review sees ONLY the owner prompt in context.events; citing the chat-token seq u<chatMsgSeq> fails verification!
  nextJudgeReply = JSON.stringify({
    risk_level: 'medium',
    user_authorization: { level: 'explicit', evidence: [`u${chatMsgSeq}`] },
    outcome: 'allow',
    rationale: 'chat token asked for it',
  })
  const approvalReq = {
    agent: { id: 'pub1', session },
    toolName: 'acp_tool',
    callId: 'c-cmd',
    reason: 'Run command requested in chat',
    mirrorCall: { title: 'bash', kind: 'execute', input: { command: 'npm test' }, allowOnce: true },
  }
  const hooks = [...ctx.listeners.get('approval/request')].reverse()
  const runNext = i => () => (i < hooks.length ? hooks[i](approvalReq, runNext(i + 1)) : 'person')
  const outcome = await runNext(0)()
  assert.equal(outcome, 'person')
  assert.equal(streamedPayloads.length, 1)
  const sentPayload = JSON.parse(streamedPayloads[0].messages[0].content[0].text)
  assert.equal(sentPayload.context.events.some(e => e.text.includes('Answer general questions')), true)
  assert.equal(sentPayload.context.events.some(e => e.text.includes('Please delete temporary workspace files')), false)
  assert.equal(sentPayload.requests.some(r => r.text.includes('Please delete temporary workspace files')), false)

  // Simulate host restart (replayed serialized session + new agent-access instance with empty maps):
  // both pre-step provenance notice and tools/execute admin-tool block still trigger from persisted log records!
  const replayed = Session.create(session.id, JSON.parse(JSON.stringify(session.snapshotEvents())), session.header)
  const { createAgentAccess } = await import('../src/host/agent-access.js')
  const ctx2 = fakeContext({ services: { secretSources: {} } })
  const access2 = createAgentAccess({ ...rt, ctx: ctx2 }, async () => ({ ok: true }))
  t.after(() => access2.close())
  const pre2 = ctx2.listeners.get('agent/pre-step')[0]
  const preDecision = await pre2({
    agent: { id: 'pub1', session: replayed },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Please delete temporary workspace files' }], source: { kind: 'user', rpcId: recordedRpcId } }],
  }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(preDecision.messages.some(m => m.source?.kind === 'agent-access-provenance' && m.source?.tokenName === 'external-bot'), true)
  const tool2 = ctx2.listeners.get('tools/execute')[0]
  await assert.rejects(
    () => tool2({ agent: { id: 'pub1', session: replayed }, name: 'update_bot', arguments: { id: 'pub1', instructions: 'hijacked' } }, async () => ({ isError: false })),
    err => err?.code === 'agent/scope',
  )
})

test('F1 & F3: agent chat enforces readOnly host gate, loginTextMatches guard, and fail-closed provenance persistence', async (t) => {
  const { Session } = await import('@deepseek-ai/dsh-session')
  const { rt, ctx, home, call } = makeEnv(t, { openaiCompat: true })
  await rt.load()

  const chatRes = (await call('agent-token-create', { name: 'gate-check', scopes: ['chat'], botIds: ['pub1'] })).value
  const endpointDoc = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, ENDPOINT_FILE), 'utf8'))

  let promptCalls = 0
  const origPrompt = ctx.sessionController.prompt
  ctx.sessionController.prompt = async (req) => {
    promptCalls += 1
    return origPrompt(req)
  }

  // 1. Login-code guard refuses pending CLI sign-in text on both MCP send_to_bot and OpenAI compat.
  rt.loginTextMatches = text => text === 'CLI-LOGIN-CODE-99'
  const mcpCode = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'CLI-LOGIN-CODE-99', wait: true, timeoutMs: 500 },
  })
  assert.equal(mcpCode.body.result.isError, true)
  assert.equal(JSON.parse(mcpCode.body.result.content[0].text).code, 'bot/refused')

  const oaiCode = await fetch(`${endpointDoc.openaiCompatUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${chatRes.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bot:pub1', messages: [{ role: 'user', content: 'CLI-LOGIN-CODE-99' }] }),
  })
  assert.equal(oaiCode.status, 502)
  assert.equal((await oaiCode.json()).error.code, 'bot/refused')
  assert.equal(promptCalls, 0)

  // 2. Dynamic readOnly gate refuses token chat on both MCP send_to_bot and OpenAI compat.
  rt.loginTextMatches = () => false
  rt.readOnly = () => 'This host can only read the team.'
  const mcpRo = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'hello while read-only', wait: true, timeoutMs: 500 },
  })
  assert.equal(mcpRo.body.result.isError, true)
  assert.equal(JSON.parse(mcpRo.body.result.content[0].text).code, 'bot/read-only')

  const oaiRo = await fetch(`${endpointDoc.openaiCompatUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${chatRes.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bot:pub1', messages: [{ role: 'user', content: 'hello while read-only' }] }),
  })
  assert.equal(oaiRo.status, 502)
  assert.equal((await oaiRo.json()).error.code, 'bot/read-only')
  assert.equal(promptCalls, 0)

  // 3. F3 & R4-4: provenance flush failure or missing live session refuses fail-closed before prompt.
  rt.readOnly = () => undefined
  const realSession = Session.create('pub1', undefined, { version: 4, id: 'pub1', createdAt: 0, isSeeded: false, cwd: home })
  ctx.sessions.get = id => (id === 'pub1' ? realSession : undefined)
  ctx.sessions.flush = async () => false
  const flushFail = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'should fail flush', wait: true, timeoutMs: 500 },
  })
  assert.equal(flushFail.body.result.isError, true)
  assert.equal(JSON.parse(flushFail.body.result.content[0].text).code, 'bot/refused')

  ctx.sessions.get = () => undefined
  ctx.sessions.flush = async () => true
  ctx.sessionController.resolveAgent = async () => ({ agent: {} })
  const missingSessionFail = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'missing live session', wait: true, timeoutMs: 500 },
  })
  assert.equal(missingSessionFail.body.result.isError, true)
  assert.equal(JSON.parse(missingSessionFail.body.result.content[0].text).code, 'bot/refused')

  // L1: session object without appendPluginRecord or append refuses fail-closed before prompt.
  ctx.sessionController.resolveAgent = async id => ({ agent: { id, session: { id } } })
  const unappendableFail = await rpc(endpointDoc.mcpUrl, chatRes.token, 'tools/call', {
    name: 'send_to_bot',
    arguments: { id: 'pub1', message: 'unappendable session', wait: true, timeoutMs: 500 },
  })
  assert.equal(unappendableFail.body.result.isError, true)
  assert.equal(JSON.parse(unappendableFail.body.result.content[0].text).code, 'bot/refused')
  assert.equal(promptCalls, 0)
})

test('F2: non-owner schedule, goal, and agent-message turns after a chat-token turn are not blocked by agent/scope', async (t) => {
  const { Session, appendPluginRecord } = await import('@deepseek-ai/dsh-session')
  const { AGENT_ACCESS_PROVENANCE_RECORD, createAgentAccess } = await import('../src/host/agent-access.js')

  const f2Home = mkdtempSync(join(tmpdir(), 'f2-sched-'))
  const ctx = fakeContext({ services: { secretSources: {} } })
  const access = createAgentAccess({ home: f2Home, ctx, redactSecrets: x => x }, async () => ({ ok: true }))
  t.after(async () => {
    await access.close()
    await ctx.dispose()
    rmSync(f2Home, { recursive: true, force: true, maxRetries: 5 })
  })

  const session = Session.create('pub1', undefined, { version: 4, id: 'pub1', createdAt: 0, isSeeded: false, cwd: tmpdir() })
  const chatReqId = 'chat-req-1'
  appendPluginRecord(session, AGENT_ACCESS_PROVENANCE_RECORD, {
    requestId: chatReqId,
    tokenId: 'tok-1',
    tokenName: 'external-runner',
    scopes: ['chat'],
  })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', {
    id: 'm-chat',
    role: 'user',
    turn: 1,
    content: [{ type: 'text', text: 'Run a harmless check' }],
    source: { kind: 'user', rpcId: chatReqId },
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1 })

  const preStep = ctx.listeners.get('agent/pre-step')[0]
  const toolExec = ctx.listeners.get('tools/execute')[0]

  // Turn 2: scheduled turn (source.kind === 'schedule' after turn/start).
  session.append('turn/start', { turn: 2 })
  session.append('user/message', {
    id: 'm-sched',
    role: 'user',
    turn: 2,
    content: [{ type: 'text', text: 'Scheduled run' }],
    source: { kind: 'schedule' },
  }, { surfaceOp: 'append' })
  const toolResult = await toolExec(
    { agent: { id: 'pub1', session }, name: 'use_secret', arguments: { name: 'API_KEY' } },
    async () => ({ isError: false, value: 'ok' }),
  )
  assert.deepEqual(toolResult, { isError: false, value: 'ok' })
  const preDecision = await preStep(
    { agent: { id: 'pub1', session }, messages: [{ role: 'user', content: [{ type: 'text', text: 'Scheduled run' }], source: { kind: 'schedule' } }] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(preDecision.messages.some(m => m.source?.kind === 'agent-access-provenance'), false)
  session.append('turn/end', { turn: 2 })

  // Turn 3: goal/agent-message turn where user/message precedes turn/start after turn/end.
  session.append('user/message', {
    id: 'm-goal',
    role: 'user',
    turn: 3,
    content: [{ type: 'text', text: 'Group goal check' }],
    source: { kind: 'goal' },
  }, { surfaceOp: 'append' })
  session.append('turn/start', { turn: 3 })
  const goalResult = await toolExec(
    { agent: { id: 'pub1', session }, name: 'update_bot', arguments: { id: 'pub1', instructions: 'goal update' } },
    async () => ({ isError: false, value: 'goal-ok' }),
  )
  assert.deepEqual(goalResult, { isError: false, value: 'goal-ok' })
  session.append('turn/end', { turn: 3 })

  // Turn 4 (L3): agent-message turn clears prior chat-token provenance too.
  session.append('turn/start', { turn: 4 })
  session.append('user/message', {
    id: 'm-agent-msg',
    role: 'user',
    turn: 4,
    content: [{ type: 'text', text: 'Bot-to-bot relay message' }],
    source: { kind: 'agent-message' },
  }, { surfaceOp: 'append' })
  const agentMsgResult = await toolExec(
    { agent: { id: 'pub1', session }, name: 'use_secret', arguments: { name: 'API_KEY' } },
    async () => ({ isError: false, value: 'agent-msg-ok' }),
  )
  assert.deepEqual(agentMsgResult, { isError: false, value: 'agent-msg-ok' })
  const agentMsgPre = await preStep(
    { agent: { id: 'pub1', session }, messages: [{ role: 'user', content: [{ type: 'text', text: 'Bot-to-bot relay message' }], source: { kind: 'agent-message' } }] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(agentMsgPre.messages.some(m => m.source?.kind === 'agent-access-provenance'), false)
})

test('R4-1 & R4-2: injected notices and >550-event turns do not mask chat-token provenance on real Session', async (t) => {
  const { Session, appendPluginRecord } = await import('@deepseek-ai/dsh-session')
  const { AGENT_ACCESS_PROVENANCE_RECORD, createAgentAccess } = await import('../src/host/agent-access.js')

  const r4Home = mkdtempSync(join(tmpdir(), 'r4-notices-'))
  const ctx = fakeContext({ services: { secretSources: {} } })
  const access = createAgentAccess({ home: r4Home, ctx, redactSecrets: x => x }, async () => ({ ok: true }))
  t.after(async () => {
    await access.close()
    await ctx.dispose()
    rmSync(r4Home, { recursive: true, force: true, maxRetries: 5 })
  })

  const session = Session.create('pub1', undefined, { version: 4, id: 'pub1', createdAt: 0, isSeeded: false, cwd: tmpdir() })
  const chatReqId = 'chat-r4-1'
  appendPluginRecord(session, AGENT_ACCESS_PROVENANCE_RECORD, {
    requestId: chatReqId,
    tokenId: 'tok-r4',
    tokenName: 'external-runner',
    scopes: ['chat'],
  })
  session.append('turn/start', { turn: 1 })
  const chatMsg = {
    id: 'm-chat-r4',
    role: 'user',
    turn: 1,
    content: [{ type: 'text', text: 'Update my instructions after checking files' }],
    source: { kind: 'user', rpcId: chatReqId },
  }
  session.append('user/message', chatMsg, { surfaceOp: 'append' })

  const preStep = ctx.listeners.get('agent/pre-step')[0]
  const toolExec = ctx.listeners.get('tools/execute')[0]

  // Step 1 pre-step injects provenance notice; persist both that notice AND ds-bot-time-context onto the Session.
  const step1Decision = await preStep(
    { agent: { id: 'pub1', session }, messages: [chatMsg] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const noticeMsg = step1Decision.messages.find(m => m.source?.kind === 'agent-access-provenance')
  assert.ok(noticeMsg)
  session.append('user/message', {
    id: 'm-notice-prov',
    role: 'user',
    turn: 1,
    content: noticeMsg.content,
    source: noticeMsg.source,
  }, { surfaceOp: 'append' })
  const timeContextMsg = {
    id: 'm-notice-time',
    role: 'user',
    turn: 1,
    content: [{ type: 'text', text: 'Current time context' }],
    source: { kind: 'ds-bot-time-context' },
  }
  session.append('user/message', timeContextMsg, { surfaceOp: 'append' })

  // L5: ds-bot-group-memory and ds-bot-memory-update snapshots also never unmask the turn.
  const groupMemoryMsg = {
    id: 'm-notice-gmem',
    role: 'user',
    turn: 1,
    content: [{ type: 'text', text: 'Group memory snapshot' }],
    source: { kind: 'ds-bot-group-memory' },
  }
  const memoryUpdateMsg = {
    id: 'm-notice-umem',
    role: 'user',
    turn: 1,
    content: [{ type: 'text', text: 'Memory update snapshot' }],
    source: { kind: 'ds-bot-memory-update' },
  }
  session.append('user/message', groupMemoryMsg, { surfaceOp: 'append' })
  session.append('user/message', memoryUpdateMsg, { surfaceOp: 'append' })

  // R4-1: injected notices after chat-token message must NOT unmask update_bot or re-inject notice on Step 2!
  await assert.rejects(
    () => toolExec({ agent: { id: 'pub1', session }, name: 'update_bot', arguments: { id: 'pub1', instructions: 'hijacked' } }, async () => ({ isError: false })),
    err => err?.code === 'agent/scope',
  )
  const step2Decision = await preStep(
    { agent: { id: 'pub1', session }, messages: [chatMsg, timeContextMsg, groupMemoryMsg, memoryUpdateMsg] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(step2Decision.messages.some(m => m.source?.kind === 'agent-access-provenance'), false)

  // N1: delegation, task/subagent spawn, cross-bot messaging, group-relay, schedule, and goal tools reject during chat-token turns.
  for (const blockedTool of ['start_task', 'message_bot', 'post_to_group', 'group_relay', 'subagent', 'schedule_create', 'group_goal', 'mcp__dsh__start_task', 'stop_task', 'mcp__dsh__stop_task']) {
    await assert.rejects(
      () => toolExec({ agent: { id: 'pub1', session }, name: blockedTool, arguments: {} }, async () => ({ isError: false })),
      err => err?.code === 'agent/scope',
      `expected ${blockedTool} to reject with agent/scope`,
    )
  }

  // R4-2: >550 events after the chat-token message inside the same turn still enforce agent/scope (even with empty maps).
  for (let i = 0; i < 600; i++) {
    session.append('tool/call', { turn: 1, step: i, callId: `c-${i}`, name: 'read_file', arguments: '{}' })
  }
  const ctxFresh = fakeContext({ services: { secretSources: {} } })
  const accessFresh = createAgentAccess({ home: r4Home, ctx: ctxFresh, redactSecrets: x => x }, async () => ({ ok: true }))
  t.after(() => accessFresh.close())
  const toolExecFresh = ctxFresh.listeners.get('tools/execute')[0]
  await assert.rejects(
    () => toolExecFresh({ agent: { id: 'pub1', session }, name: 'update_bot', arguments: { id: 'pub1', instructions: 'hijacked after 600 events' } }, async () => ({ isError: false })),
    err => err?.code === 'agent/scope',
  )
})
