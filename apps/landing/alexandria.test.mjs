import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { fileText, scan } from '../../herdr/scripts/privacy-check.mjs'
import { weUnfold } from './scripts/build-pages.mjs'
import {
  alexBenchPillarSummary, FORBIDDEN_MAX_RE, gpuCatalogForComparison, isAlexBench, isEngineRanking,
  isFrontierLandscape, isGPUCatalog, isLiveVerified, isModelCatalog, isOpenBooks, isQuantBenchmarks,
  isRecipeCatalog, referenceGPU, referenceGPUId, safeHref, STANDARD_GPU_IDS, standardGPUIds,
} from './alexandria/catalogs.js'
import { onRequest as chatOnRequest, resetRateLimitForTests } from './functions/api/alexandria/chat.js'
import { hash } from './waitlist/lib/shared.js'
import {
  computeParetoFrontier, formatJudgeName, gpuHourlyRent, isReference5090Run, niceBounds,
  normalizeGpuName, pairUnfoldVoiceArms, signed,
} from './alexandria/benchmarks.js'
import { selectTopRealismJudge } from './alexandria/overview.js'
import {
  ENDPOINT, MAX_CHARS, MAX_MESSAGES, MODES, PROMPTS, blendedPrice, buildPayload, formatMs, formatRate, formatUsd,
  parseSSE,
} from './alexandria/hero-chat.js'
import { headToHead } from './alexandria/headtohead.js'
import {
  KNOWLEDGE_AREAS, KNOWLEDGE_AREAS_BADGE, KNOWLEDGE_AREAS_DISCLOSURE, KNOWLEDGE_AREAS_SUMMARY, disciplineStats,
  renderKnowledgeAreas,
} from './alexandria/knowledge-areas.js'
import {
  DEFAULT_ECONOMICS, HOST_IDLE_WATTS_WHEN_GPU_ONLY, HOST_LOAD_WATTS_WHEN_GPU_ONLY,
  MIN_MONTHLY_SAVINGS_USD, WORKLOAD_PRESETS, evaluateGPUEconomics, parseWorthitExport,
} from './alexandria/gpu-economics.js'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const json = path => JSON.parse(read(path))
const cards = json('./alexandria/data/model-cards.json')
const feed = json('./alexandria/open.json')
const economics = json('./alexandria/data/gpu-economics.json')
const recipes = json('./alexandria/data/recipes.json')
const ranking = json('./alexandria/data/engine-quality-ranking.json')
const alexBench = json('./alexandria/data/alex-bench.json')
const privacyList = json('../../herdr/scripts/privacy-list.json')
const options = { replaceable_share: .8, always_on: false, need_host_rig: true }

const worthit = {
  schema_version: '1.1', source: 'worthit', period_days: 15, currency: 'USD',
  subscription_usd: 200, list_equivalent_usd: 310.40, has_unpriced: false, proof: 'measured',
  machines: { read: 1, missing: 0, left_out: 0 }, days_with_logs: 12,
  tokens: { input_uncached: 18_500_000, cache_read: 340_000_000, cache_write: 22_000_000, output_total: 9_200_000, output_reasoning: null },
  workload: { active_hours: 140, p95_sessions_per_hour: 3, p95_context_tokens: 48_000, max_context_tokens: 120_000 },
}
const parse = payload => parseWorthitExport(JSON.stringify(payload))
const near = (value, expected) => assert.ok(Math.abs(value - expected) <= 1e-9 * Math.max(1, expected), `${value} ≈ ${expected}`)

test('the bundled roster has 25 distinct public listings with permissive open weights and proposed carbon removal', () => {
  assert.equal(isModelCatalog(cards), true)
  assert.equal(cards.total_public_models, 25)
  assert.equal(cards.cards.length, 25)
  assert.equal(new Set(cards.cards.map(card => card.model_id)).size, 25)
  assert.equal(cards.carbon_credits_status, 'proposal_until_first_public_receipt')
  for (const card of cards.cards) {
    const { model_id: id, current_open_choice: choice } = card
    assert.match(id, /^alex(?:-[a-z0-9]+)*$/)
    assert.ok(['public', 'open_commons', 'verified_accounts_only'].includes(card.access), id)
    assert.ok(['apache-2.0', 'mit', 'bsd-2-clause'].includes(choice.license), id)
    assert.equal(new URL(choice.huggingface_url).origin, 'https://huggingface.co')
    assert.equal(new URL(card.links.huggingface_weights).origin, 'https://huggingface.co')
    assert.equal(card.economics.carbon_status, cards.carbon_credits_status, id)
    assert.ok(card.economics.carbon_2x_usd_per_1m_out >= 0, id)
    assert.equal(card.evolution.will_publish_own_weights_to_hf, true, id)
    assert.match(choice.origin.future_own_weights_commitment, /Hugging Face/)
    for (const challenger of card.evolution.challengers) {
      if (challenger.huggingface_url) assert.equal(new URL(challenger.huggingface_url).origin, 'https://huggingface.co')
      if (challenger.license) assert.ok(['apache-2.0', 'mit', 'bsd-2-clause'].includes(challenger.license), id)
    }
  }
})

test('open.json publishes the public roster and honors the Charter commitments', () => {
  assert.equal(feed.schema_version, '1.0')
  assert.equal(feed.initiative, 'Alexandria')
  assert.equal(feed.total_public_models, 25)
  assert.deepEqual(feed.models.map(model => model.model_id).sort(),
    cards.cards.map(card => card.model_id).sort())
  for (const model of feed.models) {
    assert.ok(['apache-2.0', 'mit', 'bsd-2-clause'].includes(model.license), model.model_id)
  }

  const ledger = feed.sustainability_ledger
  const carbonCredits = feed.fair_economics.carbon_credits
  assert.equal(ledger.status, 'proposal_until_first_public_receipt')
  assert.equal(ledger.first_public_retirement_receipt_url, null)
  assert.equal(ledger.retired_tonnes_verified, 0)
  assert.deepEqual(ledger.receipts, [])
  assert.equal(carbonCredits.status, ledger.status)
  assert.equal(carbonCredits.enabled, false)
  assert.equal(carbonCredits.proposal_mode, true)
  assert.equal(carbonCredits.first_public_retirement_receipt_url, null)
  assert.equal(carbonCredits.no_crypto_carbon_tokens, true)
  assert.equal(ledger.zero_crypto_tokens, true)
  assert.equal(feed.sovereignty_and_privacy.zero_crypto_tokens, true)
})

test('verified stages in both snapshots are backed by passing model-card receipts', () => {
  const cardsById = new Map(cards.cards.map(card => [card.model_id, card]))
  assert.ok(cards.cards.some(card => card.stage === 'live_verified'))
  for (const card of cards.cards) {
    if (card.stage === 'live_verified') {
      assert.equal(card.live_receipt?.verdict, 'PASS', card.model_id)
    }
  }
  for (const model of feed.models) {
    // The summary feed omits per-role receipts. The model-card snapshot carries them.
    const card = cardsById.get(model.model_id)
    assert.equal(model.stage, card.stage, model.model_id)
    assert.equal(model.billing_mode, card.economics.billing_mode, model.model_id)
    if (model.stage === 'live_verified') {
      assert.equal(card.live_receipt?.verdict, 'PASS', model.model_id)
    }
  }
})

test('the transparency feed labels token and audio price estimates', () => {
  const modes = ['estimated_until_measured_receipt', 'per_audio_second_estimated']
  for (const mode of modes) {
    const estimates = feed.models.filter(model => model.billing_mode === mode)
    assert.ok(estimates.length > 0, mode)
    for (const model of estimates) {
      assert.equal(model.pricing_basis, 'estimated_until_measured_receipt', model.model_id)
    }
  }
})

test('alex-guard uses the published Qwen3Guard generative weights in both snapshots', () => {
  const repo = 'Qwen/Qwen3Guard-Gen-0.6B'
  const guard = cards.cards.find(card => card.model_id === 'alex-guard')
  assert.equal(guard.current_open_choice.repo, repo)
  assert.equal(guard.current_open_choice.huggingface_url, `https://huggingface.co/${repo}`)
  assert.equal(guard.links.huggingface_weights, `https://huggingface.co/${repo}`)
  assert.equal(feed.models.find(model => model.model_id === 'alex-guard').base_model, repo)
  const streaming = guard.evolution.challengers.find(item => item.name === 'Qwen/Qwen3Guard-Stream-0.6B')
  assert.equal(streaming?.huggingface_url, 'https://huggingface.co/Qwen/Qwen3Guard-Stream-0.6B')
})

test('catalog validation rejects private roles, nonpermissive weights, unsafe links, and malformed receipts', () => {
  const changed = change => {
    const copy = structuredClone(cards)
    change(copy.cards[0])
    assert.equal(isModelCatalog(copy), false)
  }
  changed(card => { card.access = 'private' })
  changed(card => { card.current_open_choice.license = 'cc-by-nc-4.0' })
  changed(card => { card.links.catalog_json = 'javascript:alert(1)' })
  changed(card => { card.current_open_choice.huggingface_url = 'https://huggingface.co.example.org/weights' })
  changed(card => { card.live_receipt.prompts_total = 0 })
  for (const unsafe of [null, '/alexandria/', '//example.org', 'http://example.org', 'https://user@example.org', 'https://']) {
    assert.equal(safeHref(unsafe), null)
  }
  assert.equal(safeHref('https://example.org/model'), 'https://example.org/model')
})

test('catalog validation requires a nonempty verdict on each supplied receipt', () => {
  const copy = structuredClone(cards)
  const card = copy.cards.find(card => card.stage === 'live_verified')
  for (const verdict of [undefined, null, 1, '', '   ']) {
    card.live_receipt.verdict = verdict
    assert.equal(isModelCatalog(copy), false, String(verdict))
  }
  for (const verdict of ['PASS', 'REJECT']) {
    card.live_receipt.verdict = verdict
    assert.equal(isModelCatalog(copy), true, verdict)
  }
  card.live_receipt = null
  assert.equal(isModelCatalog(copy), true)
})

test('measured GPU shape, decode points, defaults, and recipe references validate', () => {
  assert.equal(isGPUCatalog(economics), true)
  assert.equal(isRecipeCatalog(recipes), true)
  const ids = new Set(recipes.recipes.map(recipe => recipe.id))
  for (const entry of economics.entries) assert.ok(ids.has(entry.recipe_id), entry.recipe_id)
  const copy = structuredClone(economics)
  copy.entries[0].fit.parallel_slots = 1e100
  assert.equal(isGPUCatalog(copy), false)
  assert.equal(isGPUCatalog({ ...economics, defaults: { ...economics.defaults, horizon_months: 0 } }), false)
  assert.equal(isRecipeCatalog({ ...recipes, recipes: [{ id: 'missing-copy-text' }] }), false)
})

