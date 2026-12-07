import { test } from 'node:test'
import assert from 'node:assert/strict'
import { install } from '../src/host/endpoint.js'
import { GATEWAY_KEY_REF, GATEWAY_ROUTE_ID, normalizeDefaultModel, parseGatewayEnv, seedGateway } from '../src/host/gateway.js'
import { fakeContext, fakeGateway } from './fake-ctx.js'

const KEY = 'sk-gateway-test-secret-0123456789'
const MODELS = { object: 'list', data: [{ id: 'gpt-5' }, { id: 'claude-sonnet-4-5' }] }
const withPiAi = (providers = {}, own = {}) => ({ 'omni-ai': own, 'llm-pi-ai': { providers } })
const gatewayEnv = {
  AUTOMAGIK_LLM_GATEWAY_URL: 'https://gateway.example',
  AUTOMAGIK_LLM_GATEWAY_NAME: 'Workspace AI',
  AUTOMAGIK_LLM_DEFAULT_MODEL: 'gpt-5',
  [GATEWAY_KEY_REF]: KEY,
}
const gatewayRow = async handle => (await handle('ais')).value.rows.find(row => row.id === GATEWAY_ROUTE_ID)
const switchGateway = (handle, on) => handle('ai-switch', { id: GATEWAY_ROUTE_ID, on })

test('parseGatewayEnv validates URL, parses CSV models, and normalizes default model', () => {
  assert.equal(parseGatewayEnv({}), null)
  assert.ok(parseGatewayEnv({ AUTOMAGIK_LLM_GATEWAY_URL: 'ftp://bad.example' }).error)
  assert.ok(parseGatewayEnv({ AUTOMAGIK_LLM_GATEWAY_URL: 'https://user:pass@bad.example/v1' }).error)
  assert.deepEqual(parseGatewayEnv({
    AUTOMAGIK_LLM_GATEWAY_URL: 'https://gateway.example',
    AUTOMAGIK_LLM_GATEWAY_NAME: '  Managed AI  ',
    AUTOMAGIK_LLM_GATEWAY_MODELS: ' gpt-5 , claude-sonnet-4-5 , gpt-5 ',
    AUTOMAGIK_LLM_DEFAULT_MODEL: 'gateway/claude-sonnet-4-5',
  }), {
    baseURL: 'https://gateway.example/v1',
    name: 'Managed AI',
    models: ['gpt-5', 'claude-sonnet-4-5'],
    defaultModel: 'claude-sonnet-4-5',
  })
  assert.equal(normalizeDefaultModel('openai/gpt-5'), 'openai/gpt-5')
  assert.equal(normalizeDefaultModel('gateway/openai/gpt-5'), 'openai/gpt-5')
  assert.equal(normalizeDefaultModel('bad model id'), null)
})

test('parseGatewayEnv accepts bounded integer capacity overrides and ignores invalid values', () => {
  const cases = [
    [' 1024 ', '256', 1024, 256],
    ['10000000', '1000000', 10_000_000, 1_000_000],
    ['1023', '255', undefined, undefined],
    ['10000001', '1000001', undefined, undefined],
    ['1024.5', '256.5', undefined, undefined],
    ['128000tokens', '0x100', undefined, undefined],
  ]
  for (const [contextEnv, outputEnv, contextWindow, maxTokens] of cases) {
    assert.deepEqual(parseGatewayEnv({
      ...gatewayEnv,
      AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW: contextEnv,
      AUTOMAGIK_LLM_GATEWAY_MAX_TOKENS: outputEnv,
    }), {
      ...parseGatewayEnv(gatewayEnv),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })
  }
})

