// DSH llm-pi-ai provider route management and credential wiring for Automagik Alex.
import { isDeepStrictEqual } from 'node:util'
import {
  ALEX_MODELS,
  API_KEY_ENV,
  API_PROTOCOL,
  DEFAULT_BASE_URL,
  DSH_COMPAT,
  PROVIDER_DISPLAY_NAME,
  PROVIDER_ID,
  toDshModelProfile,
} from './models.js'

export const PI_AI_NS = 'llm-pi-ai'

const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

// Exact top-level keys accepted by @deepseek-ai/dsh-llm-pi-ai PiAiProviderProfile (beyond fields we set).
const PRESERVED_PROFILE_KEYS = [
  'headers',
  'reasoning',
  'thinkingBudgets',
  'cacheRetention',
  'transport',
  'timeoutMs',
  'websocketConnectTimeoutMs',
  'streamIdleTimeoutMs',
  'maxRequestImageBytes',
  'maxRequestImages',
  'imageOffloadCountQuantum',
  'requestImagePixelBudget',
  'requestImageMaxBytes',
  'defaultContextWindow',
  'defaultMaxTokens',
  'defaultInput',
  'retryPolicy',
]

// Exact compat keys offered by DSH's openai-completions gate (COMPLETIONS_COMPAT_GATE).
const OFFERED_COMPLETIONS_COMPAT_KEYS = new Set([
  'supportsStore',
  'supportsDeveloperRole',
  'supportsReasoningEffort',
  'supportsUsageInStreaming',
  'supportsFinishReason',
  'maxTokensField',
  'requiresToolResultName',
  'requiresAssistantAfterToolResult',
  'requiresThinkingAsText',
  'requiresReasoningContentOnAssistantMessages',
  'thinkingFormat',
  'chatTemplateKwargs',
  'chatTemplateArgs',
  'supportsThinkingTokenBudget',
  'thinkingTokenBudgetField',
  'vllmPriority',
  'supportsStrictMode',
  'cacheControlFormat',
  'supportsLongCacheRetention',
])

const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

function makeError(code, message) {
  return Object.assign(new Error(message), { code })
}

function sanitizeMessage(error, secret) {
  let message = typeof error?.message === 'string' ? error.message : String(error ?? 'Unknown error')
  if (secret && secret.length > 0 && message.includes(secret)) {
    message = message.split(secret).join('[REDACTED]')
  }
  return message.slice(0, 300)
}

function parseHttpUrl(value, { allowLocalHttp = true, code, label }) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') throw makeError(code, `${label} must be a valid https URL`)
  let url
  try {
    url = new URL(text)
  } catch {
    throw makeError(code, `${label} must be a valid https URL`)
  }
  if (url.username !== '' || url.password !== '') {
    throw makeError(code, `${label} must not include credentials`)
  }
  if (url.search !== '' || url.hash !== '') {
    throw makeError(code, `${label} must not include query parameters or fragments`)
  }
  if (url.protocol === 'https:') return url
  if (url.protocol === 'http:' && allowLocalHttp && LOCAL_HOSTS.has(url.hostname.toLowerCase())) {
    return url
  }
  throw makeError(code, `${label} must use https (or http on localhost/127.0.0.1 for local development)`)
}

/**
 * Validate an API key for HTTP Authorization headers.
 * Matches DSH's strict key check and never echoes the rejected value in errors.
 */
