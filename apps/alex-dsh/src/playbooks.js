// Alex Cyber security playbooks catalog and safe, injection-free launch spec builders.
import { readFileSync } from 'node:fs'
import { ALEX_MODEL_IDS, DEFAULT_BASE_URL } from './models.js'

export const SUPPORTED_LANGS = Object.freeze(['en', 'pt-BR'])
export const SUPPORTED_HARNESSES = Object.freeze(['automagik', 'dsh', 'omp', 'claude'])

const HARNESS_SET = new Set(SUPPORTED_HARNESSES)
const MODEL_SET = new Set(ALEX_MODEL_IDS)
const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]+$/

const RAW_CATALOG = Object.freeze(
  JSON.parse(readFileSync(new URL('../data/alex-cyber-playbooks.json', import.meta.url), 'utf8')),
)

const PLAYBOOK_BY_ID = new Map(RAW_CATALOG.playbooks.map(entry => [entry.id, entry]))
const HARNESS_BY_ID = new Map(RAW_CATALOG.harnesses.map(entry => [entry.id, entry]))

function makeError(code, message) {
  return Object.assign(new Error(message), { code })
}

export function normalizeLang(lang = 'en') {
  if (typeof lang !== 'string') return 'en'
  const lower = lang.trim().toLowerCase()
  if (lower === 'pt-br' || lower === 'pt') return 'pt-BR'
  return 'en'
}

function pickLocalized(map, lang) {
  if (typeof map === 'string') return map
  if (!map || typeof map !== 'object') return ''
  return map[lang] ?? map.en ?? ''
}

function assertSafeToken(value, label) {
  if (typeof value !== 'string' || !SAFE_TOKEN_RE.test(value)) {
    throw makeError('alex/invalid-playbook-arg', `Unsafe ${label} value`)
  }
  return value
}

function buildDeeplink(playbookId, model) {
  const url = new URL('https://automagik.si/app/new')
  url.searchParams.set('provider', 'alex')
  url.searchParams.set('model', model)
  url.searchParams.set('playbook', playbookId)
  return url.toString()
}

function buildTarget(playbook, harnessId, selectedModel) {
  const harnessMeta = HARNESS_BY_ID.get(harnessId)
  const safeId = assertSafeToken(playbook.id, 'playbookId')
  const safeHarness = assertSafeToken(harnessId, 'harness')
  const safeModel = assertSafeToken(selectedModel, 'model')

  const argv = ['alex', 'cyber', 'run', safeId, '-H', safeHarness]
  if (safeModel !== playbook.recommended_model) {
    argv.push('--model', safeModel)
  }
  const command = argv.join(' ')

  return {
    id: safeHarness,
    label: harnessMeta?.label ?? safeHarness,
    argv,
    command,
    ...(safeHarness === 'automagik' ? { deeplink: buildDeeplink(safeId, safeModel) } : {}),
  }
}

/**
 * Return the 6 Alex Cyber playbooks localized for `en` or `pt-BR`, with `"store": false`
 * and structured launch targets for `automagik`, `dsh`, `omp`, and `claude`.
 */
export function listCyberPlaybooks({ lang = 'en' } = {}) {
  const locale = normalizeLang(lang)
  return RAW_CATALOG.playbooks.map((entry) => {
    const model = entry.recommended_model
    const targets = Object.fromEntries(
      SUPPORTED_HARNESSES.map(harnessId => [harnessId, buildTarget(entry, harnessId, model)]),
    )
    return {
      id: entry.id,
      icon: entry.icon,
      title: pickLocalized(entry.title, locale),
      summary: pickLocalized(entry.summary, locale),
      prompt: entry.prompt,
      model,
      recommendedModel: entry.recommended_model,
      alternateModel: entry.alternate_model,
      store: RAW_CATALOG.gateway?.store_default === false ? false : false,
      targets,
    }
  })
}

export function getCyberPlaybook(playbookId, { lang = 'en' } = {}) {
  if (typeof playbookId !== 'string') return undefined
  const entry = PLAYBOOK_BY_ID.get(playbookId.trim())
  if (!entry) return undefined
  const locale = normalizeLang(lang)
  const model = entry.recommended_model
  const targets = Object.fromEntries(
    SUPPORTED_HARNESSES.map(harnessId => [harnessId, buildTarget(entry, harnessId, model)]),
  )
  return {
    id: entry.id,
    icon: entry.icon,
    title: pickLocalized(entry.title, locale),
    summary: pickLocalized(entry.summary, locale),
    prompt: entry.prompt,
    model,
    recommendedModel: entry.recommended_model,
    alternateModel: entry.alternate_model,
    store: false,
    targets,
  }
}

/**
 * Build a safe, injection-free launch specification (`argv`, `command`, `prompt`, optional `deeplink`)
 * for a known Alex Cyber playbook and target harness (`automagik`, `dsh`, `omp`, `claude`).
 */
