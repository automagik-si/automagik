// Phase 2 tests for the native Claude Code stream-json driver (claude-native.js).
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { Session } from '@deepseek-ai/dsh-session'
import { AGENTS } from '../src/host/agents.js'
import { AgentRun } from '../src/host/acp.js'
import { apply, SERVICE } from '../index.js'
import { AcpAdapter } from '../src/host/adapter.js'
import { Backchannel } from '../src/host/backchannel.js'
import {
  APPEND_SYSTEM_PROMPT_INLINE_MAX_POSIX,
  APPEND_SYSTEM_PROMPT_INLINE_MAX_WIN32,
  ClaudeNativeRun,
  appendSystemPromptLimit,
  classifyClaudeFailure,
  claudeToolDiffs,
  claudeToolKind,
  claudeToolLocations,
  claudeToolTitle,
  mcpServersConfig,
  toClaudePromptBlocks,
} from '../src/host/claude-native.js'
import { isAuthRequired } from '../src/host/names.js'
import { usageLimitOf } from '../src/host/usage-limit.js'

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-claude-native-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeClaudeBinary(dir) {
  const file = join(dir, 'fake-claude-stream.mjs')
  const argvLog = join(dir, 'argv.jsonl')
  const mcpLog = join(dir, 'mcp.jsonl')
  writeFileSync(file, `
import { appendFileSync, readFileSync, statSync } from 'node:fs'
import * as readline from 'node:readline'

appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
const mcpIdx = process.argv.indexOf('--mcp-config')
if (mcpIdx >= 0 && process.argv[mcpIdx + 1]) {
  const path = process.argv[mcpIdx + 1]
  appendFileSync(${JSON.stringify(mcpLog)}, JSON.stringify({
    path,
    mode: statSync(path).mode & 0o777,
    config: JSON.parse(readFileSync(path, 'utf8')),
  }) + '\\n')
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('close', () => process.exit(0))
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const sessionId = (() => {
  const idx = process.argv.indexOf('--session-id')
  return idx >= 0 ? process.argv[idx + 1] : 'sess-default'
})()
const resumeIdx = process.argv.indexOf('--resume')
const resumeTarget = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : undefined
const isFork = process.argv.includes('--fork-session')
let mode = 'default'
let model = 'claude-sonnet-4-6'
let fast = 'off'
let ctrlSeq = 0
let sawInterrupt = false

let ignoreInterrupt = false
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'control_request') {
    const req = msg.request || {}
    if (req.subtype === 'initialize') {
      if (resumeTarget === 'missing-session-id') {
        send({ type: 'result', is_error: true, startup_failure_reason: 'resume_target_not_found', errors: ['No conversation found'] })
        setTimeout(() => process.exit(1), 10)
        return
      }
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            commands: [{ name: 'compact', description: 'Compact' }, { name: 'review', description: 'Review' }],
            models: [
              { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'], supportsFastMode: true },
              { value: 'claude-opus-4-6', displayName: 'Opus 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'], supportsFastMode: true },
            ],
            fast_mode_state: fast,
            current_permission_mode: mode,
          },
        },
      })
      return
    }
    if (req.subtype === 'set_model') {
      model = req.model
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
      return
    }
    if (req.subtype === 'set_permission_mode') {
      mode = req.mode
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
      return
    }
    if (req.subtype === 'apply_flag_settings') {
      if (req.settings?.fastMode === true) fast = 'on'
      if (req.settings?.fastMode === false) fast = 'off'
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
      return
    }
    if (req.subtype === 'interrupt') {
      sawInterrupt = true
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
      if (!ignoreInterrupt) send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'interrupted', result: '' })
      return
    }
  }
  if (msg.type === 'user') {
    const content = msg.message?.content
    const text = Array.isArray(content) ? content.map(b => b.text || '').join('') : String(content || '')
    if (text === 'hello') send({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.72 } })
    if (text === '/compact') {
      send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } })
      send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'Compacted' })
      return
    }
    if (text.startsWith('STEER:')) {
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '[steered:' + text.slice(6) + ']' } } })
      return
    }
    if (text === 'HANG_SILENT') {
      ignoreInterrupt = true
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      return
    }
    if (text === 'HANG_AFTER_TEXT') {
      ignoreInterrupt = true
      send({ type: 'stream_event', uuid: 'ev_1', event: { type: 'message_start', message: { id: 'msg_hang', model } } })
      send({ type: 'stream_event', uuid: 'ev_2', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial-text' } } })
      send({ type: 'stream_event', uuid: 'ev_3', event: { type: 'message_stop' } })
      return
    }
    if (text === 'SLOW_STOP_HOOK') {
      send({ type: 'stream_event', uuid: 'sh_1', event: { type: 'message_start', message: { id: 'msg_hook', model } } })
      send({ type: 'stream_event', uuid: 'sh_2', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hook-ok' } } })
      send({ type: 'stream_event', uuid: 'sh_3', event: { type: 'message_stop' } })
      send({ type: 'system', subtype: 'hook_started', hook_id: 'stop_1', hook_name: 'Stop' })
      setTimeout(() => {
        send({ type: 'system', subtype: 'hook_response', hook_id: 'stop_1', hook_name: 'Stop', outcome: 'success' })
        send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: sawInterrupt ? 'INTERRUPTED' : 'CLEAN' })
      }, 120)
      return
    }
    if (text === 'REALISTIC_STREAM_AND_ASSISTANT') {
      send({ type: 'stream_event', uuid: 'u_start', event: { type: 'message_start', message: { id: 'msg_real_1', model } } })
      send({ type: 'stream_event', uuid: 'u_t_start', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } })
      send({ type: 'stream_event', uuid: 'u_t_d1', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reason-' } } })
      send({ type: 'stream_event', uuid: 'u_t_d2', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step' } } })
      send({ type: 'stream_event', uuid: 'u_t_stop', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', uuid: 'u_x_start', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', uuid: 'u_x_d1', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello ' } } })
      send({ type: 'stream_event', uuid: 'u_x_d2', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'world!' } } })
      send({ type: 'stream_event', uuid: 'u_x_stop', event: { type: 'content_block_stop', index: 1 } })
      send({ type: 'stream_event', uuid: 'u_md', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } })
      send({ type: 'stream_event', uuid: 'u_ms', event: { type: 'message_stop' } })
      send({
        type: 'assistant',
        uuid: 'u_asst_final',
        message: {
          id: 'msg_real_1',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [
            { type: 'thinking', thinking: 'reason-step' },
            { type: 'text', text: 'Hello world!' },
          ],
        },
      })
      send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 3 } })
      return
    }
    if (text === 'UNKNOWN_CONTROL') {
      const unkId = 'unk_' + (++ctrlSeq)
      send({ type: 'control_request', request_id: unkId, request: { subtype: 'future_unknown_subtype', tool_name: 'Bash' } })
      const onUnk = raw => {
        if (!raw.trim()) return
        const reply = JSON.parse(raw)
        if (reply.type === 'control_response' && reply.response?.request_id === unkId) {
          rl.removeListener('line', onUnk)
          send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ctrl:' + JSON.stringify(reply.response) } } })
          send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' })
        }
      }
      rl.on('line', onUnk)
      return
    }
    if (text === 'PERM_CANCEL_REQUEST') {
      const cancelId = 'perm_cancel_' + (++ctrlSeq)
      let leakedReply = false
      const watchReply = raw => {
        if (!raw.trim()) return
        const parsed = JSON.parse(raw)
        if (parsed.type === 'control_response' && parsed.response?.request_id === cancelId) leakedReply = true
      }
      rl.on('line', watchReply)
      send({
        type: 'control_request',
        request_id: cancelId,
        request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu_cancel_1', input: { command: 'ls' } },
      })
      setTimeout(() => {
        send({ type: 'control_cancel_request', request_id: cancelId })
        setTimeout(() => {
          rl.removeListener('line', watchReply)
          send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cancelled_leaked:' + leakedReply } } })
          send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' })
        }, 40)
      }, 20)
      return
    }
    if (text === 'PERM_THROW' || text === 'ASK_THROW') {
      const reqId = 'err_' + (++ctrlSeq)
      send({
        type: 'control_request',
        request_id: reqId,
        request: text === 'ASK_THROW'
          ? { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu_ask_err', input: { questions: [{ question: 'Pick?', header: 'Pick' }] } }
          : { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu_bash_err', input: { command: 'ls' } },
      })
      const onReply = raw => {
        if (!raw.trim()) return
        const reply = JSON.parse(raw)
        if (reply.type === 'control_response' && reply.response?.request_id === reqId) {
          rl.removeListener('line', onReply)
          send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'reply:' + JSON.stringify(reply.response?.response) } } })
          send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' })
        }
      }
      rl.on('line', onReply)
      return
    }
    if (text === 'TOOL_THEN_DELAYED_TEXT') {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_t1', model } } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_delay', name: 'Read', input: {} } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'assistant', message: { id: 'msg_t1', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_delay', name: 'Read', input: { file_path: '/tmp/x' } }] } })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_delay', content: 'ok' }] } })
      setTimeout(() => {
        send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_t2', model } } })
        send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'delayed-ok' } } })
        send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } })
        send({ type: 'stream_event', event: { type: 'message_stop' } })
        send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
      }, 120)
      return
    }
    if (text === 'STREAM_TODOWRITE') {
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_todo', model } } })
      send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_todo_stream', name: 'TodoWrite', input: {} } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"todos":[{"content":"Verify streaming","status":"in_progress"}]}' } } })
      send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'assistant', message: { id: 'msg_todo', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_todo_stream', name: 'TodoWrite', input: { todos: [{ content: 'Verify streaming', status: 'in_progress' }] } }] } })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_todo_stream', content: 'Todos have been modified successfully' }] } })
      send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_todo_2', model } } })
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'todo-done' } } })
      send({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } })
      send({ type: 'stream_event', event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
      return
    }
    if (text === 'RUN_TOOLS') {
      const reqId = 'perm_' + (++ctrlSeq)
      send({
        type: 'assistant',
        message: {
          id: 'msg_tools',
          content: [
            { type: 'tool_use', id: 'tu_edit', name: 'Edit', input: { file_path: '/tmp/demo.js', old_string: 'a', new_string: 'b' } },
            { type: 'tool_use', id: 'tu_todo', name: 'TodoWrite', input: { todos: [{ content: 'Check tests', status: 'in_progress', priority: 'high' }] } },
            { type: 'tool_use', id: 'tu_sub', name: 'Agent', input: { description: 'Inspect worker' } },
            { type: 'tool_use', id: 'tu_ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Pick color', header: 'Color', options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }], multiSelect: false }] } },
          ],
        },
      })
      send({ type: 'system', subtype: 'task_started', task_id: 'task_1', tool_use_id: 'tu_sub', description: 'Worker child', task_type: 'general-purpose' })
      send({ type: 'system', subtype: 'task_progress', task_id: 'task_1', tool_use_id: 'tu_sub', description: 'Halfway' })
      send({
        type: 'control_request',
        request_id: reqId,
        request: { subtype: 'can_use_tool', tool_name: 'Edit', tool_use_id: 'tu_edit', input: { file_path: '/tmp/demo.js', old_string: 'a', new_string: 'b' } },
      })
      const onControl = raw => {
        if (!raw.trim()) return
        const reply = JSON.parse(raw)
        if (reply.type === 'control_response' && reply.response?.request_id === reqId) {
          rl.removeListener('line', onControl)
          const behavior = reply.response?.response?.behavior
          send({
            type: 'user',
            message: { content: [
              { type: 'tool_result', tool_use_id: 'tu_edit', content: behavior === 'allow' ? 'Edited' : 'Denied', is_error: behavior !== 'allow' },
              { type: 'tool_result', tool_use_id: 'tu_todo', content: 'Todos updated' },
            ] },
          })
          send({ type: 'system', subtype: 'task_notification', task_id: 'task_1', tool_use_id: 'tu_sub', status: 'completed', summary: 'Worker done' })
          const askId = 'ask_' + (++ctrlSeq)
          send({
            type: 'control_request',
            request_id: askId,
            request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tu_ask', input: { questions: [{ question: 'Pick color', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }] } },
          })
          const onAsk = rawAsk => {
            if (!rawAsk.trim()) return
            const askReply = JSON.parse(rawAsk)
            if (askReply.type === 'control_response' && askReply.response?.request_id === askId) {
              rl.removeListener('line', onAsk)
              const answers = askReply.response?.response?.updatedInput?.answers ?? {}
              send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Color:' + JSON.stringify(answers) } } })
              send({
                type: 'result',
                subtype: 'success',
                is_error: false,
                stop_reason: 'end_turn',
                usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, output_tokens_details: { thinking_tokens: 3 } },
              })
            }
          }
          rl.on('line', onAsk)
        }
      }
      rl.on('line', onControl)
      return
    }
    if (text === 'WAIT_STEER') {
      send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working:' } } })
      setTimeout(() => {
        send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 2 } })
      }, 120)
      return
    }
    send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } } })
    send({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: \`session=\${sessionId} fork=\${isFork} model=\${model} mode=\${mode} fast=\${fast} text=\${text}\` } },
    })
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      usage: { input_tokens: 12, output_tokens: 6, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    })
  }
})
`)
  return { file, argvLog, mcpLog }
}

