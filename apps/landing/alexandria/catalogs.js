import { DEFAULT_ECONOMICS } from './gpu-economics.js?v=81231219'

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

function isCreatorModelCardReference(ref) {
  if (!record(ref) || !text(ref.creator) || !text(ref.model_repo)
    || !huggingFaceLink(ref.source_url) || !text(ref.audited_date)
    || (ref.source_chart_url != null && !safeHref(ref.source_chart_url))
    || !record(ref.benchmarks)) return false
  const entries = Object.entries(ref.benchmarks)
  return entries.length > 0 && entries.every(([name, item]) => text(name) && record(item)
    && nonnegative(item.score) && text(item.category)
    && ['pct', 'elo'].includes(item.unit)
    && (item.unit !== 'pct' || item.score <= 100)
    && (item.cited_source == null || text(item.cited_source))
    && (item.direct_open_aa_mirror_match == null || text(item.direct_open_aa_mirror_match)))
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
      && (card.creator_model_card_reference == null || isCreatorModelCardReference(card.creator_model_card_reference))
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

const EXCLUDED_JUDGES = Object.freeze(['claude', 'opus'])

function mergeExcludedJudges(excluded = []) {
  const merged = new Set(EXCLUDED_JUDGES)
  for (const term of excluded) {
    if (text(term)) merged.add(term.trim().toLowerCase())
  }
  return [...merged]
}

function hasExcludedJudge(judge, excluded = EXCLUDED_JUDGES) {
  if (!text(judge)) return false
  const lower = judge.toLowerCase()
  return mergeExcludedJudges(excluded).some(term => lower.includes(term))
}

function isCleanBaselinePolicy(policy) {
  if (!record(policy)
    || !text(policy.min_run_timestamp)
    || !text(policy.min_run_utc) || !Number.isFinite(Date.parse(policy.min_run_utc))
    || !Array.isArray(policy.excluded_judges) || !policy.excluded_judges.length
    || !policy.excluded_judges.every(text)
    || !text(policy.canonical_judge)
    || !text(policy.reason)) return false
  const excluded = mergeExcludedJudges(policy.excluded_judges)
  return !hasExcludedJudge(policy.canonical_judge, excluded)
}

function isRankingScene(scene, excluded) {
  return record(scene)
    && text(scene.id) && text(scene.label)
    && typeof scene.completed === 'boolean' && typeof scene.passed === 'boolean'
    && (!scene.passed || scene.completed)
    && nonnegative(scene.score)
    && (scene.judge_score === null || (nonnegative(scene.judge_score) && scene.judge_score <= 100))
    && (scene.judge_model === null || (text(scene.judge_model) && !hasExcludedJudge(scene.judge_model, excluded)))
    && (scene.failure_reason === null || text(scene.failure_reason))
}

function isRankingRun(run, { full, index, runs, excluded }) {
  if (!record(run)) return false
  if (full && (run.rank !== index + 1 || (index > 0 && run.score > runs[index - 1].score))) return false
  if (!['model', 'recipe_id', 'engine', 'gpu', 'weights_quant', 'kv_quant', 'judge_model']
    .every(key => text(run[key]))) return false
  if (run.engine_version !== null && !text(run.engine_version)) return false
  if (hasExcludedJudge(run.judge_model, excluded) || run.opus_rubric_0_100 !== undefined) return false
  if (run.full_suite !== full || run.scenes_total !== 5 || !Number.isInteger(run.scenes_completed)) return false
  if (full ? run.scenes_completed !== run.scenes_total
    : (run.scenes_completed < 0 || run.scenes_completed >= run.scenes_total)) return false
  if (!Number.isInteger(run.scenes_passed) || run.scenes_passed < 0 || run.scenes_passed > run.scenes_completed) return false
  if (!nonnegative(run.score) || run.score > 10_000) return false
  const scoreRequired = run.scenes_completed > 0
  if (scoreRequired ? (!nonnegative(run.avg_judge_score) || run.avg_judge_score > 100)
    : (run.avg_judge_score !== null && (!nonnegative(run.avg_judge_score) || run.avg_judge_score > 100))) return false
  if (run.peak_scene_judge_score !== null && (!nonnegative(run.peak_scene_judge_score) || run.peak_scene_judge_score > 100)) return false
  if (run.avg_fps !== null && !nonnegative(run.avg_fps)) return false
  if (run.effective_tok_per_s !== null && !nonnegative(run.effective_tok_per_s)) return false
  if (!record(run.score_breakdown) || !scoreComponents.every(([key]) => nonnegative(run.score_breakdown[key]))) return false
  if (!['peak_decode_tps', 'wh_per_1m_out', 'score_per_wh_1m']
    .every(key => run[key] === null || nonnegative(run[key]))) return false
  if (!Array.isArray(run.scenes) || run.scenes.length !== run.scenes_total) return false
  if (!run.scenes.every(scene => isRankingScene(scene, excluded))) return false
  return run.scenes.filter(scene => scene.completed).length === run.scenes_completed
    && run.scenes.filter(scene => scene.passed).length === run.scenes_passed
}

export function isEngineRanking(feed) {
  if (!record(feed) || feed.schema_version !== '2.0' || feed.suite !== 'realism-mark-v2.0'
    || !Number.isFinite(Date.parse(feed.updated_at_utc)) || !safeHref(feed.source_leaderboard_url)
    || !isCleanBaselinePolicy(feed.clean_baseline_policy)
    || !Array.isArray(feed.ranked_full_runs)
    || feed.full_runs_count !== feed.ranked_full_runs.length
    || !Array.isArray(feed.in_progress_partial_runs)
    || feed.partial_runs_count !== feed.in_progress_partial_runs.length
    || feed.ranked_full_runs.length + feed.in_progress_partial_runs.length === 0) return false

  const excluded = mergeExcludedJudges(feed.clean_baseline_policy.excluded_judges)
  return feed.ranked_full_runs.every((run, index, runs) => isRankingRun(run, { full: true, index, runs, excluded }))
    && feed.in_progress_partial_runs.every((run, index, runs) => isRankingRun(run, { full: false, index, runs, excluded }))
}

export const ALEX_BENCH_PILLARS = Object.freeze(['realism_mark', 'unfold_bench', 'artificial_analysis'])

export const isVerifiedPillarStatus = status => status === 'live_verified'
const SELF_EVALUATED_AA = 'self_evaluated_unverified'
const isAaPillarStatus = status => isVerifiedPillarStatus(status) || status === SELF_EVALUATED_AA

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

function isAlexBenchStack(stack, full, excluded) {
  if (!record(stack)) return false
  if (!['recipe_id', 'engine', 'weights_quant', 'kv_quant', 'gpu', 'judge_model']
    .every(key => text(stack[key]))) return false
  if (hasExcludedJudge(stack.judge_model, excluded) || stack.opus_rubric_0_100 !== undefined) return false
  if (stack.scenes_total !== 5 || !Number.isInteger(stack.scenes_completed) || !Number.isInteger(stack.scenes_passed)) return false
  if (full ? stack.scenes_completed !== stack.scenes_total
    : (stack.scenes_completed < 0 || stack.scenes_completed >= stack.scenes_total)) return false
  if (stack.scenes_passed < 0 || stack.scenes_passed > stack.scenes_completed) return false
  if (!nonnegative(stack.composite_score) || stack.composite_score > 10_000) return false
  if (!nonnegative(stack.judge_rubric_0_100) || stack.judge_rubric_0_100 > 100) return false
  if (stack.peak_scene_rubric_0_100 != null && (!nonnegative(stack.peak_scene_rubric_0_100) || stack.peak_scene_rubric_0_100 > 100)) return false
  if (stack.avg_fps != null && !nonnegative(stack.avg_fps)) return false
  if (stack.effective_tok_per_s != null && !nonnegative(stack.effective_tok_per_s)) return false
  return ['peak_decode_tps', 'wh_per_1m_out', 'score_per_wh_1m']
    .every(key => stack[key] == null || nonnegative(stack[key]))
}

const SHA256_RE = /^[a-f0-9]{64}$/
export const FORBIDDEN_MAX_RE = /\(\s*max\s*\)|\bqwen4\s+max\b|-max\b/i
const FORBIDDEN_EFFORT_RE = /^\s*max\s*$/i
const FRONTIER_VERIFICATION_STATUSES = Object.freeze([
  'alexandria_verified',
  'external_aa_unverified_by_alexandria',
  SELF_EVALUATED_AA,
])

export const AA_SELF_EVAL_BADGE = 'Self-Eval (15% measured)'
export const AA_SELF_EVAL_DISCLOSURE = 'Self-evaluated & unverified. 15% measured: AA-Omniscience accuracy 18.933% → 19.67% (+0.074 points) and non-hallucination 79.564% → 78.84% (−0.036 points). 85% inherited at +0.0 from official solo Qwen4-35B-A3B (24.71): 40% public-runnable pending and 45% private. The +0.04 is an imputed point estimate with no paired uncertainty.'
export const LUNA_COMPARATOR_FOOTNOTE = 'GPT-6 Luna xhigh is our primary production-effort comparator (AA 23.00). Luna max scores 28.00 on the same AA index.'
export const DIRECT_GPU_COST_LABEL = 'Direct GPU cost (pre-margin)'
export const CUSTOMER_MARGIN_NOTE = 'Customer margin is undecided and excluded.'
const HEADLINE_COMPARISON_NUMERIC_KEYS = Object.freeze([
  'alex_aa_index',
  'comparator_aa_index',
  'intelligence_delta_pts',
  'alex_solo_peak_tok_s',
  'comparator_median_tok_s',
  'solo_speed_ratio',
  'alex_blended_usd_per_1m',
  'comparator_blended_usd_per_1m',
  'cost_savings_pct',
])

function isHeadlineComparison(entry) {
  return record(entry)
    && HEADLINE_COMPARISON_NUMERIC_KEYS.every(key => Number.isFinite(entry[key]))
    && nonnegative(entry.alex_aa_index) && entry.alex_aa_index <= 100
    && nonnegative(entry.comparator_aa_index) && entry.comparator_aa_index <= 100
    && positive(entry.alex_solo_peak_tok_s)
    && positive(entry.comparator_median_tok_s)
    && positive(entry.solo_speed_ratio)
    && nonnegative(entry.alex_blended_usd_per_1m)
    && nonnegative(entry.comparator_blended_usd_per_1m)
}

export function isFrontierLandscape(landscape) {
  if (!record(landscape) || !Array.isArray(landscape.models) || !landscape.models.length) return false
  if ((landscape.schema_version != null && !text(landscape.schema_version))
    || (landscape.suite != null && !text(landscape.suite))
    || (landscape.purpose != null && !text(landscape.purpose))) return false
  if (landscape.forbid_max_effort != null && landscape.forbid_max_effort !== true) return false
  if (landscape.headline_comparisons != null) {
    const hc = landscape.headline_comparisons
    if (!record(hc)) return false
    for (const key of ['vs_gpt_6_luna_xhigh', 'vs_gpt_6_luna_high']) {
      if (hc[key] != null && !isHeadlineComparison(hc[key])) return false
    }
  }
  return landscape.models.every(item => {
    if (!record(item) || !text(item.id) || !text(item.model) || !text(item.provider)
      || FORBIDDEN_MAX_RE.test(item.id) || FORBIDDEN_MAX_RE.test(item.model)
      || (item.effort != null && (!text(item.effort) || FORBIDDEN_EFFORT_RE.test(item.effort)))
      || typeof item.open_weights !== 'boolean'
      || !nonnegative(item.aa_intelligence_index_v5_0_2) || item.aa_intelligence_index_v5_0_2 > 100
      || !FRONTIER_VERIFICATION_STATUSES.includes(item.verification_status)) return false
    if (item.pricing_usd_per_1m != null) {
      const price = item.pricing_usd_per_1m
      if (!record(price)
        || !['input', 'output', 'blended_3_to_1', 'cache_read']
          .every(key => price[key] == null || nonnegative(price[key]))) return false
    }
    return true
  }) && unique(landscape.models.map(item => item.id))
}

export function isQuantBenchmarks(qb) {
  if (!record(qb) || !text(qb.schema_version) || !record(qb.models)) return false
  if (qb.sovereign_archive_receipt != null) {
    const receipt = qb.sovereign_archive_receipt
    if (!record(receipt)
      || !['archived_jsonl_files', 'archived_requests', 'archived_total_tokens']
        .every(key => Number.isInteger(receipt[key]) && receipt[key] >= 0)
      || (receipt.litellm_spendlog_backfill_sha256 != null
        && (typeof receipt.litellm_spendlog_backfill_sha256 !== 'string'
          || !SHA256_RE.test(receipt.litellm_spendlog_backfill_sha256)))) return false
  }
  const modelEntries = Object.entries(qb.models)
  if (!modelEntries.length) return false
  return modelEntries.every(([modelName, modelData]) => {
    if (!text(modelName) || !record(modelData) || !record(modelData.suites)) return false
    if (modelData.creator_model_card_url != null && !huggingFaceLink(modelData.creator_model_card_url)) return false
    if (modelData.key_findings != null
      && (!Array.isArray(modelData.key_findings) || !modelData.key_findings.every(text))) return false
    const suiteEntries = Object.entries(modelData.suites)
    if (!suiteEntries.length) return false
    return suiteEntries.every(([suiteId, suite]) => {
      if (!text(suiteId) || !record(suite) || !text(suite.display_name) || !text(suite.primary_metric)
        || !Number.isInteger(suite.items_total) || !positive(suite.items_total)
        || (suite.creator_card_reference_pct != null
          && (!nonnegative(suite.creator_card_reference_pct) || suite.creator_card_reference_pct > 100))
        || !Array.isArray(suite.arms) || !suite.arms.length) return false
      return suite.arms.every(arm => record(arm)
        && text(arm.arm_id) && text(arm.weights_quant) && text(arm.kv_dtype) && text(arm.gpu_ref)
        && ['completed', 'in_progress'].includes(arm.status)
        && Number.isInteger(arm.items_completed) && Number.isInteger(arm.items_total)
        && positive(arm.items_total) && arm.items_completed >= 0 && arm.items_completed <= arm.items_total
        && nonnegative(arm[suite.primary_metric]) && arm[suite.primary_metric] <= 100
        && (arm.raw_jsonl_sha256 == null
          || (typeof arm.raw_jsonl_sha256 === 'string' && SHA256_RE.test(arm.raw_jsonl_sha256)))
        && (arm.n_runs == null || (Number.isInteger(arm.n_runs) && positive(arm.n_runs)))
        && ['median', 'mean', 'min', 'max'].every(key => arm[key] == null || (nonnegative(arm[key]) && arm[key] <= 100))
        && (arm.runs == null || (Array.isArray(arm.runs) && arm.runs.every(val => nonnegative(val) && val <= 100))))
        && unique(suite.arms.map(arm => arm.arm_id))
    })
  })
}

function isCompletedMirrorReceipt(item) {
  if (!record(item) || !text(item.benchmark) || !text(item.quant)
    || !nonnegative(item.score_pct) || item.score_pct > 100
    || !Number.isInteger(item.total) || !positive(item.total)) return false
  if (item.gpu_ref != null && !text(item.gpu_ref)) return false
  if (item.solved != null && (!Number.isInteger(item.solved) || item.solved < 0 || item.solved > item.total)) return false
  if (item.loose_pct != null && (!nonnegative(item.loose_pct) || item.loose_pct > 100)) return false
  if (item.non_truncated_pct != null && (!nonnegative(item.non_truncated_pct) || item.non_truncated_pct > 100)) return false
  if (item.non_truncated_solved != null
    && (!Number.isInteger(item.non_truncated_solved) || item.non_truncated_solved < 0 || item.non_truncated_solved > item.total)) return false
  if (item.non_truncated_total != null
    && (!Number.isInteger(item.non_truncated_total) || !positive(item.non_truncated_total) || item.non_truncated_total > item.total)) return false
  if (item.non_truncated_solved != null && item.non_truncated_total != null
    && item.non_truncated_solved > item.non_truncated_total) return false
  return true
}

export function isAlexBench(feed) {
  if (!record(feed) || feed.schema_version !== '2.0' || feed.name !== 'Alex-Bench'
    || !Number.isFinite(Date.parse(feed.updated_at_utc)) || !safeHref(feed.canonical_repo)
    || !text(feed.reference_gpu_default) || !text(feed.description)
    || (feed.open_intelligence_fidelity_policy != null && !text(feed.open_intelligence_fidelity_policy))
    || !isCleanBaselinePolicy(feed.clean_baseline_policy)) return false
  if (feed.frontier_landscape != null && !isFrontierLandscape(feed.frontier_landscape)) return false
  if (feed.quant_benchmarks != null && !isQuantBenchmarks(feed.quant_benchmarks)) return false
  const {
    reference_benchmark_policy: refPolicy,
    clean_baseline_policy: cleanPolicy,
    composite_policy: policy,
    pillars,
    models,
    in_progress_experiments: experiments,
  } = feed
  const excluded = mergeExcludedJudges(cleanPolicy.excluded_judges)
  if (!record(refPolicy) || !text(refPolicy.reference_gpu) || !text(refPolicy.reference_gpu_name)
    || !text(refPolicy.rationale) || typeof refPolicy.heterogeneous_production_fleet !== 'boolean') return false
  if (!record(policy) || policy.total_pillars !== 3 || !Array.isArray(policy.pillar_ids)
    || policy.pillar_ids.length !== 3 || !ALEX_BENCH_PILLARS.every(id => policy.pillar_ids.includes(id))
    || !text(policy.formula) || !text(policy.strict_completeness_rule)) return false
  if (!record(pillars) || !Array.isArray(models) || !models.length || !Array.isArray(experiments)) return false

  const { realism_mark: realism, unfold_bench: unfold, artificial_analysis: aa } = pillars
  if (![realism, unfold, aa].every(pillar => record(pillar) && text(pillar.id) && text(pillar.title)
    && text(pillar.status) && safeHref(pillar.url) && text(pillar.what_it_measures))) return false
  if (!['live_wave3_in_progress', 'live_verified'].includes(realism.status)) return false
  if (!safeHref(realism.repo) || !Number.isInteger(realism.full_5_of_5_runs) || realism.full_5_of_5_runs < 0
    || !Number.isInteger(realism.in_progress_arms) || realism.in_progress_arms < 0) return false
  if (unfold.status !== 'live_verified' || !safeHref(unfold.repo) || !text(unfold.license) || !record(unfold.upstream_summary)) return false
  if (!isAaPillarStatus(aa.status)) return false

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
    || !nonnegative(summary.voice_expression_top_cloud.expression_score)) return false

  if (!experiments.every(stack => isAlexBenchStack(stack, false, excluded))) return false

  return models.every(entry => {
    if (!record(entry) || !text(entry.model) || !Array.isArray(entry.alex_roles) || !entry.alex_roles.length
      || !licenseLabels.has(entry.license) || !text(entry.pillars_complete) || !record(entry.pillars)) return false
    if (entry.official_model_card_reference != null && !isCreatorModelCardReference(entry.official_model_card_reference)) return false
    if (!ALEX_BENCH_PILLARS.every(key => record(entry.pillars[key]) && text(entry.pillars[key].status))) return false

    const { realism_mark: rm, unfold_bench: ub, artificial_analysis: mAA } = entry.pillars
    if (!['live_wave3_in_progress', 'live_verified'].includes(rm.status)) return false
    if (!text(rm.judge_model) || hasExcludedJudge(rm.judge_model, excluded)) return false
    if (!text(rm.clean_cutoff_utc) || !Number.isFinite(Date.parse(rm.clean_cutoff_utc))) return false
    if (!Number.isInteger(rm.full_5_of_5_stacks_evaluated) || rm.full_5_of_5_stacks_evaluated < 0
      || !Number.isInteger(rm.in_progress_clean_arms) || rm.in_progress_clean_arms < 0) return false
    if (!Array.isArray(rm.stacks) || rm.stacks.length !== rm.full_5_of_5_stacks_evaluated
      || !rm.stacks.every(stack => isAlexBenchStack(stack, true, excluded))) return false
    if (!Array.isArray(rm.in_progress_stacks)
      || !rm.in_progress_stacks.every(stack => isAlexBenchStack(stack, false, excluded))) return false
    if (rm.status === 'live_verified' && rm.stacks.length === 0) return false
    if (rm.reference_5090_stack !== null && !isAlexBenchStack(rm.reference_5090_stack, true, excluded)) return false
    if (rm.in_progress_reference_5090_stack !== null
      && !isAlexBenchStack(rm.in_progress_reference_5090_stack, false, excluded)) return false
    if (rm.in_progress_best_judge_rubric_0_100 !== null
      && (!nonnegative(rm.in_progress_best_judge_rubric_0_100) || rm.in_progress_best_judge_rubric_0_100 > 100)) return false
    if (rm.in_progress_peak_scene_0_100 !== null
      && (!nonnegative(rm.in_progress_peak_scene_0_100) || rm.in_progress_peak_scene_0_100 > 100)) return false
    if (rm.best_judge_rubric_0_100 !== null
      && (!nonnegative(rm.best_judge_rubric_0_100) || rm.best_judge_rubric_0_100 > 100)) return false

    if (ub.status !== 'live_verified' || !nonnegative(ub.score_0_100) || ub.score_0_100 > 100) return false
    if (!record(ub.voice_expression) || !Array.isArray(ub.voice_expression.arms) || !ub.voice_expression.arms.length) return false
    if (!ub.voice_expression.arms.every(arm => record(arm) && text(arm.quant) && text(arm.kv_quant)
      && typeof arm.thinking === 'boolean' && nonnegative(arm.expression_score) && arm.expression_score <= 100
      && (arm.say_acc_pct == null || (nonnegative(arm.say_acc_pct) && arm.say_acc_pct <= 100))
      && (arm.pt_br_pct == null || (nonnegative(arm.pt_br_pct) && arm.pt_br_pct <= 100))
      && (arm.gpu_ref == null || text(arm.gpu_ref)))) return false
    if (!record(ub.memory_decide) || !Number.isInteger(ub.memory_decide.decisions_ok)
      || !Number.isInteger(ub.memory_decide.decisions_total) || !positive(ub.memory_decide.decisions_total)
      || ub.memory_decide.decisions_ok < 0 || ub.memory_decide.decisions_ok > ub.memory_decide.decisions_total
      || !nonnegative(ub.memory_decide.exact_pct) || ub.memory_decide.exact_pct > 100) return false

    if (!isAaPillarStatus(mAA.status) || !nonnegative(mAA.intelligence_index_0_100) || mAA.intelligence_index_0_100 > 100
      || !text(mAA.suite) || (mAA.source_url != null && !safeHref(mAA.source_url))) return false
    if (!Array.isArray(mAA.reference_peers) || !mAA.reference_peers.every(peer => record(peer)
      && text(peer.model) && !FORBIDDEN_MAX_RE.test(peer.model)
      && (peer.effort == null || (text(peer.effort) && !FORBIDDEN_EFFORT_RE.test(peer.effort)))
      && nonnegative(peer.intelligence_index) && peer.intelligence_index <= 100)) return false
    if (!record(mAA.open_aa_mirror) || !Array.isArray(mAA.open_aa_mirror.completed_receipts)
      || !mAA.open_aa_mirror.completed_receipts.every(isCompletedMirrorReceipt)
      || !Array.isArray(mAA.open_aa_mirror.in_progress_suites)
      || !mAA.open_aa_mirror.in_progress_suites.every(text)) return false

    const { verifiedCount, total } = alexBenchPillarSummary(entry)
    // The published composite includes a self-evaluated AA result as a completed input.
    // Keep it out of the verified pillar count shown to readers.
    const completedCount = verifiedCount + Number(mAA.status === SELF_EVALUATED_AA)
    const complete = completedCount === total
    if (entry.pillars_complete !== `${completedCount}/${total}`) return false
    if (!complete && (entry.alex_bench_sum_300 !== null || entry.alex_bench_mean_100 !== null)) return false
    if (complete && (!nonnegative(entry.alex_bench_sum_300) || entry.alex_bench_sum_300 > 300
      || !nonnegative(entry.alex_bench_mean_100) || entry.alex_bench_mean_100 > 100)) return false
    return true
  })
}

