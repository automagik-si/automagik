// Native wire-only CLI peer for Claude Code (stream-json) and Codex (app-server).
// Claude's discovery and its answering session are separate processes.
import { appendFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [trace, provider, acknowledgement = 'selected', ...cliArgs] = process.argv.slice(2)
const codex = provider === 'acp-codex'
const resultReview = acknowledgement === 'result-image' || acknowledgement === 'result-text'
const concrete = resultReview ? 'gpt-6.2-astra' : codex ? 'gpt-6-sol' : 'sonnet'
const flagValue = name => {
  const idx = cliArgs.indexOf(name)
  return idx >= 0 ? cliArgs[idx + 1] : undefined
}
const sessionId = (!codex && flagValue('--session-id')) || `wire-${process.pid}`
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)

if (codex) {
  let selected = concrete
  let turnSeq = 0
  const modalities = resultReview
    ? (acknowledgement === 'result-image' ? ['text', 'image'] : ['text'])
    : ['text', 'image']
  const fromCodexInput = input => (Array.isArray(input) ? input : []).map(item => {
    if (item?.type === 'text') return { type: 'text', text: item.text ?? '' }
    if (item?.type === 'image' && typeof item.url === 'string') {
      const m = /^data:([^;]+);base64,(.*)$/.exec(item.url)
      return m ? { type: 'image', mimeType: m[1], data: m[2] } : { type: 'image', url: item.url }
    }
    return item
  })
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue
    const { id, method, params = {} } = JSON.parse(line)
    if (id === undefined) continue
    if (method === 'initialize') {
      if (resultReview) appendFileSync(trace, `${JSON.stringify({ method, sessionId })}\n`)
      send({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'codex', version: '0.167.0' } } })
    } else if (method === 'model/list') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          data: [{
            id: concrete,
            model: concrete,
            displayName: resultReview ? 'GPT-6.2 Astra' : 'GPT-6 Sol',
            isDefault: true,
            inputModalities: modalities,
          }],
        },
      })
    } else if (method === 'account/read') {
      send({ jsonrpc: '2.0', id, result: { account: { email: 'fixture@example.test' }, requiresOpenaiAuth: false } })
    } else if (method === 'thread/start') {
      if (typeof params.model === 'string' && params.model !== '') selected = params.model
      send({ jsonrpc: '2.0', id, result: { thread: { id: sessionId }, model: selected } })
    } else if (method === 'turn/start') {
      const effective = typeof params.model === 'string' && params.model !== '' ? params.model : selected
      const prompt = fromCodexInput(params.input)
      appendFileSync(trace, `${JSON.stringify({ method: 'session/prompt', sessionId, selected: effective, ...(resultReview && { prompt }) })}\n`)
      const turnId = `turn-${++turnSeq}`
      send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: {
          threadId: params.threadId,
          delta: resultReview ? 'RESULT SHIP\nThe checked result is ready.' : 'Verdict: SHIP\nEvidence verified.',
        },
      })
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: params.threadId, turn: { id: turnId, status: 'completed' } },
      })
    } else {
      send({ jsonrpc: '2.0', id, result: {} })
    }
  }
} else {
  const opusAlias = ['opus-alias', 'opus-relabelled'].includes(acknowledgement)
  const relabelled = acknowledgement === 'opus-relabelled' && existsSync(`${trace}.relabelled`)
  const rows = [
    { value: 'default', displayName: 'Default' },
    { value: concrete, displayName: 'Sonnet 5.5' },
    { value: 'opus', displayName: relabelled ? 'Opus 5.6' : opusAlias ? 'Opus 5.5' : 'Opus' },
    { value: 'claude-opus-5', displayName: 'Opus 5' },
    ...(opusAlias
      ? [{ value: 'fable', displayName: 'Fable 5.2' }, { value: 'haiku', displayName: 'Haiku 5.5' }]
      : [{ value: 'claude-opus-5-5', displayName: 'Opus 5.5' }, { value: 'claude-haiku-5-5', displayName: 'Haiku 5.5' }]),
  ]
  if (acknowledgement === 'own-model') rows.shift()
  let selected = ['already-current', 'own-model'].includes(acknowledgement) ? concrete : 'default'
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue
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
              models: rows,
              current_model: selected,
              current_permission_mode: 'default',
            },
          },
        })
      } else if (request.subtype === 'set_model') {
        if (acknowledgement === 'rejected' && existsSync(`${trace}.reject`)) {
          appendFileSync(trace, `${JSON.stringify({ method: 'session/set_config_option', sessionId, value: request.model, selected })}\n`)
          send({
            type: 'control_response',
            response: { subtype: 'error', request_id, error: 'Model switch rejected' },
          })
          continue
        }
        if (acknowledgement !== 'different') selected = request.model
        if (acknowledgement === 'different-concrete') selected = 'claude-haiku-5-5'
        appendFileSync(trace, `${JSON.stringify({ method: 'session/set_config_option', sessionId, value: request.model, selected })}\n`)
        send({
          type: 'control_response',
          response: { subtype: 'success', request_id, response: { model: selected } },
        })
      } else {
        send({
          type: 'control_response',
          response: { subtype: 'success', request_id, response: {} },
        })
      }
    } else if (msg.type === 'user') {
      appendFileSync(trace, `${JSON.stringify({ method: 'session/prompt', sessionId, selected })}\n`)
      send({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Verdict: SHIP\nEvidence verified.' } },
      })
      send({ type: 'result', is_error: false, stop_reason: 'end_turn', result: '' })
    }
  }
}