test('all presets preserve the measured rankings and compare the same workload at both duty cycles', () => {
  const expected = {
    solo: ['rent', 'keep_api', 97.344, 28.7276],
    power: ['rent', 'buy', 243.36, 42.96416],
    team: ['buy', 'buy', 1135.68, 161.85664],
  }
  assert.deepEqual(Object.keys(WORKLOAD_PRESETS), Object.keys(expected))
  for (const [key, { input }] of Object.entries(WORKLOAD_PRESETS)) {
    const [sleepVerdict, alwaysVerdict, api, rent] = expected[key]
    const sleep = evaluateGPUEconomics(economics, input, options)
    const always = evaluateGPUEconomics(economics, input, { ...options, always_on: true })
    assert.equal(sleep.rows.length, economics.entries.length)
    assert.equal(sleep.verdict, sleepVerdict, key)
    assert.equal(always.verdict, alwaysVerdict, key)
    assert.equal(sleep.verdict_if_toggled_duty, always.verdict, key)
    assert.equal(always.verdict_if_toggled_duty, sleep.verdict, key)
    assert.equal(sleep.duty_sensitive, sleepVerdict !== alwaysVerdict, key)
    near(sleep.replaceable_api_usd, api)
    near(sleep.best_rent.monthly_rent_usd, rent)
    near(sleep.monthly_output_tokens, always.monthly_output_tokens)
    const alwaysById = new Map(always.rows.map(row => [row.entry.recipe_id, row]))
    for (const row of sleep.rows) {
      const counterpart = alwaysById.get(row.entry.recipe_id)
      assert.equal(row.fits, counterpart.fits)
      assert.equal(row.rigs_needed, counterpart.rigs_needed)
      assert.ok(row.monthly_rent_usd <= counterpart.monthly_rent_usd)
      assert.ok(row.monthly_power_usd <= counterpart.monthly_power_usd)
    }
    for (const summary of [sleep, always]) {
      assert.ok(summary.best_buy.fits && summary.best_rent.fits)
      const outMillions = summary.monthly_output_tokens / 1e6
      for (const row of summary.rows) {
        near(row.monthly_rent_usd, row.rent_usd_per_1m_out * outMillions)
        near(row.monthly_buy_usd, row.buy_usd_per_1m_out * outMillions)
        near(row.monthly_kwh * 1000, row.wh_per_1m_out * outMillions)
      }
    }
  }
})

test('GPU-only power includes measured overhead, and payback uses full capex over cash savings', () => {
  assert.equal(HOST_IDLE_WATTS_WHEN_GPU_ONLY, 65)
  assert.equal(HOST_LOAD_WATTS_WHEN_GPU_ONLY, 85)
  assert.equal(MIN_MONTHLY_SAVINGS_USD, 15)
  const input = WORKLOAD_PRESETS.power.input
  const summary = evaluateGPUEconomics(economics, input, options)
  const row = summary.best_buy
  const { measured } = row.entry
  assert.equal(measured.power_scope, 'gpu')
  const hoursOn = Math.max(summary.monthly_active_hours, row.busy_hours_month / row.rigs_needed)
  const idleHours = row.rigs_needed * hoursOn - row.busy_hours_month
  const idleWatts = measured.wall_watts.idle + HOST_IDLE_WATTS_WHEN_GPU_ONLY
  const busyWatts = measured.wall_watts.saturated + HOST_LOAD_WATTS_WHEN_GPU_ONLY
  const expectedKwh = (idleHours * idleWatts + row.busy_hours_month * busyWatts) * DEFAULT_ECONOMICS.power_overhead / 1000
  near(row.monthly_kwh, expectedKwh)
  near(row.monthly_power_usd, expectedKwh * DEFAULT_ECONOMICS.kwh_rate_usd)
  near(row.capex_usd, row.rigs_needed * (row.gpu.host_rig_price_usd + row.gpu.config_price_usd))
  near(row.monthly_buy_usd, row.capex_usd * (1 - DEFAULT_ECONOMICS.residual_pct) / DEFAULT_ECONOMICS.horizon_months + row.monthly_power_usd)
  near(row.cash_payback_months, row.capex_usd / (summary.replaceable_api_usd - row.monthly_power_usd))

  const existingRig = evaluateGPUEconomics(economics, input, { ...options, need_host_rig: false })
  const sameGPU = existingRig.rows.find(candidate => candidate.entry.recipe_id === row.entry.recipe_id)
  near(sameGPU.capex_usd, row.rigs_needed * row.gpu.config_price_usd)
  const noSpend = evaluateGPUEconomics(economics, input, { ...options, replaceable_share: 0 })
  assert.equal(noSpend.verdict, 'keep_api')
  assert.ok(noSpend.rows.every(row => row.cash_payback_months === null))
})

test('context, vision, and stream speed failures exclude incompatible GPUs from the verdict', () => {
  const workload = structuredClone(WORKLOAD_PRESETS.power.input)
  workload.workload.max_context_tokens = 1_000_000
  workload.workload.needs_vision = true
  const summary = evaluateGPUEconomics(economics, workload, { ...options, min_stream_tps: 1e6 })
  assert.equal(summary.verdict, 'keep_api')
  assert.equal(summary.best_rent, null)
  assert.equal(summary.best_buy, null)
  for (const row of summary.rows) {
    assert.equal(row.fits, false)
    assert.match(row.fit_failures.join(' '), /Context .* exceeds .* slot/)
    assert.match(row.fit_failures.join(' '), /Below .* tok\/s stream SLA/)
    if (!row.entry.fit.vision) assert.ok(row.fit_failures.includes('No native vision'))
  }
})

test('the Worthit v1.1 parser preserves monthly subscription and normalizes list-equivalent spend', () => {
  const result = parse(worthit)
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.data.spend_basis, 'billed')
  assert.equal(result.data.spend_is_monthly, true)
  assert.equal(result.data.workload.p95_concurrency, 3)
  assert.equal(result.data.proof, 'measured')
  assert.deepEqual(result.data.machines, worthit.machines)
  const summary = evaluateGPUEconomics(economics, result.data, options)
  assert.equal(summary.monthly_api_usd, 200)
  near(summary.monthly_list_equivalent_usd, 310.40 * 30.42 / 15)

  const floor = parse({
    ...worthit, subscription_usd: null, proof: 'floor', has_unpriced: true,
    workload: { p95_sessions_per_hour: null, p95_context_tokens: null, max_context_tokens: null },
  })
  assert.equal(floor.ok, true)
  assert.equal(floor.data.proof, 'floor')
  assert.equal(floor.data.has_unpriced, true)
  assert.equal(floor.data.spend_basis, 'list_equivalent')
  assert.equal(floor.data.spend_is_monthly, false)
  assert.equal(floor.data.workload.max_context_tokens, 32768)
  assert.match(floor.warnings.join(' '), /list-equivalent.*defaulted parallel sessions.*defaulted context/)
  near(evaluateGPUEconomics(economics, floor.data, options).monthly_api_usd, 310.40 * 30.42 / 15)
})

test('Worthit rejects malformed or empty exports and clamps negative and invalid numerical fields', () => {
  for (const raw of ['', '{invalid', 'null', '[]', '{}', '{"tokens":{"output_total":-12},"subscription_usd":-1}']) {
    assert.equal(parseWorthitExport(raw).ok, false, raw)
  }
  const result = parse({
    ...worthit, period_days: -4,
    tokens: { input_uncached: -50, cache_read: 'garbage', cache_write: -1, output_total: 10, output_reasoning: 15 },
    workload: { active_hours: -5, p95_sessions_per_hour: -5, p95_context_tokens: -5, max_context_tokens: 'garbage' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.data.period_days, 1)
  assert.deepEqual(result.data.tokens, { input_uncached: 0, cache_read: 0, cache_write: 0, output_total: 10, output_reasoning: 10 })
  assert.equal(result.data.workload.active_hours, 1)
  assert.equal(result.data.workload.p95_concurrency, 1)
  assert.equal(result.data.workload.max_context_tokens, 1024)
})

test('Schema 2.0 Realism Mark receipts enforce clean Neon Medium baseline, scene integrity, and reject legacy Opus runs', () => {
  assert.equal(isEngineRanking(ranking), true)
  assert.equal(ranking.schema_version, '2.0')
  assert.equal(ranking.clean_baseline_policy.canonical_judge, 'gemini-4-neon-medium')
  assert.equal(ranking.clean_baseline_policy.min_run_utc, '2026-12-06T08:00:00Z')
  assert.equal(ranking.full_runs_count, 2)
  assert.equal(ranking.partial_runs_count, 4)
  assert.equal(ranking.ranked_full_runs.length, 2)
  assert.equal(ranking.in_progress_partial_runs.length, 4)
  assert.equal(ranking.ranked_full_runs[0].rank, 1)
  assert.equal(ranking.ranked_full_runs[0].score, 4241.0)
  assert.equal(ranking.ranked_full_runs[0].avg_judge_score, 41.6)
  assert.equal(ranking.in_progress_partial_runs[0].avg_judge_score, 51.5)
  assert.equal(ranking.in_progress_partial_runs[0].peak_scene_judge_score, 53.0)
  assert.equal(ranking.in_progress_partial_runs[1].engine_version, null)

  const reference = ranking.ranked_full_runs.find(isReference5090Run)
  assert.ok(reference)
  assert.equal(reference.rank, 1)
  assert.equal(reference.scenes_completed, 5)
  assert.equal(reference.scenes_passed, 5)
  assert.equal(reference.avg_judge_score, 41.6)
  assert.equal(reference.score, 4241.0)
  assert.equal(reference.effective_tok_per_s, 272.8)
  assert.equal(reference.avg_fps, 274.5)
  assert.equal(normalizeGpuName('cmp-170hx-64gb'), '1× NVIDIA CMP 170HX 64GB')
  assert.equal(gpuHourlyRent(reference, economics), 0.567)

  for (const corrupt of [
    copy => { copy.schema_version = '1.1' },
    copy => { copy.ranked_full_runs[0].judge_model = 'claude-opus-4-5' },
    copy => { copy.ranked_full_runs[0].opus_rubric_0_100 = 30.4 },
    copy => { copy.ranked_full_runs[0].scenes[0].judge_model = 'opus-4.5' },
    copy => { copy.in_progress_partial_runs[0].scenes_completed = 4 },
    copy => { copy.in_progress_partial_runs[0].score_breakdown.orch = '600' },
    copy => { copy.in_progress_partial_runs[0].score = 10_001 },
    copy => { copy.in_progress_partial_runs[0].avg_judge_score = 105 },
    copy => { copy.ranked_full_runs[1].wh_per_1m_out = -1 },
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.clean_baseline_policy.canonical_judge = 'claude-opus-4-5'
    },
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.ranked_full_runs[0].judge_model = 'claude-opus-4-5'
    },
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.ranked_full_runs[0].scenes[0].judge_model = 'claude-sonnet-4-5'
    },
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.in_progress_partial_runs[0].judge_model = 'legacy-judge-v1'
    },
  ]) {
    const copy = structuredClone(ranking)
    corrupt(copy)
    assert.equal(isEngineRanking(copy), false)
  }

  // Verify Pareto frontier calculation across all three X-axes
  const allRuns = [...ranking.ranked_full_runs, ...ranking.in_progress_partial_runs]
  const bySpeed = allRuns.map(run => ({
    id: run.recipe_id, x: run.effective_tok_per_s, y: run.avg_judge_score,
  }))
  const speedFrontier = computeParetoFrontier(bySpeed)
  assert.equal(speedFrontier.length, 2)
  assert.deepEqual(speedFrontier.map(p => p.y), [51.5, 41.6])

  const byFps = allRuns.map(run => ({
    id: run.recipe_id, x: run.avg_fps, y: run.avg_judge_score,
  }))
  assert.deepEqual(computeParetoFrontier(byFps).map(p => p.y), [51.5, 43.5, 41.6])

  const byRent = allRuns.map(run => ({
    id: run.recipe_id, x: gpuHourlyRent(run, economics), y: run.avg_judge_score,
  }))
  const rentFrontier = computeParetoFrontier(byRent, { lowerXBetter: true })
  assert.deepEqual(rentFrontier.map(p => [p.x, p.y]), [[0.431, 41.1], [0.567, 41.6], [1.221, 51.5]])

  assert.deepEqual(cards.cards.filter(isLiveVerified).map(card => card.model_id).sort(),
    ['alex', 'alex-cx', 'alex-fast', 'alex-free'])
  assert.deepEqual(cards.cards.filter(card => card.live_receipt?.verdict === 'REJECT').map(card => card.model_id),
    ['alex-eco', 'alex-voice'])
})

