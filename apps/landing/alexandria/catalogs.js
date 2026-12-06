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

export const isLiveVerified = card => card.stage === 'live_verified' && card.live_receipt?.verdict === 'PASS'

export function accessBreakdown(feed) {
  const total = feed.cards.length
  const restricted = feed.cards.filter(card => card.access === 'verified_accounts_only').length
  return `${total} (${total - restricted} open access, ${restricted} verified accounts)`
}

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
        .every(key => nonnegative(receipt[key])) && positive(receipt.prompts_total)
        && receipt.prompts_passed <= receipt.prompts_total))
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
    || !record(feed.defaults)
    || !Object.entries(DEFAULT_ECONOMICS).every(([key, def]) => typeof def === 'number'
      ? nonnegative(feed.defaults[key])
      : (feed.defaults[key] == null || text(feed.defaults[key])))
    || !positive(feed.defaults.horizon_months) || !positive(feed.defaults.power_overhead)
    || !positive(feed.defaults.min_stream_tps) || !fraction(feed.defaults.residual_pct)
    || !fraction(feed.defaults.local_cache_miss_rate)
    || !record(feed.gpus) || !Array.isArray(feed.entries) || !feed.entries.length) return false

  if (feed.defaults.reference_gpu != null && !Object.hasOwn(feed.gpus, feed.defaults.reference_gpu)) return false

  return Object.values(feed.gpus).every(gpu => record(gpu) && text(gpu.name) && positive(gpu.vram_gib_total)
    && ['config_price_usd', 'host_rig_price_usd', 'rent_usd_per_hr'].every(key => nonnegative(gpu[key]))
    && (gpu.rig_class == null || text(gpu.rig_class))
    && (gpu.is_reference_gpu == null || typeof gpu.is_reference_gpu === 'boolean')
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

const REFERENCE_GPU_ID = DEFAULT_ECONOMICS.reference_gpu
export const STANDARD_GPU_IDS = Object.freeze([REFERENCE_GPU_ID, 'rtx-pro-5000-48gb', 'rtx-pro-6000-maxq-96gb'])

export function standardGPUIds(feed) {
  const byRigClass = Object.entries(feed.gpus)
    .filter(([, gpu]) => gpu.rig_class === 'standard_single_gpu')
    .map(([id]) => id)
  return byRigClass.length ? byRigClass : STANDARD_GPU_IDS.filter(id => Object.hasOwn(feed.gpus, id))
}

export function referenceGPUId(feed) {
  if (text(feed.defaults?.reference_gpu) && Object.hasOwn(feed.gpus, feed.defaults.reference_gpu)) {
    return feed.defaults.reference_gpu
  }
  const flagged = Object.entries(feed.gpus).find(([, gpu]) => gpu.is_reference_gpu === true)?.[0]
  return flagged ?? REFERENCE_GPU_ID
}

export function gpuCatalogForComparison(feed, includeNiche = false) {
  if (includeNiche) return feed
  const ids = standardGPUIds(feed)
  const allowed = new Set(ids)
  return {
    ...feed,
    gpus: Object.fromEntries(ids.map(id => [id, feed.gpus[id]])),
    entries: feed.entries.filter(entry => allowed.has(entry.gpu)),
  }
}

export function referenceGPU(feed) {
  const id = referenceGPUId(feed)
  const entries = feed.entries.filter(entry => entry.gpu === id)
  const solo = engine => entries.find(entry => entry.engine === engine)?.measured.decode_tps['1']
  const gpu = feed.gpus[id]
  const strata = solo('Strata')
  const sglang = solo('SGLang')
  if (!gpu || !positive(strata) || !positive(sglang)) throw new Error('Missing reference GPU measurements')
  return { id, gpu, strata, sglang }
}

export const scoreComponents = Object.freeze([
  ['gate', 'Gate'], ['perf', 'Performance'], ['orch', 'Orchestration'],
  ['human', 'Human'], ['craft', 'Craft'], ['turing', 'Turing'],
])

export function isEngineRanking(feed) {
  if (!record(feed) || feed.schema_version !== '1.1' || feed.suite !== 'realism-mark-v2.0'
    || !Number.isFinite(Date.parse(feed.updated_at_utc)) || !safeHref(feed.source_leaderboard_url)
    || !Array.isArray(feed.ranked_full_runs) || !feed.ranked_full_runs.length
    || feed.full_runs_count !== feed.ranked_full_runs.length
    || !Array.isArray(feed.in_progress_partial_runs)
    || feed.partial_runs_count !== feed.in_progress_partial_runs.length) return false

  return feed.ranked_full_runs.every((run, index, runs) => record(run) && run.rank === index + 1
    && ['model', 'engine', 'engine_version', 'gpu', 'weights_quant', 'kv_quant'].every(key => text(run[key]))
    && run.full_suite === true && run.scenes_total === 5 && run.scenes_completed === run.scenes_total
    && Number.isInteger(run.scenes_passed) && run.scenes_passed >= 0 && run.scenes_passed <= run.scenes_total
    && nonnegative(run.score) && run.score <= 10_000 && (index === 0 || run.score <= runs[index - 1].score)
    && record(run.score_breakdown) && scoreComponents.every(([key]) => nonnegative(run.score_breakdown[key]))
    && ['peak_decode_tps', 'wh_per_1m_out', 'score_per_wh_1m'].every(key => run[key] === null || nonnegative(run[key])))
    && feed.in_progress_partial_runs.every(run => record(run) && run.full_suite === false
      && run.scenes_total === 5 && Number.isInteger(run.scenes_completed)
      && run.scenes_completed >= 0 && run.scenes_completed < run.scenes_total)
}

export const ALEX_BENCH_PILLARS = Object.freeze(['realism_mark', 'unfold_bench', 'artificial_analysis'])

export const isVerifiedPillarStatus = status => status === 'live_verified'

export function alexBenchPillarSummary(entry) {
  const verifiedIds = ALEX_BENCH_PILLARS.filter(key => isVerifiedPillarStatus(entry?.pillars?.[key]?.status))
  const pendingIds = ALEX_BENCH_PILLARS.filter(key => !isVerifiedPillarStatus(entry?.pillars?.[key]?.status))
  const verifiedCount = verifiedIds.length
  const total = ALEX_BENCH_PILLARS.length
  return {
    verifiedIds,
    pendingIds,
    verifiedCount,
    total,
    complete: verifiedCount === total,
    label: `${verifiedCount}/${total}`,
  }
}

export function isAlexBench(feed) {
  if (!record(feed) || feed.schema_version !== '1.0' || feed.name !== 'Alex-Bench'
    || !Number.isFinite(Date.parse(feed.updated_at_utc)) || !safeHref(feed.canonical_repo)
    || !text(feed.reference_gpu_default) || !text(feed.description)) return false
  const { reference_benchmark_policy: refPolicy, composite_policy: policy, pillars, models, in_progress_experiments: experiments } = feed
  if (!record(refPolicy) || !text(refPolicy.reference_gpu) || !text(refPolicy.reference_gpu_name)
    || !text(refPolicy.rationale) || typeof refPolicy.heterogeneous_production_fleet !== 'boolean') return false
  if (!record(policy) || policy.total_pillars !== 3 || !Array.isArray(policy.pillar_ids)
    || policy.pillar_ids.length !== 3 || !text(policy.formula) || !text(policy.strict_completeness_rule)) return false
  if (!record(pillars) || !Array.isArray(models) || !models.length || !Array.isArray(experiments)) return false

  const { realism_mark: realism, unfold_bench: unfold, artificial_analysis: aa } = pillars
  if (![realism, unfold, aa].every(pillar => record(pillar) && text(pillar.id) && text(pillar.title)
    && text(pillar.status) && safeHref(pillar.url) && text(pillar.what_it_measures))) return false
  if (!safeHref(realism.repo) || !Number.isInteger(realism.full_5_of_5_runs) || realism.full_5_of_5_runs < 0
    || !Number.isInteger(realism.in_progress_arms) || realism.in_progress_arms < 0) return false
  if (!safeHref(unfold.repo) || !text(unfold.license) || !record(unfold.upstream_summary)) return false

  const summary = unfold.upstream_summary
  if (!text(summary.status) || !text(summary.bench_version)
    || (summary.built_utc != null && (!text(summary.built_utc) || !Number.isFinite(Date.parse(summary.built_utc))))
    || !nonnegative(summary.progress_index_pct) || !nonnegative(summary.held_out_pct)
    || !Number.isInteger(summary.skills_total) || summary.skills_total <= 0
    || !Number.isInteger(summary.memory_decide_runs_total) || summary.memory_decide_runs_total < 0
    || !Array.isArray(summary.memory_decide_passing_local)
    || !summary.memory_decide_passing_local.every(item => record(item) && text(item.model) && text(item.quant)
      && text(item.license) && Number.isInteger(item.decisions_ok) && Number.isInteger(item.of)
      && item.decisions_ok >= 0 && item.of > 0 && item.decisions_ok <= item.of && positive(item.p95_ms))
    || !Number.isInteger(summary.voice_expression_cases) || summary.voice_expression_cases < 0
    || !record(summary.voice_expression_top_local) || !text(summary.voice_expression_top_local.model)
    || !nonnegative(summary.voice_expression_top_local.expression_score)
    || !record(summary.voice_expression_top_cloud) || !text(summary.voice_expression_top_cloud.model)
    || !nonnegative(summary.voice_expression_top_cloud.expression_score)
    || !Array.isArray(summary.alex_submissions)) return false

  if (!text(aa.note)) return false

  return models.every(entry => {
    if (!record(entry) || !text(entry.model) || !Array.isArray(entry.alex_roles) || !entry.alex_roles.length
      || !licenseLabels.has(entry.license) || !text(entry.pillars_complete) || !record(entry.pillars)) return false
    if (!ALEX_BENCH_PILLARS.every(key => record(entry.pillars[key]) && text(entry.pillars[key].status))) return false
    const { complete, label } = alexBenchPillarSummary(entry)
    if (entry.pillars_complete !== label) return false
    if (!complete && (entry.alex_bench_sum_300 !== null || entry.alex_bench_mean_100 !== null)) return false
    if (complete && (!nonnegative(entry.alex_bench_sum_300) || entry.alex_bench_sum_300 > 300
      || !nonnegative(entry.alex_bench_mean_100) || entry.alex_bench_mean_100 > 100)) return false
    return entry.pillars.realism_mark.reference_5090_stack == null || (
      record(entry.pillars.realism_mark.reference_5090_stack)
      && ['recipe_id', 'engine', 'weights_quant', 'kv_quant', 'gpu'].every(key => text(entry.pillars.realism_mark.reference_5090_stack[key]))
      && Number.isInteger(entry.pillars.realism_mark.reference_5090_stack.scenes_passed)
      && Number.isInteger(entry.pillars.realism_mark.reference_5090_stack.scenes_total)
      && nonnegative(entry.pillars.realism_mark.reference_5090_stack.composite_score)
      && nonnegative(entry.pillars.realism_mark.reference_5090_stack.opus_rubric_0_100)
    )
  })
}

function isOpenBooks(feed) {
  if (!record(feed) || feed.schema_version !== '1.0' || feed.initiative !== 'Alexandria') return false
  const { fair_economics: fair, sustainability_ledger: ledger, commons_datasets: commons, manifesto } = feed
  if (![fair, ledger, commons, manifesto].every(record)) return false
  const { fair_margin_split: reserve, efficiency_gain_rule: efficiency, tax_policy: tax, carbon_credits: carbon } = fair
  return [reserve, efficiency, tax, carbon].every(record)
    && [fair.fair_margin_rate, fair.cache_read_input_discount_ratio, reserve.infrastructure_reserve_rate,
      reserve.commons_training_and_free_energy_rate, efficiency.user_price_cut_share_before_reserve_full,
      efficiency.reserve_share_before_reserve_full, efficiency.user_price_cut_share_when_reserve_full,
      tax.default_tax_rate].every(fraction)
    && positive(reserve.reserve_cap_months_runway) && text(tax.formula) && positive(carbon.retirement_multiplier)
    && typeof carbon.enabled === 'boolean' && nonnegative(ledger.retired_tonnes_verified)
    && (ledger.first_public_retirement_receipt_url === null || Boolean(safeHref(ledger.first_public_retirement_receipt_url)))
    && typeof ledger.zero_crypto_tokens === 'boolean' && text(commons.status) && text(commons.note)
    && text(manifesto.draft) && /^[a-f0-9]{64}$/.test(manifesto.sha256) && Boolean(safeHref(manifesto.url))
}

const rawBase = 'https://raw.githubusercontent.com/automagik-si/alexandria/main/'
async function loadJSON(file, valid, remotePath) {
  const url = remotePath ? rawBase + remotePath : new URL(file, import.meta.url)
  const response = await fetch(url, {
    signal: AbortSignal.timeout(8000), credentials: 'omit', redirect: 'error', cache: remotePath ? 'no-cache' : 'default',
  })
  if (!response.ok) throw new Error(`Could not load ${file}`)
  const data = await response.json()
  if (!valid(data)) throw new Error(`Unexpected catalog format for ${file}`)
  return data
}

export const loadModelCatalog = (fresh = false) => loadJSON('./data/model-cards.json', isModelCatalog,
  fresh ? 'web/model-cards/model-cards.json' : null)
export const loadEngineRanking = (fresh = false) => loadJSON('./data/engine-quality-ranking.json', isEngineRanking,
  fresh ? 'intelligence-score/engine-quality-ranking.json' : null)
export const loadAlexBench = (fresh = false) => loadJSON('./data/alex-bench.json', isAlexBench,
  fresh ? 'intelligence-score/alex-bench.json' : null)
export const loadOpenBooks = () => loadJSON('./open.json', isOpenBooks)
export const loadGPUEconomics = () => loadJSON('./data/gpu-economics.json', isGPUCatalog)

export async function loadCalculatorCatalogs() {
  const [economics, recipes] = await Promise.all([
    loadGPUEconomics(),
    loadJSON('./data/recipes.json', isRecipeCatalog),
  ])

  const recipesById = new Map(recipes.recipes.map(recipe => [recipe.id, recipe]))
  if (economics.entries.some(entry => !recipesById.has(entry.recipe_id))) {
    throw new Error('Some measured configurations are missing self-host recipes')
  }
  return { economics, recipesById }
}
