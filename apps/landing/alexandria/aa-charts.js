import { AA_SELF_EVAL_DISCLOSURE, DIRECT_GPU_COST_LABEL, LUNA_COMPARATOR_FOOTNOTE } from './catalogs.js?v=81231219'
// Artificial-Analysis-inspired multi-model visual chart studio for Alex-Bench.
// Renders dynamically from intelligence-score/alex-bench.json (`aa_visual_benchmarks`)
// with strict Zero-Max filtering, safe DOM nodes only, and Night/Day token contrast.
import { badge, choiceButton, link, node, number } from './dom.js?v=81231219'
import { FORBIDDEN_MAX_RE } from './catalogs.js?v=81231219'

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgNode(tag, attrs = {}, text = '') {
  const element = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) element.setAttribute(key, String(value))
  }
  if (text) element.textContent = text
  return element
}

function makeTab(label, value, active, onClick) {
  const button = choiceButton(label, value)
  button.setAttribute('aria-pressed', active ? 'true' : 'false')
  button.addEventListener('click', onClick)
  return button
}

function isAllowedModel(name) {
  return typeof name === 'string' && name.trim().length > 0 && !FORBIDDEN_MAX_RE.test(name)
}

export function buildAaVisualBenchmarksModel(alexBench) {
  const raw = alexBench?.aa_visual_benchmarks
  if (!raw || typeof raw !== 'object') return null
  const landscape = (Array.isArray(raw.aa_models_landscape) ? raw.aa_models_landscape : [])
    .filter(m => m && isAllowedModel(m.name) && isAllowedModel(m.short_name))
  const harnesses = (Array.isArray(raw.coding_agents_harnesses?.harnesses) ? raw.coding_agents_harnesses.harnesses : [])
    .filter(h => h && isAllowedModel(h.harness))
  const evals = {}
  for (const [key, spec] of Object.entries(raw.eval_vertical_leaderboards ?? {})) {
    if (!spec || !Array.isArray(spec.entries)) continue
    evals[key] = {
      ...spec,
      entries: spec.entries.filter(e => e && isAllowedModel(e.label) && Number.isFinite(e.score)),
    }
  }
  if (!landscape.length && !harnesses.length) return null
  return {
    updatedAtUtc: raw.updated_at_utc ?? alexBench.updated_at_utc ?? null,
    attribution: raw.source_attribution ?? '',
    headToHead3Up: raw.head_to_head_3up ?? null,
    landscape,
    evals,
    codingHarnesses: raw.coding_agents_harnesses
      ? { ...raw.coding_agents_harnesses, harnesses }
      : null,
  }
}

export function computeParetoPoints(points, xLowerIsBetter = true) {
  const valid = points
    .filter(p => Number.isFinite(p.x) && Number.isFinite(p.y))
    .sort((a, b) => (xLowerIsBetter ? a.x - b.x : b.x - a.x) || b.y - a.y)
  const front = []
  let bestY = -Infinity
  for (const pt of valid) {
    if (pt.y > bestY) {
      front.push(pt)
      bestY = pt.y
    }
  }
  return front
}

function niceMax(value, minStep = 10) {
  if (!Number.isFinite(value) || value <= 0) return minStep
  const raw = value * 1.12
  if (raw <= 1) return Math.ceil(raw * 10) / 10
  if (raw <= 10) return Math.ceil(raw)
  if (raw <= 100) return Math.ceil(raw / 10) * 10
  if (raw <= 500) return Math.ceil(raw / 50) * 50
  return Math.ceil(raw / 100) * 100
}

function groupClass(group) {
  if (group === 'alex') return 'is-alex'
  if (group === 'alex_prev') return 'is-alex-prev'
  if (group === 'vanilla') return 'is-vanilla'
  if (group === 'expert') return 'is-expert'
  if (group === 'open') return 'is-open'
  return 'is-frontier'
}