test('claude-native pure helpers cover limits, MCP config, tool mapping, prompt blocks and error classes', () => {
  assert.equal(appendSystemPromptLimit('linux'), APPEND_SYSTEM_PROMPT_INLINE_MAX_POSIX)
  assert.equal(appendSystemPromptLimit('win32'), APPEND_SYSTEM_PROMPT_INLINE_MAX_WIN32)
  assert.deepEqual(mcpServersConfig([
    { name: 'dsh', httpUrl: 'http://127.0.0.1:1234/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
    { type: 'http', name: 'dsh_url', url: 'http://127.0.0.1:4321/mcp', headers: { Authorization: 'Bearer urltok' } },
    { name: 'local', command: 'node', args: ['s.js'], env: [{ name: 'KEY', value: 'VAL' }] },
  ]), {
    mcpServers: {
      dsh: { type: 'http', url: 'http://127.0.0.1:1234/mcp', headers: { Authorization: 'Bearer tok' } },
      dsh_url: { type: 'http', url: 'http://127.0.0.1:4321/mcp', headers: { Authorization: 'Bearer urltok' } },
      local: { command: 'node', args: ['s.js'], env: { KEY: 'VAL' } },
    },
  })
  assert.equal(claudeToolKind('Bash'), 'execute')
  assert.equal(claudeToolKind('Read'), 'read')
  assert.equal(claudeToolKind('Grep'), 'search')
  assert.equal(claudeToolKind('Edit'), 'edit')
  assert.equal(claudeToolKind('WebFetch'), 'fetch')
  assert.equal(claudeToolTitle('Bash', { description: 'List files', command: 'ls' }), 'List files')
  assert.deepEqual(claudeToolLocations('Read', { file_path: '/tmp/a.js', line: 12 }), [{ path: '/tmp/a.js', line: 12 }])
  assert.deepEqual(claudeToolDiffs('MultiEdit', { file_path: '/tmp/a.js', edits: [{ old_string: 'x', new_string: 'y' }] }), [
    { type: 'diff', path: '/tmp/a.js', oldText: 'x', newText: 'y' },
  ])
  assert.deepEqual(toClaudePromptBlocks([
    { type: 'text', text: 'hi' },
    { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' },
    { type: 'resource', resource: { text: 'ctx' } },
  ]), [
    { type: 'text', text: 'hi' },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
    { type: 'text', text: 'ctx' },
  ])
  assert.equal(usageLimitOf('acp-claude', classifyClaudeFailure({ error_kind: 'rate_limit', errors: ['Hit your limit'] })), true)
  assert.equal(isAuthRequired(classifyClaudeFailure({ errors: ['Not logged in; please run /login'] })), true)
})

test('ClaudeNativeRun persistent stream-json lifecycle, steering, fork, compact, tools, workers, TodoWrite, elicitation and usage', async (t) => {
  const dir = scratch(t)
  const { file, argvLog, mcpLog } = fakeClaudeBinary(dir)
  const promptText = 'X'.repeat(APPEND_SYSTEM_PROMPT_INLINE_MAX_POSIX + 10)
  const elicitations = []
  const limits = []
  const run = new ClaudeNativeRun({
    onRateLimit: info => limits.push(info),
    name: 'Claude Code',
    driver: 'claude-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    extraDirs: ['/tmp/extra-dir'],
    sessionMeta: { disableBuiltInTools: true },
    mcpServers: [{
      name: 'dsh',
      command: process.execPath,
      args: ['/tmp/bridge.js', '--server-name', 'dsh'],
      env: [{ name: 'DSH_BRIDGE_CREDENTIAL', value: 'secret' }, { name: 'DSH_BRIDGE_URL', value: 'http://127.0.0.1:9999/mcp' }],
    }],
    botIdentity: () => promptText,
    onElicitation: async (params) => {
      elicitations.push(params)
      return { action: 'accept', content: { q_0: 'Blue' } }
    },
  })
  t.after(() => run.dispose())

  await run.start()
  assert.equal(typeof run.sessionId, 'string')
  assert.deepEqual(run.availableCommands, ['compact', 'review'])
  const modelOpt = run.option('model')
  assert.equal(modelOpt.options.some(o => o.value === 'claude-opus-4-6'), true)
  const fastOpt = run.option('speed')
  assert.equal(fastOpt?.currentValue, 'off')

  const launchedArgs = readFileSync(argvLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(launchedArgs.length, 1, 'newSession must not unnecessarily respawn')
  const first = launchedArgs[0]
  assert.equal(first.includes('--print'), true)
  assert.equal(first.includes('--input-format'), true)
  assert.equal(first.includes('--output-format'), true)
  assert.equal(first.includes('--permission-prompt-tool'), true)
  assert.equal(first.includes('--tools'), true)
  assert.equal(first[first.indexOf('--tools') + 1], '')
  assert.equal(first.includes('--append-system-prompt-file'), true, 'over 64KB prompt uses file')
  assert.equal(first.includes('--add-dir'), true)
  assert.equal(first.includes('--mcp-config'), true)
  const mcpArg = first[first.indexOf('--mcp-config') + 1]
  assert.equal(first.join(' ').includes('DSH_BRIDGE_CREDENTIAL'), false, 'credential key must not appear in argv')
  assert.equal(first.join(' ').includes('secret'), false, 'credential secret must not appear in argv')
  assert.match(mcpArg, /mcp-config\.json$/)
  const mcpLogged = JSON.parse(readFileSync(mcpLog, 'utf8').trim().split('\n')[0])
  if (process.platform !== 'win32') assert.equal(mcpLogged.mode, 0o600)
  assert.deepEqual(mcpLogged.config, {
    mcpServers: {
      dsh: {
        command: process.execPath,
        args: ['/tmp/bridge.js', '--server-name', 'dsh'],
        env: { DSH_BRIDGE_CREDENTIAL: 'secret', DSH_BRIDGE_URL: 'http://127.0.0.1:9999/mcp' },
      },
    },
  })

  await run.setOption('model', 'claude-opus-4-6')
  await run.setOption('speed', 'on')
  await run.setMode(['acceptEdits'])

  // Turn 1: prompt + streaming + usage
  const events1 = []
  const p1 = run.prompt([{ type: 'text', text: 'hello' }])
  for (;;) {
    const ev = await run.next()
    events1.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await p1
  assert.deepEqual(limits, [{ rateLimitType: 'five_hour', utilization: 0.72 }])
  assert.doesNotMatch(JSON.stringify(events1), /utilization|rate_limit_event/)
  const out1 = events1.filter(e => e.type === 'text').map(e => e.text).join('')
  assert.match(out1, /model=claude-opus-4-6 mode=acceptEdits fast=on text=hello/)
  assert.deepEqual(run.promptUsage.tokens, {
    inputTokens: 12,
    outputTokens: 6,
    cachedReadTokens: 3,
    cachedWriteTokens: 2,
    totalTokens: 23,
  })

  // Turn 2: tool diffs, TodoWrite plan, subagent worker tree, can_use_tool approval, AskUserQuestion elicitation
  const events2 = []
  let approved = false
  const approveEdit = () => {
    const editTool = run.tools.get('tu_edit')
    if (!approved && editTool?.permission) {
      approved = true
      const allow = editTool.permission.options.find(o => o.kind === 'allow_once')
      editTool.permission.answer({ outcome: { outcome: 'selected', optionId: allow.optionId } })
    }
  }
  run.askListeners.add(approveEdit)
  t.after(() => run.askListeners.delete(approveEdit))
  const p2 = run.prompt([{ type: 'text', text: 'RUN_TOOLS' }])
  for (;;) {
    const ev = await run.next()
    events2.push(ev)
    approveEdit()
    if (ev.type === 'end' || ev.type === 'error') break
  }
  run.askListeners.delete(approveEdit)
  await p2
  assert.equal(approved, true)
  assert.equal(elicitations.length, 1)
  assert.equal(events2.some(e => e.type === 'plan' && e.change?.entries?.[0]?.content === 'Check tests'), true)
  assert.equal(events2.filter(e => e.type === 'text').map(e => e.text).join('').includes('Color:{"Pick color":"Blue"}'), true)
  assert.equal(run.tools.get('tu_edit').content.some(c => c.type === 'diff' && c.newText === 'b'), true)
  assert.equal(run.tools.has('tu_todo'), false, 'TodoWrite must not leave a tool or phantom card')
  assert.equal(run.workers().some(w => w.id === 'tu_sub' && w.state === 'done'), true)

  // Mid-turn steer
  assert.equal(run.canSteer(), false)
  const pSteer = run.prompt([{ type: 'text', text: 'WAIT_STEER' }])
  assert.equal(run.canSteer(), true)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(await run.steer([{ type: 'text', text: 'STEER:adjust' }]), true)
  const steerEvents = []
  for (;;) {
    const ev = await run.next()
    steerEvents.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pSteer
  assert.match(steerEvents.filter(e => e.type === 'text').map(e => e.text).join(''), /working:\[steered:adjust\]/)

  // Compact
  assert.equal(await run.compact(), true)

  // Fork
  const originalSession = run.sessionId
  const forkedId = await run.fork({ cwd: dir, mcpServers: [] })
  assert.notEqual(forkedId, originalSession)
  const afterArgs = readFileSync(argvLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const forkCall = afterArgs.at(-1)
  assert.equal(forkCall.includes('--fork-session'), true)
  assert.equal(forkCall.includes('--resume'), true)
  assert.equal(forkCall[forkCall.indexOf('--resume') + 1], originalSession)
  run.dispose()
  assert.equal(existsSync(mcpArg), false, 'mcp-config temp file cleaned up on dispose')
})

test('ClaudeNativeRun missing-resume falls back to fresh session and hang recovery rejects after abort timeout', async (t) => {
  const dir = scratch(t)
  const { file } = fakeClaudeBinary(dir)

  // Missing resume target -> continuity.outcome === 'fresh'
  const resumed = new ClaudeNativeRun({
    name: 'Claude Code',
    driver: 'claude-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    continuity: { sessionId: 'missing-session-id', methods: ['resume'] },
  })
  t.after(() => resumed.dispose())
  await resumed.start()
  assert.equal(resumed.continuity?.outcome, 'fresh')
  assert.equal(typeof resumed.sessionId, 'string')
  assert.notEqual(resumed.sessionId, 'missing-session-id')

  // Hang recovery: short abort threshold simulates missing-result timeout
  const hung = new ClaudeNativeRun({
    name: 'Claude Code',
    driver: 'claude-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    hangAbortMs: 90,
  })
  t.after(() => hung.dispose())
  await hung.start()
  const pHang = hung.prompt([{ type: 'text', text: 'HANG_SILENT' }])
  const hangEvents = []
  for (;;) {
    const ev = await hung.next()
    hangEvents.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pHang
  const hangErr = hangEvents.find(e => e.type === 'error')
  assert.ok(hangErr, 'expected error event when result never arrives')
  assert.match(hangErr.message, /did not emit a result/)
  assert.equal(hangErr.code, 'claude_missing_result')
})

test('ClaudeNativeRun hang recovery rejects after streamed text without interrupting Stop hooks', async (t) => {
  const dir = scratch(t)
  const { file } = fakeClaudeBinary(dir)
  const run = new ClaudeNativeRun({
    name: 'Claude Code',
    driver: 'claude-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    hangAbortMs: 70,
  })
  t.after(() => run.dispose())
  await run.start()

  // Slow Stop hook (> hangAbortMs) must not be interrupted or aborted
  const hookEvents = []
  const pHook = run.prompt([{ type: 'text', text: 'SLOW_STOP_HOOK' }])
  for (;;) {
    const ev = await run.next()
    hookEvents.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pHook
  assert.equal(hookEvents.some(e => e.type === 'error'), false, 'active Stop hook must finish cleanly')
  assert.equal(hookEvents.filter(e => e.type === 'text').map(e => e.text).join(''), 'hook-ok')

  // Missing result even after partial text must reject with claude_missing_result (never end_turn)
  const pHangText = run.prompt([{ type: 'text', text: 'HANG_AFTER_TEXT' }])
  const events = []
  for (;;) {
    const ev = await run.next()
    events.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pHangText
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), 'partial-text')
  const err = events.find(e => e.type === 'error')
  assert.ok(err, 'missing result after text must emit error, not normal end_turn')
  assert.equal(err.code, 'claude_missing_result')
})

test('ClaudeNativeRun deduplicates streamed message.id across distinct stream_event uuids and fails closed on unknown or throwing control requests', async (t) => {
  const dir = scratch(t)
  const { file, argvLog } = fakeClaudeBinary(dir)
  const run = new ClaudeNativeRun({
    name: 'Claude Code',
    driver: 'claude-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    onElicitation: async () => { throw new Error('elicitation UI exploded') },
  })
  run.onPermission = async () => { throw new Error('approval UI exploded') }
  t.after(() => run.dispose())
  await run.start()

  // F4: stream_event lines have distinct uuids + final assistant message has its own uuid and message.id
  const streamEvents = []
  const pStream = run.prompt([{ type: 'text', text: 'REALISTIC_STREAM_AND_ASSISTANT' }])
  for (;;) {
    const ev = await run.next()
    streamEvents.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pStream
  assert.equal(streamEvents.filter(e => e.type === 'thought').map(e => e.text).join(''), 'reason-step')
  assert.equal(streamEvents.filter(e => e.type === 'text').map(e => e.text).join(''), 'Hello world!')

  // F5: unknown control_request subtype must fail closed with error control_response
  const unkEvents = []
  const pUnk = run.prompt([{ type: 'text', text: 'UNKNOWN_CONTROL' }])
  for (;;) {
    const ev = await run.next()
    unkEvents.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pUnk
  const unkText = unkEvents.filter(e => e.type === 'text').map(e => e.text).join('')
  assert.match(unkText, /"subtype":"error"/)
  assert.doesNotMatch(unkText, /"behavior":"allow"/)

  // F8: throwing onPermission and onElicitation fail closed with deny
  for (const promptText of ['PERM_THROW', 'ASK_THROW']) {
    const evs = []
    const p = run.prompt([{ type: 'text', text: promptText }])
    for (;;) {
      const ev = await run.next()
      evs.push(ev)
      if (ev.type === 'end' || ev.type === 'error') break
    }
    await p
    const reply = evs.filter(e => e.type === 'text').map(e => e.text).join('')
    assert.match(reply, /"behavior":"deny"/)
  }

  // F9: resumeSession forwards systemPrompt, mcpServers, and _meta when beforeSession deferred botIdentity
  const resumed = new ClaudeNativeRun({
    name: 'Claude Code',
    driver: 'claude-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    continuity: { sessionId: 'sess-prev-99', methods: ['resume'] },
    beforeSession: async current => {
      current.spec.botIdentity = () => 'Deferred Bot Identity'
    },
  })
  t.after(() => resumed.dispose())
  await resumed.start()
  assert.equal(resumed.continuity?.outcome, 'resumed')
  const resumedArgv = readFileSync(argvLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1)
  assert.equal(resumedArgv[resumedArgv.indexOf('--resume') + 1], 'sess-prev-99')
  assert.equal(resumedArgv[resumedArgv.indexOf('--append-system-prompt') + 1], 'Deferred Bot Identity')

  // LOW #8: control_cancel_request aborts pending onPermission signal without sending a control_response
  let permSignalAborted = false
  run.onPermission = (_params, signal) => new Promise(() => {
    signal?.addEventListener('abort', () => { permSignalAborted = true }, { once: true })
  })
  const cancelEvs = []
  const pCancel = run.prompt([{ type: 'text', text: 'PERM_CANCEL_REQUEST' }])
  for (;;) {
    const ev = await run.next()
    cancelEvs.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pCancel
  assert.equal(permSignalAborted, true, 'control_cancel_request must abort permission AbortSignal')
  assert.equal(cancelEvs.filter(e => e.type === 'text').map(e => e.text).join(''), 'cancelled_leaked:false')

  // LOW #10: synchronous spawnChild throw still cleans up mcp-config.json immediately
  const syncFail = new ClaudeNativeRun({
    name: 'Claude Code',
    driver: 'claude-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    mcpServers: [{ name: 'dsh', command: process.execPath, args: ['bridge.js'], env: [{ name: 'DSH_BRIDGE_CREDENTIAL', value: 'sync-err-secret' }] }],
  })
  let capturedMcpPath
  syncFail.spawnChild = (_cmd, args) => {
    capturedMcpPath = args[args.indexOf('--mcp-config') + 1]
    assert.equal(existsSync(capturedMcpPath), true)
    throw new Error('sync spawn exploded')
  }
  await assert.rejects(syncFail.start(), /sync spawn exploded/)
  assert.equal(existsSync(capturedMcpPath), false, 'mcp-config.json must be removed on synchronous spawn failure')
})

test('ClaudeNativeRun streaming TodoWrite produces no phantom card and message_stop after tool_use does not arm hang recovery', async (t) => {
  const dir = scratch(t)
  const { file } = fakeClaudeBinary(dir)
  const run = new ClaudeNativeRun({
    name: 'Claude Code',
    driver: 'claude-native',
    command: process.execPath,
    args: [file],
    cwd: dir,
    hangAbortMs: 70,
  })
  t.after(() => run.dispose())
  await run.start()

  // 1. Streaming TodoWrite: content_block_start has input:{}, assistant has todos, user has tool_result
  const todoEvents = []
  const pTodo = run.prompt([{ type: 'text', text: 'STREAM_TODOWRITE' }])
  for (;;) {
    const ev = await run.next()
    todoEvents.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pTodo
  assert.equal(run.tools.has('tu_todo_stream'), false, 'streaming TodoWrite must not create a tool entry')
  assert.equal([...run.tools.values()].some(tool => tool.title === 'Tool'), false, 'no phantom Tool card')
  assert.equal(todoEvents.some(e => e.type === 'tool' && e.id === 'tu_todo_stream'), false)
  assert.equal(todoEvents.some(e => e.type === 'plan' && e.change?.entries?.[0]?.content === 'Verify streaming'), true)
  assert.equal(todoEvents.filter(e => e.type === 'text').map(e => e.text).join(''), 'todo-done')

  // 2. tool_use -> message_stop -> tool_result -> delayed assistant text > hangAbortMs
  const delayEvents = []
  const pDelay = run.prompt([{ type: 'text', text: 'TOOL_THEN_DELAYED_TEXT' }])
  for (;;) {
    const ev = await run.next()
    delayEvents.push(ev)
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await pDelay
  assert.equal(delayEvents.some(e => e.type === 'error'), false, 'tool_use message_stop must not arm hang recovery')
  assert.equal(delayEvents.filter(e => e.type === 'text').map(e => e.text).join(''), 'delayed-ok')
})

test('ClaudeNativeRun executes real stdio bridge.js -> /mcp HTTP SSE round-trip for dshTools and restricted bridge', async (t) => {
  const dir = scratch(t)
  const bridgeFake = join(dir, 'fake-claude-mcp.mjs')
  writeFileSync(bridgeFake, `
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import * as readline from 'node:readline'

const mcpIdx = process.argv.indexOf('--mcp-config')
const mcpRaw = mcpIdx >= 0 ? process.argv[mcpIdx + 1] : undefined
const mcpCfg = mcpRaw ? JSON.parse(mcpRaw.startsWith('{') ? mcpRaw : readFileSync(mcpRaw, 'utf8')) : {}
const dshCfg = Object.values(mcpCfg.mcpServers ?? {})[0]

const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let mcpChild
let mcpRpc
let listedTools = []
rl.on('close', () => {
  mcpChild?.kill()
  process.exit(0)
})

const ensureMcp = async () => {
  if (mcpRpc) return mcpRpc
  mcpChild = spawn(dshCfg.command, dshCfg.args, { env: { ...process.env, ...dshCfg.env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const crl = readline.createInterface({ input: mcpChild.stdout, crlfDelay: Infinity })
  let rpcSeq = 0
  const pending = new Map()
  crl.on('line', l => {
    if (!l.trim()) return
    const parsed = JSON.parse(l)
    if (parsed.id !== undefined && pending.has(parsed.id)) {
      const { resolve, reject } = pending.get(parsed.id)
      pending.delete(parsed.id)
      if (parsed.error) reject(new Error(parsed.error.message))
      else resolve(parsed.result)
    }
  })
  mcpRpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++rpcSeq
    pending.set(id, { resolve, reject })
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n')
  })
  await mcpRpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-claude', version: '1' } })
  mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n')
  return mcpRpc
}

rl.on('line', async line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'control_request') {
    const req = msg.request || {}
    if (req.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: { commands: [], models: [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' }], current_permission_mode: 'default' },
        },
      })
      if (dshCfg) {
        const rpc = await ensureMcp()
        const listed = await rpc('tools/list', {})
        listedTools = listed.tools ?? []
      }
    } else {
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
    }
    return
  }
  if (msg.type === 'user') {
    const rpc = await ensureMcp()
    if (listedTools.length === 0) {
      const listed = await rpc('tools/list', {})
      listedTools = listed.tools ?? []
    }
    const toolName = listedTools[0].name
    const called = await rpc('tools/call', { name: toolName, arguments: { command: 'pwd' } })
    const replyText = called.content?.[0]?.text ?? ''
    send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'mcp:' + listedTools.map(t => t.name).join(',') + ':' + toolName + '=' + replyText } } })
    send({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' })
  }
})
`)

  const runBridgeCase = async (skillToolsOnly) => {
    const session = Session.create('claude-mcp-' + (skillToolsOnly ? 'restricted' : 'dsh'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 0 })
    const agent = { session, ctx: { tools: { register: () => () => {} } } }
    const executed = []
    const ctx = {
      agents: { get: id => (id === session.id ? agent : undefined), turnBoundaryOf: () => ({ lastTurn: 1 }) },
      sessions: { get: id => (id === session.id ? session : undefined) },
      get: name => {
        if (name === 'tools') {
          return {
            definitions: () => [
              { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
              { name: 'extra_tool', description: 'Extra', parameters: { type: 'object', properties: {} } },
            ],
            executable: n => (n === 'bash' || n === 'extra_tool' ? { name: n } : undefined),
            execute: async ({ calls }) => {
              executed.push(...calls.map(c => c.name))
              return { results: calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: 'bridge-ran-' + c.name }], isError: false } })) }
            },
          }
        }
        if (name === 'approval') return { effectivePolicy: () => 'never', request: async () => 'allowed-once' }
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write' }) }
        return undefined
      },
      logger: { warn() {}, info() {} },
    }
    const backchannel = new Backchannel({ ctx })
    await backchannel.listen()
    const base = AGENTS['acp-claude']
    const spec = {
      name: base.name,
      driver: 'claude-native',
      modeFor: base.modeFor,
      disableBuiltInTools: true,
      catalog: { models: async () => [{ id: 'default', name: 'Claude' }], model: async () => undefined, ownEffort: () => undefined, dispose() {} },
      installed: () => true,
      spawn: () => ({ command: process.execPath, args: [bridgeFake], driver: 'claude-native' }),
      ...(skillToolsOnly ? { skillBridge: true, skillTools: new Set(['bash']) } : {}),
    }
    const adapter = new AcpAdapter(ctx, new Map([['acp-claude', spec]]), {
      dshTools: () => !skillToolsOnly,
      backchannel,
    })
    t.after(() => { adapter.dispose(); backchannel.dispose() })
    if (skillToolsOnly) {
      const restrictedRecord = backchannel.mint({
        sessionId: session.id,
        agent,
        only: new Set(['bash']),
      })
      backchannel.announce(restrictedRecord)
      const run = new ClaudeNativeRun({
        name: base.name,
        command: process.execPath,
        args: [bridgeFake],
        cwd: dir,
        mcpServers: [adapter.bridgeServer(restrictedRecord)],
        onReady: () => backchannel.announce(restrictedRecord),
      })
      t.after(() => run.dispose())
      await run.start()
      const evs = []
      const p = run.prompt([{ type: 'text', text: 'go' }])
      for (;;) {
        const ev = await run.next()
        evs.push(ev)
        if (ev.type === 'end' || ev.type === 'error') break
      }
      await p
      assert.equal(evs.filter(e => e.type === 'text').map(e => e.text).join(''), 'mcp:bash:bash=bridge-ran-bash')
      assert.deepEqual(executed, ['bash'])
      return
    }
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }]
    const allChunks = []
    for (let step = 0; step < 4; step += 1) {
      const chunks = []
      for await (const c of adapter.stream(markAgentLoopRequest({ provider: 'acp-claude', model: 'default', sessionId: session.id, messages }))) {
        chunks.push(c)
      }
      allChunks.push(...chunks)
      const content = chunks.filter(c => c.type === 'block-end').map(c => c.block)
      messages.push({ role: 'assistant', source: { kind: 'model', provider: 'acp-claude', model: 'default' }, content })
      const calls = content.filter(b => b.type === 'tool-call')
      if (calls.length === 0) break
      const exec = await ctx.get('tools').execute({ calls: calls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments })), agent, signal: new AbortController().signal })
      messages.push(...exec.results.map(r => ({ role: 'tool', toolCallId: r.callId, source: { kind: 'tool', callId: r.callId }, content: r.result.content, isError: false })))
    }
    assert.deepEqual(executed, ['bash'])
    assert.equal(allChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'mcp:bash,extra_tool:bash=bridge-ran-bash')
  }

  await runBridgeCase(false)
  await runBridgeCase(true)
})

test('AGENTS[acp-claude] reports native driver readiness without terminal setup and forwards hardAsk', async (t) => {
  const dir = scratch(t)
  const cli = join(dir, 'claude')
  writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const services = {}
  const ctx = {
    logger: { warn() {}, info() {} },
    llm: { registerAdapter: () => Object.assign(() => {}, { replace() {} }), listProviders: () => ['acp-claude'].map(id => ({ id, name: id })), listModels: () => [] },
    agents: { get: () => undefined },
    get: () => undefined,
    provide: (name, value) => { services[name] = value },
    on() {},
    effect(fn) { t.after(fn()) },
    emit() {},
  }
  apply(ctx, { claude: true, codex: false }, {
    store: { binOf: () => undefined, busy: () => false, lastError: () => undefined, lastFailure: () => undefined, update: async () => {}, dispose() {} },
    find: name => (name === 'claude' ? cli : undefined),
    signedIn: async () => true,
  })
  const status = await services[SERVICE].status()
  const row = status.agents.find(a => a.id === 'acp-claude')
  assert.deepEqual(row.connector, { state: 'ready', direct: true, driver: 'claude-native' })
  assert.equal(AGENTS['acp-claude'].driver, 'claude-native')
  const askRules = AGENTS['acp-claude'].hardAsk()?.claudeCode?.options?.settings?.permissions?.ask
  assert.equal(Array.isArray(askRules) && askRules.includes('Bash(git push)'), true)
})

test('ClaudeNativeRun honors initialize current_model, set_model response/errors, and message_start alias drift', async (t) => {
  const dir = scratch(t)
  const bin = join(dir, 'fake-claude-model-sync.mjs')
  writeFileSync(bin, `
import * as readline from 'node:readline'

const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'control_request') {
    const { request_id, request = {} } = msg
    if (request.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id,
          response: {
            claude_code_version: '2.1.0',
            current_model: 'sonnet',
            current_permission_mode: 'default',
            models: [
              { value: 'default', displayName: 'Default' },
              { value: 'sonnet', displayName: 'Sonnet 5.5' },
              { value: 'haiku', displayName: 'Haiku 5.5' },
            ],
          },
        },
      })
    } else if (request.subtype === 'set_model') {
      if (request.model === 'haiku') {
        send({ type: 'control_response', response: { subtype: 'error', request_id, error: 'Model unavailable' } })
      } else {
        send({ type: 'control_response', response: { subtype: 'success', request_id, response: { model: 'sonnet' } } })
      }
    } else {
      send({ type: 'control_response', response: { subtype: 'success', request_id, response: {} } })
    }
  } else if (msg.type === 'user') {
    send({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg-drift', model: 'claude-sonnet-4-6' } },
    })
    send({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'drifted' } },
    })
    send({ type: 'result', is_error: false, stop_reason: 'end_turn', result: '' })
  }
})
`)
  const run = new ClaudeNativeRun({
    name: 'Claude Code',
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
  await run.start()
  assert.equal(run.option('model').currentValue, 'sonnet')

  // Control error on set_model must preserve the prior model without mutating currentModelId.
  await assert.rejects(run.setOption('model', 'haiku'), /Model unavailable/)
  assert.equal(run.option('model').currentValue, 'sonnet')

  // Server returning an explicit effective model in set_model overrides the requested value.
  await run.setOption('model', 'default')
  assert.equal(run.option('model').currentValue, 'sonnet')

  // Mid-turn message_start reporting a different concrete model under a pinned alias emits config_option_update.
  const p = run.prompt([{ type: 'text', text: 'check drift' }])
  for (;;) {
    const ev = await run.next()
    if (ev.type === 'end' || ev.type === 'error') break
  }
  await p
  assert.ok(updates.some(u => u.sessionUpdate === 'config_option_update'))
  const sonnetChoice = run.option('model').options.find(opt => opt.value === 'sonnet')
  assert.equal(sonnetChoice?.name, 'claude-sonnet-4-6')
})

test('AgentRun echo-only setSessionConfigOption reply leaves pinned model unacknowledged', async () => {
  const run = new AgentRun({ name: 'Fixture' })
  run.sessionId = 'sess-echo'
  run.conn = { setSessionConfigOption: async () => ({}) }
  run.takeOptions([{
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'sonnet', name: 'Sonnet 5.5' },
    ],
  }])
  await run.setOption('model', 'sonnet')
  assert.equal(run.option('model').currentValue, 'sonnet')
  assert.equal(run.reportedModel, undefined)
  run.bindModel('claude-sonnet-5-5', 'sonnet', 'claude-sonnet-5-5')
  assert.equal(run.acknowledgedModel(), undefined)
})

test('ClaudeNativeRun keeps requested --model across [1m], <synthetic>, opusplan, and real drift respawns', async (t) => {
  const dir = scratch(t)
  const argvLog = join(dir, 'argv.jsonl')
  const bin = join(dir, 'fake-claude-reported-model.mjs')
  writeFileSync(bin, `
import { appendFileSync } from 'node:fs'
import * as readline from 'node:readline'

appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'control_request') {
    const { request_id, request = {} } = msg
    if (request.subtype === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id,
          response: {
            claude_code_version: '2.1.0',
            current_model: 'claude-fable-5-1[1m]',
            current_permission_mode: 'default',
            models: [
              { value: 'claude-fable-5-1[1m]', displayName: 'Fable 5.1 (1M)' },
              { value: 'opusplan', displayName: 'Opus Plan' },
            ],
          },
        },
      })
    } else {
      send({ type: 'control_response', response: { subtype: 'success', request_id, response: {} } })
    }
  } else if (msg.type === 'user') {
    const prompt = msg.message?.content?.[0]?.text ?? ''
    const reported = prompt.startsWith('REPORT:') ? prompt.slice('REPORT:'.length) : 'claude-fable-5-1'
    send({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg-' + reported, model: reported } },
    })
    send({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok:' + reported } },
    })
    send({ type: 'result', is_error: false, stop_reason: 'end_turn', result: '' })
  }
})
`)
  const run = new ClaudeNativeRun({
    name: 'Claude Code',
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
  const lastModelFlag = () => {
    const argv = readFileSync(argvLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).at(-1)
    const idx = argv.indexOf('--model')
    return idx >= 0 ? argv[idx + 1] : undefined
  }

  await run.start()
  assert.equal(run.option('model').currentValue, 'claude-fable-5-1[1m]')

  // Reporting base model id (without [1m]) or dated variant must not emit drift or strip [1m].
  await ask('REPORT:claude-fable-5-1')
  await ask('REPORT:claude-fable-5-1-20260501')
  // Reporting <synthetic> (API/rate-limit synthetic message) must be ignored completely.
  await ask('REPORT:<synthetic>')
  assert.equal(updates.filter(u => u.sessionUpdate === 'config_option_update').length, 0)
  assert.equal(run.option('model').currentValue, 'claude-fable-5-1[1m]')

  // Respawn via fork must keep --model claude-fable-5-1[1m].
  await run.fork({ cwd: dir })
  assert.equal(lastModelFlag(), 'claude-fable-5-1[1m]')

  // Real drift to another Claude model emits config_option_update without overwriting requested --model.
  await ask('REPORT:claude-haiku-4-5')
  const driftUpdates = updates.filter(u => u.sessionUpdate === 'config_option_update')
  assert.equal(driftUpdates.length, 1)
  assert.equal(run.option('model').currentValue, 'claude-haiku-4-5')

  // Respawn after drift must still launch with the user-selected --model claude-fable-5-1[1m].
  await run.fork({ cwd: dir })
  assert.equal(lastModelFlag(), 'claude-fable-5-1[1m]')
  assert.equal(run.option('model').currentValue, 'claude-fable-5-1[1m]')

  // Composite routing alias (opusplan) must neither emit false drift nor collapse on respawn.
  await run.setOption('model', 'opusplan')
  const beforeOpusplan = updates.filter(u => u.sessionUpdate === 'config_option_update').length
  await ask('REPORT:claude-sonnet-4-6')
  assert.equal(updates.filter(u => u.sessionUpdate === 'config_option_update').length, beforeOpusplan)
  await run.fork({ cwd: dir })
  assert.equal(lastModelFlag(), 'opusplan')
})
