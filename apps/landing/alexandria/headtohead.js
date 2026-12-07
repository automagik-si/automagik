// Alex against GPT-6 Luna at its real production tiers (high and xhigh, never Max), built only
// from the bundled receipts: alex-bench.json's frontier landscape and open.json's measured runs.
import { FORBIDDEN_MAX_RE } from './catalogs.js?v=7c9fdf4a'
import { byId, node, number } from './dom.js?v=7c9fdf4a'

const LUNA_TIERS = [['xhigh', 'vs_gpt_6_luna_xhigh', 'gpt-6-luna-xhigh'], ['high', 'vs_gpt_6_luna_high', 'gpt-6-luna-high']]

export const price = value => Number.isFinite(value)
  ? `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
  : '—'

// The numbers the hero and the head-to-head table show, or null when a receipt is missing.
export function headToHead(alexBench, open) {
  const landscape = alexBench?.frontier_landscape
  const comparisons = landscape?.headline_comparisons
  const models = landscape?.models ?? []
  const alex = models.find(item => item.is_alex_served)
  if (!alex || landscape.forbid_max_effort !== true) return null
  const luna = []
  for (const [effort, key, id] of LUNA_TIERS) {
    const cmp = comparisons?.[key]
    const row = models.find(item => item.id === id)
    if (!cmp || !row || FORBIDDEN_MAX_RE.test(row.model) || row.effort !== effort) return null
    luna.push({
      effort,
      name: row.model,
      index: cmp.comparator_aa_index,
      delta: cmp.intelligence_delta_pts,
      speed: row.speed_tok_s ?? `~${number(cmp.comparator_median_tok_s, 0)} tok/s`,
      blended: cmp.comparator_blended_usd_per_1m,
      input: row.pricing_usd_per_1m?.input,
      output: row.pricing_usd_per_1m?.output,
    })
  }
  const [xhigh] = luna
  const lead = alexBench.models?.[0]
  const [soloSpeed, clusterSpeed] = String(alex.speed_tok_s ?? '').split(' · ')
  const mirror = lead?.pillars?.artificial_analysis?.open_aa_mirror?.completed_receipts ?? []
  // The 32K receipt's label grew a suffix upstream ("AIME 2025 (32K, 5-arm quant curve)").
  const aime = mirror.find(receipt => /^AIME 2025 \(32K\b/.test(receipt.benchmark))
  const receipts = open?.measured_receipts ?? {}
  const launchPricing = open?.launch_pricing
  const fair = open?.fair_economics
  const alexModel = Array.isArray(open?.models) ? open.models.find(item => item.model_id === 'alex') : null
  const iofRate = Number.isFinite(fair?.tax_policy?.brazil_international_card_iof_rate)
    ? fair.tax_policy.brazil_international_card_iof_rate
    : null
  const launch = launchPricing?.compute_floor && launchPricing?.launch_rate_usd_per_1m
    ? {
      margin: launchPricing.launch_margin_rate,
      hardware: launchPricing.compute_floor.hardware,
      floorBlended: launchPricing.compute_floor.raw_blended_3_to_1_usd_per_1m,
      blended: launchPricing.launch_rate_usd_per_1m.blended_3_to_1,
      iofRate,
    }
    : fair?.pricing_phase === 'launch_at_cost' && alexModel
      ? {
        margin: fair.fair_margin_rate ?? 0,
        hardware: '1x NVIDIA RTX PRO 6000 96GB',
        floorBlended: +((3 * alexModel.input_usd_per_1m + alexModel.output_usd_per_1m) / 4).toFixed(4),
        blended: alex.pricing_usd_per_1m?.blended_3_to_1
          ?? +((3 * alexModel.input_usd_per_1m + alexModel.output_usd_per_1m) / 4).toFixed(4),
        iofRate,
      }
      : null
  return {
    alex: {
      name: alex.model,
      index: comparisons.vs_gpt_6_luna_xhigh.alex_aa_index,
      soloSpeed,
      clusterSpeed,
      peak: comparisons.vs_gpt_6_luna_xhigh.alex_solo_peak_tok_s,
      blended: alex.pricing_usd_per_1m?.blended_3_to_1,
      input: alex.pricing_usd_per_1m?.input,
      output: alex.pricing_usd_per_1m?.output,
    },
    luna,
    speedRatio: comparisons.vs_gpt_6_luna_xhigh.solo_speed_ratio,
    lunaMedian: comparisons.vs_gpt_6_luna_xhigh.comparator_median_tok_s,
    savingsPct: comparisons.vs_gpt_6_luna_xhigh.cost_savings_pct,
    xhigh,
    bench: lead && {
      composite: lead.alex_bench_mean_100,
      pillars: lead.pillars_complete,
      realism: lead.pillars.realism_mark?.best_judge_rubric_0_100,
      unfold: lead.pillars.unfold_bench?.score_0_100,
      aime: aime?.score_pct,
    },
    cluster: receipts.cluster_saturation_2026_12_05,
    radix: receipts.radix_cache_proof_2026_12_06,
    launch,
    updated: landscape.updated_at,
  }
}

function figure(value, label, note) {
  const item = node('div', 'proof-figure')
  const term = node('dt', '', label)
  const amount = node('dd', 'proof-value', value)
  item.append(term, amount)
  if (note) item.append(node('dd', 'proof-note', note))
  return item
}

// The four headline figures under the hologram: intelligence, speed, price and the one GPU.
export function renderHeroProof(host, data) {
  if (!host || !data) return
  const [xhigh, high] = data.luna
  // "391–568 tok/s solo (1x RTX 5090)" -> the range and the machine it was measured on.
  const [, range = ''] = String(data.alex.soloSpeed ?? '').match(/^([\d.,–-]+)\s*tok\/s/) ?? []
  const machine = String(data.alex.soloSpeed ?? '').match(/\((\d+)x ([^)]+)\)/)
  const items = [
    figure(number(data.alex.index, 1, 1), 'AA Index v5.0.2',
      `Luna xhigh ${number(xhigh.index, 1, 1)} · high ${number(high.index, 1, 1)}`),
    figure(range || `${number(data.alex.peak, 0)}`, 'tok/s · one stream',
      `${number(data.speedRatio, 1, 1)}× Luna’s ~${number(data.lunaMedian, 0)} tok/s`),
    figure(price(data.alex.blended), data.launch ? 'per 1M · at-cost launch' : 'per 1M · blended',
      `${number(data.savingsPct, 0)}% under Luna’s ${price(xhigh.blended)}`),
  ]
  if (machine) items.push(figure(`${machine[1]}× ${machine[2]}`, 'runs on one GPU', 'Apache-2.0 open weights'))
  host.replaceChildren(...items)
}

// "1x NVIDIA RTX PRO 6000 96GB" -> "RTX PRO 6000".
export const shortGpu = hardware => String(hardware ?? '').replace(/^\d+x\s+/i, '').replace(/^NVIDIA\s+/i, '').replace(/\s+\d+\s*GB$/i, '')

// The one honest line about where Alex's price comes from while the launch lasts.
export const launchLine = launch => {
  const base = `Alex's price is the at-cost launch rate: ${number(launch.margin * 100, 0)}% margin`
    + ` over the measured ${shortGpu(launch.hardware)} compute floor (${price(launch.floorBlended)}/1M raw blended).`
  return Number.isFinite(launch.iofRate) && launch.iofRate > 0
    ? `${base} Applicable taxes & ${number(launch.iofRate * 100, 2)}% Brazil intl card IOF are itemized at checkout.`
    : base
}

