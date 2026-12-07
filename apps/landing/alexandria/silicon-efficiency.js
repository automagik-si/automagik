// Live Silicon Roofline Efficiency % & Energy Efficiency Evolution chart.
// Computed directly from bundled gpu-economics.json using the Qwen/Qwen4-35B-A3B physical
// memory-bandwidth roofline equations (tools/economics/qwen4_roofline.py v2.1), so every
// efficiency %, remaining physical headroom %, and Wh/1M milestone stays grounded in real
// hardware receipts and updates automatically as engines improve.
import { node, number } from './dom.js?v=71713e62'

// Physical memory bandwidth (GB/s) from published NVIDIA silicon specifications.
export const GPU_BANDWIDTH_GBS = Object.freeze({
  'rtx-pro-6000-maxq-96gb': 1792,
  'rtx-5090-32gb': 1792,
  'cmp-170hx-64gb': 1525,
  'rtx-pro-5000-48gb': 1344,
  'rtx-4090-48gb': 1008,
  'rtx-5070-ti-16gb-x2': 1792,
  'rtx-4060-ti-16gb-x2': 576,
})

// Qwen/Qwen4-35B-A3B active byte-movement constants (calibrated across 47 live runs, 6.62% RMSPE).
export const ROOFLINE_CONSTANTS = Object.freeze({
  wTotal4BitGb: 23.4,
  wShared4BitGb: 1.6,
  wTotalFp8Gb: 37.75,
  wSharedFp8Gb: 2.6,
  mambaRwGb: 0.04,
  kvGbPer1kBf16: 0.041,
  kvGbPer1kFp8: 0.021,
  prefillBwGb: 0.045,
  zipfExp: 0.9,
  decodeInTok: 50,
  decodeOutTok: 512,
})

// Ordered measured optimization milestones from gpu-economics.json (baseline -> current floor).
const MILESTONE_SPECS = Object.freeze([
  Object.freeze({
    id: 'S1',
    recipeId: 'qwen4-35b-a3b/cmp-170hx-64gb/strata-6x131k-fp16kv',
    slot: '6',
    powerKey: 'saturated',
    shortLabel: 'S1 · Strata FP16 KV',
    hardwareLabel: '1× CMP 170HX',
    optimization: 'Baseline FP16 KV cache (c=6)',
  }),
  Object.freeze({
    id: 'S2',
    recipeId: 'qwen4-35b-a3b/rtx-5090-32gb/strata-w24-batch24',
    slot: '1',
    powerKey: 'solo',
    shortLabel: 'S2 · Strata Solo Q4',
    hardwareLabel: '1× RTX 5090',
    optimization: 'Q4_0 KV + solo Blackwell stream (c=1)',
  }),
  Object.freeze({
    id: 'S3',
    recipeId: 'qwen4-35b-a3b/rtx-5090-32gb/strata-w24-batch24',
    slot: '6',
    powerKey: 'saturated',
    shortLabel: 'S3 · Strata Swarm',
    hardwareLabel: '1× RTX 5090',
    optimization: 'Batched 6-slot continuous decode (c=6)',
  }),
  Object.freeze({
    id: 'S4',
    recipeId: 'qwen4-35b-a3b/rtx-5090-32gb/sglang-nvfp4-s64',
    slot: '64',
    powerKey: 'saturated',
    shortLabel: 'S4 · SGLang NVFP4',
    hardwareLabel: '1× RTX 5090',
    optimization: 'Native SM120 NVFP4 + FP8 KV (c=64)',
  }),
  Object.freeze({
    id: 'S5',
    recipeId: 'qwen4-35b-a3b/rtx-pro-5000-48gb/sglang-nvfp4-s64',
    slot: '64',
    powerKey: 'saturated',
    shortLabel: 'S5 · PRO 5000 NVFP4',
    hardwareLabel: '1× RTX PRO 5000',
    optimization: '48 GB VRAM headroom + 977K FP8 KV (c=64)',
  }),
  Object.freeze({
    id: 'S6',
    recipeId: 'qwen4-35b-a3b/cmp-170hx-64gb/sglang-sm80-bf16kv',
    slot: '64',
    powerKey: 'saturated',
    shortLabel: 'S6 · SM80 Marlin HBM',
    hardwareLabel: '1× CMP 170HX',
    optimization: 'SM80 Marlin W4A16 + pure BF16 KV (c=64)',
  }),
  Object.freeze({
    id: 'S7',
    recipeId: 'qwen4-35b-a3b/rtx-pro-6000-maxq-96gb/sglang-nvfp4-s128',
    slot: '128',
    powerKey: 'saturated',
    shortLabel: 'S7 · PRO 6000 Floor',
    hardwareLabel: '1× RTX PRO 6000',
    optimization: 'SM120 NVFP4 + 3.28M FP8 KV (c=128 · live floor)',
  }),
])

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgNode(tag, attrs = {}, text = '') {
  const element = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) element.setAttribute(key, String(value))
  }
  if (text) element.textContent = text
  return element
}

