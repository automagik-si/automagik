// Automagik ID OIDC device-code login flow for provisioning personal llm.automagik.si virtual keys.
import { DEFAULT_GATEWAY_ORIGIN, DEFAULT_IDENTITY_ISSUER } from './models.js'
import { validateApiKey, validateBaseURL, validateGatewayOrigin } from './provider.js'

export const DEFAULT_CLIENT_NAME = 'alex-dsh'
export const DEFAULT_CLIENT_VERSION = '0.0.0'
export const MIN_POLL_INTERVAL_SEC = 2
export const MAX_POLL_INTERVAL_SEC = 30
export const DEFAULT_POLL_INTERVAL_SEC = 5
export const MIN_EXPIRES_IN_SEC = 30
export const MAX_EXPIRES_IN_SEC = 1800
export const DEFAULT_EXPIRES_IN_SEC = 600
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const MAX_RESPONSE_BYTES = 64 * 1024
const SLOW_DOWN_INCREMENT_SEC = 5

const DEVICE_CODE_RE = /^[\x21-\x7E]{4,512}$/
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function hasControlChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function stripControlChars(text) {
  let out = ''
  let prevSpace = false
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      if (!prevSpace) {
        out += ' '
        prevSpace = true
      }
    } else {
      out += text[i]
      prevSpace = false
    }
  }
  return out
}

function makeError(code, message) {
  return Object.assign(new Error(message), { code })
}

function scrubSecrets(text, secrets) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  return out.slice(0, 300)
}

function boundNumber(value, { min, max, fallback, label }) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw makeError('alex/device-invalid-response', `Invalid ${label} returned by device login endpoint`)
  }
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * Validate a verification URI returned by `/oidc/cli/device`.
 * Must be HTTPS on `id.automagik.si` (or the configured identityOrigin) or the same `gatewayOrigin`.
 * Local HTTP is allowed only when `gatewayOrigin` itself is an explicit local HTTP origin.
 */
export function validateVerificationUri(uri, { gatewayOrigin, identityOrigin = DEFAULT_IDENTITY_ISSUER } = {}) {
  const text = typeof uri === 'string' ? uri.trim() : ''
  if (text === '') {
    throw makeError('alex/device-invalid-response', 'Missing verification_uri in device login response')
  }
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw makeError('alex/device-invalid-response', 'Invalid verification_uri in device login response')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw makeError('alex/device-invalid-response', 'verification_uri must not include credentials')
  }

  const allowedGateway = validateGatewayOrigin(gatewayOrigin, { allowLocalHttp: true })
  const allowedIdentity = validateGatewayOrigin(identityOrigin, { allowLocalHttp: false })
  const allowedOrigins = new Set([allowedGateway, allowedIdentity])

  if (!allowedOrigins.has(parsed.origin)) {
    throw makeError(
      'alex/device-invalid-response',
      'verification_uri must be hosted on id.automagik.si or the configured Alex gateway origin',
    )
  }

  if (parsed.protocol !== 'https:' && parsed.origin !== allowedGateway) {
    throw makeError('alex/device-invalid-response', 'verification_uri must use https')
  }

  return parsed.toString()
}

