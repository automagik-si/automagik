// Chart-first, low-text Alex-Bench dashboard (/alexandria/benchmarks/).
// Displays:
//   1. Compact 3-pillar scoreboard (Realism Mark, Unfold Bench, Artificial Analysis)
//   2. Frontier Intelligence vs Price / Bar chart (non-open reference models strictly at `high` effort)
//   3. Interactive Inference Pareto Frontier SVG (engine/precision stacks, hardware-agnostic)
//   4. Visual SVG Quantization Fidelity Bar Chart (BF16 / FP8 / NVFP4 / UD-IQ4_XS vs Q4_0 KV)
//   5. Visual Thinking ON vs OFF horizontal bars
//   6. Creator-card benchmark visual mini-bars + Knowledge Areas preview
//   7. Collapsible Methodology, Hardware Gate & Open Receipts drawer
// Hardware GPU names are intentionally omitted here and live exclusively in Local Models -> GPU Recipes.
import {
  AA_SELF_EVAL_DISCLOSURE, alexBenchPillarSummary, isPublishedAlexBench, isDecisionRouters, isEngineRanking, isGPUCatalog, isModelCatalog,
  isOpenBooks, isPowerTrioBench, isVerifiedPillarStatus, loadAlexBench, loadDecisionRouters,
  loadEngineRanking, loadGPUEconomics, loadModelCatalog, loadOpenBooks, loadPowerTrioBench,
} from './catalogs.js?v=20d998c0'
import { badge, byId, cell, choiceButton, definition, link, node, number, usd } from './dom.js?v=20d998c0'
import {
  mountAaParetoStudio, mountCodingHarnessesStudio, mountHeadToHead3Up, mountMultiModelStudio,
} from './aa-charts.js?v=20d998c0'
import { mountAlexEvolution } from './alex-evolution.js?v=20d998c0'
import { mountContextTaxStudio } from './context-tax-chart.js?v=20d998c0'
import { mountFrontierChart } from './frontier-chart.js?v=20d998c0'
import { renderKnowledgeAreas } from './knowledge-areas.js?v=20d998c0'
import { mountRefresh } from './refresh.js?v=20d998c0'

const SVG_NS = 'http://www.w3.org/2000/svg'

const PILLAR_STATUS_BADGES = {
  realism_mark: {
    live_verified: ['Live verified', 'live'],
    live_wave3_in_progress: ['Wave 3 Live', 'proposal'],
  },
  unfold_bench: {
    live_verified: ['Live verified', 'live'],
  },
  artificial_analysis: {
    live_verified: ['Live verified', 'live'],
  },
}

const GPU_ECONOMICS_ALIAS = new Map([
  ['rtx-pro-6000-96gb', 'rtx-pro-6000-maxq-96gb'],
])

const GPU_NAME_MAP = new Map([
  ['cmp-170hx-64gb', '1× NVIDIA CMP 170HX 64GB'],
  ['rtx-5090-32gb', '1× NVIDIA GeForce RTX 5090 32GB'],
  ['rtx-pro-6000-96gb', '1× RTX PRO 6000 Blackwell Server 96GB'],
  ['rtx-pro-6000-maxq-96gb', '1× NVIDIA RTX PRO 6000 Blackwell Max-Q 96GB'],
])

export function normalizeGpuName(gpu, recipeId = '') {
  if (typeof gpu === 'string') {
    const trimmed = gpu.trim()
    if (GPU_NAME_MAP.has(trimmed)) return GPU_NAME_MAP.get(trimmed)
    if (trimmed) return trimmed
  }
  const slug = typeof recipeId === 'string' ? recipeId.split('/')[1] : ''
  return GPU_NAME_MAP.get(slug) ?? slug ?? 'Compute Stack'
}

export function gpuSlugFromRun(run) {
  const fromRecipe = typeof run?.recipe_id === 'string' ? run.recipe_id.split('/')[1] : ''
  if (fromRecipe) return fromRecipe
  const raw = String(run?.gpu ?? '').toLowerCase()
  if (raw.includes('5090')) return 'rtx-5090-32gb'
  if (raw.includes('pro 6000')) return 'rtx-pro-6000-96gb'
  if (raw.includes('170hx')) return 'cmp-170hx-64gb'
  return ''
}

export function isReference5090Run(run, refGpuId) {
  const target = typeof refGpuId === 'string' && refGpuId ? refGpuId : 'rtx-5090-32gb'
  const slug = gpuSlugFromRun(run)
  if (slug && slug === target) return true
  return target === 'rtx-5090-32gb' && /rtx\s*5090/i.test(String(run?.gpu ?? ''))
}

export function formatJudgeName(judgeId) {
  if (typeof judgeId !== 'string' || !judgeId.trim()) return 'Visual Judge'
  return judgeId.trim().split(/[-_]+/).map(part => (
    /^\d/.test(part) ? part : part[0].toUpperCase() + part.slice(1)
  )).join(' ')
}

export function signed(value, digits = 1) {
  if (!Number.isFinite(value)) return '—'
  return `${value >= 0 ? '+' : ''}${number(value, digits, digits)}`
}

export function gpuHourlyRent(run, economics) {
  if (!economics?.gpus) return null
  const slug = gpuSlugFromRun(run)
  if (!slug) return null
  const mapped = GPU_ECONOMICS_ALIAS.get(slug) ?? slug
  if (Object.hasOwn(economics.gpus, mapped)) return economics.gpus[mapped].rent_usd_per_hr
  const prefix = slug.split('-').slice(0, 3).join('-')
  const match = Object.keys(economics.gpus).find(key => key.startsWith(prefix))
  return match ? economics.gpus[match].rent_usd_per_hr : null
}

export function quantGroupKey(weightsQuant, kvQuant) {
  const weights = String(weightsQuant ?? '').toUpperCase()
  const kv = String(kvQuant ?? '').toLowerCase()
  if (weights.includes('NVFP4') && kv === 'bf16') return 'nvfp4-bf16'
  if (weights === 'FP8' && kv === 'bf16') return 'fp8-bf16'
  if (weights.includes('UD-IQ4_XS') && kv === 'fp16') return 'iq4-fp16'
  if (weights.includes('UD-IQ4_XS') && kv === 'q4_0') return 'iq4-q4'
  return `${weights.toLowerCase()}-${kv}`
}

export function quantDisplayLabel(weightsQuant, kvQuant) {
  const key = quantGroupKey(weightsQuant, kvQuant)
  if (key === 'nvfp4-bf16') return 'NVFP4 / BF16 KV'
  if (key === 'fp8-bf16') return 'FP8 / BF16 KV'
  if (key === 'iq4-fp16') return 'UD-IQ4_XS / FP16 KV'
  if (key === 'iq4-q4') return 'UD-IQ4_XS / Q4_0 KV'
  return `${weightsQuant} / ${String(kvQuant ?? '').toUpperCase()} KV`
}

// Hardware-agnostic display label for Wave 3 stacks (no GPU SKU names on Alex-Bench).
function stackDisplayName(run, index) {
  const quant = quantDisplayLabel(run.weights_quant, run.kv_quant)
  const isXhigh = run.effort === 'xhigh' || String(run.recipe_id ?? '').includes('xhigh')
  const suffix = run.full_suite ? ` · #${run.rank ?? index + 1} Full` : (isXhigh ? ' · xhigh' : '')
  return `${run.engine} · ${quant}${suffix}`
}

function stackShortLabel(run, index) {
  const key = quantGroupKey(run.weights_quant, run.kv_quant)
  const isXhigh = run.effort === 'xhigh' || String(run.recipe_id ?? '').includes('xhigh')
  if (key === 'iq4-q4') return 'Strata · Q4 KV'
  if (key === 'iq4-fp16') return 'Strata · FP16 KV'
  if (key === 'fp8-bf16') return 'SGLang · FP8'
  if (key === 'nvfp4-bf16') {
    if (isXhigh) return 'SGLang · NVFP4 xh'
    return index === 0 ? 'SGLang · NVFP4 (A)' : 'SGLang · NVFP4 (B)'
  }
  return `${run.engine} · ${String(run.kv_quant ?? '').toUpperCase()}`
}

export function computeParetoFrontier(points, { lowerXBetter = false } = {}) {
  const valid = points.filter(point => Number.isFinite(point.x) && Number.isFinite(point.y))
  const frontier = valid.filter(point => !valid.some(other => {
    if (other === point) return false
    const betterOrEqualY = other.y >= point.y
    const betterOrEqualX = lowerXBetter ? other.x <= point.x : other.x >= point.x
    const strictlyBetter = other.y > point.y || (lowerXBetter ? other.x < point.x : other.x > point.x)
    return betterOrEqualY && betterOrEqualX && strictlyBetter
  }))
  return frontier.sort((a, b) => (a.x - b.x) || (b.y - a.y))
}

export function pairUnfoldVoiceArms(arms) {
  const groups = new Map()
  for (const arm of arms) {
    const key = `${arm.quant}|${arm.kv_quant}|${arm.gpu_ref ?? ''}`
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        quant: arm.quant,
        kv_quant: arm.kv_quant,
        gpu_ref: arm.gpu_ref ?? null,
        label: quantDisplayLabel(arm.quant, arm.kv_quant),
        on: null,
        off: null,
      })
    }
    const group = groups.get(key)
    if (arm.thinking) group.on = arm
    else group.off = arm
  }
  return [...groups.values()]
    .map(group => ({
      ...group,
      delta: group.on && group.off
        ? +(group.on.expression_score - group.off.expression_score).toFixed(1)
        : null,
    }))
    .sort((a, b) => (b.on?.expression_score ?? 0) - (a.on?.expression_score ?? 0))
}

export function niceBounds(values, { minSpan = 10, clampMin = 0, clampMax = Infinity } = {}) {
  const finite = values.filter(Number.isFinite)
  if (!finite.length) return { min: clampMin, max: clampMin + minSpan }
  let lo = Math.min(...finite)
  let hi = Math.max(...finite)
  const span = Math.max(hi - lo, minSpan)
  const pad = span * 0.14
  lo = Math.max(clampMin, lo - pad)
  hi = Math.min(clampMax, hi + pad)
  if (hi - lo < minSpan) {
    const center = (lo + hi) / 2
    lo = Math.max(clampMin, center - minSpan / 2)
    hi = Math.min(clampMax, lo + minSpan)
    if (hi - lo < minSpan) lo = Math.max(clampMin, hi - minSpan)
  }
  return { min: lo, max: hi }
}

function buildTicks(min, max, count = 4) {
  const step = (max - min) / count
  return Array.from({ length: count + 1 }, (_, i) => min + i * step)
}

function svgNode(tag, attrs = {}, textContent) {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) el.setAttribute(name, String(value))
  }
  if (textContent !== undefined) el.textContent = String(textContent)
  return el
}

