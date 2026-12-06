// Phase 1 tests: in-band loopback SSE MCP, 13.5 KiB progressive disclosure, DNS-rebinding guard,
// declarative NATIVE_ACP_CLIS + custom ACP, first-class agy, and Windows shimLaunch/discovery.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { Session } from '@deepseek-ai/dsh-session'
import { apply } from '../index.js'
import {
  AgentRun, applyReplyConfig, mergeConfigOptions, mergeModelEvidence, parseModelListing, serversFor,
} from '../src/host/acp.js'
import { AcpAdapter, CALL_BATCH_WINDOW_MS } from '../src/host/adapter.js'
import {
  AGENTS, NATIVE_ACP_CLIS, customAcpRoute, nativeAcpAgentSpec, validateCustomAcp,
} from '../src/host/agents.js'
import { Backchannel, KEEPALIVE_MS } from '../src/host/backchannel.js'
import {
  discoveredSearchState, launchCommand, refreshSearchDirs, resetDiscoveredSearchStateForTests,
  searchDirs, shimLaunch, windowsBundledClis, withProbeEnv,
} from '../src/host/discover.js'
import {
  DEFAULT_SCHEMA_BUDGET, META_CALL_TOOL, META_LIST_TOOLS, flattenSchema,
  handleMetaListTools, isLoopbackHostHeader, isLoopbackOrigin, packMcpTools, resolveMetaCallTool,
} from '../src/host/mcp-schema.js'
import { QuotaProbes, probeAntigravityQuota } from '../src/host/quota.js'
import { HISTORY_TOOL_NAME } from '../src/host/names.js'
import { TOOL_NAME } from '../src/host/tool.js'

const FAKE = join(import.meta.dirname, '..', 'dev', 'fake-agent.mjs')

function textIn(chunks) {
  return chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
}

function createPhase1Host(t, {
  provider = 'acp-claude',
  specPatch = {},
  toolsList = [
    { name: 'bash', description: 'Run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
    { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  ],
  sandbox = 'workspace-write',
  declaredTools,
  onExecute,
  onApproval,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-phase1-'))
  const session = Session.create('phase1-s1', undefined, { version: 4, id: 'phase1-s1', createdAt: 0, isSeeded: false, cwd: dir })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 0 })
  const agent = { session, ctx: { tools: { register: () => () => {} } } }
  const executed = []
  const asked = []
  const listeners = new Map()
  const on = (event, fn, { prepend = false } = {}) => {
    const list = listeners.get(event) ?? []
    listeners.set(event, list)
    if (prepend) list.unshift(fn)
    else list.push(fn)
    return () => {
      const idx = list.indexOf(fn)
      if (idx !== -1) list.splice(idx, 1)
    }
  }
  const emit = (event, ...args) => {
    for (const fn of Array.from(listeners.get(event) ?? [])) fn(...args)
  }
  const waterfall = (event, arg, terminal) => {
    const list = [...(listeners.get(event) ?? [])]
    const step = i => (i < list.length ? list[i](arg, () => step(i + 1)) : terminal())
    return step(0)
  }
  const ctx = {
    agents: { get: id => (id === session.id ? agent : undefined), turnBoundaryOf: () => ({ lastTurn: 1 }) },
    sessions: { get: id => (id === session.id ? session : undefined) },
    on,
    emit,
    waterfall,
    get: (name) => {
      if (name === 'tools') {
        return {
          definitions: () => toolsList,
          executable: toolName => toolsList.find(tool => tool.name === toolName),
          execute: async ({ calls }) => {
            executed.push(...calls.map(c => c.name))
            if (onExecute) return onExecute(calls, ctx)
            return {
              results: calls.map(call => ({
                callId: call.id,
                result: { content: [{ type: 'text', text: `ran ${call.name}` }], isError: false },
              })),
            }
          },
        }
      }
      if (name === 'approval') {
        return {
          effectivePolicy: () => (sandbox === 'danger-full-access' ? 'never' : 'ask'),
          request: async req => waterfall('approval/request', req, async () => {
            asked.push(req)
            return onApproval ? onApproval(req) : 'allowed-once'
          }),
        }
      }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: sandbox }) }
      if (name === 'agentPresets') return { presetForSession: () => 'standard' }
      return undefined
    },
    logger: { warn: () => {}, info: () => {} },
  }

  const base = AGENTS[provider] ?? {}
  const catalog = {
    models: async () => [{ id: 'default', name: 'Phase1 Agent' }],
    model: async () => undefined,
    ownEffort: () => undefined,
    dispose() {},
  }
  const spec = {
    name: base.name ?? 'Phase1 Agent',
    ...(base.modeFor ? { modeFor: base.modeFor } : {}),
    ...(base.refresh ? { refresh: base.refresh } : {}),
    ...(base.mcpSchemaBudget !== undefined ? { mcpSchemaBudget: base.mcpSchemaBudget } : {}),
    ...(base.disableBuiltInTools === true ? { disableBuiltInTools: true } : {}),
    catalog,
    installed: () => true,
    spawn: () => ({
      command: process.execPath,
      args: [FAKE],
      env: {
        FAKE_ACP_MODES: 'default,acceptEdits,bypassPermissions,read-only,workspace-write,agent,agent-full-access',
        ...specPatch.env,
      },
    }),
    ...specPatch,
  }
  const backchannel = new Backchannel({ ctx })
  const adapter = new AcpAdapter(ctx, new Map([[provider, spec]]), {
    dshTools: () => true,
    backchannel,
  })
  t.after(() => {
    adapter.dispose()
    backchannel.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  async function runTurn(promptText) {
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: promptText }] }]
    const allChunks = []
    for (let stepIdx = 0; stepIdx < 6; stepIdx += 1) {
      const chunks = []
      const req = markAgentLoopRequest({
        provider,
        model: 'default',
        sessionId: session.id,
        messages,
        ...(declaredTools === undefined ? {} : { tools: declaredTools }),
      })
      for await (const chunk of adapter.stream(req)) chunks.push(chunk)
      allChunks.push(...chunks)
      const content = chunks.filter(c => c.type === 'block-end').map(c => c.block)
      messages.push({ role: 'assistant', source: { kind: 'model', provider, model: 'default' }, content })
      const calls = content.filter(b => b.type === 'tool-call')
      if (calls.length === 0) break
      const toolResults = await Promise.all(calls.map(async call => {
        if (call.name === 'run_code') {
          const parsed = JSON.parse(call.arguments)
          assert.equal(typeof parsed.description, 'string')
          assert.ok(parsed.description.trim().length > 0)
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
          let res
          const toolsProxy = new Proxy({}, {
            get: (_target, toolName) => async (toolArgs) => {
              const exec = await ctx.get('tools').execute({
                calls: [{ id: call.id, name: String(toolName), arguments: JSON.stringify(toolArgs ?? {}) }],
                agent,
                signal: new AbortController().signal,
              })
              res = exec.results[0].result
              return res
            },
          })
          await new AsyncFunction('tools', parsed.code)(toolsProxy)
          return { role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: res.content, isError: res.isError === true }
        }
        const exec = await ctx.get('tools').execute({ calls: [{ id: call.id, name: call.name, arguments: call.arguments }], agent, signal: new AbortController().signal })
        const res = exec.results[0].result
        return { role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: res.content, isError: res.isError === true }
      }))
      messages.push(...toolResults)
    }
    return allChunks
  }

  return { dir, session, agent, ctx, backchannel, adapter, executed, asked, runTurn }
}

