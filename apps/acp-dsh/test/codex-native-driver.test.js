// Phase 2 tests for the native Codex app-server driver (codex-native.js).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { apply, SERVICE } from '../index.js'
import { AGENTS } from '../src/host/agents.js'
import {
  CodexNativeRun,
  classifyCodexError,
  codexMcpConfigArgs,
  nativeOffOverrides,
  toCodexUserInputs,
} from '../src/host/codex-native.js'
import { IMAGE_TITLE } from '../src/host/image.js'
import { isAuthRequired } from '../src/host/names.js'
import { usageLimitOf } from '../src/host/usage-limit.js'

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-codex-native-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeCodexBinary(dir) {
  const file = join(dir, 'fake-codex-app-server.mjs')
  const argvLog = join(dir, 'argv.jsonl')
  const envLog = join(dir, 'env.jsonl')
  const rpcLog = join(dir, 'rpc.jsonl')
  writeFileSync(file, `
import { appendFileSync } from 'node:fs'
import * as readline from 'node:readline'

appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  CODEX_CONFIG: process.env.CODEX_CONFIG,
  NO_PROXY: process.env.NO_PROXY,
  NO_COLOR: process.env.NO_COLOR,
  ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
}) + '\\n')

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('close', () => process.exit(0))
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
let seq = 0
let turnCount = 0
let threadSeq = 0
let currentThreadId
let activeTurnId
let activeSteer = []
let failedResumeOnce = false
let writerLockFails = Number(process.env.FAKE_WRITER_LOCK_FAILS ?? 0)

rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  const { id, method, params } = msg
  appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method, params }) + '\\n')

  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { userAgent: 'codex-cli/0.172.0' } })
    return
  }
  if (method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        data: [
          { id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }], additionalSpeedTiers: ['fast'], isDefault: true },
          { id: 'gpt-5.3-codex', model: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }], additionalSpeedTiers: ['fast'] },
        ],
      },
    })
    return
  }
  if (method === 'thread/start') {
    currentThreadId = 'thr_' + (++threadSeq)
    send({ jsonrpc: '2.0', id, result: { thread: { id: currentThreadId, turns: [] }, model: 'gpt-5.4', reasoningEffort: 'medium', approvalPolicy: params?.approvalPolicy } })
    return
  }
  if (method === 'thread/resume') {
    if (params?.threadId === 'missing-thread') {
      send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'thread not found' } })
      return
    }
    if (writerLockFails > 0) {
      writerLockFails--
      send({ jsonrpc: '2.0', id, error: {
        code: -32600,
        message: 'thread ' + params.threadId + ' already has an active writer',
      } })
      return
    }
    if (process.env.FAKE_FAIL_RESUME_ONCE === '1' && params?.config?.default_permissions && !failedResumeOnce) {
      failedResumeOnce = true
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'transient resume failure' } })
      return
    }
    currentThreadId = params.threadId
    send({ jsonrpc: '2.0', id, result: { thread: { id: currentThreadId, turns: [{ id: 't0' }] }, model: 'gpt-5.4' } })
    return
  }
  if (method === 'thread/fork') {
    const forkedId = 'thr_fork_' + (++threadSeq)
    currentThreadId = forkedId
    send({ jsonrpc: '2.0', id, result: { thread: { id: forkedId }, model: 'gpt-5.4' } })
    return
  }
  if (method === 'thread/unsubscribe') {
    if (process.env.FAKE_FAIL_UNSUB === '1') {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'unsubscribe failed' } })
      return
    }
    send({ jsonrpc: '2.0', id, result: { status: 'unsubscribed' } })
    return
  }
  if (method === 'thread/compact/start') {
    send({ jsonrpc: '2.0', id, result: {} })
    send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'cmp_1', type: 'contextCompaction' } } })
    return
  }
  if (method === 'turn/steer') {
    activeSteer.push((params?.input || []).map(i => i.text).join(''))
    send({ jsonrpc: '2.0', id, result: { turnId: params.expectedTurnId } })
    return
  }
  if (method === 'turn/interrupt') {
    send({ jsonrpc: '2.0', id, result: {} })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: activeTurnId, status: 'interrupted' } } })
    return
  }
  if (method === 'turn/start') {
    activeTurnId = 'turn_' + (++turnCount)
    activeSteer = []
    send({ jsonrpc: '2.0', id, result: { turn: { id: activeTurnId, status: 'inProgress', items: [] } } })
    const text = (params?.input || []).map(i => i.text || '').join('')
    if (text === 'GUARDIAN_AND_CARDS') {
      const cmdId = 'cmd_1'
      send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: cmdId, type: 'commandExecution', command: 'echo hi', cwd: params.cwd } } })
      send({ jsonrpc: '2.0', method: 'item/autoApprovalReview/started', params: { reviewId: 'rev_1', targetItemId: cmdId, action: { type: 'commandExecution' } } })
      send({ jsonrpc: '2.0', method: 'item/autoApprovalReview/completed', params: { reviewId: 'rev_1', targetItemId: cmdId, review: { decision: 'approved', riskLevel: 'low', rationale: 'Safe echo' } } })
      send({ jsonrpc: '2.0', method: 'item/commandExecution/outputDelta', params: { itemId: cmdId, delta: 'hi\\n' } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: cmdId, type: 'commandExecution', command: 'echo hi', cwd: params.cwd, exitCode: 0, aggregatedOutput: 'hi\\n' } } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'fc_1', type: 'fileChange', changes: [{ path: '/tmp/out.txt', kind: 'modify', diff: '-a\\n+b' }] } } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'img_1', type: 'imageGeneration', revisedPrompt: 'a fox', result: 'QUJD' } } })
      const askReqId = ++seq
      send({ jsonrpc: '2.0', id: askReqId, method: 'item/tool/requestUserInput', params: { threadId: params.threadId, turnId: activeTurnId, itemId: 'ask_1', questions: [{ id: 'color', header: 'Color', question: 'Pick one', isOther: false, options: [{ label: 'Green', description: 'Forest' }] }] } })
      const onAnswer = raw => {
        const parsed = JSON.parse(raw)
        if (parsed.id === askReqId) {
          rl.removeListener('line', onAnswer)
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'answered:' + JSON.stringify(parsed.result) } })
          send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: 8, outputTokens: 4, cachedInputTokens: 2, reasoningOutputTokens: 1, totalTokens: 15 } } } })
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: activeTurnId, status: 'completed' } } })
        }
      }
      rl.on('line', onAnswer)
      return
    }
    if (text === 'GUARDIAN_DENY') {
      send({ jsonrpc: '2.0', method: 'item/autoApprovalReview/started', params: { reviewId: 'rev_deny_1', targetItemId: 'cmd_deny_1', action: { type: 'commandExecution' } } })
      send({ jsonrpc: '2.0', method: 'item/autoApprovalReview/completed', params: { reviewId: 'rev_deny_1', targetItemId: 'cmd_deny_1', review: { decision: 'denied', riskLevel: 'high', rationale: 'Blocked' } } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: activeTurnId, status: 'completed' } } })
      return
    }
    if (text === 'EXTERNAL_DSH_SERVER') {
      send({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'ext_dsh_1', type: 'mcpToolCall', server: 'dsh', tool: 'ping', arguments: {} } } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'ext_dsh_1', type: 'mcpToolCall', server: 'dsh', tool: 'ping', result: 'pong' } } })
      const elicitId = ++seq
      send({ jsonrpc: '2.0', id: elicitId, method: 'mcpServer/elicitation/request', params: { serverName: 'dsh', message: 'Allow external dsh?', requestedSchema: { type: 'object', properties: {} } } })
      const onElicit = raw => {
        const parsed = JSON.parse(raw)
        if (parsed.id === elicitId) {
          rl.removeListener('line', onElicit)
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_ext', delta: 'elicit:' + JSON.stringify(parsed.result) } })
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: activeTurnId, status: 'completed' } } })
        }
      }
      rl.on('line', onElicit)
      return
    }
    if (text === 'WAIT_STEER') {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_wait', delta: 'working:' } })
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_wait', delta: 'steered=' + activeSteer.join(',') } })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: activeTurnId, status: 'completed' } } })
      }, 120)
      return
    }
    if (text === 'STRAY_THREAD_COMPLETE') {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_stray', delta: 'before-' } })
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_unrelated_other', turn: { id: 'turn_other', status: 'completed' } } })
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_stray', delta: 'after' } })
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: params.threadId, turn: { id: activeTurnId, status: 'completed' } } })
      }, 30)
      return
    }
    if (text === 'APPROVAL_THROW') {
      const reqId = ++seq
      send({ jsonrpc: '2.0', id: reqId, method: 'item/commandExecution/requestApproval', params: { threadId: params.threadId, turnId: activeTurnId, itemId: 'cmd_err', command: 'rm -rf /tmp/x' } })
      const onReply = raw => {
        const parsed = JSON.parse(raw)
        if (parsed.id === reqId) {
          rl.removeListener('line', onReply)
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm_err', delta: 'err:' + JSON.stringify(parsed.error) } })
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: params.threadId, turn: { id: activeTurnId, status: 'completed' } } })
        }
      }
      rl.on('line', onReply)
      return
    }
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: \`thr=\${params.threadId} model=\${params.model || ''} effort=\${params.effort || ''} tier=\${params.serviceTier} rev=\${params.approvalsReviewer || ''} msg=\${text}\` } })
    send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: 5, outputTokens: 3, cachedInputTokens: 1, totalTokens: 9 } } } })
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: activeTurnId, status: 'completed' } } })
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } })
})
`)
  return { file, argvLog, envLog, rpcLog }
}

