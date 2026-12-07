import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  autoActivateAlex,
  buildAlexRoute,
  connectWithApiKey,
  disconnectAlex,
  getAlexStatus,
  installAlexRoute,
  PI_AI_NS,
  validateApiKey,
  validateBaseURL,
  validateGatewayOrigin,
} from '../src/provider.js'
import { API_KEY_ENV, DEFAULT_BASE_URL, DSH_COMPAT, PROVIDER_ID } from '../src/models.js'

function createMockCtx({
  keys = {},
  sources = {},
  readOnly = [],
  user = {},
  base = {},
  failMutate = null,
  hasSettings = true,
  hasCredentials = true,
} = {}) {
  const store = { ...keys }
  const keySources = { ...sources }
  for (const key of Object.keys(store)) {
    keySources[key] ??= 'file'
  }
  let revision = 1
  let pi = { user: structuredClone(user), base: structuredClone(base) }
  const writes = []

  const piValue = () => ({
    providers: {
      ...pi.base.providers,
      ...pi.user.providers,
    },
  })

  const services = {}
  if (hasSettings) {
    services.settings = {
      describe: () => [
        {
          ns: PI_AI_NS,
          revision,
          value: piValue(),
          user: structuredClone(pi.user),
          base: structuredClone(pi.base),
        },
      ],
      mutate: async (ns, ops, expected) => {
        if (failMutate) {
          const error = typeof failMutate === 'function' ? failMutate(ns, ops, expected) : failMutate
          if (error) throw error
        }
        if (expected !== revision) {
          throw Object.assign(new Error('revision mismatch'), { code: 'SETTINGS_CONFLICT' })
        }
        const next = structuredClone(pi.user)
        for (const op of ops) {
          const parent = op.path.slice(0, -1).reduce((obj, key) => (obj[key] ??= {}), next)
          if (op.op === 'set') parent[op.path.at(-1)] = structuredClone(op.value)
          else delete parent[op.path.at(-1)]
        }
        writes.push([ns, ops])
        pi = { ...pi, user: next }
        revision += 1
      },
    }
  }
  if (hasCredentials) {
    services.credentials = {
      describe: async ref => ({ configured: ref in store, writable: !readOnly.includes(ref) }),
      resolve: async ref => (ref in store ? { source: keySources[ref] ?? 'file', value: store[ref] } : undefined),
      set: async (ref, value) => {
        writes.push(['cred:set', ref])
        store[ref] = value
        keySources[ref] = 'file'
      },
      unset: async (ref) => {
        writes.push(['cred:unset', ref])
        delete store[ref]
        delete keySources[ref]
      },
    }
  }

  return {
    ctx: { get: name => services[name] },
    store,
    writes,
    getRoute: () => piValue().providers?.[PROVIDER_ID],
  }
}

test('validateApiKey enforces strict header-safe keys and never leaks rejected values', () => {
  assert.equal(validateApiKey('  ak-live-12345_ABC  '), 'ak-live-12345_ABC')
  assert.equal(validateApiKey('YWJj=='), 'YWJj==')

  const badInputs = [
    ['', /Enter the API key/],
    ['   ', /Enter the API key/],
    [null, /Enter the API key/],
    ['AUTOMAGIK_LLM_API_KEY=ak-secret-value', /NAME=value/],
    ['"ak-secret-quoted"', /without quotes/],
    ["'ak-secret-single'", /without quotes/],
    ['ak secret with space', /no spaces/],
    ['ak-secret\nheader: evil', /no spaces/],
    ['ak-secret-密钥', /no spaces/],
  ]

  for (const [input, pattern] of badInputs) {
    assert.throws(
      () => validateApiKey(input),
      (error) => {
        assert.equal(error.code, 'alex/invalid-api-key')
        assert.match(error.message, pattern)
        if (typeof input === 'string' && input.trim().length > 0) {
          assert.ok(!error.message.includes(input.trim()), 'error must not echo raw key')
        }
        return true
      },
    )
  }
})