// The 3:1 input:output blend every published price uses, to the 4 decimals it is printed with.
const blendsTo = (input, output, blended) => nonnegative(input) && nonnegative(output) && nonnegative(blended)
  && Math.abs((3 * input + output) / 4 - blended) <= 1e-4
const PRICE_KEYS = Object.freeze(['input', 'cache_read', 'output'])

// The at-cost launch block: a 0% launch margin over the measured compute floor, the routes that
// carry it (each must list exactly that rate), and the steady-state prices it replaces.
export function isLaunchPricing(launch, models = []) {
  if (!record(launch) || !text(launch.mode) || !text(launch.status) || !fraction(launch.launch_margin_rate)
    || !text(launch.note)) return false
  const { compute_floor: floor, launch_rate_usd_per_1m: rate, routes, steady_state: steady } = launch
  if (!record(floor) || !text(floor.hardware) || !fraction(floor.prefix_cache_hit_rate)
    || !nonnegative(floor.raw_blended_with_prefix_cache_usd_per_1m)
    || !blendsTo(floor.raw_input_usd_per_1m, floor.raw_output_usd_per_1m, floor.raw_blended_3_to_1_usd_per_1m)) return false
  if (!record(rate) || !nonnegative(rate.cache_read) || !blendsTo(rate.input, rate.output, rate.blended_3_to_1)) return false
  if (!Array.isArray(routes) || !routes.length || !unique(routes)
    || !routes.every(id => text(id) && /^alex(?:-[a-z0-9]+)*$/.test(id))) return false
  const byId = new Map(models.filter(record).map(model => [model.model_id, model]))
  if (!routes.every(id => {
    const model = byId.get(id)
    return model && model.input_usd_per_1m === rate.input && model.cache_read_usd_per_1m === rate.cache_read
      && model.output_usd_per_1m === rate.output
  })) return false
  return record(steady) && fraction(steady.fair_margin_rate) && text(steady.formula) && record(steady.list_usd_per_1m)
    && Object.entries(steady.list_usd_per_1m).every(([id, price]) => text(id) && record(price)
      && PRICE_KEYS.every(key => nonnegative(price[key])))
}