test('codex-native helpers build user inputs, redact bridge credentials from CLI argv and classify errors', () => {
  const inputs = toCodexUserInputs([
    { type: 'text', text: 'look at this' },
    { type: 'image', data: 'QUJD', mimeType: 'image/png' },
    { type: 'resource', resource: { text: 'doc' } },
  ])
  assert.equal(inputs[0].type, 'text')
  assert.equal(inputs[1].type, 'image')
  assert.match(inputs[1].url, /^data:image\/png;base64,/)
  assert.equal(inputs[2].text, 'doc')

  const mcp = codexMcpConfigArgs([
    {
      name: 'dsh',
      command: process.execPath,
      args: ['/app/bridge.js'],
      env: [{ name: 'DSH_BRIDGE_CREDENTIAL', value: 'top-secret-token' }, { name: 'DSH_BRIDGE_URL', value: 'http://127.0.0.1:4444' }],
    },
  ], {})
  assert.equal(mcp.args.join(' ').includes('top-secret-token'), false, 'secret never appears in argv')
  assert.equal(mcp.args.some(a => a.includes('--no-notification-stream')), true)
  assert.equal(mcp.args.some(a => a.includes('env_vars=')), true)
  assert.equal(mcp.args.some(a => a.startsWith('shell_environment_policy.exclude=') && a.includes('DSH_BRIDGE_CREDENTIAL') && a.includes('DSH_BRIDGE_URL')), true)
  assert.equal(mcp.args.includes('shell_environment_policy.ignore_default_excludes=false'), true)
  assert.equal(mcp.env.DSH_BRIDGE_CREDENTIAL, 'top-secret-token')
  assert.match(mcp.env.NO_PROXY, /127\.0\.0\.1/)

  const colliding = codexMcpConfigArgs([
    { name: 'srvA', command: process.execPath, args: ['a.js'], env: [{ name: 'SHARED_SECRET', value: 'val-a' }] },
    { name: 'srvB', command: process.execPath, args: ['b.js'], env: [{ name: 'SHARED_SECRET', value: 'val-b' }] },
  ], {})
  assert.equal(colliding.env.SHARED_SECRET, 'val-a')
  assert.equal(colliding.collisions.length, 1)
  assert.equal(colliding.collisions[0].name, 'srvB')

  assert.equal(usageLimitOf('acp-codex', classifyCodexError({ message: 'Rate limit reached: usage limit exceeded' })), true)
  assert.equal(isAuthRequired(classifyCodexError({ message: '401 Unauthorized: login required' })), true)
})

