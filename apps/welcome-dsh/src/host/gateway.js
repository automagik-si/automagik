// Auto-provisioning an OpenAI-compatible LLM gateway from environment variables on boot.
//
//   AUTOMAGIK_LLM_GATEWAY_URL             required http(s):// base URL (bare origin gets /v1)
//   AUTOMAGIK_LLM_GATEWAY_KEY             API key in RAM (entrypoint reads AUTOMAGIK_LLM_GATEWAY_KEY_FILE)
//   AUTOMAGIK_LLM_GATEWAY_NAME            optional display name (default "AI Gateway")
//   AUTOMAGIK_LLM_GATEWAY_MODELS          optional comma-separated model ids (else GET <baseURL>/models)
//   AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW  optional context override (1,024 to 10,000,000 tokens)
//   AUTOMAGIK_LLM_GATEWAY_MAX_TOKENS      optional output override (256 to 1,000,000 tokens)
//   AUTOMAGIK_LLM_DEFAULT_MODEL           optional initial default model id
//
// Valid host overrides take priority over discovered capacities. The context falls back to
// 128,000 tokens. The output limit must fit strictly within the context and falls back to
// 16,384 tokens or one quarter of the context, rounded down, whichever is smaller.
//
// The key never enters settings, credentials storage, replies or logs: the pi-ai route
// references AUTOMAGIK_LLM_GATEWAY_KEY via `apiKeyEnv`, resolved per request from the process
// environment.
export const PI_AI = 'llm-pi-ai'
export const GATEWAY_ROUTE_ID = 'gateway'
export const GATEWAY_KEY_REF = 'AUTOMAGIK_LLM_GATEWAY_KEY'
export const DEFAULT_GATEWAY_NAME = 'AI Gateway'
export const DEFAULT_GATEWAY_CONTEXT_WINDOW = 128_000
export const DEFAULT_GATEWAY_MAX_TOKENS = 16_384

const GATEWAY_ENV_NAMES = [
  'AUTOMAGIK_LLM_GATEWAY_URL',
  'AUTOMAGIK_LLM_GATEWAY_NAME',
  'AUTOMAGIK_LLM_GATEWAY_MODELS',
  'AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW',
  'AUTOMAGIK_LLM_GATEWAY_MAX_TOKENS',
  'AUTOMAGIK_LLM_DEFAULT_MODEL',
  GATEWAY_KEY_REF,
]
const DEEPSEEK_DEFAULT_PROVIDERS = new Set(['deepseek', 'deepseek-official', 'deepseek-account'])
const ENTRY = 'omni-ai'
const DEEPSEEK_REF = 'DEEPSEEK_API_KEY'
const DEEPSEEK_ACCOUNT = 'deepseek-account-platform/default'

/**
 * Resolve gateway environment variables strictly from the host process environment when DSH's
 * `launchEnvironment` snapshot is available, ignoring untrusted workspace `.env` (`project-env`)
 * entries. Tests may pass `explicitEnv` to override.
 */
export function trustedGatewayEnv(ctx, explicitEnv) {
  if (explicitEnv !== undefined) return explicitEnv
  let launchEnv
  try {
    launchEnv = ctx?.get?.('launchEnvironment')
  } catch {
    launchEnv = undefined
  }
  if (typeof launchEnv?.getFrom === 'function') {
    const out = {}
    for (const name of GATEWAY_ENV_NAMES) {
      const value = launchEnv.getFrom(name, ['process'])?.value
      if (typeof value === 'string') out[name] = value
    }
    return out
  }
  return process.env
}
const TIMEOUT_MS = 15_000
const MAX_MODELS = 500
const MAX_ID = 200
const MAX_NAME = 64
const CONTEXT_WINDOW_RANGE = [1024, 10_000_000]
const MAX_TOKENS_RANGE = [256, 1_000_000]
// A model listing is small; a gateway that sends more is not read past this.
const MAX_BODY = 2 * 1024 * 1024
const DEFAULT_RETRY_DELAYS = Object.freeze([2_000, 5_000])

const refused = message => Object.assign(new Error(message), { code: 'omni-ai/refused' })