/** Validate the API endpoint returned alongside the provisioned key. */
export function validateReturnedBaseURL(value, { gatewayOrigin = DEFAULT_GATEWAY_ORIGIN, allowLocalHttp = true } = {}) {
  if (typeof value !== 'string' || value.trim() === '' || /\p{Cc}/u.test(value)) {
    throw makeError('alex/device-invalid-base-url', 'Device login returned an invalid API base URL')
  }

  let normalized
  try {
    normalized = validateBaseURL(value, { allowLocalHttp })
  } catch (error) {
    if (error?.code !== 'alex/invalid-base-url') throw error
    throw makeError('alex/device-invalid-base-url', 'Device login returned an invalid API base URL')
  }

  const url = new URL(normalized)
  // Check the original path as well because URL parsing can collapse dot segments.
  if (url.pathname !== '/v1' || !/^https?:\/\/[^/\\?#@]+\/v1\/?$/i.test(value.trim())) {
    throw makeError('alex/device-invalid-base-url', 'Device login API base URL must point to /v1 without credentials, query, or fragment')
  }

  const host = url.hostname.toLowerCase()
  const trustedSubdomain = url.protocol === 'https:' && url.port === '' && host.endsWith('.automagik.si')
    && host.split('.').every(label => DNS_LABEL_RE.test(label))
  const trustedGatewayOrigin = validateGatewayOrigin(gatewayOrigin, { allowLocalHttp })
  if (!trustedSubdomain && url.origin !== trustedGatewayOrigin) {
    throw makeError('alex/device-invalid-base-url', 'Device login API base URL must use a trusted Automagik subdomain or the configured gateway origin')
  }
  return normalized
}

/**
 * Safely sanitize optional Automagik ID profile claims (`name`, `picture`).
 */
export function sanitizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return { name: null, picture: null }

  let name = null
  const rawName = raw.name ?? raw.display_name ?? raw.displayName
  if (typeof rawName === 'string') {
    const cleaned = stripControlChars(rawName).trim().slice(0, 120)
    if (cleaned !== '') name = cleaned
  }

  let picture = null
  const rawPicture = raw.picture ?? raw.avatar_url ?? raw.avatarUrl
  if (typeof rawPicture === 'string') {
    const candidate = rawPicture.trim()
    if (candidate !== '' && candidate.length <= 2048) {
      try {
        const url = new URL(candidate)
        if (url.protocol === 'https:' && url.username === '' && url.password === '') {
          picture = url.toString()
        }
      } catch {
        picture = null
      }
    }
  }

  return { name, picture }
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(makeError('alex/device-cancelled', 'Automagik ID login was cancelled'))
  }
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(makeError('alex/device-cancelled', 'Automagik ID login was cancelled'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

async function readJsonBounded(response, maxBytes = MAX_RESPONSE_BYTES) {
  const contentLengthHeader = response.headers?.get?.('content-length')
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch?.(() => {})
      throw makeError('alex/device-response-too-large', `Device login response exceeded ${maxBytes} byte limit`)
    }
  }

  let text
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let totalBytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value)
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {})
          throw makeError('alex/device-response-too-large', `Device login response exceeded ${maxBytes} byte limit`)
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock?.()
    }
    text = Buffer.concat(chunks, totalBytes).toString('utf8')
  } else {
    text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw makeError('alex/device-response-too-large', `Device login response exceeded ${maxBytes} byte limit`)
    }
  }

  if (text.trim() === '') return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function runWithRequestTimeout(fn, { timeoutMs, signal, timeoutMessage }) {
  if (signal?.aborted) {
    throw makeError('alex/device-cancelled', 'Automagik ID login was cancelled')
  }

  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => controller.abort(signal.reason)
  signal?.addEventListener?.('abort', onCallerAbort, { once: true })

  let rejectAbort
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject
  })
  const onControllerAbort = () => {
    if (signal?.aborted) {
      rejectAbort(makeError('alex/device-cancelled', 'Automagik ID login was cancelled'))
    } else if (timedOut) {
      rejectAbort(makeError('alex/device-timeout', timeoutMessage))
    }
  }
  controller.signal.addEventListener('abort', onControllerAbort, { once: true })

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('Request timed out'))
  }, timeoutMs)
  timer.unref?.()

  const work = Promise.resolve().then(() => fn(controller.signal))
  // Prevent unhandled rejection when abortPromise settles first.
  work.catch(() => {})

  try {
    return await Promise.race([work, abortPromise])
  } catch (error) {
    if (signal?.aborted) {
      throw makeError('alex/device-cancelled', 'Automagik ID login was cancelled')
    }
    if (timedOut || error?.code === 'alex/device-timeout') {
      throw makeError('alex/device-timeout', timeoutMessage)
    }
    if (error?.name === 'AbortError') {
      throw makeError('alex/device-cancelled', 'Automagik ID login was cancelled')
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onCallerAbort)
    controller.signal.removeEventListener('abort', onControllerAbort)
  }
}