function renderVerticalColumnsSvg({
  items,
  maxValue,
  formatVal,
  height = 310,
  minSlotWidth = 44,
  ariaLabel,
  selectedIdx = -1,
  onSelect = null,
  stackedSegments = null,
}) {
  const count = items.length
  const pad = { top: 28, right: 18, bottom: 96, left: 42 }
  const width = Math.max(360, pad.left + pad.right + count * minSlotWidth)
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom
  const slotW = count > 0 ? plotW / count : plotW
  const barW = Math.max(18, Math.min(44, slotW * 0.68))
  const yMax = maxValue > 0 ? maxValue : 100
  const yAt = v => pad.top + plotH - (Math.max(0, Math.min(yMax, v)) / yMax) * plotH

  const svg = svgNode('svg', {
    class: 'aa-vbar-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'group',
    'aria-label': ariaLabel,
  })
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(height))

  // Horizontal dotted gridlines
  for (let t = 0; t <= 4; t++) {
    const val = (yMax * t) / 4
    const y = yAt(val)
    svg.append(svgNode('line', {
      class: 'aa-vbar-grid',
      x1: pad.left,
      y1: y.toFixed(1),
      x2: width - pad.right,
      y2: y.toFixed(1),
    }))
    if (t > 0) {
      svg.append(svgNode('text', {
        class: 'aa-vbar-axis',
        x: pad.left - 8,
        y: (y + 3).toFixed(1),
        'text-anchor': 'end',
      }, formatVal(val, true)))
    }
  }

  for (let idx = 0; idx < count; idx++) {
    const item = items[idx]
    const cx = pad.left + slotW * (idx + 0.5)
    const x = cx - barW / 2
    const val = Number.isFinite(item.value) ? item.value : 0
    const y = yAt(val)
    const barH = Math.max(3, pad.top + plotH - y)
    const isSelected = idx === selectedIdx
    const cls = `aa-vbar-col ${groupClass(item.group)}${isSelected ? ' is-selected' : ''}`

    const g = svgNode('g', {
      class: cls,
      ...(onSelect ? {
        tabindex: '0',
        role: 'button',
        'data-aa-idx': String(idx),
        'aria-label': `${item.label}: ${formatVal(val, false)}`,
      } : {}),
    })

    if (stackedSegments && Array.isArray(item.segments) && item.segments.length) {
      let accY = pad.top + plotH
      for (const seg of item.segments) {
        const segH = Math.max(0, (Math.max(0, seg.value) / yMax) * plotH)
        if (segH < 0.5) continue
        accY -= segH
        g.append(svgNode('rect', {
          class: `aa-vbar-rect seg-${seg.key}`,
          x: x.toFixed(1),
          y: accY.toFixed(1),
          width: barW.toFixed(1),
          height: segH.toFixed(1),
          rx: 2,
        }))
        if (segH >= 16 && seg.inlineLabel) {
          g.append(svgNode('text', {
            class: 'aa-vbar-inlabel',
            x: cx.toFixed(1),
            y: (accY + segH / 2 + 3.5).toFixed(1),
            'text-anchor': 'middle',
          }, seg.inlineLabel))
        }
      }
    } else {
      g.append(svgNode('rect', {
        class: 'aa-vbar-rect',
        x: x.toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: barH.toFixed(1),
        rx: 5,
      }))
    }

    // Value label cleanly above bar (or inside tall solid bars on compact charts)
    g.append(svgNode('text', {
      class: `aa-vbar-val${item.group === 'alex' ? ' is-alex' : (item.group === 'vanilla' ? ' is-vanilla' : '')}`,
      x: cx.toFixed(1),
      y: Math.max(13, y - 6).toFixed(1),
      'text-anchor': 'middle',
    }, item.displayValue ?? formatVal(val, false)))

    // Rotated bottom model label
    const lblText = item.label.length > 20 ? `${item.label.slice(0, 19)}…` : item.label
    const lx = cx + 2
    const ly = pad.top + plotH + 14
    g.append(svgNode('text', {
      class: `aa-vbar-lbl${item.group === 'alex' ? ' is-alex' : (item.group === 'vanilla' ? ' is-vanilla' : '')}`,
      x: lx.toFixed(1),
      y: ly.toFixed(1),
      'text-anchor': 'end',
      transform: `rotate(-40 ${lx.toFixed(1)} ${ly.toFixed(1)})`,
    }, lblText))

    if (onSelect) {
      g.addEventListener('click', () => onSelect(idx, false))
      g.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect(idx, true)
        }
      })
    }
    svg.append(g)
  }

  return svg
}

export function mountHeadToHead3Up(host, alexBench) {
  if (!host) return
  const model = buildAaVisualBenchmarksModel(alexBench)
  const h2h = model?.headToHead3Up
  if (!h2h) {
    host.replaceChildren()
    return
  }

  const cards = [
    ['intel', 'dot-alex', h2h.intelligence_open_mirror, (v, axis) => axis ? `${number(v, 0)}%` : `${number(v, 1, 1)}%`],
    ['energy', 'dot-vanilla', h2h.energy_wh_per_1m, (v, axis) => axis ? `${number(v, 0)}` : `${number(v, v >= 100 ? 0 : 1)}`],
    ['price', 'dot-open', h2h.cost_usd_per_1m, (v, axis) => axis ? `$${number(v, v < 1 ? 1 : 0)}` : `$${number(v, v < 0.1 ? 3 : 2)}`],
  ]

  const grid = node('div', 'aa3-grid')
  for (const [id, swatchCls, spec, fmt] of cards) {
    if (!spec || !Array.isArray(spec.entries) || !spec.entries.length) continue
    const card = node('article', `aa3-card aa3-${id}`)
    const head = node('div', 'aa3-head')
    const titleRow = node('h3', 'aa3-title')
    titleRow.append(node('span', `aa3-square ${swatchCls}`), spec.title)
    head.append(titleRow, node('p', 'aa3-sub', spec.subtitle))

    const items = spec.entries.map(e => ({
      label: e.label,
      value: e.value,
      displayValue: e.display ?? fmt(e.value, false),
      group: e.group,
    }))
    const maxV = id === 'intel' ? 100 : niceMax(Math.max(...items.map(i => i.value)), 10)
    const scroll = node('div', 'aa-chart-scroll')
    scroll.append(renderVerticalColumnsSvg({
      items,
      maxValue: maxV,
      formatVal: fmt,
      height: 256,
      minSlotWidth: id === 'price' ? 40 : 54,
      ariaLabel: `${spec.title} vertical bar comparison`,
    }))
    card.append(head, scroll)
    grid.append(card)
  }

  const legend = node('div', 'aa-legend-strip')
  for (const [cls, label] of [
    ['sw-alex', 'model: alex (Distributed)'],
    ['sw-vanilla', 'Vanilla Qwen4-35B Baseline'],
    ['sw-expert', 'Specialist Expert (Flint-v1.1)'],
    ['sw-open', 'Open-Weight Models'],
    ['sw-frontier', 'Closed Frontier Reference'],
  ]) {
    const item = node('span', 'aa-legend-item')
    item.append(node('span', `aa-swatch ${cls}`), label)
    legend.append(item)
  }

  host.replaceChildren(legend, grid)
}