for (const installed of [false, true]) {
  test(`Codex delegation follows the ACP home multi-agent skill (installed: ${installed})`, async t => {
    const dir = scratch(t)
    const { file, argvLog } = fakeCodexBinary(dir)
    if (installed) {
      const skill = join(dir, 'skills', 'multi-agent')
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, 'SKILL.md'), '---\nname: multi-agent\ndescription: Delegate tasks\n---\nDelegate.')
    }
    const run = new CodexNativeRun({
      name: 'Codex', driver: 'codex-native', command: process.execPath, args: [file], cwd: dir,
      env: { CODEX_HOME: dir, CODEX_CONFIG: JSON.stringify({ features: { multi_agent: true } }) },
    })
    t.after(() => run.dispose())
    await run.start()
    const args = JSON.parse(readFileSync(argvLog, 'utf8').trim())
    const table = args.indexOf('features={ multi_agent = true }')
    assert.ok(table >= 0)
    for (const flag of ['features.multi_agent=false', 'features.multi_agent_v2.enabled=false', 'agents.enabled=false']) {
      if (installed) assert.ok(!args.includes(flag))
      else {
        assert.ok(args.indexOf(flag) > table)
        assert.equal(args[args.indexOf(flag) - 1], '-c')
      }
    }
  })
}