export function isOpenBooks(feed) {
  if (!record(feed) || feed.schema_version !== '1.0' || feed.initiative !== 'Alexandria') return false
  const { fair_economics: fair, sustainability_ledger: ledger, commons_datasets: commons, manifesto } = feed
  if (![fair, ledger, commons, manifesto].every(record)) return false
  // Optional, like the other dated blocks: a feed from before the launch carries none.
  if (feed.launch_pricing != null
    && !isLaunchPricing(feed.launch_pricing, Array.isArray(feed.models) ? feed.models : [])) return false
  const { fair_margin_split: reserve, efficiency_gain_rule: efficiency, tax_policy: tax, carbon_credits: carbon } = fair
  return [reserve, efficiency, tax, carbon].every(record)
    && [fair.fair_margin_rate, fair.cache_read_input_discount_ratio, reserve.infrastructure_reserve_rate,
      reserve.commons_training_and_free_energy_rate, efficiency.user_price_cut_share_before_reserve_full,
      efficiency.reserve_share_before_reserve_full, efficiency.user_price_cut_share_when_reserve_full,
      tax.default_tax_rate].every(fraction)
    && (fair.steady_state_fair_margin_cap == null || fraction(fair.steady_state_fair_margin_cap))
    && (tax.brazil_international_card_iof_rate == null || fraction(tax.brazil_international_card_iof_rate))
    && positive(reserve.reserve_cap_months_runway) && text(tax.formula) && positive(carbon.retirement_multiplier)
    && typeof carbon.enabled === 'boolean' && nonnegative(ledger.retired_tonnes_verified)
    && (ledger.first_public_retirement_receipt_url === null || Boolean(safeHref(ledger.first_public_retirement_receipt_url)))
    && typeof ledger.zero_crypto_tokens === 'boolean' && text(commons.status) && text(commons.note)
    && text(manifesto.draft) && /^[a-f0-9]{64}$/.test(manifesto.sha256) && Boolean(safeHref(manifesto.url))
}