function cell(tag, text, className = '', label = '') {
  const element = node(tag, className, text)
  if (label) element.dataset.label = label
  return element
}

function figureCell(text, delta) {
  const wrap = node('span')
  wrap.append(node('span', 'h2h-num', text))
  if (delta) wrap.append(' ', node('span', 'h2h-delta', delta))
  return wrap
}

// The full matrix: one row per measure, Alex first, then Luna xhigh and high.
export function renderHeadToHead(host, data) {
  if (!host) return
  if (!data) {
    host.replaceChildren(node('p', 'muted', 'The head-to-head receipts could not be loaded.'))
    return
  }
  const [xhigh, high] = data.luna
  const heads = ['Alex · Qwen4-35B-A3B', `GPT-6 Luna (${xhigh.effort})`, `GPT-6 Luna (${high.effort})`]
  const table = node('table', 'h2h-table')
  const caption = node('caption', 'sr-only', 'Alex compared with GPT-6 Luna at xhigh and high effort')
  const head = node('thead')
  const headRow = node('tr')
  const measure = node('th', '', 'Measure')
  measure.scope = 'col'
  headRow.append(measure, ...heads.map((text, index) => {
    const th = node('th', index === 0 ? 'is-alex' : '', text)
    th.scope = 'col'
    return th
  }))
  head.append(headRow)

  const rows = [
    ['Intelligence (AA v5.0.2)',
      figureCell(number(data.alex.index, 1, 1)),
      ...data.luna.map(tier => figureCell(number(tier.index, 1, 1), `Alex +${number(tier.delta, 1, 1)}`))],
    ['Decode speed',
      figureCell(data.alex.soloSpeed),
      ...data.luna.map(tier => figureCell(tier.speed, 'median'))],
    ['Price per 1M tokens (3:1 blend)',
      figureCell(price(data.alex.blended), '$0 on alex-free'),
      ...data.luna.map(tier => figureCell(price(tier.blended)))],
    ['Input / output per 1M',
      figureCell(`${price(data.alex.input)} / ${price(data.alex.output)}`),
      ...data.luna.map(tier => figureCell(`${price(tier.input)} / ${price(tier.output)}`))],
    ['Weights',
      figureCell('Apache-2.0, open'),
      ...data.luna.map(() => figureCell('Closed API'))],
  ]
  const body = node('tbody')
  for (const [measure, ...values] of rows) {
    const tr = node('tr')
    const th = node('th', '', measure)
    th.scope = 'row'
    tr.append(th, ...values.map((value, index) => {
      const td = cell('td', undefined, index === 0 ? 'is-alex' : '', heads[index])
      td.append(value)
      return td
    }))
    body.append(tr)
  }
  table.append(caption, head, body)

  const notes = node('p', 'h2h-notes')
  notes.append(
    `Snapshot ${data.updated}. Alex's speed is measured on Alexandria's own 1× RTX 5090`,
    data.alex.clusterSpeed ? ` (${data.alex.clusterSpeed} across the fleet)` : '',
    '; Luna\'s is the Artificial Analysis API median. Luna scores and prices come from Artificial',
    ' Analysis and OpenAI\'s list price and are not audited by Alexandria. Both tiers shown are the',
    ' effort levels people run in production.',
  )
  if (data.launch) notes.append(` ${launchLine(data.launch)}`)
  const scroll = node('div', 'h2h-scroll')
  scroll.append(table)
  host.replaceChildren(scroll, notes)
}