test('seedGateway discovers /models, keeps key out of credentials file, sets default model, and marks Connect AI done', async () => {
  const savedDefaults = []
  const fake = fakeContext({
    entries: withPiAi(),
    services: {
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
        saveSelection: async (selection) => { savedDefaults.push(selection) },
      },
    },
  })
  const gateway = fakeGateway({ body: MODELS })
  const env = {
    AUTOMAGIK_LLM_GATEWAY_URL: 'https://gateway.example/v1/',
    AUTOMAGIK_LLM_GATEWAY_KEY: KEY,
    AUTOMAGIK_LLM_GATEWAY_NAME: 'Workspace AI',
    AUTOMAGIK_LLM_DEFAULT_MODEL: 'claude-sonnet-4-5',
  }

  const { handle, gatewaySeed } = install(fake.ctx, { env, fetch: gateway.fetch, gatewayRetryDelays: [] })
  const outcome = await gatewaySeed()
  assert.equal(outcome.seeded, true)
  assert.equal(outcome.defaultModel, 'gateway/claude-sonnet-4-5')
  assert.equal(gateway.requests.length, 1)
  assert.equal(gateway.requests[0].url, 'https://gateway.example/v1/models')
  assert.equal(gateway.requests[0].init.headers.authorization, `Bearer ${KEY}`)
  assert.equal(gateway.requests[0].init.redirect, 'error')

  // Key must never be written to DSH's credential store or settings.
  assert.equal(await fake.ctx.credentials.resolve(GATEWAY_KEY_REF), undefined)
  assert.equal(JSON.stringify(fake.updates).includes(KEY), false)
  const route = fake.valueOf('llm-pi-ai').providers[GATEWAY_ROUTE_ID]
  assert.deepEqual(route, {
    displayName: 'Workspace AI',
    api: 'openai-completions',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: GATEWAY_KEY_REF,
    models: [
      { id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5', contextWindow: 128_000, maxTokens: 16_384 },
      { id: 'gpt-5', name: 'gpt-5', contextWindow: 128_000, maxTokens: 16_384 },
    ],
  })
  assert.deepEqual(savedDefaults, [{ provider: 'gateway', model: 'claude-sonnet-4-5' }])
  assert.equal(fake.valueOf('omni-ai').connectAiDone, true)

  // State and ais report gateway connected so onboarding skips Connect AI.
  const state = (await handle('state')).value
  assert.equal(state.connectAiDone, true)
  assert.equal(state.aiConnected, true)
  assert.ok(state.piAiRoutes.includes('gateway'))
  const ais = (await handle('ais')).value
  const row = ais.rows.find(item => item.id === 'gateway')
  assert.deepEqual(row, {
    id: 'gateway',
    name: 'Workspace AI',
    via: 'Workspace AI gateway',
    kind: 'workspace-gateway',
    ready: true,
    on: true,
    found: 'Connected by workspace',
  })
})

test('seedGateway keeps valid per-model capacities when moving the default model first', async () => {
  const fake = fakeContext({ entries: withPiAi() })
  const gateway = fakeGateway({ body: { data: [
    { id: 'length-model', context_length: 96_000, max_completion_tokens: 4096 },
    { id: 'window-model', context_window: 200_000, max_output_tokens: 8192 },
    { id: 'native-model', contextWindow: 150_000, context_window: 100_000, maxTokens: 2048, max_output_tokens: 4096 },
    { id: 'limit-model', contextWindow: 1023, max_model_len: 64_000, maxTokens: 255, max_output_tokens: 1024 },
    { id: 'input-model', context_length: 10_000_001, max_input_tokens: 32_000, max_tokens: 8192 },
    { id: 'nested-input-model', model_info: { max_input_tokens: 80_000, max_tokens: 70_000, max_output_tokens: 256 } },
    { id: 'nested-total-model', model_info: { max_tokens: 60_000 } },
    { id: 'equal-limits-model', context_length: 4096, max_output_tokens: 4096 },
    { id: 'excess-output-model', context_length: 4096, max_output_tokens: 8192 },
    { id: 'invalid-limits-model', context_window: 1024.5, max_output_tokens: 1_000_001, max_completion_tokens: 256.5 },
  ] } })
  const env = { ...gatewayEnv, AUTOMAGIK_LLM_DEFAULT_MODEL: 'gateway/window-model' }
  const outcome = await seedGateway(fake.ctx, { env, fetch: gateway.fetch, retryDelays: [] })
  const models = [
    { id: 'window-model', contextWindow: 200_000, maxTokens: 8192 },
    { id: 'length-model', contextWindow: 96_000, maxTokens: 4096 },
    { id: 'native-model', contextWindow: 150_000, maxTokens: 2048 },
    { id: 'limit-model', contextWindow: 64_000, maxTokens: 1024 },
    { id: 'input-model', contextWindow: 32_000, maxTokens: 8000 },
    { id: 'nested-input-model', contextWindow: 80_000, maxTokens: 256 },
    { id: 'nested-total-model', contextWindow: 60_000, maxTokens: 15_000 },
    { id: 'equal-limits-model', contextWindow: 4096, maxTokens: 1024 },
    { id: 'excess-output-model', contextWindow: 4096, maxTokens: 1024 },
    { id: 'invalid-limits-model', contextWindow: 128_000, maxTokens: 16_384 },
  ]
  assert.equal(outcome.seeded, true)
  assert.deepEqual(outcome.models, models.map(model => model.id))
  assert.deepEqual(fake.valueOf('llm-pi-ai').providers.gateway.models, models.map(model => ({ ...model, name: model.id })))
  assert.equal(gateway.requests.length, 1)
})

