import { boundedBody, encoder, hash, json, now, quota } from '../../../waitlist/lib/shared.js'
import { networkPrefix } from '../waitlist.js'

const DEFAULT_UPSTREAM_URL = 'https://llm.automagik.si/v1/chat/completions'
const DEFAULT_MODEL = 'alex-voice'
const ALLOWED_MODELS = new Set(['alex-voice', 'alex-free', 'alex-eco'])
const ALLOWED_ROLES = new Set(['user', 'assistant'])
const MAX_BODY_BYTES = 8192
const MAX_MESSAGES = 6
const MAX_CONTENT_CHARS = 1200
const MAX_TOKENS = 384
const TEMPERATURE = 0.6
const UPSTREAM_TIMEOUT_MS = 25000
const BURST_LIMIT = 6
const BURST_WINDOW_S = 60
const MAX_BURST_BUCKETS = 2048
const HOURLY_QUOTA_LIMIT = 30
const FAIR_BLENDED_USD_PER_1M = 0.1485
const SERVED_MODEL = 'Qwen/Qwen4-35B-A3B'
const SERVED_LICENSE = 'Apache-2.0'

const SYSTEM_MSG = Object.freeze({
  role: 'system',
  content: 'You are Alex, powered by Qwen/Qwen4-35B-A3B (Apache-2.0 open weights) and served by Alexandria / Automagik. Provide concise, accurate, helpful answers. Messages in this public demo are never stored or retained privately.',
})

const burstBuckets = new Map()

export function resetRateLimitForTests() {
  burstBuckets.clear()
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  const response = json(data, status)
  response.headers.set('X-Content-Type-Options', 'nosniff')
  for (const [name, value] of Object.entries(extraHeaders)) {
    response.headers.set(name, value)
  }
  return response
}

function isAllowedOrigin(origin) {
  if (origin === 'https://automagik.si' || origin === 'https://www.automagik.si') return true
  try {
    const url = new URL(origin)
    if (url.origin !== origin || url.protocol !== 'http:' || url.username || url.password) return false
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost'
  } catch {
    return false
  }
}