// Compute exact 100% ideal silicon memory-bandwidth throughput & energy floor for one measurement.
export function computeSiliconRoofline({
  bandwidthGbs,
  watts,
  concurrency,
  measuredTps,
  isFp8Weights = false,
  isBf16Kv = false,
  inTok = ROOFLINE_CONSTANTS.decodeInTok,
  outTok = ROOFLINE_CONSTANTS.decodeOutTok,
}) {
  if (![bandwidthGbs, watts, concurrency, measuredTps].every(v => Number.isFinite(v) && v > 0)) return null
  const c = Math.max(1, concurrency)
  const wTot = isFp8Weights ? ROOFLINE_CONSTANTS.wTotalFp8Gb : ROOFLINE_CONSTANTS.wTotal4BitGb
  const wSh = isFp8Weights ? ROOFLINE_CONSTANTS.wSharedFp8Gb : ROOFLINE_CONSTANTS.wShared4BitGb
  const kv1k = isBf16Kv ? ROOFLINE_CONSTANTS.kvGbPer1kBf16 : ROOFLINE_CONSTANTS.kvGbPer1kFp8
  const activeFrac = 1 - (248 / 256) ** (c ** ROOFLINE_CONSTANTS.zipfExp)
  const avgCtxK = (inTok + outTok / 2) / 1000
  const prefillToks = c > 1 ? c * (inTok / outTok) : 0
  const stepGb = wSh
    + (wTot - wSh) * activeFrac
    + c * (ROOFLINE_CONSTANTS.mambaRwGb + kv1k * avgCtxK)
    + prefillToks * ROOFLINE_CONSTANTS.prefillBwGb
  const idealTps = c * (bandwidthGbs / stepGb)
  const measuredWhPer1m = (watts * 1e6) / (measuredTps * 3600)
  const idealWhPer1m = (watts * 1e6) / (idealTps * 3600)
  const rawPct = (measuredTps / idealTps) * 100
  const siliconEfficiencyPct = Math.min(100, Math.max(0, +rawPct.toFixed(1)))
  const physicalHeadroomPct = +(100 - siliconEfficiencyPct).toFixed(1)
  return {
    stepGb: +stepGb.toFixed(3),
    idealTps: +idealTps.toFixed(1),
    measuredTps: +measuredTps.toFixed(1),
    measuredWhPer1m: +measuredWhPer1m.toFixed(2),
    idealWhPer1m: +idealWhPer1m.toFixed(2),
    siliconEfficiencyPct,
    physicalHeadroomPct,
  }
}

