import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ALEX_MODEL_IDS,
  ALEX_MODELS,
  API_KEY_ENV,
  API_PROTOCOL,
  CANONICAL_COMPAT,
  DEFAULT_BASE_URL,
  DEFAULT_GATEWAY_ORIGIN,
  DSH_COMPAT,
  getAlexModel,
  listAlexModels,
  PROVIDER_ID,
  REASONING_EFFORT_MAP,
  toDshModelProfile,
} from '../src/models.js'
import { buildAlexRoute } from '../src/provider.js'

const EXPECTED_IDS = [
  'alex',
  'alex-free',
  'alex-eco',
  'alex-fast',
  'alex-swarm',
  'alex-voice',
  'alex-vision',
  'alex-cx',
  'alex-code',
  'alex-translate',
  'alex-cyber-blue',
  'alex-cyber-red',
]

test('exports canonical provider constants and all 12 Alex models with exact spec metadata', () => {
  assert.equal(PROVIDER_ID, 'alex')
  assert.equal(DEFAULT_BASE_URL, 'https://llm.automagik.si/v1')
  assert.equal(DEFAULT_GATEWAY_ORIGIN, 'https://llm.automagik.si')
  assert.equal(API_KEY_ENV, 'AUTOMAGIK_LLM_API_KEY')
  assert.equal(API_PROTOCOL, 'openai-completions')
  assert.equal(CANONICAL_COMPAT.requiresReasoningContentForToolCalls, true)
  assert.equal(CANONICAL_COMPAT.reasoningContentField, 'reasoning_content')
  assert.deepEqual(CANONICAL_COMPAT.reasoningEffortMap, REASONING_EFFORT_MAP)

  assert.equal(ALEX_MODELS.length, 12)
  assert.deepEqual([...ALEX_MODEL_IDS], EXPECTED_IDS)

  const voice = getAlexModel('alex-voice')
  assert.deepEqual(voice, {
    id: 'alex-voice',
    name: 'Alex Voice',
    role: 'realtime_voice_sub_100ms',
    contextWindow: 8192,
    maxTokens: 384,
    reasoning: false,
    supportsTools: true,
    input: ['text'],
  })

  const vision = getAlexModel('alex-vision')
  assert.deepEqual(vision, {
    id: 'alex-vision',
    name: 'Alex Vision',
    role: 'native_multimodal',
    contextWindow: 65536,
    maxTokens: 16384,
    reasoning: true,
    supportsTools: true,
    input: ['text', 'image'],
  })

  assert.equal(getAlexModel('alex-cyber-blue')?.storeDefault, false)
  assert.equal(getAlexModel('alex-cyber-red')?.storeDefault, false)
  assert.equal(getAlexModel('alex')?.storeDefault, undefined)
  assert.equal(getAlexModel('does-not-exist'), undefined)

  // Returned models are defensive copies.
  const listed = listAlexModels()
  listed[0].input.push('image')
  assert.deepEqual(getAlexModel('alex')?.input, ['text'])
})

test('toDshModelProfile emits strictly DSH llm-pi-ai admitted keys', () => {
  const allowedModelKeys = new Set(['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat'])
  for (const model of ALEX_MODELS) {
    const profile = toDshModelProfile(model)
    for (const key of Object.keys(profile)) {
      assert.ok(allowedModelKeys.has(key), `unexpected DSH model key "${key}" on ${model.id}`)
    }
    assert.equal(profile.id, model.id)
    assert.equal(profile.name, model.name)
    assert.equal(profile.contextWindow, model.contextWindow)
    assert.equal(profile.maxTokens, model.maxTokens)
    assert.deepEqual(profile.input, [...model.input])
    if (model.reasoning) {
      assert.deepEqual(profile.reasoningEfforts, REASONING_EFFORT_MAP)
    } else {
      assert.equal(profile.reasoningEfforts, false)
    }
  }
  assert.throws(() => toDshModelProfile({ id: '   ' }), /non-empty id/)
})

