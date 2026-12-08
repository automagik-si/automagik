// Visual-first Alex Evolution & Artificial-Analysis-style Ranked Bar Charts.
// Renders dynamically from intelligence-score/alex-bench.json (`alex_evolution` + `aa_v502_self_eval`)
// so every new distributed Alex update published to the Public Metrics DB updates the climb live.
import { badge, choiceButton, node, number } from './dom.js?v=6b25bdd5'

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgNode(tag, attrs = {}, text = '') {
  const element = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) element.setAttribute(key, String(value))
  }
  if (text) element.textContent = text
  return element
}

function makeTabButton(label, value, active, onClick) {
  const button = choiceButton(label, value)
  button.setAttribute('aria-pressed', active ? 'true' : 'false')
  button.addEventListener('click', onClick)
  return button
}

function clampPct(value, max = 100) {
  if (!Number.isFinite(value) || max <= 0) return 0
  return Math.max(0, Math.min(100, (value / max) * 100))
}

export function formatCompactAxisSub(shortLabel, maxChars = 16) {
  const cleaned = String(shortLabel ?? '').replace(/^U\d+\s*·\s*\+?\s*/, '').trim()
  if (cleaned.length <= maxChars) return cleaned
  const slice = cleaned.slice(0, Math.max(1, maxChars - 1)).replace(/[\s,&·+-]+$/, '')
  return `${slice}…`
}

export function resolveSelectedMilestoneIndex(state, milestoneCount) {
  if (milestoneCount <= 0) return 0
  if (!state.evoUserSelected || !Number.isInteger(state.evoSelected) || state.evoSelected < 0 || state.evoSelected >= milestoneCount) {
    return milestoneCount - 1
  }
  return state.evoSelected
}

export function buildAlexEvolutionModel(alexBench) {
  const evo = alexBench?.alex_evolution
  if (!evo || !Array.isArray(evo.milestones) || !evo.milestones.length) return null
  const milestones = evo.milestones.filter(m => m && typeof m.id === 'string')
  if (!milestones.length) return null
  const base = milestones[0]
  const latest = milestones.at(-1)
  const nextWaves = Array.isArray(evo.next_waves) ? evo.next_waves : []
  const rankings = Array.isArray(evo.alex_rankings) ? evo.alex_rankings : []
  const aaSelfEval = alexBench?.aa_v502_self_eval ?? null

  const ifDelta = Number.isFinite(latest.ifbench_300_strict_pct) && Number.isFinite(base.ifbench_300_strict_pct)
    ? +(latest.ifbench_300_strict_pct - base.ifbench_300_strict_pct).toFixed(2)
    : null
  const aimeDelta = Number.isFinite(latest.aime_2025_pct) && Number.isFinite(base.aime_2025_pct)
    ? +(latest.aime_2025_pct - base.aime_2025_pct).toFixed(2)
    : null
  const energyMultiple = Number.isFinite(base.wh_per_1m_out) && Number.isFinite(latest.wh_per_1m_out) && latest.wh_per_1m_out > 0
    ? +(base.wh_per_1m_out / latest.wh_per_1m_out).toFixed(1)
    : null

  return {
    productModel: evo.product_model ?? 'alex',
    thesis: evo.thesis ?? '',
    updatedAtUtc: evo.updated_at_utc ?? alexBench.updated_at_utc ?? null,
    milestones,
    base,
    latest,
    nextWaves,
    rankings,
    aaSelfEval,
    ifDelta,
    aimeDelta,
    energyMultiple,
  }
}

function kpiCell(label, figure, detail) {
  const box = node('div', 'proof-figure')
  box.append(
    node('dt', '', label),
    node('dd', 'proof-value number', figure),
    node('dd', 'proof-detail', detail),
  )
  return box
}

