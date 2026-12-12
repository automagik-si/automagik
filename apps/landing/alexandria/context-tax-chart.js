// Interactive 3-panel SVG chart for "Context Tax Calibrated for Alex":
// calibrates Rogerio Chaves / LangWatch's coding-agent Context Tax (cumulative C^2.55
// session cost law, 220K-240K optimum, 41.9% vs 17.7% post-compaction fog) against live measured
// Qwen/Qwen4-35B-A3B (NVFP4 + fp4_e4m3_block16 KV + SGLang RadixAttention, 262K ctx) receipts.
// Uses safe DOM/SVG node creation only (zero raw HTML strings, zero GPU SKU names).
import { badge, choiceButton, link, node, number } from './dom.js?v=20d998c0'

const SVG_NS = 'http://www.w3.org/2000/svg'

const VIEW_TABS = Object.freeze([
  { id: 'quality', label: 'Quality 4K→234K' },
  { id: 'economics', label: 'Radix vs Cloud Cost' },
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
  const digits = value < 0.001 ? 5 : 4
  return `$${value.toFixed(digits)}`
}

export function contextTaxSummary(cal) {
  if (!cal || typeof cal !== 'object') return null
  const ruler = Array.isArray(cal.ruler_curve) ? cal.ruler_curve : []
  const partA = Array.isArray(cal.part_a_quality) ? cal.part_a_quality : []
  const partB = Array.isArray(cal.part_b_economics) ? cal.part_b_economics : []
  const arms = Array.isArray(cal.part_c_compaction_ab?.arms) ? cal.part_c_compaction_ab.arms : []
  if (!ruler.length || !partA.length || !partB.length || !arms.length) return null
  if (!cal.model || typeof cal.model !== 'object' || !cal.reference || typeof cal.reference !== 'object') return null

  const totalTrials = [...ruler, ...partA].reduce((acc, row) => acc + (Number(row.trials) || 0), 0)
  const totalErrors = [...ruler, ...partA].reduce((acc, row) => acc + (Number(row.errors) || 0), 0)
  const completedTrials = Math.max(0, totalTrials - totalErrors)
  const rulerScores = ruler.map(r => Number(r.score_pct || 0))
  const rulerMean = rulerScores.reduce((acc, v) => acc + v, 0) / rulerScores.length
  const rulerMin = Math.min(...rulerScores)
  const agenticScores = partA.map(r => Number(r.composite_pct || 0))
  const agenticMean = agenticScores.reduce((acc, v) => acc + v, 0) / agenticScores.length
  const agenticMin = Math.min(...agenticScores)
  const maxContextTested = Math.max(
    ...partA.map(r => Number(r.context_tokens) || 0),
    ...ruler.map(r => Number(r.context_tokens) || 0),
  )
  const deepestEcon = partB.reduce((best, r) => (r.context_tokens > best.context_tokens ? r : best), partB[0])
  const tailArm = arms.find(a => a.id === 'digest_plus_32k') ?? arms[arms.length - 1]
  const lossyArm = arms.find(a => a.id === 'lossy_digest_4k') ?? arms[1] ?? arms[0]
  const rawArm = arms.find(a => a.id === 'raw_160k') ?? arms[0]
  const kvReduction = rawArm?.tokens_retained && tailArm?.tokens_retained
    ? rawArm.tokens_retained / tailArm.tokens_retained
    : null

  return {
    totalTrials,
    totalErrors,
    completedTrials,
    rulerMean,
    rulerMin,
    agenticMean,
    agenticMin,
    maxContextTested,
    deepestEcon,
    tailArm,
    lossyArm,
    rawArm,
    kvReduction,
  }
}

function buildQualityChart(cal, summary, selectedIdx, onSelect, onPreview) {
  const ruler = cal.ruler_curve
  const partA = cal.part_a_quality
  const optRange = Array.isArray(cal.reference?.optimum_range_tokens) ? cal.reference.optimum_range_tokens : [220000, 240000]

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
    role: 'group',
    'aria-label': `Measured retrieval and agentic coding accuracy for Alex from 4K to ${formatContextK(summary.maxContextTested)} tokens (${number(summary.agenticMin, 0)}% agentic, ${number(summary.rulerMin, 1)}%–100% RULER-4)`,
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
    x: Math.min(W - pad.right - 64, (bandX1 + bandX2) / 2),
    y: pad.top - 8,
    'text-anchor': 'middle',
    class: 'ct-band-label',
  }, `LangWatch ${formatContextK(optRange[0])}–${formatContextK(optRange[1])}`))

  // Horizontal grid + evenly spaced Y labels
  for (const yVal of [50, 65, 80, 90, 100]) {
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

  // Reference line: lossy compaction arm score
  const lossyScore = Number(summary.lossyArm.score_pct || 50)
  const lossyVerb = Number(summary.lossyArm.recent_verbatim_pct || 0)
  const yLossy = sy(lossyScore)
  svg.append(svgEl('line', {
    x1: pad.left, y1: yLossy, x2: W - pad.right, y2: yLossy,
    class: 'ct-ref-line',
  }))
  svg.append(svgEl('text', {
    x: pad.left + 8, y: yLossy - 6, class: 'ct-ref-label',
  }, `Lossy 4K digest @ ${formatContextK(cal.part_c_compaction_ab.context_tokens)}: ${number(lossyScore, 0)}% (${number(lossyVerb, 0)}% verbatim)`))

  // RULER-4 curve
  const rulerPts = ruler.map(r => `${sx(r.context_tokens).toFixed(1)},${sy(r.score_pct).toFixed(1)}`).join(' ')
  svg.append(svgEl('polyline', { points: rulerPts, class: 'ct-line ct-line-ruler' }))

  // Agentic Part A curve
  const partAPts = partA.map(r => `${sx(r.context_tokens).toFixed(1)},${sy(r.composite_pct).toFixed(1)}`).join(' ')
  svg.append(svgEl('polyline', { points: partAPts, class: 'ct-line ct-line-agentic' }))

  // Interactive points (combine Part A + RULER-4)
  const allPoints = [
    ...partA.map(r => ({ kind: 'agentic', ...r })),
    ...ruler.map(r => ({ kind: 'ruler', ...r })),
  ]
  const pointNodes = []
  allPoints.forEach((pt, idx) => {
    const cx = sx(pt.context_tokens)
    const cy = sy(pt.kind === 'agentic' ? pt.composite_pct : pt.score_pct)
    const isSel = idx === selectedIdx
    const g = svgEl('g', {
      class: `ct-pt ${pt.kind === 'agentic' ? 'ct-pt-agentic' : 'ct-pt-ruler'}${isSel ? ' is-selected' : ''}`,
      'data-ct-idx': idx,
      tabindex: '0',
      role: 'button',
      'aria-pressed': String(isSel),
      'aria-label': `${pt.kind === 'agentic' ? 'Agentic Part A' : 'RULER-4'} at ${formatContextK(pt.context_tokens)} tokens: ${number(pt.kind === 'agentic' ? pt.composite_pct : pt.score_pct, 1)}%`,
    })
    const dot = svgEl('circle', { cx, cy, r: isSel ? 7 : 5 })
    g.append(dot)
    g.addEventListener('click', () => onSelect(idx))
    g.addEventListener('pointerenter', () => onPreview(idx))
    g.addEventListener('focus', () => onPreview(idx))
    g.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        onSelect(idx)
      }
    })
    pointNodes.push({ g, dot })
    svg.append(g)
  })

  const syncSelected = nextIdx => {
    pointNodes.forEach(({ g, dot }, i) => {
      const sel = i === nextIdx
      g.classList.toggle('is-selected', sel)
      g.setAttribute('aria-pressed', String(sel))
      dot.setAttribute('r', sel ? '7' : '5')
    })
  }

  return { svg, syncSelected }
}