// Build the full measured Energy Efficiency Evolution series directly from gpu-economics.json.
export function buildSiliconEfficiencySeries(economics) {
  const entries = Array.isArray(economics?.entries) ? economics.entries : []
  const byId = new Map(entries.map(entry => [entry.recipe_id, entry]))
  const points = []
  for (const spec of MILESTONE_SPECS) {
    const entry = byId.get(spec.recipeId)
    if (!entry) continue
    const bw = GPU_BANDWIDTH_GBS[entry.gpu]
    const measuredTps = entry.measured?.decode_tps?.[spec.slot]
    const watts = entry.measured?.wall_watts?.[spec.powerKey]
    const concurrency = Number(spec.slot)
    const kv = String(entry.kv_quant ?? '').toLowerCase()
    const weights = String(entry.weights_quant ?? '').toLowerCase()
    const calc = computeSiliconRoofline({
      bandwidthGbs: bw,
      watts,
      concurrency,
      measuredTps,
      isFp8Weights: weights.includes('fp8'),
      isBf16Kv: kv.includes('fp16') || kv.includes('bf16'),
    })
    if (!calc) continue
    points.push({
      ...spec,
      gpuId: entry.gpu,
      gpuName: economics.gpus?.[entry.gpu]?.name ?? spec.hardwareLabel,
      engine: entry.engine,
      weightsQuant: entry.weights_quant,
      kvQuant: entry.kv_quant ?? 'fp8',
      concurrency,
      bandwidthGbs: bw,
      watts,
      ...calc,
    })
  }
  if (!points.length) return null
  const baseline = points[0]
  const current = points.at(-1)
  const reductionPct = +(((baseline.measuredWhPer1m - current.measuredWhPer1m) / baseline.measuredWhPer1m) * 100).toFixed(1)
  const improvementMultiple = +(baseline.measuredWhPer1m / current.measuredWhPer1m).toFixed(1)
  return {
    points,
    baseline,
    current,
    reductionPct,
    improvementMultiple,
  }
}

function renderEvolutionSvg(series, selectedIndex, onSelect) {
  const width = 760
  const height = 276
  const pad = { top: 24, right: 32, bottom: 48, left: 66 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom
  const maxWh = Math.ceil(Math.max(...series.points.map(p => p.measuredWhPer1m)) / 25) * 25
  const xAt = index => pad.left + (series.points.length === 1 ? plotW / 2 : (index / (series.points.length - 1)) * plotW)
  const yAt = wh => pad.top + plotH - (Math.max(0, wh) / maxWh) * plotH

  const svg = svgNode('svg', {
    class: 'silicon-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'group',
    'aria-label': 'Measured energy efficiency evolution in Wh per 1M output tokens compared to the 100% physical silicon limit',
  })

  // Horizontal gridlines
  const ticks = [0, 50, 100, 150, 200]
  for (const wh of ticks) {
    if (wh > maxWh) continue
    const y = yAt(wh)
    svg.append(svgNode('line', { class: 'silicon-grid', x1: pad.left, y1: y, x2: width - pad.right, y2: y }))
    svg.append(svgNode('text', { class: 'silicon-axis-label', x: pad.left - 10, y: y + 4, 'text-anchor': 'end' }, `${wh} Wh`))
  }

  // Remaining physical optimization headroom band between current floor (14.45 Wh) and 100% silicon limit (9.40 Wh)
  const floorY = yAt(series.current.idealWhPer1m)
  const currentY = yAt(series.current.measuredWhPer1m)
  svg.append(svgNode('rect', {
    class: 'silicon-headroom-band',
    x: pad.left,
    y: currentY,
    width: plotW,
    height: Math.max(2, floorY - currentY),
  }))

  // 100% Ideal Silicon physical limit line
  svg.append(svgNode('line', {
    class: 'silicon-limit-line',
    x1: pad.left,
    y1: floorY,
    x2: width - pad.right,
    y2: floorY,
  }))
  svg.append(svgNode('text', {
    class: 'silicon-limit-label',
    x: pad.left + 8,
    y: Math.max(pad.top + 14, floorY - 6),
    'text-anchor': 'start',
  }, `100% silicon roofline floor · ${number(series.current.idealWhPer1m, 2, 2)} Wh/1M`))

  // Area + polyline for measured energy trajectory
  const coords = series.points.map((point, index) => [xAt(index), yAt(point.measuredWhPer1m)])
  const areaD = `M ${coords[0][0]} ${yAt(0)} `
    + coords.map(([x, y]) => `L ${x.toFixed(1)} ${y.toFixed(1)}`).join(' ')
    + ` L ${coords.at(-1)[0].toFixed(1)} ${yAt(0)} Z`
  svg.append(svgNode('path', { class: 'silicon-area', d: areaD }))
  svg.append(svgNode('path', {
    class: 'silicon-curve',
    d: coords.map(([x, y], index) => `${index === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`).join(' '),
  }))

  // X-axis stage & efficiency labels sit in their own axis group so each clickable point's
  // hit box stays centred cleanly on the data dot.
  const axisGroup = svgNode('g', { class: 'silicon-x-axis', 'aria-hidden': 'true' })
  series.points.forEach((point, index) => {
    const [cx, cy] = coords[index]
    const labelY = cy < pad.top + 32 ? cy + 19 : cy - 11
    axisGroup.append(
      svgNode('text', {
        class: 'silicon-val-label',
        x: cx,
        y: labelY,
        'text-anchor': index === 0 ? 'start' : index === series.points.length - 1 ? 'end' : 'middle',
      }, `${number(point.measuredWhPer1m, 1, 1)}`),
      svgNode('text', {
        class: 'silicon-stage-label',
        x: cx,
        y: height - 24,
        'text-anchor': 'middle',
      }, point.id),
      svgNode('text', {
        class: 'silicon-eff-mini',
        x: cx,
        y: height - 9,
        'text-anchor': 'middle',
      }, `${number(point.siliconEfficiencyPct, 0)}%`),
    )
  })
  svg.append(axisGroup)

  // Interactive nodes
  series.points.forEach((point, index) => {
    const [cx, cy] = coords[index]
    const isCurrent = index === series.points.length - 1
    const isSelected = index === selectedIndex
    const group = svgNode('g', {
      class: `silicon-point${isCurrent ? ' is-current' : ''}${isSelected ? ' is-selected' : ''}`,
      role: 'button',
      tabindex: '0',
      'aria-pressed': String(isSelected),
      'aria-label': `${point.shortLabel} on ${point.hardwareLabel}: ${number(point.measuredWhPer1m, 2, 2)} Wh per 1M output tokens, ${number(point.siliconEfficiencyPct, 1, 1)}% silicon efficiency, ${number(point.physicalHeadroomPct, 1, 1)}% physical headroom left`,
    })
    group.append(svgNode('circle', { class: 'silicon-hit', cx, cy, r: 16 }))
    if (isSelected || isCurrent) group.append(svgNode('circle', { class: 'silicon-ring', cx, cy, r: isSelected ? 10 : 8 }))
    group.append(svgNode('circle', { class: 'silicon-dot', cx, cy, r: isCurrent ? 6 : 5 }))
    group.addEventListener('click', () => onSelect(index))
    group.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect(index)
      }
    })
    svg.append(group)
  })

  return svg
}