export function isDecisionRouters(feed) {
  return record(feed) && feed.schema_version === '1.0' && text(feed.updated_at)
    && text(feed.benchmark) && record(feed.winners)
    && Array.isArray(feed.models) && feed.models.length > 0
    && feed.models.every(m => record(m) && text(m.repo) && text(m.license)
      && nonnegative(m.lat_p50_ms) && nonnegative(m.overall_acc_std_pct) && m.overall_acc_std_pct <= 100
      && (m.overall_acc_shuf_pct == null || (nonnegative(m.overall_acc_shuf_pct) && m.overall_acc_shuf_pct <= 100))
      && (m.order_invariance_pct == null || (nonnegative(m.order_invariance_pct) && m.order_invariance_pct <= 100)))
    && unique(feed.models.map(m => m.repo))
}

export function isPowerTrioBench(feed) {
  return record(feed) && feed.schema_version === '1.0' && text(feed.updated_at) && text(feed.title)
    && Array.isArray(feed.controlled_5domain_shootout) && feed.controlled_5domain_shootout.length > 0
    && record(feed.live_production_e2e_rtx_pro_6000_96gb)
    && record(feed.live_production_e2e_rtx_pro_6000_96gb.live_e2e_scores)
    && nonnegative(feed.live_production_e2e_rtx_pro_6000_96gb.live_e2e_scores.mean_4domain_live_pct)
}