function updatePillarStatus(elementId, pillarKey, status) {
  const el = byId(elementId)
  if (!el) return
  const [label, tone] = PILLAR_STATUS_BADGES[pillarKey]?.[status]
    ?? [status.replaceAll('_', ' '), isVerifiedPillarStatus(status) ? 'live' : 'proposal']
  el.textContent = label
  el.className = `badge ${tone}`
}

function renderScoreboard(alexBench, ranking) {
  const lead = alexBench.models[0]
  const rm = lead.pillars.realism_mark
  const ub = lead.pillars.unfold_bench
  const aa = lead.pillars.artificial_analysis
  const judgeLabel = formatJudgeName(ranking.clean_baseline_policy.canonical_judge)

  const judgeSublabel = byId('realism-judge-sublabel')
  if (judgeSublabel) judgeSublabel.textContent = `Full-Think · ${judgeLabel}`

  updatePillarStatus('realism-pillar-status', 'realism_mark', rm.status ?? alexBench.pillars.realism_mark.status)
  updatePillarStatus('unfold-pillar-status', 'unfold_bench', ub.status ?? alexBench.pillars.unfold_bench.status)
  updatePillarStatus('aa-pillar-status', 'artificial_analysis', aa.status ?? alexBench.pillars.artificial_analysis.status)

  const realismCard = byId('pillar-card-realism')
  if (realismCard) realismCard.classList.toggle('score-card-verified', rm.status === 'live_verified')

  const topFull = ranking.ranked_full_runs[0] ?? null
  const topJudge = topFull?.avg_judge_score ?? rm.best_judge_rubric_0_100 ?? null

  const banner = byId('composite-banner')
  if (banner) {
    const isComplete = lead.pillars_complete === '3/3' && lead.alex_bench_mean_100 != null
    const scoreCell = node('div', `composite-cell composite-cell-score${isComplete ? ' is-complete' : ''}`)
    const scoreTop = node('div', 'composite-cell-top')
    scoreTop.append(
      node('span', 'composite-label', 'Alex-Bench Composite'),
      badge(isComplete ? '3/3 Pillars Verified' : 'Composite pending', isComplete ? 'live' : 'proposal'),
    )
    const scoreReadout = node('p', 'composite-readout')
    if (isComplete) {
      scoreReadout.append(
        node('strong', 'composite-num', number(lead.alex_bench_mean_100, 2, 2)),
        node('span', 'score-unit', ' / 100'),
        node('span', 'score-sep', ' · '),
        node('span', 'composite-sum number', `${number(lead.alex_bench_sum_300, 2, 2)} / 300`),
      )
    } else {
      scoreReadout.append(node('strong', 'composite-num', 'Pending 3/3'))
    }
    scoreCell.append(scoreTop, scoreReadout)

    const summaryCell = node('div', 'composite-cell composite-cell-ref is-live-ref')
    const sumTop = node('div', 'composite-cell-top')
    sumTop.append(
      node('span', 'composite-label', 'Qwen/Qwen4-35B-A3B · Apache-2.0'),
      badge(`${ranking.full_runs_count + ranking.partial_runs_count} Wave 3 runs`, 'live'),
    )
    const mirror = aa.open_aa_mirror?.completed_receipts ?? []
    const aime = mirror.find(r => /^AIME 2025 \(32K\b/.test(r.benchmark))
    const gpqa = mirror.find(r => /^GPQA-Diamond\b/.test(r.benchmark))
    const sumMetrics = node('p', 'composite-meta',
      [
        topFull ? `Realism ${number(topFull.avg_judge_score, 1, 1)} (${topFull.scenes_passed}/${topFull.scenes_total} pass)` : null,
        `Unfold ${number(ub.score_0_100, 1, 1)} (${ub.memory_decide.decisions_ok}/${ub.memory_decide.decisions_total} memory)`,
        aime ? `AIME ${number(aime.score_pct, 1, 1)}%` : null,
        gpqa ? `GPQA ${number(gpqa.score_pct, 1, 1)}%` : null,
      ].filter(Boolean).join(' · '))
    summaryCell.append(sumTop, sumMetrics)
    banner.replaceChildren(scoreCell, summaryCell)
  }

  // Pillar I: Realism Mark
  const realismHero = byId('realism-hero-score')
  realismHero.replaceChildren(
    node('strong', 'score-num', topJudge != null ? number(topJudge, 1, 1) : '—'),
    node('span', 'score-unit', ' / 100 avg'),
  )
  byId('realism-hero-meta').textContent = topFull
    ? `${topFull.scenes_passed}/${topFull.scenes_total} full scenes · ${number(topFull.score, 0)} score · ${number(topFull.effective_tok_per_s, 1, 1)} tok/s`
    : `${ranking.partial_runs_count} active Wave 3 stacks`

  // Pillar II: Unfold Bench
  const unfoldHero = byId('unfold-hero-score')
  unfoldHero.replaceChildren(
    node('strong', 'score-num', number(ub.score_0_100, 1, 1)),
    node('span', 'score-unit', ' / 100'),
  )
  const bestArm = ub.voice_expression?.best_arm
  byId('unfold-hero-meta').textContent =
    `${signed(bestArm?.delta_vs_upstream_top_local, 1)} vs #1 local · ${number(bestArm?.pt_br_pct, 0)}% PT-BR · ${ub.memory_decide.decisions_ok}/${ub.memory_decide.decisions_total} memory`

  // Pillar III: Artificial Analysis (explicitly distinguish solo base external AA v5.0.2 from Power-Trio Open AA-Mirror)
  const aaMirror = aa.open_aa_mirror?.completed_receipts ?? []
  const aime = aaMirror.find(r => /^AIME 2025 \(32K\b/.test(r.benchmark))
  const aaHero = byId('aa-hero-score')
  aaHero.replaceChildren(
    node('strong', 'score-num', number(aa.intelligence_index_0_100, 2, 2)),
    node('p', 'muted', AA_SELF_EVAL_DISCLOSURE),
    node('span', 'score-unit', ' AA v5.0.2 (solo base)'),
  )
  byId('aa-hero-meta').textContent = aime
    ? `AIME 2025: ${number(aime.score_pct, 1, 1)}% (${aime.solved}/${aime.total}) · 60% private AA evals; Power-Trio measured via Open AA-Mirror`
    : 'Solo base Qwen4 snapshot · Power-Trio measured via Open AA-Mirror'
}

// Chart 2: Hardware-agnostic Inference Pareto Frontier SVG
function mountParetoChart(runs, economics, state, { canonicalJudge } = {}) {
  const xHost = byId('pareto-xaxis')
  const quantHost = byId('pareto-quant')
  const chartHost = byId('pareto-chart-host')
  const readoutHost = byId('pareto-readout')
  if (!xHost || !quantHost || !chartHost || !readoutHost) return

  const xAxes = [
    { id: 'speed', label: 'Speed (tok/s)', axis: 'Effective Throughput (tok/s · higher is better)', lowerXBetter: false, read: r => r.effective_tok_per_s, fmt: v => `${number(v, 0)}` },
    { id: 'fps', label: 'Real-Time FPS', axis: 'Average WebGL Real-Time FPS (higher is better)', lowerXBetter: false, read: r => r.avg_fps, fmt: v => `${number(v, 0)} fps` },
    { id: 'rent', label: 'Hourly Cost ($/hr)', axis: 'Measured Cloud Compute Cost ($/hr · lower is cheaper)', lowerXBetter: true, read: r => gpuHourlyRent(r, economics), fmt: v => usd(v, 2) },
  ]

  const quantSeen = new Map()
  for (const run of runs) {
    const qk = quantGroupKey(run.weights_quant, run.kv_quant)
    if (!quantSeen.has(qk)) quantSeen.set(qk, quantDisplayLabel(run.weights_quant, run.kv_quant))
  }
  const quants = [['all', 'All Quants'], ...quantSeen.entries()]

  if (!xAxes.some(a => a.id === state.xAxis)) state.xAxis = 'speed'
  if (!quants.some(([id]) => id === state.quant)) state.quant = 'all'

  xHost.replaceChildren(...xAxes.map(axis => choiceButton(axis.label, axis.id)))
  quantHost.replaceChildren(...quants.map(([id, label]) => choiceButton(label, id)))

  const items = runs.map((run, index) => ({
    run,
    index,
    id: run.recipe_id,
    title: stackDisplayName(run, index),
    short: stackShortLabel(run, index),
    quantKey: quantGroupKey(run.weights_quant, run.kv_quant),
  }))

  function draw({ restoreFocusId = null } = {}) {
    for (const b of xHost.children) b.setAttribute('aria-pressed', String(b.value === state.xAxis))
    for (const b of quantHost.children) b.setAttribute('aria-pressed', String(b.value === state.quant))
    const axis = xAxes.find(a => a.id === state.xAxis) ?? xAxes[0]
    const visible = items
      .filter(item => state.quant === 'all' || item.quantKey === state.quant)
      .map(item => ({ ...item, x: axis.read(item.run), y: item.run.avg_judge_score }))
      .filter(item => Number.isFinite(item.x) && Number.isFinite(item.y))

    if (!visible.length) {
      chartHost.replaceChildren(node('p', 'pareto-empty', 'No stacks match this precision filter.'))
      readoutHost.replaceChildren()
      return
    }
    if (!visible.some(p => p.id === state.selectedId)) state.selectedId = visible[0].id

    const frontier = computeParetoFrontier(visible, { lowerXBetter: axis.lowerXBetter })
    const frontierIds = new Set(frontier.map(p => p.id))

    const width = 760
    const height = 295
    const pad = { top: 24, right: 32, bottom: 48, left: 56 }
    const plotW = width - pad.left - pad.right
    const plotH = height - pad.top - pad.bottom
    const xb = niceBounds(visible.map(p => p.x), { minSpan: axis.id === 'rent' ? 0.5 : 80, clampMin: 0 })
    const yb = niceBounds(visible.map(p => p.y), { minSpan: 14, clampMin: 0, clampMax: 100 })
    const xAt = val => pad.left + ((val - xb.min) / (xb.max - xb.min)) * plotW
    const yAt = val => pad.top + plotH - ((val - yb.min) / (yb.max - yb.min)) * plotH

    const svg = svgNode('svg', {
      class: 'pareto-svg',
      viewBox: `0 0 ${width} ${height}`,
      role: 'group',
      'aria-label': `Inference Pareto frontier: craft quality versus ${axis.axis}`,
    })
    svg.append(svgNode('rect', { class: 'pareto-bg', x: pad.left, y: pad.top, width: plotW, height: plotH, rx: 6 }))

    for (const tick of buildTicks(yb.min, yb.max, 4)) {
      const y = yAt(tick)
      svg.append(
        svgNode('line', { class: 'pareto-gridline', x1: pad.left, y1: y, x2: width - pad.right, y2: y }),
        svgNode('text', { class: 'pareto-tick', x: pad.left - 9, y: y + 4, 'text-anchor': 'end' }, number(tick, 0)),
      )
    }
    for (const tick of buildTicks(xb.min, xb.max, 4)) {
      const x = xAt(tick)
      svg.append(
        svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top, x2: x, y2: pad.top + plotH }),
        svgNode('text', { class: 'pareto-tick', x, y: pad.top + plotH + 18, 'text-anchor': 'middle' }, axis.fmt(tick)),
      )
    }
    svg.append(
      svgNode('text', { class: 'pareto-axis-label', x: pad.left + plotW / 2, y: height - 10, 'text-anchor': 'middle' }, axis.axis),
      svgNode('text', {
        class: 'pareto-axis-label',
        x: 16,
        y: pad.top + plotH / 2,
        'text-anchor': 'middle',
        transform: `rotate(-90 16 ${pad.top + plotH / 2})`,
      }, `${formatJudgeName(canonicalJudge)} (0–100)`),
      svgNode('text', {
        class: 'pareto-direction',
        x: axis.lowerXBetter ? pad.left + 10 : width - pad.right - 10,
        y: pad.top + 16,
        'text-anchor': axis.lowerXBetter ? 'start' : 'end',
      }, axis.lowerXBetter ? '↖ Higher quality · Lower cost' : 'Higher quality & speed ↗'),
    )

    if (frontier.length >= 2) {
      const d = frontier.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(p.x).toFixed(1)} ${yAt(p.y).toFixed(1)}`).join(' ')
      svg.append(svgNode('path', { class: 'pareto-curve', d }))
    }

    const labels = svgNode('g', { class: 'pareto-labels', 'aria-hidden': 'true' })
    for (const point of visible) {
      const cx = xAt(point.x)
      const cy = yAt(point.y)
      const nearRight = cx > width - pad.right - 110
      labels.append(svgNode('text', {
        class: `pareto-point-label${point.run.full_suite ? ' is-5090' : ''}`,
        x: cx + (nearRight ? -10 : 10),
        y: cy + (cy < pad.top + 28 ? 14 : -8),
        'text-anchor': nearRight ? 'end' : 'start',
      }, point.short))
    }
    svg.append(labels)

    for (const point of visible) {
      const cx = xAt(point.x)
      const cy = yAt(point.y)
      const isFrontier = frontierIds.has(point.id)
      const isSelected = point.id === state.selectedId
      const g = svgNode('g', {
        class: `pareto-point${isFrontier ? ' is-frontier' : ''}${isSelected ? ' is-selected' : ''}`,
        role: 'button',
        tabindex: '0',
        'data-pareto-id': point.id,
        'aria-pressed': String(isSelected),
        'aria-label': `${point.title}: quality ${number(point.y, 1, 1)}, ${axis.fmt(point.x)}`,
      })
      g.append(
        svgNode('circle', { class: 'pareto-hit', cx, cy, r: 16 }),
        svgNode('circle', { class: 'pareto-selected-ring', cx, cy, r: 10 }),
        svgNode('circle', { class: isFrontier ? 'pareto-dot-optimal' : 'pareto-dot-fleet', cx, cy, r: isFrontier ? 6.5 : 5.5 }),
      )
      g.addEventListener('click', () => { state.selectedId = point.id; draw() })
      g.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          state.selectedId = point.id
          draw({ restoreFocusId: point.id })
        }
      })
      svg.append(g)
    }

    chartHost.replaceChildren(svg)
    if (restoreFocusId) {
      const target = [...chartHost.querySelectorAll('[data-pareto-id]')]
        .find(el => el.getAttribute('data-pareto-id') === restoreFocusId)
      target?.focus?.({ preventScroll: true })
    }
    const selected = visible.find(p => p.id === state.selectedId) ?? visible[0]
    const head = node('div', 'pareto-readout-head')
    head.append(
      node('h3', '', selected.title),
      badge(selected.run.full_suite ? `${selected.run.scenes_passed}/${selected.run.scenes_total} full verified` : `${selected.run.scenes_completed}/5 Wave 3`, selected.run.full_suite ? 'live' : 'proposal'),
    )
    const rent = gpuHourlyRent(selected.run, economics)
    const grid = node('dl', 'pareto-readout-grid')
    grid.append(
      definition('Craft Quality', `${number(selected.run.avg_judge_score, 1, 1)} / 100`, `Peak scene ${number(selected.run.peak_scene_judge_score, 1, 1)}`),
      definition('Throughput', `${number(selected.run.effective_tok_per_s, 1, 1)} tok/s`, `${number(selected.run.avg_fps, 1, 1)} avg WebGL FPS`),
      definition('Precision', quantDisplayLabel(selected.run.weights_quant, selected.run.kv_quant), selected.run.engine),
      definition('Compute Cost', rent != null ? `${usd(rent, 3)} / hr` : '—', 'Hardware specs in Local Models → GPU Recipes'),
    )
    readoutHost.replaceChildren(head, grid)
  }

  xHost.onclick = event => {
    const button = event.target.closest('button')
    if (!button) return
    state.xAxis = button.value
    draw()
  }
  quantHost.onclick = event => {
    const button = event.target.closest('button')
    if (!button) return
    state.quant = button.value
    draw()
  }
  draw()
}

export function formatQuantArmExtra(suiteId, arm) {
  if (!arm || typeof arm !== 'object') return ''
  if (suiteId === 'ifbench') {
    return [
      Number.isFinite(arm.loose_pct) ? `${number(arm.loose_pct, 1, 1)}% loose` : null,
      Number.isFinite(arm.items_completed) && Number.isFinite(arm.items_total)
        ? `${arm.items_completed}/${arm.items_total}` : null,
    ].filter(Boolean).join(' · ')
  }
  if (suiteId === 'aime_2025') {
    return Number.isFinite(arm.solved)
      ? `${arm.solved}/${arm.items_total} solved`
      : `${arm.items_completed ?? arm.items_total}/${arm.items_total} items`
  }
  if (suiteId === 'gpqa_diamond') {
    return [
      Number.isFinite(arm.solved)
        ? `${arm.solved}/${arm.items_total} solved`
        : `${arm.items_completed ?? arm.items_total}/${arm.items_total} items`,
      Number.isFinite(arm.non_truncated_pct) ? `${number(arm.non_truncated_pct, 1, 1)}% non-trunc` : null,
    ].filter(Boolean).join(' · ')
  }
  if (suiteId === 'unfold_voice_expression_t0') {
    const say = arm.say_acc_pct ?? arm.say_accuracy_pct
    return [
      Number.isFinite(say) ? `${number(say, 1, 1)}% say accuracy` : null,
      Number.isFinite(arm.pt_br_pct) ? `${number(arm.pt_br_pct, 0)}% PT-BR` : null,
      Number.isFinite(arm.items_completed) && Number.isFinite(arm.items_total)
        ? `${arm.items_completed}/${arm.items_total} items` : null,
    ].filter(Boolean).join(' · ')
  }
  return ''
}

export function formatBenchFeedStatus(alexBench) {
  const version = alexBench?.schema_version ?? '2.0'
  const raw = typeof alexBench?.updated_at_utc === 'string' && alexBench.updated_at_utc
    ? alexBench.updated_at_utc
    : (typeof alexBench?.updated_at === 'string' ? alexBench.updated_at : '')
  const datePart = raw ? raw.slice(0, 10) : 'current'
  return `Alex-Bench v${version} · receipts updated ${datePart}.`
}

// Chart 3: Visual SVG Quantization Fidelity Horizontal Bar Chart
function mountQuantCurveChart(alexBench, state) {
  const tabsHost = byId('quant-suite-tabs')
  const panelHost = byId('quant-suite-panel')
  const archiveHost = byId('sovereign-archive-receipt')
  if (!tabsHost || !panelHost) return
  const qb = alexBench.quant_benchmarks
  const suitesObj = qb?.models?.['Qwen/Qwen4-35B-A3B']?.suites
  if (!suitesObj) return

  const suiteDefs = [
    { id: 'ifbench', label: 'IFBench', unit: '%', ref: null, read: a => a.strict_pct },
    { id: 'aime_2025', label: 'AIME 2025', unit: '%', ref: null, read: a => a.score_pct },
    { id: 'gpqa_diamond', label: 'GPQA-Diamond', unit: '%', ref: qb.creator_card_baseline?.gpqa_diamond ?? null, read: a => a.score_pct },
    { id: 'unfold_voice_expression_t0', label: 'Unfold Voice', unit: '', ref: null, read: a => a.expression_score },
  ].filter(def => suitesObj[def.id]?.arms?.length)

  if (!suiteDefs.some(s => s.id === state.quantSuite)) state.quantSuite = suiteDefs[0]?.id ?? 'ifbench'
  tabsHost.replaceChildren(...suiteDefs.map(def => choiceButton(def.label, def.id)))

  function draw({ restoreFocusIdx = null } = {}) {
    for (const b of tabsHost.children) b.setAttribute('aria-pressed', String(b.value === state.quantSuite))
    const def = suiteDefs.find(s => s.id === state.quantSuite) ?? suiteDefs[0]
    const arms = (suitesObj[def.id]?.arms ?? [])
      .map(arm => ({ arm, score: def.read(arm), isQ4Kv: String(arm.kv_dtype ?? '').toLowerCase().includes('q4') }))
      .filter(entry => Number.isFinite(entry.score))
      .sort((a, b) => b.score - a.score)

    if (!arms.length) return
    if (!Number.isInteger(state.selectedQuantArm) || state.selectedQuantArm >= arms.length) state.selectedQuantArm = 0

    const width = 760
    const rowH = 34
    const pad = { top: 26, right: 88, bottom: 20, left: 222 }
    const height = pad.top + pad.bottom + arms.length * rowH
    const plotW = width - pad.left - pad.right
    const maxScore = 100
    const xAt = val => pad.left + (Math.max(0, Math.min(maxScore, val)) / maxScore) * plotW

    const svg = svgNode('svg', {
      class: 'quant-svg',
      viewBox: `0 0 ${width} ${height}`,
      role: 'group',
      'aria-label': `${def.label} quantization precision fidelity chart`,
    })

    for (const tick of [0, 25, 50, 75, 100]) {
      const x = xAt(tick)
      svg.append(
        svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top - 4, x2: x, y2: height - pad.bottom }),
        svgNode('text', { class: 'pareto-tick', x, y: pad.top - 9, 'text-anchor': 'middle' }, `${tick}${def.unit}`),
      )
    }

    if (Number.isFinite(def.ref)) {
      const rx = xAt(def.ref)
      svg.append(
        svgNode('line', { class: 'silicon-limit-line', x1: rx, y1: pad.top - 4, x2: rx, y2: height - pad.bottom }),
        svgNode('text', { class: 'silicon-limit-label', x: rx - 6, y: height - 4, 'text-anchor': 'end' }, `Creator card ${number(def.ref, 1, 1)}%`),
      )
    }

    arms.forEach(({ arm, score, isQ4Kv }, idx) => {
      const y = pad.top + idx * rowH
      const isSelected = idx === state.selectedQuantArm
      const label = `${arm.weights_quant} / ${String(arm.kv_dtype ?? '').toUpperCase()} KV${arm.temperature != null ? ` · t=${arm.temperature}` : ''}`
      const barW = Math.max(4, (score / maxScore) * plotW)
      const g = svgNode('g', {
        class: `quant-bar-group${isQ4Kv ? ' is-warn' : idx === 0 ? ' is-best' : ''}${isSelected ? ' is-selected' : ''}`,
        role: 'button',
        tabindex: '0',
        'data-quant-idx': String(idx),
        'aria-pressed': String(isSelected),
        'aria-label': `${label}: ${number(score, 1, 1)}${def.unit}`,
      })
      g.append(
        svgNode('rect', { class: 'frontier-bar-hit', x: 0, y, width, height: rowH - 2, rx: 5 }),
        svgNode('text', { class: 'frontier-bar-label', x: pad.left - 10, y: y + 20, 'text-anchor': 'end' }, label),
        svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 8, width: plotW, height: 14, rx: 4 }),
        svgNode('rect', { class: 'quant-bar-fill', x: pad.left, y: y + 8, width: +barW.toFixed(1), height: 14, rx: 4 }),
        svgNode('text', { class: 'frontier-bar-val', x: pad.left + barW + 8, y: y + 20 }, `${number(score, 1, 1)}${def.unit}`),
      )
      g.addEventListener('click', () => { state.selectedQuantArm = idx; draw() })
      g.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          state.selectedQuantArm = idx
          draw({ restoreFocusIdx: idx })
        }
      })
      svg.append(g)
    })

    const picked = arms[state.selectedQuantArm] ?? arms[0]
    const extraText = formatQuantArmExtra(def.id, picked.arm)
    const detail = node('div', 'quant-detail-strip')
    detail.append(
      node('strong', '', `${picked.arm.weights_quant} / ${String(picked.arm.kv_dtype ?? '').toUpperCase()} KV`),
      node('span', 'quant-chip', `${number(picked.score, 1, 1)}${def.unit}`),
      ...(extraText ? [node('span', 'quant-chip', extraText)] : []),
      ...(picked.arm.raw_jsonl_sha256 ? [node('span', 'quant-sha', `sha256: ${picked.arm.raw_jsonl_sha256.slice(0, 8)}`)] : []),
    )

    const stage = node('div', 'silicon-stage')
    stage.append(svg)
    panelHost.replaceChildren(stage, detail)
    if (restoreFocusIdx != null) {
      const target = panelHost.querySelector(`[data-quant-idx="${restoreFocusIdx}"]`)
      target?.focus?.({ preventScroll: true })
    }
  }

  tabsHost.onclick = event => {
    const button = event.target.closest('button')
    if (!button) return
    state.quantSuite = button.value
    state.selectedQuantArm = 0
    draw()
  }
  draw()

  if (archiveHost && qb.sovereign_archive_receipt) {
    const rec = qb.sovereign_archive_receipt
    archiveHost.replaceChildren(
      badge('SHA-256 Attested', 'live'),
      node('span', 'sovereign-archive-text',
        `${rec.archived_jsonl_files} raw JSONL files · ${number(rec.archived_requests, 0)} requests · ${number(rec.archived_total_tokens / 1e6, 2, 2)}M tokens`),
      node('span', 'quant-sha', `sha256: ${rec.litellm_spendlog_backfill_sha256.slice(0, 8)}`),
    )
  }
}

// Chart 4: Visual Thinking ON vs OFF horizontal bar comparator (GPU-name-free)
function renderThinkingBars(alexBench) {
  const ub = alexBench.models[0].pillars.unfold_bench
  const pairs = pairUnfoldVoiceArms(ub.voice_expression.arms)
  const upstream = alexBench.pillars.unfold_bench?.upstream_summary
  const localRef = upstream?.voice_expression_top_local?.expression_score
  const cloudRef = upstream?.voice_expression_top_cloud?.expression_score
  const host = byId('thinking-bars')
  if (!host) return

  const width = 760
  const groupH = 54
  const pad = { top: 24, right: 82, bottom: 20, left: 196 }
  const height = pad.top + pad.bottom + pairs.length * groupH
  const plotW = width - pad.left - pad.right
  const xAt = val => pad.left + (Math.max(0, Math.min(100, val)) / 100) * plotW

  const svg = svgNode('svg', {
    class: 'thinking-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'group',
    'aria-label': 'Unfold Bench voice expression scores comparing Thinking ON versus Thinking OFF across precisions',
  })

  for (const tick of [0, 25, 50, 75, 100]) {
    const x = xAt(tick)
    svg.append(
      svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top - 4, x2: x, y2: height - pad.bottom }),
      svgNode('text', { class: 'pareto-tick', x, y: pad.top - 9, 'text-anchor': 'middle' }, String(tick)),
    )
  }

  // Reference lines (#1 local & #1 cloud)
  if (Number.isFinite(localRef)) {
    const lx = xAt(localRef)
    svg.append(
      svgNode('line', { class: 'think-svg-ref-local', x1: lx, y1: pad.top - 4, x2: lx, y2: height - pad.bottom }),
      svgNode('text', { class: 'pareto-tick', x: lx - 4, y: height - 4, 'text-anchor': 'end' }, `#1 local ${number(localRef, 1, 1)}`),
    )
  }
  if (Number.isFinite(cloudRef)) {
    const cx = xAt(cloudRef)
    svg.append(
      svgNode('line', { class: 'think-svg-ref-cloud', x1: cx, y1: pad.top - 4, x2: cx, y2: height - pad.bottom }),
      svgNode('text', { class: 'pareto-tick', x: cx - 4, y: height - 4, 'text-anchor': 'end' }, `#1 cloud ${number(cloudRef, 1, 1)}`),
    )
  }

  pairs.forEach((pair, idx) => {
    const y = pad.top + idx * groupH
    svg.append(svgNode('text', { class: 'frontier-bar-label', x: pad.left - 10, y: y + 22, 'text-anchor': 'end' }, pair.label))
    if (pair.delta != null) {
      svg.append(svgNode('text', { class: 'think-svg-delta', x: pad.left - 10, y: y + 38, 'text-anchor': 'end' }, `${signed(pair.delta)} pts gain`))
    }
    if (pair.on) {
      const w = (pair.on.expression_score / 100) * plotW
      svg.append(
        svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 6, width: plotW, height: 14, rx: 3 }),
        svgNode('rect', { class: 'think-svg-on', x: pad.left, y: y + 6, width: +w.toFixed(1), height: 14, rx: 3 }),
        svgNode('text', { class: 'frontier-bar-val', x: pad.left + w + 8, y: y + 17 }, `ON ${number(pair.on.expression_score, 1, 1)}`),
      )
    }
    if (pair.off) {
      const w = (pair.off.expression_score / 100) * plotW
      svg.append(
        svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 25, width: plotW, height: 12, rx: 3 }),
        svgNode('rect', { class: 'think-svg-off', x: pad.left, y: y + 25, width: +w.toFixed(1), height: 12, rx: 3 }),
        svgNode('text', { class: 'pareto-tick', x: pad.left + w + 8, y: y + 35 }, `OFF ${number(pair.off.expression_score, 1, 1)}`),
      )
    }
  })

  const stage = node('div', 'silicon-stage')
  stage.append(svg)
  host.replaceChildren(stage)
}