function renderEvolutionClimbSvg(model, selectedIndex, onSelect) {
  const live = model.milestones
  const pending = model.nextWaves
  const slots = [
    ...live.map((m, idx) => ({ kind: 'live', idx, item: m })),
    ...pending.map(w => ({ kind: 'next', idx: -1, item: w })),
  ]

  const width = 760
  const height = 286
  const pad = { top: 30, right: 56, bottom: 54, left: 66 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom
  const xAt = index => pad.left + 12 + (slots.length <= 1 ? (plotW - 24) / 2 : (index / (slots.length - 1)) * (plotW - 24))
  const yAt = pct => pad.top + plotH - (clampPct(pct, 100) / 100) * plotH
  const compactAxis = slots.length >= 5
  const slotPx = slots.length > 1 ? (plotW - 24) / (slots.length - 1) : plotW
  const maxSubChars = Math.max(9, Math.min(18, Math.floor((slotPx - 14) / 6.8)))

  const svg = svgNode('svg', {
    class: 'silicon-svg evo-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'group',
    'aria-label': 'Alex intelligence climb across distributed updates on Open AA-Mirror benchmarks',
  })

  for (const pct of [0, 25, 50, 75, 100]) {
    const y = yAt(pct)
    svg.append(svgNode('line', { class: 'silicon-grid', x1: pad.left, y1: y, x2: width - pad.right, y2: y }))
    svg.append(svgNode('text', { class: 'silicon-axis-label', x: pad.left - 10, y: y + 4, 'text-anchor': 'end' }, `${pct}%`))
  }

  // Solo Base Qwen4 2-suite mean reference line (label placed below dashed line so U5 77.7% stays clear)
  const baseMean = model.base.open_mirror_mean_2suite_pct
  if (Number.isFinite(baseMean)) {
    const baseY = yAt(baseMean)
    svg.append(svgNode('line', { class: 'silicon-limit-line', x1: pad.left, y1: baseY, x2: width - pad.right, y2: baseY }))
    svg.append(svgNode('text', {
      class: 'silicon-limit-label',
      x: width - pad.right - 2,
      y: baseY + 14,
      'text-anchor': 'end',
    }, `Solo Base · ${number(baseMean, 1, 1)}%`))
  }

  // Shaded area + hero curve for 2-suite Open AA-Mirror Mean
  const meanCoords = live
    .map((m, idx) => Number.isFinite(m.open_mirror_mean_2suite_pct) ? [xAt(idx), yAt(m.open_mirror_mean_2suite_pct), m, idx] : null)
    .filter(Boolean)
  if (meanCoords.length) {
    const areaD = `M ${meanCoords[0][0].toFixed(1)} ${yAt(0).toFixed(1)} `
      + meanCoords.map(([x, y]) => `L ${x.toFixed(1)} ${y.toFixed(1)}`).join(' ')
      + ` L ${meanCoords.at(-1)[0].toFixed(1)} ${yAt(0).toFixed(1)} Z`
    svg.append(svgNode('path', { class: 'silicon-area', d: areaD }))
    svg.append(svgNode('path', {
      class: 'silicon-curve',
      d: meanCoords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`).join(' '),
    }))
  }

  // Secondary curves: AIME 2025 (olive) and IFBench 300 (gold)
  const drawSeries = (key, cls, labelOffset) => {
    const pts = live
      .map((m, idx) => Number.isFinite(m[key]) ? [xAt(idx), yAt(m[key]), m[key], idx] : null)
      .filter(Boolean)
    if (!pts.length) return
    svg.append(svgNode('path', {
      class: cls,
      d: pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`).join(' '),
    }))
    for (const [x, y, val, idx] of pts) {
      svg.append(svgNode('circle', { class: `${cls}-dot`, cx: x.toFixed(1), cy: y.toFixed(1), r: 4 }))
      svg.append(svgNode('text', {
        class: `${cls}-label`,
        x: x.toFixed(1),
        y: (y + labelOffset).toFixed(1),
        'text-anchor': idx === 0 ? 'start' : 'middle',
      }, `${number(val, 1, 1)}%`))
    }
  }
  drawSeries('aime_2025_pct', 'evo-curve-aime', -10)
  drawSeries('ifbench_300_strict_pct', 'evo-curve-ifbench', 17)

  // Dashed trajectory into upcoming waves (honest in-progress markers, zero fake future scores)
  if (meanCoords.length && pending.length) {
    const [lastX, lastY] = meanCoords.at(-1)
    const nextSlots = slots.map((s, i) => ({ s, i })).filter(({ s }) => s.kind === 'next')
    const dashPath = `M ${lastX.toFixed(1)} ${lastY.toFixed(1)} `
      + nextSlots.map(({ i }) => `L ${xAt(i).toFixed(1)} ${lastY.toFixed(1)}`).join(' ')
    svg.append(svgNode('path', { class: 'evo-next-line', d: dashPath }))
    for (const { s, i } of nextSlots) {
      const cx = xAt(i)
      svg.append(svgNode('circle', { class: 'evo-next-dot', cx: cx.toFixed(1), cy: lastY.toFixed(1), r: 6 }))
      svg.append(svgNode('text', {
        class: 'evo-next-label',
        x: cx.toFixed(1),
        y: (lastY - 12).toFixed(1),
        'text-anchor': 'middle',
      }, 'Running'))
      svg.append(svgNode('text', {
        class: 'silicon-stage-label',
        x: cx.toFixed(1),
        y: (height - 22).toFixed(1),
        'text-anchor': 'middle',
      }, s.item.id))
      const subClean = formatCompactAxisSub(s.item.short_label, compactAxis ? maxSubChars : 20)
      svg.append(svgNode('text', {
        class: 'evo-x-sub',
        x: cx.toFixed(1),
        y: (height - 8).toFixed(1),
        'text-anchor': 'middle',
      }, subClean))
    }
  }

  // X-axis labels + clickable dots for live milestones
  const axisGroup = svgNode('g', { class: 'silicon-x-axis', 'aria-hidden': 'true' })
  for (const [x, , m] of meanCoords) {
    axisGroup.append(svgNode('text', {
      class: 'silicon-stage-label',
      x: x.toFixed(1),
      y: (height - 22).toFixed(1),
      'text-anchor': 'middle',
    }, compactAxis ? m.id : m.short_label))
    axisGroup.append(svgNode('text', {
      class: 'silicon-eff-mini',
      x: x.toFixed(1),
      y: (height - 8).toFixed(1),
      'text-anchor': 'middle',
    }, compactAxis
      ? formatCompactAxisSub(m.short_label, maxSubChars)
      : `${m.experts_count} ${m.experts_count === 1 ? 'model' : 'experts'} · ${m.date}`))
  }
  svg.append(axisGroup)

  for (const [x, y, m, idx] of meanCoords) {
    const isLatest = idx === live.length - 1
    const isSelected = idx === selectedIndex
    const g = svgNode('g', {
      class: `silicon-point${isLatest ? ' is-current' : ''}${isSelected ? ' is-selected' : ''}`,
      'data-evo-idx': String(idx),
      tabindex: '0',
      role: 'button',
      'aria-label': `${m.short_label}: ${number(m.open_mirror_mean_2suite_pct, 1, 1)}% Open Mirror mean, ${number(m.ifbench_300_strict_pct, 1, 1)}% IFBench 300, ${number(m.aime_2025_pct, 1, 1)}% AIME 2025`,
    })
    g.append(svgNode('circle', { class: 'silicon-hit', cx: x.toFixed(1), cy: y.toFixed(1), r: 16 }))
    if (isLatest || isSelected) {
      g.append(svgNode('circle', { class: 'silicon-ring', cx: x.toFixed(1), cy: y.toFixed(1), r: 11 }))
    }
    g.append(svgNode('circle', { class: 'silicon-dot', cx: x.toFixed(1), cy: y.toFixed(1), r: isLatest ? 7 : 6 }))
    const tightToAime = Number.isFinite(m.aime_2025_pct)
      && (m.aime_2025_pct - m.open_mirror_mean_2suite_pct) <= 11.5
    const valX = idx === 0 ? x + 6 : (tightToAime && isLatest ? x + 11 : x)
    const valY = tightToAime && isLatest ? y - 8 : (tightToAime ? y + 18 : y - 14)
    const valAnchor = (idx === 0 || (tightToAime && isLatest)) ? 'start' : 'middle'
    g.append(svgNode('text', {
      class: 'silicon-val-label',
      x: valX.toFixed(1),
      y: valY.toFixed(1),
      'text-anchor': valAnchor,
    }, `${number(m.open_mirror_mean_2suite_pct, 1, 1)}%`))
    g.addEventListener('click', () => onSelect(idx, false))
    g.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect(idx, true)
      }
    })
    svg.append(g)
  }

  return svg
}

