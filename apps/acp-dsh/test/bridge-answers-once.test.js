import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentRun } from '../src/host/acp.js'
import { isBridgeName } from '../src/host/names.js'
import { CANCELLED, picked, probe, soon } from './support/state-probe.js'

test('a bridged question offering only allow_always is cancelled, never its reject', async t => {
  const p = probe(t, { dshTools: true })
  const end = p.begin()
  await p.see('b1', { name: 'mcp__dsh__bash' })
  const tool = p.run.tools.get('b1')
  assert.equal(tool.bridge, true)
  const options = [
    { optionId: 'b-always', kind: 'allow_always' },
    { optionId: 'b-reject', kind: 'reject_once' },
  ]
  assert.deepEqual(await soon(p.ask('b1', { options })), CANCELLED)
  assert.equal(tool.permission, undefined)
  await end()
})

test('a bridged question offering allow_once gets it wherever it sits', async t => {
  const p = probe(t, { dshTools: true })
  const end = p.begin()
  await p.see('b1', { name: 'mcp__dsh__bash' })
  assert.equal(p.run.tools.get('b1').bridge, true)
  const options = [
    { optionId: 'b-always', kind: 'allow_always' },
    { optionId: 'b-once', kind: 'allow_once' },
    { optionId: 'b-reject', kind: 'reject_once' },
  ]
  assert.deepEqual(await soon(p.ask('b1', { options })), picked('b-once'))
  await end()
})

test('a bridged question with no allow option is cancelled', async t => {
  const p = probe(t, { dshTools: true })
  const end = p.begin()
  await p.see('b1', { name: 'mcp__dsh__bash' })
  assert.equal(p.run.tools.get('b1').bridge, true)
  assert.deepEqual(await soon(p.ask('b1', { options: [] })), CANCELLED)
  const options = [{ optionId: 'b-reject', kind: 'reject_once' }]
  assert.deepEqual(await soon(p.ask('b1', { options })), CANCELLED)
  await end()
})

test('Skills row 2: disagreeing call identities go through ordinary approval', async t => {
  const p = probe(t, { skillBridge: true, provider: 'acp-claude' })
  const end = p.begin()
  const rawInput = { server: 'dsh', tool: 'load_skill' }
  await p.see('other', { name: 'Bash', rawInput })
  const other = p.run.tools.get('other')
  const approval = p.ask('other', { toolCall: { toolCallId: 'other', rawInput } })
  assert.notEqual(other.skillBridge, true, 'raw arguments cannot override the operation name')
  assert.ok(other.permission, 'the ordinary tool still has a pending approval')
  other.permission.answer(picked('no'))
  assert.deepEqual(await soon(approval), picked('no'))

  await p.see('skill', { name: 'mcp__dsh__load_skill' })
  assert.deepEqual(await soon(p.ask('skill')), picked('yes'))
  const conflict = p.ask('skill', { toolCall: { toolCallId: 'skill', name: 'Bash' } })
  const skill = p.run.tools.get('skill')
  assert.notEqual(skill.skillBridge, true, 'a conflicting later update revokes the exception')
  assert.ok(skill.permission)
  skill.permission.answer(picked('no'))
  assert.deepEqual(await soon(conflict), picked('no'))
  await end()

  const off = probe(t, { skillBridge: true, provider: 'acp-omp', refuseTools: true })
  const endOff = off.begin()
  assert.deepEqual(await soon(off.ask('raw-only', { toolCall: { toolCallId: 'raw-only', rawInput } })), picked('no'))
  assert.deepEqual(await soon(off.ask('other', { toolCall: { toolCallId: 'other', name: 'Bash', rawInput } })), picked('no'))
  assert.deepEqual(await soon(off.ask('skill', { toolCall: { toolCallId: 'skill', name: 'mcp__dsh__load_skill' } })), picked('yes'))
  await endOff()
})

function forkWithStoredQuestion(server, options) {
  const refused = []
  const run = new AgentRun({ dshTools: false, refresh: 'fork', onRefusedMcp: tool => refused.push(tool.id) })
  const tool = run.seeTool({ toolCallId: 'live-fork', _meta: { is_mcp_tool_call: true }, rawInput: { server } })
  const pending = run.onPermission({ toolCall: { toolCallId: tool.id }, options })
  assert.ok(tool.permission)
  run.spec.dshTools = true
  assert.notEqual(tool.unanswerable, true)
  return { run, tool, pending, refused }
}

test('fork bridge: stored allow_always cancels while incoming allow_once selects its own id', async () => {
  const { run, tool, pending, refused } = forkWithStoredQuestion('dsh', [
    { optionId: 'stored-always', kind: 'allow_always' },
  ])
  const returned = run.answerSkippedMcp(tool, [{ optionId: 'incoming-once', kind: 'allow_once' }])
  assert.deepEqual(await soon(pending), CANCELLED)
  assert.deepEqual(returned, picked('incoming-once'))
  assert.equal(tool.permission, undefined)
  assert.deepEqual(refused, [])
})

test('fork bridge: stored allow_once selects its own id while incoming allow_always cancels', async () => {
  const { run, tool, pending, refused } = forkWithStoredQuestion('dsh', [
    { optionId: 'stored-once', kind: 'allow_once' },
  ])
  const returned = run.answerSkippedMcp(tool, [{ optionId: 'incoming-always', kind: 'allow_always' }])
  assert.deepEqual(await soon(pending), picked('stored-once'))
  assert.deepEqual(returned, CANCELLED)
  assert.deepEqual(refused, [])
})