// Chart 5: Power-Trio Compound Routing (+27.8 pp) & Multimodal Prefix Cache (0% -> 95%)
export function buildPowerTrioComparison(powerTrio) {
  const live = powerTrio?.live_production_e2e_rtx_pro_6000_96gb
  const scores = live?.live_e2e_scores
  const mm = live?.multimodal_prefix_cache_rescue_verified_gateway
  if (!scores) return null
  const baseArm = (powerTrio.controlled_5domain_shootout ?? []).find(a => a.arm === '01_qwen4_35b_base')
  const domainRows = [
    {
      id: 'ifbench',
      label: 'Strict Instructions (IFBench-40)',
      trio: scores.d1_ifbench40_strict_pct,
      solo: baseArm?.d1_ifbench40?.strict_pct ?? null,
    },
    {
      id: 'prose',
      label: 'Clean Prose (Prose-16)',
      trio: scores.d3_prose16_clean_pct,
      solo: baseArm?.d3_prose16?.clean_pass_pct ?? null,
    },
    {
      id: 'stem',
      label: 'Hard STEM (STEM-16)',
      trio: scores.d4_stem16_acc_pct,
      solo: baseArm?.d4_stem16?.acc_pct ?? null,
    },
    {
      id: 'coding',
      label: 'Agentic Coding (Coding-12)',
      trio: scores.d5_coding12_pass_pct,
      solo: baseArm?.d5_coding12_rb2560?.pass_pct ?? null,
    },
    {
      id: 'mean',
      label: '4-Domain Live Mean',
      trio: scores.mean_4domain_live_pct,
      solo: scores.solo_qwen4_base_4domain_mean_pct,
      isMean: true,
    },
  ].filter(row => Number.isFinite(row.trio))

  const mmRows = mm ? [
    { id: 'warm-text', label: 'Warm Text System Prefix', before: null, after: mm.t1b_warm_text_pct },
    { id: 'png1', label: 'Unseen PNG #1 (First Turn)', before: mm.t2_unseen_png1_before_pct, after: mm.t2_unseen_png1_after_pct, note: mm.t2_unseen_png1_ms ? `${mm.t2_unseen_png1_ms} ms` : null },
    { id: 'png1-text', label: 'PNG #1 + Follow-up Text', before: mm.t3_png1_plus_text_before_pct, after: mm.t3_png1_plus_text_after_pct },
    { id: 'png2', label: 'Unseen PNG #2 (New Image)', before: mm.t4_unseen_png2_before_pct, after: mm.t4_unseen_png2_after_pct },
    { id: 'repeat', label: 'Repeated Image Turn', before: null, after: mm.t5_repeat_t4_pct },
    { id: 'leak', label: 'Cross-Image Leak Guard', before: null, after: mm.t6_anti_collision_cross_image_leak_pct, isZeroGuard: true },
  ].filter(row => Number.isFinite(row.after)) : []

  const suites = live.live_router_audit_84_prompts?.suites ?? {}
  let routedCorrect = 0
  let routedTotal = 0
  for (const s of Object.values(suites)) {
    if (!s || !Number.isFinite(s.n)) continue
    routedTotal += s.n
    const hit = s.expected === 'flint_strict_if' ? s.routed_flint : s.routed_qwen4
    if (Number.isFinite(hit)) routedCorrect += hit
  }

  return {
    domainRows,
    mmRows,
    liveMeanPct: scores.mean_4domain_live_pct,
    soloMeanPct: scores.solo_qwen4_base_4domain_mean_pct,
    deltaPp: scores.live_delta_over_solo_pp,
    ifbenchPct: scores.d1_ifbench40_strict_pct,
    ifbenchEmptyTrunc: scores.d1_ifbench40_empty_trunc ?? 0,
    proseCleanPct: scores.d3_prose16_clean_pct,
    proseEmDashes: scores.d3_prose16_em_dashes_per_1k ?? 0,
    unseenPngHitPct: mm?.t4_unseen_png2_after_pct ?? null,
    crossImageLeakPct: mm?.t6_anti_collision_cross_image_leak_pct ?? 0,
    sseTtftMs: live.live_streaming_and_hysteresis?.sse_ttft_ms ?? null,
    routedCorrect,
    routedTotal,
    routerAccPct: routedTotal > 0 ? +((routedCorrect / routedTotal) * 100).toFixed(1) : null,
    mergeMatched: powerTrio.lossless_bf16_in_nvfp4_merge?.targets_matched_pure_bf16 ?? null,
    mergeTouchedQuant: powerTrio.lossless_bf16_in_nvfp4_merge?.quantized_targets_touched ?? 0,
  }
}