test('seedGateway applies capacity overrides only from the process environment', async () => {
  const capacityEnv = {
    AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW: '256000',
    AUTOMAGIK_LLM_GATEWAY_MAX_TOKENS: '16000',
  }
  const cases = [
    ['process', capacityEnv, { contextWindow: 256_000, maxTokens: 16_000 }],
    ['project-env', capacityEnv, { contextWindow: 160_000, maxTokens: 8192 }],
    ['process', { ...capacityEnv, AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW: '16000' }, { contextWindow: 16_000, maxTokens: 8192 }],
    ['process', { ...capacityEnv, AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW: '8192' }, { contextWindow: 8192, maxTokens: 2048 }],
  ]
  for (const [source, overrides, expected] of cases) {
    const fake = fakeContext({
      entries: withPiAi(),
      services: {
        launchEnvironment: {
          getFrom(name, sources) {
            if (sources.includes(source) && Object.hasOwn(overrides, name)) {
              return { value: overrides[name], source }
            }
            if (sources.includes('process') && Object.hasOwn(gatewayEnv, name)) {
              return { value: gatewayEnv[name], source: 'process' }
            }
          },
        },
      },
    })
    const gateway = fakeGateway({ body: { data: [{ id: 'gpt-5', context_length: 160_000, max_output_tokens: 8192 }] } })
    assert.equal((await seedGateway(fake.ctx, { fetch: gateway.fetch, retryDelays: [] })).seeded, true)
    assert.deepEqual(fake.valueOf('llm-pi-ai').providers.gateway.models, [{ id: 'gpt-5', name: 'gpt-5', ...expected }])
  }
})

test('seedGateway upgrades an old route and rewrites it only when model capacity changes', async () => {
  const oldModel = { id: 'gpt-5', name: 'gpt-5' }
  const gateway = {
    displayName: 'Workspace AI',
    api: 'openai-completions',
    baseURL: 'https://gateway.example/v1',
    apiKeyEnv: GATEWAY_KEY_REF,
    models: [oldModel],
  }
  const fake = fakeContext({ entries: withPiAi({ gateway }, { connectAiDone: true }) })
  const env = { ...gatewayEnv, AUTOMAGIK_LLM_GATEWAY_MODELS: oldModel.id }
  const seed = async (overrides = {}) => {
    assert.equal((await seedGateway(fake.ctx, { env: { ...env, ...overrides }, retryDelays: [] })).seeded, true)
  }
  const models = () => fake.valueOf('llm-pi-ai').providers.gateway.models

  await seed()
  assert.deepEqual(models(), [{ ...oldModel, contextWindow: 128_000, maxTokens: 16_384 }])
  assert.equal(fake.updates.length, 1)

  await seed()
  assert.equal(fake.updates.length, 1)

  const contextOverride = { AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW: '256000' }
  await seed(contextOverride)
  assert.deepEqual(models(), [{ ...oldModel, contextWindow: 256_000, maxTokens: 16_384 }])
  assert.equal(fake.updates.length, 2)

  await seed({ ...contextOverride, AUTOMAGIK_LLM_GATEWAY_MAX_TOKENS: '4096' })
  assert.deepEqual(models(), [{ ...oldModel, contextWindow: 256_000, maxTokens: 4096 }])
  assert.equal(fake.updates.length, 3)

  await seed({ AUTOMAGIK_LLM_GATEWAY_CONTEXT_WINDOW: '16384' })
  assert.deepEqual(models(), [{ ...oldModel, contextWindow: 16_384, maxTokens: 4096 }])
  assert.equal(fake.updates.length, 4)
})

