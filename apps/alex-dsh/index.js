// Native DeepSeek Harness (DSH) provider plugin for Automagik Alex and Alex Cyber playbooks.
import Schema from '@deepseek-ai/schemastery'
import { readFileSync } from 'node:fs'
import { createDeviceAuthFlow, DEFAULT_CLIENT_NAME } from './src/device-auth.js'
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
})

export function apply(ctx, config = {}, deps = {}) {
  const allowLocalHttp = deps.allowLocalHttp !== false
  const gatewayOrigin = validateGatewayOrigin(config?.gatewayOrigin ?? DEFAULT_GATEWAY_ORIGIN, { allowLocalHttp })
  const baseURL = validateBaseURL(config?.baseURL ?? DEFAULT_BASE_URL, { allowLocalHttp })
  const apiKeyEnv = validateApiKeyEnv(config?.apiKeyEnv ?? API_KEY_ENV)
  const identityOrigin = config?.identityOrigin ?? DEFAULT_IDENTITY_ISSUER
  const autoActivate = config?.autoActivate !== false

  const flow = createDeviceAuthFlow({
    gatewayOrigin,
    identityOrigin,
    clientName: deps.clientName ?? DEFAULT_CLIENT_NAME,
    clientVersion: deps.clientVersion ?? PACKAGE_VERSION,
    fetch: deps.fetch,
    sleep: deps.sleep,
    now: deps.now,
    allowLocalHttp,
  })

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
      return connectWithApiKey(ctx, apiKey, { baseURL, apiKeyEnv, allowLocalHttp, ...options })
    },

    startDeviceLogin(options = {}) {
      return flow.start(options)
    },

    async completeDeviceLogin({ deviceCode, intervalSec, expiresInSec, signal, onStatus, ...routeOptions } = {}) {
      const outcome = await flow.poll({ deviceCode, intervalSec, expiresInSec, signal, onStatus })
      const connected = await connectWithApiKey(ctx, outcome.apiKey, {
        baseURL,
        apiKeyEnv,
        allowLocalHttp,
        ...routeOptions,
      })
      return {
        ...connected,
        profile: outcome.profile,
      }
    },

    installRoute(options = {}) {
      return installAlexRoute(ctx, { baseURL, apiKeyEnv, allowLocalHttp, ...options })
    },

    disconnect(options = {}) {
      return disconnectAlex(ctx, { apiKeyEnv, ...options })
    },

    ensureActivated(options = {}) {
      return autoActivateAlex(ctx, { baseURL, apiKeyEnv, allowLocalHttp, ...options })
    },
  }

  let activation = Promise.resolve({ activated: false, reason: 'disabled' })
  if (autoActivate) {
    activation = autoActivateAlex(ctx, { baseURL, apiKeyEnv, allowLocalHttp }).catch(() => ({
      activated: false,
      reason: 'error',
    }))
  }
  service.ready = activation

  if (typeof ctx?.on === 'function' && autoActivate) {
    const disposeListener = ctx.on('credentials/reference-updated', () => {
      void autoActivateAlex(ctx, { baseURL, apiKeyEnv, allowLocalHttp }).catch(() => {})
    })
    if (typeof ctx?.effect === 'function' && typeof disposeListener === 'function') {
      ctx.effect(() => disposeListener)
    }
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
}