function buildEconomicsChart(cal, summary, selectedIdx, onSelect, onPreview) {
  const rows = cal.part_b_economics
  const W = 760
  const H = 310
  const pad = { top: 28, right: 36, bottom: 46, left: 66 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom
  const maxX = 245000
  const maxY = Math.max(...rows.map(r => Number(r.cloud_c255_usd_per_step) || 0), 0.08) * 1.1

  const sx = tok => pad.left + (Math.min(maxX, Math.max(0, tok)) / maxX) * pw
  const sy = usdVal => pad.top + ph - (Math.max(0, usdVal) / maxY) * ph
  const deep = summary.deepestEcon

  const svg = svgEl('svg', {
    class: 'ct-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'group',
    'aria-label': `Per-step agent cost up to ${formatContextK(deep.context_tokens)} tokens: Cloud API per-step cost reaching ${formatMicroUsd(deep.cloud_c255_usd_per_step)} versus self-hosted Alex RadixAttention at ${formatMicroUsd(deep.self_hosted_usd_per_step)} (${number(deep.cost_advantage_x, 1)}x cheaper)`,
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

  // Cloud per-step cost curve
  const cloudPts = rows.map(r => `${sx(r.context_tokens).toFixed(1)},${sy(r.cloud_c255_usd_per_step).toFixed(1)}`).join(' ')
  svg.append(svgEl('polyline', { points: cloudPts, class: 'ct-line ct-line-cloud' }))

  // Self-hosted Alex RadixAttention flat floor
  const alexPts = rows.map(r => `${sx(r.context_tokens).toFixed(1)},${sy(r.self_hosted_usd_per_step).toFixed(1)}`).join(' ')
  svg.append(svgEl('polyline', { points: alexPts, class: 'ct-line ct-line-agentic' }))

  const rowNodes = []
  rows.forEach((row, idx) => {
    const cx = sx(row.context_tokens)
    const cyCloud = sy(row.cloud_c255_usd_per_step)
    const cyAlex = sy(row.self_hosted_usd_per_step)
    const isSel = idx === selectedIdx
    const gapLine = svgEl('line', {
      x1: cx, y1: cyCloud, x2: cx, y2: cyAlex,
      class: `ct-gap-line${isSel ? ' is-selected' : ''}`,
    })
    svg.append(gapLine)
    const g = svgEl('g', {
      class: `ct-pt ct-pt-cloud${isSel ? ' is-selected' : ''}`,
      'data-ct-idx': idx,
      tabindex: '0',
      role: 'button',
      'aria-pressed': String(isSel),
      'aria-label': `Depth ${formatContextK(row.context_tokens)}: Cloud ${formatMicroUsd(row.cloud_c255_usd_per_step)} vs Alex ${formatMicroUsd(row.self_hosted_usd_per_step)} (${number(row.cost_advantage_x, 1)}x cheaper)`,
    })
    const cDot = svgEl('circle', { cx, cy: cyCloud, r: isSel ? 7 : 5 })
    const aDot = svgEl('circle', { cx, cy: cyAlex, r: isSel ? 6 : 4, class: 'ct-dot-alex' })
    g.append(cDot, aDot)
    g.append(svgEl('text', {
      x: Math.min(W - pad.right - 16, cx),
      y: Math.max(pad.top + 12, cyCloud - 10),
      'text-anchor': 'middle',
      class: 'ct-point-tag',
    }, `${number(row.cost_advantage_x, 0)}×`))
    g.addEventListener('click', () => onSelect(idx))
    g.addEventListener('pointerenter', () => onPreview(idx))
    g.addEventListener('focus', () => onPreview(idx))
    g.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        onSelect(idx)
      }
    })
    rowNodes.push({ g, gapLine, cDot, aDot })
    svg.append(g)
  })

  const syncSelected = nextIdx => {
    rowNodes.forEach(({ g, gapLine, cDot, aDot }, i) => {
      const sel = i === nextIdx
      g.classList.toggle('is-selected', sel)
      g.setAttribute('aria-pressed', String(sel))
      gapLine.classList.toggle('is-selected', sel)
      cDot.setAttribute('r', sel ? '7' : '5')
      aDot.setAttribute('r', sel ? '6' : '4')
    })
  }

  return { svg, syncSelected }
}