test('CodexNativeRun app-server lifecycle, Guardian mode, cards, userInput elicitation, steer, fork, compact and resume fallback', async (t) => {
  const dir = scratch(t)
  const { file, argvLog, envLog } = fakeCodexBinary(dir)
  const elicitations = []
  const run = new CodexNativeRun({
    name: 'Codex',
    driver: 'codex-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: {
      CODEX_CONFIG: JSON.stringify({ model: 'gpt-5.4', analytics_enabled: false }),
    },
    mcpServers: [{ name: 'dsh', command: process.execPath, args: ['/tmp/bridge.js'], env: [{ name: 'DSH_BRIDGE_CREDENTIAL', value: 'tok-xyz' }] }],
    botIdentity: () => 'Stay concise.',
    onElicitation: async (params) => {
      elicitations.push(params)
      return { action: 'accept', content: { color: 'Green' } }
    },
  })
  t.after(() => run.dispose())

  await run.start()
  assert.equal(run.sessionId, 'thr_1')
  assert.equal(run.option('model').options.some(o => o.value === 'gpt-5.4'), true)
  assert.equal(run.option('speed')?.currentValue, 'off')

  const argLines = readFileSync(argvLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const envLines = readFileSync(envLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(argLines[0].includes('app-server'), true)
  assert.equal(argLines[0].includes('--listen'), true)
  assert.equal(argLines[0].includes('stdio://'), true)
  assert.equal(argLines[0].join(' ').includes('tok-xyz'), false)
  assert.equal(envLines[0].CODEX_CONFIG, undefined, 'CODEX_CONFIG moved to -c argv flags')
  assert.equal(envLines[0].NO_COLOR, '1')

  // Mode 'agent' enables guardian_subagent approvalsReviewer; select model & fast mode
  await run.setMode(['agent'])
  await run.setOption('model', 'gpt-5.3-codex')
  await run.setOption('thought_level', 'high')
  await run.setOption('speed', 'on')

  const evs1 = []
  const p1 = run.prompt([{ type: 'text', text: 'hello' }])
  for (;;) {
    const ev = await run.next()
    evs1.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await p1
  assert.match(evs1.filter(e => e.type === 'text').map(e => e.text).join(''), /model=gpt-5\.3-codex effort=high tier=fast rev=guardian_subagent msg=hello/)
  assert.deepEqual(run.promptUsage.tokens, { inputTokens: 5, outputTokens: 3, cachedReadTokens: 1, totalTokens: 9 })

  // Prompt with commandExecution + Guardian review + fileChange diff + imageGeneration + requestUserInput
  const evs2 = []
  const p2 = run.prompt([{ type: 'text', text: 'GUARDIAN_AND_CARDS' }])
  for (;;) {
    const ev = await run.next()
    evs2.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await p2
  assert.equal(elicitations.length, 1)
  assert.equal(evs2.some(e => e.type === 'tool' && e.id === 'cmd_1' && run.tools.get(e.id)?.kind === 'execute'), true)
  assert.equal(run.tools.get('guardian_assessment:rev_1')?.rawOutput?.review?.status, 'approved')
  assert.equal(run.tools.get('guardian_assessment:rev_1')?.reviewed, true)
  assert.equal(run.reviews.last, 'approved')
  assert.equal(run.reviews.inRow, 0)
  assert.equal(run.reviews.denied, 0)
  assert.equal(run.tools.get('fc_1').content.some(c => c.type === 'diff' && c.path === '/tmp/out.txt'), true)
  assert.equal(run.tools.get('img_1').content.some(c => c.type === 'content' && c.content?.type === 'image'), true)
  assert.equal(evs2.filter(e => e.type === 'text').map(e => e.text).join('').includes('"color":{"answers":["Green"]}'), true)

  // Mid-turn steer
  assert.equal(run.canSteer(), false)
  const pSteer = run.prompt([{ type: 'text', text: 'WAIT_STEER' }])
  assert.equal(run.canSteer(), true)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(await run.steer([{ type: 'text', text: 'nudge' }]), true)
  const steerEvents = []
  for (;;) {
    const ev = await run.next()
    steerEvents.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pSteer
  assert.match(steerEvents.filter(e => e.type === 'text').map(e => e.text).join(''), /working:steered=nudge/)

  // Compact
  assert.equal(await run.compact(), true)

  // Fork after prompts > 0 invokes thread/fork
  const forked = await run.fork({ cwd: dir, mcpServers: [] })
  assert.match(forked, /^thr_fork_/)

  // Missing continuity resume falls back to fresh thread/start
  const fallback = new CodexNativeRun({
    name: 'Codex',
    driver: 'codex-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    continuity: { sessionId: 'missing-thread', methods: ['resume'] },
  })
  t.after(() => fallback.dispose())
  await fallback.start()
  assert.deepEqual(fallback.continuity, {
    outcome: 'fresh',
    reason: 'refused',
    method: 'resume',
    code: -32600,
    message: 'thread not found',
  })
  assert.equal(fallback.sessionId, 'thr_1')
})

test('CodexNativeRun resumes after a transient active writer refusal', async (t) => {
  const dir = scratch(t)
  const { file, rpcLog } = fakeCodexBinary(dir)
  const run = new CodexNativeRun({
    name: 'Codex',
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: { FAKE_WRITER_LOCK_FAILS: '2' },
    continuity: { sessionId: 'prior-thread', methods: ['resume'] },
    resumeWriterWaitMs: 1000,
    resumeWriterStepMs: 10,
  })
  t.after(() => run.dispose())

  await run.start()
  assert.deepEqual(run.continuity, { outcome: 'resumed', method: 'resume' })
  assert.equal(run.sessionId, 'prior-thread')
  const calls = readFileSync(rpcLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(calls.filter(call => call.method === 'thread/resume').length, 3)
})

test('CodexNativeRun opens a fresh thread after the writer retry budget expires', async (t) => {
  const dir = scratch(t)
  const { file, rpcLog } = fakeCodexBinary(dir)
  const run = new CodexNativeRun({
    name: 'Codex',
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: { FAKE_WRITER_LOCK_FAILS: '99' },
    continuity: { sessionId: 'prior-thread', methods: ['resume'] },
    resumeWriterWaitMs: 60,
    resumeWriterStepMs: 15,
  })
  t.after(() => run.dispose())

  await run.start()
  assert.deepEqual(run.continuity, {
    outcome: 'fresh',
    reason: 'refused',
    method: 'resume',
    code: -32600,
    message: 'thread prior-thread already has an active writer',
  })
  assert.equal(run.sessionId, 'thr_1')
  const calls = readFileSync(rpcLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(calls.filter(call => call.method === 'thread/resume').length > 1)
})

test('CodexNativeRun stops promptly during the writer retry wait', async (t) => {
  const dir = scratch(t)
  const { file } = fakeCodexBinary(dir)
  const controller = new AbortController()
  const retryStepMs = 1000
  const { promise: retryStarted, resolve: markRetryStarted } = Promise.withResolvers()
  let retryTimer
  let retryCleared = false
  const run = new CodexNativeRun({
    name: 'Codex',
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: { FAKE_WRITER_LOCK_FAILS: '99' },
    continuity: { sessionId: 'prior-thread', methods: ['resume'] },
    resumeWriterWaitMs: 5000,
    resumeWriterStepMs: retryStepMs,
    timers: {
      setTimeout(fn, ms) {
        const timer = setTimeout(fn, ms)
        if (ms === retryStepMs) {
          retryTimer = timer
          markRetryStarted(true)
        }
        return timer
      },
      clearTimeout(timer) {
        if (retryTimer !== undefined && timer === retryTimer) retryCleared = true
        clearTimeout(timer)
      },
    },
  })
  t.after(() => run.dispose())

  const starting = run.start({ signal: controller.signal })
  const waiting = await Promise.race([retryStarted, starting.then(() => false)])
  assert.equal(waiting, true, 'startup should wait for the thread writer to exit')
  await new Promise(resolve => setTimeout(resolve, 30))
  const abortAt = performance.now()
  controller.abort()
  await assert.rejects(starting, { code: 'acp_stopped' })
  assert.ok(performance.now() - abortAt < 500, 'Stop should interrupt the retry wait')
  assert.equal(retryCleared, true)
})

test('CodexNativeRun updates run.sessionId on profiled setSessionMode, tracks Guardian denials, and avoids external dsh fallback', async (t) => {
  const dir = scratch(t)
  const { file } = fakeCodexBinary(dir)
  const elicitations = []
  const profileMode = 'permission-profile:automagik-read-0123456789abcdef0123456789abcdef'
  const run = new CodexNativeRun({
    name: 'Codex',
    driver: 'codex-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    mcpServers: [],
    profileModes: { 'read-only': profileMode },
    onElicitation: async (params) => {
      elicitations.push(params)
      return { action: 'decline' }
    },
  })
  t.after(() => run.dispose())

  await run.start()
  assert.equal(run.sessionId, 'thr_1')

  // Switching to a permission-profile mode starts a profiled thread and updates run.sessionId
  await run.setMode([profileMode])
  assert.equal(run.sessionId, 'thr_2')

  const modeEvs = []
  const pMode = run.prompt([{ type: 'text', text: 'profile-check' }])
  for (;;) {
    const ev = await run.next()
    modeEvs.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pMode
  assert.match(modeEvs.filter(e => e.type === 'text').map(e => e.text).join(''), /thr=thr_2 .*msg=profile-check/)

  // Guardian denial updates run.reviews (denied, inRow, last)
  const denyEvs = []
  const pDeny = run.prompt([{ type: 'text', text: 'GUARDIAN_DENY' }])
  for (;;) {
    const ev = await run.next()
    denyEvs.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pDeny
  assert.equal(run.tools.get('guardian_assessment:rev_deny_1')?.rawOutput?.review?.status, 'denied')
  assert.equal(run.reviews.denied, 1)
  assert.equal(run.reviews.inRow, 1)
  assert.equal(run.reviews.last, 'denied')
  assert.equal(run.reviews.after, false)

  // Without a mounted bridge, an external MCP server named 'dsh' is NOT auto-accepted or marked bridge
  const extEvs = []
  const pExt = run.prompt([{ type: 'text', text: 'EXTERNAL_DSH_SERVER' }])
  for (;;) {
    const ev = await run.next()
    extEvs.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pExt
  assert.equal(elicitations.length, 1)
  assert.equal(elicitations[0].message, 'Allow external dsh?')
  assert.equal(extEvs.filter(e => e.type === 'text').map(e => e.text).join(''), 'elicit:{"action":"decline"}')
  assert.equal(run.tools.get('ext_dsh_1')?.bridge, undefined)
})

test('AGENTS[acp-codex] reports native driver readiness immediately when CLI exists', async (t) => {
  const dir = scratch(t)
  const cli = join(dir, 'codex')
  writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const services = {}
  const ctx = {
    logger: { warn() {}, info() {} },
    llm: { registerAdapter: () => Object.assign(() => {}, { replace() {} }), listProviders: () => ['acp-codex'].map(id => ({ id, name: id })), listModels: () => [] },
    agents: { get: () => undefined },
    get: () => undefined,
    provide: (name, value) => { services[name] = value },
    on() {},
    effect(fn) { t.after(fn()) },
    emit() {},
  }
  apply(ctx, { claude: false, codex: true }, {
    store: { binOf: () => undefined, busy: () => false, lastError: () => undefined, lastFailure: () => undefined, update: async () => {}, dispose() {} },
    find: name => (name === 'codex' ? cli : undefined),
    signedIn: async () => true,
  })
  const status = await services[SERVICE].status()
  const row = status.agents.find(a => a.id === 'acp-codex')
  assert.deepEqual(row.connector, { state: 'ready', direct: true, driver: 'codex-native' })
  assert.equal(AGENTS['acp-codex'].driver, 'codex-native')
})

test('CodexNativeRun preserves resumed threadId with permission-profile across turns, isolates MCP env from shell, filters stray turn/completed, and fails closed on throwing server requests', async (t) => {
  const dir = scratch(t)
  const { file, argvLog, rpcLog } = fakeCodexBinary(dir)
  const writeProfile = 'permission-profile:automagik-write-0123456789abcdef0123456789abcdef'
  const readProfile = 'permission-profile:automagik-read-0123456789abcdef0123456789abcdef'
  const gateProfile = 'permission-profile:automagik-gate-0123456789abcdef0123456789abcdef'
  const run = new CodexNativeRun({
    name: 'Codex',
    driver: 'codex-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: {
      CODEX_CONFIG: JSON.stringify({ shell_environment_policy: { exclude: ['CUSTOM_EXCLUDED'] } }),
    },
    mcpServers: [
      { name: 'dsh', command: process.execPath, args: ['/app/bridge.js'], env: [{ name: 'DSH_BRIDGE_CREDENTIAL', value: 'codex-bridge-secret' }, { name: 'DSH_BRIDGE_URL', value: 'http://127.0.0.1:4444' }] },
      { name: 'other', command: process.execPath, args: ['/app/other.js'], env: [{ name: 'DSH_BRIDGE_CREDENTIAL', value: 'other-secret' }] },
    ],
    continuity: { sessionId: 'thr_saved_42', methods: ['resume'] },
    profileModes: { 'workspace-write': writeProfile, 'read-only': readProfile },
  })
  run.onPermission = async () => { throw new Error('approval handler failed') }
  t.after(() => run.dispose())

  await run.start()
  assert.equal(run.continuity?.outcome, 'resumed')
  assert.equal(run.sessionId, 'thr_saved_42')

  const launchArgv = readFileSync(argvLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1)
  assert.equal(launchArgv.join(' ').includes('codex-bridge-secret'), false)
  assert.equal(launchArgv.join(' ').includes('other-secret'), false)
  const excludeArg = launchArgv.find(a => a.startsWith('shell_environment_policy=') || a.startsWith('shell_environment_policy.exclude='))
  assert.ok(excludeArg, 'shell_environment_policy must be passed to codex')
  assert.match(excludeArg, /CUSTOM_EXCLUDED/)
  assert.match(excludeArg, /DSH_BRIDGE_CREDENTIAL/)
  assert.match(excludeArg, /DSH_BRIDGE_URL/)

  // Switching to another permission-profile before prompt 1 preserves resumed threadId and omits sandbox
  await run.setMode([readProfile])
  assert.equal(run.sessionId, 'thr_saved_42')

  // F11: turn/completed for a different threadId is ignored (turn 1)
  const strayEvs = []
  const pStray = run.prompt([{ type: 'text', text: 'STRAY_THREAD_COMPLETE' }])
  for (;;) {
    const ev = await run.next()
    strayEvs.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pStray
  assert.equal(strayEvs.filter(e => e.type === 'text').map(e => e.text).join(''), 'before-after')

  // Finding 2: switching permission-profile AFTER prompts > 0 must re-apply via thread/unsubscribe + thread/resume on same threadId
  await run.setMode([gateProfile])
  assert.equal(run.sessionId, 'thr_saved_42')

  // F8: throwing onPermission responds with JSON-RPC error -32603 (fail closed) on turn 2 under gate profile
  const errEvs = []
  const pErr = run.prompt([{ type: 'text', text: 'APPROVAL_THROW' }])
  for (;;) {
    const ev = await run.next()
    errEvs.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pErr
  const errText = errEvs.filter(e => e.type === 'text').map(e => e.text).join('')
  assert.match(errText, /"code":-32603/)

  const rpcs = readFileSync(rpcLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(rpcs.some(r => r.method === 'thread/start'), false, 'resumed session must never fall back to thread/start')
  const resumes = rpcs.filter(r => r.method === 'thread/resume')
  assert.equal(resumes.length, 3)
  assert.equal(resumes[0].params.threadId, 'thr_saved_42')
  assert.equal(resumes[0].params.sandbox, undefined)
  assert.equal(resumes[0].params.config?.default_permissions, 'automagik-write-0123456789abcdef0123456789abcdef')
  assert.equal(resumes[1].params.threadId, 'thr_saved_42')
  assert.equal(resumes[1].params.sandbox, undefined)
  assert.equal(resumes[1].params.config?.default_permissions, 'automagik-read-0123456789abcdef0123456789abcdef')
  assert.equal(resumes[2].params.threadId, 'thr_saved_42')
  assert.equal(resumes[2].params.sandbox, undefined)
  assert.equal(resumes[2].params.config?.default_permissions, 'automagik-gate-0123456789abcdef0123456789abcdef')
  assert.equal(rpcs.filter(r => r.method === 'thread/unsubscribe').length, 2)
  const turnStarts = rpcs.filter(r => r.method === 'turn/start')
  assert.equal(turnStarts.length, 2)
  assert.equal(turnStarts[0].params.sandboxPolicy, undefined, 'turn/start must not override active permission profile with sandboxPolicy')
  assert.equal(turnStarts[1].params.sandboxPolicy, undefined, 'turn/start after mode switch must not override active gate profile')
})

test('CodexNativeRun: fresh-session turn-2 profile switch uses thread/unsubscribe + thread/resume and retry recovers after failure', async t => {
  const dir = scratch(t)
  const { file, rpcLog } = fakeCodexBinary(dir)
  const writeProfile = 'permission-profile:automagik-write-0123456789abcdef0123456789abcdef'
  const readProfile = 'permission-profile:automagik-read-0123456789abcdef0123456789abcdef'
  const run = new CodexNativeRun({
    name: 'Codex',
    driver: 'codex-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: { FAKE_FAIL_RESUME_ONCE: '1' },
    profileModes: {
      'workspace-write': writeProfile,
      'read-only': readProfile,
    },
    startMs: 5000,
    requestMs: 5000,
  })
  t.after(() => run.stop().catch(() => {}))

  await run.start()
  assert.equal(run.sessionId, 'thr_1')
  assert.equal(run.modes.currentModeId, writeProfile)

  // Turn 1 on fresh session (prompts transitions from 0 -> 1)
  const p1 = run.prompt([{ type: 'text', text: 'hello' }])
  for (;;) {
    const ev = await run.next()
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await p1
  assert.equal(run.prompts, 1)

  // Turn-2 profile switch fails once on thread/resume: mode stays writeProfile and activeProfileApplied resets so retry runs full unsubscribe+resume
  await assert.rejects(() => run.setMode([readProfile]), /transient resume failure/)
  assert.equal(run.modes.currentModeId, writeProfile)

  await run.setMode([readProfile])
  assert.equal(run.modes.currentModeId, readProfile)
  assert.equal(run.sessionId, 'thr_1')

  const rpcs = readFileSync(rpcLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(rpcs.filter(r => r.method === 'thread/start').length, 1, 'fresh session must never call a second thread/start on turn-2 switch')
  assert.equal(rpcs.filter(r => r.method === 'thread/unsubscribe').length, 2)
  const resumes = rpcs.filter(r => r.method === 'thread/resume')
  assert.equal(resumes.length, 2)
  assert.equal(resumes[0].params.threadId, 'thr_1')
  assert.equal(resumes[1].params.threadId, 'thr_1')
  assert.equal(resumes[1].params.config?.default_permissions, 'automagik-read-0123456789abcdef0123456789abcdef')
})

test('CodexNativeRun: propagates thread/unsubscribe error instead of swallowing it', async t => {
  const dir = scratch(t)
  const { file, rpcLog } = fakeCodexBinary(dir)
  const writeProfile = 'permission-profile:automagik-write-0123456789abcdef0123456789abcdef'
  const readProfile = 'permission-profile:automagik-read-0123456789abcdef0123456789abcdef'
  const run = new CodexNativeRun({
    name: 'Codex',
    driver: 'codex-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    env: { FAKE_FAIL_UNSUB: '1' },
    profileModes: {
      'workspace-write': writeProfile,
      'read-only': readProfile,
    },
    startMs: 5000,
    requestMs: 5000,
  })
  t.after(() => run.stop().catch(() => {}))

  await run.start()
  const p1 = run.prompt([{ type: 'text', text: 'hello' }])
  for (;;) {
    const ev = await run.next()
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await p1

  await assert.rejects(() => run.setMode([readProfile]), /unsubscribe failed/)
  assert.equal(run.modes.currentModeId, writeProfile)
  const rpcs = readFileSync(rpcLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(rpcs.some(r => r.method === 'thread/resume'), false, 'must not issue thread/resume after failed thread/unsubscribe')
})

test('CodexNativeRun: MCP collision shim uses 0700 dir, 0600 files, ELECTRON_RUN_AS_NODE, and cleans up on stop', async t => {
  const dir = scratch(t)
  const { file, argvLog, envLog } = fakeCodexBinary(dir)
  const run = new CodexNativeRun({
    name: 'Codex',
    driver: 'codex-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    mcpServers: [
      { name: 'alpha', command: process.execPath, args: ['a.js'], env: [{ name: 'SHARED_TOK', value: 'secret-one' }] },
      { name: 'beta', command: process.execPath, args: ['b.js'], env: [{ name: 'SHARED_TOK', value: 'secret-two' }] },
    ],
    startMs: 5000,
    requestMs: 5000,
  })
  t.after(() => run.stop().catch(() => {}))

  await run.start()
  const launchArgv = readFileSync(argvLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1)
  const launchEnv = readFileSync(envLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1)
  assert.equal(launchEnv.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(launchArgv.join(' ').includes('secret-one'), false)
  assert.equal(launchArgv.join(' ').includes('secret-two'), false)

  const envVarsArg = launchArgv.find(a => a.startsWith('mcp_servers.beta.env_vars='))
  assert.ok(envVarsArg && envVarsArg.includes('ELECTRON_RUN_AS_NODE'), 'collision shim must forward ELECTRON_RUN_AS_NODE')

  const argsArg = launchArgv.find(a => a.startsWith('mcp_servers.beta.args='))
  assert.ok(argsArg, 'collision shim args override must exist')
  const match = argsArg.match(/['"]([^'"]+\.mjs)['"]/)
  assert.ok(match, 'collision shim path must be recorded in args')
  const shimPath = match[1]
  const envPath = shimPath.replace(/\.mjs$/, '.env.json')
  const mcpDir = dirname(shimPath)

  assert.equal(statSync(mcpDir).mode & 0o777, 0o700)
  assert.equal(statSync(shimPath).mode & 0o777, 0o600)
  assert.equal(statSync(envPath).mode & 0o777, 0o600)
  const envCfg = JSON.parse(readFileSync(envPath, 'utf8'))
  assert.equal(envCfg.env.SHARED_TOK, 'secret-two')

  await run.stop()
  assert.equal(existsSync(mcpDir), false, 'collision shim temp dir must be cleaned up on exit/stop')
})

for (const [label, servers, table] of [
  ['no server of its own', [], 'mcp_servers={}'],
  ['one server of its own', ['personal'], 'mcp_servers={ personal = { enabled = false } }'],
]) {
  test(`#2483 CodexNativeRun: own tools off with ${label} keeps the bridge's entries after the mcp_servers table on argv`, async t => {
    const dir = scratch(t)
    const { file, argvLog } = fakeCodexBinary(dir)
    const run = new CodexNativeRun({
      name: 'Codex', driver: 'codex-native', command: process.execPath, args: [file], cwd: dir,
      env: { CODEX_CONFIG: JSON.stringify(nativeOffOverrides({ servers })) },
      mcpServers: [{ name: 'dsh', command: process.execPath, args: ['/tmp/bridge.js'], env: [{ name: 'DSH_BRIDGE_CREDENTIAL', value: 'tok-xyz' }] }],
      startMs: 5000, requestMs: 5000,
    })
    t.after(() => run.stop().catch(() => {}))
    await run.start()
    const argv = readFileSync(argvLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1)
    const at = argv.indexOf(table)
    assert.notEqual(at, -1, 'the checked table is sent as it was checked')
    assert.equal(argv.filter(a => a.startsWith('mcp_servers=')).length, 1)
    for (const key of ['command', 'args', 'env_vars', 'startup_timeout_sec', 'tool_timeout_sec']) {
      const entry = argv.findIndex(a => a.startsWith(`mcp_servers.dsh.${key}=`))
      assert.ok(entry > at, `mcp_servers.dsh.${key} comes after the whole-table override, so Codex keeps it`)
    }
    assert.equal(argv.join(' ').includes('tok-xyz'), false)
  })
}

test('#2483 CodexNativeRun: remembers the last bridge startupStatus, ignores other servers, and clears on respawn', async t => {
  const dir = scratch(t)
  const flagFile = join(dir, 'emit-status')
  writeFileSync(flagFile, '1')
  const bin = join(dir, 'fake-codex-startup-status.mjs')
  writeFileSync(bin, `
import { existsSync } from 'node:fs'
import * as readline from 'node:readline'

const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-cli/0.173.0' } })
  if (msg.method === 'model/list') return send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-6-sol', model: 'gpt-6-sol', isDefault: true }] } })
  if (msg.method === 'account/read') return send({ jsonrpc: '2.0', id: msg.id, result: { account: { email: 'fixture@example.test' }, requiresOpenaiAuth: false } })
  if (msg.method === 'thread/start') {
    if (existsSync(${JSON.stringify(flagFile)})) {
      send({ jsonrpc: '2.0', method: 'mcpServer/startupStatus/updated', params: { name: 'dsh', status: 'starting', error: null } })
      send({ jsonrpc: '2.0', method: 'mcpServer/startupStatus/updated', params: { name: 'dsh', status: 'failed', error: 'spawn ENOENT' } })
      send({ jsonrpc: '2.0', method: 'mcpServer/startupStatus/updated', params: { name: 'person_server', status: 'failed', error: 'other server' } })
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_1' }, model: 'gpt-6-sol' } })
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`)
  const mcpServers = [{ name: 'dsh', command: process.execPath, args: ['/tmp/bridge.js'] }]
  const run = new CodexNativeRun({
    name: 'Codex', driver: 'codex-native', command: process.execPath, args: [bin], cwd: dir,
    mcpServers, startMs: 5000, requestMs: 5000,
  })
  t.after(() => run.stop().catch(() => {}))
  await run.start()
  assert.deepEqual(run.bridgeStartup, { status: 'failed', error: 'spawn ENOENT' })
  rmSync(flagFile)
  await run.fork({ cwd: dir, mcpServers })
  assert.equal(run.bridgeStartup, undefined)
})

test('CodexNativeRun handles inputModalities, IMAGE_TITLE imageGeneration, model/rerouted and closeSession unsubscribe', async (t) => {
  const dir = scratch(t)
  const rpcLog = join(dir, 'driver-rpc.jsonl')
  const bin = join(dir, 'fake-codex-driver-extras.mjs')
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  writeFileSync(bin, `
import { appendFileSync } from 'node:fs'
import * as readline from 'node:readline'

const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const modalities = process.env.TEST_MODALITIES === 'text' ? ['text'] : ['text', 'image']
let turnSeq = 0
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method) appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex', version: '0.167.0' } } })
  } else if (msg.method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [
          { id: 'gpt-6-sol', model: 'gpt-6-sol', displayName: 'GPT-6 Sol', isDefault: true, inputModalities: modalities },
          { id: 'gpt-5-5', model: 'gpt-5-5', displayName: 'GPT-5.5', inputModalities: modalities },
        ],
      },
    })
  } else if (msg.method === 'account/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { account: { email: 'fixture@example.test' }, requiresOpenaiAuth: false } })
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-extras-1' }, model: 'gpt-6-sol' } })
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++turnSeq)
    const promptText = msg.params?.input?.[0]?.text ?? ''
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } })
    if (promptText === 'foreign-reroute') {
      send({ jsonrpc: '2.0', method: 'model/rerouted', params: { threadId: 'thr-other-99', toModel: 'gpt-5-5' } })
    } else if (promptText === 'draw') {
      send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: msg.params.threadId, item: { type: 'imageGeneration', id: 'ig-1', status: 'inProgress' } } })
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: msg.params.threadId, item: { type: 'imageGeneration', id: 'ig-1', status: 'completed', result: ${JSON.stringify(png)} } } })
      send({ jsonrpc: '2.0', method: 'model/rerouted', params: { threadId: msg.params.threadId, toModel: 'gpt-5-5' } })
    } else if (promptText === 'unlisted-reroute') {
      send({ jsonrpc: '2.0', method: 'model/rerouted', params: { threadId: msg.params.threadId, toModel: 'gpt-5-mini-reroute' } })
    }
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed' } } })
  } else if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`)

  const textOnly = new CodexNativeRun({
    name: 'Codex',
    command: process.execPath,
    args: [bin],
    cwd: dir,
    env: { TEST_MODALITIES: 'text' },
  })
  t.after(() => textOnly.dispose())
  await textOnly.start({ initializeOnly: true })
  assert.equal(textOnly.init.agentCapabilities.promptCapabilities.image, false)
  await textOnly.stop()

  const run = new CodexNativeRun({
    name: 'Codex',
    command: process.execPath,
    args: [bin],
    cwd: dir,
  })
  t.after(() => run.dispose())
  const updates = []
  const origUpdate = run.onUpdate.bind(run)
  run.onUpdate = (update, sid) => {
    updates.push(update)
    return origUpdate(update, sid)
  }
  const ask = async text => {
    const p = run.prompt([{ type: 'text', text }])
    for (;;) {
      const ev = await run.next()
      if (ev.type === 'end' || ev.type === 'error') break
    }
    await p
  }
  await run.start()
  assert.equal(run.init.agentCapabilities.promptCapabilities.image, true)
  assert.equal(run.option('model').currentValue, 'gpt-6-sol')

  // model/rerouted for another threadId must be ignored completely.
  await ask('foreign-reroute')
  assert.equal(updates.filter(u => u.sessionUpdate === 'config_option_update').length, 0)
  assert.equal(run.option('model').currentValue, 'gpt-6-sol')

  // model/rerouted for activeThreadId emits config_option_update without overwriting requested model.
  await ask('draw')
  const igTool = run.tools.get('ig-1')
  assert.equal(igTool.title, IMAGE_TITLE)
  assert.equal(igTool.rawOutput?.result, png)
  assert.equal(run.option('model').currentValue, 'gpt-5-5')
  assert.equal(updates.filter(u => u.sessionUpdate === 'config_option_update').length, 1)

  // Unlisted reroute target is still reflected in config_option_update, and next turn still sends gpt-6-sol.
  await ask('unlisted-reroute')
  assert.equal(run.option('model').currentValue, 'gpt-5-mini-reroute')
  assert.equal(updates.filter(u => u.sessionUpdate === 'config_option_update').length, 2)

  await ask('after-reroute')

  await run.held(() => run.conn.closeSession({ sessionId: run.sessionId }))
  const rpcs = readFileSync(rpcLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const turnStarts = rpcs.filter(r => r.method === 'turn/start')
  assert.equal(turnStarts.length, 4)
  assert.deepEqual(turnStarts.map(r => r.params?.model), ['gpt-6-sol', 'gpt-6-sol', 'gpt-6-sol', 'gpt-6-sol'])
  assert.ok(rpcs.some(r => r.method === 'thread/unsubscribe' && r.params?.threadId === 'thr-extras-1'))
  await run.stop()
})
