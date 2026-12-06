#!/usr/bin/env node
// Per-session stdio <-> HTTP MCP bridge. Zero relative imports so packaged builds or child
// processes can spawn this script outside a DSH workspace.
//
// Supports Streamable HTTP SSE MCP when DSH_BRIDGE_URL targets `/mcp`, and the legacy
// `/<sessionId>` JSON RPC protocol for compatibility tests spawning this script directly.
import { randomBytes } from 'node:crypto'
import { request } from 'node:http'

const CREDENTIAL = process.env.DSH_BRIDGE_CREDENTIAL
const ATTACHMENT = randomBytes(16).toString('hex')
const URL_STR = process.env.DSH_BRIDGE_URL
const nameFlag = process.argv.indexOf('--server-name', 2)
const serverName = nameFlag === -1 ? 'dsh' : process.argv[nameFlag + 1]
if (serverName !== 'dsh' && (serverName?.length !== 13 || !/^dsh[a-z2-7]{10}$/.test(serverName))) {
  process.stderr.write('acp-dsh bridge: invalid --server-name\n')
  process.exit(2)
}
const NO_NOTIFICATION_STREAM = process.argv.includes('--no-notification-stream')
const WAIT_MS = 20_000
const STDIN_CLOSE_GRACE_MS = 2_000
const RPC_MS = Number(process.env.DSH_BRIDGE_RPC_TIMEOUT_MS) > 0 ? Number(process.env.DSH_BRIDGE_RPC_TIMEOUT_MS) : 60_000

if (typeof CREDENTIAL !== 'string' || CREDENTIAL === '' || typeof URL_STR !== 'string' || URL_STR === '') {
  process.stderr.write('acp-dsh bridge: DSH_BRIDGE_CREDENTIAL and DSH_BRIDGE_URL are required\n')
  process.exit(2)
}

const isStreamableMcp = (() => {
  try { return new URL(URL_STR).pathname.endsWith('/mcp') } catch { return URL_STR.endsWith('/mcp') }
})()

// U+2028 and U+2029 go out escaped (still the same JSON): a client that reads lines the way
// node:readline does would split a message at them.
const SEPARATORS = /[\u2028\u2029]/g
const write = (message) => {
  process.stdout.write(`${JSON.stringify(message).replace(SEPARATORS, ch => `\\u${ch.charCodeAt(0).toString(16)}`)}\n`)
}
const reply = (id, result) => write({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } })
const notify = (method, params) => write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })

// Stdin is split into JSON-RPC messages at LF only (a CR before it is dropped), never with
// node:readline: readline also ends a line at U+2028 and U+2029, which JSON.stringify leaves raw
// inside strings, so a call whose arguments held either character reached this bridge as two
// unreadable halves and was never answered (the client waited out its whole MCP timeout).
function readLines(input, onLine, onEnd) {
  const pending = []
  let ended = false
  const emit = (line) => onLine(line.endsWith('\r') ? line.slice(0, -1) : line)
  input.setEncoding('utf8')
  input.on('data', (chunk) => {
    let start = 0
    let at
    while ((at = chunk.indexOf('\n', start)) !== -1) {
      pending.push(chunk.slice(start, at))
      const line = pending.join('')
      pending.length = 0
      start = at + 1
      emit(line)
    }
    if (start < chunk.length) pending.push(chunk.slice(start))
  })
  const end = () => {
    if (ended) return
    ended = true
    const rest = pending.join('')
    pending.length = 0
    if (rest !== '') emit(rest)
    onEnd()
  }
  input.on('end', end)
  input.on('close', end)
  input.on('error', end)
}

// What can still be read from a line that is not JSON: the request id (the last "id" member,
// the envelope's own, as the SDKs write it last), the tool name and the file path, so the caller
// gets an answer for its request and the host can say which call it lost. Never its content.
function unreadable(line) {
  const last = (pattern) => {
    let found
    for (const match of line.matchAll(pattern)) found = match[1]
    if (found === undefined) return undefined
    try { return JSON.parse(found) } catch { return undefined }
  }
  const id = last(/"id"\s*:\s*(-?\d{1,15}|"(?:[^"\\]|\\.){0,200}")(?=\s*(?:[,}]|$))/g)
  const tool = last(/"name"\s*:\s*("[A-Za-z0-9_.-]{1,64}")/g)
  const file = last(/"file_path"\s*:\s*("(?:[^"\\]|\\.){1,1024}")/g)
  return {
    id: typeof id === 'number' || typeof id === 'string' ? id : undefined,
    tool: typeof tool === 'string' ? tool : undefined,
    file: typeof file === 'string' ? file : undefined,
    bytes: Buffer.byteLength(line),
  }
}
const UNREADABLE_TEXT = 'the bridge could not read this request: it was not one line of JSON'