export function validateApiKey(value) {
  const key = typeof value === 'string' ? value.trim() : ''
  if (key === '') throw makeError('alex/invalid-api-key', 'Enter the API key')
  if (/^[A-Za-z_][A-Za-z0-9_]*=[^=]/.test(key)) {
    throw makeError('alex/invalid-api-key', 'Paste only the key, not a NAME=value line')
  }
  if (/^(["']).*\1$/.test(key)) {
    throw makeError('alex/invalid-api-key', 'Paste the key without quotes')
  }
  if (!/^[\x21-\x7E]+$/.test(key)) {
    throw makeError('alex/invalid-api-key', 'An API key has no spaces or special characters')
  }
  return key
}

/**
 * Validate a gateway origin (scheme + host + optional port, no path/query/hash/credentials).
 * Strips trailing slash and returns the normalized origin string.
 */
export function validateGatewayOrigin(value, { allowLocalHttp = true } = {}) {
  const url = parseHttpUrl(value, { allowLocalHttp, code: 'alex/invalid-origin', label: 'Gateway origin' })
  if (url.pathname !== '' && url.pathname !== '/') {
    throw makeError('alex/invalid-origin', 'Gateway origin must not include a path')
  }
  return url.origin
}

/**
 * Validate an API base URL (e.g. `https://llm.automagik.si/v1`) and strip trailing slashes.
 */
export function validateBaseURL(value, { allowLocalHttp = true } = {}) {
  const url = parseHttpUrl(value, { allowLocalHttp, code: 'alex/invalid-base-url', label: 'Base URL' })
  const pathname = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${pathname}`
}

/**
 * Validate a DSH credential reference name (environment variable identifier).
 */
export function validateApiKeyEnv(value) {
  const ref = typeof value === 'string' ? value.trim() : ''
  if (!CREDENTIAL_REF_RE.test(ref)) {
    throw makeError('alex/invalid-credential-ref', 'API key reference must be a valid environment variable name')
  }
  return ref
}

function filterCompat(raw) {
  if (!isPlainObject(raw)) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (OFFERED_COMPLETIONS_COMPAT_KEYS.has(key) && value != null) {
      out[key] = value
    }
  }
  return out
}

function mergeModels(explicitModels, existingModels) {
  if (Array.isArray(explicitModels)) {
    if (explicitModels.length === 0) {
      throw makeError('alex/invalid-model', 'At least one model is required')
    }
    const built = explicitModels.map(toDshModelProfile)
    const ids = new Set(built.map(model => model.id))
    if (ids.size !== built.length) {
      throw makeError('alex/invalid-model', 'Duplicate model ids are not allowed')
    }
    return built
  }

  const existingById = new Map()
  const extras = []
  const canonicalIds = new Set(ALEX_MODELS.map(model => model.id))
  if (Array.isArray(existingModels)) {
    for (const entry of existingModels) {
      const id = typeof entry === 'string' ? entry.trim() : typeof entry?.id === 'string' ? entry.id.trim() : ''
      if (id === '' || existingById.has(id)) continue
      existingById.set(id, entry)
      if (!canonicalIds.has(id)) extras.push(entry)
    }
  }

  const merged = ALEX_MODELS.map((canonical) => {
    const base = toDshModelProfile(canonical)
    const user = existingById.get(canonical.id)
    if (!isPlainObject(user)) return base
    const next = toDshModelProfile({
      ...canonical,
      ...(typeof user.name === 'string' && user.name.trim() !== '' ? { name: user.name } : {}),
      ...(Number.isInteger(user.contextWindow) && user.contextWindow > 0 ? { contextWindow: user.contextWindow } : {}),
      ...(Number.isInteger(user.maxTokens) && user.maxTokens > 0 ? { maxTokens: user.maxTokens } : {}),
      ...(Array.isArray(user.input) && user.input.length > 0 ? { input: user.input } : {}),
      ...(user.reasoningEfforts !== undefined ? { reasoningEfforts: user.reasoningEfforts } : {}),
    })
    const compat = filterCompat(user.compat)
    if (Object.keys(compat).length > 0) next.compat = compat
    return next
  })

  for (const extra of extras) {
    const profile = toDshModelProfile(extra)
    if (isPlainObject(extra?.compat)) {
      const compat = filterCompat(extra.compat)
      if (Object.keys(compat).length > 0) profile.compat = compat
      else delete profile.compat
    }
    merged.push(profile)
  }

  return merged
}

/**
 * Build a schema-valid DSH `llm-pi-ai.providers.alex` route profile, preserving explicit
 * user customizations (baseURL, displayName, headers, retryPolicy, compat overrides, extra models).
 */
export function buildAlexRoute({ baseURL, apiKeyEnv, displayName, models, existing, allowLocalHttp = true } = {}) {
  const prev = isPlainObject(existing) ? existing : {}

  let resolvedBaseURL
  if (baseURL !== undefined) {
    resolvedBaseURL = validateBaseURL(baseURL, { allowLocalHttp })
  } else if (typeof prev.baseURL === 'string' && prev.baseURL.trim() !== '') {
    resolvedBaseURL = validateBaseURL(prev.baseURL, { allowLocalHttp })
  } else {
    resolvedBaseURL = DEFAULT_BASE_URL
  }

  const resolvedDisplayName = typeof displayName === 'string' && displayName.trim() !== ''
    ? displayName.trim()
    : typeof prev.displayName === 'string' && prev.displayName.trim() !== ''
      ? prev.displayName.trim()
      : PROVIDER_DISPLAY_NAME

  let resolvedApiKeyEnv
  if (apiKeyEnv === null) {
    resolvedApiKeyEnv = undefined
  } else if (apiKeyEnv !== undefined) {
    resolvedApiKeyEnv = validateApiKeyEnv(apiKeyEnv)
  } else if (typeof prev.apiKeyEnv === 'string' && prev.apiKeyEnv.trim() !== '') {
    resolvedApiKeyEnv = validateApiKeyEnv(prev.apiKeyEnv)
  } else {
    resolvedApiKeyEnv = API_KEY_ENV
  }

  const route = {
    displayName: resolvedDisplayName,
    api: API_PROTOCOL,
    baseURL: resolvedBaseURL,
    ...(resolvedApiKeyEnv !== undefined ? { apiKeyEnv: resolvedApiKeyEnv } : {}),
    compat: {
      ...DSH_COMPAT,
      ...filterCompat(prev.compat),
    },
    models: mergeModels(models, prev.models),
  }

  for (const key of PRESERVED_PROFILE_KEYS) {
    if (prev[key] !== undefined) {
      route[key] = structuredClone(prev[key])
    }
  }

  return route
}

function getServices(ctx) {
  if (!ctx || typeof ctx !== 'object') return { settings: undefined, credentials: undefined }
  if (typeof ctx.get === 'function') {
    return {
      settings: ctx.get('settings'),
      credentials: ctx.get('credentials'),
    }
  }
  return {
    settings: ctx.settings,
    credentials: ctx.credentials,
  }
}

function getPiAiSection(settings) {
  if (!settings || typeof settings.describe !== 'function') return undefined
  let sections
  try {
    sections = settings.describe({ redactSecrets: true })
  } catch {
    try {
      sections = settings.describe()
    } catch {
      return undefined
    }
  }
  return Array.isArray(sections) ? sections.find(entry => entry?.ns === PI_AI_NS) : undefined
}

/**
 * Inspect whether Automagik Alex is available, registered in llm-pi-ai, and backed by a configured key.
 */
export async function getAlexStatus(ctx, { apiKeyEnv = API_KEY_ENV } = {}) {
  const { settings, credentials } = getServices(ctx)
  const section = getPiAiSection(settings)
  if (!section || !credentials || typeof credentials.describe !== 'function') {
    return {
      available: false,
      configured: false,
      routeRegistered: false,
      keyConfigured: false,
      keyWritable: false,
      providerId: PROVIDER_ID,
      apiKeyEnv,
      baseURL: DEFAULT_BASE_URL,
      modelCount: 0,
    }
  }

  const route = section.value?.providers?.[PROVIDER_ID]
  const ref = typeof route?.apiKeyEnv === 'string' && route.apiKeyEnv !== '' ? route.apiKeyEnv : apiKeyEnv
  const info = await credentials.describe(ref).catch(() => undefined)
  const keyConfigured = info?.configured === true
  const keyWritable = info?.writable !== false
  const routeRegistered = isPlainObject(route)

  return {
    available: true,
    configured: routeRegistered && keyConfigured,
    routeRegistered,
    keyConfigured,
    keyWritable,
    providerId: PROVIDER_ID,
    apiKeyEnv: ref,
    baseURL: typeof route?.baseURL === 'string' && route.baseURL !== '' ? route.baseURL : DEFAULT_BASE_URL,
    modelCount: Array.isArray(route?.models) ? route.models.length : 0,
  }
}

/**
 * Register or update `llm-pi-ai.providers.alex` cleanly in DSH settings.
 * When `idempotent: true`, skips mutating if the stored route already matches.
 */
export async function installAlexRoute(ctx, options = {}) {
  const { settings } = getServices(ctx)
  const section = getPiAiSection(settings)
  if (!settings || typeof settings.mutate !== 'function' || !section) {
    throw makeError('alex/unavailable', 'DSH llm-pi-ai settings are not available in this environment')
  }

  const existing = section.user?.providers?.[PROVIDER_ID] ?? section.value?.providers?.[PROVIDER_ID]
  const route = buildAlexRoute({ ...options, existing })

  if (options.idempotent === true && isPlainObject(existing) && isDeepStrictEqual(existing, route)) {
    return { changed: false, route: existing }
  }

  try {
    await settings.mutate(
      PI_AI_NS,
      [{ op: 'set', path: ['providers', PROVIDER_ID], value: route }],
      section.revision,
    )
  } catch (error) {
    if (error?.code === 'SETTINGS_CONFLICT') {
      throw makeError('alex/settings-conflict', 'DSH model settings changed while saving the Alex route. Try again.')
    }
    throw makeError('alex/route-save-failed', `Failed to save the Alex provider route: ${sanitizeMessage(error)}`)
  }

  return { changed: true, route }
}

/**
 * Store the Alex API key in DSH credentials and register `llm-pi-ai.providers.alex`.
 * Rolls back the credential cleanly if saving the settings route fails.
 */
export async function connectWithApiKey(ctx, apiKey, options = {}) {
  const key = validateApiKey(apiKey)
  const apiKeyEnv = validateApiKeyEnv(options.apiKeyEnv ?? API_KEY_ENV)
  const { settings, credentials } = getServices(ctx)
  const section = getPiAiSection(settings)

  if (!settings || typeof settings.mutate !== 'function' || !section || !credentials || typeof credentials.set !== 'function') {
    throw makeError('alex/unavailable', 'DSH model settings or credential store are not available')
  }

  if (typeof credentials.describe === 'function') {
    const info = await credentials.describe(apiKeyEnv).catch(() => undefined)
    if (info?.writable === false) {
      throw makeError('alex/readonly-credential', `${apiKeyEnv} is managed outside DSH and cannot be overwritten here`)
    }
  }

  const previous = typeof credentials.resolve === 'function'
    ? await credentials.resolve(apiKeyEnv).catch(() => undefined)
    : undefined

  try {
    await credentials.set(apiKeyEnv, key)
  } catch (error) {
    throw makeError('alex/credential-save-failed', `Failed to store ${apiKeyEnv}: ${sanitizeMessage(error, key)}`)
  }

  let saved
  try {
    saved = await installAlexRoute(ctx, { ...options, apiKeyEnv })
  } catch (error) {
    const rollback = previous?.source === 'file' && typeof previous.value === 'string'
      ? credentials.set(apiKeyEnv, previous.value)
      : typeof credentials.unset === 'function'
        ? credentials.unset(apiKeyEnv)
        : Promise.resolve()
    await rollback.catch(() => {})
    throw makeError(error?.code ?? 'alex/route-save-failed', sanitizeMessage(error, key))
  }

  return {
    connected: true,
    providerId: PROVIDER_ID,
    apiKeyEnv,
    baseURL: saved.route.baseURL,
    models: saved.route.models.length,
  }
}

/**
 * Remove the user-configured `llm-pi-ai.providers.alex` route and optionally unset its credential
 * (unless another provider shares the same credential reference or it is read-only).
 */
export async function disconnectAlex(ctx, { removeKey = true, apiKeyEnv } = {}) {
  const { settings, credentials } = getServices(ctx)
  const section = getPiAiSection(settings)
  if (!settings || typeof settings.mutate !== 'function' || !section) {
    throw makeError('alex/unavailable', 'DSH llm-pi-ai settings are not available in this environment')
  }

  const inUser = section.user?.providers?.[PROVIDER_ID] !== undefined
  const inBase = section.base?.providers?.[PROVIDER_ID] !== undefined
  if (inBase && !inUser) {
    throw makeError('alex/base-route', 'The Alex provider route is part of the base profile and cannot be removed')
  }

  const current = section.value?.providers?.[PROVIDER_ID]
  const ref = typeof current?.apiKeyEnv === 'string' && current.apiKeyEnv !== ''
    ? current.apiKeyEnv
    : validateApiKeyEnv(apiKeyEnv ?? API_KEY_ENV)

  let routeRemoved = false
  if (inUser) {
    try {
      await settings.mutate(
        PI_AI_NS,
        [{ op: 'unset', path: ['providers', PROVIDER_ID] }],
        section.revision,
      )
      routeRemoved = true
    } catch (error) {
      if (error?.code === 'SETTINGS_CONFLICT') {
        throw makeError('alex/settings-conflict', 'DSH model settings changed while removing the Alex route. Try again.')
      }
      throw makeError('alex/route-remove-failed', `Failed to remove the Alex provider route: ${sanitizeMessage(error)}`)
    }
  }

  let keyRemoved = false
  if (removeKey && credentials && typeof credentials.unset === 'function') {
    const providers = section.value?.providers ?? {}
    const shared = Object.entries(providers).some(([id, profile]) => id !== PROVIDER_ID && profile?.apiKeyEnv === ref)
    if (!shared) {
      const info = typeof credentials.describe === 'function'
        ? await credentials.describe(ref).catch(() => undefined)
        : { configured: true, writable: true }
      if (info?.configured === true && info?.writable !== false) {
        await credentials.unset(ref)
        keyRemoved = true
      }
    }
  }

  return {
    disconnected: true,
    providerId: PROVIDER_ID,
    routeRemoved,
    keyRemoved,
  }
}

/**
 * Idempotently activate `llm-pi-ai.providers.alex` on startup when `AUTOMAGIK_LLM_API_KEY`
 * is already configured in DSH credentials or environment, without clobbering user customizations.
 */
export async function autoActivateAlex(ctx, options = {}) {
  const apiKeyEnv = validateApiKeyEnv(options.apiKeyEnv ?? API_KEY_ENV)
  const { settings, credentials } = getServices(ctx)
  const section = getPiAiSection(settings)
  if (!settings || typeof settings.mutate !== 'function' || !section || !credentials || typeof credentials.describe !== 'function') {
    return { activated: false, reason: 'unavailable' }
  }

  const info = await credentials.describe(apiKeyEnv).catch(() => undefined)
  if (info?.configured !== true) {
    return { activated: false, reason: 'no-key' }
  }

  const existing = section.user?.providers?.[PROVIDER_ID] ?? section.value?.providers?.[PROVIDER_ID]
  // Preserve any explicit baseURL the user already saved; only pass config baseURL when creating fresh.
  const routeOptions = {
    ...options,
    apiKeyEnv,
    ...(isPlainObject(existing) && typeof existing.baseURL === 'string' && existing.baseURL.trim() !== ''
      ? { baseURL: undefined }
      : {}),
    idempotent: true,
  }

  const result = await installAlexRoute(ctx, routeOptions)
  return {
    activated: true,
    changed: result.changed,
    route: result.route,
  }
}
