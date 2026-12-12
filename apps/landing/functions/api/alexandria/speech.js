import { boundedBody, hmac, json, now, quota } from '../../../waitlist/lib/shared.js'
import { networkPrefix } from '../waitlist.js'
import { detectLocale, personaForLocale, resolveSpeechUrl } from './chat.js'

export const MAX_SPEECH_BODY_BYTES = 2048
export const MAX_SPEECH_CHARS = 600
// VoxCPM2 on one RTX 3090 24GB at concurrency 1, estimated real-time factor 0.48.
// 350 W TDP × 0.48 × 1000 / 3600 ≈ 46.7 Wh per 1000 audio seconds.
// $0.2244 per GPU hour × 0.48 ≈ $0.108 per audio hour.
export const VOXCPM2_WH_PER_1000_AUDIO_S = 46.7
export const VOXCPM2_USD_PER_AUDIO_HR = 0.108
export const DEFAULT_VOICE_ATTRIBUTION = 'openbmb/VoxCPM2 (Apache-2.0)'
const ALLOWED_LOCALES = new Set(['en-US', 'pt-BR', 'es-ES'])
const ALLOWED_FORMATS = new Set(['wav', 'mp3'])
const DEFAULT_TTS_MODEL = 'alex-tts-voxcpm2'
const UPSTREAM_TIMEOUT_MS = 12000
const BURST_LIMIT = 18
const BURST_WINDOW_S = 60
const MAX_BURST_BUCKETS = 2048
const HOURLY_QUOTA_LIMIT = 180

const burstBuckets = new Map()

export function resetSpeechRateLimitForTests() {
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

function voiceAttribution(value) {
  // Only printable header bytes. Reject controls before trimming, including trailing CR/LF.
  if (!value || /[^\x20-\x7e\xa0-\xff]/.test(value)) return DEFAULT_VOICE_ATTRIBUTION
  const credit = value.trim()
  return credit && credit.length <= 120 ? credit : DEFAULT_VOICE_ATTRIBUTION
}

function voiceRate(value, fallback) {
  const rate = Number(value)
  return Number.isFinite(rate) && rate > 0 ? String(rate) : String(fallback)
}

// Dedicated first-party speech gateway. Default to openbmb/VoxCPM2 (Apache-2.0).
export async function onRequest({ request, env, fetchImpl = fetch, nowFn = now }) {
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

  const apiKey = typeof env?.ALEX_HERO_TTS_API_KEY === 'string' ? env.ALEX_HERO_TTS_API_KEY.trim() : ''
  const upstreamUrl = resolveSpeechUrl(env?.ALEX_HERO_TTS_URL)
  if (!apiKey || !upstreamUrl) {
    return jsonResponse({ error: 'hero_tts_unconfigured' }, 503)
  }

  let rawBody
  try {
    rawBody = await boundedBody(request, MAX_SPEECH_BODY_BYTES)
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

  if (typeof body.text !== 'string') {
    return jsonResponse({ error: 'invalid_text' }, 400)
  }
  const text = body.text.trim()
  if (text.length < 1 || text.length > MAX_SPEECH_CHARS) {
    return jsonResponse({ error: 'invalid_text' }, 400)
  }

  let locale = null
  if (body.locale != null) {
    if (typeof body.locale !== 'string' || !ALLOWED_LOCALES.has(body.locale)) {
      return jsonResponse({ error: 'invalid_locale' }, 400)
    }
    locale = body.locale
  } else {
    locale = detectLocale(text, 'en-US')
  }

  let responseFormat = 'wav'
  if (body.format != null) {
    if (typeof body.format !== 'string' || !ALLOWED_FORMATS.has(body.format)) {
      return jsonResponse({ error: 'invalid_format' }, 400)
    }
    responseFormat = body.format
  }

  const currentSec = nowFn()
  const prefix = networkPrefix(request.headers.get('cf-connecting-ip') ?? '') ?? 'unknown'
  const quotaSecret = (typeof env?.WAITLIST_CONFIRM_SECRET === 'string' && env.WAITLIST_CONFIRM_SECRET.trim())
    ? env.WAITLIST_CONFIRM_SECRET.trim()
    : apiKey
  const burstBucket = Math.floor(currentSec / BURST_WINDOW_S)
  const burstKey = await hmac(quotaSecret, `alex-tts:b:${burstBucket}:${prefix}`)
  const burst = takeBurstToken(burstKey, currentSec)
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
    const hourDigest = await hmac(quotaSecret, `alex-tts:h:${hourBucket}:${prefix}`)
    let allowed
    try {
      await env.WAITLIST_DB
        .prepare("DELETE FROM waitlist_quota WHERE key LIKE 'alex_tts:%' AND expires_at<=?")
        .bind(currentSec)
        .run()
      allowed = await quota(env.WAITLIST_DB, `alex_tts:h:${hourDigest}`, HOURLY_QUOTA_LIMIT, hourReset)
    } catch {
      return jsonResponse({ error: 'tts_upstream_unavailable' }, 503)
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

  const persona = personaForLocale(locale)
  const timeoutSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
  const upstreamSignal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal

  let upstream
  try {
    upstream = await fetchImpl(upstreamUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: responseFormat === 'mp3' ? 'audio/mpeg' : 'audio/wav',
        'X-Alex-License-Scope': 'product-assistant-voice',
      },
      body: JSON.stringify({
        model: env.ALEX_HERO_TTS_MODEL?.trim() || DEFAULT_TTS_MODEL,
        input: text,
        voice: persona.voice_id,
        response_format: responseFormat,
      }),
      // Cloudflare Pages workerd rejects redirect: 'error' unless fetch_redirect_error is enabled;
      // 'manual' prevents following redirects and !upstream.ok rejects all 3xx statuses fail-closed.
      redirect: 'manual',
      signal: upstreamSignal,
    })
  } catch {
    return jsonResponse({ error: 'tts_upstream_unavailable' }, 502)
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
    return jsonResponse({ error: 'tts_upstream_unavailable' }, 502)
  }

  const upstreamType = upstream.headers?.get('content-type') ?? ''
  if (!upstream.body || !/^audio\/(?:wav|x-wav|mpeg|mp3|ogg|webm)\b/i.test(upstreamType)) {
    upstream.body?.cancel?.().catch(() => {})
    return jsonResponse({ error: 'tts_upstream_unavailable' }, 502)
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': upstreamType.split(';')[0].trim().toLowerCase(),
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
      'X-Alex-Voice-Persona': persona.voice_id,
      'X-Alex-Attribution': voiceAttribution(upstream.headers?.get('x-alex-attribution')),
      'X-Alex-TTS-Wh-Per-1000s': voiceRate(upstream.headers?.get('x-alex-tts-wh-per-1000s'), VOXCPM2_WH_PER_1000_AUDIO_S),
      'X-Alex-TTS-USD-Per-Hr': voiceRate(upstream.headers?.get('x-alex-tts-usd-per-hr'), VOXCPM2_USD_PER_AUDIO_HR),
    },
  })
}