function renderHorizontalBarRow({ name, tag, scoreText, detail, pct, tone = 'lapis', isPending = false }) {
  const row = node('div', `evo-bar-row is-${tone}${isPending ? ' is-pending' : ''}`)
  const head = node('div', 'evo-bar-head')
  const left = node('div', 'evo-bar-left')
  left.append(node('strong', 'evo-bar-name', name))
  if (tag) left.append(badge(tag, tone === 'alex' ? 'live' : 'proposal'))
  const right = node('div', 'evo-bar-right')
  right.append(node('strong', 'evo-bar-score number', scoreText))
  if (detail) right.append(node('span', 'evo-bar-detail', detail))
  head.append(left, right)

  const bar = svgNode('svg', {
    class: 'evo-bar-svg',
    viewBox: '0 0 600 8',
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  })
  bar.append(svgNode('rect', { class: 'evo-bar-bg', x: 0, y: 0, width: 600, height: 8, rx: 4 }))
  if (pct > 0) {
    bar.append(svgNode('rect', {
      class: `evo-bar-fill fill-${tone}`,
      x: 0,
      y: 0,
      width: +(Math.max(1.5, Math.min(100, pct)) * 6).toFixed(1),
      height: 8,
      rx: 4,
    }))
  }
  row.append(head, bar)
  return row
}