export function buildLaunchSpec(playbookId, { harness = 'automagik', lang = 'en', model } = {}) {
  if (typeof playbookId !== 'string' || !PLAYBOOK_BY_ID.has(playbookId)) {
    throw makeError('alex/unknown-playbook', 'Unknown Alex Cyber playbook id')
  }
  if (typeof harness !== 'string' || !HARNESS_SET.has(harness)) {
    throw makeError('alex/unknown-harness', `Unsupported harness; expected one of ${SUPPORTED_HARNESSES.join(', ')}`)
  }
  const entry = PLAYBOOK_BY_ID.get(playbookId)
  const selectedModel = model === undefined ? entry.recommended_model : model
  if (typeof selectedModel !== 'string' || !MODEL_SET.has(selectedModel)) {
    throw makeError('alex/unknown-model', 'Unknown Alex model id')
  }

  const locale = normalizeLang(lang)
  const target = buildTarget(entry, harness, selectedModel)

  return {
    playbookId: entry.id,
    harness,
    label: target.label,
    model: selectedModel,
    store: false,
    title: pickLocalized(entry.title, locale),
    summary: pickLocalized(entry.summary, locale),
    prompt: entry.prompt,
    argv: [...target.argv],
    command: target.command,
    ...(target.deeplink ? { deeplink: target.deeplink } : {}),
  }
}

/**
 * Return cURL, Python, and JavaScript quickstart snippets (`"store": false`).
 */
export function getApiSnippets({ model = 'alex-cyber-blue', baseURL = DEFAULT_BASE_URL } = {}) {
  if (typeof model !== 'string' || !MODEL_SET.has(model)) {
    throw makeError('alex/unknown-model', 'Unknown Alex model id')
  }
  const normalizedBase = typeof baseURL === 'string' ? baseURL.trim().replace(/\/+$/, '') : DEFAULT_BASE_URL
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._/-]*)?$/.test(normalizedBase)
    && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[A-Za-z0-9._/-]*)?$/.test(normalizedBase)) {
    throw makeError('alex/invalid-base-url', 'Base URL must be a valid https URL')
  }

  if (model === 'alex-cyber-blue' && normalizedBase === DEFAULT_BASE_URL) {
    return {
      curl: RAW_CATALOG.api_quickstart.snippets.curl,
      python: RAW_CATALOG.api_quickstart.snippets.python,
      javascript: RAW_CATALOG.api_quickstart.snippets.javascript,
    }
  }

  const prompt = 'Suggest regression tests for a patch that rejects expired session tokens and enforces tenant isolation.'
  return {
    curl: [
      `curl ${normalizedBase}/chat/completions \\`,
      '  -H "Authorization: Bearer $AUTOMAGIK_LLM_API_KEY" \\',
      '  -H "Content-Type: application/json" \\',
      "  -d '{",
      `    "model": "${model}",`,
      '    "messages": [',
      '      {',
      '        "role": "user",',
      `        "content": "${prompt}"`,
      '      }',
      '    ],',
      '    "store": false',
      "  }'",
    ].join('\n'),
    python: [
      'import os',
      'from openai import OpenAI',
      '',
      'client = OpenAI(',
      `    base_url="${normalizedBase}",`,
      '    api_key=os.environ["AUTOMAGIK_LLM_API_KEY"],',
      ')',
      '',
      'resp = client.chat.completions.create(',
      `    model="${model}",`,
      '    messages=[',
      '        {',
      '            "role": "user",',
      `            "content": "${prompt}",`,
      '        }',
      '    ],',
      '    extra_body={"store": False},',
      ')',
      'print(resp.choices[0].message.content)',
    ].join('\n'),
    javascript: [
      'import OpenAI from "openai";',
      '',
      'const client = new OpenAI({',
      `  baseURL: "${normalizedBase}",`,
      '  apiKey: process.env.AUTOMAGIK_LLM_API_KEY,',
      '});',
      '',
      'const resp = await client.chat.completions.create({',
      `  model: "${model}",`,
      '  messages: [',
      '    {',
      '      role: "user",',
      `      content: "${prompt}",`,
      '    },',
      '  ],',
      '  store: false,',
      '});',
      'console.log(resp.choices[0].message.content);',
    ].join('\n'),
  }
}

/**
 * Return the full localized Alex Cyber catalog (gateway, onboarding steps, API quickstart, playbooks).
 */
export function getCyberCatalog({ lang = 'en' } = {}) {
  const locale = normalizeLang(lang)
  return {
    schemaVersion: RAW_CATALOG.schema_version,
    gateway: {
      baseUrl: RAW_CATALOG.gateway.base_url,
      endpoint: RAW_CATALOG.gateway.endpoint,
      identityIssuer: RAW_CATALOG.gateway.identity_issuer,
      defaultModel: RAW_CATALOG.gateway.default_model,
      redModel: RAW_CATALOG.gateway.red_model,
      storeDefault: false,
      requiresReasoningContentForToolCalls: RAW_CATALOG.gateway.requires_reasoning_content_for_tool_calls === true,
    },
    onboarding: {
      title: pickLocalized(RAW_CATALOG.onboarding.title, locale),
      subtitle: pickLocalized(RAW_CATALOG.onboarding.subtitle, locale),
      steps: RAW_CATALOG.onboarding.steps.map(step => ({
        id: step.id,
        order: step.order,
        title: pickLocalized(step.title, locale),
        description: pickLocalized(step.description, locale),
        statusLabels: {
          done: pickLocalized(step.status_labels.done, locale),
          pending: pickLocalized(step.status_labels.pending, locale),
        },
      })),
    },
    apiQuickstart: {
      title: pickLocalized(RAW_CATALOG.api_quickstart.title, locale),
      checklist: RAW_CATALOG.api_quickstart.checklist.map(item => pickLocalized(item, locale)),
      snippets: getApiSnippets(),
    },
    playbooks: listCyberPlaybooks({ lang: locale }),
  }
}