test('generated llm-pi-ai.providers.alex route validates strictly against real @deepseek-ai/dsh-llm-pi-ai plugin and schema', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const piAiPlugin = await import('@deepseek-ai/dsh-llm-pi-ai')

  const route = buildAlexRoute()
  // Pure contract assertions on emitted route keys and compat switches.
  assert.equal(route.api, 'openai-completions')
  assert.equal(route.baseURL, 'https://llm.automagik.si/v1')
  assert.equal(route.apiKeyEnv, 'AUTOMAGIK_LLM_API_KEY')
  assert.equal(route.displayName, 'Automagik Alex')
  assert.deepEqual(route.compat, DSH_COMPAT)
  assert.equal(route.models.length, 12)

  // Validate against Schemastery PiAiConfig.
  const parsed = piAiPlugin.Config({ providers: { [PROVIDER_ID]: route } })
  const validated = parsed.providers.get()[PROVIDER_ID]
  assert.equal(validated.api, 'openai-completions')
  assert.equal(validated.baseURL, 'https://llm.automagik.si/v1')
  assert.equal(validated.apiKeyEnv, 'AUTOMAGIK_LLM_API_KEY')
  assert.equal(validated.displayName, 'Automagik Alex')
  assert.equal(validated.models.length, 12)
  assert.equal(validated.compat.supportsDeveloperRole, false)
  assert.equal(validated.compat.supportsStore, true)
  assert.equal(validated.compat.supportsReasoningEffort, true)
  assert.equal(validated.compat.supportsUsageInStreaming, true)
  assert.equal(validated.compat.thinkingFormat, 'openai')
  assert.equal(validated.compat.maxTokensField, 'max_tokens')
  assert.equal(validated.compat.requiresReasoningContentOnAssistantMessages, true)

  // Mount the real llm-pi-ai plugin on a Cordis Context and verify strict model materialization.
  const registered = { routes: null, adapter: null, directory: [] }
  const root = new Context()
  root.provide('credentials', {
    async resolve(ref) {
      return ref === API_KEY_ENV ? { source: 'file', value: 'ak-test-schema-validation' } : undefined
    },
    async describe(ref) {
      return { configured: ref === API_KEY_ENV, writable: true }
    },
  })
  root.provide('llm', {
    registerAdapter(routes, adapter) {
      registered.routes = routes
      registered.adapter = adapter
      return { replace(next) { registered.routes = next }, dispose() {} }
    },
    registerConfigurableProviders(entries) {
      registered.directory = entries
      return { replace(next) { registered.directory = next }, dispose() {} }
    },
    registerModelDiscovery() {
      return { dispose() {} }
    },
  })

  const fork = root.plugin(piAiPlugin, { providers: { [PROVIDER_ID]: route } })
  await fork.await()

  assert.deepEqual(registered.routes, [PROVIDER_ID])
  const dirEntry = registered.directory.find(entry => entry.provider === PROVIDER_ID)
  assert.ok(dirEntry, 'alex registered in configurable providers directory')
  assert.equal(dirEntry.displayName, 'Automagik Alex')
  assert.equal(dirEntry.declared, true)
  assert.equal(dirEntry.error, undefined, `unexpected catalog error: ${dirEntry.error}`)

  const models = await registered.adapter.listModels(PROVIDER_ID)
  assert.equal(models.length, 12)
  assert.deepEqual(models.map(m => m.id), EXPECTED_IDS)

  const resolvedVoice = await registered.adapter.resolveModel(PROVIDER_ID, 'alex-voice')
  assert.equal(resolvedVoice.context.contextWindow, 8192)
  assert.equal(resolvedVoice.defaultMaxTokens, 384)
  assert.deepEqual(resolvedVoice.inputModalities, ['text'])
  assert.equal(resolvedVoice.reasoning?.supported ?? false, false)

  const resolvedVision = await registered.adapter.resolveModel(PROVIDER_ID, 'alex-vision')
  assert.equal(resolvedVision.context.contextWindow, 65536)
  assert.equal(resolvedVision.defaultMaxTokens, 16384)
  assert.deepEqual(resolvedVision.inputModalities, ['text', 'image'])
  assert.ok(resolvedVision.reasoning, 'alex-vision exposes reasoning support in DSH')

  const resolvedCyberBlue = await registered.adapter.resolveModel(PROVIDER_ID, 'alex-cyber-blue')
  assert.equal(resolvedCyberBlue.context.contextWindow, 131072)
  assert.equal(resolvedCyberBlue.defaultMaxTokens, 49152)

  await fork.dispose()
})