function renderAlexRankingsPanel(model, state, rerender) {
  const wrap = node('div', 'evo-rankings-wrap')
  if (!model.rankings.length) return wrap
  if (!model.rankings.some(r => r.suite_id === state.rankingSuite)) {
    state.rankingSuite = model.rankings[0].suite_id
  }

  const subTabs = node('div', 'choices evo-subtabs')
  for (const suite of model.rankings) {
    subTabs.append(makeTabButton(suite.label, suite.suite_id, suite.suite_id === state.rankingSuite, () => {
      state.rankingSuite = suite.suite_id
      rerender()
    }))
  }
  const active = model.rankings.find(r => r.suite_id === state.rankingSuite) ?? model.rankings[0]
  const meta = node('p', 'evo-suite-meta', `${active.metric_label} · ${active.subtitle}`)
  const bars = node('div', 'evo-bars')
  for (const entry of active.entries ?? []) {
    const scoreText = active.unit === '%'
      ? `${number(entry.score, 1, 1)}%`
      : number(entry.score, 1, 1)
    bars.append(renderHorizontalBarRow({
      name: entry.name,
      tag: entry.tag,
      scoreText,
      detail: entry.detail,
      pct: clampPct(entry.score, active.max_value ?? 100),
      tone: entry.kind === 'alex' ? 'alex' : (entry.kind === 'warning' ? 'warning' : (entry.kind === 'reference' ? 'ref' : 'lapis')),
    }))
  }
  wrap.append(subTabs, meta, bars)
  return wrap
}

function renderAaSelfEvalPanel(model) {
  const wrap = node('div', 'evo-aa-wrap')
  const se = model.aaSelfEval
  if (!se || !Array.isArray(se.components)) return wrap

  const strip = node('div', 'quant-detail-strip')
  const privatePct = Math.max(0, 100 - (se.max_public_runnable_weight_pct ?? 55))
  strip.append(
    badge(`AA v5.0.2 (Self-Evaluated · Unverified): ${number(se.aa_v5_0_2_self_evaluated_unverified, 2, 2)}`, 'proposal'),
    node('span', 'quant-chip', `Base anchor: ${number(se.base_anchor_aa_v5_0_2, 2, 2)}`),
    node('span', 'quant-chip', `Public runnable: ${number(se.measured_public_weight_pct, 0)}% / ${number(se.max_public_runnable_weight_pct, 0)}%`),
    node('span', 'quant-chip', `${number(privatePct, 0)}% private frozen at +0.0`),
  )

  const ordered = [...se.components].sort((a, b) => Number(Boolean(b.public_runnable)) - Number(Boolean(a.public_runnable)))
  const bars = node('div', 'evo-bars')
  for (const comp of ordered) {
    const cand = comp.candidate_pct ?? comp.candidate_score
    const base = comp.base_qwen4_pct ?? comp.base_score
    const hasCand = Number.isFinite(cand)
    const hasBase = Number.isFinite(base)
    const displayScore = hasCand ? cand : (hasBase ? base : 0)
    const scoreText = hasCand
      ? `${number(cand, 1, 1)}%`
      : (hasBase ? `${number(base, 1, 1)}% base` : 'Frozen +0.0')
    const deltaLabel = comp.public_runnable
      ? (hasCand ? `${comp.weighted_delta_pts >= 0 ? '+' : ''}${number(comp.weighted_delta_pts, 2)} pts` : `${number(comp.weight_pct, 0)}% wt · Running`)
      : `${number(comp.weight_pct, 0)}% wt · Private (+0.0)`
    bars.append(renderHorizontalBarRow({
      name: comp.name,
      tag: comp.public_runnable ? 'Public' : 'Private',
      scoreText,
      detail: deltaLabel,
      pct: clampPct(displayScore, 100),
      tone: hasCand ? 'alex' : (comp.public_runnable ? 'lapis' : 'ref'),
      isPending: !hasCand,
    }))
  }

  wrap.append(
    strip,
    bars,
    node('p', 'evo-suite-meta', `4 pillars × 25% = ${se.components.length} exact terms (verified across 30 official AA models). Unmeasured/private terms (${number(privatePct, 0)}% private) stay frozen at +0.0 delta until official AA submission.`),
  )
  return wrap
}

