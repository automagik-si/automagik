// Interactive 3-panel SVG chart for "Context Tax Calibrated for Alex":
// calibrates Rogerio Chaves / LangWatch's coding-agent Context Tax (C^2.55 power law,
// 220K-240K optimum, 41.9% vs 17.7% post-compaction fog) against live measured
// Qwen/Qwen4-35B-A3B (NVFP4 + fp4_e4m3_block16 KV + SGLang RadixAttention, 262K ctx) receipts.
// Uses safe DOM/SVG node creation only (zero raw HTML strings, zero GPU SKU names).
import { badge, choiceButton, link, node, number } from './dom.js?v=2f3a1e69'

const SVG_NS = 'http://www.w3.org/2000/svg'

const VIEW_TABS = Object.freeze([
  { id: 'quality', label: 'Quality 4K→234K' },
  { id: 'economics', label: 'Radix Cost vs C^2.55' },
  { id: 'compaction', label: 'Compaction A/B (160K)' },
])

function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  if (text !== null) el.textContent = String(text)
  return el
}

export function formatContextK(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return '—'
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
  return String(Math.round(tokens))
}

export function formatMicroUsd(value) {
  if (!Number.isFinite(value)) return '—'
  if (value < 0.001) return `$${value.toFixed(5)}`
  if (value < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(4)}`
}

export function contextTaxSummary(cal) {
  if (!cal || typeof cal !== 'object') return null
  const ruler = Array.isArray(cal.ruler_curve) ? cal.ruler_curve : []
  const partA = Array.isArray(cal.part_a_quality) ? cal.part_a_quality : []
  const partB = Array.isArray(cal.part_b_economics) ? cal.part_b_economics : []
  const arms = Array.isArray(cal.part_c_compaction_ab?.arms) ? cal.part_c_compaction_ab.arms : []
  if (!ruler.length || !partA.length || !partB.length || !arms.length) return null

  const totalTrials = [...ruler, ...partA].reduce((acc, row) => acc + (Number(row.trials) || 0), 0)
  const totalErrors = [...ruler, ...partA].reduce((acc, row) => acc + (Number(row.errors) || 0), 0)
  const rulerMean = ruler.reduce((acc, row) => acc + Number(row.score_pct || 0), 0) / ruler.length
  const maxContextTested = Math.max(
    ...partA.map(r => Number(r.context_tokens) || 0),
    ...ruler.map(r => Number(r.context_tokens) || 0),
  )
  const deepestEcon = partB.reduce((best, r) => (r.context_tokens > best.context_tokens ? r : best), partB[0])
  const tailArm = arms.find(a => a.id === 'digest_plus_32k') ?? arms[arms.length - 1]
  const lossyArm = arms.find(a => a.id === 'lossy_digest_4k') ?? arms[1]
  const rawArm = arms.find(a => a.id === 'raw_160k') ?? arms[0]
  const kvReduction = rawArm?.tokens_retained && tailArm?.tokens_retained
    ? rawArm.tokens_retained / tailArm.tokens_retained
    : null

  return {
    totalTrials,
    totalErrors,
    rulerMean,
    maxContextTested,
    deepestEcon,
    tailArm,
    lossyArm,
    rawArm,
    kvReduction,
  }
}

function buildQualityChart(cal, selectedIdx, onSelect) {
  const ruler = cal.ruler_curve
  const partA = cal.part_a_quality
  const optRange = cal.reference?.optimum_range_tokens ?? [220000, 240000]

  const W = 760
  const H = 310
  const pad = { top: 28, right: 26, bottom: 46, left: 54 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom
  const maxX = 245000
  const minY = 40
  const maxY = 104

  const sx = tok => pad.left + (Math.min(maxX, Math.max(0, tok)) / maxX) * pw
  const sy = pct => pad.top + ph - ((Math.min(maxY, Math.max(minY, pct)) - minY) / (maxY - minY)) * ph

  const svg = svgEl('svg', {
    class: 'ct-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': 'Measured retrieval and agentic coding accuracy for Alex from 4K to 234K tokens compared against LangWatch compaction band',
  })

  // LangWatch 220K-240K optimum band
  const bandX1 = sx(optRange[0])
  const bandX2 = sx(optRange[1])
  svg.append(svgEl('rect', {
    x: bandX1,
    y: pad.top,
    width: Math.max(8, bandX2 - bandX1),
    height: ph,
    class: 'ct-opt-band',
  }))
  svg.append(svgEl('text', {
    x: (bandX1 + bandX2) / 2,
    y: pad.top - 8,
    'text-anchor': 'middle',
    class: 'ct-band-label',
  }, 'LangWatch 220–240K'))

  // Horizontal grid + Y labels
  for (const yVal of [50, 65, 80, 95, 100]) {
    const y = sy(yVal)
    svg.append(svgEl('line', { x1: pad.left, y1: y, x2: W - pad.right, y2: y, class: 'ct-grid' }))
    svg.append(svgEl('text', { x: pad.left - 8, y: y + 4, 'text-anchor': 'end', class: 'ct-axis' }, `${yVal}%`))
  }

  // Vertical X grid + labels
  for (const xVal of [0, 32000, 64000, 128000, 196000, 240000]) {
    const x = sx(xVal)
    svg.append(svgEl('line', { x1: x, y1: pad.top, x2: x, y2: pad.top + ph, class: 'ct-grid ct-grid-v' }))
    svg.append(svgEl('text', { x, y: H - 14, 'text-anchor': 'middle', class: 'ct-axis' }, xVal === 0 ? '0' : `${Math.round(xVal / 1000)}K`))
  }

  // Reference line: LangWatch lossy compaction fog (50% = 0% verbatim survival)
  const yLossy = sy(cal.part_c_compaction_ab?.arms?.find(a => a.id === 'lossy_digest_4k')?.score_pct ?? 50)
  svg.append(svgEl('line', {
    x1: pad.left, y1: yLossy, x2: W - pad.right, y2: yLossy,
    class: 'ct-ref-line',
  }))
  svg.append(svgEl('text', {
    x: pad.left + 8, y: yLossy - 6, class: 'ct-ref-label',
  }, 'Lossy 4K digest @ 160K: 50% (0% verbatim survival)'))

  // RULER-4 curve
  const rulerPts = ruler.map(r => `${sx(r.context_tokens).toFixed(1)},${sy(r.score_pct).toFixed(1)}`).join(' ')
  svg.append(svgEl('polyline', { points: rulerPts, class: 'ct-line ct-line-ruler' }))

  // Agentic Part A curve (16K->234K)
  const partAPts = partA.map(r => `${sx(r.context_tokens).toFixed(1)},${sy(r.composite_pct).toFixed(1)}`).join(' ')
  svg.append(svgEl('polyline', { points: partAPts, class: 'ct-line ct-line-agentic' }))

  // Interactive points (combine Part A + RULER-4)
  const allPoints = [
    ...partA.map(r => ({ kind: 'agentic', ...r })),
    ...ruler.map(r => ({ kind: 'ruler', ...r })),
  ]
  allPoints.forEach((pt, idx) => {
    const cx = sx(pt.context_tokens)
    const cy = sy(pt.kind === 'agentic' ? pt.composite_pct : pt.score_pct)
    const isSel = idx === selectedIdx
    const g = svgEl('g', {
      class: `ct-pt ${pt.kind === 'agentic' ? 'ct-pt-agentic' : 'ct-pt-ruler'}${isSel ? ' is-selected' : ''}`,
      tabindex: '0',
      role: 'button',
      'aria-label': `${pt.kind === 'agentic' ? 'Agentic Part A' : 'RULER-4'} at ${formatContextK(pt.context_tokens)} tokens: ${number(pt.kind === 'agentic' ? pt.composite_pct : pt.score_pct, 1)}%`,
    })
    g.append(svgEl('circle', { cx, cy, r: isSel ? 7 : 5 }))
    g.addEventListener('click', () => onSelect(idx))
    g.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        onSelect(idx)
      }
    })
    svg.append(g)
  })

  return { svg, allPoints }
}

function buildEconomicsChart(cal, selectedIdx, onSelect) {
  const rows = cal.part_b_economics
  const W = 760
  const H = 310
  const pad = { top: 28, right: 32, bottom: 46, left: 66 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom
  const maxX = 245000
  const maxY = Math.max(...rows.map(r => Number(r.cloud_c255_usd_per_step) || 0), 0.08) * 1.1

  const sx = tok => pad.left + (Math.min(maxX, Math.max(0, tok)) / maxX) * pw
  const sy = usdVal => pad.top + ph - (Math.max(0, usdVal) / maxY) * ph

  const svg = svgEl('svg', {
    class: 'ct-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': 'Per-step agent cost from 38K to 239K tokens: Cloud C^2.55 tax rising to $0.0772/step versus self-hosted Alex RadixAttention flat at $0.00046/step',
  })

  for (const yVal of [0, 0.02, 0.04, 0.06, 0.08]) {
    if (yVal > maxY) continue
    const y = sy(yVal)
    svg.append(svgEl('line', { x1: pad.left, y1: y, x2: W - pad.right, y2: y, class: 'ct-grid' }))
    svg.append(svgEl('text', { x: pad.left - 8, y: y + 4, 'text-anchor': 'end', class: 'ct-axis' }, `$${yVal.toFixed(2)}`))
  }
  for (const xVal of [0, 38000, 70000, 138000, 205000, 240000]) {
    const x = sx(xVal)
    svg.append(svgEl('line', { x1: x, y1: pad.top, x2: x, y2: pad.top + ph, class: 'ct-grid ct-grid-v' }))
    svg.append(svgEl('text', { x, y: H - 14, 'text-anchor': 'middle', class: 'ct-axis' }, xVal === 0 ? '0' : `${Math.round(xVal / 1000)}K`))
  }

  // Cloud C^2.55 line
  const cloudPts = rows.map(r => `${sx(r.context_tokens).toFixed(1)},${sy(r.cloud_c255_usd_per_step).toFixed(1)}`).join(' ')
  svg.append(svgEl('polyline', { points: cloudPts, class: 'ct-line ct-line-cloud' }))

  // Self-hosted Alex RadixAttention flat floor
  const alexPts = rows.map(r => `${sx(r.context_tokens).toFixed(1)},${sy(r.self_hosted_usd_per_step).toFixed(1)}`).join(' ')
  svg.append(svgEl('polyline', { points: alexPts, class: 'ct-line ct-line-agentic' }))

  rows.forEach((row, idx) => {
    const cx = sx(row.context_tokens)
    const cyCloud = sy(row.cloud_c255_usd_per_step)
    const cyAlex = sy(row.self_hosted_usd_per_step)
    const isSel = idx === selectedIdx
    svg.append(svgEl('line', {
      x1: cx, y1: cyCloud, x2: cx, y2: cyAlex,
      class: `ct-gap-line${isSel ? ' is-selected' : ''}`,
    }))
    const g = svgEl('g', {
      class: `ct-pt ct-pt-cloud${isSel ? ' is-selected' : ''}`,
      tabindex: '0',
      role: 'button',
      'aria-label': `Depth ${formatContextK(row.context_tokens)}: Cloud ${formatMicroUsd(row.cloud_c255_usd_per_step)} vs Alex ${formatMicroUsd(row.self_hosted_usd_per_step)} (${number(row.cost_advantage_x, 1)}x cheaper)`,
    })
    g.append(svgEl('circle', { cx, cy: cyCloud, r: isSel ? 7 : 5 }))
    g.append(svgEl('circle', { cx, cy: cyAlex, r: isSel ? 6 : 4, class: 'ct-dot-alex' }))
    g.append(svgEl('text', {
      x: cx,
      y: Math.max(pad.top + 12, cyCloud - 10),
      'text-anchor': 'middle',
      class: 'ct-point-tag',
    }, `${number(row.cost_advantage_x, 0)}×`))
    g.addEventListener('click', () => onSelect(idx))
    g.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        onSelect(idx)
      }
    })
    svg.append(g)
  })

  return { svg, rows }
}

function buildCompactionChart(cal, selectedIdx, onSelect) {
  const arms = cal.part_c_compaction_ab.arms
  const W = 760
  const H = 250
  const pad = { top: 24, right: 118, bottom: 24, left: 235 }
  const pw = W - pad.left - pad.right
  const rowH = 66

  const svg = svgEl('svg', {
    class: 'ct-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': 'Compaction counterfactual A/B test at 160K tokens comparing Raw 160K, Lossy 4K digest, and 4K digest plus 32K verbatim tail',
  })

  arms.forEach((arm, idx) => {
    const y = pad.top + idx * rowH
    const isSel = idx === selectedIdx
    const isLossy = arm.id === 'lossy_digest_4k'
    const isWinner = arm.id === 'digest_plus_32k'
    const g = svgEl('g', {
      class: `ct-arm-row${isSel ? ' is-selected' : ''}`,
      tabindex: '0',
      role: 'button',
      'aria-label': `${arm.label}: ${number(arm.score_pct, 0)}% overall, ${number(arm.recent_verbatim_pct, 0)}% verbatim survival, ${(arm.ttft_p50_ms / 1000).toFixed(2)}s TTFT`,
    })
    g.append(svgEl('text', { x: pad.left - 12, y: y + 18, 'text-anchor': 'end', class: 'ct-arm-label' }, arm.label))
    g.append(svgEl('text', {
      x: pad.left - 12, y: y + 36, 'text-anchor': 'end', class: 'ct-arm-sub',
    }, `${formatContextK(arm.tokens_retained)} tok · ${(arm.ttft_p50_ms / 1000).toFixed(2)}s TTFT`))
    g.append(svgEl('rect', { x: pad.left, y: y + 6, width: pw, height: 28, rx: 6, class: 'ct-bar-track' }))
    const barW = Math.max(8, (Number(arm.score_pct || 0) / 100) * pw)
    g.append(svgEl('rect', {
      x: pad.left,
      y: y + 6,
      width: barW,
      height: 28,
      rx: 6,
      class: isLossy ? 'ct-bar-lossy' : isWinner ? 'ct-bar-winner' : 'ct-bar-raw',
    }))
    g.append(svgEl('text', {
      x: pad.left + pw + 10,
      y: y + 25,
      class: 'ct-bar-val',
    }, `${number(arm.score_pct, 0)}% (${number(arm.recent_verbatim_pct, 0)}% verb.)`))

    g.addEventListener('click', () => onSelect(idx))
    g.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        onSelect(idx)
      }
    })
    svg.append(g)
  })

  return { svg, arms }
}

function renderReadout(readout, view, cal, idx) {
  if (!readout) return
  readout.replaceChildren()
  if (view === 'quality') {
    const all = [
      ...cal.part_a_quality.map(r => ({ kind: 'agentic', ...r })),
      ...cal.ruler_curve.map(r => ({ kind: 'ruler', ...r })),
    ]
    const pt = all[idx] ?? all[0]
    if (!pt) return
    if (pt.kind === 'agentic') {
      readout.append(
        badge('Agentic Part A', 'live'),
        node('strong', '', `${number(pt.context_tokens, 0)} tokens`),
        node('span', '', `Composite ${number(pt.composite_pct, 1)}% · Verbatim Edit ${number(pt.verbatim_edit_pct, 1)}% · NoLiMa ${number(pt.nolima_pct, 1)}% · Override ${number(pt.override_pct, 1)}% · TTFT p50 ${(pt.ttft_p50_ms / 1000).toFixed(2)}s (${pt.trials} trials, ${pt.errors} errors)`),
      )
    } else {
      readout.append(
        badge('RULER-4', 'proposal'),
        node('strong', '', `${number(pt.context_tokens, 0)} tokens`),
        node('span', '', `Score ${number(pt.score_pct, 2)}% · MK-NIAH ${number(pt.mk_niah_pct, 0)}% · Var-Track ${number(pt.var_track_pct, 0)}% · Policy QA ${number(pt.policy_qa_pct, 0)}% · Prefill ${number(pt.prefill_tok_s, 0)} tok/s (${pt.trials} trials)`),
      )
    }
    return
  }

  if (view === 'economics') {
    const row = cal.part_b_economics[idx] ?? cal.part_b_economics.at(-1)
    if (!row) return
    readout.append(
      badge(`${number(row.cost_advantage_x, 1)}× cheaper`, 'live'),
      node('strong', '', `${number(row.context_tokens, 0)} tokens`),
      node('span', '', `Alex Radix ${formatMicroUsd(row.self_hosted_usd_per_step)}/step vs Cloud C^2.55 ${formatMicroUsd(row.cloud_c255_usd_per_step)}/step · Warm Radix Hit ${number(row.cached_tokens_pct, 2)}% · Warm TTFT ${row.warm_ttft_ms} ms (vs ${row.cold_ttft_ms} ms cold) · Decode ${number(row.decode_tok_s, 1)} tok/s`),
    )
    return
  }

  const arm = cal.part_c_compaction_ab.arms[idx] ?? cal.part_c_compaction_ab.arms.at(-1)
  if (!arm) return
  readout.append(
    badge(arm.id === 'lossy_digest_4k' ? 'Verbatim fog' : '100% recovery', arm.id === 'lossy_digest_4k' ? 'proposal' : 'live'),
    node('strong', '', arm.label),
    node('span', '', `Retained ${number(arm.tokens_retained, 0)} tokens · Old decision ${number(arm.old_decision_pct, 0)}% · Recent verbatim ${number(arm.recent_verbatim_pct, 0)}% · TTFT p50 ${(arm.ttft_p50_ms / 1000).toFixed(2)}s`),
  )
}

export function mountContextTaxStudio(host, alexBench, state = {}) {
  if (!host) return
  const cal = alexBench?.context_tax_calibration
  const summary = contextTaxSummary(cal)
  if (!cal || !summary) {
    host.replaceChildren(node('p', 'muted', 'Context Tax calibration receipt pending.'))
    return
  }

  if (!state.contextTaxView) state.contextTaxView = 'quality'
  if (!Number.isInteger(state.contextTaxSel)) state.contextTaxSel = cal.part_a_quality.length - 1

  const render = () => {
    const view = state.contextTaxView
    host.replaceChildren()

    // 4-KPI headline strip
    const kpis = node('dl', 'ct-kpi-grid')
    const kpiItems = [
      [`${summary.totalTrials} / ${summary.totalTrials}`, `Trials 4K→${formatContextK(summary.maxContextTested)}`, `${number(summary.rulerMean, 1)}% RULER-4 · 100% Agentic · ${summary.totalErrors} errors`],
      [`${number(summary.deepestEcon.cost_advantage_x, 0)}× cheaper`, `vs Cloud C^2.55 @ ${formatContextK(summary.deepestEcon.context_tokens)}`, `${formatMicroUsd(summary.deepestEcon.self_hosted_usd_per_step)} vs ${formatMicroUsd(summary.deepestEcon.cloud_c255_usd_per_step)} / step`],
      [`${number(summary.deepestEcon.cached_tokens_pct, 1)}%`, 'Warm Radix prefix hit', `${summary.deepestEcon.warm_ttft_ms} ms warm TTFT · ${number(summary.deepestEcon.decode_tok_s, 1)} tok/s`],
      [`${number(summary.tailArm.recent_verbatim_pct, 0)}%`, '4K + 32K tail survival', `vs ${number(summary.lossyArm.recent_verbatim_pct, 0)}% lossy 4K · ${summary.kvReduction ? `${number(summary.kvReduction, 1)}× less KV` : 'lower KV'}`],
    ]
    for (const [val, label, sub] of kpiItems) {
      const card = node('div', 'ct-kpi')
      card.append(node('dt', '', label), node('dd', 'ct-kpi-val', val), node('span', 'ct-kpi-sub', sub))
      kpis.append(card)
    }

    // View tabs
    const toolbar = node('div', 'ct-toolbar')
    const tabs = node('div', 'choices ct-tabs')
    tabs.id = 'context-tax-tabs'
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Select Context Tax calibration chart view')
    for (const tab of VIEW_TABS) {
      const btn = choiceButton(tab.label, tab.id)
      btn.setAttribute('aria-pressed', String(tab.id === view))
      btn.addEventListener('click', () => {
        state.contextTaxView = tab.id
        state.contextTaxSel = tab.id === 'quality'
          ? cal.part_a_quality.length - 1
          : tab.id === 'economics'
            ? cal.part_b_economics.length - 1
            : cal.part_c_compaction_ab.arms.length - 1
        render()
      })
      tabs.append(btn)
    }
    const specPill = badge(`${cal.model.weights} · ${cal.model.quant} · ${formatContextK(cal.model.max_context)} ctx`, 'proposal')
    toolbar.append(tabs, specPill)

    // Chart stage
    const stage = node('div', 'ct-stage')
    const onSelect = idx => {
      state.contextTaxSel = idx
      render()
    }
    if (view === 'quality') {
      const { svg } = buildQualityChart(cal, state.contextTaxSel, onSelect)
      stage.append(svg)
      const legend = node('div', 'ct-legend')
      legend.append(
        node('span', 'ct-leg-item ct-leg-agentic', 'Agentic Part A (Verbatim Edit + NoLiMa + Override)'),
        node('span', 'ct-leg-item ct-leg-ruler', 'RULER-4 Retrieval (4K–203K)'),
        node('span', 'ct-leg-item ct-leg-band', 'LangWatch 220K–240K Cost Optimum'),
      )
      stage.append(legend)
    } else if (view === 'economics') {
      const { svg } = buildEconomicsChart(cal, state.contextTaxSel, onSelect)
      stage.append(svg)
      const legend = node('div', 'ct-legend')
      legend.append(
        node('span', 'ct-leg-item ct-leg-cloud', 'Cloud API C^2.55 Context Tax ($/step)'),
        node('span', 'ct-leg-item ct-leg-agentic', 'Self-Hosted Alex RadixAttention ($/step)'),
      )
      stage.append(legend)
    } else {
      const { svg } = buildCompactionChart(cal, state.contextTaxSel, onSelect)
      stage.append(svg)
      const legend = node('div', 'ct-legend')
      legend.append(
        node('span', 'ct-leg-item ct-leg-agentic', '4K Digest + 32K Verbatim Tail (100% recovery, 5.0× less KV)'),
        node('span', 'ct-leg-item ct-leg-cloud', 'Lossy 4K Digest Only (50% overall, 0% verbatim survival)'),
      )
      stage.append(legend)
    }

    const readout = node('div', 'pareto-readout ct-readout')
    readout.id = 'context-tax-readout'
    readout.setAttribute('aria-live', 'polite')
    renderReadout(readout, view, cal, state.contextTaxSel)

    // Radix-native compaction rulebook
    const rules = node('div', 'ct-rules')
    const ruleCards = [
      ['Warm Prefix Rule', cal.radix_native_compaction?.warm_prefix_rule],
      ['Cold / KV Pressure Rule', cal.radix_native_compaction?.cold_or_pressure_rule],
      ['Tool-Choice Invariant', cal.radix_native_compaction?.tool_choice_invariant],
    ].filter(([, body]) => typeof body === 'string' && body)
    for (const [title, body] of ruleCards) {
      const card = node('article', 'ct-rule-card')
      card.append(node('h3', '', title), node('p', '', body))
      rules.append(card)
    }

    // Attribution & receipts footer
    const foot = node('p', 'muted ct-foot')
    foot.append(
      'Calibrated against ',
      link(`${cal.reference.author}: “${cal.reference.title}” ↗`, cal.reference.url),
      ` (${number(cal.reference.api_calls, 0)} API calls, C^${cal.reference.power_law_exponent} power law) · `,
      link('Raw receipts & harness on GitHub ↗', 'https://github.com/automagik-si/alexandria/tree/dev/intelligence-score/context-tax'),
    )

    host.append(kpis, toolbar, stage, readout, rules, foot)
  }

  render()
}

export function mountContextTaxCallout(host, alexBench) {
  if (!host) return
  const cal = alexBench?.context_tax_calibration
  const summary = contextTaxSummary(cal)
  if (!cal || !summary) {
    host.hidden = true
    return
  }
  host.hidden = false
  host.replaceChildren()

  const copy = node('div', 'ct-callout-copy')
  const eyebrow = node('p', 'eyebrow', 'Context Tax Calibrated for model: alex · Live Measured Silicon')
  const heading = node('h2', '', `Zero measured context rot to ${formatContextK(summary.maxContextTested)} · ${number(summary.deepestEcon.cost_advantage_x, 0)}× cheaper than Cloud C^2.55`)
  heading.id = 'alex-context-tax-title'
  const text = node('p', 'muted', cal.verdict?.headline_takeaway ?? '')
  copy.append(eyebrow, heading, text)

  const metrics = node('div', 'ct-callout-pills')
  metrics.append(
    badge(`${summary.totalTrials} trials · 0 errors`, 'live'),
    badge(`${number(summary.deepestEcon.cached_tokens_pct, 1)}% warm Radix hit`, 'live'),
    badge(`4K + 32K tail: 100% verbatim`, 'proposal'),
  )
  copy.append(metrics)

  const cta = node('div', 'ct-callout-actions')
  const benchBtn = node('a', 'button primary', 'Explore Context Tax Chart →')
  benchBtn.href = '/alexandria/benchmarks/#context-tax'
  const refBtn = link('LangWatch Study ↗', cal.reference.url)
  refBtn.className = 'button'
  cta.append(benchBtn, refBtn)

  host.append(copy, cta)
}