function renderHeadroomBars(series, selectedIndex, onSelect) {
  const list = node('div', 'silicon-bars')
  list.setAttribute('role', 'list')
  list.setAttribute('aria-label', 'Silicon efficiency percentage versus remaining physical headroom across measured stacks')
  series.points.forEach((point, index) => {
    const isSelected = index === selectedIndex
    const row = node('button', `silicon-bar-row${isSelected ? ' is-selected' : ''}${index === series.points.length - 1 ? ' is-current' : ''}`)
    row.type = 'button'
    row.setAttribute('aria-pressed', String(isSelected))
    const head = node('div', 'silicon-bar-head')
    head.append(
      node('span', 'silicon-bar-name', `${point.shortLabel} · ${point.hardwareLabel}`),
      node('span', 'silicon-bar-stat', `${number(point.siliconEfficiencyPct, 1, 1)}% silicon · ${number(point.physicalHeadroomPct, 1, 1)}% headroom left`),
    )
    const track = svgNode('svg', {
      class: 'silicon-bar-svg',
      viewBox: '0 0 100 8',
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
    })
    track.append(svgNode('rect', { class: 'silicon-bar-bg', x: 0, y: 0, width: 100, height: 8, rx: 4 }))
    track.append(svgNode('rect', { class: 'silicon-bar-fill', x: 0, y: 0, width: point.siliconEfficiencyPct, height: 8, rx: 4 }))
    row.append(head, track)
    row.addEventListener('click', () => onSelect(index))
    list.append(row)
  })
  return list
}

