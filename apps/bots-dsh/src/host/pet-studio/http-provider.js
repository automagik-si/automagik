import { abortable } from '../attachment-text.js'
import { fromBase64 } from './board.js'
import { DRAWING_BYTES, DRAWING_UNAVAILABLE, refuse } from './constants.js'
import { sseEvents } from './sse.js'

const jsonLimit = 4 * Math.ceil(DRAWING_BYTES / 3) + 64 * 1024
const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])
const binary = new Set(['image/png', 'image/jpeg'])
const blocked = 'The image was blocked by the drawing service. Change the prompt and try again.'
const blockedCodes = new Set(['content_policy_violation', 'moderation_blocked', 'safety_violation'])

export function assertImageProvider(provider) {
  if (typeof provider?.id !== 'string' || !provider.id.trim() ||
      (provider.name !== undefined && typeof provider.name !== 'string') ||
      (provider.nativeAlpha !== undefined && typeof provider.nativeAlpha !== 'boolean') ||
      typeof provider.draw !== 'function') throw refuse('Invalid image provider.')
  return provider
}

function endpoint(value, { allowHttp = false, allowLoopbackHttp = true }) {
  let url
  try { url = new URL(value) } catch { throw refuse('Invalid image endpoint.') }
  const http = url.protocol === 'http:' &&
    (allowHttp === true || (allowLoopbackHttp === true && loopback.has(url.hostname)))
  if (url.username || url.password || (url.protocol !== 'https:' && !http)) {
    throw refuse('Use an HTTPS image endpoint without embedded credentials.')
  }
  return url.href
}

async function* bounded(body, limit) {
  for await (const chunk of body) {
    limit -= chunk.byteLength
    if (limit < 0) throw refuse('Image response is too large.')
    yield chunk
  }
}

async function readBytes(body, limit) {
  const chunks = []
  for await (const chunk of bounded(body, limit)) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function imageResult(value) {
  const item = value?.data?.[0] ?? value?.image ?? value
  const base64 = item?.b64_json ?? item?.base64 ?? item?.partial_image_b64
  fromBase64(base64, DRAWING_BYTES, DRAWING_UNAVAILABLE)
  if (item.mimeType !== undefined && !binary.has(item.mimeType)) throw refuse(DRAWING_UNAVAILABLE)
  return item.mimeType ? { base64, mimeType: item.mimeType } : { base64 }
}

async function readImage(response, onPartial, fail) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (type === 'text/event-stream') {
    // Two partials and one full image. Each individual base64 is bounded too.
    for await (const { event, data } of sseEvents(bounded(response.body, 3 * jsonLimit))) {
      const name = data?.type ?? event
      if (name === 'error' || name.endsWith('.failed')) {
        const code = data?.error?.code ?? data?.code ?? data?.response?.error?.code
        fail(blockedCodes.has(code) ? blocked : DRAWING_UNAVAILABLE)
      }
      if (name.endsWith('partial_image')) {
        onPartial?.(imageResult(data).base64, Number(data.partial_image_index) || 0)
      } else if (name.endsWith('.completed')) return imageResult(data)
    }
    throw refuse(DRAWING_UNAVAILABLE)
  }
  if (binary.has(type)) {
    const bytes = await readBytes(response.body, DRAWING_BYTES)
    if (!bytes.length) throw refuse(DRAWING_UNAVAILABLE)
    return { base64: bytes.toString('base64'), mimeType: type }
  }
  const bytes = await readBytes(response.body, jsonLimit)
  return imageResult(JSON.parse(bytes.toString('utf8')))
}

async function failure(response) {
  if (response.status === 400) {
    const bytes = await readBytes(response.body, 64 * 1024)
    if (/content[_ -]?policy|moderation|safety/i.test(bytes.toString('utf8'))) {
      return blocked
    }
  } else await response.body?.cancel()
  if ([401, 403].includes(response.status)) return 'The drawing service refused authentication.'
  if (response.status === 429) return 'The drawing service rate limit was reached. Try again later.'
  return DRAWING_UNAVAILABLE
}

function requestBody(fields, input, headers, editMode, field) {
  const mediaType = input?.mediaType ?? input?.mimeType ?? 'image/png'
  if (input && !binary.has(mediaType)) throw refuse(DRAWING_UNAVAILABLE)
  const bytes = input && (input.data ??
    fromBase64(input.base64, DRAWING_BYTES, DRAWING_UNAVAILABLE))
  if (input && (!bytes.byteLength || bytes.byteLength > DRAWING_BYTES)) {
    throw refuse(DRAWING_UNAVAILABLE)
  }
  if (input && editMode === 'multipart') {
    headers.delete('content-type')
    const form = new FormData()
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) form.set(key, String(value))
    }
    const filename = mediaType === 'image/png' ? 'image.png' : 'image.jpg'
    form.append(field, new Blob([bytes], { type: mediaType }), filename)
    return form
  }
  headers.set('content-type', 'application/json')
  if (input) fields.image = { base64: Buffer.from(bytes).toString('base64'), mimeType: mediaType }
  return JSON.stringify(fields)
}

export function createHttpImageProvider(options = {}) {
  const {
    id = 'http', name = 'HTTP Image Provider', nativeAlpha = false,
    baseUrl, generateUrl, editUrl, editMode = 'multipart', multipartImageField = 'image[]',
    model, editModel = model, quality, responseFormat, stream = false, timeoutMs = 120_000,
    apiKey, getToken, headers, getHeaders, fetch = globalThis.fetch,
  } = options
  if (!['multipart', 'json'].includes(editMode) || typeof fetch !== 'function') {
    throw refuse('Invalid image provider options.')
  }
  const base = baseUrl && endpoint(baseUrl, options).replace(/\/+$/, '')
  const generate = endpoint(generateUrl ?? (base && base + '/images/generations'), options)
  const edit = endpoint(editUrl ?? (base ? base + '/images/edits' : generate), options)

  async function draw({
    prompt, size = '1024x1024', input, signal: caller, step, model: override,
    quality: level = quality, background = nativeAlpha ? 'transparent' : undefined, onPartial,
  }) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout
    let message = DRAWING_UNAVAILABLE
    function fail(reason) {
      message = reason
      throw refuse(message)
    }
    try {
      return await abortable(async () => {
        const requestHeaders = new Headers(headers)
        const dynamic = await getHeaders?.({ step, signal })
        new Headers(dynamic).forEach((value, key) => requestHeaders.set(key, value))
        const token = getToken ? await getToken({ step, signal }) : apiKey
        if (token) requestHeaders.set('Authorization', 'Bearer ' + token)
        const fields = {
          prompt, size, model: override ?? (input ? editModel : model), quality: level,
          background, response_format: responseFormat,
          ...(stream && { stream: true, partial_images: 2 }),
        }
        const body = requestBody(fields, input, requestHeaders, editMode, multipartImageField)
        signal.throwIfAborted()
        const response = await fetch(input ? edit : generate, {
          method: 'POST', headers: requestHeaders, body, signal, redirect: 'error',
        })
        if (!response.ok) fail(await failure(response))
        return readImage(response, onPartial, fail)
      }, signal)
    } catch {
      if (caller?.aborted) {
        if (caller.reason?.name === 'AbortError') throw caller.reason
        throw new DOMException('The drawing was stopped.', 'AbortError')
      }
      // Never pass through arbitrary callback, network, parser or server messages.
      throw refuse(timeout.aborted ? 'The drawing service timed out. Try again.' : message)
    }
  }
  return assertImageProvider({ id, name, nativeAlpha, draw })
}