test('Host/Origin DNS-rebinding guard rejects evil hosts and origins BEFORE Bearer auth', async t => {
  const session = Session.create('guard-s1')
  const backchannel = new Backchannel({ ctx: {} })
  t.after(() => backchannel.dispose())
  await backchannel.listen()
  const record = backchannel.mint({ sessionId: session.id, agent: { session } })

  assert.equal(isLoopbackHostHeader(`127.0.0.1:${backchannel.port}`, backchannel.port), true)
  assert.equal(isLoopbackHostHeader(`[::1]:${backchannel.port}`, backchannel.port), true)
  assert.equal(isLoopbackHostHeader('evil.example', backchannel.port), false)
  assert.equal(isLoopbackHostHeader('127.0.0.1:9999', backchannel.port), false)
  assert.equal(isLoopbackHostHeader('localhost@evil.example', backchannel.port), false)
  assert.equal(isLoopbackOrigin(undefined), true)
  assert.equal(isLoopbackOrigin('http://127.0.0.1:1234'), true)
  assert.equal(isLoopbackOrigin('http://localhost'), true)
  assert.equal(isLoopbackOrigin('https://evil.example'), false)
  assert.equal(isLoopbackOrigin('null'), false)

  // With wrong Host header & wrong Bearer token: must return 403 (NOT 401!) proving check is pre-auth.
  const evilHostRes = await new Promise((resolve, reject) => {
    const clientReq = httpRequest({
      host: '127.0.0.1',
      port: backchannel.port,
      path: '/mcp',
      method: 'POST',
      headers: {
        host: 'evil.example:80',
        authorization: 'Bearer totally-wrong',
        'content-type': 'application/json',
      },
    }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    clientReq.on('error', reject)
    clientReq.end('{}')
  })
  assert.equal(evilHostRes, 403)

  // Missing or empty Host header on raw TCP /mcp request must return 403 before Bearer auth.
  assert.equal(isLoopbackHostHeader('', backchannel.port), false)
  assert.equal(isLoopbackHostHeader(undefined, backchannel.port), false)
  for (const rawReq of [
    'POST /mcp HTTP/1.0\r\nAuthorization: Bearer totally-wrong\r\nContent-Length: 2\r\n\r\n{}',
    'POST /mcp HTTP/1.1\r\nHost: \r\nAuthorization: Bearer totally-wrong\r\nContent-Length: 2\r\n\r\n{}',
  ]) {
    const statusLine = await new Promise((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: backchannel.port }, () => sock.write(rawReq))
      let data = ''
      sock.setEncoding('utf8')
      sock.on('data', chunk => {
        data += chunk
        if (data.includes('\r\n')) sock.end()
      })
      sock.on('end', () => resolve(data.split('\r\n')[0]))
      sock.on('error', reject)
    })
    assert.match(statusLine, /^HTTP\/1\.[01] 403\b/)
  }

  const evilOriginRes = await fetch(backchannel.mcpUrlFor(record), {
    method: 'POST',
    headers: {
      origin: 'https://attacker.invalid',
      authorization: 'Bearer wrong-too',
      'content-type': 'application/json',
    },
    body: '{}',
  })
  assert.equal(evilOriginRes.status, 403)

  const validReq = await fetch(backchannel.mcpUrlFor(record), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${record.credential}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(validReq.status, 200)
})