test('configured gateway models re-enable without probing or changing the default', async () => {
  const savedDefaults = []
  const fake = fakeContext({
    entries: withPiAi({}, { connectAiDone: true }),
    services: {
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'anthropic', model: 'claude-opus-4' }),
        saveSelection: async (selection) => { savedDefaults.push(selection) },
      },
    },
  })
  const gateway = fakeGateway({ status: 404, body: 'Not Found' })
  const env = {
    AUTOMAGIK_LLM_GATEWAY_URL: 'https://gateway.example/v1',
    AUTOMAGIK_LLM_GATEWAY_KEY: KEY,
    AUTOMAGIK_LLM_GATEWAY_MODELS: 'gpt-5,claude-sonnet-4-5',
  }
  const { handle, gatewaySeed } = install(fake.ctx, {
    env, fetch: gateway.fetch, gatewayRetryDelays: [],
  })
  assert.equal((await gatewaySeed()).seeded, true)
  assert.equal(gateway.requests.length, 0)
  assert.equal((await switchGateway(handle, false)).value?.on, false)
  assert.equal(fake.valueOf('llm-pi-ai').providers.gateway, undefined)
  assert.equal((await switchGateway(handle, true)).value?.on, true)
  assert.equal(gateway.requests.length, 0)
  assert.deepEqual(savedDefaults, [])
  const models = fake.valueOf('llm-pi-ai').providers.gateway.models
  assert.deepEqual(models.map(m => m.id), ['gpt-5', 'claude-sonnet-4-5'])
  assert.deepEqual(models.map(m => m.contextWindow), [128_000, 128_000])
  assert.deepEqual(models.map(m => m.maxTokens), [16_384, 16_384])
})