// The engineering receipts strip under the head-to-head table on the overview.
export function renderProofStrip(host, data) {
  if (!host || !data) return
  const items = []
  if (data.radix) {
    items.push(figure(`${number(data.radix.warmed_8k_prefix_hit_pct, 1, 1)}%`, 'Prefix cache hits',
      `Warmed 8K prefix · ${number(data.radix.http_200)}/${number(data.radix.requests_total)} HTTP 200`))
  }
  if (data.cluster) {
    // Floored, so it reads the same as the published "4,681 tok/s cluster".
    items.push(figure(`${number(Math.floor(data.cluster.peak_combined_tps), 0)} tok/s`, 'Fleet peak',
      `${number(data.cluster.http_200)}/${number(data.cluster.requests_total)} HTTP 200 · ${number(data.cluster.cot_leaks)} reasoning leaks`))
  }
  if (data.bench) {
    items.push(figure(`${number(data.bench.composite, 2, 2)}/100`, `Alex-Bench · ${data.bench.pillars} pillars`,
      `AIME 2025 (32K) ${number(data.bench.aime, 1, 1)}% · Unfold ${number(data.bench.unfold, 1, 1)} · Realism ${number(data.bench.realism, 1, 1)}, #1 on 1× RTX 5090`))
  }
  items.push(figure('Apache-2.0', 'Open weights', 'Runs on one GPU. No vendor lock-in.'))
  host.replaceChildren(...items)
}

export function mountHeadToHead(alexBench, open) {
  const data = headToHead(alexBench, open)
  renderHeroProof(byId('hero-proof'), data)
  renderHeadToHead(byId('h2h-table'), data)
  renderProofStrip(byId('proof-strip'), data)
  return data
}
