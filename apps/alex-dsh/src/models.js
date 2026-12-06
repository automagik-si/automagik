// Canonical Automagik Alex provider constants, 12-model family, and DSH llm-pi-ai mapping.

export const PROVIDER_ID = 'alex'
export const PROVIDER_DISPLAY_NAME = 'Automagik Alex'
export const DEFAULT_BASE_URL = 'https://llm.automagik.si/v1'
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://llm.automagik.si'
export const DEFAULT_GATEWAY_ORIGIN = 'https://llm.automagik.si'
export const DEFAULT_IDENTITY_ISSUER = 'https://id.automagik.si'
export const API_KEY_ENV = 'AUTOMAGIK_LLM_API_KEY'
export const API_PROTOCOL = 'openai-completions'

export const REASONING_EFFORT_MAP = Object.freeze({
  minimal: 'low',
  low: 'low',
  medium: 'high',
  high: 'high',
  xhigh: 'xhigh',
})

// Full canonical compatibility specification for Alex (for non-DSH consumers and external tools).
export const CANONICAL_COMPAT = Object.freeze({
  reasoningContentField: 'reasoning_content',
  requiresReasoningContentForToolCalls: true,
  thinkingFormat: 'openai',
  supportsReasoningEffort: true,
  reasoningEffortMap: REASONING_EFFORT_MAP,
  supportsUsageInStreaming: true,
  supportsDeveloperRole: false,
  supportsStore: true,
  maxTokensField: 'max_tokens',
})

// Exact compat subset accepted by DSH's @deepseek-ai/dsh-llm-pi-ai openai-completions schema.
// In pi-ai, `supportsStore: true` sends `store: false` on OpenAI-compatible requests and
// `requiresReasoningContentOnAssistantMessages: true` replays reasoning_content on tool-call turns.
export const DSH_COMPAT = Object.freeze({
  supportsDeveloperRole: false,
  supportsStore: true,
  supportsReasoningEffort: true,
  supportsUsageInStreaming: true,
  thinkingFormat: 'openai',
  maxTokensField: 'max_tokens',
  requiresReasoningContentOnAssistantMessages: true,
})

const freezeModel = (spec) => Object.freeze({
  ...spec,
  input: Object.freeze([...spec.input]),
})

export const ALEX_MODELS = Object.freeze([
  freezeModel({
    id: 'alex',
    name: 'Alex Auto',
    role: 'general_auto',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-free',
    name: 'Alex Free',
    role: 'zero_cost_spare_capacity',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-eco',
    name: 'Alex Eco',
    role: 'fair_economics_default',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-fast',
    name: 'Alex Fast',
    role: 'fastest_single_stream',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-swarm',
    name: 'Alex Swarm',
    role: 'multi_agent_pool',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-voice',
    name: 'Alex Voice',
    role: 'realtime_voice_sub_100ms',
    contextWindow: 8192,
    maxTokens: 384,
    reasoning: false,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-vision',
    name: 'Alex Vision',
    role: 'native_multimodal',
    contextWindow: 65536,
    maxTokens: 16384,
    reasoning: true,
    supportsTools: true,
    input: ['text', 'image'],
  }),
  freezeModel({
    id: 'alex-cx',
    name: 'Alex CX',
    role: 'warm_conversational',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-code',
    name: 'Alex Code',
    role: 'coding_specialist',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-translate',
    name: 'Alex Translate',
    role: 'multilingual_pt_br_en',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
  }),
  freezeModel({
    id: 'alex-cyber-blue',
    name: 'Alex Cyber Blue',
    role: 'defensive_security_engineering',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
    storeDefault: false,
  }),
  freezeModel({
    id: 'alex-cyber-red',
    name: 'Alex Cyber Red',
    role: 'authorized_offensive_audit',
    contextWindow: 131072,
    maxTokens: 49152,
    reasoning: true,
    supportsTools: true,
    input: ['text'],
    storeDefault: false,
  }),
])

export const ALEX_MODEL_IDS = Object.freeze(ALEX_MODELS.map(model => model.id))

const MODEL_BY_ID = new Map(ALEX_MODELS.map(model => [model.id, model]))
const VALID_MODALITIES = new Set(['text', 'image'])

export function cloneAlexModel(model) {
  return {
    id: model.id,
    name: model.name,
    role: model.role,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
    supportsTools: model.supportsTools,
    input: [...model.input],
    ...(Object.hasOwn(model, 'storeDefault') ? { storeDefault: model.storeDefault } : {}),
  }
}

export function listAlexModels() {
  return ALEX_MODELS.map(cloneAlexModel)
}

export function getAlexModel(id) {
  if (typeof id !== 'string') return undefined
  const model = MODEL_BY_ID.get(id.trim())
  return model ? cloneAlexModel(model) : undefined
}

/**
 * Convert an Alex model entry into a DSH llm-pi-ai `PiAiModelProfile`.
 * Emits only schema-admitted keys so `PiAiConfig` and `assertServiceable()` pass strictly.
 */
export function toDshModelProfile(model) {
  const id = typeof model === 'string' ? model.trim() : typeof model?.id === 'string' ? model.id.trim() : ''
  if (id === '') {
    throw Object.assign(new Error('Every model needs a non-empty id'), { code: 'alex/invalid-model' })
  }
  const canonical = MODEL_BY_ID.get(id)
  const name = typeof model?.name === 'string' && model.name.trim() !== ''
    ? model.name.trim()
    : canonical?.name
  const contextWindow = Number.isInteger(model?.contextWindow) && model.contextWindow > 0
    ? model.contextWindow
    : canonical?.contextWindow
  const maxTokens = Number.isInteger(model?.maxTokens) && model.maxTokens > 0
    ? model.maxTokens
    : canonical?.maxTokens
  const rawInput = Array.isArray(model?.input) && model.input.length > 0
    ? model.input
    : Array.isArray(model?.inputModalities) && model.inputModalities.length > 0
      ? model.inputModalities
      : canonical?.input
  const input = Array.isArray(rawInput)
    ? [...new Set(rawInput.filter(item => typeof item === 'string' && VALID_MODALITIES.has(item)))]
    : []

  let reasoningEfforts
  if (model?.reasoningEfforts === false) {
    reasoningEfforts = false
  } else if (model?.reasoningEfforts && typeof model.reasoningEfforts === 'object' && !Array.isArray(model.reasoningEfforts)) {
    reasoningEfforts = { ...model.reasoningEfforts }
  } else if (typeof model?.reasoning === 'boolean') {
    reasoningEfforts = model.reasoning ? { ...REASONING_EFFORT_MAP } : false
  } else if (canonical) {
    reasoningEfforts = canonical.reasoning ? { ...REASONING_EFFORT_MAP } : false
  }

  const profile = {
    id,
    ...(name ? { name } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(input.length > 0 ? { input } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
  if (model?.compat && typeof model.compat === 'object' && !Array.isArray(model.compat)) {
    profile.compat = { ...model.compat }
  }
  return profile
}