/**
 * Create an Automagik ID CLI/DSH device-code authorization flow against the configured Alex gateway.
 */
export function createDeviceAuthFlow({
  gatewayOrigin = DEFAULT_GATEWAY_ORIGIN,
  identityOrigin = DEFAULT_IDENTITY_ISSUER,
  clientName = DEFAULT_CLIENT_NAME,
  clientVersion = DEFAULT_CLIENT_VERSION,
  fetch: fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  now = () => Date.now(),
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxResponseBytes = MAX_RESPONSE_BYTES,
  allowLocalHttp = true,
} = {}) {
  const origin = validateGatewayOrigin(gatewayOrigin, { allowLocalHttp })
  const verifiedIdentityOrigin = validateGatewayOrigin(identityOrigin, { allowLocalHttp: false })
  if (typeof fetchImpl !== 'function') {
    throw makeError('alex/unavailable', 'Fetch API is not available for Automagik ID device login')
  }
  const resolvedRequestTimeoutMs = typeof requestTimeoutMs === 'number' && Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
    ? requestTimeoutMs
    : DEFAULT_REQUEST_TIMEOUT_MS
  const resolvedMaxResponseBytes = typeof maxResponseBytes === 'number' && Number.isFinite(maxResponseBytes) && maxResponseBytes > 0
    ? Math.floor(maxResponseBytes)
    : MAX_RESPONSE_BYTES

  const cleanClientName = typeof clientName === 'string' && clientName.trim() !== ''
    ? clientName.trim().slice(0, 80)
    : DEFAULT_CLIENT_NAME
  const cleanClientVersion = typeof clientVersion === 'string' && clientVersion.trim() !== ''
    ? clientVersion.trim().slice(0, 40)
    : DEFAULT_CLIENT_VERSION

  async function start({ signal } = {}) {
    if (signal?.aborted) {
      throw makeError('alex/device-cancelled', 'Automagik ID login was cancelled')
    }
    let response
    let body
    try {
      const result = await runWithRequestTimeout(
        async (reqSignal) => {
          const res = await fetchImpl(`${origin}/oidc/cli/device`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
            },
            body: JSON.stringify({
              client_name: cleanClientName,
              client_version: cleanClientVersion,
            }),
            redirect: 'error',
            signal: reqSignal,
          })
          const parsed = await readJsonBounded(res, resolvedMaxResponseBytes)
          return { response: res, body: parsed }
        },
        {
          timeoutMs: resolvedRequestTimeoutMs,
          signal,
          timeoutMessage: 'Timed out reaching Automagik Alex gateway to start device login',
        },
      )
      response = result.response
      body = result.body
    } catch (error) {
      if (
        error?.code === 'alex/device-cancelled'
        || error?.code === 'alex/device-timeout'
        || error?.code === 'alex/device-response-too-large'
      ) {
        throw error
      }
      if (signal?.aborted || error?.name === 'AbortError') {
        throw makeError('alex/device-cancelled', 'Automagik ID login was cancelled')
      }
      throw makeError('alex/device-network-error', `Could not reach Automagik Alex gateway to start device login: ${scrubSecrets(error?.message ?? error, [])}`)
    }

    if (!response.ok) {
      const detail = typeof body?.error_description === 'string'
        ? body.error_description
        : typeof body?.error === 'string'
          ? body.error
          : `HTTP ${response.status}`
      throw makeError('alex/device-start-failed', `Failed to start Automagik ID device login: ${scrubSecrets(detail, [])}`)
    }
    if (!body) {
      throw makeError('alex/device-invalid-response', 'Device login endpoint returned invalid JSON')
    }

    const deviceCode = typeof body.device_code === 'string' ? body.device_code.trim() : ''
    if (!DEVICE_CODE_RE.test(deviceCode)) {
      throw makeError('alex/device-invalid-response', 'Device login endpoint returned an invalid device_code')
    }

    const userCode = typeof body.user_code === 'string' ? body.user_code.trim() : ''
    if (userCode === '' || userCode.length > 64 || hasControlChars(userCode)) {
      throw makeError('alex/device-invalid-response', 'Device login endpoint returned an invalid user_code')
    }

    const verificationUri = validateVerificationUri(body.verification_uri, {
      gatewayOrigin: origin,
      identityOrigin: verifiedIdentityOrigin,
    })

    let verificationUriComplete
    if (body.verification_uri_complete !== undefined && body.verification_uri_complete !== null) {
      verificationUriComplete = validateVerificationUri(body.verification_uri_complete, {
        gatewayOrigin: origin,
        identityOrigin: verifiedIdentityOrigin,
      })
    }

    const intervalSec = boundNumber(body.interval, {
      min: MIN_POLL_INTERVAL_SEC,
      max: MAX_POLL_INTERVAL_SEC,
      fallback: DEFAULT_POLL_INTERVAL_SEC,
      label: 'interval',
    })
    const expiresInSec = boundNumber(body.expires_in, {
      min: MIN_EXPIRES_IN_SEC,
      max: MAX_EXPIRES_IN_SEC,
      fallback: DEFAULT_EXPIRES_IN_SEC,
      label: 'expires_in',
    })

    return {
      deviceCode,
      userCode,
      verificationUri,
      ...(verificationUriComplete ? { verificationUriComplete } : {}),
      intervalSec,
      expiresInSec,
      expiresAt: now() + expiresInSec * 1000,
    }
  }

  async function poll({
    deviceCode,
    intervalSec = DEFAULT_POLL_INTERVAL_SEC,
    expiresInSec = DEFAULT_EXPIRES_IN_SEC,
    signal,
    onStatus,
  } = {}) {
    const code = typeof deviceCode === 'string' ? deviceCode.trim() : ''
    if (!DEVICE_CODE_RE.test(code)) {
      throw makeError('alex/device-invalid-code', 'A valid deviceCode is required to poll device login')
    }

    let currentIntervalSec = boundNumber(intervalSec, {
      min: MIN_POLL_INTERVAL_SEC,
      max: MAX_POLL_INTERVAL_SEC,
      fallback: DEFAULT_POLL_INTERVAL_SEC,
      label: 'intervalSec',
    })
    const boundedExpiresInSec = boundNumber(expiresInSec, {
      min: MIN_EXPIRES_IN_SEC,
      max: MAX_EXPIRES_IN_SEC,
      fallback: DEFAULT_EXPIRES_IN_SEC,
      label: 'expiresInSec',
    })
    const deadline = now() + boundedExpiresInSec * 1000

    for (;;) {
      if (signal?.aborted) {
        throw makeError('alex/device-cancelled', 'Automagik ID login was cancelled')
      }
      if (now() >= deadline) {
        throw makeError('alex/device-expired', 'Automagik ID login code expired. Start a new login.')
      }

      let response
      let body
      let transient5xx = false
      const perRequestTimeoutMs = Math.min(resolvedRequestTimeoutMs, Math.max(1, deadline - now()))
      try {
        const result = await runWithRequestTimeout(
          async (reqSignal) => {
            const res = await fetchImpl(`${origin}/oidc/cli/device/poll`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                accept: 'application/json',
              },
              body: JSON.stringify({ device_code: code }),
              redirect: 'error',
              signal: reqSignal,
            })
            if (res.status >= 500 && res.status <= 599) {
              await res.body?.cancel?.().catch?.(() => {})
              return { response: res, body: null, transient5xx: true }
            }
            const parsed = await readJsonBounded(res, resolvedMaxResponseBytes)
            return { response: res, body: parsed, transient5xx: false }
          },
          {
            timeoutMs: perRequestTimeoutMs,
            signal,
            timeoutMessage: 'Timed out polling Automagik Alex gateway for device login',
          },
        )
        response = result.response
        body = result.body
        transient5xx = result.transient5xx
      } catch (error) {
        if (
          error?.code === 'alex/device-cancelled'
          || error?.code === 'alex/device-timeout'
          || error?.code === 'alex/device-response-too-large'
        ) {
          throw error
        }
        if (signal?.aborted || error?.name === 'AbortError') {
          throw makeError('alex/device-cancelled', 'Automagik ID login was cancelled')
        }
        throw makeError(
          'alex/device-network-error',
          `Network error while polling Automagik ID login: ${scrubSecrets(error?.message ?? error, [code])}`,
        )
      }

      if (transient5xx) {
        onStatus?.('transient_error')
        const remainingMs = deadline - now()
        if (remainingMs <= 0) {
          throw makeError('alex/device-expired', 'Automagik ID login code expired. Start a new login.')
        }
        await sleep(Math.min(currentIntervalSec * 1000, remainingMs), signal)
        continue
      }

      if (!body) {
        throw makeError('alex/device-invalid-response', 'Device login poll endpoint returned invalid JSON')
      }

      const state = typeof body.error === 'string'
        ? body.error
        : typeof body.status === 'string'
          ? body.status
          : ''

      if (state === 'authorization_pending' || state === 'pending') {
        onStatus?.('authorization_pending')
        const remainingMs = deadline - now()
        if (remainingMs <= 0) {
          throw makeError('alex/device-expired', 'Automagik ID login code expired. Start a new login.')
        }
        await sleep(Math.min(currentIntervalSec * 1000, remainingMs), signal)
        continue
      }

      if (state === 'slow_down') {
        currentIntervalSec = Math.min(MAX_POLL_INTERVAL_SEC, currentIntervalSec + SLOW_DOWN_INCREMENT_SEC)
        onStatus?.('slow_down')
        const remainingMs = deadline - now()
        if (remainingMs <= 0) {
          throw makeError('alex/device-expired', 'Automagik ID login code expired. Start a new login.')
        }
        await sleep(Math.min(currentIntervalSec * 1000, remainingMs), signal)
        continue
      }

      if (state === 'access_denied' || state === 'denied') {
        throw makeError('alex/device-denied', 'Automagik ID login was denied.')
      }

      if (state === 'expired_token' || state === 'expired') {
        throw makeError('alex/device-expired', 'Automagik ID login code expired. Start a new login.')
      }

      const rawKey = body.api_key ?? body.apiKey
      if (response.ok && typeof rawKey === 'string') {
        let apiKey
        try {
          apiKey = validateApiKey(rawKey)
        } catch {
          throw makeError('alex/device-invalid-key', 'Automagik ID login returned an invalid API key')
        }
        const profile = sanitizeProfile(body.profile ?? body.user ?? body)
        const { base_url: snakeCaseBaseURL, baseUrl: camelCaseBaseURL } = body
        const returnedBaseURL = snakeCaseBaseURL ?? camelCaseBaseURL
        if (returnedBaseURL == null) return { apiKey, profile }

        const validationOptions = { gatewayOrigin: origin, allowLocalHttp }
        const baseURL = validateReturnedBaseURL(returnedBaseURL, validationOptions)
        if (snakeCaseBaseURL != null && camelCaseBaseURL != null
          && validateReturnedBaseURL(camelCaseBaseURL, validationOptions) !== baseURL) {
          throw makeError('alex/device-invalid-base-url', 'Device login returned conflicting API base URLs')
        }
        return { apiKey, profile, baseURL }
      }

      const detail = typeof body.error_description === 'string'
        ? body.error_description
        : state !== ''
          ? state
          : `HTTP ${response.status}`
      throw makeError(
        'alex/device-poll-failed',
        `Automagik ID device login failed: ${scrubSecrets(detail, [code, typeof rawKey === 'string' ? rawKey : ''])}`,
      )
    }
  }

  return {
    gatewayOrigin: origin,
    identityOrigin: verifiedIdentityOrigin,
    start,
    poll,
  }
}
