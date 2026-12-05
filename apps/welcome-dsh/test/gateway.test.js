import { test } from 'node:test'
import assert from 'node:assert/strict'
import { install } from '../src/host/endpoint.js'
import { GATEWAY_KEY_REF, GATEWAY_ROUTE_ID, normalizeDefaultModel, parseGatewayEnv, seedGateway } from '../src/host/gateway.js'
import { fakeContext, fakeGateway } from './fake-ctx.js'

const KEY = 'sk-gateway-test-secret-0123456789'
const MODELS = { object: 'list', data: [{ id: 'gpt-5' }, { id: 'claude-sonnet-4-5' }] }
const withPiAi = (providers = {}, own = {}) => ({ 'omni-ai': own, 'llm-pi-ai': { providers } })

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
      { id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5' },
      { id: 'gpt-5', name: 'gpt-5' },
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

test('seedGateway uses explicit AUTOMAGIK_LLM_GATEWAY_MODELS with zero network calls and preserves existing user selection', async () => {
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
  const gateway = fakeGateway({ body: MODELS })
  const env = {
    AUTOMAGIK_LLM_GATEWAY_URL: 'https://gateway.example/v1',
    AUTOMAGIK_LLM_GATEWAY_KEY: KEY,
    AUTOMAGIK_LLM_GATEWAY_MODELS: 'gpt-5,claude-sonnet-4-5',
  }
  const res = await seedGateway(fake.ctx, { env, fetch: gateway.fetch, retryDelays: [] })
  assert.equal(res.seeded, true)
  assert.equal(gateway.requests.length, 0)
  assert.deepEqual(savedDefaults, [])
  assert.deepEqual(fake.valueOf('llm-pi-ai').providers.gateway.models.map(m => m.id), ['gpt-5', 'claude-sonnet-4-5'])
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