test('the calculator defaults to three standard GPUs with an RTX 5090 verdict and restores all measured recipes on opt-in', () => {
  assert.equal(DEFAULT_ECONOMICS.reference_gpu, 'rtx-5090-32gb')
  assert.equal(economics.defaults.reference_gpu, 'rtx-5090-32gb')
  assert.equal(economics.gpus['rtx-5090-32gb'].rig_class, 'standard_single_gpu')
  assert.equal(economics.gpus['rtx-5090-32gb'].is_reference_gpu, true)
  assert.deepEqual(STANDARD_GPU_IDS, ['rtx-5090-32gb', 'rtx-pro-5000-48gb', 'rtx-pro-6000-maxq-96gb'])
  assert.deepEqual(standardGPUIds(economics), STANDARD_GPU_IDS)
  assert.equal(referenceGPUId(economics), 'rtx-5090-32gb')
  const standard = gpuCatalogForComparison(economics)
  assert.deepEqual(Object.keys(standard.gpus), STANDARD_GPU_IDS)
  assert.deepEqual([...new Set(standard.entries.map(entry => entry.gpu))], STANDARD_GPU_IDS)
  for (const id of ['rtx-4060-ti-16gb-x2', 'rtx-5070-ti-16gb-x2', 'rtx-4090-48gb', 'cmp-170hx-64gb']) {
    assert.ok(!Object.hasOwn(standard.gpus, id))
    assert.notEqual(economics.gpus[id].rig_class, 'standard_single_gpu')
    assert.ok(economics.entries.some(entry => entry.gpu === id))
  }
  const { id: refId, gpu, strata, sglang } = referenceGPU(standard)
  assert.equal(refId, 'rtx-5090-32gb')
  assert.deepEqual([gpu.name, gpu.vram_gib_total, gpu.config_price_usd, gpu.rent_usd_per_hr, strata, sglang],
    ['1× NVIDIA GeForce RTX 5090 32GB', 32, 2200, .567, 373.5, 189.2])
  const input = WORKLOAD_PRESETS.power.input
  const defaultResult = evaluateGPUEconomics(standard, input, options)
  assert.equal(defaultResult.verdict, 'rent')
  assert.equal(defaultResult.best_rent.entry.gpu, 'rtx-5090-32gb')
  const expanded = gpuCatalogForComparison(economics, true)
  assert.equal(Object.keys(expanded.gpus).length, 7)
  assert.equal(expanded.entries.length, 14)
  assert.equal(expanded, economics)
  const expandedResult = evaluateGPUEconomics(expanded, input, options)
  assert.equal(expandedResult.best_rent.entry.gpu, 'rtx-4060-ti-16gb-x2')
  assert.deepEqual(defaultResult.rows, expandedResult.rows.filter(row => STANDARD_GPU_IDS.includes(row.entry.gpu)))
})

test('Schema 2.0 alex-bench.json carries live 3/3 composite, #1 RTX 5090 stack, 10-model Frontier Landscape, and Quantization Curve', () => {
  assert.equal(isAlexBench(alexBench), true)
  assert.equal(isEngineRanking(ranking), true)
  assert.equal(isFrontierLandscape(alexBench.frontier_landscape), true)
  assert.equal(isQuantBenchmarks(alexBench.quant_benchmarks), true)
  assert.equal(isOpenBooks(feed), true)
  assert.equal(alexBench.schema_version, '2.0')
  assert.equal(alexBench.clean_baseline_policy.canonical_judge, 'gemini-4-neon-medium')
  assert.equal(alexBench.clean_baseline_policy.min_run_utc, '2026-12-06T08:00:00Z')
  assert.equal(alexBench.reference_gpu_default, 'rtx-5090-32gb')
  assert.equal(alexBench.reference_benchmark_policy.reference_gpu, 'rtx-5090-32gb')
  assert.equal(alexBench.reference_benchmark_policy.heterogeneous_production_fleet, true)
  assert.equal(alexBench.composite_policy.total_pillars, 3)
  assert.deepEqual(alexBench.composite_policy.pillar_ids, ['realism_mark', 'unfold_bench', 'artificial_analysis'])

  assert.equal(alexBench.pillars.realism_mark.status, 'live_verified')
  assert.equal(alexBench.pillars.realism_mark.full_5_of_5_runs, 2)
  assert.equal(alexBench.pillars.realism_mark.in_progress_arms, 4)
  assert.equal(alexBench.pillars.unfold_bench.status, 'live_verified')
  assert.equal(alexBench.pillars.artificial_analysis.status, 'live_verified')

  const lead = alexBench.models[0]
  assert.equal(lead.pillars_complete, '3/3')
  assert.equal(alexBenchPillarSummary(lead).complete, true)
  assert.equal(lead.alex_bench_sum_300, 158.9)
  assert.equal(lead.alex_bench_mean_100, 52.97)
  assert.equal(lead.pillars.realism_mark.best_judge_rubric_0_100, 41.6)
  assert.equal(lead.pillars.realism_mark.best_composite_score, 4241.0)
  assert.equal(lead.pillars.realism_mark.in_progress_best_judge_rubric_0_100, 51.5)
  assert.equal(lead.pillars.realism_mark.in_progress_peak_scene_0_100, 53.0)
  const refStack = lead.pillars.realism_mark.reference_5090_stack
  assert.ok(refStack)
  assert.equal(refStack.rank, 1)
  assert.equal(refStack.recipe_id, 'qwen4-35b-a3b/rtx-5090-32gb/strata-dedicated-6x131k-vision-loop')
  assert.equal(refStack.judge_rubric_0_100, 41.6)
  assert.equal(refStack.composite_score, 4241.0)
  assert.equal(refStack.effective_tok_per_s, 272.8)
  assert.equal(refStack.scenes_passed, 5)
  assert.equal(refStack.scenes_total, 5)

  assert.equal(lead.pillars.unfold_bench.score_0_100, 92.3)
  assert.equal(lead.pillars.unfold_bench.memory_decide.decisions_ok, 24)
  assert.equal(lead.pillars.unfold_bench.memory_decide.decisions_total, 24)
  const pairs = pairUnfoldVoiceArms(lead.pillars.unfold_bench.voice_expression.arms)
  assert.deepEqual(pairs.map(p => [p.label, p.on?.expression_score, p.off?.expression_score ?? null, p.delta]), [
    ['UD-IQ4_XS / FP16 KV', 92.3, 82.6, 9.7],
    ['FP8 / BF16 KV', 91.5, null, null],
    ['NVFP4 / BF16 KV', 91.4, 77.6, 13.8],
    ['UD-IQ4_XS / Q4_0 KV · RTX 5090', 91.0, 80.2, 10.8],
  ])

  assert.equal(lead.pillars.artificial_analysis.intelligence_index_0_100, 25.0)
  const mirrorReceipts = lead.pillars.artificial_analysis.open_aa_mirror.completed_receipts
  assert.equal(mirrorReceipts.length, 4)
  assert.equal(mirrorReceipts[0].benchmark, 'AIME 2025 (32K)')
  assert.equal(mirrorReceipts[0].score_pct, 83.3)
  assert.equal(mirrorReceipts[0].solved, 25)
  assert.equal(mirrorReceipts[1].benchmark, 'IFBench (300/300)')
  assert.equal(mirrorReceipts[1].loose_pct, 51.7)
  assert.equal(mirrorReceipts[2].non_truncated_pct, 92.2)
  assert.equal(mirrorReceipts[3].gpu_ref, '1× NVIDIA GeForce RTX 5090 32GB')

  // Frontier Landscape (10 models) & Quantization Curve (schema 1.1)
  assert.equal(alexBench.frontier_landscape.models.length, 10)
  assert.equal(
    alexBench.frontier_landscape.models.filter(m => m.verification_status === 'alexandria_verified').length,
    1,
  )
  assert.equal(
    alexBench.frontier_landscape.models.filter(m => m.verification_status === 'external_aa_unverified_by_alexandria').length,
    9,
  )
  const qb = alexBench.quant_benchmarks
  assert.equal(qb.schema_version, '1.1')
  assert.equal(qb.sovereign_archive_receipt.archived_jsonl_files, 32)
  assert.equal(qb.sovereign_archive_receipt.archived_requests, 4674)
  assert.equal(qb.sovereign_archive_receipt.archived_total_tokens, 15111814)
  assert.deepEqual(
    Object.keys(qb.models['Qwen/Qwen4-35B-A3B'].suites),
    ['ifbench', 'aime_2025', 'gpqa_diamond', 'unfold_voice_expression_t0'],
  )

  assert.match(alexBench.open_intelligence_fidelity_policy, /verifiable Open Intelligence/)
  const refBenchmarks = lead.official_model_card_reference.benchmarks
  assert.equal(Object.keys(refBenchmarks).length, 12)
  assert.equal(refBenchmarks.GPQA.score, 86.9)
  assert.equal(refBenchmarks['DeepSWE v1.1'].score, 61.8)
  assert.equal(refBenchmarks['APEX Agents v1.1'].score, 59.0)
  assert.equal(refBenchmarks['AA-Briefcase v1.1'].score, 1486)
  assert.equal(refBenchmarks['AA-Briefcase v1.1'].unit, 'elo')

  const badRef = structuredClone(alexBench)
  badRef.models[0].official_model_card_reference.source_url = 'https://evil.example.org/model'
  assert.equal(isAlexBench(badRef), false)
  const badCardRef = structuredClone(cards)
  badCardRef.cards[0].creator_model_card_reference.benchmarks.GPQA.score = 150
  assert.equal(isModelCatalog(badCardRef), false)

  // Frontier Landscape & Quantization Curve negative validation tests
  const badStatus = structuredClone(alexBench.frontier_landscape)
  badStatus.models[0].verification_status = 'self_reported_unverified'
  assert.equal(isFrontierLandscape(badStatus), false)
  const badLandscapeFeed = structuredClone(alexBench)
  badLandscapeFeed.frontier_landscape = badStatus
  assert.equal(isAlexBench(badLandscapeFeed), false)

  const badPricing = structuredClone(alexBench.frontier_landscape)
  badPricing.models[0].pricing_usd_per_1m.blended_3_to_1 = -1
  assert.equal(isFrontierLandscape(badPricing), false)

  const badArmSha = structuredClone(alexBench.quant_benchmarks)
  badArmSha.models['Qwen/Qwen4-35B-A3B'].suites.ifbench.arms[0].raw_jsonl_sha256 = 'not-a-valid-sha256'
  assert.equal(isQuantBenchmarks(badArmSha), false)
  const badQbFeed = structuredClone(alexBench)
  badQbFeed.quant_benchmarks = badArmSha
  assert.equal(isAlexBench(badQbFeed), false)

  const badArchiveSha = structuredClone(alexBench.quant_benchmarks)
  badArchiveSha.sovereign_archive_receipt.litellm_spendlog_backfill_sha256 = 'deadbeef'
  assert.equal(isQuantBenchmarks(badArchiveSha), false)

  const badArmCount = structuredClone(alexBench.quant_benchmarks)
  badArmCount.models['Qwen/Qwen4-35B-A3B'].suites.ifbench.arms[0].items_completed = 301
  assert.equal(isQuantBenchmarks(badArmCount), false)

  // Fail-closed composite & anti-legacy checks
  const partialFeed = structuredClone(alexBench)
  partialFeed.pillars.realism_mark.status = 'live_wave3_in_progress'
  partialFeed.pillars.realism_mark.full_5_of_5_runs = 0
  partialFeed.models[0].pillars.realism_mark.status = 'live_wave3_in_progress'
  partialFeed.models[0].pillars.realism_mark.full_5_of_5_stacks_evaluated = 0
  partialFeed.models[0].pillars.realism_mark.stacks = []
  partialFeed.models[0].pillars.realism_mark.reference_5090_stack = null
  partialFeed.models[0].pillars_complete = '2/3'
  partialFeed.models[0].alex_bench_sum_300 = null
  partialFeed.models[0].alex_bench_mean_100 = null
  assert.equal(isAlexBench(partialFeed), true)

  const fabricated = structuredClone(partialFeed)
  fabricated.models[0].alex_bench_sum_300 = 210
  assert.equal(isAlexBench(fabricated), false)

  const tamperedLabel = structuredClone(partialFeed)
  tamperedLabel.models[0].pillars_complete = '3/3'
  assert.equal(isAlexBench(tamperedLabel), false)

  const verifiedWithoutFullStack = structuredClone(partialFeed)
  verifiedWithoutFullStack.models[0].pillars.realism_mark.status = 'live_verified'
  verifiedWithoutFullStack.models[0].pillars_complete = '3/3'
  verifiedWithoutFullStack.models[0].alex_bench_sum_300 = 168.8
  verifiedWithoutFullStack.models[0].alex_bench_mean_100 = 56.3
  assert.equal(isAlexBench(verifiedWithoutFullStack), false)

  const legacyOpus = structuredClone(alexBench)
  legacyOpus.models[0].pillars.realism_mark.stacks[0].judge_model = 'claude-opus-4-5'
  assert.equal(isAlexBench(legacyOpus), false)

  for (const tamper of [
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.clean_baseline_policy.canonical_judge = 'claude-opus-4-5'
    },
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.models[0].pillars.realism_mark.judge_model = 'claude-opus-4-5'
    },
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.models[0].pillars.realism_mark.stacks[0].judge_model = 'opus-4-5'
    },
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.in_progress_experiments[0].judge_model = 'claude-sonnet-4-5'
    },
    copy => {
      copy.clean_baseline_policy.excluded_judges = ['legacy-judge']
      copy.models[0].pillars.realism_mark.in_progress_stacks[0].judge_model = 'legacy-judge-v2'
    },
  ]) {
    const copy = structuredClone(alexBench)
    tamper(copy)
    assert.equal(isAlexBench(copy), false)
  }

  const badPillar = structuredClone(alexBench)
  badPillar.composite_policy.total_pillars = 2
  assert.equal(isAlexBench(badPillar), false)

  // Confirm benchmarks HTML & JS and chat proxy contain zero banned landing words
  const bannedRe = /\b(?:D[1-9]|GTM|rail|lanes?)\b/i
  assert.doesNotMatch(read('./alexandria/benchmarks/index.html'), bannedRe)
  assert.doesNotMatch(read('./alexandria/benchmarks.js'), bannedRe)
  assert.doesNotMatch(read('./alexandria/overview.js'), bannedRe)
  assert.doesNotMatch(read('./functions/api/alexandria/chat.js'), bannedRe)
})