// --- Streamable HTTP SSE MCP mode (/mcp) --------------------------------------------------

if (isStreamableMcp) {
  let mcpSessionId
  const inFlight = new Set()
  const sseKeepaliveControllers = new Set()
  const inflightById = new Map()
  const shutdown = new AbortController()
  let stdinClosed = false
  let exiting = false
  let graceTimer
  let notificationStreamStarted = false
  let probed = false
  let listed = false

  function parseSseEvent(block, onJson) {
    const dataLines = []
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /u, ''))
    }
    const payload = dataLines.join('\n').trim()
    if (payload === '' || payload === '[DONE]') return
    try { onJson(JSON.parse(payload)) } catch {}
  }

  async function readSse(body, onJson) {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let match
        while ((match = /\r?\n\r?\n/u.exec(buffer)) !== null) {
          parseSseEvent(buffer.slice(0, match.index), onJson)
          buffer = buffer.slice(match.index + match[0].length)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') parseSseEvent(buffer, onJson)
    } finally {
      reader.releaseLock?.()
    }
  }

  function startNotificationStream() {
    if (NO_NOTIFICATION_STREAM || notificationStreamStarted || shutdown.signal.aborted) return
    notificationStreamStarted = true
    const headers = {
      Authorization: `Bearer ${CREDENTIAL}`,
      Accept: 'text/event-stream',
      'x-dsh-bridge-attachment': ATTACHMENT,
    }
    if (mcpSessionId !== undefined) headers['mcp-session-id'] = mcpSessionId
    void fetch(URL_STR, { method: 'GET', headers, signal: shutdown.signal })
      .then(async (response) => {
        if (!response.ok || response.body === null) return
        const contentType = response.headers.get('content-type') ?? ''
        if (!contentType.includes('text/event-stream')) {
          await response.body.cancel().catch(() => {})
          return
        }
        await readSse(response.body, (msg) => {
          if (!shutdown.signal.aborted && msg !== null && typeof msg === 'object') write(msg)
        })
      })
      .catch(() => {})
  }

  // Tell the host a request was lost, so its diagnostics name the call (tool, file, size).
  function reportUnreadable(lost) {
    if (shutdown.signal.aborted) return
    const headers = {
      Authorization: `Bearer ${CREDENTIAL}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'x-dsh-bridge-attachment': ATTACHMENT,
    }
    if (mcpSessionId !== undefined) headers['mcp-session-id'] = mcpSessionId
    const body = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/dsh/unreadable', params: lost })
    const task = fetch(URL_STR, { method: 'POST', headers, body, signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(5_000)]) })
      .then(response => response.body?.cancel()).catch(() => {})
      .finally(() => inFlight.delete(task))
    inFlight.add(task)
  }

  async function forwardMcp(raw) {
    if (shutdown.signal.aborted) return
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      const lost = unreadable(raw)
      // Answer the request by its own id when it can be read and is not one already running.
      const id = lost.id !== undefined && !inflightById.has(lost.id) ? lost.id : null
      write({ jsonrpc: '2.0', id, error: { code: -32700, message: id === null ? 'Parse error' : UNREADABLE_TEXT } })
      reportUnreadable({ ...lost, answered: id !== null })
      return
    }
    const isSingle = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    const hasId = isSingle && parsed.id !== undefined
    if (isSingle && parsed.method === 'server/discover') {
      probed = true
      if (hasId) fail(parsed.id, -32601, 'method not found: server/discover')
      return
    }
    if (isSingle && !hasId && parsed.method === 'notifications/cancelled') {
      inflightById.get(parsed.params?.requestId)?.abort()
    }
    if (isSingle && parsed.method === 'shutdown' && hasId) {
      reply(parsed.id, null)
      abortAndExit()
      return
    }
    const reqAbort = new AbortController()
    if (hasId) inflightById.set(parsed.id, reqAbort)
    const signal = AbortSignal.any([shutdown.signal, reqAbort.signal])
    const headers = {
      Authorization: `Bearer ${CREDENTIAL}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'x-dsh-bridge-attachment': ATTACHMENT,
    }
    if (mcpSessionId !== undefined) headers['mcp-session-id'] = mcpSessionId
    let response
    try {
      response = await fetch(URL_STR, { method: 'POST', headers, body: raw, signal })
    } catch (error) {
      if (hasId) inflightById.delete(parsed.id)
      if (signal.aborted) return
      if (hasId) fail(parsed.id, -32603, error instanceof Error ? error.message : String(error))
      return
    }
    const nextSession = response.headers.get('mcp-session-id')
    if (nextSession) mcpSessionId = nextSession

    if (response.status === 202 || response.status === 204) {
      if (hasId) inflightById.delete(parsed.id)
      await response.body?.cancel().catch(() => {})
      return
    }
    if (response.status === 401) {
      if (hasId) inflightById.delete(parsed.id)
      process.stderr.write('acp-dsh bridge: the bridge credential is not valid for this Session\n')
      process.exit(1)
    }
    if (!response.ok) {
      if (hasId) inflightById.delete(parsed.id)
      const detail = (await response.text().catch(() => '')).trim()
      if (signal.aborted) return
      if (hasId) fail(parsed.id, -32603, detail || `MCP HTTP ${response.status}`)
      return
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('text/event-stream') && response.body !== null) {
      let responded = false
      try {
        await readSse(response.body, (msg) => {
          if (hasId && msg?.id === parsed.id) responded = true
          if (msg?.method === 'notifications/progress') {
            sseKeepaliveControllers.add(reqAbort)
            if (stdinClosed) reqAbort.abort()
          }
          write(msg)
        })
      } catch (error) {
        if (signal.aborted) return
        if (hasId) fail(parsed.id, -32603, error instanceof Error ? error.message : String(error))
        return
      } finally {
        sseKeepaliveControllers.delete(reqAbort)
        if (hasId) inflightById.delete(parsed.id)
      }
      if (hasId && !responded && !signal.aborted) fail(parsed.id, -32603, 'MCP stream ended without a response')
      return
    }

    if (hasId) inflightById.delete(parsed.id)
    let text
    try {
      text = (await response.text()).trim()
    } catch (error) {
      if (signal.aborted) return
      if (hasId) fail(parsed.id, -32603, error instanceof Error ? error.message : String(error))
      return
    }
    if (text === '') {
      if (hasId) fail(parsed.id, -32603, 'Empty MCP HTTP response')
      return
    }
    try {
      const data = JSON.parse(text)
      if (Array.isArray(data)) {
        for (const item of data) write(item)
      } else {
        write(data)
        if (isSingle && parsed.method === 'tools/list') {
          listed = true
          startNotificationStream()
        } else if (isSingle && parsed.method === 'initialize' && data?.result?.capabilities?.tools?.listChanged === true) {
          startNotificationStream()
        }
      }
    } catch {
      if (hasId) fail(parsed.id, -32603, 'Invalid MCP JSON response')
    }
  }

  const finishExit = () => {
    clearTimeout(graceTimer)
    graceTimer = undefined
    process.exit(0)
  }

  const abortAndExit = () => {
    if (exiting) return
    exiting = true
    clearTimeout(graceTimer)
    graceTimer = undefined
    shutdown.abort()
    const bye = listed
      ? fetch(URL_STR, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${CREDENTIAL}`,
            'x-dsh-bridge-attachment': ATTACHMENT,
            ...(mcpSessionId === undefined ? {} : { 'mcp-session-id': mcpSessionId }),
          },
          signal: AbortSignal.timeout(200),
        }).catch(() => {})
      : Promise.resolve()
    void Promise.allSettled([...inFlight, bye]).finally(finishExit)
  }

  process.on('SIGTERM', abortAndExit)
  process.on('SIGINT', abortAndExit)

  readLines(process.stdin, (line) => {
    const trimmed = line.trim()
    if (trimmed === '') return
    const task = forwardMcp(trimmed).finally(() => inFlight.delete(task))
    inFlight.add(task)
  }, () => {
    stdinClosed = true
    if (exiting) return
    if (probed && !listed && inFlight.size === 0) return finishExit()
    if (inFlight.size === 0) return abortAndExit()
    for (const ctrl of sseKeepaliveControllers) ctrl.abort()
    graceTimer = setTimeout(abortAndExit, STDIN_CLOSE_GRACE_MS)
    graceTimer.unref?.()
    void Promise.allSettled(inFlight).then(() => {
      if (!exiting) abortAndExit()
    })
  })
} else {
  // --- Legacy /{sessionId} RPC compatibility mode ----------------------------------------
  let generation = 0
  let listed = false
  let listingStarted = false
  let probed = false
  let stopped = false

  const CANCELLED = Symbol('cancelled')
  class Fatal extends Error {}
  class Refused extends Error {}

  function rpc(op, payload = {}, { signal } = {}) {
    const deadline = op === 'call' ? undefined : op === 'wait' ? WAIT_MS + 10_000 : RPC_MS
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ op, ...payload })
      let timer
      const rejectWith = (error) => {
        clearTimeout(timer)
        reject(error instanceof Fatal ? error : new Refused(`back-channel unreachable: ${error?.message ?? error}`))
      }
      let outgoing
      try {
        outgoing = request(URL_STR, {
          method: 'POST',
          agent: false,
          headers: {
            authorization: `Bearer ${CREDENTIAL}`,
            'x-dsh-bridge-attachment': ATTACHMENT,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
          ...(signal === undefined ? {} : { signal }),
        }, (response) => {
          const chunks = []
          response.on('data', chunk => chunks.push(chunk))
          response.on('error', rejectWith)
          response.on('end', () => {
            clearTimeout(timer)
            if (response.statusCode === 401) return reject(new Fatal('the bridge credential is not valid for this Session'))
            if (response.statusCode < 200 || response.statusCode > 299) return reject(new Refused(`back-channel answered ${response.statusCode}`))
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            } catch (error) {
              rejectWith(error)
            }
          })
        })
      } catch (error) {
        return rejectWith(error)
      }
      if (deadline !== undefined) {
        timer = setTimeout(() => outgoing.destroy(new Error('timed out')), deadline)
        timer.unref?.()
      }
      outgoing.on('error', rejectWith)
      outgoing.end(body)
    })
  }

  async function tools() {
    listingStarted = true
    const answer = await rpc('list')
    if (typeof answer.generation === 'number') generation = answer.generation
    listed = true
    return Array.isArray(answer.tools) ? answer.tools : []
  }

  async function readList() {
    try {
      return await tools()
    } catch (error) {
      if (error instanceof Fatal) {
        process.stderr.write(`acp-dsh bridge: ${error.message}\n`)
        process.exit(1)
      }
      throw error
    }
  }

  const inflight = new Map()

  async function call(params, requestId) {
    const name = typeof params?.name === 'string' ? params.name : ''
    if (name === '') return { content: [{ type: 'text', text: 'The bridge needs a tool name.' }], isError: true }
    const controller = new AbortController()
    inflight.set(requestId, controller)
    let answer
    try {
      const hasSecretCallId = name === 'use_secret' && params._meta != null && Object.hasOwn(params._meta, 'callId')
      const callId = hasSecretCallId || typeof params._meta?.callId === 'string' ? params._meta.callId : undefined
      answer = await rpc('call', {
        name, arguments: params.arguments ?? {}, callId,
        ...(((name === 'load_skill' || name === 'read_own_chat') && callId === undefined ||
          name === 'use_secret' && !hasSecretCallId) && { requestId }),
      }, { signal: controller.signal })
    } catch (error) {
      if (controller.signal.aborted) return CANCELLED
      throw error
    } finally {
      inflight.delete(requestId)
    }
    const content = Array.isArray(answer.content) ? answer.content : []
    return { content: content.length > 0 ? content : [{ type: 'text', text: '' }], isError: answer.isError === true }
  }

  async function poll() {
    let last = generation
    while (!stopped) {
      let answer
      try {
        answer = await rpc('wait', { generation: last, timeoutMs: WAIT_MS })
      } catch (error) {
        if (error instanceof Fatal) return process.exit(1)
        await new Promise((resolve) => setTimeout(resolve, 1000).unref?.())
        continue
      }
      if (answer.closed === true) return stop()
      if (typeof answer.generation === 'number' && answer.generation > last) {
        last = answer.generation
        if (listed) notify('notifications/tools/list_changed')
      }
    }
  }

  function stop() {
    if (stopped) return
    stopped = true
    try { process.stdin.pause() } catch {}
    if (probed && !listingStarted) return process.stdout.write('', () => process.exit(0))
    rpc('bye').catch(() => {}).finally(() => process.exit(0))
  }

  const handlers = {
    async initialize(params) {
      return {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: serverName, version: '1' },
      }
    },
    async ping() { return {} },
    async 'tools/list'() { return { tools: await readList() } },
    async 'tools/call'(params, requestId) { return call(params, requestId) },
  }

  async function handle(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      const { id } = unreadable(line)
      if (id !== undefined && !inflight.has(id)) fail(id, -32700, UNREADABLE_TEXT)
      return
    }
    if (message === null || typeof message !== 'object' || typeof message.method !== 'string') return
    const id = message.id
    if (id === undefined) {
      if (message.method === 'notifications/cancelled') inflight.get(message.params?.requestId)?.abort()
      return
    }
    if (message.method === 'shutdown') {
      reply(id, null)
      return stop()
    }
    if (message.method === 'server/discover') {
      probed = true
      return fail(id, -32601, 'method not found: server/discover')
    }
    const handler = handlers[message.method]
    if (handler === undefined) return fail(id, -32601, `method not found: ${message.method}`)
    try {
      const result = await handler(message.params, id)
      if (result === CANCELLED) return
      reply(id, result)
      if (message.method === 'tools/list' && !stopped) void poll()
    } catch (error) {
      if (error instanceof Fatal) {
        process.stderr.write(`acp-dsh bridge: ${error.message}\n`)
        process.exit(1)
      }
      fail(id, -32603, `bridge failed: ${error?.message ?? error}`)
    }
  }

  readLines(process.stdin, (line) => {
    if (line.trim() === '') return
    void handle(line)
  }, () => stop())
  process.on('SIGTERM', () => stop())
  process.on('SIGINT', () => stop())
}
