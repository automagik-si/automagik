// Native DeepSeek Harness (DSH) provider plugin for Automagik Alex and Alex Cyber playbooks.
import Schema from '@deepseek-ai/schemastery'
import { readFileSync } from 'node:fs'
import { createDeviceAuthFlow, DEFAULT_CLIENT_NAME, validateReturnedBaseURL } from './src/device-auth.js'
import {
  ALEX_MODELS,
  API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_GATEWAY_ORIGIN,
  DEFAULT_IDENTITY_ISSUER,
  listAlexModels,
  PROVIDER_ID,
} from './src/models.js'
import { buildLaunchSpec, getApiSnippets, getCyberCatalog, listCyberPlaybooks } from './src/playbooks.js'
import {
  ALEX_SETTINGS_NS,
  autoActivateAlex,
  connectWithApiKey,
  disconnectAlex,
  getAlexStatus,
  installAlexRoute,
  validateApiKeyEnv,
  validateBaseURL,
  validateGatewayOrigin,
} from './src/provider.js'

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const flagOf = value => (typeof value?.get === 'function' ? value.get() : value)

export const name = 'automagik-alex'

export const Config = Schema.object({
  gatewayOrigin: Schema.string().default(DEFAULT_GATEWAY_ORIGIN)
    .description('Automagik Alex gateway origin used for Automagik ID device-code login.'),
  baseURL: Schema.string().default(DEFAULT_BASE_URL)
    .description('OpenAI-compatible base URL registered on llm-pi-ai.providers.alex.'),
  apiKeyEnv: Schema.string().default(API_KEY_ENV)
    .description('DSH credential reference storing the Automagik Alex API key.'),
  autoActivate: Schema.boolean().default(true)
    .description('Automatically register llm-pi-ai.providers.alex on startup when the API key is already configured.'),
  disconnected: Schema.boolean().default(false).volatile().hidden()
    .description('Persisted opt-out set by disconnect() so auto-activation stays paused until reconnected.'),
})