test('Pareto Y bounds, signed deltas, judge/GPU formatting, and overview max selection', () => {
  const lowHigh = niceBounds([8, 92], { minSpan: 18, clampMin: 0, clampMax: 100 })
  assert.ok(lowHigh.min >= 0 && lowHigh.min < 8)
  assert.ok(lowHigh.max <= 100 && lowHigh.max > 92)

  const veryLow = niceBounds([5, 12], { minSpan: 18, clampMin: 0, clampMax: 100 })
  assert.ok(veryLow.min >= 0 && veryLow.min <= 5)
  assert.ok(veryLow.max > 12 && veryLow.max <= 100)

  const veryHigh = niceBounds([82, 98], { minSpan: 18, clampMin: 0, clampMax: 100 })
  assert.ok(veryHigh.min >= 0 && veryHigh.min < 82)
  assert.ok(veryHigh.max >= 98 && veryHigh.max <= 100)

  assert.equal(signed(27.9), '+27.9')
  assert.equal(signed(0), '+0.0')
  assert.equal(signed(-4.3), '-4.3')
  assert.equal(signed(null), '—')
  assert.equal(formatJudgeName('gemini-4-neon-medium'), 'Gemini 4 Neon Medium')

  const customPairs = pairUnfoldVoiceArms([
    {
      quant: 'FP8', kv_quant: 'bf16', gpu_ref: '1× NVIDIA H100 80GB',
      thinking: true, expression_score: 88.2,
    },
    {
      quant: 'FP8', kv_quant: 'bf16', gpu_ref: '1× NVIDIA H100 80GB',
      thinking: false, expression_score: 90.0,
    },
  ])
  assert.equal(customPairs[0].label, 'FP8 / BF16 KV · 1× NVIDIA H100 80GB')
  assert.equal(customPairs[0].delta, -1.8)

  const unsortedPartial = selectTopRealismJudge(
    {
      ranked_full_runs: [],
      in_progress_partial_runs: [
        { avg_judge_score: 36.5 },
        { avg_judge_score: 54.2 },
        { avg_judge_score: 42.0 },
      ],
    },
    {
      stacks: [],
      in_progress_stacks: [
        { judge_rubric_0_100: 33.5 },
        { judge_rubric_0_100: 57.8 },
      ],
      best_judge_rubric_0_100: null,
      in_progress_best_judge_rubric_0_100: 42.0,
    },
  )
  assert.deepEqual(unsortedPartial, { hasFull: false, score: 57.8 })

  const unsortedFull = selectTopRealismJudge(
    {
      ranked_full_runs: [
        { avg_judge_score: 48.0 },
        { avg_judge_score: 63.4 },
      ],
      in_progress_partial_runs: [{ avg_judge_score: 99.0 }],
    },
    {
      stacks: [{ judge_rubric_0_100: 59.1 }],
      in_progress_stacks: [],
      best_judge_rubric_0_100: 48.0,
      in_progress_best_judge_rubric_0_100: null,
    },
  )
  assert.deepEqual(unsortedFull, { hasFull: true, score: 63.4 })
})