export const METRICS_API_BASE = '/api/alexandria/metrics'
const rawBase = 'https://raw.githubusercontent.com/automagik-si/alexandria/dev/'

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

export async function fetchMetricsManifest(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') return null
  try {
    const res = await fetchImpl(METRICS_API_BASE, {
      signal: AbortSignal.timeout(3500),
      credentials: 'omit',
      redirect: 'manual',
      cache: 'no-cache',
    })
    if (!res || !res.ok) return null
    const parsed = await res.json()
    if (!record(parsed) || parsed.source !== 'd1' || !record(parsed.feeds)) return null
    return parsed.feeds
  } catch {
    return null
  }
}

export async function fetchLiveMetricsFeed(feedName, valid, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function' || !text(feedName)) return null
  try {
    const res = await fetchImpl(`${METRICS_API_BASE}/${encodeURIComponent(feedName)}`, {
      signal: AbortSignal.timeout(4000),
      credentials: 'omit',
      redirect: 'manual',
      cache: 'no-cache',
    })
    if (!res || !res.ok) return null
    const data = await res.json()
    if (!valid(data)) return null
    return {
      data,
      sha256: res.headers?.get?.('x-alexandria-metrics-sha256') ?? null,
      updatedAt: res.headers?.get?.('x-alexandria-metrics-updated') ?? null,
      publishedAt: res.headers?.get?.('x-alexandria-metrics-published') ?? null,
    }
  } catch {
    return null
  }
}

