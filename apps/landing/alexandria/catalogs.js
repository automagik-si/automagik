import { DEFAULT_ECONOMICS } from './gpu-economics.js'

export const licenseLabels = new Map([
  ['apache-2.0', 'Apache-2.0'],
  ['mit', 'MIT'],
  ['bsd-2-clause', 'BSD-2-Clause'],
])

export const stageLabels = new Map([
  ['live_verified', 'Live verified'],
  ['live_tuning', 'Live tuning'],
  ['live_deployed', 'Live deployed'],
  ['catalog_seed', 'Catalog seed'],
  ['specialist_target', 'Specialist target'],
])

export const accessLabels = new Map([
  ['public', 'Public access'],
  ['open_commons', 'Open Commons'],
  ['verified_accounts_only', 'Verified accounts only'],
])

const carbonProposal = 'proposal_until_first_public_receipt'

export function safeHref(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

function huggingFaceLink(value) {
  const href = safeHref(value)
  return Boolean(href && new URL(href).origin === 'https://huggingface.co')
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.trim().length > 0
const nonnegative = value => Number.isFinite(value) && value >= 0
const positive = value => Number.isFinite(value) && value > 0
const fraction = value => nonnegative(value) && value <= 1
const unique = values => new Set(values).size === values.length

export function isModelCatalog(feed) {
  if (!record(feed) || feed.schema_version !== '1.0'
    || !text(feed.updated_at) || !text(feed.price_version) || !fraction(feed.effective_tax_rate)
    || !text(feed.open_intelligence_pledge) || feed.carbon_credits_status !== carbonProposal
    || !Array.isArray(feed.lanes) || !feed.lanes.every(tier => record(tier) && text(tier.id) && text(tier.label))
    || !Array.isArray(feed.cards) || !feed.cards.length || feed.total_public_models !== feed.cards.length) return false

  const tiers = new Set(feed.lanes.map(tier => tier.id))
  return tiers.size === feed.lanes.length && feed.cards.every(card => {
    if (!record(card) || !text(card.model_id) || !/^alex(?:-[a-z0-9]+)*$/.test(card.model_id)
      || !accessLabels.has(card.access) || !text(card.display_name) || !tiers.has(card.lane) || !stageLabels.has(card.stage)) return false

    const { current_open_choice: choice, economics, evolution, live_receipt: receipt, links } = card
    return record(choice) && text(choice.repo) && huggingFaceLink(choice.huggingface_url)
      && licenseLabels.has(choice.license)
      && record(choice.origin) && text(choice.origin.label) && text(choice.origin.future_own_weights_commitment)
      && record(economics) && text(economics.billing_mode) && economics.carbon_status === carbonProposal
      && ['input_usd_per_1m', 'output_usd_per_1m', 'wh_per_1m_out', 'carbon_2x_usd_per_1m_out']
        .every(key => nonnegative(economics[key]))
      && record(evolution) && text(evolution.promotion_rule) && Array.isArray(evolution.challengers)
      && evolution.challengers.every(item => record(item) && text(item.name)
        && (item.note == null || typeof item.note === 'string') && (item.license == null || licenseLabels.has(item.license))
        && (item.huggingface_url == null || huggingFaceLink(item.huggingface_url)))
      && (receipt == null || (record(receipt) && text(receipt.verdict)
        && ['prompts_passed', 'prompts_total', 'median_decode_tps', 'p95_ttft_ms']
        .every(key => nonnegative(receipt[key])) && receipt.prompts_passed <= receipt.prompts_total))
      && record(links) && huggingFaceLink(links.huggingface_weights)
      && Boolean(safeHref(links.self_host_recipes)) && Boolean(safeHref(links.catalog_json))
  }) && unique(feed.cards.map(card => card.model_id))
}

function decodePoints(points) {
  return record(points) && Object.keys(points).length > 0
    && Object.entries(points).every(([slot, tps]) => /^[1-9]\d*$/.test(slot) && positive(tps))
}

export function isGPUCatalog(feed) {
  if (!record(feed) || feed.schema_version !== '1.1' || !text(feed.model) || !text(feed.updated_at)
    || !record(feed.defaults) || !Object.keys(DEFAULT_ECONOMICS).every(key => nonnegative(feed.defaults[key]))
    || !positive(feed.defaults.horizon_months) || !positive(feed.defaults.power_overhead)
    || !positive(feed.defaults.min_stream_tps) || !fraction(feed.defaults.residual_pct)
    || !fraction(feed.defaults.local_cache_miss_rate)
    || !record(feed.gpus) || !Array.isArray(feed.entries) || !feed.entries.length) return false

  return Object.values(feed.gpus).every(gpu => record(gpu) && text(gpu.name) && positive(gpu.vram_gib_total)
    && ['config_price_usd', 'host_rig_price_usd', 'rent_usd_per_hr'].every(key => nonnegative(gpu[key]))
    && (gpu.rent_sku_match == null || text(gpu.rent_sku_match))
    && (gpu.rent_floor_usd_per_hr == null || nonnegative(gpu.rent_floor_usd_per_hr)))
    && feed.entries.every(entry => {
      if (!record(entry) || !text(entry.recipe_id) || !text(entry.gpu) || !Object.hasOwn(feed.gpus, entry.gpu)
        || !text(entry.engine) || !text(entry.weights_quant) || (entry.kv_quant != null && !text(entry.kv_quant))) return false
      const { fit, measured, bench } = entry
      return record(fit) && positive(fit.context_tokens_per_slot) && typeof fit.vision === 'boolean'
        && Number.isInteger(fit.parallel_slots) && fit.parallel_slots > 0 && fit.parallel_slots <= 4096
        && record(measured) && positive(measured.prefill_tps) && decodePoints(measured.decode_tps)
        && (measured.per_stream_decode_tps == null || decodePoints(measured.per_stream_decode_tps))
        && (measured.power_scope == null || ['wall', 'gpu'].includes(measured.power_scope))
        && record(measured.wall_watts) && ['idle', 'solo', 'saturated'].every(key => nonnegative(measured.wall_watts[key]))
        && (bench == null || (record(bench) && nonnegative(bench.wall_s)))
    }) && unique(feed.entries.map(entry => entry.recipe_id))
}

export function isRecipeCatalog(feed) {
  return record(feed) && feed.schema_version === '1.0' && Array.isArray(feed.recipes) && feed.recipes.length > 0
    && feed.recipes.every(recipe => record(recipe) && text(recipe.id) && text(recipe.agent_prompt)
      && (recipe.deploy_cmd == null || text(recipe.deploy_cmd)))
    && unique(feed.recipes.map(recipe => recipe.id))
}

const rawBase = 'https://raw.githubusercontent.com/automagik-si/alexandria/main/'
const feeds = [
  ['model-cards.json', 'web/model-cards/model-cards.json', isModelCatalog],
  ['gpu-economics.json', 'gpu-economics.json', isGPUCatalog],
  ['recipes.json', 'recipes.json', isRecipeCatalog],
]

export async function loadCatalogs(fresh = false) {
  const signal = AbortSignal.timeout(8000)
  const [models, economics, recipes] = await Promise.all(feeds.map(async ([file, remote, valid]) => {
    const url = fresh ? rawBase + remote : new URL(`./data/${file}`, import.meta.url)
    const response = await fetch(url, { signal, credentials: 'omit', redirect: 'error', cache: fresh ? 'no-cache' : 'default' })
    if (!response.ok) throw new Error(`Could not load ${file}`)
    const data = await response.json()
    if (!valid(data)) throw new Error(`Unexpected catalog format for ${file}`)
    return data
  }))

  const recipesById = new Map(recipes.recipes.map(recipe => [recipe.id, recipe]))
  if (economics.entries.some(entry => !recipesById.has(entry.recipe_id))) {
    throw new Error('Some measured configurations are missing self-host recipes')
  }
  return { models, economics, recipesById }
}