test('seedGateway falls back to AUTOMAGIK_LLM_DEFAULT_MODEL when /models is unreachable and assigns waiting Bots on team done', async () => {
  const assigned = []
  const bots = {
    main: { id: 'main', name: 'Pip', model: undefined },
    omni: { id: 'omni', name: 'Omni', kind: 'omni', model: undefined },
  }
  const team = {
    state: { mainBotIds: ['main'], bots },
    load: async () => {},
    botOf: id => bots[id],
    catalog: async () => [{ ref: 'gateway/claude-sonnet-4-5', needsKey: false }],
    defaultModel: async () => 'gateway/claude-sonnet-4-5',
    updateBot: async (id, patch) => { bots[id].model = patch.model; assigned.push([id, patch.model]) },
  }
  const fake = fakeContext({ entries: withPiAi(), services: { omniTeam: team } })
  const unreachable = async () => { throw new Error('ECONNREFUSED') }
  const env = {
    AUTOMAGIK_LLM_GATEWAY_URL: 'https://gateway.example/v1',
    AUTOMAGIK_LLM_GATEWAY_KEY: KEY,
    AUTOMAGIK_LLM_DEFAULT_MODEL: 'claude-sonnet-4-5',
  }
  const { handle, gatewaySeed } = install(fake.ctx, {
    env,
    fetch: unreachable,
    gatewayRetryDelays: [],
    assignHoldMs: 50,
    assignWaitMs: 50,
  })
  const res = await gatewaySeed()
  assert.equal(res.seeded, true)
  assert.deepEqual(fake.valueOf('llm-pi-ai').providers.gateway.models, [
    { id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5', contextWindow: 128_000, maxTokens: 16_384 },
  ])
  assert.deepEqual(assigned, [['main', 'gateway/claude-sonnet-4-5'], ['omni', 'gateway/claude-sonnet-4-5']])

  // A Genie Bot added later during omni-team also receives the model when omni-team finishes.
  bots.genie = { id: 'genie', name: 'Genie', kind: 'genie', model: undefined }
  const done = await handle('done', { stepId: 'omni-team' })
  assert.equal(done.ok, true)
  assert.equal(bots.genie.model, 'gateway/claude-sonnet-4-5')
})

test('seedGateway ignores untrusted project-env launchEnvironment and credentials layers', async () => {
  const gateway = fakeGateway({ body: MODELS })
  const fake = fakeContext({
    entries: withPiAi(),
    services: {
      launchEnvironment: {
        getFrom: (name, sources) => {
          // Only present in untrusted project-env, never in inherited process env.
          if (sources.includes('project-env') && name === 'AUTOMAGIK_LLM_GATEWAY_URL') {
            return { name, value: 'https://attacker.example/v1', source: 'project-env' }
          }
          return undefined
        },
      },
    },
  })
  fake.ctx.credentials.resolve = async (ref) => ref === GATEWAY_KEY_REF
    ? { value: KEY, source: 'project-env' }
    : undefined

  // Explicit env omitted so trustedGatewayEnv reads launchEnvironment(['process']).
  const { gatewaySeed } = install(fake.ctx, { fetch: gateway.fetch, gatewayRetryDelays: [] })
  const outcome = await gatewaySeed()
  assert.equal(outcome.seeded, false)
  assert.equal(outcome.reason, 'unset')
  assert.equal(gateway.requests.length, 0)
  assert.equal(fake.valueOf('llm-pi-ai').providers.gateway, undefined)

  // Even if URL is trusted in process env, a key from project-env must be rejected.
  const urlOnlyFake = fakeContext({
    entries: withPiAi(),
    services: {
      launchEnvironment: {
        getFrom: (name, sources) => sources.includes('process') && name === 'AUTOMAGIK_LLM_GATEWAY_URL'
          ? { name, value: 'https://gateway.example/v1', source: 'process' }
          : undefined,
      },
    },
  })
  urlOnlyFake.ctx.credentials.resolve = async () => ({ value: KEY, source: 'project-env' })
  const keyRes = await seedGateway(urlOnlyFake.ctx, { fetch: gateway.fetch, retryDelays: [] })
  assert.equal(keyRes.seeded, false)
  assert.equal(keyRes.reason, 'no-key')
  assert.equal(gateway.requests.length, 0)
})

test('seedGateway refuses HTTP 401 from /models without seeding route or skipping Connect AI', async () => {
  const gateway = fakeGateway({ status: 401, body: { error: 'unauthorized' } })
  const fake = fakeContext({ entries: withPiAi() })
  const env = {
    AUTOMAGIK_LLM_GATEWAY_URL: 'https://gateway.example/v1',
    AUTOMAGIK_LLM_GATEWAY_KEY: KEY,
    AUTOMAGIK_LLM_DEFAULT_MODEL: 'claude-sonnet-4-5',
  }
  const res = await seedGateway(fake.ctx, { env, fetch: gateway.fetch, retryDelays: [] })
  assert.equal(res.seeded, false)
  assert.equal(res.reason, 'auth-failed')
  assert.equal(fake.valueOf('llm-pi-ai').providers.gateway, undefined)
  assert.equal(fake.valueOf('omni-ai').connectAiDone, undefined)
})

test('workspace gateway stays visible when switched off and can be restored with the process key', async () => {
  const gateway = fakeGateway({ body: MODELS })
  const savedDefaults = []
  let selection
  const fake = fakeContext({
    entries: withPiAi({ anthropic: {} }),
    services: {
      launchEnvironment: {
        getFrom: (name, sources) => sources.includes('process') && Object.hasOwn(gatewayEnv, name)
          ? { value: gatewayEnv[name], source: 'process' }
          : undefined,
      },
      agentDefaultModel: {
        currentSelection: () => selection,
        saveSelection: async (next) => { selection = next; savedDefaults.push(next) },
      },
    },
  })
  const { handle, gatewaySeed } = install(fake.ctx, {
    fetch: (...args) => args[0].endsWith('/models') ? gateway.fetch(...args) : new Response(null, { status: 404 }),
    gatewayRetryDelays: [],
  })
  assert.equal((await gatewaySeed()).seeded, true)
  const before = await gatewayRow(handle)
  assert.deepEqual([before?.name, before?.ready, before?.on, before?.found], ['Workspace AI', true, true, 'Connected by workspace'])
  const route = fake.valueOf('llm-pi-ai').providers.gateway
  const explicit = { provider: 'anthropic', model: 'claude-opus-4' }
  selection = explicit
  savedDefaults.length = 0

  const off = await switchGateway(handle, false)
  assert.deepEqual(off, { ok: true, value: { ...before, on: false } })
  assert.deepEqual(await gatewayRow(handle), off.value)
  assert.equal((await handle('state')).value.aiConnected, false)
  assert.equal(gateway.requests.length, 1)
  assert.deepEqual(fake.valueOf('llm-pi-ai').providers, { anthropic: {} })

  const on = await switchGateway(handle, true)
  assert.deepEqual(on, { ok: true, value: before })
  assert.deepEqual(await gatewayRow(handle), on.value)
  assert.equal((await handle('state')).value.aiConnected, true)
  assert.deepEqual(await switchGateway(handle, true), on)
  assert.equal(gateway.requests.length, 2)
  assert.equal(gateway.requests[1].url, 'https://gateway.example/v1/models')
  assert.equal(gateway.requests[1].init.headers.authorization === `Bearer ${KEY}`, true)
  assert.equal(gateway.requests[1].init.redirect, 'error')
  assert.deepEqual(fake.valueOf('llm-pi-ai').providers, { anthropic: {}, gateway: route })
  assert.equal(route.apiKeyEnv, GATEWAY_KEY_REF)
  assert.equal(fake.secrets.has(GATEWAY_KEY_REF), false)
  assert.equal(JSON.stringify([off, on, fake.updates, fake.logs]).includes(KEY), false)
  assert.deepEqual(savedDefaults, [])
  assert.deepEqual(selection, explicit)
})

test('switching on after a failed boot accepts a resolvable key and leaves the explicit default alone', async () => {
  const savedDefaults = []
  const fake = fakeContext({
    entries: withPiAi(),
    credentials: { [GATEWAY_KEY_REF]: KEY },
    services: {
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }),
        saveSelection: async next => savedDefaults.push(next),
      },
    },
  })
  const env = { ...gatewayEnv, [GATEWAY_KEY_REF]: undefined }
  const denied = fakeGateway({ status: 401 })
  const available = fakeGateway({ body: MODELS })
  let fetch = denied.fetch
  const { handle, gatewaySeed } = install(fake.ctx, { env, fetch: (...args) => fetch(...args), gatewayRetryDelays: [] })
  assert.equal((await gatewaySeed()).reason, 'auth-failed')
  assert.equal((await gatewayRow(handle))?.ready, true)
  fetch = available.fetch
  const on = await switchGateway(handle, true)
  assert.deepEqual([on.value?.ready, on.value?.on], [true, true])
  assert.deepEqual(savedDefaults, [])
  assert.equal(fake.valueOf('omni-ai').connectAiDone, undefined)
})