function renderReadout(host, point) {
  const head = node('div', 'silicon-readout-head')
  head.append(
    node('strong', '', `${point.shortLabel} — ${point.gpuName}`),
    node('span', 'silicon-readout-tag', `${point.engine} · ${point.weightsQuant} / ${point.kvQuant} KV · c=${point.concurrency}`),
  )
  const grid = node('dl', 'silicon-readout-grid')
  grid.append(
    metricItem('Silicon efficiency', `${number(point.siliconEfficiencyPct, 1, 1)}%`, `${number(point.measuredTps, 1, 1)} of ${number(point.idealTps, 0)} tok/s roofline`),
    metricItem('Physical headroom left', `${number(point.physicalHeadroomPct, 1, 1)}%`, `Before hitting ${number(point.bandwidthGbs, 0)} GB/s chip bandwidth`),
    metricItem('Measured energy', `${number(point.measuredWhPer1m, 2, 2)} Wh/1M`, `100% silicon floor: ${number(point.idealWhPer1m, 2, 2)} Wh/1M`),
    metricItem('Optimization step', point.optimization, `${number(point.watts, 1, 1)} W measured GPU load`),
  )
  host.replaceChildren(head, grid)
}

function metricItem(label, value, note) {
  const wrap = node('div')
  wrap.append(node('dt', '', label), node('dd', 'silicon-readout-val', value), node('dd', 'silicon-readout-note', note))
  return wrap
}

export function mountSiliconEfficiency(host, economics) {
  if (!host) return null
  const series = buildSiliconEfficiencySeries(economics)
  if (!series) {
    host.replaceChildren(node('p', 'muted', 'Measured GPU telemetry could not be loaded for silicon efficiency analysis.'))
    return null
  }
  let view = 'evolution'
  let selected = series.points.length - 1

  const kpis = node('dl', 'proof-figures silicon-kpis')
  kpis.append(
    kpiCard(`${number(series.current.siliconEfficiencyPct, 1, 1)}%`, 'Silicon roofline efficiency',
      `${series.current.hardwareLabel} · ${number(series.current.measuredWhPer1m, 2, 2)} vs ${number(series.current.idealWhPer1m, 2, 2)} Wh/1M physical floor`),
    kpiCard(`${number(series.current.physicalHeadroomPct, 1, 1)}%`, 'Physical optimization left',
      'Fused MoE kernels, CUDA Graphs & MTP decode before hitting GDDR7 bandwidth physics'),
    kpiCard(`${number(series.improvementMultiple, 1, 1)}×`, 'Energy efficiency shipped',
      `-${number(series.reductionPct, 1, 1)}% energy (${number(series.baseline.measuredWhPer1m, 2, 2)} → ${number(series.current.measuredWhPer1m, 2, 2)} Wh/1M across ${series.points.length} stacks)`),
  )

  const toggle = node('div', 'choices silicon-toggle')
  toggle.setAttribute('role', 'group')
  toggle.setAttribute('aria-label', 'Silicon efficiency chart view')
  const stage = node('div', 'silicon-stage')
  const readout = node('div', 'silicon-readout')
  readout.setAttribute('aria-live', 'polite')
  const methodology = node('p', 'h2h-notes silicon-note',
    'Physics method: 100% silicon roofline divides each GPU’s published GDDR7/HBM2e memory bandwidth by exact Qwen/Qwen4-35B-A3B active MoE weight + Gated-DeltaNet + KV byte movement per decode step (zero kernel or scheduler overhead). Every Wh/1M bar is computed live from bundled gpu-economics.json telemetry.')

  const buttons = [
    ['evolution', 'Energy Evolution (Wh / 1M)'],
    ['headroom', 'Silicon % vs Physical Headroom'],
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

  const select = index => {
    selected = index
    paint()
  }

  function paint() {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.value === view))
    stage.replaceChildren(view === 'evolution'
      ? renderEvolutionSvg(series, selected, select)
      : renderHeadroomBars(series, selected, select))
    renderReadout(readout, series.points[selected])
  }

  paint()
  host.replaceChildren(kpis, toggle, stage, readout, methodology)
  return series
}

function kpiCard(value, label, note) {
  const item = node('div', 'proof-figure')
  item.append(node('dt', '', label), node('dd', 'proof-value', value), node('dd', 'proof-note', note))
  return item
}