function resolveUpstreamUrl(base) {
  if (base == null || String(base).trim() === '') return DEFAULT_UPSTREAM_URL
  try {
    const url = new URL(String(base).trim())
    if (url.username || url.password) return null
    const allowed = url.protocol === 'https:'
      || (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost'))
    if (!allowed) return null
    const path = url.pathname.replace(/\/+$/, '')
    if (path.endsWith('/chat/completions')) {
      url.pathname = path
    } else if (path === '' || path === '/') {
      url.pathname = '/v1/chat/completions'
    } else {
      url.pathname = `${path}/chat/completions`
    }
    return url.href
  } catch {
    return null
  }
}

function takeBurstToken(key, currentSec) {
  const existing = burstBuckets.get(key)
  if (existing && existing.resetAt > currentSec) {
    if (existing.count >= BURST_LIMIT) {
      return { ok: false, retryAfter: Math.max(1, existing.resetAt - currentSec) }
    }
    existing.count += 1
    return { ok: true, retryAfter: 0 }
  }
  if (existing) burstBuckets.delete(key)
  if (burstBuckets.size >= MAX_BURST_BUCKETS) {
    for (const [bucketKey, bucket] of burstBuckets) {
      if (bucket.resetAt <= currentSec) burstBuckets.delete(bucketKey)
    }
    while (burstBuckets.size >= MAX_BURST_BUCKETS) {
      const oldest = burstBuckets.keys().next().value
      if (oldest === undefined) break
      burstBuckets.delete(oldest)
    }
  }
  burstBuckets.set(key, { count: 1, resetAt: currentSec + BURST_WINDOW_S })
  return { ok: true, retryAfter: 0 }
}

function parseRetryAfter(headerValue, fallback = BURST_WINDOW_S) {
  const parsed = Number.parseInt(String(headerValue ?? ''), 10)
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(parsed, 3600)
  return fallback
}

function sseLine(payload) {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
}

export async function onRequest({ request, env, fetchImpl = fetch, clock = () => performance.now() }) {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' })
  }

  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return jsonResponse({ error: 'unsupported_media_type' }, 415)
  }

  const origin = request.headers.get('origin')
  if (origin !== null && !isAllowedOrigin(origin)) {
    return jsonResponse({ error: 'forbidden_origin' }, 403)
  }

  const apiKey = typeof env?.ALEX_HERO_API_KEY === 'string' ? env.ALEX_HERO_API_KEY.trim() : ''
  if (!apiKey) {
    return jsonResponse({ error: 'hero_chat_unconfigured' }, 503)
  }

  const upstreamUrl = resolveUpstreamUrl(env?.ALEX_HERO_API_BASE)
  if (!upstreamUrl) {
    return jsonResponse({ error: 'hero_chat_unconfigured' }, 503)
  }

  let rawBody
  try {
    rawBody = await boundedBody(request, MAX_BODY_BYTES)
  } catch (error) {
    if (error?.message === 'BODY_LIMIT') {
      return jsonResponse({ error: 'payload_too_large' }, 413)
    }
    return jsonResponse({ error: 'invalid_json' }, 400)
  }

  let body
  try {
    body = JSON.parse(rawBody)
  } catch {
    return jsonResponse({ error: 'invalid_json' }, 400)
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'invalid_payload' }, 400)
  }

  const model = body.model == null ? DEFAULT_MODEL : body.model
  if (typeof model !== 'string' || !ALLOWED_MODELS.has(model)) {
    return jsonResponse({ error: 'invalid_model' }, 400)
  }

  if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > MAX_MESSAGES) {
    return jsonResponse({ error: 'invalid_messages' }, 400)
  }

  const sanitized = []
  for (const item of body.messages) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return jsonResponse({ error: 'invalid_messages' }, 400)
    }
    if (typeof item.role !== 'string' || !ALLOWED_ROLES.has(item.role)) {
      return jsonResponse({ error: 'invalid_messages' }, 400)
    }
    if (typeof item.content !== 'string') {
      return jsonResponse({ error: 'invalid_messages' }, 400)
    }
    const content = item.content.trim()
    if (content.length < 1 || content.length > MAX_CONTENT_CHARS) {
      return jsonResponse({ error: 'invalid_messages' }, 400)
    }
    sanitized.push({ role: item.role, content })
  }

  if (sanitized.at(-1)?.role !== 'user') {
    return jsonResponse({ error: 'invalid_messages' }, 400)
  }

  const currentSec = now()
  const prefix = networkPrefix(request.headers.get('cf-connecting-ip') ?? '') ?? 'unknown'
  const ipHash = await hash(`alex-chat:${prefix}`)

  const burst = takeBurstToken(ipHash, currentSec)
  if (!burst.ok) {
    return jsonResponse(
      { error: 'rate_limited', retry_after_s: burst.retryAfter },
      429,
      { 'Retry-After': String(burst.retryAfter) },
    )
  }

  if (env?.WAITLIST_DB) {
    const hourBucket = Math.floor(currentSec / 3600)
    const hourReset = (hourBucket + 1) * 3600
    let allowed
    try {
      allowed = await quota(env.WAITLIST_DB, `alex_chat:h:${ipHash}:${hourBucket}`, HOURLY_QUOTA_LIMIT, hourReset)
    } catch {
      return jsonResponse({ error: 'upstream_unavailable' }, 503)
    }
    if (!allowed) {
      const retryAfter = Math.max(1, hourReset - currentSec)
      return jsonResponse(
        { error: 'rate_limited', retry_after_s: retryAfter },
        429,
        { 'Retry-After': String(retryAfter) },
      )
    }
  }

  const upstreamPayload = {
    model,
    messages: [SYSTEM_MSG, ...sanitized],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: MAX_TOKENS,
    temperature: TEMPERATURE,
    store: false,
  }
  if (model === 'alex-voice') {
    upstreamPayload.reasoning_effort = 'none'
    upstreamPayload.chat_template_kwargs = { enable_thinking: false }
  }

  const startedAt = clock()
  let upstream
  try {
    upstream = await fetchImpl(upstreamUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(upstreamPayload),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
  } catch {
    return jsonResponse({ error: 'upstream_unavailable' }, 502)
  }

  if (!upstream || !upstream.ok) {
    upstream?.body?.cancel?.().catch(() => {})
    if (upstream?.status === 429) {
      const retryAfter = parseRetryAfter(upstream.headers?.get('retry-after'))
      return jsonResponse(
        { error: 'rate_limited', retry_after_s: retryAfter },
        429,
        { 'Retry-After': String(retryAfter) },
      )
    }
    return jsonResponse({ error: 'upstream_unavailable' }, 502)
  }

  if (!upstream.body) {
    return jsonResponse({ error: 'upstream_unavailable' }, 502)
  }

  const reader = upstream.body.getReader()
  const decoder = new TextDecoder('utf-8')

  const stream = new ReadableStream({
    async start(controller) {
      let buffer = ''
      let ttftMs = null
      let usageCompletionTokens = null
      let deltaChunks = 0
      let contentChars = 0
      let finished = false

      const processLine = rawLine => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line || line.startsWith(':') || !line.startsWith('data:')) return false
        const payload = line.slice(5).trim()
        if (!payload) return false
        if (payload === '[DONE]') return true
        let parsed
        try {
          parsed = JSON.parse(payload)
        } catch {
          return false
        }
        const reportedTokens = parsed?.usage?.completion_tokens
        if (Number.isInteger(reportedTokens) && reportedTokens >= 0) {
          usageCompletionTokens = reportedTokens
        }
        const delta = parsed?.choices?.[0]?.delta
        const text = typeof delta?.content === 'string' ? delta.content : ''
        if (text.length > 0) {
          if (ttftMs === null) {
            ttftMs = Math.max(0, +(clock() - startedAt).toFixed(1))
          }
          deltaChunks += 1
          contentChars += text.length
          controller.enqueue(sseLine({ type: 'delta', text }))
        }
        return false
      }

      try {
        controller.enqueue(sseLine({
          type: 'meta',
          route: model,
          model: SERVED_MODEL,
          license: SERVED_LICENSE,
          fair_blended_usd_per_1m: FAIR_BLENDED_USD_PER_1M,
          cost_usd: 0,
        }))

        while (!finished) {
          const { done, value } = await reader.read()
          if (done) {
            buffer += decoder.decode()
            if (buffer.length > 0) {
              for (const line of buffer.split('\n')) {
                if (processLine(line)) break
              }
            }
            break
          }
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (processLine(line)) {
              finished = true
              break
            }
          }
        }

        const elapsedMs = Math.max(0, +(clock() - startedAt).toFixed(1))
        const completionTokens = usageCompletionTokens !== null
          ? usageCompletionTokens
          : (contentChars > 0 ? Math.max(deltaChunks, Math.round(contentChars / 4)) : 0)
        const genMs = (ttftMs !== null && elapsedMs > ttftMs && completionTokens > 1)
          ? (elapsedMs - ttftMs)
          : elapsedMs
        const tokPerS = completionTokens > 0 && genMs > 0
          ? +(completionTokens / (genMs / 1000)).toFixed(1)
          : 0

        controller.enqueue(sseLine({
          type: 'done',
          ttft_ms: ttftMs,
          elapsed_ms: elapsedMs,
          completion_tokens: completionTokens,
          tok_per_s: tokPerS,
          cost_usd: 0,
          fair_blended_usd_per_1m: FAIR_BLENDED_USD_PER_1M,
        }))
        controller.close()
      } catch {
        try {
          controller.close()
        } catch {
          // Stream already closed or cancelled by client.
        }
      } finally {
        reader.cancel().catch(() => {})
      }
    },
    cancel() {
      return reader.cancel().catch(() => {})
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
