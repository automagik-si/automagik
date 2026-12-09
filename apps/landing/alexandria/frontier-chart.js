// Shared Frontier Reference models (non-open reference models normalized strictly to `high`
// reasoning effort — what teams run in production) plus interactive visual SVG charts
// (Intelligence vs Price log-scale scatter & Intelligence bar comparison) and standalone
// Overview proof figures without direct single-competitor hype or GPU hardware names.
import { FORBIDDEN_MAX_RE, licenseLabels } from './catalogs.js?v=2f3a1e69'
import { badge, byId, node, number } from './dom.js?v=2f3a1e69'
import { buildSiliconEfficiencySeries } from './silicon-efficiency.js?v=2f3a1e69'

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgNode(tag, attrs = {}, text = '') {
  const element = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) element.setAttribute(key, String(value))
  }
  if (text) element.textContent = text
  return element
}

export const price = value => Number.isFinite(value)
  ? `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
  : '—'

// Parse a numeric decode speed (tok/s) from frontier_landscape entries for deterministic sorting.
export function parseSpeedSort(speedText, peakOverride = null) {
  if (Number.isFinite(peakOverride) && peakOverride > 0) return peakOverride
  if (typeof speedText !== 'string' || !speedText.trim()) return null
  const range = speedText.match(/([\d,]+(?:\.\d+)?)\s*[–-]\s*([\d,]+(?:\.\d+)?)\s*tok\/s/i)
  if (range) {
    const low = Number(range[1].replaceAll(',', ''))
    const high = Number(range[2].replaceAll(',', ''))
    if (Number.isFinite(low) && Number.isFinite(high)) return +((low + high) / 2).toFixed(1)
  }
  const single = speedText.match(/([\d,]+(?:\.\d+)?)\s*tok\/s/i)
  if (single) {
    const value = Number(single[1].replaceAll(',', ''))
    if (Number.isFinite(value)) return value
  }
  return null
}

const baseModelName = name => String(name ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim()

// Normalize frontier_landscape models so every non-open reference model uses strictly its `high`
// reasoning effort (deduplicated per model family), while preserving open-weight models cleanly.
export function frontierHighEffortModels(alexBench, open, economics) {
  const landscape = alexBench?.frontier_landscape
  if (!landscape || landscape.forbid_max_effort !== true || !Array.isArray(landscape.models)) return []
  const alexModel = Array.isArray(open?.models) ? open.models.find(item => item.model_id === 'alex') : null
  const silicon = buildSiliconEfficiencySeries(economics)
  const lead = alexBench?.models?.[0]
  const mirror = lead?.pillars?.artificial_analysis?.open_aa_mirror?.completed_receipts ?? []
  const aime = mirror.find(receipt => /^AIME 2025 \(32K\b/.test(receipt.benchmark))
  const gpqa = mirror.find(receipt => /^GPQA-Diamond\b/.test(receipt.benchmark))
  const unfold = lead?.pillars?.unfold_bench?.score_0_100 ?? null
  const peakSolo = landscape.headline_comparisons?.vs_gpt_6_luna_xhigh?.alex_solo_peak_tok_s ?? null

  const seenClosed = new Map()
  const ordered = []

  for (const item of landscape.models) {
    if (!item || typeof item.model !== 'string' || FORBIDDEN_MAX_RE.test(item.model)) continue
    const isAlex = item.is_alex_served === true
    const isOpen = Boolean(item.open_weights)

    if (!isOpen) {
      const family = baseModelName(item.model)
      const highScore = Number.isFinite(item.effort_variants?.high)
        ? item.effort_variants.high
        : (item.effort === 'high' ? item.aa_intelligence_index_v5_0_2 : null)
      if (!Number.isFinite(highScore)) continue
      const existingIndex = seenClosed.get(family)
      // Prefer a native `effort === 'high'` entry over a converted `xhigh` entry for the same model.
      if (existingIndex !== undefined) {
        if (item.effort !== 'high') continue
        ordered[existingIndex] = { item, family, score: highScore, effort: 'high' }
      } else {
        seenClosed.set(family, ordered.length)
        ordered.push({ item, family, score: highScore, effort: 'high' })
      }
      continue
    }

    if (!Number.isFinite(item.aa_intelligence_index_v5_0_2)) continue
    ordered.push({
      item,
      family: isAlex ? 'Alex · Qwen/Qwen4-35B-A3B' : item.model,
      score: item.aa_intelligence_index_v5_0_2,
      effort: item.effort ?? 'high',
    })
  }

  return ordered.map(({ item, family, score, effort }) => {
    const isAlex = item.is_alex_served === true
    const isOpen = Boolean(item.open_weights)
    const pricing = item.pricing_usd_per_1m
    const [soloRaw, clusterRaw] = String(item.speed_tok_s ?? '').split(' · ')
    // Strip GPU hardware suffixes outside Recipes so benchmark views stay hardware-agnostic.
    const speedDisplay = isAlex
      ? soloRaw.replace(/\s*\([^)]*\)/g, '').trim()
      : (item.speed_tok_s ? item.speed_tok_s.replace(/\s*\([^)]*\)/g, '').trim() : null)
    const speedSub = isAlex && clusterRaw
      ? clusterRaw.replace(/cluster/i, 'fleet').trim()
      : null
    const speedSort = parseSpeedSort(item.speed_tok_s, isAlex ? peakSolo : null)
    const licenseDisplay = licenseLabels.get(item.license)
      ?? (isOpen ? 'Open Weight' : 'Proprietary')
    const displayModel = isAlex
      ? 'Alex · Qwen/Qwen4-35B-A3B'
      : (!isOpen ? `${family} (high)` : item.model)
    const id = !isOpen ? item.id.replace(/-xhigh$/, '-high') : item.id
    const proofLine = isAlex
      ? [
          aime ? `AIME ${number(aime.score_pct, 1, 1)}%` : null,
          gpqa ? `GPQA ${number(gpqa.score_pct, 1, 1)}%` : null,
          Number.isFinite(unfold) ? `Unfold ${number(unfold, 1, 1)}` : null,
        ].filter(Boolean).join(' · ')
      : null

    return {
      id,
      model: displayModel,
      shortLabel: isAlex ? 'Alex (Qwen4)' : family.replace(/\s*\(high\)\s*$/i, ''),
      provider: isAlex ? 'Alexandria' : item.provider,
      openWeights: isOpen,
      isAlex,
      effort,
      license: licenseDisplay,
      intelligence: score,
      speedDisplay,
      speedSub,
      speedSort,
      blendedUsd: Number.isFinite(pricing?.blended_3_to_1) ? pricing.blended_3_to_1 : null,
      inputUsd: Number.isFinite(pricing?.input) ? pricing.input : null,
      outputUsd: Number.isFinite(pricing?.output) ? pricing.output : null,
      cacheReadUsd: Number.isFinite(pricing?.cache_read) ? pricing.cache_read : null,
      whPer1m: isAlex && Number.isFinite(alexModel?.wh_per_1m_out) ? alexModel.wh_per_1m_out : null,
      siliconEffPct: isAlex && Number.isFinite(silicon?.current?.siliconEfficiencyPct)
        ? silicon.current.siliconEfficiencyPct
        : null,
      verified: item.verification_status === 'alexandria_verified',
      proofLine,
      searchable: [id, displayModel, item.provider, licenseDisplay, isAlex ? 'alex open weights' : ''].join(' ').toLowerCase(),
    }
  }).sort((a, b) => (b.intelligence - a.intelligence) || a.model.localeCompare(b.model))
}

function renderScatterSvg(rows, selectedId, onSelect) {
  const priced = rows.filter(row => Number.isFinite(row.blendedUsd) && row.blendedUsd > 0 && Number.isFinite(row.intelligence))
  const width = 760
  const height = 310
  const pad = { top: 26, right: 34, bottom: 50, left: 56 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom

  // Log-10 price X-axis ($0.02 -> $12.00) so $0.0291 and $8.00 sit cleanly without crushing.
  const minLog = Math.log10(0.02)
  const maxLog = Math.log10(12)
  const xAt = usd => pad.left + ((Math.log10(Math.max(0.02, usd)) - minLog) / (maxLog - minLog)) * plotW
  const minY = 15
  const maxY = 60
  const yAt = score => pad.top + plotH - ((Math.max(minY, Math.min(maxY, score)) - minY) / (maxY - minY)) * plotH

  const svg = svgNode('svg', {
    class: 'frontier-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'group',
    'aria-label': 'AA Intelligence Index v5.0.2 versus 3:1 blended price per 1M tokens (log scale), non-open models at high reasoning effort',
  })

  svg.append(svgNode('rect', { class: 'pareto-bg', x: pad.left, y: pad.top, width: plotW, height: plotH, rx: 6 }))

  // Y gridlines (Intelligence 20..60)
  for (const tick of [20, 30, 40, 50, 60]) {
    const y = yAt(tick)
    svg.append(
      svgNode('line', { class: 'pareto-gridline', x1: pad.left, y1: y, x2: width - pad.right, y2: y }),
      svgNode('text', { class: 'pareto-tick', x: pad.left - 10, y: y + 4, 'text-anchor': 'end' }, String(tick)),
    )
  }

  // X gridlines (log price ticks)
  for (const [val, label] of [[0.03, '$0.03'], [0.1, '$0.10'], [0.3, '$0.30'], [1, '$1'], [3, '$3'], [8, '$8']]) {
    const x = xAt(val)
    svg.append(
      svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top, x2: x, y2: pad.top + plotH }),
      svgNode('text', { class: 'pareto-tick', x, y: pad.top + plotH + 18, 'text-anchor': 'middle' }, label),
    )
  }

  svg.append(
    svgNode('text', { class: 'pareto-axis-label', x: pad.left + plotW / 2, y: height - 10, 'text-anchor': 'middle' }, '3:1 Blended Price ($ / 1M tokens, log scale · lower is cheaper)'),
    svgNode('text', {
      class: 'pareto-axis-label',
      x: 16,
      y: pad.top + plotH / 2,
      'text-anchor': 'middle',
      transform: `rotate(-90 16 ${pad.top + plotH / 2})`,
    }, 'AA Intelligence (v5.0.2)'),
    svgNode('text', { class: 'pareto-direction', x: pad.left + 10, y: pad.top + 16, 'text-anchor': 'start' }, '↖ Higher intelligence · Lower cost'),
  )

  // Smart label placement to avoid overlap on close coordinates ($4.00 Sol/Sonnet, $0.20 Haiku/Luna, $3-$8 top cluster)
  const offsets = new Map([
    ['alex-qwen4-35b-a3b', [14, -10, 'start']],
    ['gpt-6-luna-high', [10, 14, 'start']],
    ['claude-haiku-5.5-high', [0, -12, 'middle']],
    ['deepseek-4.1-flash-high', [11, 5, 'start']],
    ['gemini-4-hydrogen-high', [-11, 4, 'end']],
    ['gpt-6.2-sol-high', [0, -12, 'middle']],
    ['claude-sonnet-5.5-high', [0, 18, 'middle']],
    ['claude-opus-5.5-high', [24, 20, 'end']],
  ])

  const labelLayer = svgNode('g', { class: 'frontier-labels', 'aria-hidden': 'true' })
  for (const row of priced) {
    const cx = xAt(row.blendedUsd)
    const cy = yAt(row.intelligence)
    const [dx, dy, anchor] = offsets.get(row.id) ?? [10, -8, 'start']
    labelLayer.append(svgNode('text', {
      class: `frontier-point-label${row.isAlex ? ' is-alex' : row.openWeights ? ' is-open' : ''}`,
      x: cx + dx,
      y: cy + dy,
      'text-anchor': anchor,
    }, `${row.shortLabel} (${number(row.intelligence, 0)})`))
  }
  svg.append(labelLayer)

  // Interactive SVG buttons (separated from text labels so bounding-box center stays on dot)
  for (const row of priced) {
    const cx = xAt(row.blendedUsd)
    const cy = yAt(row.intelligence)
    const isSelected = row.id === selectedId
    const g = svgNode('g', {
      class: `frontier-point${row.isAlex ? ' is-alex' : row.openWeights ? ' is-open' : ' is-closed'}${isSelected ? ' is-selected' : ''}`,
      role: 'button',
      tabindex: '0',
      'data-point-id': row.id,
      'aria-pressed': String(isSelected),
      'aria-label': `${row.model}: AA Intelligence ${number(row.intelligence, 1, 1)}, ${price(row.blendedUsd)} per 1M blended`,
    })
    g.append(svgNode('circle', { class: 'pareto-hit', cx, cy, r: 16 }))
    if (row.isAlex || isSelected) {
      g.append(svgNode('circle', { class: 'frontier-ring', cx, cy, r: row.isAlex ? 12 : 10 }))
    }
    g.append(svgNode('circle', { class: 'frontier-dot', cx, cy, r: row.isAlex ? 7 : 5.5 }))
    g.addEventListener('click', () => onSelect(row.id))
    g.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect(row.id, { restoreFocus: true })
      }
    })
    svg.append(g)
  }

  return svg
}

function renderBarsSvg(rows, selectedId, onSelect) {
  const width = 760
  const rowH = 32
  const pad = { top: 16, right: 98, bottom: 20, left: 214 }
  const height = pad.top + pad.bottom + rows.length * rowH
  const plotW = width - pad.left - pad.right
  const maxVal = 60

  const svg = svgNode('svg', {
    class: 'frontier-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'group',
    'aria-label': 'AA Intelligence Index v5.0.2 horizontal bar chart across reference high-effort closed and open-weight models',
  })

  for (const tick of [0, 15, 30, 45, 60]) {
    const x = pad.left + (tick / maxVal) * plotW
    svg.append(svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top - 4, x2: x, y2: height - pad.bottom }))
  }

  rows.forEach((row, index) => {
    const y = pad.top + index * rowH
    const barW = Math.max(4, (row.intelligence / maxVal) * plotW)
    const isSelected = row.id === selectedId
    const g = svgNode('g', {
      class: `frontier-bar-group${row.isAlex ? ' is-alex' : row.openWeights ? ' is-open' : ' is-closed'}${isSelected ? ' is-selected' : ''}`,
      role: 'button',
      tabindex: '0',
      'data-point-id': row.id,
      'aria-pressed': String(isSelected),
      'aria-label': `${row.model}: AA Intelligence ${number(row.intelligence, 1, 1)}${row.blendedUsd != null ? `, ${price(row.blendedUsd)} per 1M` : ''}`,
    })
    g.append(
      svgNode('rect', { class: 'frontier-bar-hit', x: 0, y, width, height: rowH - 2, rx: 5 }),
      svgNode('text', { class: 'frontier-bar-label', x: pad.left - 10, y: y + 19, 'text-anchor': 'end' }, row.model),
      svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 7, width: plotW, height: 14, rx: 4 }),
      svgNode('rect', { class: 'frontier-bar-fill', x: pad.left, y: y + 7, width: +barW.toFixed(1), height: 14, rx: 4 }),
      svgNode('text', { class: 'frontier-bar-val', x: pad.left + barW + 8, y: y + 19 },
        `${number(row.intelligence, 1, 1)}${row.blendedUsd != null ? ` · ${price(row.blendedUsd)}` : ''}`),
    )
    g.addEventListener('click', () => onSelect(row.id))
    g.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect(row.id, { restoreFocus: true })
      }
    })
    svg.append(g)
  })

  return svg
}

function renderFrontierReadout(host, row) {
  if (!row) return
  const head = node('div', 'silicon-readout-head')
  const titleWrap = node('div', 'routing-readout-title')
  titleWrap.append(
    node('strong', '', row.model),
    ' ',
    badge(row.verified ? 'Alexandria Verified' : 'AA Snapshot (high)', row.verified ? 'live' : 'proposal'),
  )
  head.append(titleWrap, node('span', 'silicon-readout-tag', `${row.provider} · ${row.license}`))

  const grid = node('dl', 'silicon-readout-grid')
  const item = (label, value, note) => {
    const wrap = node('div')
    wrap.append(node('dt', '', label), node('dd', 'silicon-readout-val', value), node('dd', 'silicon-readout-note', note))
    return wrap
  }
  grid.append(
    item('AA Intelligence v5.0.2', number(row.intelligence, 1, 1), row.openWeights ? 'Open-weight model' : 'High reasoning effort'),
    item('3:1 Blended Price', row.blendedUsd != null ? `${price(row.blendedUsd)} / 1M` : 'Open reference',
      row.inputUsd != null ? `${price(row.inputUsd)} in / ${price(row.outputUsd)} out` : 'Self-hosted open weights'),
    item('Decode Speed', row.speedDisplay ?? '—', row.speedSub ?? (row.openWeights ? 'Measured' : 'AA median')),
    item('Energy & Verification', row.whPer1m != null ? `${number(row.whPer1m, 2, 2)} Wh/1M` : 'Undisclosed',
      row.siliconEffPct != null ? `${number(row.siliconEffPct, 1, 1)}% silicon efficiency` : 'External API'),
  )
  host.replaceChildren(head, grid)
}

export function mountFrontierChart(host, alexBench, open, economics, { defaultView = 'scatter' } = {}) {
  if (!host) return null
  const rows = frontierHighEffortModels(alexBench, open, economics)
  if (!rows.length) {
    host.replaceChildren(node('p', 'muted', 'Frontier reference data could not be loaded.'))
    return null
  }
  let view = defaultView
  let selectedId = rows.find(r => r.isAlex)?.id ?? rows[0].id

  const toggle = node('div', 'choices silicon-toggle')
  toggle.setAttribute('role', 'group')
  toggle.setAttribute('aria-label', 'Frontier chart mode')
  const stage = node('div', 'silicon-stage')
  const legend = node('ul', 'pareto-legend')
  legend.setAttribute('aria-label', 'Frontier chart legend')
  for (const [cls, label] of [
    ['frontier-swatch-alex', 'Alex Base · Qwen4-35B-A3B (Apache-2.0 · Verified)'],
    ['frontier-swatch-open', 'Other Open Weights'],
    ['frontier-swatch-closed', 'Closed API (high reasoning only)'],
  ]) {
    const li = node('li')
    const sw = node('span', `pareto-swatch ${cls}`)
    sw.setAttribute('aria-hidden', 'true')
    li.append(sw, label)
    legend.append(li)
  }
  const readout = node('div', 'silicon-readout')
  readout.setAttribute('aria-live', 'polite')
  const footnote = node('p', 'h2h-notes silicon-note',
    'Non-open reference models use high reasoning effort only (real-world production default). External AA v5.0.2 plots solo base Qwen4-35B-A3B (25.0; 60% private AA evals — compound Power-Trio is measured via Open AA-Mirror). External scores and API rates are published snapshots and not audited by Alexandria.')

  const buttons = [
    ['scatter', 'Intelligence vs Price'],
    ['bars', 'Intelligence Bars (AA v5.0.2)'],
  ].map(([id, label]) => {
    const button = node('button', '', label)
    button.type = 'button'
    button.value = id
    button.addEventListener('click', () => {
      view = id
      paint()
    })
    return button
  })
  toggle.replaceChildren(...buttons)

  const select = (id, { restoreFocus = false } = {}) => {
    selectedId = id
    paint()
    if (restoreFocus) {
      const target = [...stage.querySelectorAll('[data-point-id]')]
        .find(el => el.getAttribute('data-point-id') === id)
      target?.focus?.({ preventScroll: true })
    }
  }

  function paint() {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.value === view))
    stage.replaceChildren(
      view === 'scatter' ? renderScatterSvg(rows, selectedId, select) : renderBarsSvg(rows, selectedId, select),
      legend,
    )
    renderFrontierReadout(readout, rows.find(r => r.id === selectedId) ?? rows[0])
  }

  paint()
  host.replaceChildren(toggle, stage, readout, footnote)
  return rows
}

function figure(value, label, note) {
  const item = node('div', 'proof-figure')
  item.append(node('dt', '', label), node('dd', 'proof-value', value))
  if (note) item.append(node('dd', 'proof-note', note))
  return item
}

// Standalone four headline figures on Overview (zero single-competitor hype, zero GPU names).
export function renderOverviewProof(alexBench, open, economics) {
  const rows = frontierHighEffortModels(alexBench, open, economics)
  const alex = rows.find(r => r.isAlex)
  const silicon = buildSiliconEfficiencySeries(economics)
  const receipts = open?.measured_receipts ?? {}
  const lead = alexBench?.models?.[0]
  const mirror = lead?.pillars?.artificial_analysis?.open_aa_mirror?.completed_receipts ?? []
  const aime = mirror.find(receipt => /^AIME 2025 \(32K\b/.test(receipt.benchmark))

  const heroHost = byId('hero-proof')
  if (heroHost && alex) {
    const [, range = ''] = String(alex.speedDisplay ?? '').match(/^([\d.,–-]+)\s*tok\/s/) ?? []
    heroHost.replaceChildren(
      figure(number(alex.intelligence, 1, 1), 'AA Intelligence v5.0.2', 'Solo base Qwen4 · Apache-2.0 open weights'),
      figure(range || `${number(alex.speedSort, 0)}`, 'tok/s · single stream',
        alex.speedSub ? `${alex.speedSub} saturation` : 'Measured live'),
      figure(price(alex.blendedUsd), 'per 1M · at-cost launch', '0% launch margin · $0.00 spare capacity'),
      figure(silicon ? `${number(silicon.current.siliconEfficiencyPct, 1, 1)}%` : '—', 'Silicon efficiency',
        silicon ? `${number(silicon.current.measuredWhPer1m, 2, 2)} Wh/1M · ${number(silicon.improvementMultiple, 1, 1)}× energy gain` : 'Measured'),
    )
  }

  const stripHost = byId('proof-strip')
  if (stripHost) {
    const items = []
    const radix = receipts.radix_cache_proof_2026_12_06
    const cluster = receipts.cluster_saturation_2026_12_05
    if (radix) {
      items.push(figure(`${number(radix.warmed_8k_prefix_hit_pct, 1, 1)}%`, 'Prefix cache hits',
        `Warmed 8K prefix · ${number(radix.http_200)}/${number(radix.requests_total)} HTTP 200`))
    }
    if (cluster) {
      items.push(figure(`${number(Math.floor(cluster.peak_combined_tps), 0)} tok/s`, 'Fleet peak',
        `${number(cluster.http_200)}/${number(cluster.requests_total)} HTTP 200 · ${number(cluster.cot_leaks)} reasoning leaks`))
    }
    if (lead) {
      items.push(figure(`${number(lead.alex_bench_mean_100, 2, 2)}/100`, `Alex-Bench · ${lead.pillars_complete} pillars`,
        `AIME 2025 ${number(aime?.score_pct, 1, 1)}% · Unfold ${number(lead.pillars.unfold_bench?.score_0_100, 1, 1)} · Realism ${number(lead.pillars.realism_mark?.best_judge_rubric_0_100, 1, 1)}`))
    }
    items.push(figure('Apache-2.0', 'Open weights', 'Self-hostable · zero vendor lock-in'))
    stripHost.replaceChildren(...items)
  }

  mountFrontierChart(byId('frontier-overview'), alexBench, open, economics, { defaultView: 'scatter' })
  return rows
}