test('validateGatewayOrigin and validateBaseURL enforce HTTPS, strip trailing slash, and refuse credentials/bad schemes', () => {
  assert.equal(validateGatewayOrigin('https://llm.automagik.si/'), 'https://llm.automagik.si')
  assert.equal(validateGatewayOrigin('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787')
  assert.equal(validateGatewayOrigin('http://localhost:3000'), 'http://localhost:3000')
  assert.equal(validateBaseURL('https://llm.automagik.si/v1/'), 'https://llm.automagik.si/v1')
  assert.equal(validateBaseURL('http://127.0.0.1:8787/v1/'), 'http://127.0.0.1:8787/v1')

  assert.throws(() => validateGatewayOrigin('http://llm.automagik.si'), /https/)
  assert.throws(() => validateGatewayOrigin('http://127.0.0.1:8787', { allowLocalHttp: false }), /https/)
  assert.throws(() => validateGatewayOrigin('https://user:pass@gateway.example.com'), /credentials/)
  assert.throws(() => validateGatewayOrigin('https://llm.automagik.si/v1'), /must not include a path/)
  assert.throws(() => validateGatewayOrigin('https://llm.automagik.si?foo=1'), /query/)
  assert.throws(() => validateGatewayOrigin('ftp://llm.automagik.si'), /https/)
  assert.throws(() => validateGatewayOrigin('javascript:alert(1)'), /https/)
  assert.throws(() => validateBaseURL('https://user:pass@gateway.example.com/v1'), /credentials/)
})

test('buildAlexRoute preserves user baseURL, headers, modelOverrides, retryPolicy, compat overrides, and extra models', () => {
  const existing = {
    displayName: 'Custom Alex Proxy',
    baseURL: 'https://proxy.example.com/v1/',
    headers: { 'X-Team': 'sec' },
    modelOverrides: { alex: { maxTokens: 8192 } },
    retryPolicy: { mode: 'normal', maxRetries: 2 },
    compat: { supportsStore: false, unknownField: true },
    models: [
      { id: 'alex-code', name: 'My Alex Code' },
      { id: 'alex-experimental', name: 'Alex Experimental', contextWindow: 32768, maxTokens: 4096, input: ['text'] },
    ],
    staleUnknownTopLevelField: 'should-be-dropped',
  }

  const route = buildAlexRoute({ existing })
  assert.equal(route.displayName, 'Custom Alex Proxy')
  assert.equal(route.baseURL, 'https://proxy.example.com/v1')
  assert.equal(route.apiKeyEnv, API_KEY_ENV)
  assert.deepEqual(route.headers, { 'X-Team': 'sec' })
  assert.deepEqual(route.modelOverrides, { alex: { maxTokens: 8192 } })
  assert.deepEqual(route.retryPolicy, { mode: 'normal', maxRetries: 2 })
  assert.equal('staleUnknownTopLevelField' in route, false)

  // Explicit compat field preserved; canonical defaults backfilled; unknown compat key stripped.
  assert.deepEqual(route.compat, { ...DSH_COMPAT, supportsStore: false })
  assert.equal('unknownField' in route.compat, false)

  // All 12 canonical models + extra custom model preserved.
  assert.equal(route.models.length, 13)
  assert.equal(route.models.find(m => m.id === 'alex-code')?.name, 'My Alex Code')
  assert.equal(route.models.find(m => m.id === 'alex-experimental')?.contextWindow, 32768)
})

test('connectWithApiKey stores credential and route, and rolls back cleanly on settings mutation failure', async () => {
  const secret = 'ak-super-secret-value-12345'
  const ok = createMockCtx()
  const res = await connectWithApiKey(ok.ctx, `  ${secret}  `)
  assert.deepEqual(res, {
    connected: true,
    providerId: PROVIDER_ID,
    apiKeyEnv: API_KEY_ENV,
    baseURL: DEFAULT_BASE_URL,
    models: 12,
  })
  assert.equal(ok.store[API_KEY_ENV], secret)
  assert.equal(ok.getRoute().models.length, 12)

  const status = await getAlexStatus(ok.ctx)
  assert.deepEqual(status, {
    available: true,
    configured: true,
    routeRegistered: true,
    keyConfigured: true,
    keyWritable: true,
    providerId: PROVIDER_ID,
    apiKeyEnv: API_KEY_ENV,
    baseURL: DEFAULT_BASE_URL,
    modelCount: 12,
  })

  // Rollback when no previous key existed: unset newly written key and redact secret from error.
  const failFresh = createMockCtx({
    failMutate: new Error(`rejected with ${secret}`),
  })
  await assert.rejects(
    connectWithApiKey(failFresh.ctx, secret),
    (error) => {
      assert.equal(error.code, 'alex/route-save-failed')
      assert.ok(!error.message.includes(secret), 'error must never leak raw API key')
      return true
    },
  )
  assert.equal(API_KEY_ENV in failFresh.store, false)

  // Rollback when previous file-backed key existed: restore previous key.
  const failRestore = createMockCtx({
    keys: { [API_KEY_ENV]: 'ak-previous-key' },
    sources: { [API_KEY_ENV]: 'file' },
    failMutate: Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' }),
  })
  await assert.rejects(connectWithApiKey(failRestore.ctx, secret), /changed while saving/)
  assert.equal(failRestore.store[API_KEY_ENV], 'ak-previous-key')

  // Refuses read-only credential without mutating settings.
  const ro = createMockCtx({ keys: { [API_KEY_ENV]: 'ak-env-key' }, readOnly: [API_KEY_ENV] })
  await assert.rejects(connectWithApiKey(ro.ctx, secret), /managed outside DSH/)
  assert.deepEqual(ro.writes, [])
})

test('disconnectAlex removes user route and unshared writable key, protecting base routes and shared keys', async () => {
  const { ctx, store, getRoute } = createMockCtx()
  await connectWithApiKey(ctx, 'ak-token-123')
  const removed = await disconnectAlex(ctx)
  assert.deepEqual(removed, { disconnected: true, providerId: PROVIDER_ID, routeRemoved: true, keyRemoved: true })
  assert.equal(getRoute(), undefined)
  assert.equal(API_KEY_ENV in store, false)

  // Shared key stays in credentials.
  const shared = createMockCtx({
    keys: { [API_KEY_ENV]: 'ak-shared' },
    user: {
      providers: {
        [PROVIDER_ID]: buildAlexRoute(),
        other: { apiKeyEnv: API_KEY_ENV, api: 'openai-completions', baseURL: 'https://other.example/v1', models: [{ id: 'm' }] },
      },
    },
  })
  const sharedRes = await disconnectAlex(shared.ctx)
  assert.deepEqual(sharedRes, { disconnected: true, providerId: PROVIDER_ID, routeRemoved: true, keyRemoved: false })
  assert.equal(shared.store[API_KEY_ENV], 'ak-shared')

  // Base-profile-only route cannot be removed.
  const baseOnly = createMockCtx({ base: { providers: { [PROVIDER_ID]: buildAlexRoute() } } })
  await assert.rejects(disconnectAlex(baseOnly.ctx), /base profile/)
})

test('autoActivateAlex idempotently activates when key is present without overwriting user customizations', async () => {
  // Missing services -> safe no-op.
  const bare = createMockCtx({ hasSettings: false, hasCredentials: false })
  assert.deepEqual(await autoActivateAlex(bare.ctx), { activated: false, reason: 'unavailable' })

  // No key -> safe no-op.
  const noKey = createMockCtx()
  assert.deepEqual(await autoActivateAlex(noKey.ctx), { activated: false, reason: 'no-key' })
  assert.deepEqual(noKey.writes, [])

  // Key already configured -> registers route once, then second call does zero writes.
  const keyed = createMockCtx({ keys: { [API_KEY_ENV]: 'ak-preconfigured' }, readOnly: [API_KEY_ENV] })
  const first = await autoActivateAlex(keyed.ctx)
  assert.equal(first.activated, true)
  assert.equal(first.changed, true)
  assert.equal(keyed.writes.length, 1)

  const second = await autoActivateAlex(keyed.ctx)
  assert.equal(second.activated, true)
  assert.equal(second.changed, false)
  assert.equal(keyed.writes.length, 1)

  // Existing user baseURL, headers, apiKeyEnv, and modelOverrides are preserved during auto-activation.
  const customized = createMockCtx({
    keys: { MY_CUSTOM_ALEX_KEY: 'ak-custom-ref-key' },
    user: {
      providers: {
        [PROVIDER_ID]: buildAlexRoute({
          baseURL: 'https://custom-alex.example.com/v1',
          apiKeyEnv: 'MY_CUSTOM_ALEX_KEY',
          existing: {
            headers: { 'X-Org': 'demo' },
            modelOverrides: { alex: { maxTokens: 16384 } },
          },
        }),
      },
    },
  })
  const third = await autoActivateAlex(customized.ctx, { baseURL: DEFAULT_BASE_URL, apiKeyEnv: API_KEY_ENV })
  assert.equal(third.activated, true)
  assert.equal(third.changed, false)
  assert.equal(customized.getRoute().baseURL, 'https://custom-alex.example.com/v1')
  assert.equal(customized.getRoute().apiKeyEnv, 'MY_CUSTOM_ALEX_KEY')
  assert.deepEqual(customized.getRoute().headers, { 'X-Org': 'demo' })
  assert.deepEqual(customized.getRoute().modelOverrides, { alex: { maxTokens: 16384 } })
  assert.equal(customized.writes.length, 0)
})

test('connectWithApiKey retries once on SETTINGS_CONFLICT before rolling back the credential', async () => {
  let mutateCalls = 0
  const env = createMockCtx({
    failMutate: () => {
      mutateCalls += 1
      if (mutateCalls === 1) {
        return Object.assign(new Error('stale revision'), { code: 'SETTINGS_CONFLICT' })
      }
      return null
    },
  })

  const res = await connectWithApiKey(env.ctx, 'ak-retry-conflict-key')
  assert.equal(res.connected, true)
  assert.equal(mutateCalls, 2)
  assert.equal(env.store[API_KEY_ENV], 'ak-retry-conflict-key')
  assert.equal(env.getRoute()?.models.length, 12)
})

test('disconnectAlex reports keyRemoved: false when an env fallback still keeps the key configured', async () => {
  const { ctx, store } = createMockCtx({ keys: { [API_KEY_ENV]: 'ak-file-override' } })
  const originalDescribe = ctx.get('credentials').describe
  ctx.get('credentials').describe = async (ref) => {
    const base = await originalDescribe(ref)
    if (ref === API_KEY_ENV) {
      return { configured: true, source: ref in store ? 'file' : 'env', writable: true }
    }
    return base
  }

  await installAlexRoute(ctx)
  const disc = await disconnectAlex(ctx)
  assert.deepEqual(disc, {
    disconnected: true,
    providerId: PROVIDER_ID,
    routeRemoved: true,
    keyRemoved: false,
  })
  assert.equal(API_KEY_ENV in store, false)
  assert.deepEqual(await autoActivateAlex(ctx), { activated: false, reason: 'disconnected' })
})

test('installAlexRoute is idempotent when route already matches', async () => {
  const { ctx, writes } = createMockCtx()
  const first = await installAlexRoute(ctx, { idempotent: true })
  assert.equal(first.changed, true)
  assert.equal(writes.length, 1)
  const second = await installAlexRoute(ctx, { idempotent: true })
  assert.equal(second.changed, false)
  assert.equal(writes.length, 1)
})