export function formatLeakGuardVerdict(leakPct) {
  if (!Number.isFinite(leakPct) || leakPct < 0) return { passed: false, label: 'Leak check unavailable' }
  if (leakPct === 0) return { passed: true, label: '0.0% leak verified (anti-collision PASS)' }
  return { passed: false, label: `${number(leakPct, 1, 1)}% cross-image leak (FAIL)` }
}

function mountPowerTrioSection(powerTrio, state) {
  const kpiHost = byId('powertrio-kpis')
  const tabsHost = byId('powertrio-tabs')
  const chartHost = byId('powertrio-chart-host')
  const summaryHost = byId('powertrio-summary')
  if (!kpiHost || !tabsHost || !chartHost || !summaryHost) return
  const model = buildPowerTrioComparison(powerTrio)
  if (!model) return

  const kpi = (label, value, note) => {
    const item = node('div', 'proof-figure')
    item.append(node('dt', '', label), node('dd', 'proof-value', value), node('dd', 'proof-note', note))
    return item
  }
  kpiHost.replaceChildren(
    kpi('Live Compound Gain', `+${number(model.deltaPp, 1, 1)} pp`,
      `${number(model.liveMeanPct, 1, 1)}% vs ${number(model.soloMeanPct, 1, 1)}% solo Qwen4 Base`),
    kpi('Strict IFBench-40', `${number(model.ifbenchPct, 1, 1)}%`,
      `${model.ifbenchEmptyTrunc} empty truncations · zero-truncation budget`),
    kpi('Clean Prose-16', `${number(model.proseCleanPct, 1, 1)}%`,
      `${number(model.proseEmDashes, 1, 1)} em-dashes / 1k · prose/voice specialist only`),
    kpi('Unseen-PNG Prefix Hit', model.unseenPngHitPct != null ? `${number(model.unseenPngHitPct, 1, 1)}%` : '—',
      `Rescued from 0.0% · ${number(model.crossImageLeakPct, 1, 1)}% cross-image leak`),
  )

  const views = [
    ['domains', `4-Domain Live E2E (+${number(model.deltaPp, 1, 1)} pp)`],
    ...(model.mmRows.length ? [['mm', 'Multimodal Prefix Cache (0% → 95%)']] : []),
  ]
  if (!views.some(([id]) => id === state.powerTrioView)) state.powerTrioView = 'domains'
  tabsHost.replaceChildren(...views.map(([id, label]) => choiceButton(label, id)))

  function draw() {
    for (const b of tabsHost.children) b.setAttribute('aria-pressed', String(b.value === state.powerTrioView))
    const width = 760
    const pad = { top: 26, right: 112, bottom: 20, left: 256 }
    const plotW = width - pad.left - pad.right
    const xAt = val => pad.left + (Math.max(0, Math.min(100, val)) / 100) * plotW

    if (state.powerTrioView === 'mm' && model.mmRows.length) {
      const rowH = 44
      const height = pad.top + pad.bottom + model.mmRows.length * rowH
      const svg = svgNode('svg', {
        class: 'powertrio-svg',
        viewBox: `0 0 ${width} ${height}`,
        role: 'group',
        'aria-label': 'Multimodal prefix cache hit rate before and after SGLang v2 fix',
      })
      for (const tick of [0, 25, 50, 75, 100]) {
        const x = xAt(tick)
        svg.append(
          svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top - 4, x2: x, y2: height - pad.bottom }),
          svgNode('text', { class: 'pareto-tick', x, y: pad.top - 9, 'text-anchor': 'middle' }, `${tick}%`),
        )
      }
      model.mmRows.forEach((row, idx) => {
        const y = pad.top + idx * rowH
        svg.append(svgNode('text', { class: 'frontier-bar-label', x: pad.left - 10, y: y + 20, 'text-anchor': 'end' }, row.label))
        if (row.isZeroGuard) {
          const verdict = formatLeakGuardVerdict(row.after)
          svg.append(svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 10, width: plotW, height: 14, rx: 3 }))
          if (!verdict.passed && row.after > 0) {
            const leakW = Math.max(4, (Math.min(100, row.after) / 100) * plotW)
            svg.append(
              svgNode('rect', { class: 'powertrio-bar-before', x: pad.left, y: y + 10, width: +leakW.toFixed(1), height: 14, rx: 3 }),
              svgNode('text', { class: 'powertrio-leak-fail', x: pad.left + leakW + 8, y: y + 21 }, verdict.label),
            )
          } else {
            svg.append(svgNode('text', { class: 'think-svg-delta', x: pad.left + 8, y: y + 21 }, verdict.label))
          }
        } else {
          const afterW = Math.max(3, (row.after / 100) * plotW)
          svg.append(
            svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 6, width: plotW, height: 13, rx: 3 }),
            svgNode('rect', { class: 'think-svg-on', x: pad.left, y: y + 6, width: +afterW.toFixed(1), height: 13, rx: 3 }),
            svgNode('text', { class: 'frontier-bar-val', x: pad.left + afterW + 8, y: y + 16 },
              `After ${number(row.after, 1, 1)}%${row.note ? ` (${row.note})` : ''}`),
          )
          if (row.before != null) {
            const beforeW = row.before > 0 ? Math.max(3, (row.before / 100) * plotW) : 2
            svg.append(
              svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 23, width: plotW, height: 10, rx: 3 }),
              svgNode('rect', { class: 'powertrio-bar-before', x: pad.left, y: y + 23, width: +beforeW.toFixed(1), height: 10, rx: 3 }),
              svgNode('text', { class: 'pareto-tick', x: pad.left + beforeW + 8, y: y + 32 }, `Before ${number(row.before, 1, 1)}%`),
            )
          }
        }
      })
      const stage = node('div', 'silicon-stage')
      stage.append(svg)
      chartHost.replaceChildren(stage)
    } else {
      const rowH = 48
      const height = pad.top + pad.bottom + model.domainRows.length * rowH
      const svg = svgNode('svg', {
        class: 'powertrio-svg',
        viewBox: `0 0 ${width} ${height}`,
        role: 'group',
        'aria-label': 'Power-Trio live end-to-end scores versus solo Qwen4 Base across four domains',
      })
      for (const tick of [0, 25, 50, 75, 100]) {
        const x = xAt(tick)
        svg.append(
          svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top - 4, x2: x, y2: height - pad.bottom }),
          svgNode('text', { class: 'pareto-tick', x, y: pad.top - 9, 'text-anchor': 'middle' }, `${tick}%`),
        )
      }
      model.domainRows.forEach((row, idx) => {
        const y = pad.top + idx * rowH
        const delta = row.solo != null ? +(row.trio - row.solo).toFixed(1) : null
        svg.append(svgNode('text', {
          class: `frontier-bar-label${row.isMean ? ' is-mean' : ''}`,
          x: pad.left - 10,
          y: y + 19,
          'text-anchor': 'end',
        }, row.label))
        if (delta != null && delta > 0) {
          svg.append(svgNode('text', { class: 'think-svg-delta', x: pad.left - 10, y: y + 34, 'text-anchor': 'end' }, `+${number(delta, 1, 1)} pp`))
        }
        const trioW = Math.max(4, (row.trio / 100) * plotW)
        svg.append(
          svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 6, width: plotW, height: 14, rx: 3 }),
          svgNode('rect', { class: 'think-svg-on', x: pad.left, y: y + 6, width: +trioW.toFixed(1), height: 14, rx: 3 }),
          svgNode('text', { class: 'frontier-bar-val', x: pad.left + trioW + 8, y: y + 17 }, `Trio ${number(row.trio, 1, 1)}%`),
        )
        if (row.solo != null) {
          const soloW = Math.max(4, (row.solo / 100) * plotW)
          svg.append(
            svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 24, width: plotW, height: 11, rx: 3 }),
            svgNode('rect', { class: 'think-svg-off', x: pad.left, y: y + 24, width: +soloW.toFixed(1), height: 11, rx: 3 }),
            svgNode('text', { class: 'pareto-tick', x: pad.left + soloW + 8, y: y + 33 }, `Solo ${number(row.solo, 1, 1)}%`),
          )
        }
      })
      const stage = node('div', 'silicon-stage')
      stage.append(svg)
      chartHost.replaceChildren(stage)
    }

    summaryHost.replaceChildren(
      badge('Apache-2.0 Compound Stack', 'live'),
      ...(model.routerAccPct != null ? [node('span', 'quant-chip', `Live router ${model.routedCorrect}/${model.routedTotal} (${number(model.routerAccPct, 1, 1)}%)`)] : []),
      ...(model.sseTtftMs != null ? [node('span', 'quant-chip', `${number(model.sseTtftMs, 1, 1)} ms live SSE TTFT`)] : []),
      node('span', 'quant-chip', 'Pool A: pristine Base Qwen4-NVFP4 (AntiSlop-0.75 isolated to voice/prose after -39.7 pp AIME 2025 catch)'),
    )
  }

  tabsHost.onclick = event => {
    const button = event.target.closest('button')
    if (!button) return
    state.powerTrioView = button.value
    draw()
  }
  draw()
}