export function mountAlexEvolution(host, alexBench, state) {
  if (!host) return
  const model = buildAlexEvolutionModel(alexBench)
  if (!model) {
    host.replaceChildren()
    return
  }
  if (!state.evoTab) state.evoTab = 'climb'
  if (!state.rankingSuite) state.rankingSuite = model.rankings[0]?.suite_id ?? 'ifbench_300'
  state.evoSelected = resolveSelectedMilestoneIndex(state, model.milestones.length)

  const rerender = () => {
    const { latest, ifDelta, energyMultiple, aaSelfEval } = model

    // 4 crisp KPI figures above the chart (zero prose bloat)
    const kpis = node('dl', 'proof-figures evo-kpis')
    kpis.append(
      kpiCell(
        'IFBench 300',
        `${number(latest.ifbench_300_strict_pct, 1, 1)}%`,
        ifDelta != null ? `${ifDelta >= 0 ? '+' : ''}${number(ifDelta, 1, 1)} pp vs solo base` : 'Strict prompt',
      ),
      kpiCell(
        'AIME 2025',
        `${number(latest.aime_2025_pct, 1, 1)}%`,
        latest.aime_2025_solved ?? '32K Pure BF16 KV',
      ),
      kpiCell(
        'Unslop Clarity',
        number(latest.ifbench_clarity_pct ?? latest.unslop_clarity_pct, 1, 1),
        `Slop ${number(latest.ifbench_slop_v2_score ?? latest.slop_v2_score, 1, 1)} · 0 word lists`,
      ),
      kpiCell(
        'AA v5.0.2',
        number(aaSelfEval?.aa_v5_0_2_self_evaluated_unverified ?? latest.aa_v5_0_2_score, 2, 2),
        aaSelfEval
          ? `Self-eval · ${number(aaSelfEval.measured_public_weight_pct, 0)}%/${number(aaSelfEval.max_public_runnable_weight_pct, 0)}% public`
          : 'Unverified',
      ),
    )

    const tabs = node('div', 'choices evo-tabs')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Select Alex Evolution visual view')
    const aaTabLabel = aaSelfEval
      ? `AA v5.0.2 (${aaSelfEval.components.length} Terms · ${number(aaSelfEval.max_public_runnable_weight_pct, 0)}% Public)`
      : 'AA v5.0.2 (10 Terms · 55% Public)'
    for (const [id, label] of [
      ['climb', 'Intelligence Climb'],
      ['rankings', 'Alex in the Ranking'],
      ['aa502', aaTabLabel],
    ]) {
      tabs.append(makeTabButton(label, id, state.evoTab === id, () => {
        state.evoTab = id
        rerender()
      }))
    }

    const card = node('div', 'silicon-card evo-card')
    if (state.evoTab === 'climb') {
      const legend = node('div', 'evo-legend')
      for (const [cls, label] of [
        ['dot-mean', 'Open Mirror Mean'],
        ['dot-aime', 'AIME 2025'],
        ['dot-ifbench', 'IFBench 300'],
        ['dot-next', 'Next Waves (Running)'],
      ]) {
        const item = node('span', 'evo-legend-item')
        item.append(node('span', `evo-swatch ${cls}`), label)
        legend.append(item)
      }
      card.append(
        legend,
        renderEvolutionClimbSvg(model, state.evoSelected, (idx, restoreFocus) => {
          state.evoUserSelected = true
          state.evoSelected = idx
          rerender()
          if (restoreFocus) host.querySelector(`[data-evo-idx="${idx}"]`)?.focus()
        }),
      )
      const sel = model.milestones[state.evoSelected] ?? latest
      const readout = node('div', 'evo-readout')
      readout.append(
        node('strong', '', `${sel.short_label} (${sel.date})`),
        node('span', 'evo-readout-arch', sel.architecture),
        node('span', 'evo-readout-note', sel.highlight),
      )
      card.append(readout)
    } else if (state.evoTab === 'rankings') {
      card.append(renderAlexRankingsPanel(model, state, rerender))
    } else {
      card.append(renderAaSelfEvalPanel(model))
    }

    host.replaceChildren(kpis, tabs, card)
  }

  rerender()
}