export function apply(ctx, config = {}, deps = {}) {
  const allowLocalHttp = deps.allowLocalHttp !== false
  const gatewayOrigin = validateGatewayOrigin(config?.gatewayOrigin ?? DEFAULT_GATEWAY_ORIGIN, { allowLocalHttp })
  const baseURL = validateBaseURL(config?.baseURL ?? DEFAULT_BASE_URL, { allowLocalHttp })
  const apiKeyEnv = validateApiKeyEnv(config?.apiKeyEnv ?? API_KEY_ENV)
  const identityOrigin = config?.identityOrigin ?? DEFAULT_IDENTITY_ISSUER
  const autoActivate = flagOf(config?.autoActivate) !== false

  const flow = createDeviceAuthFlow({
    gatewayOrigin,
    identityOrigin,
    clientName: deps.clientName ?? DEFAULT_CLIENT_NAME,
    clientVersion: deps.clientVersion ?? PACKAGE_VERSION,
    fetch: deps.fetch,
    sleep: deps.sleep,
    now: deps.now,
    requestTimeoutMs: deps.requestTimeoutMs,
    maxResponseBytes: deps.maxResponseBytes,
    allowLocalHttp,
  })

  let mutationQueue = Promise.resolve()
  let suppressCredentialEvents = 0
  let explicitDisconnectedOverride

  const isConfigDisconnected = () => {
    if (explicitDisconnectedOverride !== undefined) return explicitDisconnectedOverride
    return flagOf(config?.disconnected) === true
  }

  function serialize(task) {
    const run = mutationQueue.then(task, task)
    mutationQueue = run.then(() => undefined, () => undefined)
    return run
  }

  function withSuppressedCredentialEvents(task) {
    return serialize(async () => {
      suppressCredentialEvents += 1
      try {
        return await task()
      } finally {
        suppressCredentialEvents -= 1
      }
    })
  }

  function runAutoActivate(targetCtx, options = {}) {
    return serialize(() => autoActivateAlex(targetCtx, {
      baseURL,
      apiKeyEnv,
      allowLocalHttp,
      disconnected: isConfigDisconnected(),
      ...options,
    }))
  }

  const service = {
    providerId: PROVIDER_ID,
    gatewayOrigin,
    baseURL,
    apiKeyEnv,

    status() {
      return getAlexStatus(ctx, { apiKeyEnv })
    },

    models() {
      return listAlexModels()
    },

    playbooks(options = {}) {
      return listCyberPlaybooks(options)
    },

    cyberCatalog(options = {}) {
      return getCyberCatalog(options)
    },

    buildLaunchSpec(playbookId, options = {}) {
      return buildLaunchSpec(playbookId, options)
    },

    apiSnippets(options = {}) {
      return getApiSnippets({ baseURL, ...options })
    },

    connectApiKey(apiKey, options = {}) {
      return withSuppressedCredentialEvents(async () => {
        const connected = await connectWithApiKey(ctx, apiKey, {
          baseURL,
          apiKeyEnv,
          allowLocalHttp,
          ...options,
        })
        explicitDisconnectedOverride = false
        return connected
      })
    },

    startDeviceLogin(options = {}) {
      return flow.start(options)
    },

    async completeDeviceLogin({ deviceCode, intervalSec, expiresInSec, signal, onStatus, ...routeOptions } = {}) {
      const outcome = await flow.poll({ deviceCode, intervalSec, expiresInSec, signal, onStatus })
      const resolvedBaseURL = routeOptions.baseURL !== undefined ? routeOptions.baseURL : (outcome.baseURL ?? baseURL)
      const connected = await withSuppressedCredentialEvents(async () => {
        const result = await connectWithApiKey(ctx, outcome.apiKey, {
          apiKeyEnv,
          allowLocalHttp,
          ...routeOptions,
          baseURL: resolvedBaseURL,
        })
        explicitDisconnectedOverride = false
        return result
      })
      return {
        ...connected,
        profile: outcome.profile,
      }
    },

    installRoute(options = {}) {
      return serialize(async () => {
        const installed = await installAlexRoute(ctx, { baseURL, apiKeyEnv, allowLocalHttp, ...options })
        explicitDisconnectedOverride = false
        return installed
      })
    },

    disconnect(options = {}) {
      return withSuppressedCredentialEvents(async () => {
        const disconnected = await disconnectAlex(ctx, { apiKeyEnv, ...options })
        explicitDisconnectedOverride = true
        return disconnected
      })
    },

    ensureActivated(options = {}) {
      return runAutoActivate(ctx, options)
    },
  }

  function attachWatcher(watchCtx) {
    if (!autoActivate) {
      service.ready = Promise.resolve({ activated: false, reason: 'disabled' })
      return
    }

    service.ready = runAutoActivate(watchCtx).catch(() => ({
      activated: false,
      reason: 'error',
    }))

    if (typeof watchCtx?.on === 'function') {
      const disposeListener = watchCtx.on('credentials/reference-updated', (ref) => {
        if (ref !== apiKeyEnv) return
        if (suppressCredentialEvents > 0) return
        void runAutoActivate(watchCtx).catch(() => {})
      })
      if (typeof watchCtx?.effect === 'function' && typeof disposeListener === 'function') {
        watchCtx.effect(() => disposeListener)
      }
    }
  }

  service.ready = Promise.resolve(
    autoActivate
      ? { activated: false, reason: 'unavailable' }
      : { activated: false, reason: 'disabled' },
  )

  if (typeof ctx?.plugin === 'function') {
    ctx.plugin({
      name: 'automagik-alex-watcher',
      inject: ['settings', 'credentials'],
      apply(readyCtx) {
        attachWatcher(readyCtx)
      },
    })
  } else {
    attachWatcher(ctx)
  }

  if (typeof ctx?.provide === 'function') {
    ctx.provide('alex', service)
  } else if (ctx && typeof ctx === 'object') {
    ctx.alex = service
  }

  return service
}

export {
  ALEX_MODELS,
  ALEX_SETTINGS_NS,
  API_KEY_ENV,
  autoActivateAlex,
  buildLaunchSpec,
  connectWithApiKey,
  createDeviceAuthFlow,
  DEFAULT_BASE_URL,
  DEFAULT_GATEWAY_ORIGIN,
  disconnectAlex,
  getAlexStatus,
  getApiSnippets,
  getCyberCatalog,
  installAlexRoute,
  listAlexModels,
  listCyberPlaybooks,
  PROVIDER_ID,
  validateReturnedBaseURL,
}
