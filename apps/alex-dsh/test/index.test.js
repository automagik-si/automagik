import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Config as PiAiConfig } from '@deepseek-ai/dsh-llm-pi-ai'
import * as alexPlugin from '../index.js'
import { API_KEY_ENV, DEFAULT_BASE_URL, PROVIDER_ID } from '../src/models.js'
import { ALEX_SETTINGS_NS, PI_AI_NS } from '../src/provider.js'

function createDshContext({
  keys = {},
  envKeys = {},
  readOnly = [],
  user = {},
  alexUser = {},
  syncEmitOnWrite = true,
} = {}) {
  const fileStore = { ...keys }
  const envStore = { ...envKeys }
  const readOnlySet = new Set(readOnly)
  let piRevision = 1
  let alexRevision = 1
  let piUser = structuredClone(user)
  let alexSettings = structuredClone(alexUser)
  let conflicts = 0
  const listenerSets = new Map()

  const emit = (event, ...args) => {
    const handlers = listenerSets.get(event)
    if (!handlers) return
    for (const fn of Array.from(handlers)) {
      fn(...args)
    }
  }

  const services = {
    settings: {
      describe: () => [
        {
          ns: PI_AI_NS,
          revision: piRevision,
          value: { providers: structuredClone(piUser.providers ?? {}) },
          user: structuredClone(piUser),
          base: {},
        },
        {
          ns: ALEX_SETTINGS_NS,
          revision: alexRevision,
          value: { disconnected: false, ...structuredClone(alexSettings) },
          user: structuredClone(alexSettings),
          base: {},
        },
      ],
      mutate: async (ns, ops, expected) => {
        if (ns === PI_AI_NS) {
          if (expected !== piRevision) {
            conflicts += 1
            throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
          }
          const next = structuredClone(piUser)
          for (const op of ops) {
            const parent = op.path.slice(0, -1).reduce((obj, key) => (obj[key] ??= {}), next)
            if (op.op === 'set') parent[op.path.at(-1)] = structuredClone(op.value)
            else delete parent[op.path.at(-1)]
          }
          // Validate every write through real DSH llm-pi-ai schema!
          PiAiConfig({ providers: next.providers ?? {} })
          piUser = next
          piRevision += 1
          return
        }
        if (ns === ALEX_SETTINGS_NS) {
          if (expected !== alexRevision) {
            conflicts += 1
            throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
          }
          const next = structuredClone(alexSettings)
          for (const op of ops) {
            const parent = op.path.slice(0, -1).reduce((obj, key) => (obj[key] ??= {}), next)
            if (op.op === 'set') parent[op.path.at(-1)] = structuredClone(op.value)
            else delete parent[op.path.at(-1)]
          }
          alexPlugin.Config(next)
          alexSettings = next
          alexRevision += 1
          return
        }
        throw new Error(`unexpected namespace ${ns}`)
      },
    },
    credentials: {
      describe: async (ref) => {
        if (ref in fileStore) {
          return { configured: true, source: 'file', writable: !readOnlySet.has(ref) }
        }
        if (ref in envStore) {
          return { configured: true, source: 'env', writable: !readOnlySet.has(ref) }
        }
        return { configured: false, writable: !readOnlySet.has(ref) }
      },
      resolve: async (ref) => {
        if (ref in fileStore) return { source: 'file', value: fileStore[ref] }
        if (ref in envStore) return { source: 'env', value: envStore[ref] }
        return undefined
      },
      set: async (ref, value) => {
        fileStore[ref] = value
        if (syncEmitOnWrite) emit('credentials/reference-updated', ref)
      },
      unset: async (ref) => {
        const hadFile = ref in fileStore
        delete fileStore[ref]
        if (hadFile && syncEmitOnWrite) emit('credentials/reference-updated', ref)
      },
    },
  }

  const makeCtx = () => {
    const ctx = {
      get: name => services[name],
      provide: (name, value) => { ctx[name] = value; services[name] = value },
      on: (event, fn) => {
        let handlers = listenerSets.get(event)
        if (!handlers) {
          handlers = new Set()
          listenerSets.set(event, handlers)
        }
        handlers.add(fn)
        return () => handlers.delete(fn)
      },
      effect: () => {},
    }
    return ctx
  }

  const ctx = makeCtx()

  return {
    ctx,
    services,
    store: fileStore,
    envStore,
    emit,
    makeCtx,
    getConflicts: () => conflicts,
    getAlexSettings: () => structuredClone(alexSettings),
    getRoute: () => piUser.providers?.[PROVIDER_ID],
  }
}