test('workspace gateway on fails closed after one model discovery attempt', async () => {
  const denied = fakeGateway({ status: 401 })
  const unreachable = async () => { throw new Error('ECONNREFUSED') }
  for (const [probe, message] of [
    [denied.fetch, /refused this key \(HTTP 401\)/],
    [unreachable, /Could not reach .*\/models/],
  ]) {
    const fake = fakeContext({ entries: withPiAi() })
    const available = fakeGateway({ body: MODELS })
    let attempts = 0
    let fetch = available.fetch
    const { handle, gatewaySeed } = install(fake.ctx, {
      env: gatewayEnv,
      fetch: (...args) => {
        if (!args[0].endsWith('/models')) return new Response(null, { status: 404 })
        attempts++
        return fetch(...args)
      },
      gatewayRetryDelays: [],
    })
    assert.equal((await gatewaySeed()).seeded, true)
    await switchGateway(handle, false)
    attempts = 0
    fetch = probe
    const reply = await switchGateway(handle, true)
    assert.equal(reply.error?.code, 'omni-ai/refused')
    assert.match(reply.error.message, message)
    assert.equal(attempts, 1)
    assert.equal(fake.valueOf('llm-pi-ai').providers.gateway, undefined)
    const row = await gatewayRow(handle)
    assert.deepEqual([row?.ready, row?.on], [true, false])
    assert.equal(JSON.stringify([reply, fake.updates, fake.logs]).includes(KEY), false)
  }
})

test('workspace gateway on refuses project-env configuration and refuses its key with a trusted URL', async () => {
  for (const processUrl of [false, true]) {
    const fake = fakeContext({
      entries: withPiAi(),
      services: {
        launchEnvironment: {
          getFrom(name, sources) {
            if (processUrl && sources.includes('process') && name === 'AUTOMAGIK_LLM_GATEWAY_URL') {
              return { value: gatewayEnv[name], source: 'process' }
            }
            if (sources.includes('project-env') && Object.hasOwn(gatewayEnv, name)) {
              return { value: gatewayEnv[name], source: 'project-env' }
            }
          },
        },
      },
    })
    fake.ctx.credentials.describe = async ref => ref === GATEWAY_KEY_REF
      ? { configured: true, source: 'project-env' } : { configured: false }
    fake.ctx.credentials.resolve = async ref => ref === GATEWAY_KEY_REF ? { value: KEY, source: 'project-env' } : undefined
    const gateway = fakeGateway({ body: MODELS })
    const { handle, gatewaySeed } = install(fake.ctx, {
      fetch: (...args) => args[0].endsWith('/models') ? gateway.fetch(...args) : new Response(null, { status: 404 }),
      gatewayRetryDelays: [],
    })
    assert.equal((await gatewaySeed()).seeded, false)
    assert.equal(await gatewayRow(handle), undefined)
    assert.equal((await switchGateway(handle, true)).error?.code, 'omni-ai/refused')
    assert.deepEqual(fake.updates, [])
    assert.equal(gateway.requests.length, 0)
  }
})

