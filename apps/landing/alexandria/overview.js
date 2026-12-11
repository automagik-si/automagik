import { mountOrb } from './alex-orb.js?v=81231219'
import {
  AA_SELF_EVAL_DISCLOSURE, CUSTOMER_MARGIN_NOTE, DIRECT_GPU_COST_LABEL, accessBreakdown, alexBenchPillarSummary, hydrateFeedsWithMeta, isPublishedAlexBench, isEngineRanking, isGPUCatalog,
  isLiveVerified, isModelCatalog, isOpenBooks, isPowerTrioBench, loadAlexBench, loadEngineRanking,
  loadGPUEconomics, loadModelCatalog, loadOpenBooks, loadPowerTrioBench,
} from './catalogs.js?v=81231219'
import { badge, byId, definition, link, node, number, renderLiveMetricsBadge } from './dom.js?v=81231219'
import { price, renderOverviewProof } from './frontier-chart.js?v=81231219'
import { mountHeroChat } from './hero-chat.js?v=81231219'
import { renderKnowledgeAreas } from './knowledge-areas.js?v=81231219'
import { mergeLiveHydration } from './refresh.js?v=81231219'
import { mountRoutingVisual } from './routing-visual.js?v=81231219'
import { mountSiliconEfficiency } from './silicon-efficiency.js?v=81231219'

const percent = value => `${number(value * 100, 2)}%`

// The Open Books feed publishes compute inputs for the direct GPU cost disclosure.
export function launchCopy(open) {
  const launchRate = open?.launch_pricing?.launch_rate_usd_per_1m
  if (!launchRate && open?.fair_economics?.pricing_phase !== 'launch_at_cost') return null
  const alex = open?.models?.find(item => item.model_id === 'alex')
  const rate = launchRate ?? (alex && {
    input: alex.input_usd_per_1m,
    cache_read: alex.cache_read_usd_per_1m,
    output: alex.output_usd_per_1m,
    blended_3_to_1: +((3 * alex.input_usd_per_1m + alex.output_usd_per_1m) / 4).toFixed(4),
  })
  if (!rate) return null
  const value = `${DIRECT_GPU_COST_LABEL} · ${price(rate.blended_3_to_1)}/1M blended`
  const note = `${price(rate.input)} in · ${price(rate.cache_read)} cached · ${price(rate.output)} out. ${CUSTOMER_MARGIN_NOTE}`
  return { value, note }
}

function maxFinite(values) {
  let best = null
  for (const value of values) {
    if (Number.isFinite(value) && (best === null || value > best)) best = value
  }
  return best
}

export function selectTopRealismJudge(ranking, leadRealism) {
  const fullRuns = ranking?.ranked_full_runs ?? []
  const fullStacks = leadRealism?.stacks ?? []
  const hasFull = fullRuns.length > 0 || fullStacks.length > 0
  if (hasFull) {
    const score = maxFinite([
      ...fullRuns.map(run => run.avg_judge_score),
      ...fullStacks.map(stack => stack.judge_rubric_0_100),
      leadRealism?.best_judge_rubric_0_100,
    ])
    return { hasFull: score !== null, score }
  }
  const score = maxFinite([
    ...(ranking?.in_progress_partial_runs ?? []).map(run => run.avg_judge_score),
    ...(leadRealism?.in_progress_stacks ?? []).map(stack => stack.judge_rubric_0_100),
    leadRealism?.in_progress_best_judge_rubric_0_100,
  ])
  return { hasFull: false, score }
}