test('mounts cleanly on a real Cordis Context without crashing when DSH services are absent', async () => {
  assert.equal(alexPlugin.name, 'automagik-alex')
  const config = alexPlugin.Config({})
  assert.equal(config.baseURL, DEFAULT_BASE_URL)
  assert.equal(config.apiKeyEnv, API_KEY_ENV)
  assert.equal(config.autoActivate, true)

  const root = new Context()
  const fork = root.plugin(alexPlugin)
  await fork.await()

  assert.ok(root.alex, 'ctx.alex service is provided')
  const activation = await root.alex.ready
  assert.deepEqual(activation, { activated: false, reason: 'unavailable' })
  const status = await root.alex.status()
  assert.equal(status.available, false)
  assert.equal(root.alex.models().length, 12)
  assert.equal(root.alex.playbooks().length, 6)

  await fork.dispose()
})

test('auto-activates on startup when AUTOMAGIK_LLM_API_KEY is already configured and on credential updates', async () => {
  // Already configured at startup
  const preconfigured = createDshContext({ keys: { [API_KEY_ENV]: 'ak-cloud-provisioned' } })
  alexPlugin.apply(preconfigured.ctx)
  const result = await preconfigured.ctx.alex.ready
  assert.equal(result.activated, true)
  assert.equal(result.changed, true)
  assert.equal(preconfigured.getRoute()?.models.length, 12)
  assert.equal((await preconfigured.ctx.alex.status()).configured, true)

  // Configured later via credentials/reference-updated event (ignoring unrelated refs)
  const delayed = createDshContext()
  alexPlugin.apply(delayed.ctx)
  assert.deepEqual(await delayed.ctx.alex.ready, { activated: false, reason: 'no-key' })
  assert.equal(delayed.getRoute(), undefined)

  delayed.store[API_KEY_ENV] = 'ak-arrived-later'
  delayed.emit('credentials/reference-updated', 'OPENAI_API_KEY')
  delayed.emit('credentials/reference-updated')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(delayed.getRoute(), undefined, 'unrelated credential events must be ignored')

  delayed.emit('credentials/reference-updated', API_KEY_ENV)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(delayed.getRoute()?.models.length, 12)
})