// Chart 6: Interactive 9-Model Apache-2.0 Decision Router Shootout (Zero GPU SKU names)
export function buildDecisionRouterRows(decisionRouters) {
  const models = Array.isArray(decisionRouters?.models) ? decisionRouters.models : []
  if (!models.length) return []
  const winners = decisionRouters?.winners ?? {}
  const prodRepo = winners.production_pro6000_sidecar?.repo ?? null
  const edgeRepo = winners.production_5090_edge_voice?.repo ?? null
  const oracleRepo = winners.offline_audit_oracle?.repo ?? null

  return models.map(m => {
    let roleLabel = 'Evaluated Candidate'
    let roleTone = ''
    let highlight = false
    let liveAccPct = null
    let liveLatencyMs = null
    if (m.repo === prodRepo) {
      roleLabel = 'Production Router (alex-decide)'
      roleTone = 'live'
      highlight = true
      liveAccPct = winners.production_pro6000_sidecar?.live_84prompt_routing_acc_pct ?? null
      liveLatencyMs = winners.production_pro6000_sidecar?.isolated_p50_ms ?? null
    } else if (m.repo === edgeRepo) {
      roleLabel = 'Edge Voice Router'
      roleTone = 'live'
      highlight = true
      liveLatencyMs = winners.production_5090_edge_voice?.live_p50_ms_fla ?? null
    } else if (m.repo === oracleRepo) {
      roleLabel = 'Offline Audit Oracle'
      roleTone = 'proposal'
    }
    const shortName = m.repo.includes('/') ? m.repo.split('/')[1] : m.repo
    return {
      repo: m.repo,
      shortName,
      license: m.license,
      roleLabel,
      roleTone,
      highlight,
      accStdPct: m.overall_acc_std_pct,
      accShufPct: m.overall_acc_shuf_pct ?? m.overall_acc_std_pct,
      orderInvPct: m.order_invariance_pct ?? null,
      routingAllPct: m.routing_all_acc_pct ?? null,
      routingPtPct: m.routing_pt_acc_pct ?? null,
      routingEnPct: m.routing_en_acc_pct ?? null,
      guardrailRecallPct: m.guardrail_recall_pct ?? null,
      guardrailFprPct: m.guardrail_fpr_pct ?? null,
      effortPct: m.effort_abstain_acc_pct ?? null,
      brierStd: m.brier_std ?? null,
      latP50Ms: m.lat_p50_ms,
      latP95Ms: m.lat_p95_ms ?? null,
      vramGib: m.peak_vram_gib ?? null,
      liveAccPct,
      liveLatencyMs,
    }
  })
}