export async function mountHome() {
  // The chat needs no bundled data, so it works even when a feed fails to load.
  // The orb first: the chat pulses it with each token and drives it with the voice level.
  // The chat never depends on the orb: a browser that cannot draw it still gets Alex.
  let orb = null
  try {
    orb = mountOrb(byId('alex-canvas'), { anchor: byId('alex-orb'), chat: byId('hero-chat') })
  } catch {
    orb = null
  }
  const chat = mountHeroChat({ orb })
  renderKnowledgeAreas(byId('knowledge-areas-home'), { interactive: false })
  const [models, economics, ranking, open, alexBench, powerTrio] = await Promise.all([
    loadModelCatalog(), loadGPUEconomics(), loadEngineRanking(), loadOpenBooks(), loadAlexBench(),
    loadPowerTrioBench().catch(() => null),
  ])

  const state = { models, economics, ranking, open, alexBench, powerTrio }
  function renderHomeData(data) {
    const { models, economics, ranking, open, alexBench, powerTrio } = data
    // open.json is validated on load, but the chat must never depend on that: no roster, no prices.
    chat?.setPrices(Object.fromEntries((Array.isArray(open.models) ? open.models : []).map(entry => [entry.model_id, entry])))
    renderOverviewProof(alexBench, open, economics)
    mountRoutingVisual(byId('alex-routing-home'), models, open, alexBench, economics, powerTrio)
    mountSiliconEfficiency(byId('silicon-efficiency-home'), economics)
    const live = models.cards.filter(isLiveVerified)
    const { fair_margin_rate: margin, fair_margin_split: split } = open.fair_economics
    const crypto = open.sustainability_ledger.zero_crypto_tokens ? ' · 0 crypto tokens' : ''
    const launch = launchCopy(open)
    const leadModel = alexBench.models[0]
    const pillarSummary = alexBenchPillarSummary(leadModel)
    const leadRealism = leadModel.pillars.realism_mark
    const leadUnfold = leadModel.pillars.unfold_bench
    const leadAA = leadModel.pillars.artificial_analysis
    const { hasFull, score: topJudge } = selectTopRealismJudge(ranking, leadRealism)
    const realismSummary = hasFull
      ? `Realism ${number(topJudge, 2, 1)}`
      : `Realism Wave 3 up to ${number(topJudge, 2, 1)}`

    byId('highlights').replaceChildren(
      definition('Unified API', 'model: alex', `Auto-routed · ${accessBreakdown(models)} · ${live.length} live verified`),
      definition('Local Self-Hosting', 'Single-GPU ready', 'Compare API, rent, and local ownership in Local Models → GPU Recipes & Calculator'),
      definition('Alex-Bench', `${alexBench.composite_policy.total_pillars} Alex-Bench pillars`,
        `Unfold ${number(leadUnfold.score_0_100, 1, 1)} · AA ${number(leadAA.intelligence_index_0_100, 2, 2)} · ${AA_SELF_EVAL_DISCLOSURE} · ${realismSummary} · ${pillarSummary.label} verified`),
      launch
        ? definition('Open Books', launch.value, launch.note)
        : definition('Open Books', `${percent(margin)} fair margin`,
          `${percent(split.infrastructure_reserve_rate)} reserve + ${percent(split.commons_training_and_free_energy_rate)} Commons${crypto}`),
    )
    const activeArms = ranking.full_runs_count + ranking.partial_runs_count
    const compositeSuffix = ` (${activeArms} clean Wave 3 arms · ${pillarSummary.label} verified pillars)`
    byId('benchmark-preview').replaceChildren(
      node('strong', '', `Unfold ${number(leadUnfold.score_0_100, 1, 1)}`),
      ' · ',
      node('strong', '', `AA ${number(leadAA.intelligence_index_0_100, 2, 2)} · ${AA_SELF_EVAL_DISCLOSURE}`),
      ' · ',
      node('strong', '', realismSummary),
      compositeSuffix,
    )
    byId('home-status').hidden = true
  }

  renderHomeData(state)
  const liveHost = byId('live-metrics-status')
  renderLiveMetricsBadge(liveHost, { source: 'bundled', timestampUtc: models.updated_at ?? alexBench.updated_at_utc })
  hydrateFeedsWithMeta({
    models: { feed: 'model-cards', valid: isModelCatalog },
    economics: { feed: 'gpu-economics', valid: isGPUCatalog },
    ranking: { feed: 'engine-quality-ranking', valid: isEngineRanking },
    open: { feed: 'open', valid: isOpenBooks },
    alexBench: { feed: 'alex-bench', valid: isPublishedAlexBench },
    powerTrio: { feed: 'power-trio-bench', valid: isPowerTrioBench },
  }).then(res => {
    if (!res) return
    Object.assign(state, mergeLiveHydration(state, res.data))
    renderHomeData(state)
    renderLiveMetricsBadge(liveHost, { source: 'live', timestampUtc: res.meta.timestampUtc })
  }).catch(() => {})
}