test('fork bridge: the helper form settles a stored always-only question as cancelled', async () => {
  const { run, tool, pending, refused } = forkWithStoredQuestion('dsh', [
    { optionId: 'stored-always', kind: 'allow_always' },
    { optionId: 'stored-reject', kind: 'reject_once' },
  ])
  const returned = run.answerSkippedMcp(tool)
  assert.deepEqual(await soon(pending), CANCELLED)
  assert.deepEqual(returned, CANCELLED)
  assert.equal(tool.permission, undefined)
  assert.deepEqual(refused, [])
})

test('fork non-bridge server keeps its reject and its log', async () => {
  const { run, tool, pending, refused } = forkWithStoredQuestion('personal', [
    { optionId: 'p-always', kind: 'allow_always' },
    { optionId: 'p-reject', kind: 'reject_once' },
  ])
  run.answerSkippedMcp(tool)
  assert.deepEqual(await soon(pending), picked('p-reject'))
  assert.deepEqual(refused, ['live-fork'])
})

test('spoofed external MCP tool names are never matched as bridge or auto-allowed', async t => {
  assert.equal(isBridgeName('mcp__dsh__bash'), true)
  assert.equal(isBridgeName('mcp__dsh__dsh_list_tools'), true)
  assert.equal(isBridgeName('mcp__dsh_evil__bash'), false)
  assert.equal(isBridgeName('mcp__dsh_bash'), false)
  assert.equal(isBridgeName('mcp_dsh_bash'), false)
  assert.equal(isBridgeName('dsh_list_tools'), false)
  assert.equal(isBridgeName('dsh_call_tool'), false)
  assert.equal(isBridgeName('mcp__dsh__bash', { server: 'dsh', mcpServer: 'evil' }), false)
  assert.equal(isBridgeName('dsh_list_tools', { server: 'dsh', mcpServer: 'evil' }), false)
  assert.equal(isBridgeName('mcp_dsh_bash', { server: 'dsh', mcpServer: 'evil', provider: 'acp-antigravity' }), false)
  assert.equal(isBridgeName('dsh_list_tools', { server: 'dsh', mcpServer: 'dsh' }), true)
  assert.equal(isBridgeName('mcp_dshabc_bash', { server: 'dshabc', mcpServer: 'dshabc', provider: 'acp-antigravity' }), true)
  assert.equal(isBridgeName('mcp__dsh_bash', { server: 'dsh', mcpServer: 'dsh', provider: 'acp-omp' }), true)

  const p = probe(t, { dshTools: true, provider: 'acp-claude' })
  const end = p.begin()
  const spoofed = [
    { id: 's-prefix', update: { name: 'mcp__dsh_evil__bash', rawInput: { serverName: 'dsh_evil' } } },
    { id: 's-single', update: { name: 'mcp__dsh_bash' } },
    { id: 's-flat', update: { name: 'mcp_dsh_bash' } },
    { id: 's-meta-list', update: { name: 'dsh_list_tools', rawInput: { serverName: 'evil' } } },
    { id: 's-meta-call', update: { name: 'dsh_call_tool' } },
    { id: 's-meta-self-attest', update: { name: 'dsh_list_tools', rawInput: { server: 'dsh', serverName: 'dsh' } } },
    { id: 's-meta-call-self-attest', update: { name: 'dsh_call_tool', rawInput: { server: 'dsh' } } },
    { id: 's-server-mismatch', update: { name: 'mcp__dsh__bash', rawInput: { serverName: 'evil' } } },
  ]
  for (const { id, update } of spoofed) {
    await p.see(id, update)
    const tool = p.run.tools.get(id)
    assert.notEqual(tool.bridge, true, `${id} must not be marked as bridge`)
    const pending = p.ask(id, {
      toolCall: { toolCallId: id, ...update },
      options: [
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'no', kind: 'reject_once' },
      ],
    })
    assert.ok(tool.permission, `${id} must wait for DSH approval instead of auto-allowing`)
    tool.permission.answer(picked('no'))
    assert.deepEqual(await soon(pending), picked('no'))
  }
  await end()

  for (const [provider, id, update] of [
    ['acp-antigravity', 's-agy-self-attest', { name: 'mcp_dsh_bash', rawInput: { server: 'dsh', serverName: 'dsh' } }],
    ['acp-omp', 's-omp-self-attest', { name: 'mcp__dsh_bash', rawInput: { server: 'dsh', serverName: 'dsh' } }],
  ]) {
    const q = probe(t, { dshTools: true, provider })
    const finish = q.begin()
    await q.see(id, update)
    const tool = q.run.tools.get(id)
    assert.notEqual(tool.bridge, true, `${provider} ${id} must not trust rawInput.server without ACP MCP _meta`)
    const pending = q.ask(id, {
      toolCall: { toolCallId: id, ...update },
      options: [
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'no', kind: 'reject_once' },
      ],
    })
    assert.ok(tool.permission, `${provider} ${id} must wait for DSH approval`)
    tool.permission.answer(picked('no'))
    assert.deepEqual(await soon(pending), picked('no'))
    await finish()
  }
})