export function mountMultiModelStudio(host, alexBench, state) {
  if (!host) return
  const model = buildAaVisualBenchmarksModel(alexBench)
  if (!model) {
    host.replaceChildren()
    return
  }
  if (!state.aaMetricTab) state.aaMetricTab = 'aa_v502'
  if (!state.aaScope) state.aaScope = 'all'
  if (state.aaSelectedIdx == null) state.aaSelectedIdx = 0

  const rerender = () => {
    const scopeFilter = entry => {
      if (state.aaScope === 'open') return Boolean(entry.open_weights)
      if (state.aaScope === 'local') {
        return entry.group === 'alex' || entry.group === 'alex_prev' || entry.group === 'vanilla'
          || entry.group === 'expert' || entry.source === 'alexandria_verified'
          || entry.is_alex || entry.is_vanilla_base || entry.short_name?.includes('Inkling')
      }
      return true
    }

    const tabs = node('div', 'choices aa-metric-tabs')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Select multi-model benchmark chart')
    for (const [id, label] of [
      ['aa_v502', 'Intelligence v5.0.2'],
      ['ifbench', 'IFBench 300'],
      ['gpqa_diamond', 'GPQA-Diamond'],
      ['aime_2025', 'AIME 2025'],
      ['omniscience', 'AA-Omniscience'],
      ['cost_task', 'Cost / Task ($)'],
      ['time_task', 'Time / Task (min)'],
      ['out_tokens', 'Output Tokens (k)'],
    ]) {
      tabs.append(makeTab(label, id, state.aaMetricTab === id, () => {
        state.aaMetricTab = id
        state.aaSelectedIdx = 0
        rerender()
      }))
    }

    const scopes = node('div', 'choices aa-scope-tabs')
    scopes.setAttribute('role', 'group')
    scopes.setAttribute('aria-label', 'Filter models shown')
    for (const [id, label] of [
      ['all', 'All Models'],
      ['open', 'Open Weights Only'],
      ['local', 'Alex vs. Vanilla Qwen4 & Local'],
    ]) {
      scopes.append(makeTab(label, id, state.aaScope === id, () => {
        state.aaScope = id
        state.aaSelectedIdx = 0
        rerender()
      }))
    }

    const controls = node('div', 'aa-studio-controls')
    controls.append(tabs, scopes)

    let title = ''
    let subtitle = ''
    let items = []
    let maxVal = 100
    let fmt = (v, axis) => axis ? `${number(v, 0)}` : `${number(v, 1, 1)}`
    let stacked = false
    let stackLegend = null

    if (state.aaMetricTab === 'aa_v502') {
      title = 'Artificial Analysis Intelligence Index v5.0.2 (Zero-Max)'
      subtitle = AA_SELF_EVAL_DISCLOSURE
      const rows = model.landscape.filter(m => Number.isFinite(m.aa_v502) && scopeFilter(m))
      items = rows.map(m => ({
        label: m.short_name,
        value: m.aa_v502,
        displayValue: number(m.aa_v502, m.is_alex || m.is_vanilla_base ? 2 : 1),
        group: m.color_group,
        meta: `${m.name} · ${m.creator} · ${m.open_weights ? 'Open weights' : 'Closed API'} · AA v5.0.2 = ${number(m.aa_v502, 2, 2)}${m.blended_usd_per_1m != null ? ` · $${number(m.blended_usd_per_1m, m.blended_usd_per_1m < 0.1 ? 4 : 2)}/1M` : ''} · ${m.is_alex ? `${DIRECT_GPU_COST_LABEL}. ${AA_SELF_EVAL_DISCLOSURE}` : m.note}`,
      }))
      maxVal = 70
      fmt = (v, axis) => axis ? `${number(v, 0)}` : `${number(v, 1)}`
    } else if (state.aaMetricTab === 'ifbench' || state.aaMetricTab === 'gpqa_diamond' || state.aaMetricTab === 'aime_2025') {
      const ev = model.evals[state.aaMetricTab]
      title = ev?.title ?? state.aaMetricTab
      subtitle = ev?.subtitle ?? ''
      const rows = (ev?.entries ?? []).filter(scopeFilter)
      items = rows.map(e => ({
        label: e.label,
        value: e.score,
        displayValue: `${number(e.score, 1, 1)}%`,
        group: e.group,
        meta: `${e.label} (${e.creator}) · ${number(e.score, 1, 1)}% · ${e.source === 'alexandria_verified' ? 'Alexandria Locally Verified' : (e.source === 'creator_card' ? 'Official Creator Model Card' : 'External Artificial Analysis')}`,
      }))
      maxVal = 100
      fmt = (v, axis) => axis ? `${number(v, 0)}%` : `${number(v, 1, 1)}%`
    } else if (state.aaMetricTab === 'omniscience') {
      title = 'AA-Omniscience v1.1 Accuracy (10% of AA v5.0.2)'
      subtitle = 'Direct live comparison: model: alex (19.7% acc · 78.8% non-hallucination, 300/300) vs. Vanilla Qwen4-35B (18.9% · 79.6%) and AA v5.0.2 models · Higher is better'
      const rows = model.landscape
        .filter(m => Number.isFinite(m.omni_acc_pct) && scopeFilter(m))
        .sort((a, b) => b.omni_acc_pct - a.omni_acc_pct)
      items = rows.map(m => ({
        label: m.short_name,
        value: m.omni_acc_pct,
        displayValue: `${number(m.omni_acc_pct, 1, 1)}%`,
        group: m.color_group,
        meta: `${m.name} (${m.creator}) · Accuracy ${number(m.omni_acc_pct, 1, 1)}% · Non-Hallucination ${number(m.omni_non_halluc_pct, 1, 1)}% · ${m.is_alex ? 'Alexandria Self-Evaluated (300 Qs)' : 'Official AA v5.0.2'}`,
      }))
      maxVal = 80
      fmt = (v, axis) => axis ? `${number(v, 0)}%` : `${number(v, 1, 1)}%`
    } else if (state.aaMetricTab === 'cost_task') {
      title = 'Cost per Intelligence Index Task (USD · Stacked Breakdown)'
      subtitle = 'Weighted average USD per AA v5.0.2 task segmented by Answer, Reasoning, Cache Write, Cache Read, and Input · Lower is better'
      stacked = true
      stackLegend = [
        ['seg-answer', 'Answer'],
        ['seg-reasoning', 'Reasoning'],
        ['seg-cache_write', 'Cache Write'],
        ['seg-cache_read', 'Cache Hit'],
        ['seg-input', 'Input'],
      ]
      const rows = model.landscape
        .filter(m => !m.is_alex && Number.isFinite(m.cost_per_task_usd) && m.cost_per_task_usd > 0 && scopeFilter(m))
        .sort((a, b) => a.cost_per_task_usd - b.cost_per_task_usd)
      items = rows.map(m => {
        const b = m.cost_breakdown_usd ?? {}
        return {
          label: m.short_name,
          value: m.cost_per_task_usd,
          displayValue: `$${number(m.cost_per_task_usd, 2, 2)}`,
          group: m.color_group,
          segments: [
            { key: 'input', value: b.input ?? 0 },
            { key: 'cache_read', value: b.cache_read ?? 0, inlineLabel: (b.cache_read ?? 0) >= 1.5 ? `$${number(b.cache_read, 2, 2)}` : '' },
            { key: 'cache_write', value: b.cache_write ?? 0 },
            { key: 'reasoning', value: b.reasoning ?? 0, inlineLabel: (b.reasoning ?? 0) >= 1.5 ? `$${number(b.reasoning, 2, 2)}` : '' },
            { key: 'answer', value: b.answer ?? 0 },
          ],
          meta: `${m.name} (${m.creator}) · Total $${number(m.cost_per_task_usd, 2, 2)}/task (Reasoning $${number(b.reasoning ?? 0, 2, 2)}, Answer $${number(b.answer ?? 0, 2, 2)}, Cache Hit $${number(b.cache_read ?? 0, 2, 2)}, Cache Write $${number(b.cache_write ?? 0, 2, 2)}) · AA v5.0.2 = ${number(m.aa_v502, 1, 1)}`,
        }
      })
      maxVal = niceMax(Math.max(...items.map(i => i.value), 1), 1)
      fmt = (v, axis) => axis ? `$${number(v, 0)}` : `$${number(v, 2, 2)}`
    } else if (state.aaMetricTab === 'time_task') {
      title = 'Time per Intelligence Index Task (Minutes)'
      subtitle = 'End-to-end output minutes per AA v5.0.2 task (lower is faster) · Qwen4-35B-A3B: 27.3 min comparison / 22.3 min model summary (2026-12-11)'
      const rows = model.landscape
        .filter(m => !m.is_alex && Number.isFinite(m.time_per_task_min) && m.time_per_task_min > 0 && scopeFilter(m))
        .sort((a, b) => a.time_per_task_min - b.time_per_task_min)
      items = rows.map(m => ({
        label: m.short_name,
        value: m.time_per_task_min,
        displayValue: `${number(m.time_per_task_min, 1, 1)}m`,
        group: m.color_group,
        meta: `${m.name} (${m.creator}) · ${number(m.time_per_task_min, 1, 1)} min/task · AA v5.0.2 = ${number(m.aa_v502, 1, 1)}${m.output_tokens_k ? ` · ${number(m.output_tokens_k.total, 0)}k output tokens` : ''}`,
      }))
      maxVal = niceMax(Math.max(...items.map(i => i.value), 10), 10)
      fmt = (v, axis) => axis ? `${number(v, 0)}m` : `${number(v, 1, 1)}m`
    } else {
      title = 'Output Tokens per Task (Reasoning vs. Answer)'
      subtitle = 'Weighted average output tokens per AA v5.0.2 task · Shows why Vanilla Qwen4-35B burns 205k tokens (160k reasoning + 45k answer)'
      stacked = true
      stackLegend = [
        ['seg-reasoning', 'Reasoning Tokens'],
        ['seg-answer', 'Answer Tokens'],
      ]
      const rows = model.landscape
        .filter(m => m.output_tokens_k && Number.isFinite(m.output_tokens_k.total) && scopeFilter(m))
        .sort((a, b) => a.output_tokens_k.total - b.output_tokens_k.total)
      items = rows.map(m => {
        const tk = m.output_tokens_k
        return {
          label: m.short_name,
          value: tk.total,
          displayValue: `${number(tk.total, 0)}k`,
          group: m.color_group,
          segments: [
            { key: 'reasoning', value: tk.reasoning, inlineLabel: tk.reasoning >= 35 ? `${number(tk.reasoning, 0)}k` : '' },
            { key: 'answer', value: tk.answer, inlineLabel: tk.answer >= 30 ? `${number(tk.answer, 0)}k` : '' },
          ],
          meta: `${m.name} (${m.creator}) · ${number(tk.total, 0)}k total output tokens (${number(tk.reasoning, 0)}k reasoning + ${number(tk.answer, 0)}k answer) · AA v5.0.2 = ${number(m.aa_v502, 1, 1)}`,
        }
      })
      maxVal = niceMax(Math.max(...items.map(i => i.value), 50), 50)
      fmt = (v, axis) => axis ? `${number(v, 0)}k` : `${number(v, 0)}k`
    }

    if (state.aaSelectedIdx >= items.length) state.aaSelectedIdx = 0

    const card = node('div', 'silicon-card aa-studio-card')
    const head = node('div', 'aa-card-head')
    head.append(
      node('h3', 'aa-card-title', title),
      node('span', 'quant-chip', `${items.length} models`),
    )
    const sub = node('p', 'evo-suite-meta', subtitle)
    card.append(head, sub)

    if (stackLegend) {
      const sl = node('div', 'aa-legend-strip aa-stack-legend')
      for (const [cls, lbl] of stackLegend) {
        const it = node('span', 'aa-legend-item')
        it.append(node('span', `aa-swatch ${cls}`), lbl)
        sl.append(it)
      }
      card.append(sl)
    }

    const scroll = node('div', 'aa-chart-scroll')
    if (items.length) {
      scroll.append(renderVerticalColumnsSvg({
        items,
        maxValue: maxVal,
        formatVal: fmt,
        height: 316,
        minSlotWidth: items.length <= 8 ? 82 : (items.length >= 18 ? 46 : 52),
        ariaLabel: `${title} multi-model column chart`,
        selectedIdx: state.aaSelectedIdx,
        stackedSegments: stacked,
        onSelect: (idx, restoreFocus) => {
          state.aaSelectedIdx = idx
          rerender()
          if (restoreFocus) host.querySelector(`[data-aa-idx="${idx}"]`)?.focus()
        },
      }))
    } else {
      scroll.append(node('p', 'evo-suite-meta', 'No models in this filter carry this official AA metric yet — switch to All Models or Open Weights Only.'))
    }
    card.append(scroll)

    if (items[state.aaSelectedIdx]) {
      const sel = items[state.aaSelectedIdx]
      const readout = node('div', 'evo-readout aa-readout')
      readout.append(
        node('strong', '', `${sel.label} · ${sel.displayValue}`),
        node('span', 'evo-readout-note', sel.meta),
      )
      card.append(readout)
    }

    host.replaceChildren(controls, card)
  }

  rerender()
}