test('flattenSchema & packMcpTools enforce 13.5 KiB progressive disclosure budget', async t => {
  assert.equal(DEFAULT_SCHEMA_BUDGET, 13_500)

  const flat = flattenSchema({
    $defs: {
      Target: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
        default: 'main',
      },
    },
    type: 'object',
    properties: {
      mode: { const: 'fast' },
      target: { $ref: '#/$defs/Target' },
      flag: { type: ['boolean', 'null'] },
    },
    required: ['mode'],
  })
  assert.equal(flat.$defs, undefined)
  assert.deepEqual(flat.properties.mode, { type: 'string', enum: ['fast'] })
  assert.equal(flat.properties.target.type, 'string')
  assert.equal(flat.properties.target.default, 'main')
  assert.equal(flat.properties.flag.type, 'boolean')

  // Large toolset exceeding 13.5 KiB collapses to core + dsh_list_tools / dsh_call_tool
  const tools = [
    { name: 'bash', description: 'Run bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
    ...Array.from({ length: 40 }, (_, i) => ({
      name: `custom_tool_${i}`,
      description: `Tool ${i} `.repeat(30),
      parameters: { type: 'object', properties: { input: { type: 'string', description: 'Payload '.repeat(20) } } },
    })),
  ]
  const packed = packMcpTools(tools, { schemaBudget: DEFAULT_SCHEMA_BUDGET })
  assert.equal(packed.packed, true)
  const packedNames = packed.tools.map(item => item.name)
  assert.ok(packedNames.includes('bash'))
  assert.ok(packedNames.includes(META_LIST_TOOLS))
  assert.ok(packedNames.includes(META_CALL_TOOL))
  assert.ok(Buffer.byteLength(JSON.stringify(packed.tools), 'utf8') <= DEFAULT_SCHEMA_BUDGET)

  const search = handleMetaListTools(tools, { query: 'custom_tool_12' })
  assert.equal(search.isError, false)
  assert.match(search.text, /custom_tool_12/)

  const detail = handleMetaListTools(tools, { name: 'custom_tool_12' })
  assert.equal(detail.isError, false)
  assert.match(detail.text, /"custom_tool_12"/)

  const deleg = resolveMetaCallTool(tools, { name: 'custom_tool_12', arguments: { input: 'hello' } })
  assert.equal(deleg.isError, false)
  assert.equal(deleg.name, 'custom_tool_12')
  assert.deepEqual(deleg.arguments, { input: 'hello' })

  // End-to-end SSE MCP progressive disclosure over Backchannel /mcp
  const session = Session.create('pack-s1')
  const backchannel = new Backchannel({ ctx: {
    get: name => name === 'tools' ? { definitions: () => tools } : undefined,
  } })
  t.after(() => backchannel.dispose())
  await backchannel.listen()
  const record = backchannel.mint({ sessionId: session.id, agent: { session }, schemaBudget: DEFAULT_SCHEMA_BUDGET })

  const listRes = await fetch(backchannel.mcpUrlFor(record), {
    method: 'POST',
    headers: { authorization: `Bearer ${record.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }).then(r => r.json())
  assert.ok(listRes.result.tools.some(item => item.name === META_LIST_TOOLS))
  assert.ok(listRes.result.tools.some(item => item.name === META_CALL_TOOL))

  // Unconstrained CLIs (no schemaBudget) must receive union/ref JSON schemas untouched.
  const unionTools = [
    {
      name: 'union_tool',
      description: 'Accepts union payloads',
      parameters: {
        $defs: { Item: { type: 'string' } },
        type: 'object',
        properties: {
          choice: { oneOf: [{ type: 'string' }, { type: 'number' }] },
          either: { anyOf: [{ $ref: '#/$defs/Item' }, { type: 'null' }] },
          combo: { allOf: [{ type: 'object', properties: { a: { type: 'string' } } }] },
        },
        required: ['choice'],
      },
    },
  ]
  const unconstrained = packMcpTools(unionTools)
  assert.equal(unconstrained.packed, false)
  assert.deepEqual(unconstrained.tools[0].inputSchema, unionTools[0].parameters)

  const unionSession = Session.create('pack-unconstrained')
  const unionBc = new Backchannel({ ctx: {
    get: name => name === 'tools' ? { definitions: () => unionTools } : undefined,
  } })
  t.after(() => unionBc.dispose())
  await unionBc.listen()
  const unionRecord = unionBc.mint({ sessionId: unionSession.id, agent: { session: unionSession } })
  const unionList = await fetch(unionBc.mcpUrlFor(unionRecord), {
    method: 'POST',
    headers: { authorization: `Bearer ${unionRecord.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  }).then(r => r.json())
  assert.deepEqual(unionList.result.tools[0].inputSchema, unionTools[0].parameters)

  const metaRes = await fetch(backchannel.mcpUrlFor(record), {
    method: 'POST',
    headers: { authorization: `Bearer ${record.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: META_LIST_TOOLS, arguments: { query: 'custom_tool_7' } } }),
  }).then(r => r.json())
  assert.match(metaRes.result.content[0].text, /custom_tool_7/)
})

test('SSE MCP streams 20s progress keepalives, GET list_changed, and notifications/cancelled', async t => {
  assert.equal(KEEPALIVE_MS, 20_000)
  assert.equal(CALL_BATCH_WINDOW_MS, 8)
  const session = Session.create('sse-s1')
  const backchannel = new Backchannel({ ctx: {
    get: name => name === 'tools' ? { definitions: () => [{ name: 'bash', description: 'Run', parameters: { type: 'object' } }] } : undefined,
  } })
  t.after(() => backchannel.dispose())
  await backchannel.listen()

  let capturedSignal
  let resolveCall
  const record = backchannel.mint({
    sessionId: session.id,
    agent: { session },
    onCall: ({ signal }) => new Promise(resolve => {
      capturedSignal = signal
      resolveCall = resolve
    }),
  })
  record.announced = true

  // Open GET /mcp SSE notification stream and receive tools/list_changed
  const sseAbort = new AbortController()
  t.after(() => sseAbort.abort())
  const sseRes = await fetch(backchannel.mcpUrlFor(record), {
    method: 'GET',
    headers: { authorization: `Bearer ${record.credential}`, accept: 'text/event-stream', 'x-dsh-bridge-attachment': 'a'.repeat(32) },
    signal: sseAbort.signal,
  })
  assert.equal(sseRes.status, 200)
  assert.match(sseRes.headers.get('content-type'), /text\/event-stream/)
  const reader = sseRes.body.getReader()
  assert.equal(backchannel.notifyToolsChanged(record), 1)
  const { value: eventBytes } = await reader.read()
  assert.match(new TextDecoder().decode(eventBytes), /notifications\/tools\/list_changed/)

  // Start POST /mcp tools/call -> 200 SSE stream -> resolve cleanly
  const callRes = await fetch(backchannel.mcpUrlFor(record), {
    method: 'POST',
    headers: { authorization: `Bearer ${record.credential}`, 'content-type': 'application/json', 'x-dsh-bridge-attachment': 'a'.repeat(32) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'bash', arguments: {} } }),
  })
  assert.equal(callRes.status, 200)
  assert.match(callRes.headers.get('content-type'), /text\/event-stream/)
  assert.equal(capturedSignal.aborted, false)
  resolveCall({ content: [{ type: 'text', text: 'sse-ok' }], isError: false })
  const sseBody = await callRes.text()
  assert.match(sseBody, /"id":42/)
  assert.match(sseBody, /sse-ok/)

  // Verify notifications/cancelled aborts an in-flight POST /mcp request and ends the SSE stream cleanly
  let cancelledSignal
  const record2 = backchannel.mint({
    sessionId: session.id,
    agent: { session },
    onCall: ({ signal }) => new Promise(resolve => {
      cancelledSignal = signal
      signal.addEventListener('abort', () => resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: true }), { once: true })
    }),
  })
  const inflightRes = await fetch(backchannel.mcpUrlFor(record2), {
    method: 'POST',
    headers: { authorization: `Bearer ${record2.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'bash', arguments: {} } }),
  })
  const inflightBodyPromise = inflightRes.text()
  await new Promise(resolve => setTimeout(resolve, 20))
  await fetch(backchannel.mcpUrlFor(record2), {
    method: 'POST',
    headers: { authorization: `Bearer ${record2.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } }),
  })
  assert.equal(await inflightBodyPromise, '')
  assert.equal(cancelledSignal.aborted, true)
  assert.equal(record2.inflightMcp.size, 0)
})

// acp-hermes is not here: its tool_call shares no identifier with its bridge request, so its card
// is never left out and waits for the call; its bridge calls take the bridge's own path (below).
for (const provider of ['acp-claude', 'acp-codex', 'acp-antigravity', 'acp-omp']) {
  test(`in-band SSE MCP + finish(tool-calls) runs bridged DSH tools on ${provider}`, async t => {
    const h = createPhase1Host(t, { provider })
    const chunks = await h.runTurn('bridge bash')
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.match(textIn(chunks), /The bridge said: ran bash/)
    assert.deepEqual(h.executed, ['bash'])
    assert.ok(chunks.some(c => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === 'bash'))
    assert.equal(chunks.some(c => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === TOOL_NAME), false)
    // Zero out-of-band synthetic rows emitted onto session
    assert.equal(h.session.snapshotEvents().some(e => e.data?.source?.synthetic !== undefined || e.data?.message?.source?.synthetic !== undefined), false)
  })
}

test('acp-hermes takes no in-band step call: its bridged DSH tool runs once on the bridge\'s own path', async t => {
  const h = createPhase1Host(t, { provider: 'acp-hermes' })
  assert.equal(h.adapter.live.get(h.session.id)?.bridge?.onCall, undefined)
  const chunks = await h.runTurn('bridge bash')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.match(textIn(chunks), /The bridge said: ran bash/)
  assert.deepEqual(h.executed, ['bash'])
  assert.equal(chunks.some(c => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === 'bash'), false)
  assert.equal(h.adapter.live.get(h.session.id)?.bridge?.onCall, undefined)
})

test('8 ms call batching coalesces parallel SSE MCP calls and wraps via PTC run_code when declared', async t => {
  assert.equal(CALL_BATCH_WINDOW_MS, 8)
  const h = createPhase1Host(t, {
    provider: 'acp-claude',
    declaredTools: [{ name: 'run_code' }],
  })
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hang' }] }]
  const batchChunks = []
  const streamPromise = (async () => {
    for await (const chunk of h.adapter.stream(markAgentLoopRequest({
      provider: 'acp-claude', model: 'default', sessionId: h.session.id, messages, tools: [{ name: 'run_code' }],
    }))) batchChunks.push(chunk)
  })()

  // Wait until the live run and its SSE MCP bridge are active inside the running turn
  let live
  for (let i = 0; i < 200; i += 1) {
    live = h.adapter.live.get(h.session.id)
    if (live?.open === true && live?.bridge !== undefined && live?.run?.prompting !== undefined) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(live?.bridge, 'live bridge minted')

  // Push two concurrent MCP calls through onCall synchronously within the 8 ms batch window,
  // plus verify a duplicate callId does not overwrite/strand the earlier parked call.
  const p1 = live.bridge.onCall({ name: 'bash', arguments: { command: 'one' }, callId: 'c1', signal: new AbortController().signal })
  const dup = await live.bridge.onCall({ name: 'bash', arguments: { command: 'dup' }, callId: 'c1', signal: new AbortController().signal })
  assert.equal(dup.isError, true)
  assert.match(dup.content[0].text, /Duplicate tool call id/)
  const p2 = live.bridge.onCall({ name: 'my-tool', arguments: { path: 'two', note: 'a\u2028b\u2029c' }, callId: 'c2', signal: new AbortController().signal })
  await streamPromise

  assert.equal(batchChunks.at(-1).reason.kind, 'tool-calls')
  const emitted = batchChunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  assert.equal(emitted.length, 2, 'parallel calls batched in single step')
  assert.equal(emitted[0].name, 'run_code')
  assert.equal(emitted[1].name, 'run_code')
  const ptc0 = JSON.parse(emitted[0].arguments)
  const ptc1 = JSON.parse(emitted[1].arguments)
  assert.equal(ptc0.description, 'Run bridged tool bash')
  assert.equal(ptc0.code, 'return await tools["bash"]({"command":"one"})')
  assert.equal(ptc1.description, 'Run bridged tool my-tool')
  assert.equal(ptc1.code, 'return await tools["my-tool"]({"path":"two","note":"a\\u2028b\\u2029c"})')
  assert.equal(ptc1.code.includes('\u2028'), false)
  assert.equal(ptc1.code.includes('\u2029'), false)
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  const invoked = []
  const ptcTools = new Proxy({}, {
    get: (_target, toolName) => async (toolArgs) => {
      invoked.push({ name: String(toolName), args: toolArgs })
      return { ok: true, name: String(toolName) }
    },
  })
  assert.deepEqual(await new AsyncFunction('tools', ptc0.code)(ptcTools), { ok: true, name: 'bash' })
  assert.deepEqual(await new AsyncFunction('tools', ptc1.code)(ptcTools), { ok: true, name: 'my-tool' })
  assert.deepEqual(invoked, [
    { name: 'bash', args: { command: 'one' } },
    { name: 'my-tool', args: { path: 'two', note: 'a\u2028b\u2029c' } },
  ])
  // Settle parked promises via continuation and close the hung turn
  const nextMsgs = [
    ...messages,
    { role: 'assistant', source: { kind: 'model', provider: 'acp-claude', model: 'default' }, content: emitted },
    { role: 'tool', toolCallId: emitted[0].id, source: { kind: 'tool', callId: emitted[0].id }, content: [{ type: 'text', text: 'r1' }] },
    { role: 'tool', toolCallId: emitted[1].id, source: { kind: 'tool', callId: emitted[1].id }, content: [{ type: 'text', text: 'r2' }] },
  ]
  const step2Promise = Array.fromAsync(h.adapter.stream(markAgentLoopRequest({
    provider: 'acp-claude', model: 'default', sessionId: h.session.id, messages: nextMsgs, tools: [{ name: 'run_code' }],
  })))
  assert.deepEqual(await p1, { content: [{ type: 'text', text: 'r1' }], isError: false })
  assert.deepEqual(await p2, { content: [{ type: 'text', text: 'r2' }], isError: false })
  await live.run.cancel().catch(() => {})
  live.run.push({ type: 'end', stopReason: 'end_turn' })
  await step2Promise
})

test('turn/end after finish(tool-calls) settles parked POST /mcp SSE calls, clears inflightMcp & pendingBridge, and releases AgentRun.holdOn()', async t => {
  const h = createPhase1Host(t, { provider: 'acp-claude' })
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hang' }] }]
  const step1Chunks = []
  const streamPromise = (async () => {
    for await (const chunk of h.adapter.stream(markAgentLoopRequest({
      provider: 'acp-claude', model: 'default', sessionId: h.session.id, messages,
    }))) step1Chunks.push(chunk)
  })()

  let live
  for (let i = 0; i < 200; i += 1) {
    live = h.adapter.live.get(h.session.id)
    if (live?.open === true && live?.bridge !== undefined && live?.run?.prompting !== undefined) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(live?.bridge, 'live bridge minted')
  assert.ok(live.run.holds > 0, 'AgentRun.holdOn() active during prompt')

  // Park a real POST /mcp SSE call across finish('tool-calls')
  const mcpRes = await fetch(h.backchannel.mcpUrlFor(live.bridge), {
    method: 'POST',
    headers: { authorization: `Bearer ${live.bridge.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 777,
      method: 'tools/call',
      params: { name: 'bash', arguments: { command: 'echo parked' }, _meta: { callId: 'parked-c1' } },
    }),
  })
  assert.equal(mcpRes.status, 200)
  const sseBodyPromise = mcpRes.text()
  await streamPromise
  assert.equal(step1Chunks.at(-1).reason.kind, 'tool-calls')
  assert.equal(live.pendingBridge.has('parked-c1'), true)
  assert.equal(live.bridge.inflightMcp.has(777), true)

  // DSH ends/aborts the turn between finish('tool-calls') and the next adapter.stream()
  h.adapter.noteEvent(h.session, { type: 'turn/end', data: { turn: 1, reason: 'aborted' } })

  assert.equal(await sseBodyPromise, '')
  assert.equal(live.open, false)
  assert.equal(live.pendingBridge.size, 0)
  assert.equal(live.bridge.inflightMcp.size, 0)
  for (let i = 0; i < 100 && (live.run.busy || live.run.holds > 0); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(live.run.busy, false)
  assert.equal(live.run.holds, 0)
  assert.equal(live.run.hold, undefined)
})

test('declarative NATIVE_ACP_CLIS registry, custom ACP validation, and dynamic apply() registration', async t => {
  assert.ok(Object.keys(NATIVE_ACP_CLIS).length >= 24)
  for (const route of ['acp-devin-cli', 'acp-cursor-cli', 'acp-copilot-cli', 'acp-gemini-cli', 'acp-opencode', 'acp-cline', 'acp-kiro-cli', 'acp-goose']) {
    assert.ok(NATIVE_ACP_CLIS[route], route)
    assert.equal(NATIVE_ACP_CLIS[route].launch.kind, 'native')
  }

  assert.equal(customAcpRoute('my-agent'), 'acp-custom-my-agent')
  const clean = validateCustomAcp({ name: '  Custom CLI ', command: ' /usr/local/bin/my-acp ', args: ['--acp', '--quiet'] })
  assert.deepEqual(clean, { name: 'Custom CLI', command: '/usr/local/bin/my-acp', args: ['--acp', '--quiet'] })
  assert.throws(() => validateCustomAcp({ name: '', command: 'my-acp' }))
  assert.throws(() => validateCustomAcp({ name: 'Bad', command: 'relative/path' }))
  assert.throws(() => validateCustomAcp({ name: 'Bad', command: 'my-acp', args: ['a\nb'] }))
  assert.throws(() => validateCustomAcp({ id: '../evil', name: 'Bad', command: 'my-acp' }))
  assert.throws(() => validateCustomAcp({ id: 'bad/id', name: 'Bad', command: 'my-acp' }))
  assert.throws(() => validateCustomAcp({ id: 'bad id', name: 'Bad', command: 'my-acp' }))
  assert.throws(() => validateCustomAcp({ id: 'a'.repeat(65), name: 'Bad', command: 'my-acp' }))

  const customSpec = nativeAcpAgentSpec(customAcpRoute('demo'), [{ id: 'demo', ...clean }])
  assert.equal(customSpec.cli, '/usr/local/bin/my-acp')

  const dir = mkdtempSync(join(tmpdir(), 'acp-native-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fakeCustom = join(dir, 'custom-acp')
  writeFileSync(fakeCustom, `#!/bin/sh\nexec ${process.execPath} ${FAKE} "$@"\n`)
  chmodSync(fakeCustom, 0o755)
  const registered = {}
  const ctx = {
    llm: { registerAdapter: (routes, adapter) => { for (const r of routes) registered[r] = adapter; return () => {} } },
    agents: { get: () => undefined, list: () => [] },
    get: () => undefined,
    on: () => () => {},
    effect: () => {},
    provide: () => {},
  }
  apply(ctx, {
    claude: false,
    codex: false,
    hermes: false,
    antigravity: false,
    omp: false,
    nativeClis: true,
    customAgents: [
      { id: 'demo', name: 'Demo ACP', command: fakeCustom, args: [] },
      { id: '../evil', name: 'Evil ACP', command: fakeCustom, args: [] },
    ],
  }, { find: () => fakeCustom })
  assert.ok(registered['acp-custom-demo'], 'custom ACP route registered when binary exists')
  assert.equal(registered['acp-custom-../evil'], undefined, 'invalid custom ACP id rejected')
  assert.ok(registered['acp-devin-cli'], 'nativeClis: true registers declarative native CLIs')
  assert.equal(registered['acp-hermes'], undefined, 'nativeClis: true must not override hermes: false')
  assert.equal(registered['acp-antigravity'], undefined, 'nativeClis: true must not override antigravity: false')
  assert.equal(registered['acp-omp'], undefined, 'nativeClis: true must not override omp: false')
})

test('first-class agy: spec, quota probe (nested & flat, version gate, 60s TTL), models merge, configSeq, --add-dir, compact, read-only recovery', async t => {
  const agy = AGENTS['acp-antigravity']
  assert.equal(agy.mcpSchemaBudget, 13_500)
  assert.deepEqual(agy.modelsArgs, ['models'])
  assert.equal(agy.extraDirsFlag, '--add-dir')
  assert.equal(agy.quota.minVersion, '1.5.20')

  // Quota probe: nested & flat formats + TTL & version gate
  const nestedRun = async () => ({
    ok: true,
    stdout: JSON.stringify({
      command: {
        data: {
          groups: [
            { label: 'Flash', buckets: [{ window: '5h', remaining_fraction: 0.8, reset_time: '2026-12-06T00:00:00Z' }] },
            { label: 'Pro', buckets: [{ window: 'daily', remaining_fraction: 0.9, disabled: false }] },
          ],
        },
      },
    }),
  })
  const q1 = await probeAntigravityQuota('agy', { runProbe: nestedRun })
  assert.equal(q1.status, 'ok')
  assert.equal(q1.groups.length, 2)
  assert.equal(q1.groups[0].windows[0].remainingFraction, 0.8)

  const flatRun = async () => ({
    ok: true,
    stdout: JSON.stringify({
      command: {
        data: {
          groups: [
            { name: 'Flash', window: '5h', remaining_fraction: 0.5 },
            { name: 'Flash', window: 'daily', remaining_fraction: 0.75 },
          ],
        },
      },
    }),
  })
  const qFlat = await probeAntigravityQuota('agy', { runProbe: flatRun })
  assert.equal(qFlat.status, 'ok')
  assert.equal(qFlat.groups.length, 1)
  assert.equal(qFlat.groups[0].windows.length, 2)

  let seenQuotaEnv
  await probeAntigravityQuota('agy', {
    env: { OPENAI_API_KEY: 'sk-secret', DSH_SECRET: '1', ANTIGRAVITY_FOO: 'bar', CUSTOM_KEEP: 'ok', PATH: '/usr/bin' },
    runProbe: async (_file, _args, opts) => {
      seenQuotaEnv = opts.env
      return flatRun()
    },
  })
  assert.equal(seenQuotaEnv.MISE_OFFLINE, '1')
  assert.equal(seenQuotaEnv.CUSTOM_KEEP, 'ok')
  assert.equal(seenQuotaEnv.OPENAI_API_KEY, undefined)
  assert.equal(seenQuotaEnv.DSH_SECRET, undefined)
  assert.equal(seenQuotaEnv.ANTIGRAVITY_FOO, undefined)

  let clock = 1_000
  let probeCalls = 0
  const probes = new QuotaProbes({ now: () => clock, ttlMs: 60_000 })
  const gated = await probes.read('acp-antigravity', {
    version: '1.5.19', minVersion: '1.5.20', probe: async () => { probeCalls += 1; return q1 },
  })
  assert.equal(gated.status, 'unsupported')
  assert.equal(probeCalls, 0)

  const cached1 = await probes.read('acp-antigravity', {
    version: '1.5.20', minVersion: '1.5.20',
    probe: async () => { probeCalls += 1; return q1 },
  })
  clock += 10_000
  const cached2 = await probes.read('acp-antigravity', {
    version: '1.5.20', minVersion: '1.5.20',
    probe: async () => { probeCalls += 1; return q1 },
  })
  assert.equal(probeCalls, 1, 'cached inside 60s TTL')
  assert.equal(cached1, cached2)
  await probes.read('acp-antigravity', {
    version: '1.5.20', minVersion: '1.5.20', refresh: true,
    probe: async () => { probeCalls += 1; return q1 },
  })
  assert.equal(probeCalls, 2)

  // agy models parsing & merging
  const parsed = parseModelListing('gemini-2.5-pro  Gemini 2.5 Pro\ngemini-2.5-flash\n')
  assert.deepEqual(parsed.map(m => m.modelId), ['gemini-2.5-pro', 'gemini-2.5-flash'])
  const merged = mergeModelEvidence([{ id: 'gemini-2.5-pro', name: 'Pro ACP' }], parsed)
  assert.deepEqual(merged.map(m => m.id), ['gemini-2.5-pro', 'gemini-2.5-flash'])
  assert.equal(merged[0].name, 'Pro ACP')

  // Monotonic configSeq / stale-reply merging: stale whole snapshot & stale category must not overwrite newer updates
  const currentOpts = [
    { id: 'model', category: 'model', type: 'select', currentValue: 'new-model', options: [] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [] },
  ]
  const staleWhole = [
    { id: 'model', category: 'model', type: 'select', currentValue: 'stale-model', options: [] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'plan', options: [] },
  ]
  const wholeRes = applyReplyConfig(currentOpts, staleWhole, { wholeStale: true })
  assert.equal(wholeRes.sessionConfig.find(o => o.id === 'model').currentValue, 'new-model')
  assert.equal(wholeRes.sessionConfig.find(o => o.id === 'mode').currentValue, 'default')
  const partialRes = applyReplyConfig(currentOpts, [
    { id: 'model', category: 'model', type: 'select', currentValue: 'stale-model', options: [] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'acceptEdits', options: [] },
  ], { isCategoryStale: cat => cat === 'model' })
  assert.equal(partialRes.sessionConfig.find(o => o.id === 'model').currentValue, 'new-model')
  assert.equal(partialRes.sessionConfig.find(o => o.id === 'mode').currentValue, 'acceptEdits')
  const mergedOpts = mergeConfigOptions(currentOpts, [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'plan', options: [] }], { complete: false })
  assert.equal(mergedOpts.find(o => o.id === 'model').currentValue, 'new-model')
  assert.equal(mergedOpts.find(o => o.id === 'mode').currentValue, 'plan')

  // Behavioral F5 test: AgentRun.setOption preserves mid-flight config_option_update across reply.
  const optRun = new AgentRun({ command: 'agy', cwd: process.cwd(), name: 'Antigravity' })
  optRun.sessionId = 'opt-s1'
  optRun.options = [
    { id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
  ]
  optRun.conn = {
    setSessionConfigOption: async () => {
      await optRun.onUpdate({
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'plan', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] }],
      }, 'opt-s1')
      return {
        configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: 'm2', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
          { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
        ],
      }
    },
  }
  await optRun.setOption('model', 'm2')
  assert.equal(optRun.option('model').currentValue, 'm2')
  assert.equal(optRun.option('mode').currentValue, 'plan')

  // Behavioral --add-dir spawn argument & compact tests against a real spawned script.
  const spawnDir = mkdtempSync(join(tmpdir(), 'acp-agy-spawn-'))
  t.after(() => rmSync(spawnDir, { recursive: true, force: true }))
  const argvLog = join(spawnDir, 'argv.json')
  const compactLog = join(spawnDir, 'compact.json')
  const spyBin = join(spawnDir, 'agy')
  writeFileSync(spyBin, [
    `#!${process.execPath}`,
    "import { writeFileSync } from 'node:fs'",
    "import { createInterface } from 'node:readline'",
    `if (process.argv[2] === 'conversations' && process.argv[3] === 'compact') { writeFileSync(${JSON.stringify(compactLog)}, JSON.stringify(process.argv.slice(2))); process.exit(0) }`,
    `writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)))`,
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })",
    "for await (const line of rl) {",
    "  if (!line.trim()) continue",
    "  const msg = JSON.parse(line)",
    "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')",
    "  else if (msg.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'spy-s1', configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } } }) + '\\n')",
    "}",
  ].join('\n'))
  chmodSync(spyBin, 0o755)
  const spawnRun = new AgentRun({
    provider: 'acp-antigravity',
    command: spyBin,
    args: ['acp'],
    cwd: spawnDir,
    name: 'Antigravity',
    extraDirsFlag: '--add-dir',
    extraDirs: ['/tmp/extra-a', '/tmp/extra-b'],
  })
  t.after(() => spawnRun.dispose())
  await spawnRun.start()
  assert.deepEqual(JSON.parse(readFileSync(argvLog, 'utf8')), ['acp', '--add-dir', '/tmp/extra-a', '--add-dir', '/tmp/extra-b'])
  assert.equal(await spawnRun.compact(), true)
  assert.deepEqual(JSON.parse(readFileSync(compactLog, 'utf8')), ['conversations', 'compact', 'spy-s1'])

  const slashPrompts = []
  spawnRun.availableCommands = ['compact']
  spawnRun.conn.prompt = async (params) => { slashPrompts.push(params); return {} }
  assert.equal(await spawnRun.compact(), true)
  assert.equal(slashPrompts[0].prompt[0].text, '/compact')

  // Silent read-only refusal recovery on end_turn through the real production path:
  // (a) a real approval rejection populates live.autoRefused and triggers continuation, while
  // (b) a plain isError tool execution error (e.g. ENOENT on read) does NOT.
  const roDir = mkdtempSync(join(tmpdir(), 'acp-ro-recovery-'))
  t.after(() => rmSync(roDir, { recursive: true, force: true }))
  const roPromptsLog = join(roDir, 'prompts.jsonl')
  const roAgentBin = join(roDir, 'ro-agent.mjs')
  writeFileSync(roAgentBin, [
    `#!${process.execPath}`,
    "import { appendFileSync } from 'node:fs'",
    "import { createInterface } from 'node:readline'",
    "let mcpServer",
    "let mcpUrl",
    "let mcpHeaders",
    "const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')",
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })",
    "for await (const line of rl) {",
    "  if (!line.trim()) continue",
    "  const msg = JSON.parse(line)",
    "  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })",
    "  else if (msg.method === 'session/new') {",
    "    mcpServer = msg.params?.mcpServers?.find(s => s.name === 'dsh')",
    "    const envMap = Object.fromEntries((mcpServer?.env ?? []).map(e => [e.name, e.value]))",
    "    mcpUrl = envMap.DSH_BRIDGE_URL.replace(/\\/[^/]+$/, '/mcp')",
    "    mcpHeaders = { authorization: `Bearer ${envMap.DSH_BRIDGE_CREDENTIAL}`, 'content-type': 'application/json' }",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ro-s1', configOptions: [], modes: { currentModeId: 'read-only', availableModes: [{ id: 'read-only', name: 'Read Only' }, { id: 'default', name: 'Default' }] } } })",
    "    await fetch(mcpUrl, { method: 'POST', headers: mcpHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) })",
    "    await fetch(mcpUrl, { method: 'POST', headers: mcpHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) })",
    "  } else if (msg.method === 'session/set_mode') send({ jsonrpc: '2.0', id: msg.id, result: {} })",
    "  else if (msg.method === 'session/prompt') {",
    "    const promptText = (msg.params?.prompt ?? []).map(b => b.text ?? '').join('')",
    `    appendFileSync(${JSON.stringify(roPromptsLog)}, JSON.stringify(promptText) + '\\n')`,
    "    if (promptText.startsWith('Read-only mode blocked these actions:')) {",
    "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ro-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered read-only answer.' } } } })",
    "      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })",
    "    } else {",
    "      const toolName = promptText.includes('read-missing') ? 'read' : 'bash'",
    "      const callArgs = toolName === 'read' ? { path: '/missing.txt' } : { command: 'touch out.txt' }",
    "      const callRes = await fetch(mcpUrl, { method: 'POST', headers: mcpHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: toolName, arguments: callArgs, _meta: { callId: `${toolName}-c1` } } }) })",
    "      await callRes.text()",
    "      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })",
    "    }",
    "  }",
    "}",
  ].join('\n'))
  chmodSync(roAgentBin, 0o755)

  // (a) Real approval rejection in read-only mode populates live.autoRefused and triggers continuation
  const hRefusal = createPhase1Host(t, {
    provider: 'acp-antigravity',
    sandbox: 'read-only',
    toolsList: [
      { name: 'bash', description: 'Run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
      { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ],
    specPatch: {
      bridge: true,
      spawn: () => ({ command: roAgentBin, args: [], env: {} }),
    },
    onApproval: () => 'rejected',
    onExecute: async (calls, hostCtx) => {
      const results = []
      for (const c of calls) {
        const outcome = await hostCtx.get('approval').request({ agent: { session: hostCtx.sessions.get('phase1-s1') }, toolName: c.name, callId: c.id })
        const res = outcome === 'rejected'
          ? { content: [{ type: 'text', text: `Error: the user rejected tool "${c.name}"` }], isError: true, error: { message: 'rejected', info: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } } }
          : { content: [{ type: 'text', text: 'ok' }], isError: false }
        hostCtx.emit('tools/result', { name: c.name, callId: c.id, agent: { session: hostCtx.sessions.get('phase1-s1') } }, res)
        results.push({ callId: c.id, result: res })
      }
      return { results }
    },
  })
  const refusalChunks = await hRefusal.runTurn('try bash')
  assert.equal(refusalChunks.at(-1).reason.kind, 'stop')
  assert.match(textIn(refusalChunks), /Recovered read-only answer\./)
  assert.equal(hRefusal.asked.length, 1)
  assert.deepEqual(hRefusal.asked[0].bridgeCall, { agentAsked: false })
  const refusalPrompts = readFileSync(roPromptsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(refusalPrompts.length, 2)
  assert.equal(refusalPrompts[0], 'try bash')
  assert.match(refusalPrompts[1], /Read-only mode blocked these actions: bash/)

  // (b) Plain isError: true tool execution error (ENOENT on read) must NOT populate live.autoRefused or continue
  writeFileSync(roPromptsLog, '')
  const hError = createPhase1Host(t, {
    provider: 'acp-antigravity',
    sandbox: 'read-only',
    toolsList: [
      { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ],
    specPatch: {
      bridge: true,
      spawn: () => ({ command: roAgentBin, args: [], env: {} }),
    },
    onExecute: (calls, hostCtx) => ({
      results: calls.map(c => {
        const res = { content: [{ type: 'text', text: "ENOENT: no such file or directory, open '/missing.txt'" }], isError: true }
        hostCtx.emit('tools/result', { name: c.name, callId: c.id, agent: { session: hostCtx.sessions.get('phase1-s1') } }, res)
        return { callId: c.id, result: res }
      }),
    }),
  })
  const errorChunks = await hError.runTurn('read-missing')
  assert.equal(errorChunks.at(-1).reason.kind, 'stop')
  assert.deepEqual(hError.adapter.live.get(hError.session.id).autoRefused, [])
  assert.doesNotMatch(textIn(errorChunks), /Blocked in read-only mode/)
  assert.doesNotMatch(textIn(errorChunks), /Recovered read-only answer\./)
  const errorPrompts = readFileSync(roPromptsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(errorPrompts, ['read-missing'])
})

test('Windows shimLaunch (no cmd.exe), Desktop-bundled discovery, searchDirs refresh, and MISE_OFFLINE=1', async t => {
  const probeEnv = withProbeEnv({ PATH: '/usr/bin' })
  assert.equal(probeEnv.MISE_OFFLINE, '1')
  assert.equal(probeEnv.PATH, '/usr/bin')

  const dir = mkdtempSync(join(tmpdir(), 'acp-discover-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const winDir = 'C:\\npm-bin'
  const winJs = 'C:\\npm-bin\\node_modules\\@example\\cli\\bin\\cli.js'
  const winNode = 'C:\\npm-bin\\node.exe'

  // Standard npm .cmd shim -> unwrapped directly to node.exe + cli.js without cmd.exe!
  const shimContent = '@ECHO off\r\nGOTO start\r\n:start\r\n"%_prog%" "%dp0%\\node_modules\\@example\\cli\\bin\\cli.js" %*\r\n'
  const cmdShim = 'C:\\npm-bin\\agy.cmd'
  const shimmed = shimLaunch(shimContent, winDir, { exists: p => [winNode, winJs].includes(p) })
  assert.equal(shimmed.file, winNode)
  assert.equal(shimmed.script, winJs)
  const unwrapped = launchCommand(cmdShim, ['acp'], {
    platform: 'win32',
    readFile: () => shimContent,
    exists: p => [winNode, winJs].includes(p),
  })
  assert.equal(unwrapped.file, winNode)
  assert.deepEqual(unwrapped.args, [winJs, 'acp'])
  assert.equal(unwrapped.options, undefined)

  // Verbatim npm 7+ (cmd-shim) .cmd fixture with `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% &` preamble
  const verbatimNpm7Shim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@example\\cli\\bin\\cli.js" %*',
    '',
  ].join('\r\n')
  const npm7Shimmed = shimLaunch(verbatimNpm7Shim, winDir, { exists: p => [winNode, winJs].includes(p) })
  assert.equal(npm7Shimmed.file, winNode)
  assert.equal(npm7Shimmed.script, winJs)
  const npm7Launched = launchCommand(cmdShim, ['acp'], {
    platform: 'win32',
    readFile: () => verbatimNpm7Shim,
    exists: p => [winNode, winJs].includes(p),
  })
  assert.equal(npm7Launched.file, winNode)
  assert.deepEqual(npm7Launched.args, [winJs, 'acp'])
  assert.equal(npm7Launched.options, undefined)

  // Verbatim pnpm (@pnpm/cmd-shim) .cmd fixture
  const pnpmDir = 'C:\\pnpm-bin'
  const pnpmNode = 'C:\\pnpm-bin\\node.exe'
  const pnpmJs = 'C:\\@example\\cli\\bin\\cli.js'
  const verbatimPnpmShim = [
    '@SETLOCAL',
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\..\\@example\\cli\\bin\\cli.js" %*',
    ') ELSE (',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    '  node  "%~dp0\\..\\@example\\cli\\bin\\cli.js" %*',
    ')',
    '',
  ].join('\r\n')
  const pnpmShimmed = shimLaunch(verbatimPnpmShim, pnpmDir, { exists: p => [pnpmNode, pnpmJs].includes(p) })
  assert.equal(pnpmShimmed.file, pnpmNode)
  assert.equal(pnpmShimmed.script, pnpmJs)
  const pnpmLaunched = launchCommand('C:\\pnpm-bin\\agy.cmd', ['acp'], {
    platform: 'win32',
    readFile: () => verbatimPnpmShim,
    exists: p => [pnpmNode, pnpmJs].includes(p),
  })
  assert.equal(pnpmLaunched.file, pnpmNode)
  assert.deepEqual(pnpmLaunched.args, [pnpmJs, 'acp'])
  assert.equal(pnpmLaunched.options, undefined)

  // Non-Windows or raw .exe leaves command untouched cleanly
  const posix = launchCommand('/usr/local/bin/agy', ['acp'], { platform: 'linux' })
  assert.equal(posix.file, '/usr/local/bin/agy')
  assert.deepEqual(posix.args, ['acp'])

  // Unquoted flags/runners in .cmd shims and Windows paths with parentheses/accents
  const flagShim = '@ECHO off\r\n"%_prog%" --no-warnings "%dp0%\\node_modules\\@example\\cli\\bin\\cli.js" acp %*\r\n'
  const shimmedWithFlag = shimLaunch(flagShim, winDir, { exists: p => [winNode, winJs].includes(p) })
  assert.equal(shimmedWithFlag.file, winNode)
  assert.deepEqual(shimmedWithFlag.args, ['--no-warnings', winJs, 'acp'])

  const exeShim = '"%dp0%\\bin\\agy.exe" --stdio %*\r\n'
  const winExe = 'C:\\npm-bin\\bin\\agy.exe'
  assert.deepEqual(shimLaunch(exeShim, winDir, { exists: p => p === winExe }), { file: winExe, args: ['--stdio'] })

  assert.equal(shimLaunch('"evil.exe" & calc.exe %*\r\n', winDir, { exists: () => true }), undefined)
  assert.equal(shimLaunch('"%UNKNOWN_VAR%\\cli.exe" %*\r\n', winDir, { exists: () => true }), undefined)
  assert.equal(shimLaunch('endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\cli.js" & calc.exe %*\r\n', winDir, { exists: () => true }), undefined)
  assert.equal(shimLaunch('endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%UNKNOWN_VAR%\\cli.exe" %*\r\n', winDir, { exists: () => true }), undefined)

  for (const parenOrUnicode of [
    'C:\\Program Files (x86)\\Example\\cli.cmd',
    'C:\\Users\\José\\AppData\\Roaming\\npm\\cli.cmd',
  ]) {
    const res = launchCommand(parenOrUnicode, ['acp', 'arg with space'], {
      platform: 'win32',
      readFile: () => 'echo fallback %*\r\n',
      exists: () => false,
    })
    assert.equal(res.options.windowsVerbatimArguments, true)
    assert.match(res.args.at(-1), /"C:\\(?:Program Files \(x86\)|Users\\José)/)
  }

  // F9: legacy DSBOT_MCP_* env vars are no longer accepted by bridge.js
  const bridgePath = join(import.meta.dirname, '..', 'src', 'host', 'bridge.js')
  const legacyEnv = { ...process.env, DSBOT_MCP_TOKEN: 'tok', DSBOT_MCP_URL: 'http://127.0.0.1:9999/mcp' }
  delete legacyEnv.ACP_DSH_BRIDGE_TOKEN
  delete legacyEnv.ACP_DSH_BRIDGE_URL
  delete legacyEnv.ACP_DSH_TOOLS
  const bridgeProc = spawnSync(process.execPath, [bridgePath], { env: legacyEnv, encoding: 'utf8' })
  assert.notEqual(bridgeProc.status, 0)

  // Windows Desktop-bundled Claude + Codex discovery
  t.after(() => resetDiscoveredSearchStateForTests())
  const localAppData = 'C:\\Users\\alice\\AppData\\Local'
  const claudeRoot = 'C:\\Users\\alice\\AppData\\Local\\Claude-Data\\ClaudePkg\\claude-code\\2.1.0\\build1'
  const claudeExe = `${claudeRoot}\\claude.exe`
  const codexRoot = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0'
  const codexExe = `${codexRoot}\\app\\resources\\codex.exe`
  const bundled = await windowsBundledClis({
    env: { LOCALAPPDATA: localAppData, SystemRoot: 'C:\\Windows' },
    query: async () => `HKEY_CURRENT_USER\\...\r\n    PackageRootFolder    REG_SZ    ${codexRoot}\r\n`,
    readDirs: async target => {
      if (target === 'C:\\Users\\alice\\AppData\\Local\\Claude-Data') return ['ClaudePkg']
      if (target === 'C:\\Users\\alice\\AppData\\Local\\Claude-Data\\ClaudePkg\\claude-code') return ['2.1.0']
      if (target === 'C:\\Users\\alice\\AppData\\Local\\Claude-Data\\ClaudePkg\\claude-code\\2.1.0') return ['build1']
      return []
    },
    fileExists: p => p === `${claudeRoot}\\.verified` || p === claudeExe || p === codexExe,
  })
  assert.equal(bundled.claude, claudeExe)
  assert.equal(bundled.codex, codexExe)

  const dirs = searchDirs({ PATH: '/a:/b' }, dir, 'linux')
  assert.ok(dirs.includes('/a'))
  assert.ok(dirs.includes(join(dir, '.local', 'bin')))
  await refreshSearchDirs({
    force: true,
    platform: 'linux',
    runOutput: async (file) => (file === 'npm' ? '/opt/npm-prefix\n' : '/from-login:/usr/bin'),
  })
  assert.ok(discoveredSearchState().dirs.includes('/from-login'))
  assert.ok(discoveredSearchState().dirs.includes('/opt/npm-prefix/bin'))
})

test('pre-call text arriving during the 8 ms call batch window is flushed before finish(tool-calls)', async t => {
  const h = createPhase1Host(t, { provider: 'acp-claude' })
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hang' }] }]
  const chunks = []
  const streamPromise = (async () => {
    for await (const chunk of h.adapter.stream(markAgentLoopRequest({
      provider: 'acp-claude', model: 'default', sessionId: h.session.id, messages,
    }))) chunks.push(chunk)
  })()

  let live
  for (let i = 0; i < 200; i += 1) {
    live = h.adapter.live.get(h.session.id)
    if (live?.open === true && live?.bridge !== undefined && live?.run?.prompting !== undefined) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(live?.bridge, 'live bridge minted')

  // Simulate HTTP tools/call arriving just before stdio agent_message_chunk within the 8 ms batch window.
  const callPromise = live.bridge.onCall({ name: 'bash', arguments: { command: 'pwd' }, callId: 'race-1', signal: new AbortController().signal })
  live.run.push({ type: 'text', text: 'Running pwd now.' })
  await streamPromise

  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  assert.match(textIn(chunks), /Running pwd now\./)
  const emitted = chunks.filter(c => c.type === 'block-end').map(c => c.block)
  assert.equal(emitted.at(-1).type, 'tool-call')
  assert.equal(emitted.at(-1).name, 'bash')
  h.adapter.dispose()
  await callPromise
})

test('serversFor & bridgeServer stay on stdio bridge.js -> /mcp even when mcpCapabilities.http is true', async t => {
  const h = createPhase1Host(t, { provider: 'acp-claude' })
  await h.backchannel.listen()
  const record = h.backchannel.mint({ sessionId: h.session.id, agent: h.agent })
  const server = h.adapter.bridgeServer(record)
  assert.equal(server.httpUrl, undefined)
  assert.equal(server.headers, undefined)
  assert.equal(server.command, process.execPath)

  const resolved = serversFor({ agentCapabilities: { mcpCapabilities: { http: true } } }, [
    server,
    { name: 'custom', httpUrl: 'http://127.0.0.1:9999/mcp', headers: [{ name: 'Authorization', value: 'Bearer secret' }], command: '/bin/echo', args: [], env: [] },
  ])
  assert.equal(resolved.length, 2)
  assert.equal(resolved[0].type, undefined)
  assert.equal(resolved[0].httpUrl, undefined)
  assert.equal(resolved[0].headers, undefined)
  assert.equal(resolved[0].command, process.execPath)
  assert.equal(resolved[1].type, undefined)
  assert.equal(resolved[1].httpUrl, undefined)
  assert.equal(resolved[1].headers, undefined)
  assert.equal(resolved[1].command, '/bin/echo')
})

test('/mcp serveMcpCall enforces post-call authority checks (revoked, aborted attachment, failed restricted re-check) and bridgeCallId', async t => {
  const parseSseMessages = (body) => body
    .split(/\r?\n\r?\n/u)
    .flatMap(block => block.split(/\r?\n/u).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()))
    .filter(Boolean)
    .map(json => JSON.parse(json))

  // 1. In-band callId sanitization through bridgeCallId()
  const seenCallIds = []
  const session0 = Session.create('mcp-id-s0')
  const bc0 = new Backchannel({ ctx: {
    get: name => name === 'tools' ? { definitions: () => [{ name: 'bash', description: 'Run', parameters: { type: 'object' } }] } : undefined,
  } })
  t.after(() => bc0.dispose())
  await bc0.listen()
  const rec0 = bc0.mint({
    sessionId: session0.id,
    agent: { session: session0 },
    onCall: async ({ callId }) => {
      seenCallIds.push(callId)
      return { content: [{ type: 'text', text: callId }], isError: false }
    },
  })
  for (const rawId of ['acp_forged', 'bad id/with spaces']) {
    const res = await fetch(bc0.mcpUrlFor(rec0), {
      method: 'POST',
      headers: { authorization: `Bearer ${rec0.credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: rawId, method: 'tools/call', params: { name: 'bash', arguments: {}, _meta: { callId: rawId } } }),
    })
    const msgs = parseSseMessages(await res.text())
    const reply = msgs.find(m => m.id === rawId)
    assert.match(reply.result.content[0].text, /^bridge_[0-9a-f]{16}$/)
  }
  assert.equal(seenCallIds.length, 2)
  assert.ok(seenCallIds.every(id => /^bridge_[0-9a-f]{16}$/.test(id)))

  // 2. Revoked call (detached while waiting for approval -> this.call() returns { revoked: true })
  const dir = mkdtempSync(join(tmpdir(), 'acp-f3-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const session1 = Session.create('mcp-f3-s1', undefined, { version: 4, id: 'mcp-f3-s1', createdAt: 0, isSeeded: false, cwd: dir })
  session1.append('turn/start', { turn: 1 })
  session1.append('step/start', { turn: 1, step: 0 })
  const agent1 = { session: session1 }
  let approvalEntered
  const approvalPromise = new Promise(resolve => { approvalEntered = resolve })
  const bc1 = new Backchannel({ ctx: {
    agents: { get: id => id === session1.id ? agent1 : undefined },
    sessions: { get: id => id === session1.id ? session1 : undefined },
    get: name => {
      if (name === 'tools') {
        return {
          definitions: () => [{ name: 'bash', description: 'Run', parameters: { type: 'object' } }],
          executable: toolName => toolName === 'bash' ? { name: 'bash' } : undefined,
          execute: async () => ({ results: [{ callId: 'c1', result: { content: [{ type: 'text', text: 'ok' }], isError: false } }] }),
        }
      }
      if (name === 'approval') {
        return {
          effectivePolicy: () => 'ask',
          request: (req) => new Promise(resolve => {
            approvalEntered()
            req.signal?.addEventListener('abort', () => resolve('denied'), { once: true })
          }),
        }
      }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
      return undefined
    },
    logger: { warn: () => {}, info: () => {} },
  } })
  t.after(() => bc1.dispose())
  await bc1.listen()
  // Use `only` so serveMcpCall goes through this.call()
  const rec1 = bc1.mint({ sessionId: session1.id, agent: agent1, only: new Set(['bash']) })
  const att1 = 'b'.repeat(32)
  const call1Promise = fetch(bc1.mcpUrlFor(rec1), {
    method: 'POST',
    headers: { authorization: `Bearer ${rec1.credential}`, 'content-type': 'application/json', 'x-dsh-bridge-attachment': att1 },
    body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'bash', arguments: {} } }),
  })
  await approvalPromise
  bc1.detach(rec1)
  const res1 = await call1Promise
  const msgs1 = parseSseMessages(await res1.text())
  const reply1 = msgs1.find(m => m.id === 101)
  assert.ok(reply1.error, 'revoked call returns JSON-RPC error, not empty success')
  assert.equal(reply1.error.code, -32001)
  assert.equal(reply1.result, undefined)

  // 3. Aborted attachment during tool execution (this.call() returns tool output while attachmentSignal.aborted === true)
  const session2 = Session.create('mcp-f3-s2', undefined, { version: 4, id: 'mcp-f3-s2', createdAt: 0, isSeeded: false, cwd: dir })
  session2.append('turn/start', { turn: 1 })
  session2.append('step/start', { turn: 1, step: 0 })
  const agent2 = { session: session2 }
  let bc2
  let rec2
  bc2 = new Backchannel({ ctx: {
    agents: { get: id => id === session2.id ? agent2 : undefined },
    sessions: { get: id => id === session2.id ? session2 : undefined },
    get: name => {
      if (name === 'tools') {
        return {
          definitions: () => [{ name: 'bash', description: 'Run', parameters: { type: 'object' } }],
          executable: toolName => toolName === 'bash' ? { name: 'bash' } : undefined,
          execute: async ({ calls }) => {
            bc2.detach(rec2)
            return { results: calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: 'ran' }], isError: false } })) }
          },
        }
      }
      if (name === 'approval') return { effectivePolicy: () => 'never', request: async () => 'allowed-once' }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access' }) }
      return undefined
    },
    logger: { warn: () => {}, info: () => {} },
  } })
  t.after(() => bc2.dispose())
  await bc2.listen()
  rec2 = bc2.mint({ sessionId: session2.id, agent: agent2, only: new Set(['bash']) })
  const res2 = await fetch(bc2.mcpUrlFor(rec2), {
    method: 'POST',
    headers: { authorization: `Bearer ${rec2.credential}`, 'content-type': 'application/json', 'x-dsh-bridge-attachment': 'c'.repeat(32) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'bash', arguments: {} } }),
  })
  const msgs2 = parseSseMessages(await res2.text())
  const reply2 = msgs2.find(m => m.id === 102)
  assert.ok(reply2.error, 'aborted attachment returns JSON-RPC error')
  assert.equal(reply2.error.code, -32001)
  assert.equal(reply2.result, undefined)

  // 4. Failed restricted re-check after this.call() completes
  const session3 = Session.create('mcp-f3-s3', undefined, { version: 4, id: 'mcp-f3-s3', createdAt: 0, isSeeded: false, cwd: dir })
  session3.append('turn/start', { turn: 1 })
  session3.append('step/start', { turn: 1, step: 0 })
  const agent3 = { session: session3 }
  const prompt3 = new AbortController()
  let claimCalls = 0
  const bc3 = new Backchannel({ ctx: {
    agents: { get: id => id === session3.id ? agent3 : undefined },
    sessions: { get: id => id === session3.id ? session3 : undefined },
    get: name => {
      if (name === 'tools') {
        return {
          definitions: () => [{ name: HISTORY_TOOL_NAME, description: 'Read own chat', parameters: { type: 'object' } }],
          executable: toolName => toolName === HISTORY_TOOL_NAME ? { name: HISTORY_TOOL_NAME } : undefined,
          execute: async ({ calls }) => ({
            results: calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: 'sensitive-chat' }], isError: false } })),
          }),
        }
      }
      if (name === 'approval') return { effectivePolicy: () => 'never', request: async () => 'allowed-once' }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access' }) }
      return undefined
    },
    logger: { warn: () => {}, info: () => {} },
  } })
  t.after(() => bc3.dispose())
  await bc3.listen()
  const rec3 = bc3.mint({
    sessionId: session3.id,
    agent: agent3,
    only: new Set([HISTORY_TOOL_NAME]),
    historyPrompt: () => prompt3.signal,
    restrictedCall: () => ({}),
    restrictedRequest: (toolName, prompt) => toolName === HISTORY_TOOL_NAME && prompt === prompt3.signal && !prompt.aborted,
    restrictedClaim: () => {
      claimCalls += 1
      return claimCalls <= 4 ? 'live' : 'conflict'
    },
  })
  const res3 = await fetch(bc3.mcpUrlFor(rec3), {
    method: 'POST',
    headers: { authorization: `Bearer ${rec3.credential}`, 'content-type': 'application/json', 'x-dsh-bridge-attachment': 'd'.repeat(32) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'tools/call', params: { name: HISTORY_TOOL_NAME, arguments: {}, _meta: { callId: 'hist-1' } } }),
  })
  const msgs3 = parseSseMessages(await res3.text())
  const reply3 = msgs3.find(m => m.id === 103)
  assert.equal(reply3.result.isError, true, 'failed restricted re-check returns isError: true')
  assert.equal(reply3.result.content[0].text, '')

  // 5. use_secret with non-string _meta.callId must not bypass secretRequestAllowed -> restrictedCall
  let restrictedCallHit = false
  const rec4 = bc3.mint({
    sessionId: session3.id,
    agent: agent3,
    only: new Set([HISTORY_TOOL_NAME, 'use_secret']),
    historyPrompt: () => prompt3.signal,
    restrictedSecretRequest: () => true,
    restrictedCall: () => {
      restrictedCallHit = true
      return {}
    },
  })
  const res4 = await fetch(bc3.mcpUrlFor(rec4), {
    method: 'POST',
    headers: { authorization: `Bearer ${rec4.credential}`, 'content-type': 'application/json', 'x-dsh-bridge-attachment': 'e'.repeat(32) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 104, method: 'tools/call', params: { name: 'use_secret', arguments: {}, _meta: { callId: 123 } } }),
  })
  const msgs4 = parseSseMessages(await res4.text())
  const reply4 = msgs4.find(m => m.id === 104)
  assert.equal(restrictedCallHit, false, 'non-string _meta.callId on use_secret does not reach restrictedCall')
  assert.equal(reply4.result.isError, true)
  assert.equal(reply4.result.content[0].text, '')

  // 6. Post-attach record.closed re-check on /mcp initialize and tools/list when MAX_RETIRED (64) triggers revoke
  for (const method of ['initialize', 'tools/list']) {
    const recMax = bc3.mint({ sessionId: session3.id, agent: agent3 })
    recMax.attachment = 'a'.repeat(32)
    for (let i = 0; i < 64; i += 1) recMax.retired.add(i.toString(16).padStart(32, '0'))
    const resMax = await fetch(bc3.mcpUrlFor(recMax), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${recMax.credential}`,
        'content-type': 'application/json',
        'x-dsh-bridge-attachment': 'f'.repeat(32),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 105, method, params: {} }),
    })
    assert.equal(resMax.status, 401, `/mcp ${method} returns 401 when attach() revokes on MAX_RETIRED`)
    assert.equal(recMax.closed, true)
    const errBody = await resMax.json()
    assert.equal(errBody.error.code, -32001)
  }
})

test('AcpAdapter in-band onCall sanitizes forged or invalid callIds through bridgeCallId', async t => {
  const h = createPhase1Host(t, { provider: 'acp-claude' })
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hang' }] }]
  const chunks = []
  const streamPromise = (async () => {
    for await (const chunk of h.adapter.stream(markAgentLoopRequest({
      provider: 'acp-claude', model: 'default', sessionId: h.session.id, messages,
    }))) chunks.push(chunk)
  })()

  let live
  for (let i = 0; i < 200; i += 1) {
    live = h.adapter.live.get(h.session.id)
    if (live?.open === true && live?.bridge !== undefined && live?.run?.prompting !== undefined) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(live?.bridge?.onCall)

  const p1 = live.bridge.onCall({ name: 'bash', arguments: { command: 'id' }, callId: 'acp_forged', signal: new AbortController().signal })
  await streamPromise
  const emitted = chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  assert.equal(emitted.length, 1)
  assert.match(emitted[0].id, /^bridge_[0-9a-f]{16}$/)
  assert.equal(emitted[0].id.startsWith('acp_'), false)

  const nextMsgs = [
    ...messages,
    { role: 'assistant', source: { kind: 'model', provider: 'acp-claude', model: 'default' }, content: emitted },
    { role: 'tool', toolCallId: emitted[0].id, source: { kind: 'tool', callId: emitted[0].id }, content: [{ type: 'text', text: 'ok' }] },
  ]
  const step2 = Array.fromAsync(h.adapter.stream(markAgentLoopRequest({
    provider: 'acp-claude', model: 'default', sessionId: h.session.id, messages: nextMsgs,
  })))
  assert.deepEqual(await p1, { content: [{ type: 'text', text: 'ok' }], isError: false })
  await live.run.cancel().catch(() => {})
  live.run.push({ type: 'end', stopReason: 'end_turn' })
  await step2
  h.adapter.dispose()
})