function newestIsoTimestamp(candidates) {
  let bestStr = null
  let bestMs = -Infinity
  for (const raw of candidates) {
    if (!text(raw)) continue
    const ms = Date.parse(raw)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      bestStr = raw.trim()
    }
  }
  return bestStr
}

// Silent background auto-hydration from Public Metrics DB (/api/alexandria/metrics).
// Runs automatically on live HTTPS pages (or when force=true in tests) after instant bundled first paint.
// Returns both validated payloads and truthful DB timestamps for the live status indicator.
export async function hydrateFeedsWithMeta(feedSpecs, { fetchImpl = globalThis.fetch, force = false } = {}) {
  const isHttps = globalThis.location?.protocol === 'https:'
  if (!force && !isHttps) return null
  const manifest = await fetchMetricsManifest(fetchImpl)
  if (!manifest) return null
  const available = Object.entries(feedSpecs).filter(([, spec]) => Boolean(manifest[spec.feed]))
  if (!available.length) return null
  const results = await Promise.all(available.map(async ([key, spec]) => {
    const live = await fetchLiveMetricsFeed(spec.feed, spec.valid, fetchImpl)
    if (!live) return null
    const mEntry = manifest[spec.feed] ?? {}
    return [key, {
      data: live.data,
      updatedAt: live.updatedAt ?? mEntry.updated_at_utc ?? null,
      publishedAt: live.publishedAt ?? mEntry.published_at_utc ?? null,
      sha256: live.sha256 ?? mEntry.sha256 ?? null,
    }]
  }))
  const okEntries = results.filter(Boolean)
  if (!okEntries.length) return null
  const data = Object.fromEntries(okEntries.map(([key, item]) => [key, item.data]))
  const publishedAtUtc = newestIsoTimestamp(okEntries.map(([, item]) => item.publishedAt))
  const updatedAtUtc = newestIsoTimestamp(okEntries.map(([, item]) => item.updatedAt))
  return {
    data,
    meta: {
      source: 'd1',
      publishedAtUtc,
      updatedAtUtc,
      timestampUtc: publishedAtUtc ?? updatedAtUtc,
    },
  }
}