export function mountAaParetoStudio(host, alexBench, state) {
  if (!host) return
  const model = buildAaVisualBenchmarksModel(alexBench)
  if (!model) {
    host.replaceChildren()
    return
  }
  if (!state.aaParetoMode) state.aaParetoMode = 'price'
  if (state.aaParetoSel == null) state.aaParetoSel = 0

  const rerender = () => {
    const tabs = node('div', 'choices aa-metric-tabs')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Select Pareto scatter view')
    for (const [id, label] of [
      ['price', 'Intelligence vs. Price ($/1M · Log)'],
      ['time', 'Intelligence vs. Time / Task (min)'],
      ['energy', 'Open AA-Mirror vs. Energy (Wh/1M)'],
    ]) {
      tabs.append(makeTab(label, id, state.aaParetoMode === id, () => {
        state.aaParetoMode = id
        state.aaParetoSel = 0
        rerender()
      }))
    }

    let pts = []
    let xLabel = ''
    let yLabel = ''
    let useLogX = false
    let yMin = 0
    let yMax = 70
    let xFmt = v => `${number(v, 1)}`
    let yFmt = v => `${number(v, 1)}`

    if (state.aaParetoMode === 'price') {
      xLabel = '3:1 blended rate per 1M tokens (USD, log scale)'
      yLabel = 'AA Intelligence Index v5.0.2'
      useLogX = true
      yMin = 10
      yMax = 68
      xFmt = v => `$${number(v, v < 0.1 ? 4 : (v < 1 ? 2 : 1))}`
      pts = model.landscape
        .filter(m => Number.isFinite(m.aa_v502) && Number.isFinite(m.blended_usd_per_1m) && m.blended_usd_per_1m > 0)
        .map(m => ({
          label: m.is_alex ? 'Alex estimate' : m.short_name,
          estimate: m.is_alex,
          x: m.blended_usd_per_1m,
          y: m.aa_v502,
          group: m.color_group,
          meta: `${m.name} (${m.creator}) · AA v5.0.2 = ${number(m.aa_v502, 2, 2)} · $${number(m.blended_usd_per_1m, m.blended_usd_per_1m < 0.1 ? 4 : 2)}/1M · ${m.is_alex ? `${DIRECT_GPU_COST_LABEL}. ${AA_SELF_EVAL_DISCLOSURE}` : m.note}`,
        }))
    } else if (state.aaParetoMode === 'time') {
      xLabel = 'Time per Intelligence Index Task (Minutes · Lower is faster)'
      yLabel = 'AA Intelligence Index v5.0.2'
      yMin = 10
      yMax = 68
      xFmt = v => `${number(v, 1)}m`
      pts = model.landscape
        .filter(m => !m.is_alex && Number.isFinite(m.aa_v502) && Number.isFinite(m.time_per_task_min) && m.time_per_task_min > 0)
        .map(m => ({
          label: m.short_name,
          x: m.time_per_task_min,
          y: m.aa_v502,
          group: m.color_group,
          meta: `${m.name} (${m.creator}) · AA v5.0.2 = ${number(m.aa_v502, 1, 1)} · ${number(m.time_per_task_min, 1, 1)} min/task${m.cost_per_task_usd != null ? ` · $${number(m.cost_per_task_usd, 2, 2)}/task` : ''}`,
        }))
    } else {
      xLabel = 'Measured Energy per 1M Output Tokens (Wh/1M · Log Scale · Lower is greener)'
      yLabel = 'Open AA-Mirror Intelligence (%)'
      useLogX = true
      yMin = 60
      yMax = 95
      xFmt = v => `${number(v, v >= 100 ? 0 : 1)} Wh`
      yFmt = v => `${number(v, 1, 1)}%`
      pts = [
        { label: 'alex v2 (batched)', x: 14.45, y: 86.9, group: 'alex', meta: 'model: alex Power-Trio v2 (peak NVFP4 batch floor 14.5 Wh/1M) · 86.9% 3-suite Open AA-Mirror Mean' },
        { label: 'alex v2 (matched)', x: 34.2, y: 86.9, group: 'alex', meta: 'model: alex Power-Trio v2 (matched Pure BF16 KV 34.2 Wh/1M) · 86.9% 3-suite Open AA-Mirror Mean (+17.7 pp vs GLM-5.3 at 17.3x less Wh/1M)' },
        { label: 'alex v1', x: 34.2, y: 84.1, group: 'alex_prev', meta: 'model: alex Power-Trio v1 (34.2 Wh/1M) · 84.1% 3-suite Open AA-Mirror Mean' },
        { label: 'Vanilla Qwen4-35B', x: 34.2, y: 74.9, group: 'vanilla', meta: 'Vanilla Qwen4-35B solo base (34.2 Wh/1M) · 74.9% 3-suite Open AA-Mirror Mean (AIME 93.3%, GPQA 86.4% 198/198 base, IFBench 45.0% FP8)' },
        { label: 'Flint-v1.1 (Solo)', x: 75.1, y: 81.2, group: 'expert', meta: 'Flint-v1.1-NVFP4 solo specialist (75.1 Wh/1M, 783 tok/s agg) · 81.2% 3-suite Open AA-Mirror Mean' },
        { label: 'GLM-5.3 320B', x: 590.0, y: 69.2, group: 'open', meta: 'GLM-5.3-Flash 320.8B MIT (4-GPU 590 Wh/1M, $4.59/1M) · 69.2% 3-suite Open AA-Mirror Mean' },
      ]
    }

    if (state.aaParetoSel >= pts.length) state.aaParetoSel = 0
    const front = computeParetoPoints(pts.filter(point => !point.estimate), true)

    const width = 760
    const height = 340
    const pad = { top: 24, right: 28, bottom: 50, left: 56 }
    const plotW = width - pad.left - pad.right
    const plotH = height - pad.top - pad.bottom

    const xs = pts.map(p => p.x)
    const minXRaw = Math.min(...xs)
    const maxXRaw = Math.max(...xs)
    const minX = useLogX ? minXRaw * 0.72 : 0
    const maxX = useLogX ? maxXRaw * 1.4 : maxXRaw * 1.12
    const xAt = v => {
      if (useLogX) {
        const lv = Math.log10(Math.max(1e-4, v))
        const l0 = Math.log10(Math.max(1e-4, minX))
        const l1 = Math.log10(Math.max(1e-4, maxX))
        return pad.left + ((lv - l0) / Math.max(0.01, l1 - l0)) * plotW
      }
      return pad.left + ((v - minX) / Math.max(0.01, maxX - minX)) * plotW
    }
    const yAt = v => pad.top + plotH - ((v - yMin) / Math.max(1, yMax - yMin)) * plotH

    const svg = svgNode('svg', {
      class: 'aa-pareto-svg',
      viewBox: `0 0 ${width} ${height}`,
      role: 'group',
      'aria-label': `${yLabel} vs ${xLabel} Pareto frontier scatter plot`,
    })

    // Shaded top-left "Most attractive quadrant" (AA signature visual!)
    const quadW = plotW * 0.5
    const quadH = plotH * 0.5
    svg.append(svgNode('rect', {
      class: 'aa-attractive-quad',
      x: pad.left,
      y: pad.top,
      width: quadW.toFixed(1),
      height: quadH.toFixed(1),
    }))
    svg.append(svgNode('text', {
      class: 'aa-quad-label',
      x: pad.left + 10,
      y: pad.top + 16,
    }, 'Most attractive quadrant'))

    // Y gridlines
    for (let t = 0; t <= 4; t++) {
      const yv = yMin + ((yMax - yMin) * t) / 4
      const y = yAt(yv)
      svg.append(svgNode('line', { class: 'aa-vbar-grid', x1: pad.left, y1: y.toFixed(1), x2: width - pad.right, y2: y.toFixed(1) }))
      svg.append(svgNode('text', { class: 'aa-vbar-axis', x: pad.left - 8, y: (y + 3.5).toFixed(1), 'text-anchor': 'end' }, yFmt(yv)))
    }

    // X ticks
    const xTicks = useLogX
      ? (state.aaParetoMode === 'price' ? [0.03, 0.1, 0.3, 1, 3, 8] : [15, 35, 75, 200, 600])
      : [0, 10, 20, 30, 40].filter(v => v <= maxX)
    for (const xv of xTicks) {
      if (xv < minX || xv > maxX) continue
      const x = xAt(xv)
      svg.append(svgNode('line', { class: 'aa-vbar-grid', x1: x.toFixed(1), y1: pad.top, x2: x.toFixed(1), y2: pad.top + plotH }))
      svg.append(svgNode('text', { class: 'aa-vbar-axis', x: x.toFixed(1), y: (pad.top + plotH + 16).toFixed(1), 'text-anchor': 'middle' }, xFmt(xv)))
    }
    svg.append(svgNode('text', { class: 'aa-axis-title', x: (pad.left + plotW / 2).toFixed(1), y: (height - 8).toFixed(1), 'text-anchor': 'middle' }, xLabel))

    // Dotted Pareto frontier curve
    if (front.length >= 2) {
      svg.append(svgNode('path', {
        class: 'aa-pareto-line',
        d: front.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xAt(p.x).toFixed(1)} ${yAt(p.y).toFixed(1)}`).join(' '),
      }))
    }

    // Scatter points + smart non-colliding labels for key points
    const placedLabels = []
    for (let idx = 0; idx < pts.length; idx++) {
      const p = pts[idx]
      const cx = xAt(p.x)
      const cy = yAt(p.y)
      const isKey = pts.length <= 8 || p.group === 'alex' || p.group === 'vanilla' || p.group === 'expert' || front.includes(p) || idx === state.aaParetoSel
      const isSelected = idx === state.aaParetoSel
      const g = svgNode('g', {
        class: `aa-scatter-pt ${groupClass(p.group)}${isSelected ? ' is-selected' : ''}`,
        tabindex: '0',
        role: 'button',
        'data-pareto-idx': String(idx),
        'aria-label': `${p.label}: ${yFmt(p.y)} at ${xFmt(p.x)}`,
      })
      if (isSelected || (p.group === 'alex' && !p.estimate)) {
        g.append(svgNode('circle', { class: 'aa-scatter-ring', cx: cx.toFixed(1), cy: cy.toFixed(1), r: 10 }))
      }
      g.append(p.estimate
        ? svgNode('rect', { x: cx - 5, y: cy - 5, width: 10, height: 10, fill: 'var(--surface)', stroke: 'var(--gold-ink)',
          'stroke-width': 2, 'stroke-dasharray': '3 2', transform: `rotate(45 ${cx} ${cy})` })
        : svgNode('circle', { class: 'aa-scatter-dot', cx: cx.toFixed(1), cy: cy.toFixed(1), r: p.group === 'alex' ? 6.5 : 5 }))
      if (isKey) {
        const estW = p.label.length * 6.6 + 8
        const rightSide = (cx + 9 + estW) <= (width - pad.right - 2)
        const lx = rightSide ? cx + 9 : cx - 9
        const x0 = rightSide ? lx : lx - estW
        const x1 = rightSide ? lx + estW : lx
        let ly = cy - 9
        for (const offset of [-9, 15, -23, 28, 3, -36, 40]) {
          const candY = Math.max(pad.top + 12, Math.min(pad.top + plotH - 6, cy + offset))
          const hits = placedLabels.some(prev => x0 < prev.x1 && x1 > prev.x0 && Math.abs(prev.y - candY) < 14)
          if (!hits) {
            ly = candY
            break
          }
        }
        placedLabels.push({ x0, x1, y: ly })
        g.append(svgNode('text', {
          class: `aa-scatter-lbl${p.group === 'alex' ? ' is-alex' : (p.group === 'vanilla' ? ' is-vanilla' : '')}`,
          x: lx.toFixed(1),
          y: ly.toFixed(1),
          'text-anchor': rightSide ? 'start' : 'end',
        }, p.label))
      }
      g.addEventListener('click', () => {
        state.aaParetoSel = idx
        rerender()
      })
      g.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          state.aaParetoSel = idx
          rerender()
          host.querySelector(`[data-pareto-idx="${idx}"]`)?.focus()
        }
      })
      svg.append(g)
    }

    const card = node('div', 'silicon-card aa-studio-card')
    const legend = node('div', 'aa-legend-strip')
    for (const [cls, label] of [
      ['sw-quad', 'Most attractive quadrant'],
      ['sw-pareto', 'Pareto frontier'],
      ['sw-alex', 'model: alex'],
      ['sw-vanilla', 'Vanilla Qwen4-35B'],
      ['sw-open', 'Open Weights'],
      ['sw-frontier', 'Closed Frontier'],
    ]) {
      const it = node('span', 'aa-legend-item')
      it.append(node('span', `aa-swatch ${cls}`), label)
      legend.append(it)
    }
    card.append(legend, svg)
    if (state.aaParetoMode === 'price') card.append(node('p', 'h2h-notes', LUNA_COMPARATOR_FOOTNOTE))

    if (pts[state.aaParetoSel]) {
      const sel = pts[state.aaParetoSel]
      const readout = node('div', 'evo-readout aa-readout')
      readout.append(
        node('strong', '', `${sel.label} · ${yFmt(sel.y)} @ ${xFmt(sel.x)}`),
        node('span', 'evo-readout-note', sel.meta),
      )
      card.append(readout)
    }

    host.replaceChildren(tabs, card)
  }

  rerender()
}

export function mountCodingHarnessesStudio(host, alexBench, state) {
  if (!host) return
  const model = buildAaVisualBenchmarksModel(alexBench)
  const ch = model?.codingHarnesses
  if (!ch || !ch.harnesses.length) {
    host.replaceChildren()
    return
  }
  if (!state.harnessTab) state.harnessTab = 'index'
  if (state.harnessSel == null) state.harnessSel = 0

  const rerender = () => {
    const tabs = node('div', 'choices aa-metric-tabs')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Select coding agent harness view')
    for (const [id, label] of [
      ['index', 'Coding Agent Index'],
      ['tb41', 'Terminal-Bench 4.1'],
      ['tokens', 'Token Usage (Stacked)'],
      ['cost_time', 'Cost & Time'],
      ['turns', 'Turns & Reward Hacking'],
    ]) {
      tabs.append(makeTab(label, id, state.harnessTab === id, () => {
        state.harnessTab = id
        state.harnessSel = 0
        rerender()
      }))
    }

    let title = ''
    let subtitle = ''
    let items = []
    let maxVal = 50
    let fmt = (v, axis) => axis ? `${number(v, 0)}` : `${number(v, 1, 1)}`
    let stacked = false
    let stackLegend = null

    const rows = ch.harnesses
    if (state.harnessTab === 'index') {
      title = `Coding Agent Index by Harness: ${ch.reference_model}`
      subtitle = `${ch.index_formula} · Higher is better`
      const sorted = [...rows].sort((a, b) => b.index_score - a.index_score)
      items = sorted.map(h => ({
        label: h.harness,
        value: h.index_score,
        displayValue: `${number(h.index_score, 1, 1)}${h.has_reasoning_note ? '*' : ''}`,
        group: h.index_score >= 38 ? 'alex' : (h.index_score >= 35 ? 'open' : 'frontier'),
        meta: `${h.harness} (${h.creator}) · Coding Agent Index ${number(h.index_score, 1, 1)} · FrontierCode 2.0 ${number(h.frontiercode_2_0_pct, 1, 1)}% · TB 4.1 ${number(h.terminal_bench_4_1_pct, 1, 1)}% · SWE-Atlas ${number(h.swe_atlas_qna_pct, 1, 1)}% · Cache hit ${number(h.cache_hit_pct, 0)}%`,
      }))
      maxVal = 45
    } else if (state.harnessTab === 'tb41') {
      title = `Terminal-Bench 4.1 by Harness: ${ch.reference_model}`
      subtitle = 'Direct sandbox task completion rate across 14 coding harnesses · Higher is better'
      const sorted = [...rows].sort((a, b) => (b.terminal_bench_4_1_pct ?? 0) - (a.terminal_bench_4_1_pct ?? 0))
      items = sorted.map(h => ({
        label: h.harness,
        value: h.terminal_bench_4_1_pct ?? 0,
        displayValue: `${number(h.terminal_bench_4_1_pct ?? 0, 1, 1)}%`,
        group: (h.terminal_bench_4_1_pct ?? 0) >= 40 ? 'alex' : ((h.terminal_bench_4_1_pct ?? 0) >= 34 ? 'open' : 'frontier'),
        meta: `${h.harness} · TB 4.1 ${number(h.terminal_bench_4_1_pct ?? 0, 1, 1)}% · ${number(h.turns, 0)} avg turns · ${number(h.wall_time_min, 1, 1)} min/task · $${number(h.cost_usd, 2, 2)}/task`,
      }))
      maxVal = 50
      fmt = (v, axis) => axis ? `${number(v, 0)}%` : `${number(v, 1, 1)}%`
    } else if (state.harnessTab === 'tokens') {
      title = `Token Usage per Task by Harness: ${ch.reference_model}`
      subtitle = 'Average Input, Cached Input, and Output tokens (Millions) per task · Prompt cache hit rate governs real serving cost'
      stacked = true
      stackLegend = [
        ['seg-output', 'Output'],
        ['seg-cached', 'Cached Input'],
        ['seg-input', 'Uncached Input'],
      ]
      const sorted = [...rows].sort((a, b) => b.total_tokens_m - a.total_tokens_m)
      items = sorted.map(h => ({
        label: h.harness,
        value: h.total_tokens_m,
        displayValue: `${number(h.total_tokens_m, 0)}M${h.has_reasoning_note ? '*' : ''}`,
        group: 'open',
        segments: [
          { key: 'input', value: h.non_cache_input_m, inlineLabel: h.non_cache_input_m >= 2 ? `${number(h.non_cache_input_m, 0)}M` : '' },
          { key: 'cached', value: h.cached_input_m, inlineLabel: h.cached_input_m >= 6 ? `${number(h.cached_input_m, 0)}M` : '' },
          { key: 'output', value: h.output_tokens_m },
        ],
        meta: `${h.harness} · ${number(h.total_tokens_m, 1, 1)}M total tokens (${number(h.cached_input_m, 1, 1)}M cached, ${number(h.non_cache_input_m, 1, 1)}M uncached input, ${number(h.output_tokens_m, 2, 2)}M output) · ${number(h.cache_hit_pct, 0)}% cache hit rate`,
      }))
      maxVal = 30
      fmt = (v, axis) => axis ? `${number(v, 0)}M` : `${number(v, 0)}M`
    } else if (state.harnessTab === 'cost_time') {
      title = `API Cost per Task by Harness: ${ch.reference_model}`
      subtitle = 'Average USD per task across 14 coding harnesses · Lower is cheaper (wall time shown in selection bar)'
      const sorted = [...rows].sort((a, b) => a.cost_usd - b.cost_usd)
      items = sorted.map(h => ({
        label: h.harness,
        value: h.cost_usd,
        displayValue: `$${number(h.cost_usd, 2, 2)}`,
        group: h.cost_usd <= 0.48 ? 'alex' : (h.cost_usd <= 0.62 ? 'open' : 'vanilla'),
        meta: `${h.harness} · $${number(h.cost_usd, 2, 2)}/task · ${number(h.wall_time_min, 1, 1)} min wall time · Index ${number(h.index_score, 1, 1)} · ${number(h.cache_hit_pct, 0)}% cache hit`,
      }))
      maxVal = 1.0
      fmt = (v, axis) => axis ? `$${number(v, 2, 2)}` : `$${number(v, 2, 2)}`
    } else {
      title = `Agent Turns & Reward-Hacking Audits: ${ch.reference_model}`
      subtitle = 'Average turns per task across 14 coding harnesses · Independent reward-hacking audit flags shown per harness'
      const sorted = [...rows].sort((a, b) => a.turns - b.turns)
      items = sorted.map(h => ({
        label: h.harness,
        value: h.turns,
        displayValue: `${number(h.turns, 0)}`,
        group: h.reward_hacking_flagged <= 1 ? 'alex' : (h.reward_hacking_flagged <= 2 ? 'open' : 'vanilla'),
        meta: `${h.harness} · ${number(h.turns, 1, 1)} avg turns · Reward hacking flagged: ${h.reward_hacking_flagged}/${h.reward_hacking_reviewed} passing attempts audited · Index ${number(h.index_score, 1, 1)}`,
      }))
      maxVal = 300
      fmt = (v, axis) => axis ? `${number(v, 0)}` : `${number(v, 0)}`
    }

    if (state.harnessSel >= items.length) state.harnessSel = 0

    const card = node('div', 'silicon-card aa-studio-card')
    const head = node('div', 'aa-card-head')
    head.append(
      node('h3', 'aa-card-title', title),
      ch.source_url ? link('Artificial Analysis Source ↗', ch.source_url) : node('span', 'quant-chip', '14 harnesses'),
    )
    card.append(head, node('p', 'evo-suite-meta', subtitle))

    if (stackLegend) {
      const sl = node('div', 'aa-legend-strip aa-stack-legend')
      for (const [cls, lbl] of stackLegend) {
        const it = node('span', 'aa-legend-item')
        it.append(node('span', `aa-swatch ${cls}`), lbl)
        sl.append(it)
      }
      card.append(sl)
    }

    const scroll = node('div', 'aa-chart-scroll')
    scroll.append(renderVerticalColumnsSvg({
      items,
      maxValue: maxVal,
      formatVal: fmt,
      height: 306,
      minSlotWidth: 54,
      ariaLabel: `${title} coding agent harness column chart`,
      selectedIdx: state.harnessSel,
      stackedSegments: stacked,
      onSelect: (idx, restoreFocus) => {
        state.harnessSel = idx
        rerender()
        if (restoreFocus) host.querySelector(`[data-aa-idx="${idx}"]`)?.focus()
      },
    }))
    card.append(scroll)

    if (items[state.harnessSel]) {
      const sel = items[state.harnessSel]
      const readout = node('div', 'evo-readout aa-readout')
      readout.append(
        node('strong', '', `${sel.label} · ${sel.displayValue}`),
        node('span', 'evo-readout-note', sel.meta),
      )
      card.append(readout)
    }

    // Live alex 0.5.0 harness banner + AA telegraphic reasoning callout
    const alexBanner = node('div', 'aa-callout aa-callout-alex')
    alexBanner.append(
      badge('alex 0.5.0 · Running 66/66 TB 4.1', 'live'),
      node('span', '', ch.alex_harness_status?.note ?? ''),
    )
    const aaNote = node('div', 'aa-callout aa-callout-warn')
    aaNote.append(
      badge('AA Harness Note', 'proposal'),
      node('span', '', ch.codex_note ?? ''),
    )
    card.append(alexBanner, aaNote)

    host.replaceChildren(tabs, card)
  }

  rerender()
}
