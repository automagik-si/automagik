import { mountOrb } from './alex-orb.js?v=201de437'
import {
  accessBreakdown, alexBenchPillarSummary, isLiveVerified, loadAlexBench, loadEngineRanking, loadGPUEconomics,
  loadModelCatalog, loadOpenBooks, referenceGPU,
} from './catalogs.js?v=201de437'
import { badge, byId, definition, link, node, number, usd } from './dom.js?v=201de437'
import { mountHeadToHead, price, shortGpu } from './headtohead.js?v=201de437'
import { mountHeroChat } from './hero-chat.js?v=201de437'
import { renderKnowledgeAreas } from './knowledge-areas.js?v=201de437'

const percent = value => `${number(value * 100, 2)}%`

// The at-cost launch as the Open Books page and the home highlight word it, built from
// open.json's launch_pricing; null when the feed carries no launch block.
export function launchCopy(open) {
  const launch = open?.launch_pricing
  const rate = launch?.launch_rate_usd_per_1m
  const floor = launch?.compute_floor
  const fair = open?.fair_economics
  if (!rate || !floor || !fair) return null
  const split = fair.fair_margin_split
  const steadyMargin = percent(launch.steady_state?.fair_margin_rate ?? fair.fair_margin_rate)
  const launchMargin = `${percent(launch.launch_margin_rate)} launch margin`
  const crypto = open.sustainability_ledger?.zero_crypto_tokens ? ' · 0 crypto tokens' : ''
  return {
    value: `At-cost launch · ${price(rate.blended_3_to_1)}/1M blended`,
    note: `${launchMargin} over our ${usd(floor.raw_blended_3_to_1_usd_per_1m, 3)}/1M ${shortGpu(floor.hardware)} compute floor`
      + ` (${price(rate.input)} in · ${price(rate.cache_read)} cached · ${price(rate.output)} out).`
      + ` The steady-state ${steadyMargin} Open Books formula below stays published and applies when the launch ends.`,
    highlight: `${price(rate.blended_3_to_1)}/1M at-cost launch`,
    highlightNote: `${launchMargin} · steady-state ${steadyMargin} fair margin`
      + ` (${percent(split.infrastructure_reserve_rate)} reserve + ${percent(split.commons_training_and_free_energy_rate)} Commons)${crypto}`,
  }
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
  const [models, economics, ranking, open, alexBench] = await Promise.all([
    loadModelCatalog(), loadGPUEconomics(), loadEngineRanking(), loadOpenBooks(), loadAlexBench(),
  ])
  // open.json is validated on load, but the chat must never depend on that: no roster, no prices.
  chat?.setPrices(Object.fromEntries((Array.isArray(open.models) ? open.models : []).map(entry => [entry.model_id, entry])))
  mountHeadToHead(alexBench, open)
  const live = models.cards.filter(isLiveVerified)
  const { gpu, strata } = referenceGPU(economics)
  const { fair_margin_rate: margin, fair_margin_split: split } = open.fair_economics
  const gpuDetails = `${number(strata)} tok/s solo · ${usd(gpu.config_price_usd, 0)} · ${usd(gpu.rent_usd_per_hr, 3)}/hr`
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
    definition('Catalog roles', accessBreakdown(models), `${live.length} live verified`),
    definition('Reference GPU', gpu.name, gpuDetails),
    definition('Alex-Bench', `${alexBench.composite_policy.total_pillars} Alex-Bench pillars`,
      `Unfold ${number(leadUnfold.score_0_100, 1, 1)} · AA ${number(leadAA.intelligence_index_0_100, 1, 1)} · ${realismSummary} · ${pillarSummary.label} verified`),
    launch
      ? definition('Open Books', launch.highlight, launch.highlightNote)
      : definition('Open Books', `${percent(margin)} fair margin`,
        `${percent(split.infrastructure_reserve_rate)} reserve + ${percent(split.commons_training_and_free_energy_rate)} Commons${crypto}`),
  )
  byId('verified-preview').replaceChildren(...live.slice(0, 4).map(card => node('li', '', card.model_id)))
  const activeArms = ranking.full_runs_count + ranking.partial_runs_count
  const compositeSuffix = pillarSummary.complete && leadModel.alex_bench_mean_100 != null
    ? ` (${activeArms} clean Wave 3 arms · ${pillarSummary.label} verified · composite ${number(leadModel.alex_bench_mean_100, 2, 2)}/100)`
    : ` (${activeArms} clean Wave 3 arms · ${pillarSummary.label} verified; composite null until 3/3)`
  byId('benchmark-preview').replaceChildren(
    node('strong', '', `Unfold ${number(leadUnfold.score_0_100, 1, 1)}`),
    ' · ',
    node('strong', '', `AA ${number(leadAA.intelligence_index_0_100, 1, 1)}`),
    ' · ',
    node('strong', '', realismSummary),
    compositeSuffix,
  )
  byId('calculator-preview').replaceChildren(gpu.name, ' · ', node('strong', '', gpuDetails))
  byId('home-status').hidden = true
}

export async function mountOpenBooks() {
  const open = await loadOpenBooks()
  const { fair_economics: fair, sustainability_ledger: ledger, commons_datasets: commons, manifesto } = open
  const split = fair.fair_margin_split
  const savings = fair.efficiency_gain_rule
  const carbon = fair.carbon_credits
  const receipt = ledger.first_public_retirement_receipt_url
  const active = carbon.enabled && Boolean(receipt)
  const launch = launchCopy(open)
  byId('open-economics').replaceChildren(
    ...(launch ? [definition('Launch pricing', launch.value, launch.note)] : []),
    definition('Fair margin', percent(fair.fair_margin_rate),
      `${percent(split.infrastructure_reserve_rate)} infrastructure reserve, capped at ${number(split.reserve_cap_months_runway)} months of runway. ${percent(split.commons_training_and_free_energy_rate)} for Commons training and free energy.`),
    definition('Efficiency savings',
      `${percent(savings.user_price_cut_share_before_reserve_full)} to users / ${percent(savings.reserve_share_before_reserve_full)} to the reserve`,
      `Once the reserve reaches its cap, ${percent(savings.user_price_cut_share_when_reserve_full)} of measured savings go to price cuts.`),
    definition('Brazilian por-dentro tax', `${percent(fair.tax_policy.default_tax_rate)} default gross-up rate`, fair.tax_policy.formula),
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