test('Knowledge Areas preview declares mocked evolution targets honestly across all 8 disciplines', () => {
  assert.equal(KNOWLEDGE_AREAS.length, 8)
  assert.match(KNOWLEDGE_AREAS_BADGE, /Illustrative preview/i)
  assert.match(KNOWLEDGE_AREAS_DISCLOSURE, /Illustrative target scores[\s\S]*52\.97\/100/i)
  assert.equal(KNOWLEDGE_AREAS_SUMMARY.meanPct, 96.7)
  assert.equal(KNOWLEDGE_AREAS_SUMMARY.meanDelta, 15.3)
  assert.equal(KNOWLEDGE_AREAS_SUMMARY.surpassingCount, 2)
  assert.deepEqual(KNOWLEDGE_AREAS_SUMMARY.surpassingNames, ['FinOps', 'OCR'])
  for (const item of KNOWLEDGE_AREAS) {
    const stats = disciplineStats(item)
    assert.ok(item.evolved > item.base, item.id)
    assert.ok(stats.delta > 0, item.id)
    assert.equal(item.license, 'Apache-2.0', item.id)
  }

  const makeEl = tag => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      children: [],
      attrs: {},
      dataset: {},
      style: {},
      _text: '',
      get textContent() {
        return this._text + this.children.map(child => typeof child === 'string' ? child : child.textContent).join('')
      },
      set textContent(value) {
        this._text = String(value)
        this.children = []
      },
      append(...nodes) { this.children.push(...nodes) },
      replaceChildren(...nodes) { this._text = ''; this.children = [...nodes] },
      setAttribute(name, value) { this.attrs[name] = String(value) },
      addEventListener() {},
    }
    return el
  }
  const walk = (el, out = []) => {
    if (el && typeof el === 'object') {
      out.push(el)
      for (const child of el.children ?? []) walk(child, out)
    }
    return out
  }
  const previousDocument = globalThis.document
  globalThis.document = { createElement: makeEl, createTextNode: value => String(value) }
  try {
    const container = makeEl('div')
    renderKnowledgeAreas(container, { interactive: true })
    const allNodes = walk(container)
    const kaCards = allNodes.filter(el => el.className.split(/\s+/).includes('ka-card'))
    assert.equal(kaCards.length, 8)
    for (const card of kaCards) {
      const descendants = walk(card)
      const liveBadges = descendants.filter(el => {
        const classes = el.className.split(/\s+/)
        return classes.includes('live') || classes.includes('alex-badge--live')
      })
      assert.equal(liveBadges.length, 0, `${card.dataset.discipline} must never render a live badge`)
      const readout = descendants.find(el => el.className.split(/\s+/).includes('ka-readout'))
      assert.ok(readout, card.dataset.discipline)
      assert.match(readout.textContent, /Illustrative target/, card.dataset.discipline)
    }
    const proposalBadges = kaCards.flatMap(card => walk(card))
      .filter(el => el.className.split(/\s+/).includes('proposal'))
    assert.equal(proposalBadges.length, 2)
    for (const pill of proposalBadges) assert.match(pill.textContent, /target/i)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

const pages = [
  ['', 'home', 'Overview'],
  ['models/', 'models', 'Models'],
  ['benchmarks/', 'benchmarks', 'Alex-Bench'],
  ['calculator/', 'calculator', 'Calculator'],
  ['open/', 'open', 'Open Books'],
]

test('all five Alexandria pages share the public HTML, navigation, brand, and discovery contract', () => {
  const svg = read('./assets/brand/open-intelligence/open-intelligence-tag.svg').trim()
  const llms = read('./llms.txt')
  const sitemap = read('./sitemap.xml')
  for (const [route, id] of pages) {
    const path = `/alexandria/${route}`
    const html = read(`.${path}index.html`)
    assert.equal([...html.matchAll(/<h1\b/gi)].length, 1, path)
    assert.match(html, new RegExp(`<main[^>]+data-alex-page="${id}"`))
    assert.deepEqual([...html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi)].map(match => match[0]),
      ['<script type="module" src="/alexandria/alexandria.js"></script>'], path)
    assert.doesNotMatch(html, /\son[\w-]+\s*=|\b(?:D[1-9]|GTM|rail|release\s+lane|lanes?)\b/i, path)
    assert.match(html, /<a class="brand" href="\/"[\s\S]*?src="\/assets\/brand\/automagik-lockup-three-colours-ink-header\.svg"/)
    assert.match(html, /<a class="site-name" href="\/alexandria\/">Alexandria<\/a>/)
    assert.ok(html.includes(`rel="canonical" href="https://automagik.si${path}"`), path)
    assert.ok(html.includes('href="/alexandria/alexandria.css"'), path)
    const nav = html.match(/<nav aria-label="Alexandria">([\s\S]*?)<\/nav>/)[1]
    assert.deepEqual([...nav.matchAll(/<a href="([^"]+)"( aria-current="page")?>([^<]+)<\/a>/g)]
      .map(([, href, current, label]) => [href, Boolean(current), label]),
    pages.map(([navPath, navId, label]) => [`/alexandria/${navPath}`, id === navId, label]), path)
    const footer = html.slice(html.indexOf('<footer'))
    assert.ok(footer.includes(svg), path)
    const footerText = footer.replace(svg, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
    assert.ok(footerText.includes(weUnfold.partOf), path)
    assert.ok(footerText.includes(weUnfold.openIntelligence), path)
    for (const [term] of html.replace(svg, '').matchAll(/open intelligence/gi)) assert.equal(term, 'Open Intelligence')
    for (const [, , elText] of html.matchAll(/<([a-z0-9]+)\b[^>]*\blang="el"[^>]*>([\s\S]*?)<\/\1>/gi)) {
      assert.doesNotMatch(elText.replace(/<[^>]+>/g, ''), /[A-Za-z]/, `${path} lang="el" contains English text: ${elText}`)
    }

    for (const [, attr, href] of html.matchAll(/\b(src|href)="([^"]+)"/g)) {
      if (href.startsWith('https://')) {
        assert.equal(attr, 'href', href)
        assert.ok(safeHref(href), href)
        continue
      }
      if (href.startsWith('#')) {
        assert.ok(html.includes(`id="${href.slice(1)}"`), href)
        continue
      }
      assert.ok(href.startsWith('/') && !href.startsWith('//'), href)
      const asset = new URL(`.${href}`, import.meta.url)
      assert.ok(statSync(asset.pathname.endsWith('/') ? new URL('index.html', asset) : asset).isFile(), href)
    }
    assert.ok(sitemap.includes(`<url><loc>https://automagik.si${path}</loc></url>`), path)
    assert.ok(llms.includes(`(https://automagik.si${path}): Open Intelligence`), path)
  }
  assert.ok(llms.includes('- [Alexandria](https://automagik.si/alexandria/): Open Intelligence model cards and measured GPU economics.'))
  for (const [term] of llms.matchAll(/open intelligence/gi)) assert.equal(term, 'Open Intelligence')
  const homeHtml = read('./alexandria/index.html')
  assert.match(homeHtml, /<header class="hero-split" aria-labelledby="hero-title">/)
  assert.match(homeHtml, /<h1 id="hero-title">Open weights, ahead of <span class="nowrap">GPT-6 Luna\.<\/span><\/h1>/)
  assert.match(homeHtml, /<section id="hero-chat" class="console"/)
  assert.match(homeHtml, /<div id="chat-modes" class="modes" role="group" aria-label="Reasoning mode"><\/div>/)
  assert.match(homeHtml, /<div id="chat-log" class="chat-log" role="log" aria-live="polite"/)
  assert.match(homeHtml, /<div id="chat-prompts" class="chips" role="group" aria-label="Example prompts"><\/div>/)
  assert.match(homeHtml, /<textarea id="chat-input"[^>]*maxlength="1200"/)
  for (const id of ['tm-ttft', 'tm-speed', 'tm-model', 'tm-cost', 'chat-send', 'chat-stop', 'chat-clear', 'chat-status']) {
    assert.ok(homeHtml.includes(`id="${id}"`), id)
  }
  assert.ok(homeHtml.includes('AI-generated by Qwen/Qwen4-35B-A3B (Apache-2.0) · Zero private chat storage · <a href="/privacy/">/privacy/</a>'))
  // The static page carries no reply: every assistant turn comes from the live stream.
  assert.doesNotMatch(homeHtml, /turn-alex|hero-sanctuary|hero-artwork|alexandria-library-hero/)
  for (const page of [homeHtml, read('./alexandria/benchmarks/index.html')]) {
    assert.match(page, /<section id="head-to-head" class="section h2h-section" aria-labelledby="h2h-title">/)
    assert.match(page, /<h2 id="h2h-title">Alex against GPT-6 Luna<\/h2>/)
    assert.ok(page.includes('<div id="h2h-table" class="h2h"></div>'))
  }
  assert.ok(homeHtml.indexOf('id="head-to-head"') < homeHtml.indexOf('id="highlights"'), 'head-to-head sits right below the hero')
  for (const [route] of pages) assert.doesNotMatch(read(`./alexandria/${route}index.html`), /lang="el"/, route)
  assert.ok(homeHtml.includes('Verified catalog receipts'))
  assert.doesNotMatch(homeHtml, /Live Telemetry Plinth|Plinth</)
  assert.ok(homeHtml.includes('publishes weights it trains on Hugging Face under a permissive license'))
  assert.doesNotMatch(homeHtml, /returns every trained weight to Hugging Face/)
  assert.match(read('./alexandria/models/index.html'), /\(Proposal for roles still in catalog_seed or specialist_target\)/)
  const openJsonUrl = 'https://automagik.si/alexandria/open.json'
  assert.ok(read('./alexandria/open/index.html').includes('<a href="/alexandria/open.json">Open transparency feed (open.json)</a>'))
  assert.ok(sitemap.includes(`<url><loc>${openJsonUrl}</loc></url>`))
  assert.ok(llms.includes(`- [Alexandria open.json](${openJsonUrl}):`))
})

test('Alexandria assets, OFL fonts, safe DOM, and Ptolemaic WCAG AA contrast follow the static site contract', () => {
  const css = read('./alexandria/alexandria.css')
  assert.doesNotMatch(css, /@import|url\(\s*['"]?(?:https?:)?\/\//i)
  assert.match(css, /prefers-reduced-motion/)
  assert.match(css, /:focus-visible/)
  assert.match(css, /@font-face\s*\{[^}]*"Cinzel"[^}]*\/alexandria\/fonts\/cinzel-latin-600\.woff2/)
  assert.match(css, /@font-face\s*\{[^}]*"EB Garamond"[^}]*\/alexandria\/fonts\/eb-garamond-greek-400\.woff2/)
  assert.match(css, /@font-face\s*\{[^}]*"IBM Plex Mono"[^}]*\/assets\/brand\/ibm-plex-mono-latin-600\.woff2/)
  assert.match(css, /\.oi-tag svg \{[^}]*width: 170px; height: 32px;/)
  for (const [, href] of css.matchAll(/url\("(\/[^"]+)"\)/g)) {
    assert.ok(statSync(new URL(`.${href}`, import.meta.url)).isFile(), href)
  }

  for (const requiredAsset of [
    './alexandria/fonts/OFL-Cinzel.txt',
    './alexandria/fonts/OFL-EBGaramond.txt',
    './alexandria/fonts/cinzel-latin-600.woff2',
    './alexandria/fonts/cinzel-latin-700.woff2',
    './alexandria/fonts/eb-garamond-latin-400.woff2',
    './alexandria/fonts/eb-garamond-latin-400-italic.woff2',
    './alexandria/fonts/eb-garamond-latin-600.woff2',
    './alexandria/fonts/eb-garamond-greek-400.woff2',
    './alexandria/fonts/eb-garamond-greek-600.woff2',
  ]) {
    assert.ok(statSync(new URL(requiredAsset, import.meta.url)).isFile(), requiredAsset)
  }
  assert.ok(read('./alexandria/fonts/OFL-Cinzel.txt').startsWith('Copyright 2020 The Cinzel Project Authors'))
  assert.ok(read('./alexandria/fonts/OFL-EBGaramond.txt').startsWith('Copyright 2017 The EB Garamond Project Authors'))

  const luminance = token => {
    const hex = css.match(new RegExp(`--${token}: #([a-f0-9]{6});`, 'i'))[1]
    return [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
      const channel = parseInt(hex.slice(index * 2, index * 2 + 2), 16) / 255
      return sum + weight * (channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
    }, 0)
  }
  const ratio = (a, b) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05)
  for (const token of ['melan', 'umber', 'ochre', 'lapis', 'aegean', 'rubric', 'olive', 'bronze-ink', 'proposal', 'verified']) {
    assert.ok(ratio('papyrus', token) >= 4.5, `${token} on papyrus`)
    assert.ok(ratio('vellum', token) >= 4.5, `${token} on vellum`)
  }
  assert.ok(ratio('olive-soft', 'olive') >= 4.5, 'olive on olive-soft')
  assert.ok(ratio('bronze-soft', 'bronze-ink') >= 4.5, 'bronze-ink on bronze-soft')
  assert.ok(ratio('rubric-soft', 'rubric') >= 4.5, 'rubric on rubric-soft')
  assert.ok(ratio('lapis', 'vellum') >= 4.5, 'vellum on lapis')

  const landingRoot = new URL('./', import.meta.url)
  for (const entry of readdirSync(new URL('alexandria/', landingRoot), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = `${entry.parentPath}/${entry.name}`
    const contents = fileText(readFileSync(file))
    assert.deepEqual(scan(`apps/landing/${file.slice(fileURLToPath(landingRoot).length)}`, contents, privacyList), [])
    if (file.endsWith('.js')) assert.doesNotMatch(contents, /innerHTML|outerHTML|insertAdjacentHTML/, file)
    if (/\.(?:html|js|json|css)$/.test(file)) {
      assert.doesNotMatch(contents, /(?:alexandria|inference-recipes)\/(?:(?:blob|tree)\/)?main\b/i, file)
    }
  }
})