function buildCompactionChart(cal, selectedIdx, onSelect, onPreview) {
  const arms = cal.part_c_compaction_ab.arms
  const W = 760
  const H = 250
  // Wide right gutter (152px) guarantees '100% (100% verb.)' fits well inside the 760px viewBox.
  const pad = { top: 24, right: 152, bottom: 24, left: 235 }
  const pw = W - pad.left - pad.right
  const rowH = 66

  const svg = svgEl('svg', {
    class: 'ct-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'group',
    'aria-label': `Compaction counterfactual A/B test at ${formatContextK(cal.part_c_compaction_ab.context_tokens)} tokens comparing raw, lossy digest, and digest plus verbatim tail`,
  })

  const armNodes = []
  arms.forEach((arm, idx) => {
    const y = pad.top + idx * rowH
    const isSel = idx === selectedIdx
    const isLossy = arm.id === 'lossy_digest_4k'
    const isWinner = arm.id === 'digest_plus_32k'
    const g = svgEl('g', {
      class: `ct-arm-row${isSel ? ' is-selected' : ''}`,
      'data-ct-idx': idx,
      tabindex: '0',
      role: 'button',
      'aria-pressed': String(isSel),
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
    g.addEventListener('pointerenter', () => onPreview(idx))
    g.addEventListener('focus', () => onPreview(idx))
    g.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        onSelect(idx)
      }
    })
    armNodes.push(g)
    svg.append(g)
  })

  const syncSelected = nextIdx => {
    armNodes.forEach((g, i) => {
      const sel = i === nextIdx
      g.classList.toggle('is-selected', sel)
      g.setAttribute('aria-pressed', String(sel))
    })
  }

  return { svg, syncSelected }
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
      node('span', '', `Alex Radix ${formatMicroUsd(row.self_hosted_usd_per_step)}/step vs Cloud API ${formatMicroUsd(row.cloud_c255_usd_per_step)}/step · Warm Radix Hit ${number(row.cached_tokens_pct, 2)}% · Warm TTFT ${row.warm_ttft_ms} ms (vs ${row.cold_ttft_ms} ms cold) · Decode ${number(row.decode_tok_s, 1)} tok/s`),
    )
    return
  }

  const arm = cal.part_c_compaction_ab.arms[idx] ?? cal.part_c_compaction_ab.arms.at(-1)
  if (!arm) return
  readout.append(
    badge(arm.id === 'lossy_digest_4k' ? 'Verbatim fog' : `${number(arm.recent_verbatim_pct, 0)}% recovery`, arm.id === 'lossy_digest_4k' ? 'proposal' : 'live'),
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

  const deep = summary.deepestEcon
  const optRange = Array.isArray(cal.reference.optimum_range_tokens) ? cal.reference.optimum_range_tokens : [220000, 240000]

  // 1. Static KPI strip (derived 100% from live/bundled receipts)
  const kpis = node('dl', 'ct-kpi-grid')
  const kpiItems = [
    [
      `${summary.completedTrials} / ${summary.totalTrials}`,
      `Trials 4K→${formatContextK(summary.maxContextTested)}`,
      `${number(summary.rulerMean, 1)}% RULER-4 (min ${number(summary.rulerMin, 1)}%) · ${number(summary.agenticMean, 1)}% Agentic · ${summary.totalErrors} errors`,
    ],
    [
      `${number(deep.cost_advantage_x, 0)}× cheaper`,
      `vs Cloud API @ ${formatContextK(deep.context_tokens)}`,
      `${formatMicroUsd(deep.self_hosted_usd_per_step)} vs ${formatMicroUsd(deep.cloud_c255_usd_per_step)} / step`,
    ],
    [
      `${number(deep.cached_tokens_pct, 1)}%`,
      'Warm Radix prefix hit',
      `${deep.warm_ttft_ms} ms warm TTFT · ${number(deep.decode_tok_s, 1)} tok/s`,
    ],
    [
      `${number(summary.tailArm.recent_verbatim_pct, 0)}%`,
      '4K + 32K tail survival',
      `vs ${number(summary.lossyArm.recent_verbatim_pct, 0)}% lossy 4K · ${summary.kvReduction ? `${number(summary.kvReduction, 1)}× less KV` : 'lower KV'}`,
    ],
  ]
  for (const [val, label, sub] of kpiItems) {
    const card = node('div', 'ct-kpi')
    card.append(node('dt', '', label), node('dd', 'ct-kpi-val', val), node('span', 'ct-kpi-sub', sub))
    kpis.append(card)
  }

  // 2. Persistent toolbar (never destroyed on tab switch so keyboard focus stays intact!)
  const toolbar = node('div', 'ct-toolbar')
  const tabs = node('div', 'choices ct-tabs')
  tabs.id = 'context-tax-tabs'
  tabs.setAttribute('role', 'group')
  tabs.setAttribute('aria-label', 'Select Context Tax calibration chart view')
  const tabButtons = new Map()
  for (const tab of VIEW_TABS) {
    const btn = choiceButton(tab.label, tab.id)
    btn.setAttribute('aria-pressed', String(tab.id === state.contextTaxView))
    tabButtons.set(tab.id, btn)
    tabs.append(btn)
  }
  const specPill = badge(`${cal.model.weights} · ${cal.model.quant} · ${formatContextK(cal.model.max_context)} ctx`, 'proposal')
  toolbar.append(tabs, specPill)

  // 3. Mutable stage + live readout
  const stage = node('div', 'ct-stage')
  const readout = node('div', 'pareto-readout ct-readout')
  readout.id = 'context-tax-readout'
  readout.setAttribute('aria-live', 'polite')

  let syncSelection = () => {}

  const renderStage = () => {
    const view = state.contextTaxView
    for (const [id, btn] of tabButtons) btn.setAttribute('aria-pressed', String(id === view))
    stage.replaceChildren()

    const onSelect = idx => {
      state.contextTaxSel = idx
      syncSelection(idx)
      renderReadout(readout, view, cal, idx)
    }
    const onPreview = idx => {
      renderReadout(readout, view, cal, idx)
    }

    if (view === 'quality') {
      const built = buildQualityChart(cal, summary, state.contextTaxSel, onSelect, onPreview)
      syncSelection = built.syncSelected
      stage.append(built.svg)
      const legend = node('div', 'ct-legend')
      legend.append(
        node('span', 'ct-leg-item ct-leg-agentic', `Agentic Part A (${number(summary.agenticMin, 0)}% Verbatim Edit + NoLiMa + Override)`),
        node('span', 'ct-leg-item ct-leg-ruler', `RULER-4 Retrieval (${number(summary.rulerMean, 1)}% mean, min ${number(summary.rulerMin, 1)}%)`),
        node('span', 'ct-leg-item ct-leg-band', `LangWatch ${formatContextK(optRange[0])}–${formatContextK(optRange[1])} Cost Optimum`),
      )
      stage.append(legend)
    } else if (view === 'economics') {
      const built = buildEconomicsChart(cal, summary, state.contextTaxSel, onSelect, onPreview)
      syncSelection = built.syncSelected
      stage.append(built.svg)
      const legend = node('div', 'ct-legend')
      legend.append(
        node('span', 'ct-leg-item ct-leg-cloud', `Cloud API Per-Step Cost (drives cumulative C^${cal.reference.power_law_exponent} session tax)`),
        node('span', 'ct-leg-item ct-leg-agentic', 'Self-Hosted Alex RadixAttention ($/step)'),
      )
      stage.append(legend)
    } else {
      const built = buildCompactionChart(cal, state.contextTaxSel, onSelect, onPreview)
      syncSelection = built.syncSelected
      stage.append(built.svg)
      const legend = node('div', 'ct-legend')
      legend.append(
        node('span', 'ct-leg-item ct-leg-agentic', `${summary.tailArm.label} (${number(summary.tailArm.recent_verbatim_pct, 0)}% verbatim${summary.kvReduction ? `, ${number(summary.kvReduction, 1)}× less KV` : ''})`),
        node('span', 'ct-leg-item ct-leg-cloud', `${summary.lossyArm.label} (${number(summary.lossyArm.score_pct, 0)}% overall, ${number(summary.lossyArm.recent_verbatim_pct, 0)}% verbatim)`),
      )
      stage.append(legend)
    }

    renderReadout(readout, view, cal, state.contextTaxSel)
  }

  for (const tab of VIEW_TABS) {
    tabButtons.get(tab.id).addEventListener('click', () => {
      state.contextTaxView = tab.id
      state.contextTaxSel = tab.id === 'quality'
        ? cal.part_a_quality.length - 1
        : tab.id === 'economics'
          ? cal.part_b_economics.length - 1
          : cal.part_c_compaction_ab.arms.length - 1
      renderStage()
    })
  }

  // 4. Radix-native compaction rulebook + attribution footer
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

  const foot = node('p', 'muted ct-foot')
  foot.append(
    'Calibrated against ',
    link(`${cal.reference.author}: “${cal.reference.title}” ↗`, cal.reference.url),
    ` (${number(cal.reference.api_calls, 0)} API calls, cumulative C^${cal.reference.power_law_exponent} session tax) · `,
    link('Raw receipts & harness on GitHub ↗', 'https://github.com/automagik-si/alexandria/tree/dev/intelligence-score/context-tax'),
  )

  host.replaceChildren(kpis, toolbar, stage, readout, rules, foot)
  renderStage()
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

  const deep = summary.deepestEcon
  const copy = node('div', 'ct-callout-copy')
  const eyebrow = node('p', 'eyebrow', 'Context Tax Calibrated for model: alex · Live Measured Silicon')
  const heading = node(
    'h2',
    '',
    `${number(summary.agenticMin, 0)}% agentic & ≥${Math.floor(summary.rulerMin)}% RULER-4 to ${formatContextK(summary.maxContextTested)} · ${number(deep.cost_advantage_x, 0)}× cheaper than Cloud API`,
  )
  heading.id = 'alex-context-tax-title'
  const text = node(
    'p',
    'muted',
    `${summary.completedTrials}/${summary.totalTrials} measured trials (${summary.totalErrors} errors) across 4K–${formatContextK(summary.maxContextTested)}: ${number(summary.agenticMean, 1)}% agentic verbatim-edit/NoLiMa/override and ${number(summary.rulerMean, 1)}% mean RULER-4 (min ${number(summary.rulerMin, 1)}%); self-hosted RadixAttention holds cost flat at ${formatMicroUsd(deep.self_hosted_usd_per_step)}/step (${number(deep.cost_advantage_x, 0)}× cheaper at ${formatContextK(deep.context_tokens)}), while 4K digest + 32K verbatim tail keeps ${number(summary.tailArm.recent_verbatim_pct, 0)}% verbatim recovery${summary.kvReduction ? ` with ${number(summary.kvReduction, 1)}× less KV` : ''}.`,
  )
  copy.append(eyebrow, heading, text)

  const metrics = node('div', 'ct-callout-pills')
  metrics.append(
    badge(`${summary.completedTrials}/${summary.totalTrials} trials · ${summary.totalErrors} errors`, 'live'),
    badge(`${number(deep.cached_tokens_pct, 1)}% warm Radix hit`, 'live'),
    badge(`4K + 32K tail: ${number(summary.tailArm.recent_verbatim_pct, 0)}% verbatim`, 'proposal'),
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