export async function hydrateFeeds(feedSpecs, options = {}) {
  const res = await hydrateFeedsWithMeta(feedSpecs, options)
  return res?.data ?? null
}

export const loadModelCatalog = (fresh = false) => loadJSON('./data/model-cards.json', isModelCatalog,
  fresh ? 'web/model-cards/model-cards.json' : null)
export const loadEngineRanking = (fresh = false) => loadJSON('./data/engine-quality-ranking.json', isEngineRanking,
  fresh ? 'intelligence-score/engine-quality-ranking.json' : null)
// Use the bundled diligence snapshot until the live publisher supplies the same AA status.
export const isPublishedAlexBench = feed =>
  isAlexBench(feed) && feed.pillars.artificial_analysis.status === SELF_EVALUATED_AA
  && feed.frontier_landscape?.models.find(row => row.is_alex_served)?.verification_status === SELF_EVALUATED_AA

export const loadAlexBench = (fresh = false) => loadJSON('./data/alex-bench.json', isPublishedAlexBench,
  fresh ? 'intelligence-score/alex-bench.json' : null)
export const loadDecisionRouters = (fresh = false) => loadJSON('./data/decision-routers.json', isDecisionRouters,
  fresh ? 'intelligence-score/decision-routers.json' : null)
export const loadPowerTrioBench = (fresh = false) => loadJSON('./data/power-trio-bench.json', isPowerTrioBench,
  fresh ? 'intelligence-score/power-trio-bench.json' : null)
export const loadOpenBooks = () => loadJSON('./open.json', isOpenBooks)
export const loadGPUEconomics = () => loadJSON('./data/gpu-economics.json', isGPUCatalog)
export const loadRecipes = () => loadJSON('./data/recipes.json', isRecipeCatalog)

export async function loadCalculatorCatalogs() {
  const [economics, recipes] = await Promise.all([
    loadGPUEconomics(),
    loadRecipes(),
  ])

  const recipesById = new Map(recipes.recipes.map(recipe => [recipe.id, recipe]))
  if (economics.entries.some(entry => !recipesById.has(entry.recipe_id))) {
    throw new Error('Some measured configurations are missing self-host recipes')
  }
  return { economics, recipesById }
}