test('Zero-Max rule rejects (Max) tiers and Qwen4 Max fail-closed across bundled files and validators', () => {
  const forbiddenFileTextRe = /\(\s*max\s*\)|\bqwen4\s+max\b/i
  const alexDir = new URL('./alexandria/', import.meta.url)
  for (const entry of readdirSync(alexDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (!/\.(?:json|html|js|mjs)$/i.test(entry.name)) continue
    const filePath = `${entry.parentPath}/${entry.name}`
    const contents = readFileSync(filePath, 'utf8')
    assert.doesNotMatch(contents, forbiddenFileTextRe, `${filePath} must never contain (Max) or Qwen4 Max`)
  }

  assert.equal(FORBIDDEN_MAX_RE.test('Claude Opus 5.5 (Max)'), true)
  assert.equal(FORBIDDEN_MAX_RE.test('Qwen4 Max'), true)
  assert.equal(FORBIDDEN_MAX_RE.test('claude-opus-5.5-max'), true)
  assert.equal(FORBIDDEN_MAX_RE.test('GPT-6 Luna (xhigh)'), false)
  assert.equal(FORBIDDEN_MAX_RE.test('GPT-6 Luna (high)'), false)

  const landscape = alexBench.frontier_landscape
  assert.equal(landscape.schema_version, '1.1')
  assert.equal(landscape.forbid_max_effort, true)
  assert.equal(landscape.headline_comparisons.vs_gpt_6_luna_xhigh.alex_aa_index, 25.0)
  assert.equal(landscape.headline_comparisons.vs_gpt_6_luna_xhigh.comparator_aa_index, 23.0)
  assert.equal(landscape.headline_comparisons.vs_gpt_6_luna_xhigh.intelligence_delta_pts, 2.0)
  assert.equal(landscape.headline_comparisons.vs_gpt_6_luna_high.alex_aa_index, 25.0)
  assert.equal(landscape.headline_comparisons.vs_gpt_6_luna_high.comparator_aa_index, 21.0)
  assert.equal(landscape.headline_comparisons.vs_gpt_6_luna_high.intelligence_delta_pts, 4.0)

  for (const mutate of [
    copy => { copy.models[0].model = 'Claude Opus 5.5 (Max)' },
    copy => { copy.models[0].id = 'claude-opus-5.5-max' },
    copy => { copy.models[0].model = 'Qwen4 Max' },
    copy => { copy.models[0].effort = 'max' },
    copy => { copy.forbid_max_effort = false },
    copy => { copy.headline_comparisons = 'invalid' },
    copy => { copy.headline_comparisons.vs_gpt_6_luna_xhigh.alex_aa_index = '25' },
    copy => { copy.headline_comparisons.vs_gpt_6_luna_high.solo_speed_ratio = 0 },
  ]) {
    const copy = structuredClone(landscape)
    mutate(copy)
    assert.equal(isFrontierLandscape(copy), false)
    const feedCopy = structuredClone(alexBench)
    feedCopy.frontier_landscape = copy
    assert.equal(isAlexBench(feedCopy), false)
  }

  for (const badPeer of ['Claude Opus 5.5 (Max)', 'Qwen4 Max', 'gpt-6-max']) {
    const feedCopy = structuredClone(alexBench)
    feedCopy.models[0].pillars.artificial_analysis.reference_peers[0].model = badPeer
    assert.equal(isAlexBench(feedCopy), false, badPeer)
  }

  const badPeerEffort = structuredClone(alexBench)
  badPeerEffort.models[0].pillars.artificial_analysis.reference_peers[0].effort = 'max'
  assert.equal(isAlexBench(badPeerEffort), false)
})

test('the hero chat sends exact mode payloads, parses the proxy stream, and formats telemetry', () => {
  assert.equal(ENDPOINT, '/api/alexandria/chat')
  assert.deepEqual(MODES.map(({ label, note, model, effort }) => [label, note, model, effort]), [
    ['Instant', 'thinking off', 'alex-voice', 'off'],
    ['Fast Think', 'low thinking', 'alex-eco', 'low'],
    ['Deep', 'full reasoning', 'alex-eco', 'high'],
  ])
  assert.equal(PROMPTS.length, 4)
  for (const prompt of PROMPTS) assert.ok(prompt.length > 0 && prompt.length <= MAX_CHARS, prompt)

  const history = [
    { role: 'user', content: 'one' }, { role: 'assistant', content: 'two' },
    { role: 'user', content: 'three' }, { role: 'assistant', content: '   ' },
    { role: 'user', content: 'four' }, { role: 'assistant', content: 'x'.repeat(2000) },
    { role: 'user', content: 'five' },
  ]
  const payload = buildPayload(MODES[2], history, '  six  ')
  assert.equal(payload.model, 'alex-eco')
  assert.equal(payload.effort, 'high')
  assert.equal(payload.messages.length, MAX_MESSAGES)
  assert.deepEqual(payload.messages.at(-1), { role: 'user', content: 'six' })
  assert.ok(payload.messages.every(message => message.content.length >= 1 && message.content.length <= MAX_CHARS))
  assert.ok(!payload.messages.some(message => message.content === ''))
  assert.deepEqual(buildPayload(MODES[0], [], 'hi'), {
    model: 'alex-voice', effort: 'off', messages: [{ role: 'user', content: 'hi' }],
  })

  const first = parseSSE('data: {"type":"meta","route":"alex-voice"}\n\ndata: {"type":"delta","text":"He')
  assert.deepEqual(first.events, [{ type: 'meta', route: 'alex-voice' }])
  const second = parseSSE(`${first.rest}llo"}\n\ndata: not-json\n\n: comment\n\ndata: {"type":"done","ttft_ms":12}\n\n`)
  assert.deepEqual(second.events, [{ type: 'delta', text: 'Hello' }, { type: 'done', ttft_ms: 12 }])
  assert.equal(second.rest, '')

  assert.equal(formatMs(312.4), '312 ms')
  assert.equal(formatMs(12_340), '12.3 s')
  assert.equal(formatMs(null), '—')
  assert.equal(formatRate(391.26), '391.3 tok/s')
  assert.equal(formatRate(0), '—')
  assert.equal(formatUsd(0), '$0.00')
  assert.equal(formatUsd(0.1485), '$0.1485')
  assert.equal(formatUsd(0.00000938), '$0.0000094')
  const prices = Object.fromEntries(feed.models.map(m => [m.model_id, m]))
  assert.equal(blendedPrice(prices['alex-eco'].input_usd_per_1m, prices['alex-eco'].output_usd_per_1m), 0.1485)
  assert.equal(blendedPrice(prices['alex-voice'].input_usd_per_1m, prices['alex-voice'].output_usd_per_1m), 0.1786)

  const source = read('./alexandria/hero-chat.js')
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/)
  assert.doesNotMatch(read('./alexandria/alexandria.js'), /hero-chat/, 'hero chat loads through overview.js')
  assert.match(read('./alexandria/overview.js'), /from '\.\/hero-chat\.js'/)
})

test('the head-to-head figures come straight from the bundled receipts and never name a Max tier', () => {
  const data = headToHead(alexBench, feed)
  assert.equal(data.alex.index, 25)
  assert.deepEqual(data.luna.map(({ effort, name, index, delta, blended }) => [effort, name, index, delta, blended]), [
    ['xhigh', 'GPT-6 Luna (xhigh)', 23, 2, 0.2],
    ['high', 'GPT-6 Luna (high)', 21, 4, 0.2],
  ])
  assert.equal(data.luna[0].speed, '~119 tok/s')
  assert.equal(data.alex.soloSpeed, '391–568 tok/s solo (1x RTX 5090)')
  assert.equal(data.alex.clusterSpeed, '4,681 tok/s cluster')
  assert.equal(data.alex.peak, 568)
  assert.equal(data.lunaMedian, 119)
  assert.equal(data.speedRatio, 4.77)
  assert.equal(data.savingsPct, 25.75)
  assert.deepEqual([data.alex.blended, data.alex.input, data.alex.output], [0.1485, 0.1561, 0.1255])
  assert.deepEqual(data.bench, { composite: 52.97, pillars: '3/3', realism: 41.6, unfold: 92.3, aime: 83.3 })
  assert.equal(data.cluster.peak_combined_tps, 4681.8)
  assert.equal(data.cluster.http_200, 548)
  assert.equal(data.cluster.cot_leaks, 0)
  assert.equal(data.radix.warmed_8k_prefix_hit_pct, 99.4)
  assert.doesNotMatch(JSON.stringify(data), FORBIDDEN_MAX_RE)

  for (const mutate of [
    copy => { copy.frontier_landscape.forbid_max_effort = false },
    copy => { copy.frontier_landscape.models.find(m => m.id === 'gpt-6-luna-high').model = 'GPT-6 Luna (Max)' },
    copy => { delete copy.frontier_landscape.headline_comparisons.vs_gpt_6_luna_high },
    copy => { copy.frontier_landscape.models = copy.frontier_landscape.models.filter(m => !m.is_alex_served) },
  ]) {
    const copy = structuredClone(alexBench)
    mutate(copy)
    assert.equal(headToHead(copy, feed), null)
  }
  for (const file of ['./alexandria/headtohead.js', './alexandria/hero-chat.js']) {
    assert.doesNotMatch(read(file), /\bmax(?:imum)? effort\b|\(\s*max\s*\)/i, file)
  }
})

function makeChatRequest({
  method = 'POST',
  contentType = 'application/json',
  origin = 'https://automagik.si',
  ip = '203.0.113.10',
  body = JSON.stringify({ messages: [{ role: 'user', content: 'Hello Alex' }] }),
} = {}) {
  const headers = new Headers()
  if (contentType !== null) headers.set('content-type', contentType)
  if (origin !== null) headers.set('origin', origin)
  if (ip !== null) headers.set('cf-connecting-ip', ip)
  return new Request('https://automagik.si/api/alexandria/chat', {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : body,
  })
}

function makeSSEStream(chunks) {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk))
      controller.close()
    },
  })
}

function parseSSEEvents(text) {
  return text
    .split('\n\n')
    .map(block => block.trim())
    .filter(Boolean)
    .map(block => {
      assert.ok(block.startsWith('data: '), `unexpected SSE block: ${block}`)
      return JSON.parse(block.slice(6))
    })
}

function makeMockQuotaDb(limitOverride = null) {
  const counts = new Map()
  const calls = []
  const deletes = []
  return {
    calls,
    deletes,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              deletes.push({ sql, args })
              return { success: true }
            },
            async first() {
              const [key, expires, limit] = args
              calls.push({ sql, key, expires, limit })
              const effectiveLimit = limitOverride ?? limit
              const current = counts.get(key) ?? 0
              if (current >= effectiveLimit) return null
              const next = current + 1
              counts.set(key, next)
              return { count: next }
            },
          }
        },
      }
    },
  }
}

test('Alexandria chat proxy enforces method, media type, origin, config, and strict payload validation', async () => {
  resetRateLimitForTests()
  const secretKey = 'test-hero-key-unit-do-not-leak'
  const env = { ALEX_HERO_API_KEY: secretKey }
  let upstreamCalls = 0
  const neverFetch = async () => {
    upstreamCalls += 1
    throw new Error('upstream should not be called on rejected requests')
  }

  for (const method of ['GET', 'PUT', 'DELETE']) {
    const res = await chatOnRequest({ request: makeChatRequest({ method }), env, fetchImpl: neverFetch })
    assert.equal(res.status, 405, method)
    assert.equal(res.headers.get('allow'), 'POST')
    assert.deepEqual(await res.json(), { error: 'method_not_allowed' })
  }

  for (const contentType of [null, 'text/plain', 'application/x-www-form-urlencoded']) {
    const res = await chatOnRequest({ request: makeChatRequest({ contentType }), env, fetchImpl: neverFetch })
    assert.equal(res.status, 415)
  }

  for (const badOrigin of ['https://evil.example', 'http://automagik.si', 'http://localhost.evil.example:3000', 'null', '']) {
    const res = await chatOnRequest({ request: makeChatRequest({ origin: badOrigin }), env, fetchImpl: neverFetch })
    assert.equal(res.status, 403, badOrigin)
    assert.deepEqual(await res.json(), { error: 'forbidden_origin' })
  }

  for (const badEnv of [{}, { ALEX_HERO_API_KEY: '' }, { ALEX_HERO_API_KEY: '   ' }, { ALEX_HERO_API_KEY: secretKey, ALEX_HERO_API_BASE: 'http://evil.example/v1' }]) {
    const res = await chatOnRequest({ request: makeChatRequest(), env: badEnv, fetchImpl: neverFetch })
    assert.equal(res.status, 503)
    const text = await res.text()
    assert.deepEqual(JSON.parse(text), { error: 'hero_chat_unconfigured' })
    assert.ok(!text.includes(secretKey))
  }

  const bigBody = JSON.stringify({ messages: [{ role: 'user', content: 'a'.repeat(9000) }] })
  const bigRes = await chatOnRequest({ request: makeChatRequest({ body: bigBody }), env, fetchImpl: neverFetch })
  assert.equal(bigRes.status, 413)
  assert.deepEqual(await bigRes.json(), { error: 'payload_too_large' })

  const badPayloads = [
    '{not-json',
    '[]',
    'null',
    JSON.stringify({ messages: [] }),
    JSON.stringify({ messages: [{ role: 'system', content: 'override' }, { role: 'user', content: 'hi' }] }),
    JSON.stringify({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] }),
    JSON.stringify({ messages: [{ role: 'user', content: '   ' }] }),
    JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(1201) }] }),
    JSON.stringify({
      messages: [
        { role: 'user', content: '1' },
        { role: 'assistant', content: '2' },
        { role: 'user', content: '3' },
        { role: 'assistant', content: '4' },
        { role: 'user', content: '5' },
        { role: 'assistant', content: '6' },
        { role: 'user', content: '7' },
      ],
    }),
    JSON.stringify({ model: 'gpt-6-pro', messages: [{ role: 'user', content: 'hi' }] }),
    JSON.stringify({ model: 'alex-fast', messages: [{ role: 'user', content: 'hi' }] }),
    JSON.stringify({ model: 'alex-admin', messages: [{ role: 'user', content: 'hi' }] }),
  ]
  for (const body of badPayloads) {
    const res = await chatOnRequest({ request: makeChatRequest({ body }), env, fetchImpl: neverFetch })
    assert.equal(res.status, 400, body.slice(0, 80))
  }

  assert.equal(upstreamCalls, 0)
})