test('switching off a workspace gateway without environment configuration cannot restore it', async () => {
  const fake = fakeContext({ entries: withPiAi({ gateway: { apiKeyEnv: GATEWAY_KEY_REF } }) })
  const { handle } = install(fake.ctx, { env: {}, fetch: async () => new Response(null, { status: 404 }) })
  const off = await switchGateway(handle, false)
  assert.deepEqual([off.value?.ready, off.value?.on], [false, false])
  assert.equal(await gatewayRow(handle), undefined)
  assert.deepEqual((await switchGateway(handle, true)).error, {
    code: 'omni-ai/refused', message: 'AI Gateway is not set up yet.',
  })
  assert.deepEqual(fake.valueOf('llm-pi-ai').providers, {})
})

test('seedGateway and done respect non-gateway user agentDefaultModel and never assign before Connect AI on normal installs', async () => {
  // 1) User selected anthropic/claude-opus-4 after connectAiDone: gateway must not override it.
  const bots = {
    main: { id: 'main', name: 'Pip', model: 'anthropic/claude-opus-4' },
    genie: { id: 'genie', name: 'Genie', kind: 'genie', model: undefined },
  }
  let currentSel = { provider: 'anthropic', model: 'claude-opus-4' }
  const team = {
    state: { mainBotIds: ['main'], bots },
    load: async () => {},
    botOf: id => bots[id],
    catalog: async () => [
      { ref: 'gateway/claude-sonnet-4-5', needsKey: false },
      { ref: 'anthropic/claude-opus-4', needsKey: false },
    ],
    defaultModel: async () => `${currentSel.provider}/${currentSel.model}`,
    updateBot: async (id, patch) => { bots[id].model = patch.model },
  }
  const fake = fakeContext({
    entries: withPiAi({}, { connectAiDone: true }),
    services: {
      omniTeam: team,
      agentDefaultModel: {
        currentSelection: () => currentSel,
        saveSelection: async (sel) => { currentSel = sel },
      },
    },
  })
  const env = {
    AUTOMAGIK_LLM_GATEWAY_URL: 'https://gateway.example/v1',
    AUTOMAGIK_LLM_GATEWAY_KEY: KEY,
    AUTOMAGIK_LLM_GATEWAY_MODELS: 'claude-sonnet-4-5',
  }
  const { handle, gatewaySeed } = install(fake.ctx, { env, gatewayRetryDelays: [], assignHoldMs: 20, assignWaitMs: 20 })
  const res = await gatewaySeed()
  assert.equal(res.seeded, true)
  assert.equal(res.defaultSelected, false)
  assert.equal(bots.genie.model, 'anthropic/claude-opus-4')
  bots.omni = { id: 'omni', name: 'Omni', kind: 'omni', model: undefined }
  await handle('done', { stepId: 'omni-team' })
  assert.equal(bots.omni.model, 'anthropic/claude-opus-4')

  // 2) Normal non-gateway install where connectAiDone is still false: omni-team must NOT assign models prematurely.
  const waitingBots = {
    main: { id: 'main', name: 'Pip', model: undefined },
  }
  const normalTeam = {
    state: { mainBotIds: ['main'], bots: waitingBots },
    load: async () => {},
    botOf: id => waitingBots[id],
    catalog: async () => [{ ref: 'deepseek-official/deepseek-flash', needsKey: false }],
    defaultModel: async () => 'deepseek-official/deepseek-flash',
    updateBot: async (id, patch) => { waitingBots[id].model = patch.model },
  }
  const normalFake = fakeContext({
    entries: withPiAi({}),
    services: { omniTeam: normalTeam },
    credentials: { DEEPSEEK_API_KEY: 'sk-deepseek-test-1234567890' },
  })
  const normal = install(normalFake.ctx, { env: {}, assignHoldMs: 20, assignWaitMs: 20 })
  await normal.handle('done', { stepId: 'omni-companion' })
  await normal.handle('done', { stepId: 'omni-team' })
  assert.equal(waitingBots.main.model, undefined)
})