function mountDecisionRouterChart(decisionRouters, state) {
  const tabsHost = byId('router-view-tabs')
  const chartHost = byId('router-chart-host')
  const readoutHost = byId('router-readout')
  if (!tabsHost || !chartHost || !readoutHost) return
  const rows = buildDecisionRouterRows(decisionRouters)
  if (!rows.length) return

  const views = [
    ['scatter', 'Accuracy vs. Latency'],
    ['bars', 'Ranked Accuracy Bars'],
  ]
  if (!views.some(([id]) => id === state.routerView)) state.routerView = 'scatter'
  if (!rows.some(r => r.repo === state.selectedRouterRepo)) {
    state.selectedRouterRepo = rows.find(r => r.highlight)?.repo ?? rows[0].repo
  }
  tabsHost.replaceChildren(...views.map(([id, label]) => choiceButton(label, id)))

  function renderReadout(picked) {
    const head = node('div', 'pareto-readout-head')
    head.append(
      node('h3', '', picked.repo),
      badge(picked.roleLabel, picked.roleTone),
    )
    const grid = node('dl', 'pareto-readout-grid')
    grid.append(
      definition('Accuracy (Std / Shuf)',
        `${number(picked.accStdPct, 1, 1)}% / ${number(picked.accShufPct, 1, 1)}%`,
        picked.liveAccPct != null
          ? `${number(picked.liveAccPct, 1, 1)}% live 84-prompt production routing`
          : `EN ${picked.routingEnPct != null ? `${number(picked.routingEnPct, 0)}%` : '—'} · PT-BR ${picked.routingPtPct != null ? `${number(picked.routingPtPct, 1, 1)}%` : '—'}`),
      definition('Latency & Footprint',
        `${number(picked.latP50Ms, 1, 1)} ms p50`,
        `${picked.latP95Ms != null ? `${number(picked.latP95Ms, 1, 1)} ms p95` : 'Single-pass'}${picked.vramGib != null ? ` · ${number(picked.vramGib, 2, 1)} GiB` : ''}`),
      definition('Guardrail & Invariance',
        picked.guardrailRecallPct != null ? `${number(picked.guardrailRecallPct, 1, 1)}% recall · ${number(picked.guardrailFprPct ?? 0, 1, 1)}% FPR` : '—',
        picked.orderInvPct != null ? `${number(picked.orderInvPct, 1, 1)}% order invariance` : 'Bilingual EN + PT-BR'),
      definition('Calibration & License',
        picked.brierStd != null ? `Brier ${number(picked.brierStd, 4, 4)}` : 'Apache-2.0',
        `Apache-2.0 · ${picked.effortPct != null ? `${number(picked.effortPct, 1, 1)}% effort abstain` : 'commercial open weights'}`),
    )
    readoutHost.replaceChildren(head, grid)
  }

  function draw({ restoreFocusRepo = null } = {}) {
    for (const b of tabsHost.children) b.setAttribute('aria-pressed', String(b.value === state.routerView))
    const width = 760

    if (state.routerView === 'bars') {
      const sorted = [...rows].sort((a, b) => (b.accStdPct - a.accStdPct) || (a.latP50Ms - b.latP50Ms))
      const rowH = 34
      const pad = { top: 26, right: 120, bottom: 20, left: 224 }
      const height = pad.top + pad.bottom + sorted.length * rowH
      const plotW = width - pad.left - pad.right
      const xAt = val => pad.left + (Math.max(0, Math.min(100, val)) / 100) * plotW

      const svg = svgNode('svg', {
        class: 'router-svg',
        viewBox: `0 0 ${width} ${height}`,
        role: 'group',
        'aria-label': '9 Apache-2.0 Decision Router models ranked by accuracy',
      })
      for (const tick of [0, 25, 50, 75, 100]) {
        const x = xAt(tick)
        svg.append(
          svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top - 4, x2: x, y2: height - pad.bottom }),
          svgNode('text', { class: 'pareto-tick', x, y: pad.top - 9, 'text-anchor': 'middle' }, `${tick}%`),
        )
      }
      sorted.forEach((row, idx) => {
        const y = pad.top + idx * rowH
        const isSelected = row.repo === state.selectedRouterRepo
        const barW = Math.max(4, (row.accStdPct / 100) * plotW)
        const g = svgNode('g', {
          class: `quant-bar-group${row.highlight ? ' is-best' : ''}${isSelected ? ' is-selected' : ''}`,
          role: 'button',
          tabindex: '0',
          'data-router-repo': row.repo,
          'aria-pressed': String(isSelected),
          'aria-label': `${row.repo}: ${number(row.accStdPct, 1, 1)}% accuracy, ${number(row.latP50Ms, 1, 1)} ms p50`,
        })
        g.append(
          svgNode('rect', { class: 'frontier-bar-hit', x: 0, y, width, height: rowH - 2, rx: 5 }),
          svgNode('text', { class: 'frontier-bar-label', x: pad.left - 10, y: y + 20, 'text-anchor': 'end' }, row.shortName),
          svgNode('rect', { class: 'frontier-bar-track', x: pad.left, y: y + 8, width: plotW, height: 14, rx: 4 }),
          svgNode('rect', { class: 'quant-bar-fill', x: pad.left, y: y + 8, width: +barW.toFixed(1), height: 14, rx: 4 }),
          svgNode('text', { class: 'frontier-bar-val', x: pad.left + barW + 8, y: y + 20 },
            `${number(row.accStdPct, 1, 1)}% · ${number(row.latP50Ms, 0)}ms`),
        )
        g.addEventListener('click', () => { state.selectedRouterRepo = row.repo; draw() })
        g.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            state.selectedRouterRepo = row.repo
            draw({ restoreFocusRepo: row.repo })
          }
        })
        svg.append(g)
      })
      const stage = node('div', 'silicon-stage')
      stage.append(svg)
      chartHost.replaceChildren(stage)
    } else {
      const height = 295
      const pad = { top: 24, right: 34, bottom: 48, left: 58 }
      const plotW = width - pad.left - pad.right
      const plotH = height - pad.top - pad.bottom
      const xb = niceBounds(rows.map(r => r.latP50Ms), { minSpan: 40, clampMin: 0 })
      const yb = niceBounds(rows.map(r => r.accStdPct), { minSpan: 12, clampMin: 75, clampMax: 100 })
      const xAt = val => pad.left + ((val - xb.min) / (xb.max - xb.min)) * plotW
      const yAt = val => pad.top + plotH - ((val - yb.min) / (yb.max - yb.min)) * plotH

      const svg = svgNode('svg', {
        class: 'router-svg',
        viewBox: `0 0 ${width} ${height}`,
        role: 'group',
        'aria-label': '9 Apache-2.0 Decision Routers: accuracy versus median forward-pass latency',
      })
      svg.append(svgNode('rect', { class: 'pareto-bg', x: pad.left, y: pad.top, width: plotW, height: plotH, rx: 6 }))
      for (const tick of buildTicks(yb.min, yb.max, 4)) {
        const y = yAt(tick)
        svg.append(
          svgNode('line', { class: 'pareto-gridline', x1: pad.left, y1: y, x2: width - pad.right, y2: y }),
          svgNode('text', { class: 'pareto-tick', x: pad.left - 9, y: y + 4, 'text-anchor': 'end' }, `${number(tick, 0)}%`),
        )
      }
      for (const tick of buildTicks(xb.min, xb.max, 4)) {
        const x = xAt(tick)
        svg.append(
          svgNode('line', { class: 'pareto-gridline', x1: x, y1: pad.top, x2: x, y2: pad.top + plotH }),
          svgNode('text', { class: 'pareto-tick', x, y: pad.top + plotH + 18, 'text-anchor': 'middle' }, `${number(tick, 0)} ms`),
        )
      }
      svg.append(
        svgNode('text', { class: 'pareto-axis-label', x: pad.left + plotW / 2, y: height - 10, 'text-anchor': 'middle' },
          'Single-Forward-Pass Latency p50 (ms · lower is faster)'),
        svgNode('text', {
          class: 'pareto-axis-label',
          x: 16,
          y: pad.top + plotH / 2,
          'text-anchor': 'middle',
          transform: `rotate(-90 16 ${pad.top + plotH / 2})`,
        }, 'Overall Accuracy (%)'),
        svgNode('text', { class: 'pareto-direction', x: pad.left + 10, y: pad.top + 16, 'text-anchor': 'start' },
          '↖ Higher accuracy · Faster pass'),
      )

      const frontier = computeParetoFrontier(
        rows.map(r => ({ id: r.repo, x: r.latP50Ms, y: r.accStdPct })),
        { lowerXBetter: true },
      )
      const frontierIds = new Set(frontier.map(p => p.id))
      if (frontier.length >= 2) {
        const d = frontier.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(p.x).toFixed(1)} ${yAt(p.y).toFixed(1)}`).join(' ')
        svg.append(svgNode('path', { class: 'pareto-curve', d }))
      }

      const compactName = name => name
        .replace(/-gemma\d+-v\d+-\d+$/i, '')
        .replace(/-Loop-(4B)-v\d+$/i, '-$1')
        .replace(/-flash-(v[\d.]+)$/i, '-$1')
      const dots = rows.map(r => ({ cx: xAt(r.latP50Ms), cy: yAt(r.accStdPct), repo: r.repo }))
      const labels = svgNode('g', { class: 'pareto-labels', 'aria-hidden': 'true' })
      const placed = []
      const labelRows = [...rows].sort((a, b) => (b.accStdPct - a.accStdPct) || (a.latP50Ms - b.latP50Ms))
      for (const row of labelRows) {
        const cx = xAt(row.latP50Ms)
        const cy = yAt(row.accStdPct)
        const textLabel = compactName(row.shortName)
        const labelW = textLabel.length * 6.8 + 8
        const nearRight = cx + 12 + labelW > width - pad.right - 4
        const anchor = nearRight ? 'end' : 'start'
        const lx = cx + (nearRight ? -12 : 12)
        const x0 = nearRight ? lx - labelW : lx
        const x1 = nearRight ? lx : lx + labelW
        const candidates = [
          [0, -12], [0, 17], [0, -26], [0, 31],
          [nearRight ? -10 : 10, 4], [0, 44], [0, -39],
        ]
        let chosen = { x: lx, y: cy + (cy < pad.top + 28 ? 17 : -12) }
        for (const [dx, dy] of candidates) {
          const tx = lx + dx
          const ty = cy + dy
          const bx0 = x0 + dx
          const bx1 = x1 + dx
          const by0 = ty - 11
          const by1 = ty + 3
          if (by0 < pad.top + 4 || by1 > pad.top + plotH - 2) continue
          if (bx0 < pad.left + 2 || bx1 > width - pad.right - 2) continue
          const hitsLabel = placed.some(p => bx0 < p.x1 && bx1 > p.x0 && by0 < p.y1 && by1 > p.y0)
          const hitsDot = dots.some(d => d.cx >= bx0 - 8 && d.cx <= bx1 + 8 && d.cy >= by0 - 8 && d.cy <= by1 + 8)
          if (!hitsLabel && !hitsDot) {
            chosen = { x: tx, y: ty, x0: bx0, x1: bx1, y0: by0, y1: by1 }
            break
          }
        }
        placed.push({
          x0: chosen.x0 ?? x0,
          x1: chosen.x1 ?? x1,
          y0: chosen.y0 ?? (chosen.y - 11),
          y1: chosen.y1 ?? (chosen.y + 3),
        })
        labels.append(svgNode('text', {
          class: `pareto-point-label${row.highlight ? ' is-5090' : ''}`,
          x: chosen.x,
          y: chosen.y,
          'text-anchor': anchor,
        }, textLabel))
      }
      svg.append(labels)

      for (const row of rows) {
        const cx = xAt(row.latP50Ms)
        const cy = yAt(row.accStdPct)
        const isSelected = row.repo === state.selectedRouterRepo
        const isFrontier = frontierIds.has(row.repo)
        const g = svgNode('g', {
          class: `pareto-point${isFrontier ? ' is-frontier' : ''}${isSelected ? ' is-selected' : ''}`,
          role: 'button',
          tabindex: '0',
          'data-router-repo': row.repo,
          'aria-pressed': String(isSelected),
          'aria-label': `${row.repo}: ${number(row.accStdPct, 1, 1)}% accuracy, ${number(row.latP50Ms, 1, 1)} ms p50`,
        })
        g.append(
          svgNode('circle', { class: 'pareto-hit', cx, cy, r: 16 }),
          svgNode('circle', { class: 'pareto-selected-ring', cx, cy, r: 10 }),
          svgNode('circle', { class: row.highlight ? 'pareto-dot-optimal' : 'pareto-dot-fleet', cx, cy, r: row.highlight ? 7 : 5.5 }),
        )
        g.addEventListener('click', () => { state.selectedRouterRepo = row.repo; draw() })
        g.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            state.selectedRouterRepo = row.repo
            draw({ restoreFocusRepo: row.repo })
          }
        })
        svg.append(g)
      }
      const stage = node('div', 'silicon-stage')
      stage.append(svg)
      chartHost.replaceChildren(stage)
    }

    if (restoreFocusRepo) {
      const target = [...chartHost.querySelectorAll('[data-router-repo]')]
        .find(el => el.getAttribute('data-router-repo') === restoreFocusRepo)
      target?.focus?.({ preventScroll: true })
    }
    const picked = rows.find(r => r.repo === state.selectedRouterRepo) ?? rows[0]
    renderReadout(picked)
  }

  tabsHost.onclick = event => {
    const button = event.target.closest('button')
    if (!button) return
    state.routerView = button.value
    draw()
  }
  draw()
}

// Chart 7: Creator-Card Benchmarks Visual Mini-Bar Grid
const UNSLOP_SIGNAL_CARDS = [
  {
    id: 'pre2022_reference_corpus_log_odds_and_kl',
    kicker: 'Signal 01 · Corpus Statistics',
    title: 'Pre-2022 Human Reference Divergence',
    detail: 'Monroe et al. (2008) Informative Dirichlet Prior log-odds z-scores & full-support KL divergence against open pre-2022 human corpora — returns null honestly when unprovided.',
  },
  {
    id: 'cross_prompt_opener_shannon_entropy',
    kicker: 'Signal 02 · Information Theory',
    title: 'Cross-Prompt Opener Entropy',
    detail: 'Normalized Shannon entropy & top-opener concentration across unrelated prompts — catches repetitive chatbot openers in any language from tokens alone.',
  },
  {
    id: 'cross_prompt_ngram_template_reuse_and_distinct_n',
    kicker: 'Signal 03 · Diversity',
    title: 'N-Gram Template Collapse',
    detail: 'Cross-document trigram & 4-gram reuse rate plus Distinct-2 / Distinct-3 lexical diversity — detects stock AI boilerplate without hardcoded phrase lists.',
  },
  {
    id: 'token_punctuation_formatting_and_script_density',
    kicker: 'Signal 04 · Structural Density',
    title: 'Punctuation, Formatting & Script Density',
    detail: 'Em-dashes, headings, bold bullets, and exclamations per 1k prose tokens (CommonMark code fences & inline code excluded) plus Unicode script-leak detection.',
  },
]

export function buildFinalAnswerUnslopView(alexBench) {
  const policy = alexBench?.final_answer_slop_policy
  if (!policy || typeof policy !== 'object') return null
  const activeSignals = new Set(Array.isArray(policy.signals) ? policy.signals : [])
  const signals = UNSLOP_SIGNAL_CARDS.filter(card => !activeSignals.size || activeSignals.has(card.id))
  return {
    scorerId: policy.scorer_id ?? 'alex-bench-final-answer-slop-v2-data-driven',
    zeroHardcodedWordLists: policy.zero_hardcoded_word_lists === true,
    deterministicZeroJudge: policy.deterministic_zero_llm_judge === true,
    finalAnswerOnly: policy.final_answer_only_after_think === true,
    zeroPtbrGlobalBias: policy.zero_ptbr_bias_in_global_score === true,
    antiLobotomyRule: policy.anti_lobotomy_rule ?? '',
    signals,
  }
}

function renderFinalAnswerUnslop(alexBench) {
  const host = byId('unslop-policy-panel')
  if (!host) return
  const view = buildFinalAnswerUnslopView(alexBench)
  if (!view) {
    host.replaceChildren()
    return
  }
  const chips = node('div', 'quant-detail-strip')
  chips.append(
    ...(view.zeroHardcodedWordLists ? [badge('Zero Hardcoded Word Lists', 'live')] : []),
    ...(view.finalAnswerOnly ? [node('span', 'quant-chip', 'Post-</think> only')] : []),
    ...(view.deterministicZeroJudge ? [node('span', 'quant-chip', 'Zero LLM judge')] : []),
    node('span', 'quant-chip', view.scorerId),
  )

  // Visual clarity bars from measured alex_evolution unslop_clarity suite (if present)
  const unslopSuite = alexBench?.alex_evolution?.alex_rankings?.find(r => r.suite_id === 'unslop_clarity')
  const bars = node('div', 'evo-bars')
  for (const entry of unslopSuite?.entries ?? []) {
    const tone = entry.kind === 'alex' ? 'alex' : 'lapis'
    const row = node('div', `evo-bar-row is-${tone}`)
    const head = node('div', 'evo-bar-head')
    const left = node('div', 'evo-bar-left')
    left.append(node('strong', 'evo-bar-name', entry.name), badge(entry.tag, tone === 'alex' ? 'live' : 'proposal'))
    const right = node('div', 'evo-bar-right')
    right.append(node('strong', 'evo-bar-score number', number(entry.score, 1, 1)), node('span', 'evo-bar-detail', entry.detail))
    head.append(left, right)
    const safeScore = Number.isFinite(entry.score) ? entry.score : 0
    const bar = svgNode('svg', { class: 'evo-bar-svg', viewBox: '0 0 600 8', preserveAspectRatio: 'none', 'aria-hidden': 'true' })
    bar.append(
      svgNode('rect', { class: 'evo-bar-bg', x: 0, y: 0, width: 600, height: 8, rx: 4 }),
      svgNode('rect', { class: `evo-bar-fill fill-${tone}`, x: 0, y: 0, width: +(Math.max(1.5, Math.min(100, safeScore)) * 6).toFixed(1), height: 8, rx: 4 }),
    )
    row.append(head, bar)
    bars.append(row)
  }

  // Compact 4-signal pill strip (no verbose prose walls)
  const grid = node('div', 'unslop-signals')
  for (const sig of view.signals) {
    const card = node('article', 'unslop-signal-card')
    card.append(
      node('p', 'card-index', sig.kicker),
      node('h3', '', sig.title),
    )
    grid.append(card)
  }

  const parts = [chips]
  if (bars.children.length) parts.push(bars)
  parts.push(grid)
  if (view.antiLobotomyRule) {
    const ruleBox = node('p', 'evo-suite-meta unslop-guardrail')
    ruleBox.append(node('strong', '', 'Anti-Lobotomy Guardrail: '), '<= 2.0 pp max regression on AIME 2025 / GPQA-D · style adapters stay isolated to voice.')
    parts.push(ruleBox)
  }
  host.replaceChildren(...parts)
}

export function buildPtbrBenchmarkRows(alexBench) {
  const ptbr = alexBench?.alex_bench_ptbr
  if (!ptbr || !Array.isArray(ptbr.datasets) || !ptbr.datasets.length) return null
  return {
    sectionId: ptbr.section_id ?? 'alex-bench-ptbr-v1',
    globalWeight: ptbr.global_composite_policy?.global_composite_ptbr_weight ?? 0,
    rationale: ptbr.global_composite_policy?.rationale ?? '',
    honestyRule: ptbr.honesty_rule ?? '',
    datasets: ptbr.datasets.map(ds => {
      const isLive = ds.status === 'live_verified' && Number.isFinite(ds.latest_measured_score)
      const statusLabel = isLive
        ? 'Live verified'
        : (ds.status === 'ready_for_brwac_reference_profile' ? 'Reference ready' : 'Planned eval')
      return {
        id: ds.id,
        name: ds.name,
        domain: ds.domain,
        attribution: ds.attribution,
        sourceUrl: ds.source_url ?? null,
        metric: ds.metric,
        status: ds.status,
        statusLabel,
        isLive,
        score: isLive ? ds.latest_measured_score : null,
      }
    }),
  }
}

function renderPtbrSection(alexBench) {
  const host = byId('ptbr-bench-panel')
  if (!host) return
  const model = buildPtbrBenchmarkRows(alexBench)
  if (!model) {
    host.replaceChildren()
    return
  }

  const headStrip = node('div', 'quant-detail-strip')
  headStrip.append(
    badge(`${number(model.globalWeight * 100, 0)}% Weight in Global Composite`, 'live'),
    node('span', 'quant-chip', `${model.datasets.length} PT-BR benchmarks`),
    node('span', 'quant-chip', `${model.datasets.filter(d => d.isLive).length} live · ${model.datasets.filter(d => !d.isLive).length} running / planned`),
  )

  // Live verified bars first, then queued/planned Brazilian academic benchmarks as slim horizontal rows
  const ordered = [...model.datasets].sort((a, b) => Number(b.isLive) - Number(a.isLive))
  const grid = node('div', 'ptbr-grid')
  for (const ds of ordered) {
    const card = node('article', `ptbr-card evo-bar-row${ds.isLive ? ' is-live is-alex' : ' is-pending'}`)
    const top = node('div', 'evo-bar-head')
    const left = node('div', 'evo-bar-left')
    left.append(
      node('strong', 'ptbr-card-name evo-bar-name', ds.name),
      badge(ds.statusLabel, ds.isLive ? 'live' : 'proposal'),
    )
    const right = node('div', 'evo-bar-right')
    if (ds.isLive) {
      right.append(node('strong', 'evo-bar-score number', `${number(ds.score, 1, 1)}%`))
    } else {
      right.append(node('span', 'ptbr-score-pending', 'Running / Queued'))
    }
    if (ds.sourceUrl) right.append(link('Dataset ↗', ds.sourceUrl))
    top.append(left, right)

    const pct = ds.isLive ? Math.max(0, Math.min(100, ds.score)) : 0
    const bar = svgNode('svg', { class: 'ptbr-bar evo-bar-svg', viewBox: '0 0 600 8', preserveAspectRatio: 'none', 'aria-hidden': 'true' })
    bar.append(svgNode('rect', { class: 'ptbr-bar-bg evo-bar-bg', x: 0, y: 0, width: 600, height: 8, rx: 4 }))
    if (ds.isLive) {
      bar.append(svgNode('rect', { class: 'ptbr-bar-fill evo-bar-fill fill-alex', x: 0, y: 0, width: +(pct * 6).toFixed(1), height: 8, rx: 4 }))
    }

    const meta = node('span', 'evo-bar-detail ptbr-row-sub', `${ds.attribution} · ${ds.metric}`)
    card.append(top, bar, meta)
    grid.append(card)
  }

  host.replaceChildren(
    headStrip,
    grid,
    node('p', 'evo-suite-meta', 'Zero PT-BR bias in global composite (0% weight) · scores populate automatically as verified eval receipts land.'),
  )
}

function renderCreatorBenchBars(alexBench) {
  const host = byId('creator-fidelity-strip')
  const ref = alexBench.models[0]?.official_model_card_reference
  if (!host || !ref?.benchmarks) return
  const entries = Object.entries(ref.benchmarks)
  const grid = node('div', 'fidelity-grid')
  for (const [name, item] of entries) {
    const tile = node('div', 'fidelity-tile')
    const scoreText = item.unit === 'elo' ? `${number(item.score, 0)} ELO` : `${number(item.score, 1, 1)}%`
    const pct = item.unit === 'elo' ? Math.min(100, (item.score / 1600) * 100) : Math.min(100, item.score)
    const bar = svgNode('svg', { class: 'aa-bar-svg aa-bar-intel', viewBox: '0 0 100 6', preserveAspectRatio: 'none', 'aria-hidden': 'true' })
    bar.append(
      svgNode('rect', { class: 'aa-bar-bg', x: 0, y: 0, width: 100, height: 6, rx: 3 }),
      svgNode('rect', { class: 'aa-bar-fill', x: 0, y: 0, width: +pct.toFixed(1), height: 6, rx: 3 }),
    )
    tile.append(
      node('span', 'fidelity-name', name),
      node('strong', 'fidelity-score', scoreText),
      bar,
    )
    grid.append(tile)
  }
  host.replaceChildren(grid)
}

function renderDrawer(alexBench, models) {
  const lead = alexBench.models[0]
  const policyHost = byId('alex-bench-policy')
  if (policyHost) {
    const compositeText = lead.alex_bench_sum_300 != null && lead.alex_bench_mean_100 != null
      ? `${number(lead.alex_bench_sum_300, 1)} / 300 (${number(lead.alex_bench_mean_100, 2, 2)} mean)`
      : 'Pending 3/3 verified pillars'
    policyHost.replaceChildren(
      definition('Canonical Judge', `${alexBench.clean_baseline_policy.canonical_judge} · >= ${alexBench.clean_baseline_policy.min_run_utc}`),
      definition('Composite Formula', compositeText),
      definition('Reference Effort', 'Non-open reference models normalized to high reasoning effort only'),
    )
  }
  const rowsHost = byId('speed-rows')
  if (rowsHost) {
    const passing = models.cards.filter(card => card.live_receipt?.verdict === 'PASS')
    rowsHost.replaceChildren(...passing.map(card => {
      const r = card.live_receipt
      const tr = node('tr')
      const th = node('th', '', card.model_id)
      th.scope = 'row'
      const v = cell()
      v.append(badge(r.verdict, 'live'))
      tr.append(
        th,
        v,
        cell(`${r.prompts_passed}/${r.prompts_total}`, '', true),
        cell(r.median_decode_tps > 0 ? `${number(r.median_decode_tps, 2)} tok/s` : 'Single-pass', '', true),
        cell(`${number(r.p95_ttft_ms, 2)} ms${r.latency_scope === 'co_resident_live_audit' ? ' co-res' : ''}`, '', true),
      )
      return tr
    }))
  }
}

export function mountBenchmarks() {
  const state = {
    xAxis: 'speed',
    quant: 'all',
    selectedId: null,
    quantSuite: 'ifbench',
    selectedQuantArm: 0,
    powerTrioView: 'domains',
    routerView: 'scatter',
    selectedRouterRepo: null,
    aaMetricTab: 'aa_v502',
    aaScope: 'all',
    aaSelectedIdx: 0,
    aaParetoMode: 'price',
    aaParetoSel: 0,
    harnessTab: 'index',
    harnessSel: 0,
  }
  const drawer = byId('methodology-drawer')
  if (drawer) {
    for (const anchor of document.querySelectorAll('a[href="#methodology-drawer"]')) {
      anchor.addEventListener('click', () => { drawer.open = true })
    }
  }
  renderKnowledgeAreas(byId('knowledge-areas-bench'), { interactive: true })

  return mountRefresh(
    async fresh => {
      const [alexBench, ranking, models, economics, open, decisionRouters, powerTrio] = await Promise.all([
        loadAlexBench(fresh),
        loadEngineRanking(fresh),
        loadModelCatalog(fresh),
        loadGPUEconomics(fresh),
        loadOpenBooks(fresh),
        loadDecisionRouters(fresh).catch(() => null),
        loadPowerTrioBench(fresh).catch(() => null),
      ])
      return { alexBench, ranking, models, economics, open, decisionRouters, powerTrio }
    },
    ({ alexBench, ranking, models, economics, open, decisionRouters, powerTrio }) => {
      mountHeadToHead3Up(byId('aa-3up-host'), alexBench)
      mountAlexEvolution(byId('alex-evolution-host'), alexBench, state)
      mountMultiModelStudio(byId('aa-multi-model-host'), alexBench, state)
      mountAaParetoStudio(byId('aa-pareto-host'), alexBench, state)
      mountCodingHarnessesStudio(byId('coding-harnesses-host'), alexBench, state)
      mountContextTaxStudio(byId('context-tax-host'), alexBench, state)
      renderScoreboard(alexBench, ranking)
      mountFrontierChart(byId('frontier-bench-chart'), alexBench, open, economics, { defaultView: 'scatter' })
      mountParetoChart(
        [...ranking.ranked_full_runs, ...ranking.in_progress_partial_runs],
        economics,
        state,
        { canonicalJudge: ranking.clean_baseline_policy.canonical_judge },
      )
      mountQuantCurveChart(alexBench, state)
      renderThinkingBars(alexBench)
      mountPowerTrioSection(powerTrio, state)
      mountDecisionRouterChart(decisionRouters, state)
      renderFinalAnswerUnslop(alexBench)
      renderPtbrSection(alexBench)
      renderCreatorBenchBars(alexBench)
      renderDrawer(alexBench, models)
    },
    ({ alexBench }) => formatBenchFeedStatus(alexBench),
    {
      alertId: 'benchmarks-status',
      bundledTimestamp: ({ alexBench }) => alexBench?.updated_at_utc ?? null,
      hydrateSpecs: {
        alexBench: { feed: 'alex-bench', valid: isPublishedAlexBench },
        ranking: { feed: 'engine-quality-ranking', valid: isEngineRanking },
        models: { feed: 'model-cards', valid: isModelCatalog },
        economics: { feed: 'gpu-economics', valid: isGPUCatalog },
        open: { feed: 'open', valid: isOpenBooks },
        decisionRouters: { feed: 'decision-routers', valid: isDecisionRouters },
        powerTrio: { feed: 'power-trio-bench', valid: isPowerTrioBench },
      },
    },
  )
}