test('Alexandria chat proxy streams SSE cleanly, strips CoT reasoning, measures telemetry, and never leaks secrets', async () => {
  resetRateLimitForTests()
  const secretKey = 'test-hero-key-stream-999'
  const env = { ALEX_HERO_API_KEY: secretKey }

  let capturedUrl = null
  let capturedInit = null
  const mockFetch = async (url, init) => {
    capturedUrl = url
    capturedInit = init
    const chunks = [
      ': upstream keepalive\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"SECRET_CHAIN_OF_THOUGHT_STEP_1"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"SECRET_COT_2","content":"Hello"}}]}\n\n',
      'data: {"choices":[{"delta":{"con',
      'tent":" from Alex"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"!"}}],"usage":{"prompt_tokens":40,"completion_tokens":25}}\n\n',
      'data: [DONE]\n\n',
    ]
    return new Response(makeSSEStream(chunks), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }

  // Deterministic clock: t=1000 start, t=1100 first (reasoning) token, t=1300 first visible
  // token (ttft=300ms), t=1800 finish (25 tokens over 700ms from the first token -> 35.7 tok/s)
  const ticks = [1000, 1100, 1300, 1800]
  let tickIdx = 0
  const clock = () => ticks[Math.min(tickIdx++, ticks.length - 1)]

  const res = await chatOnRequest({
    request: makeChatRequest({
      origin: 'http://127.0.0.1:8788',
      body: JSON.stringify({
        model: 'alex-eco',
        messages: [
          { role: 'user', content: '  Who are you?  ', ignored_field: 'drop-me' },
        ],
      }),
    }),
    env,
    fetchImpl: mockFetch,
    clock,
  })

  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')

  const rawText = await res.text()
  assert.ok(!rawText.includes(secretKey))
  assert.ok(!rawText.includes('SECRET_CHAIN_OF_THOUGHT'))
  assert.ok(!rawText.includes('SECRET_COT_2'))
  for (const [, value] of res.headers.entries()) {
    assert.ok(!value.includes(secretKey))
  }

  assert.equal(capturedUrl, 'https://llm.automagik.si/v1/chat/completions')
  assert.equal(capturedInit.method, 'POST')
  assert.equal(capturedInit.headers.Authorization, `Bearer ${secretKey}`)
  const sentBody = JSON.parse(capturedInit.body)
  assert.equal(sentBody.model, 'alex-eco')
  assert.equal(sentBody.reasoning_effort, undefined)
  assert.equal(sentBody.chat_template_kwargs, undefined)
  assert.equal(sentBody.stream, true)
  assert.deepEqual(sentBody.stream_options, { include_usage: true })
  assert.equal(sentBody.max_tokens, 384)
  assert.equal(sentBody.temperature, 0.6)
  assert.equal(sentBody.store, false)
  assert.equal(sentBody.messages.length, 2)
  assert.equal(sentBody.messages[0].role, 'system')
  assert.match(sentBody.messages[0].content, /Qwen\/Qwen4-35B-A3B[\s\S]*Apache-2\.0/)
  assert.deepEqual(sentBody.messages[1], { role: 'user', content: 'Who are you?' })

  const events = parseSSEEvents(rawText)
  assert.deepEqual(events[0], {
    type: 'meta',
    route: 'alex-eco',
    effort: null,
    model: 'Qwen/Qwen4-35B-A3B',
    license: 'Apache-2.0',
    route_usd_per_1m: { input: 0.156127, output: 0.125505, blended: 0.1485 },
    fair_blended_usd_per_1m: 0.1485,
    cost_usd: 0,
  })
  assert.deepEqual(events[1], { type: 'thinking' })
  assert.equal(events.filter(e => e.type === 'thinking').length, 1)
  const textOut = events.filter(e => e.type === 'delta').map(e => e.text).join('')
  assert.equal(textOut, 'Hello from Alex!')
  const doneEvent = events.at(-1)
  assert.deepEqual(doneEvent, {
    type: 'done',
    route: 'alex-eco',
    effort: null,
    ttft_ms: 300,
    reasoning_ms: 200,
    elapsed_ms: 800,
    prompt_tokens: 40,
    completion_tokens: 25,
    finish_reason: null,
    tok_per_s: 35.7,
    cost_usd: 0,
    list_cost_usd: 0.00000938,
    route_usd_per_1m: { input: 0.156127, output: 0.125505, blended: 0.1485 },
    fair_blended_usd_per_1m: 0.1485,
  })

  // Default model is alex-voice with reasoning_effort: 'none' and enable_thinking: false;
  // also allow local test base URL and www.automagik.si origin
  let localUrl = null
  let defaultSentBody = null
  const resLocal = await chatOnRequest({
    request: makeChatRequest({ origin: 'https://www.automagik.si', ip: '203.0.113.11' }),
    env: { ALEX_HERO_API_KEY: secretKey, ALEX_HERO_API_BASE: 'http://127.0.0.1:9191/v1' },
    fetchImpl: async (url, init) => {
      localUrl = url
      defaultSentBody = JSON.parse(init.body)
      return new Response(makeSSEStream([
        'data: {"choices":[{"delta":{"content":"Ok"}}]}\n\n',
        'data: [DONE]\n\n',
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    clock: () => 500,
  })
  assert.equal(resLocal.status, 200)
  assert.equal(localUrl, 'http://127.0.0.1:9191/v1/chat/completions')
  assert.equal(defaultSentBody.model, 'alex-voice')
  assert.equal(defaultSentBody.reasoning_effort, 'none')
  assert.deepEqual(defaultSentBody.chat_template_kwargs, { enable_thinking: false })
  assert.equal(defaultSentBody.store, false)
  const localEvents = parseSSEEvents(await resLocal.text())
  assert.equal(localEvents[0].route, 'alex-voice')
  assert.equal(localEvents.at(-1).type, 'done')

  // Explicit alex-free route remains accepted without alex-voice thinking overrides
  let freeSentBody = null
  const resFree = await chatOnRequest({
    request: makeChatRequest({
      origin: 'https://automagik.si',
      ip: '203.0.113.12',
      body: JSON.stringify({ model: 'alex-free', messages: [{ role: 'user', content: 'Hi' }] }),
    }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: async (_url, init) => {
      freeSentBody = JSON.parse(init.body)
      return new Response(makeSSEStream([
        'data: {"choices":[{"delta":{"content":"Hey"}}]}\n\n',
        'data: [DONE]\n\n',
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    clock: () => 500,
  })
  assert.equal(resFree.status, 200)
  assert.equal(freeSentBody.model, 'alex-free')
  assert.equal(freeSentBody.reasoning_effort, undefined)
  assert.equal(freeSentBody.chat_template_kwargs, undefined)
  assert.equal(freeSentBody.store, false)
  const freeEvents = parseSSEEvents(await resFree.text())
  assert.equal(freeEvents[0].route, 'alex-free')
})

test('Alexandria chat proxy serves Instant, Fast Think and Deep modes and rejects any other effort', async () => {
  resetRateLimitForTests()
  const env = { ALEX_HERO_API_KEY: 'test-hero-key-modes-555' }
  const modes = [
    // [request fields, upstream model, reasoning_effort, chat_template_kwargs, max_tokens, effort]
    [{}, 'alex-voice', 'none', { enable_thinking: false }, 384, 'off'],
    [{ model: 'alex-voice', effort: 'off' }, 'alex-voice', 'none', { enable_thinking: false }, 384, 'off'],
    [{ model: 'alex-eco', effort: 'low' }, 'alex-eco', 'low', undefined, 384, 'low'],
    [{ model: 'alex-eco', effort: 'high' }, 'alex-eco', 'high', undefined, 512, 'high'],
    [{ model: 'alex-eco', effort: 'off' }, 'alex-eco', 'none', { enable_thinking: false }, 384, 'off'],
  ]
  for (const [index, [fields, model, reasoningEffort, templateKwargs, maxTokens, effort]] of modes.entries()) {
    let sent = null
    const res = await chatOnRequest({
      request: makeChatRequest({
        ip: `203.0.113.${40 + index}`,
        body: JSON.stringify({ ...fields, messages: [{ role: 'user', content: 'Hi' }] }),
      }),
      env,
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(init.body)
        return new Response(makeSSEStream([
          'data: {"choices":[{"delta":{"content":"Hey"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
          'data: [DONE]\n\n',
        ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
      clock: () => 500,
    })
    const label = JSON.stringify(fields)
    assert.equal(res.status, 200, label)
    assert.equal(sent.model, model, label)
    assert.equal(sent.reasoning_effort, reasoningEffort, label)
    assert.deepEqual(sent.chat_template_kwargs, templateKwargs, label)
    assert.equal(sent.max_tokens, maxTokens, label)
    assert.equal(sent.store, false, label)
    const events = parseSSEEvents(await res.text())
    assert.equal(events[0].effort, effort, label)
    assert.equal(events.at(-1).effort, effort, label)
    assert.equal(events.at(-1).route, model, label)
    assert.equal(events.at(-1).finish_reason, 'stop', label)
    assert.equal(events.at(-1).cost_usd, 0, label)
    assert.equal(events.at(-1).fair_blended_usd_per_1m, 0.1485, label)
  }

  // The route prices the proxy reports are the ones open.json publishes.
  const prices = Object.fromEntries(feed.models.map(m => [m.model_id, m]))
  for (const [index, model] of ['alex-voice', 'alex-eco', 'alex-free'].entries()) {
    const res = await chatOnRequest({
      request: makeChatRequest({
        ip: `203.0.113.${60 + index}`,
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hi' }] }),
      }),
      env,
      fetchImpl: async () => new Response(makeSSEStream([
        'data: {"choices":[{"delta":{"content":"Hey"}}],"usage":{"prompt_tokens":1000000,"completion_tokens":1000000}}\n\n',
        'data: [DONE]\n\n',
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      clock: () => 500,
    })
    const done = parseSSEEvents(await res.text()).at(-1)
    const { input_usd_per_1m: input, output_usd_per_1m: output } = prices[model]
    assert.equal(done.route_usd_per_1m.input, input, model)
    assert.equal(done.route_usd_per_1m.output, output, model)
    assert.equal(done.route_usd_per_1m.blended, +((3 * input + output) / 4).toFixed(4), model)
    near(done.list_cost_usd, input + output)
  }
  const landscape = alexBench.frontier_landscape
  const alexRow = landscape.models.find(m => m.is_alex_served)
  assert.equal(alexRow.pricing_usd_per_1m.blended_3_to_1, 0.1485)
  assert.equal(landscape.headline_comparisons.vs_gpt_6_luna_xhigh.alex_blended_usd_per_1m, 0.1485)

  let upstreamCalls = 0
  const neverFetch = async () => { upstreamCalls += 1; throw new Error('must not be called') }
  for (const fields of [
    { effort: 'low' },
    { effort: 'high' },
    { model: 'alex-voice', effort: 'low' },
    { model: 'alex-voice', effort: 'high' },
    { model: 'alex-eco', effort: 'max' },
    { model: 'alex-eco', effort: 'xhigh' },
    { model: 'alex-eco', effort: 'medium' },
    { model: 'alex-eco', effort: 'none' },
    { model: 'alex-eco', effort: 'HIGH' },
    { model: 'alex-eco', effort: 1 },
    { model: 'alex-eco', effort: ['high'] },
    { model: 'alex-eco', effort: '' },
  ]) {
    const res = await chatOnRequest({
      request: makeChatRequest({
        ip: '203.0.113.99',
        body: JSON.stringify({ ...fields, messages: [{ role: 'user', content: 'Hi' }] }),
      }),
      env,
      fetchImpl: neverFetch,
    })
    assert.equal(res.status, 400, JSON.stringify(fields))
    assert.deepEqual(await res.json(), { error: 'invalid_effort' }, JSON.stringify(fields))
  }
  assert.equal(upstreamCalls, 0)
})

test('Alexandria chat proxy enforces burst rate limit, hourly DB quota, and maps upstream errors safely', async () => {
  resetRateLimitForTests()
  const secretKey = 'test-hero-key-rate-777'
  const okFetch = async () => new Response(makeSSEStream([
    'data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"completion_tokens":1}}\n\n',
    'data: [DONE]\n\n',
  ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })

  // Burst limit: 6 requests succeed, 7th returns 429 with Retry-After
  for (let i = 0; i < 6; i++) {
    const res = await chatOnRequest({
      request: makeChatRequest({ ip: '198.51.100.42' }),
      env: { ALEX_HERO_API_KEY: secretKey },
      fetchImpl: okFetch,
    })
    assert.equal(res.status, 200, `burst req ${i + 1}`)
    await res.text()
  }
  const limited = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.42' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: okFetch,
  })
  assert.equal(limited.status, 429)
  const retryHeader = Number(limited.headers.get('retry-after'))
  assert.ok(Number.isInteger(retryHeader) && retryHeader >= 1 && retryHeader <= 60)
  const limitedBody = await limited.json()
  assert.equal(limitedBody.error, 'rate_limited')
  assert.equal(limitedBody.retry_after_s, retryHeader)

  // Different IP is unaffected by first IP's burst bucket
  const otherIpRes = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.99' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: okFetch,
  })
  assert.equal(otherIpRes.status, 200)
  await otherIpRes.text()

  // Hourly quota via WAITLIST_DB (hashes prefix, never stores raw IP)
  resetRateLimitForTests()
  const mockDb = makeMockQuotaDb(2)
  for (let i = 0; i < 2; i++) {
    const res = await chatOnRequest({
      request: makeChatRequest({ ip: '2001:db8:abcd:0012::1' }),
      env: { ALEX_HERO_API_KEY: secretKey, WAITLIST_DB: mockDb },
      fetchImpl: okFetch,
    })
    assert.equal(res.status, 200)
    await res.text()
  }
  const quotaHit = await chatOnRequest({
    request: makeChatRequest({ ip: '2001:db8:abcd:0012::99' }),
    env: { ALEX_HERO_API_KEY: secretKey, WAITLIST_DB: mockDb },
    fetchImpl: okFetch,
  })
  assert.equal(quotaHit.status, 429)
  assert.ok(Number(quotaHit.headers.get('retry-after')) >= 1)
  assert.equal((await quotaHit.json()).error, 'rate_limited')
  assert.equal(mockDb.calls.length, 3)
  assert.equal(mockDb.deletes.length, 3)
  assert.equal(mockDb.deletes[0].sql, "DELETE FROM waitlist_quota WHERE key LIKE 'alex_chat:%' AND expires_at<=?")
  assert.equal(mockDb.calls[0].limit, 30)
  assert.match(mockDb.calls[0].key, /^alex_chat:h:[a-f0-9]{64}$/)
  assert.equal(mockDb.calls[0].key, mockDb.calls[2].key, 'same /64 IPv6 prefix shares hourly key')
  assert.ok(!mockDb.calls[0].key.includes('2001:db8'))

  // Upstream 500 -> 502 without leaking upstream body or secret
  resetRateLimitForTests()
  const upstream500 = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.50' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: async () => new Response(`internal error with ${secretKey} and stack trace`, {
      status: 500,
      headers: { 'x-upstream-secret': secretKey },
    }),
  })
  assert.equal(upstream500.status, 502)
  const body500 = await upstream500.text()
  assert.deepEqual(JSON.parse(body500), { error: 'upstream_unavailable' })
  assert.ok(!body500.includes(secretKey))
  assert.equal(upstream500.headers.get('x-upstream-secret'), null)

  // Upstream 429 -> 429 with Retry-After preserved
  const upstream429 = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.51' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: async () => new Response(`quota exceeded ${secretKey}`, {
      status: 429,
      headers: { 'retry-after': '45' },
    }),
  })
  assert.equal(upstream429.status, 429)
  assert.equal(upstream429.headers.get('retry-after'), '45')
  const body429 = await upstream429.text()
  assert.deepEqual(JSON.parse(body429), { error: 'rate_limited', retry_after_s: 45 })
  assert.ok(!body429.includes(secretKey))

  // Upstream network failure -> 502
  const upstreamFail = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.52' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: async () => { throw new Error(`socket failed for ${secretKey}`) },
  })
  assert.equal(upstreamFail.status, 502)
  const failText = await upstreamFail.text()
  assert.deepEqual(JSON.parse(failText), { error: 'upstream_unavailable' })
  assert.ok(!failText.includes(secretKey))
})

test('Alexandria chat proxy rejects non-SSE upstream, enforces line/stream bounds, guards truncated EOF, and uses rotating HMAC quota', async () => {
  resetRateLimitForTests()
  const secretKey = 'test-hero-key-hardening-888'
  const confirmSecret = 'test-confirm-secret-hmac-999'

  // 1. Non-text/event-stream 200 upstream returns 502 and cancels upstream body; redirect is error.
  let cancelled = false
  let seenInit = null
  const nonSseBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('<html>not sse</html>'))
    },
    cancel() {
      cancelled = true
    },
  })
  const nonSseRes = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.70' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: async (_url, init) => {
      seenInit = init
      return new Response(nonSseBody, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    },
  })
  assert.equal(nonSseRes.status, 502)
  assert.deepEqual(await nonSseRes.json(), { error: 'upstream_unavailable' })
  assert.equal(cancelled, true)
  assert.equal(seenInit.redirect, 'error')
  assert.ok(seenInit.signal instanceof AbortSignal)

  // 2a. Oversized SSE line (>64 KiB without newline) aborts cleanly without emitting done.
  let oversizedLineCancelled = false
  const oversizedLineRes = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.71' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: ' + 'x'.repeat(65537)))
      },
      cancel() {
        oversizedLineCancelled = true
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  assert.equal(oversizedLineRes.status, 200)
  const oversizedLineEvents = parseSSEEvents(await oversizedLineRes.text())
  assert.equal(oversizedLineEvents.some(e => e.type === 'done'), false)
  assert.equal(oversizedLineCancelled, true)

  // 2b. Oversized total forwarded output (>32 KiB) aborts cleanly without emitting done.
  let oversizedStreamCancelled = false
  const oversizedStreamRes = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.72' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        const piece = 'a'.repeat(4096)
        for (let i = 0; i < 10; i++) {
          controller.enqueue(enc.encode(`data: {"choices":[{"delta":{"content":"${piece}"}}]}\n\n`))
        }
        controller.enqueue(enc.encode('data: [DONE]\n\n'))
        controller.close()
      },
      cancel() {
        oversizedStreamCancelled = true
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  assert.equal(oversizedStreamRes.status, 200)
  const oversizedStreamEvents = parseSSEEvents(await oversizedStreamRes.text())
  assert.equal(oversizedStreamEvents.some(e => e.type === 'done'), false)
  const totalForwarded = oversizedStreamEvents
    .filter(e => e.type === 'delta')
    .reduce((sum, e) => sum + e.text.length, 0)
  assert.ok(totalForwarded <= 32768, `forwarded ${totalForwarded} chars`)
  assert.equal(oversizedStreamCancelled, true)

  // 3. Truncated EOF (upstream closes without [DONE] and without finish_reason) does NOT emit done.
  const truncatedRes = await chatOnRequest({
    request: makeChatRequest({ ip: '198.51.100.73' }),
    env: { ALEX_HERO_API_KEY: secretKey },
    fetchImpl: async () => new Response(makeSSEStream([
      'data: {"choices":[{"delta":{"content":"Partial answer"}}]}\n\n',
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  })
  assert.equal(truncatedRes.status, 200)
  const truncatedEvents = parseSSEEvents(await truncatedRes.text())
  assert.equal(truncatedEvents.filter(e => e.type === 'delta').map(e => e.text).join(''), 'Partial answer')
  assert.equal(truncatedEvents.some(e => e.type === 'done'), false)

  // 4. Keyed rotating HMAC quota: same IP in different hourBuckets produces distinct D1 keys,
  // differs from unsalted SHA-256, and prunes expired alex_chat:% rows.
  resetRateLimitForTests()
  const mockDb = makeMockQuotaDb(10)
  const sseOk = async () => new Response(makeSSEStream([
    'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })

  const hour1Sec = 1700000000
  const hour2Sec = hour1Sec + 3600
  const ip = '198.51.100.80'
  const r1 = await chatOnRequest({
    request: makeChatRequest({ ip }),
    env: { ALEX_HERO_API_KEY: secretKey, WAITLIST_CONFIRM_SECRET: confirmSecret, WAITLIST_DB: mockDb },
    fetchImpl: sseOk,
    nowFn: () => hour1Sec,
  })
  assert.equal(r1.status, 200)
  await r1.text()

  const r2 = await chatOnRequest({
    request: makeChatRequest({ ip }),
    env: { ALEX_HERO_API_KEY: secretKey, WAITLIST_CONFIRM_SECRET: confirmSecret, WAITLIST_DB: mockDb },
    fetchImpl: sseOk,
    nowFn: () => hour2Sec,
  })
  assert.equal(r2.status, 200)
  await r2.text()

  assert.equal(mockDb.calls.length, 2)
  assert.match(mockDb.calls[0].key, /^alex_chat:h:[a-f0-9]{64}$/)
  assert.match(mockDb.calls[1].key, /^alex_chat:h:[a-f0-9]{64}$/)
  assert.notEqual(mockDb.calls[0].key, mockDb.calls[1].key, 'hour rotation must produce distinct HMAC keys')
  const unsalted = await hash(`alex-chat:${ip}`)
  assert.ok(!mockDb.calls[0].key.includes(unsalted), 'quota key must not use unsalted SHA-256')
  assert.equal(mockDb.deletes.length, 2)
  assert.equal(mockDb.deletes[0].sql, "DELETE FROM waitlist_quota WHERE key LIKE 'alex_chat:%' AND expires_at<=?")
  assert.deepEqual(mockDb.deletes[0].args, [hour1Sec])
  assert.deepEqual(mockDb.deletes[1].args, [hour2Sec])
})