export async function mountOpenBooks() {
  const [open, economics] = await Promise.all([loadOpenBooks(), loadGPUEconomics()])
  const state = { open, economics }
  function renderOpen(curOpen, curEconomics) {
    mountSiliconEfficiency(byId('silicon-efficiency-open'), curEconomics)
    const { fair_economics: fair, sustainability_ledger: ledger, commons_datasets: commons, manifesto } = curOpen
    const split = fair.fair_margin_split
    const savings = fair.efficiency_gain_rule
    const carbon = fair.carbon_credits
    const receipt = ledger.first_public_retirement_receipt_url
    const active = carbon.enabled && Boolean(receipt)
    const launch = launchCopy(curOpen)
    const iofRate = fair.tax_policy.brazil_international_card_iof_rate
    const taxEntry = fair.tax_policy.mode === 'itemized_at_checkout'
      ? definition(
        'Checkout taxes & IOF',
        `Itemized at checkout (${percent(fair.tax_policy.default_tax_rate)} in token list price)`
          + (Number.isFinite(iofRate) && iofRate > 0 ? ` · ${percent(iofRate)} Brazil intl card IOF (0% PIX)` : ''),
        fair.tax_policy.note ?? fair.tax_policy.formula,
      )
      : definition('Brazilian por-dentro tax', `${percent(fair.tax_policy.default_tax_rate)} default gross-up rate`, fair.tax_policy.formula)
    byId('open-economics').replaceChildren(
      ...(launch ? [definition('Compute cost', launch.value, launch.note)] : []),
      definition('Customer margin', 'Undecided',
        `${percent(split.infrastructure_reserve_rate)} infrastructure reserve, capped at ${number(split.reserve_cap_months_runway)} months of runway. ${percent(split.commons_training_and_free_energy_rate)} for Commons training and free energy.`),
      definition('Efficiency savings',
        `${percent(savings.user_price_cut_share_before_reserve_full)} to users / ${percent(savings.reserve_share_before_reserve_full)} to the reserve`,
        `Once the reserve reaches its cap, ${percent(savings.user_price_cut_share_when_reserve_full)} of measured savings go to price cuts.`),
      taxEntry,
      definition('Cache-read pricing', `${percent(fair.cache_read_input_discount_ratio)} of the uncached input price`),
    )

    const carbonEntry = definition(`${number(carbon.retirement_multiplier)}× Carbon Removal`,
      badge(active ? 'Active' : 'Proposal (not yet active)', active ? 'live' : 'proposal'),
      `${number(ledger.retired_tonnes_verified, 2)} verified tonnes retired.`
        + (active ? '' : ' The proposal stays inactive until the first public retirement receipt is published.'))
    if (receipt) carbonEntry.querySelector('dd').append(link('First public retirement receipt', receipt))
    byId('open-ledger').replaceChildren(
      carbonEntry,
      definition('Crypto tokens', ledger.zero_crypto_tokens ? 'Zero Crypto Tokens' : 'See the published ledger',
        'Open Tokens are utility tokens produced by open-weight models. They are neither tradable nor speculative.'),
      definition('Commons datasets', commons.status, commons.note),
      definition('Manifesto', link(`Read draft ${manifesto.draft}`, manifesto.url), `SHA-256 ${manifesto.sha256}`),
    )
    byId('open-status').hidden = true
  }
  renderOpen(state.open, state.economics)
  const liveHost = byId('live-metrics-status')
  renderLiveMetricsBadge(liveHost, { source: 'bundled', timestampUtc: economics.updated_at })
  hydrateFeedsWithMeta({
    open: { feed: 'open', valid: isOpenBooks },
    economics: { feed: 'gpu-economics', valid: isGPUCatalog },
  }).then(res => {
    if (!res) return
    Object.assign(state, mergeLiveHydration(state, res.data))
    renderOpen(state.open, state.economics)
    renderLiveMetricsBadge(liveHost, { source: 'live', timestampUtc: res.meta.timestampUtc })
  }).catch(() => {})
}