// A gateway base URL: http(s) only, no credentials, query or fragment, no trailing
// slash. A bare origin gets /v1, where OpenAI-compatible gateways serve their API.
export function cleanBaseUrl(text) {
  const value = typeof text === 'string' ? text.trim() : ''
  if (!/^https?:\/\//i.test(value)) return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.username || url.password || url.search || url.hash) return null
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path === '' ? '/v1' : path}`
}

function firstTokenLimit([min, max], ...values) {
  return values.find(value => Number.isInteger(value) && value >= min && value <= max)
}

function tokenLimitFromEnv(raw, range) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return /^\d+$/.test(value) ? firstTokenLimit(range, Number(value)) : undefined
}

// Model ids and capacities from an OpenAI-style listing, in first-seen order.
function modelSpecsOf(body) {
  const specs = new Map()
  for (const item of Array.isArray(body?.data) ? body.data : []) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (id === '' || id.length > MAX_ID || specs.has(id)) continue
    const contextWindow = firstTokenLimit(CONTEXT_WINDOW_RANGE,
      item.contextWindow, item.context_window, item.context_length, item.max_model_len,
      item.max_input_tokens, item.model_info?.max_input_tokens, item.model_info?.max_tokens)
    // Gateways may report total context as max_tokens, so only use explicit output limits.
    const maxTokens = firstTokenLimit(MAX_TOKENS_RANGE,
      item.maxTokens, item.max_output_tokens, item.max_completion_tokens, item.model_info?.max_output_tokens)
    specs.set(id, { id, contextWindow, maxTokens })
    if (specs.size === MAX_MODELS) break
  }
  return [...specs.values()]
}

export function modelIdsOf(body) {
  return modelSpecsOf(body).map(model => model.id)
}

// The body as text, refused past MAX_BODY without reading the rest.
async function cappedText(response) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => {})
      throw new Error('too large')
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

async function listModelSpecs(fetchImpl, baseURL, apiKey, signal) {
  const signals = [AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]
  let response
  try {
    // No redirects: the key is for this address only.
    response = await fetchImpl(`${baseURL}/models`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any(signals),
    })
  } catch {
    throw refused(`Could not reach ${baseURL}/models. Check the address and that the gateway is running.`)
  }
  if (response.status === 401 || response.status === 403) {
    throw Object.assign(refused(`The gateway at ${baseURL} refused this key (HTTP ${response.status}).`), { status: response.status })
  }
  if (!response.ok) {
    throw Object.assign(refused(`The gateway at ${baseURL} answered HTTP ${response.status} for /models.`), { status: response.status })
  }
  try {
    return modelSpecsOf(JSON.parse(await cappedText(response)))
  } catch {
    throw refused(`The gateway at ${baseURL} did not answer /models with a JSON model list.`)
  }
}

export async function listModels(fetchImpl, baseURL, apiKey, signal) {
  return (await listModelSpecs(fetchImpl, baseURL, apiKey, signal)).map(model => model.id)
}

function cleanModelId(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '' || value.length > MAX_ID || /\s/.test(value)) return null
  return value
}

export function normalizeDefaultModel(raw) {
  const value = cleanModelId(raw)
  if (value === null) return null
  const prefix = `${GATEWAY_ROUTE_ID}/`
  const bare = value.startsWith(prefix) ? value.slice(prefix.length) : value
  return bare !== '' ? bare : null
}

function parseModelsCsv(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  const ids = []
  for (const part of raw.split(',')) {
    const id = cleanModelId(part)
    if (id !== null && !ids.includes(id)) ids.push(id)
    if (ids.length === MAX_MODELS) break
  }
  return ids
}

export function parseGatewayEnv(env = process.env) {
  const rawUrl = typeof env?.AUTOMAGIK_LLM_GATEWAY_URL === 'string' ? env.AUTOMAGIK_LLM_GATEWAY_URL.trim() : ''
  if (rawUrl === '') return null
  const baseURL = cleanBaseUrl(rawUrl)
  if (baseURL === null) return { error: 'AUTOMAGIK_LLM_GATEWAY_URL must be a valid http:// or https:// URL without credentials, query or fragment.' }
  const rawName = typeof env?.AUTOMAGIK_LLM_GATEWAY_NAME === 'string' ? env.AUTOMAGIK_LLM_GATEWAY_NAME.trim() : ''
  const name = rawName ? rawName.slice(0, MAX_NAME) : DEFAULT_GATEWAY_NAME
  const models = parseModelsCsv(env?.AUTOMAGIK_LLM_GATEWAY_MODELS)
  const defaultModel = normalizeDefaultModel(env?.AUTOMAGIK_LLM_DEFAULT_MODEL)
  const contextWindow = tokenLimitFromEnv(env?.AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW, CONTEXT_WINDOW_RANGE)
  const maxTokens = tokenLimitFromEnv(env?.AUTOMAGIK_LLM_GATEWAY_MAX_TOKENS, MAX_TOKENS_RANGE)
  return {
    baseURL, name, models, defaultModel,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  }
}

const sameRoute = (existing, next) => existing !== null && typeof existing === 'object'
  && existing.displayName === next.displayName
  && existing.api === next.api
  && existing.baseURL === next.baseURL
  && existing.apiKeyEnv === next.apiKeyEnv
  && Array.isArray(existing.models)
  && existing.models.length === next.models.length
  && existing.models.every((item, i) => item?.id === next.models[i].id
    && item?.name === next.models[i].name
    && item?.contextWindow === next.models[i].contextWindow
    && item?.maxTokens === next.models[i].maxTokens)

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve()
  const onAbort = () => { clearTimeout(timer); resolve() }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
  timer.unref?.()
  signal?.addEventListener('abort', onAbort, { once: true })
})

const describeEntry = (ctx, ns) => {
  try {
    return (ctx.settings.describe?.() ?? []).find(row => row.ns === ns)
  } catch {
    return undefined
  }
}

const isConfigured = async (read) => {
  try {
    return (await read())?.configured === true
  } catch {
    return false
  }
}

export async function resolveGatewayKey(ctx, env) {
  const direct = typeof env?.[GATEWAY_KEY_REF] === 'string' ? env[GATEWAY_KEY_REF].trim() : ''
  if (direct !== '') return direct
  try {
    const resolved = await ctx.credentials?.resolve?.(GATEWAY_KEY_REF)
    if (resolved?.source === 'project-env') return null
    if (typeof resolved?.value === 'string' && resolved.value.trim() !== '') return resolved.value.trim()
  } catch {}
  return null
}

/**
 * Seeds `llm-pi-ai.providers.gateway` on boot when AUTOMAGIK_LLM_GATEWAY_URL and its key
 * are present. Never writes the key into DSH's credential store or settings; sets the initial
 * default model and marks `connectAiDone` on first boot so first chat works with zero clicks.
 * An interactive toggle restores only the route, discovering models once when needed.
 */
export async function seedGateway(ctx, {
  env,
  fetch: fetchImpl = globalThis.fetch,
  signal,
  interactive = false,
  retryDelays = interactive ? [] : DEFAULT_RETRY_DELAYS,
  onReady,
} = {}) {
  const trustedEnv = trustedGatewayEnv(ctx, env)
  const parsed = parseGatewayEnv(trustedEnv)
  if (parsed === null) return { seeded: false, reason: 'unset' }
  if (parsed.error) {
    ctx.logger?.warn?.('omni-ai: %s', parsed.error)
    return { seeded: false, reason: 'invalid-url' }
  }
  const apiKey = await resolveGatewayKey(ctx, trustedEnv)
  if (apiKey === null) {
    ctx.logger?.warn?.('omni-ai: AUTOMAGIK_LLM_GATEWAY_URL is set without %s', GATEWAY_KEY_REF)
    return { seeded: false, reason: 'no-key' }
  }

  let modelSpecs = parsed.models.map(id => ({ id }))
  if (modelSpecs.length === 0) {
    const attempts = 1 + retryDelays.length
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (signal?.aborted) return { seeded: false, reason: 'aborted' }
      try {
        modelSpecs = await listModelSpecs(fetchImpl, parsed.baseURL, apiKey, signal)
        break
      } catch (error) {
        if (signal?.aborted) return { seeded: false, reason: 'aborted' }
        if (interactive) throw error
        if (error?.status === 401) {
          ctx.logger?.warn?.('omni-ai: gateway rejected the configured key (HTTP 401)')
          return { seeded: false, reason: 'auth-failed' }
        }
        if (error?.status === 403 || attempt === attempts - 1) {
          ctx.logger?.warn?.('omni-ai: gateway model discovery failed: %s', error?.message ?? error)
          break
        }
        await sleep(retryDelays[attempt], signal)
      }
    }
  }

  if (parsed.defaultModel !== null) {
    const defaultSpec = modelSpecs.find(model => model.id === parsed.defaultModel) ?? { id: parsed.defaultModel }
    modelSpecs = [defaultSpec, ...modelSpecs.filter(model => model.id !== parsed.defaultModel)]
  }
  if (modelSpecs.length === 0) {
    ctx.logger?.warn?.('omni-ai: gateway at %s listed no models', parsed.baseURL)
    return { seeded: false, reason: 'no-models' }
  }

  if (signal?.aborted) return { seeded: false, reason: 'aborted' }

  let entry = describeEntry(ctx, PI_AI)
  for (let i = 0; entry === undefined && i < retryDelays.length; i++) {
    await sleep(retryDelays[i], signal)
    if (signal?.aborted) return { seeded: false, reason: 'aborted' }
    entry = describeEntry(ctx, PI_AI)
  }
  if (entry === undefined) {
    ctx.logger?.warn?.('omni-ai: llm-pi-ai settings entry unavailable; gateway route was not seeded')
    return { seeded: false, reason: 'no-pi-ai' }
  }

  const route = {
    displayName: parsed.name,
    api: 'openai-completions',
    baseURL: parsed.baseURL,
    apiKeyEnv: GATEWAY_KEY_REF,
    models: modelSpecs.map(model => {
      const contextWindow = parsed.contextWindow ?? model.contextWindow ?? DEFAULT_GATEWAY_CONTEXT_WINDOW
      const maxTokens = [parsed.maxTokens, model.maxTokens].find(limit => limit !== undefined && limit < contextWindow)
        ?? Math.min(DEFAULT_GATEWAY_MAX_TOKENS, Math.floor(contextWindow / 4))
      return { id: model.id, name: model.id, contextWindow, maxTokens }
    }),
  }

  const existing = entry.value?.providers?.[GATEWAY_ROUTE_ID]
  if (!sameRoute(existing, route)) {
    try {
      await ctx.settings.mutate(PI_AI, [{ op: 'set', path: ['providers', GATEWAY_ROUTE_ID], value: route }], entry.revision)
    } catch (error) {
      ctx.logger?.warn?.('omni-ai: could not seed gateway route: %s', error?.message ?? error)
      return { seeded: false, reason: 'save-failed' }
    }
  }

  const models = route.models.map(model => model.id)
  const defaultModelId = models[0]
  const defaultModelRef = `${GATEWAY_ROUTE_ID}/${defaultModelId}`
  const result = { seeded: true, route: GATEWAY_ROUTE_ID, baseURL: parsed.baseURL, models, defaultModel: defaultModelRef }
  if (interactive) return result
  const own = describeEntry(ctx, ENTRY)?.value ?? {}
  let defaultSelected = false
  let currentSelection
  try {
    const defaults = ctx.get?.('agentDefaultModel')
    currentSelection = defaults?.currentSelection?.()
    if (own.connectAiDone !== true && typeof defaults?.saveSelection === 'function') {
      const deepseekReady = await isConfigured(() => ctx.credentials.describe(DEEPSEEK_REF))
        || await isConfigured(() => ctx.credentials.describeRecord(DEEPSEEK_ACCOUNT))
      const replaceable = !currentSelection?.provider || !currentSelection?.model
        || (DEEPSEEK_DEFAULT_PROVIDERS.has(currentSelection.provider) && !deepseekReady)
      if (replaceable) {
        await defaults.saveSelection({ provider: GATEWAY_ROUTE_ID, model: defaultModelId })
        defaultSelected = true
      }
    } else if (!currentSelection?.provider
      || (currentSelection.provider === GATEWAY_ROUTE_ID && currentSelection.model === defaultModelId)) {
      defaultSelected = true
    }
  } catch (error) {
    ctx.logger?.warn?.('omni-ai: could not set gateway default model: %s', error?.message ?? error)
  }

  if (own.connectAiDone !== true) {
    try {
      await ctx.settings.update(ENTRY, { connectAiDone: true })
    } catch (error) {
      ctx.logger?.warn?.('omni-ai: could not mark Connect AI done after gateway seed: %s', error?.message ?? error)
    }
  }

  await onReady?.({ route: GATEWAY_ROUTE_ID, baseURL: parsed.baseURL, models, defaultModel: defaultModelRef, defaultSelected })
  return { ...result, defaultSelected }
}