test('first connectApiKey and completeDeviceLogin succeed without racing synchronous credentials/reference-updated', async () => {
  // Direct API key connect with DSH 0.2.2-rc.2 synchronous event emission during credentials.set
  const apiEnv = createDshContext({ syncEmitOnWrite: true })
  alexPlugin.apply(apiEnv.ctx)
  await apiEnv.ctx.alex.ready

  const connected = await apiEnv.ctx.alex.connectApiKey('ak-first-connect-direct')
  assert.equal(connected.connected, true)
  assert.equal(connected.models, 12)
  assert.equal(apiEnv.store[API_KEY_ENV], 'ak-first-connect-direct')
  assert.equal(apiEnv.getRoute()?.apiKeyEnv, API_KEY_ENV)
  assert.equal(apiEnv.getRoute()?.models.length, 12)
  assert.equal(apiEnv.getConflicts(), 0, 'connectApiKey must not race its own credential update event')

  // Device-code login with synchronous event emission during credentials.set
  const deviceEnv = createDshContext({ syncEmitOnWrite: true })
  const provisionedKey = 'ak-first-device-login-999'
  const fetchMock = async (url) => {
    if (url.endsWith('/oidc/cli/device/poll')) {
      return new Response(JSON.stringify({
        api_key: provisionedKey,
        profile: { name: 'Ada' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected URL ${url}`)
  }

  alexPlugin.apply(deviceEnv.ctx, {}, { fetch: fetchMock, sleep: async () => {} })
  await deviceEnv.ctx.alex.ready

  const completed = await deviceEnv.ctx.alex.completeDeviceLogin({
    deviceCode: 'dc_race_test_1234',
    intervalSec: 2,
    expiresInSec: 120,
  })
  assert.equal(completed.connected, true)
  assert.equal(deviceEnv.store[API_KEY_ENV], provisionedKey)
  assert.equal(deviceEnv.getRoute()?.models.length, 12)
  assert.equal(deviceEnv.getConflicts(), 0, 'completeDeviceLogin must not race its own credential update event')
})

test('disconnect() holds across events and simulated restarts and reports keyRemoved accurately in all 4 residual-key cases', async () => {
  const verifyHoldsAndReconnects = async (env, disconnectOptions, reconnectAction, deps = {}) => {
    const disc = await env.ctx.alex.disconnect(disconnectOptions)
    assert.equal(disc.disconnected, true)
    assert.equal(disc.routeRemoved, true)
    assert.equal(disc.keyRemoved, false)
    assert.equal(env.getRoute(), undefined, 'route must be removed immediately')
    assert.equal(env.getAlexSettings().disconnected, true)

    // Synchronous or later credential update events must NOT re-add the route.
    env.emit('credentials/reference-updated', API_KEY_ENV)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.getRoute(), undefined, 'route must stay disconnected after credential events')
    assert.deepEqual(await env.ctx.alex.ensureActivated(), { activated: false, reason: 'disconnected' })

    // Simulated restart against the same persisted settings & credentials stays disconnected.
    const restartedCtx = env.makeCtx()
    alexPlugin.apply(restartedCtx, { disconnected: env.getAlexSettings().disconnected }, deps)
    assert.deepEqual(await restartedCtx.alex.ready, { activated: false, reason: 'disconnected' })
    assert.equal(env.getRoute(), undefined, 'route must stay disconnected across restart')

    // Explicit reconnect clears the opt-out and restores auto-activation.
    await reconnectAction(restartedCtx)
    assert.equal(env.getAlexSettings().disconnected, false)
    assert.equal(env.getRoute()?.models.length, 12)
    const afterReconnect = await restartedCtx.alex.ensureActivated()
    assert.equal(afterReconnect.activated, true)
  }

  // Case 1: removeKey: false
  const keepKey = createDshContext({ keys: { [API_KEY_ENV]: 'ak-keep-key' } })
  alexPlugin.apply(keepKey.ctx)
  await keepKey.ctx.alex.ready
  assert.equal(keepKey.getRoute()?.models.length, 12)
  await verifyHoldsAndReconnects(keepKey, { removeKey: false }, c => c.alex.installRoute())
  assert.equal(keepKey.store[API_KEY_ENV], 'ak-keep-key')

  // Case 2: shared key used by another provider
  const sharedKey = createDshContext({
    keys: { [API_KEY_ENV]: 'ak-shared-key' },
    user: {
      providers: {
        other: {
          api: 'openai-completions',
          baseURL: 'https://other.example.com/v1',
          apiKeyEnv: API_KEY_ENV,
          models: [{ id: 'other-model' }],
        },
      },
    },
  })
  alexPlugin.apply(sharedKey.ctx)
  await sharedKey.ctx.alex.ready
  assert.equal(sharedKey.getRoute()?.models.length, 12)
  await verifyHoldsAndReconnects(sharedKey, {}, c => c.alex.connectApiKey('ak-shared-key'))
  assert.equal(sharedKey.store[API_KEY_ENV], 'ak-shared-key')

  // Case 3: read-only key
  const readOnlyKey = createDshContext({
    keys: { [API_KEY_ENV]: 'ak-ro-key' },
    readOnly: [API_KEY_ENV],
  })
  alexPlugin.apply(readOnlyKey.ctx)
  await readOnlyKey.ctx.alex.ready
  assert.equal(readOnlyKey.getRoute()?.models.length, 12)
  await verifyHoldsAndReconnects(readOnlyKey, {}, c => c.alex.installRoute())
  assert.equal(readOnlyKey.store[API_KEY_ENV], 'ak-ro-key')

  // Case 4: env-shadowed key (file override removed + sync event emitted, env var still configured!)
  const envShadowed = createDshContext({
    keys: { [API_KEY_ENV]: 'ak-file-override' },
    envKeys: { [API_KEY_ENV]: 'ak-process-env-key' },
    syncEmitOnWrite: true,
  })
  const fetchMock = async () => new Response(JSON.stringify({
    api_key: 'ak-reconnected-device-key',
    profile: { name: 'User' },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  alexPlugin.apply(envShadowed.ctx, {}, { fetch: fetchMock, sleep: async () => {} })
  await envShadowed.ctx.alex.ready
  assert.equal(envShadowed.getRoute()?.models.length, 12)
  await verifyHoldsAndReconnects(
    envShadowed,
    {},
    c => c.alex.completeDeviceLogin({ deviceCode: 'dc_reconnect_1234', intervalSec: 2, expiresInSec: 60 }),
    { fetch: fetchMock, sleep: async () => {} },
  )
  assert.equal(envShadowed.store[API_KEY_ENV], 'ak-reconnected-device-key')
})

test('child watcher activates automatically on a real Cordis Context once settings and credentials mount later', async () => {
  const env = createDshContext({ keys: { [API_KEY_ENV]: 'ak-late-services' } })
  const root = new Context()
  const fork = root.plugin(alexPlugin)
  await fork.await()

  assert.deepEqual(await root.alex.ready, { activated: false, reason: 'unavailable' })
  assert.equal(env.getRoute(), undefined)

  // Mount DSH settings and credentials after automagik-alex has already applied.
  root.provide('settings', env.services.settings)
  root.provide('credentials', env.services.credentials)
  await new Promise(resolve => setTimeout(resolve, 25))

  const ready = await root.alex.ready
  assert.equal(ready.activated, true)
  assert.equal(ready.changed, true)
  assert.equal(env.getRoute()?.models.length, 12)

  await fork.dispose()
})

test('end-to-end Automagik ID device-code login stores provisioned key, wires validated route, and never returns raw apiKey', async () => {
  const env = createDshContext()
  const provisionedKey = 'ak-device-provisioned-key-777'
  const orgBaseURL = 'https://org-llm.automagik.si/v1'
  let pollCount = 0

  const fetchMock = async (url) => {
    if (url.endsWith('/oidc/cli/device')) {
      return new Response(JSON.stringify({
        device_code: 'dc_e2e_test_1234',
        user_code: 'ALEX-2026',
        verification_uri: 'https://id.automagik.si/device',
        interval: 2,
        expires_in: 300,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/oidc/cli/device/poll')) {
      pollCount += 1
      if (pollCount === 1) {
        return new Response(JSON.stringify({ error: 'authorization_pending' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({
        api_key: provisionedKey,
        base_url: `${orgBaseURL}/`,
        profile: { name: 'Alex User', picture: 'https://id.automagik.si/u/alex.png' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected URL ${url}`)
  }

  alexPlugin.apply(env.ctx, {}, { fetch: fetchMock, sleep: async () => {} })
  await env.ctx.alex.ready

  const started = await env.ctx.alex.startDeviceLogin()
  assert.equal(started.userCode, 'ALEX-2026')
  assert.equal(started.verificationUri, 'https://id.automagik.si/device')

  const completed = await env.ctx.alex.completeDeviceLogin({
    deviceCode: started.deviceCode,
    intervalSec: started.intervalSec,
    expiresInSec: started.expiresInSec,
  })
  assert.equal(completed.connected, true)
  assert.equal(completed.providerId, PROVIDER_ID)
  assert.equal(completed.baseURL, orgBaseURL)
  assert.equal(completed.models, 12)
  assert.deepEqual(completed.profile, { name: 'Alex User', picture: 'https://id.automagik.si/u/alex.png' })
  assert.equal('apiKey' in completed, false, 'completeDeviceLogin must not return raw API key to UI callers')

  assert.equal(env.store[API_KEY_ENV], provisionedKey)
  assert.equal(env.getRoute()?.baseURL, orgBaseURL)
  assert.equal(env.getRoute()?.apiKeyEnv, API_KEY_ENV)
  assert.equal(env.getRoute()?.models.length, 12)
  assert.equal((await env.ctx.alex.status()).baseURL, orgBaseURL)

  // Restart from persisted settings and credentials with a new service context.
  const restartedCtx = env.makeCtx()
  alexPlugin.apply(restartedCtx, {})
  const reactivated = await restartedCtx.alex.ready
  assert.equal(reactivated.activated, true)
  assert.equal(reactivated.changed, false)
  assert.equal(env.getRoute()?.baseURL, orgBaseURL)
  assert.equal((await restartedCtx.alex.status()).baseURL, orgBaseURL)

  // Disconnect cleans up both route and key.
  const disc = await env.ctx.alex.disconnect()
  assert.equal(disc.routeRemoved, true)
  assert.equal(disc.keyRemoved, true)
  assert.equal(env.getRoute(), undefined)
  assert.equal(API_KEY_ENV in env.store, false)
})

test('completeDeviceLogin prefers an explicit base URL and resets to the configured default on a later login without one', async () => {
  const env = createDshContext()
  const orgBaseURL = 'https://org-llm.automagik.si/v1'
  const explicitBaseURL = 'http://127.0.0.1:4000/v1'
  const explicitApiKeyEnv = 'ALEX_CUSTOM_API_KEY'
  const configuredBaseURL = DEFAULT_BASE_URL
  const login = { deviceCode: 'dc_base_url_1234' }
  let body = { api_key: 'ak-device-first-key', base_url: orgBaseURL }

  alexPlugin.apply(env.ctx, { baseURL: configuredBaseURL }, {
    fetch: async () => Response.json(body),
    allowLocalHttp: false,
  })
  await env.ctx.alex.ready

  const overridden = await env.ctx.alex.completeDeviceLogin({
    ...login,
    baseURL: explicitBaseURL,
    apiKeyEnv: explicitApiKeyEnv,
    allowLocalHttp: true,
  })
  assert.equal(overridden.baseURL, explicitBaseURL)
  assert.equal(env.getRoute()?.baseURL, explicitBaseURL)
  assert.equal(env.getRoute()?.apiKeyEnv, explicitApiKeyEnv)
  assert.equal(env.store[explicitApiKeyEnv], body.api_key)

  const selected = await env.ctx.alex.completeDeviceLogin({ ...login, baseURL: undefined })
  assert.equal(selected.baseURL, orgBaseURL)
  assert.equal(env.getRoute()?.baseURL, orgBaseURL)

  body = { api_key: 'ak-device-replacement-key' }
  const completed = await env.ctx.alex.completeDeviceLogin(login)
  assert.equal(completed.baseURL, configuredBaseURL)
  assert.equal(env.getRoute()?.baseURL, configuredBaseURL)
  assert.equal(env.store[API_KEY_ENV], body.api_key)
})

test('completeDeviceLogin rejects an untrusted returned base URL before writing credentials or settings', async () => {
  const env = createDshContext({ keys: { [API_KEY_ENV]: 'ak-existing-device-key' } })
  alexPlugin.apply(env.ctx, {}, {
    fetch: async () => Response.json({
      api_key: 'ak-device-replacement-key',
      base_url: 'https://evil.example.com/v1',
    }),
  })
  await env.ctx.alex.ready
  const settings = env.services.settings.describe()
  const credentials = { ...env.store }

  await assert.rejects(
    env.ctx.alex.completeDeviceLogin({ deviceCode: 'dc_base_url_1234', baseURL: DEFAULT_BASE_URL }),
    { code: 'alex/device-invalid-base-url' },
  )
  assert.deepEqual(env.store, credentials)
  assert.deepEqual(env.services.settings.describe(), settings)
})
