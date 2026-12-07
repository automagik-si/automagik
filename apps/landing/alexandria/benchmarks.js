import {
  alexBenchPillarSummary, FORBIDDEN_MAX_RE, isVerifiedPillarStatus, loadAlexBench, loadEngineRanking,
  loadGPUEconomics, loadModelCatalog,
} from './catalogs.js?v=71713e62'
import { badge, byId, cell, choiceButton, definition, link, metricList, node, number, usd } from './dom.js?v=71713e62'
import { headToHead, renderHeadToHead } from './headtohead.js?v=71713e62'
import { renderKnowledgeAreas } from './knowledge-areas.js?v=71713e62'
import { mountRefresh } from './refresh.js?v=71713e62'

const SVG_NS = 'http://www.w3.org/2000/svg'

const PILLAR_SHORT_NAMES = {
  realism_mark: 'Realism Mark',
  unfold_bench: 'Unfold Bench',
  artificial_analysis: 'AA',
}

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

const GPU_NAME_MAP = new Map([
  ['cmp-170hx-64gb', '1× NVIDIA CMP 170HX 64GB'],
  ['rtx-5090-32gb', '1× NVIDIA GeForce RTX 5090 32GB'],
  ['rtx-pro-6000-96gb', '1× RTX PRO 6000 Blackwell Server 96GB'],
  ['rtx-pro-6000-maxq-96gb', '1× NVIDIA RTX PRO 6000 Blackwell Max-Q 96GB'],
])

const GPU_ECONOMICS_ALIAS = new Map([
  ['rtx-pro-6000-96gb', 'rtx-pro-6000-maxq-96gb'],
])

export function normalizeGpuName(gpu, recipeId = '') {
  if (typeof gpu === 'string') {
    const trimmed = gpu.trim()
    if (GPU_NAME_MAP.has(trimmed)) return GPU_NAME_MAP.get(trimmed)
    if (trimmed) return trimmed
  }
  const slug = typeof recipeId === 'string' ? recipeId.split('/')[1] : ''
  return GPU_NAME_MAP.get(slug) ?? slug ?? 'Unknown GPU'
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

function shortGpuName(gpu, recipeId = '') {
  const name = normalizeGpuName(gpu, recipeId)
  if (/rtx\s*5090/i.test(name)) return 'RTX 5090'
  if (/rtx\s*pro\s*6000/i.test(name)) return 'RTX PRO 6000'
  if (/cmp\s*170hx/i.test(name)) return 'CMP 170HX'
  return name
}

function compactGpuName(gpu, recipeId = '') {
  const name = normalizeGpuName(gpu, recipeId)
  const count = name.match(/^(\d+×)\s*/)?.[1]
  const short = shortGpuName(gpu, recipeId)
  return count && !short.startsWith(count) ? `${count} ${short}` : short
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

function referenceGpuShortTitle(gpu, recipeId = '') {
  const name = normalizeGpuName(gpu, recipeId)
  return name.replace(/\bNVIDIA\s+GeForce\s+/i, '')
}

function formatPriceUsd(value) {
  if (!Number.isFinite(value)) return '—'
  const needsThree = Math.abs(Math.round(value * 100) * 10 - Math.round(value * 1000)) > 0
  return usd(value, needsThree ? 3 : 2)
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

function shortStackLabel(run) {
  const slug = gpuSlugFromRun(run)
  const kv = String(run.kv_quant ?? '').toUpperCase()
  const isXhigh = run.effort === 'xhigh' || String(run.recipe_id ?? '').includes('xhigh')
  if (slug === 'rtx-5090-32gb') return `5090 Ref · ${kv}`
  if (slug === 'rtx-pro-6000-96gb') return `PRO 6000 · ${kv}`
  if (slug === 'cmp-170hx-64gb') {
    if (run.engine === 'SGLang') return isXhigh ? 'CMP · NVFP4 xhigh' : 'CMP · NVFP4'
    return `CMP · ${kv}`
  }
  return `${run.engine} · ${kv}`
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
      const gpuLabel = arm.gpu_ref ? shortGpuName(arm.gpu_ref) : ''
      groups.set(key, {
        key,
        quant: arm.quant,
        kv_quant: arm.kv_quant,
        gpu_ref: arm.gpu_ref ?? null,
        is5090: /5090/i.test(String(arm.gpu_ref ?? '')),
        label: gpuLabel
          ? `${quantDisplayLabel(arm.quant, arm.kv_quant)} · ${gpuLabel}`
          : quantDisplayLabel(arm.quant, arm.kv_quant),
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

function svgNode(tag, attrs = {}, textContent) {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) el.setAttribute(name, String(value))
  }
  if (textContent !== undefined) el.textContent = String(textContent)
  return el
}

function formatList(items) {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} & ${items.at(-1)}`
}

function updatePillarStatus(elementId, pillarKey, status) {
  const el = byId(elementId)
  if (!el) return
  const [label, tone] = PILLAR_STATUS_BADGES[pillarKey]?.[status]
    ?? [status.replaceAll('_', ' '), isVerifiedPillarStatus(status) ? 'live' : 'proposal']
  el.textContent = label
  el.className = `badge ${tone}`
}

function rowHeading(value, detail) {
  const heading = node('th', '', value)
  heading.scope = 'row'
  if (detail) heading.append(node('small', '', detail))
  return heading
}

function hardwareRow(card) {
  const receipt = card.live_receipt
  const row = node('tr')
  const verdict = cell()
  const passed = receipt.verdict === 'PASS'
  const label = receipt.verdict === 'REJECT' ? 'REJECT — tuning' : receipt.verdict
  verdict.append(badge(label, passed ? 'live' : 'proposal'))
  row.append(
    rowHeading(card.model_id),
    verdict,
    cell(`${receipt.prompts_passed}/${receipt.prompts_total}`, '', true),
    cell(`${number(receipt.median_decode_tps, 2)} tok/s`, '', true),
    cell(`${number(receipt.p95_ttft_ms, 2)} ms`, '', true),
  )
  return row
}

function renderScoreboard(alexBench, ranking) {
  const lead = alexBench.models[0]
  const refPolicy = alexBench.reference_benchmark_policy
  const realismPillar = alexBench.pillars.realism_mark
  const unfoldPillar = alexBench.pillars.unfold_bench
  const aaPillar = alexBench.pillars.artificial_analysis
  const rm = lead.pillars.realism_mark
  const ub = lead.pillars.unfold_bench
  const aa = lead.pillars.artificial_analysis
  const allRuns = [...ranking.ranked_full_runs, ...ranking.in_progress_partial_runs]
  const judgeLabel = formatJudgeName(ranking.clean_baseline_policy.canonical_judge)

  const subtitle = byId('bench-fleet-subtitle')
  if (subtitle) {
    const fleet = [...new Set(allRuns.map(run => shortGpuName(run.gpu, run.recipe_id)))]
    subtitle.textContent = `Reference benchmark GPU: ${refPolicy.reference_gpu_name}`
      + (refPolicy.heterogeneous_production_fleet && fleet.length
        ? ` · Heterogeneous production fleet (${fleet.join(' · ')})`
        : '')
  }

  const judgeSublabel = byId('realism-judge-sublabel')
  if (judgeSublabel) judgeSublabel.textContent = `Clean Full-Think · ${judgeLabel}`

  const paretoSubtitle = byId('pareto-subtitle')
  if (paretoSubtitle) {
    paretoSubtitle.textContent = `Explore live clean Full-Think Wave 3 stacks scored by`
      + ` ${judgeLabel}. Compare effective throughput, real-time WebGL FPS, and hourly`
      + ' cloud rent against craft quality.'
  }

  updatePillarStatus('realism-pillar-status', 'realism_mark', rm.status ?? realismPillar.status)
  updatePillarStatus('unfold-pillar-status', 'unfold_bench', ub.status ?? unfoldPillar.status)
  updatePillarStatus('aa-pillar-status', 'artificial_analysis', aa.status ?? aaPillar.status)

  const realismCard = byId('pillar-card-realism')
  if (realismCard) realismCard.classList.toggle('score-card-verified', rm.status === 'live_verified')

  const isPartialWave3 = ranking.full_runs_count === 0 && (rm.stacks?.length ?? 0) === 0
  const scorePool = (isPartialWave3
    ? [
      ...ranking.in_progress_partial_runs.map(run => run.avg_judge_score),
      ...rm.in_progress_stacks.map(stack => stack.judge_rubric_0_100),
      rm.in_progress_best_judge_rubric_0_100,
    ]
    : [
      ...ranking.ranked_full_runs.map(run => run.avg_judge_score),
      ...rm.stacks.map(stack => stack.judge_rubric_0_100),
      rm.best_judge_rubric_0_100,
    ]).filter(Number.isFinite)
  const topJudge = scorePool.length ? Math.max(...scorePool) : null
  const peakRun = allRuns.reduce((best, run) => (
    (run.peak_scene_judge_score ?? -1) > (best?.peak_scene_judge_score ?? -1) ? run : best
  ), null)
  const peakScene = peakRun?.peak_scene_judge_score ?? rm.in_progress_peak_scene_0_100 ?? null
  const peakGpu = peakRun ? shortGpuName(peakRun.gpu, peakRun.recipe_id) : ''
  const liveRef5090 = rm.reference_5090_stack
  const ref5090 = liveRef5090 ?? rm.in_progress_reference_5090_stack
  const activeArms = ranking.full_runs_count + ranking.partial_runs_count

  const banner = byId('composite-banner')
  if (banner) {
    const isComplete = lead.pillars_complete === '3/3' && lead.alex_bench_mean_100 != null
    const scoreCell = node('div', `composite-cell composite-cell-score${isComplete ? ' is-complete' : ''}`)
    const scoreTop = node('div', 'composite-cell-top')
    scoreTop.append(
      node('span', 'composite-label', 'Alex-Bench Composite'),
      badge(isComplete ? '3/3 Pillars Live Verified' : 'Composite pending', isComplete ? 'live' : 'proposal'),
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
      scoreReadout.append(
        node('span', 'composite-pending-text', `${lead.pillars_complete} pillars verified · awaiting clean 5/5 Realism Mark`),
      )
    }
    scoreCell.append(scoreTop, scoreReadout)

    const cells = [scoreCell]
    if (ref5090) {
      const refCell = node('div', `composite-cell composite-cell-ref${liveRef5090 ? ' is-live-ref' : ''}`)
      const refTitle = liveRef5090
        ? `#${liveRef5090.rank ?? 1} Public Reference: ${referenceGpuShortTitle(liveRef5090.gpu, liveRef5090.recipe_id)}`
        : `Public Reference: ${referenceGpuShortTitle(ref5090.gpu, ref5090.recipe_id)}`
      const refTop = node('div', 'composite-cell-top')
      refTop.append(
        node('span', 'composite-label', refTitle),
        badge(
          liveRef5090
            ? `${liveRef5090.scenes_passed}/${liveRef5090.scenes_total} pass`
            : `${ref5090.scenes_passed}/${ref5090.scenes_total} in progress`,
          liveRef5090 ? 'live' : 'proposal',
        ),
      )
      const refBits = [
        `${ref5090.scenes_passed}/${ref5090.scenes_total} pass`,
        `${number(ref5090.judge_rubric_0_100, 2, 1)} Neon Judge`,
      ]
      if (Number.isFinite(ref5090.composite_score)) {
        refBits.push(`${number(ref5090.composite_score, 0)} score`)
      }
      if (Number.isFinite(ref5090.effective_tok_per_s)) {
        refBits.push(`${number(ref5090.effective_tok_per_s, 1, 1)} tok/s`)
      }
      refCell.append(refTop, node('p', 'composite-ref-meta', refBits.join(' · ')))
      cells.push(refCell)
    }
    banner.replaceChildren(...cells)
  }

  const realismHero = byId('realism-hero-score')
  if (realismHero) {
    const parts = []
    if (isPartialWave3) parts.push(node('span', 'score-unit', 'up to '))
    parts.push(
      node('strong', 'score-num', number(topJudge, 2, 1)),
      node('span', 'score-unit', ' / 100 avg'),
    )
    realismHero.replaceChildren(...parts)
  }
  const realismMeta = byId('realism-hero-meta')
  if (realismMeta) {
    const bits = []
    if (liveRef5090) {
      const refName = referenceGpuShortTitle(liveRef5090.gpu, liveRef5090.recipe_id)
      bits.push(`#${liveRef5090.rank ?? 1} ${refName} (${liveRef5090.scenes_passed}/${liveRef5090.scenes_total} pass · ${number(liveRef5090.composite_score, 0)} score · ${number(liveRef5090.effective_tok_per_s, 1, 1)} tok/s)`)
    } else if (ref5090) {
      const refGpu = compactGpuName(ref5090.gpu, ref5090.recipe_id)
      const score = number(ref5090.judge_rubric_0_100, 1, 1)
      const tps = number(ref5090.effective_tok_per_s, 1, 1)
      bits.push(`${score} / ${tps} tok/s on ${refGpu}`)
    }
    if (peakScene != null) {
      bits.push(`${number(peakScene, 1, 1)} peak${peakGpu ? ` on ${peakGpu}` : ''}`)
    }
    bits.push(ranking.full_runs_count > 0
      ? `${ranking.full_runs_count} verified 5/5 · ${ranking.partial_runs_count} Wave 3 arms`
      : `${activeArms} live Wave 3 arms`)
    realismMeta.textContent = bits.join(' · ')
  }

  const unfoldHero = byId('unfold-hero-score')
  if (unfoldHero) {
    unfoldHero.replaceChildren(
      node('strong', 'score-num', number(ub.score_0_100, 1, 1)),
      node('span', 'score-unit', ' / 100'),
    )
  }
  const unfoldMeta = byId('unfold-hero-meta')
  if (unfoldMeta) {
    const bestArm = ub.voice_expression.best_arm
    const mem = ub.memory_decide
    unfoldMeta.textContent = `${signed(bestArm?.delta_vs_upstream_top_local, 1)} vs #1 local`
      + ` · ${number(bestArm?.pt_br_pct, 0)}% PT-BR`
      + ` · ${mem.decisions_ok}/${mem.decisions_total} memory_decide`
      + ` · ${ub.cases_completed} cases`
  }

  const receipts = aa.open_aa_mirror.completed_receipts
  const aime = receipts.find(item => /aime/i.test(item.benchmark)) ?? receipts[0]
  const qwen38 = aa.reference_peers.find(peer => /3\.8/i.test(peer.model))
    ?? aa.reference_peers.at(-1)
  const aaHero = byId('aa-hero-score')
  if (aaHero) {
    const parts = [
      node('strong', 'score-num', number(aa.intelligence_index_0_100, 1, 1)),
      node('span', 'score-unit', ' AA Index'),
    ]
    if (aime) {
      parts.push(
        node('span', 'score-sep', ' · '),
        node('strong', 'score-num score-num-secondary', `${number(aime.score_pct, 1, 1)}%`),
        node('span', 'score-unit', ` ${aime.benchmark}`),
      )
    }
    aaHero.replaceChildren(...parts)
  }
  const aaMeta = byId('aa-hero-meta')
  if (aaMeta) {
    const bits = []
    if (qwen38) {
      const diff = aa.intelligence_index_0_100 - qwen38.intelligence_index
      bits.push(`${signed(diff, 1)} vs ${qwen38.model}`)
    }
    if (aime) {
      let summary = aime.solved != null
        ? `${aime.solved}/${aime.total} solved`
        : `${aime.total} items`
      if (aime.gpu_ref) summary += ` on ${compactGpuName(aime.gpu_ref)}`
      if (aime.non_truncated_solved != null && aime.non_truncated_total != null) {
        summary += ` (${aime.non_truncated_solved}/${aime.non_truncated_total} non-truncated)`
      } else if (aime.non_truncated_pct != null) {
        summary += ` (${number(aime.non_truncated_pct, 1, 1)}% non-truncated)`
      }
      bits.push(summary)
    }
    if (receipts.length > 1) {
      bits.push(`${receipts.length} verified mirror receipts`)
    }
    aaMeta.textContent = bits.join(' · ')
  }
}

const PARETO_AXES = Object.freeze([
  {
    id: 'effective_tok_per_s',
    label: 'Effective Speed (tok/s)',
    axisTitle: 'Effective Speed (tok/s) → higher is faster',
    direction: '↗ Higher craft & faster',
    lowerXBetter: false,
    formatTick: value => `${Math.round(value)}`,
    formatValue: value => `${number(value, 1, 1)} tok/s`,
    read: item => item.run.effective_tok_per_s,
  },
  {
    id: 'avg_fps',
    label: 'Real-Time FPS',
    axisTitle: 'Average WebGL Real-Time FPS → higher is smoother',
    direction: '↗ Higher craft & smoother FPS',
    lowerXBetter: false,
    formatTick: value => `${Math.round(value)}`,
    formatValue: value => `${number(value, 1, 1)} FPS`,
    read: item => item.run.avg_fps,
  },
  {
    id: 'rent_usd_per_hr',
    label: 'Cloud Rent ($/hr)',
    axisTitle: 'Measured Cloud GPU Rent ($/hr) ← lower is cheaper',
    direction: '↖ Higher craft & lower $/hr',
    lowerXBetter: true,
    formatTick: value => `$${value.toFixed(2)}`,
    formatValue: value => `${usd(value, 3)}/hr`,
    read: item => item.rentUsdPerHr,
  },
])

const PARETO_QUANT_FILTERS = Object.freeze([
  ['all', 'All Quants'],
  ['iq4-fp16', 'UD-IQ4_XS / FP16 KV'],
  ['iq4-q4', 'UD-IQ4_XS / Q4_0 KV'],
  ['nvfp4-bf16', 'NVFP4 / BF16 KV'],
  ['fp8-bf16', 'FP8 / BF16 KV'],
])

export function niceBounds(values, { minSpan = 10, clampMin = 0, clampMax = Infinity } = {}) {
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const span = Math.max(hi - lo, minSpan)
  const pad = span * 0.16
  return {
    min: Math.max(clampMin, lo - pad),
    max: Math.min(clampMax, hi + pad),
  }
}

function buildTicks(min, max, count = 4) {
  const step = (max - min) / count
  return Array.from({ length: count + 1 }, (_, i) => min + step * i)
}

function mountParetoChart(runs, economics, state, { canonicalJudge, refPolicy } = {}) {
  const xAxisHost = byId('pareto-xaxis')
  const fleetHost = byId('pareto-fleet')
  const quantHost = byId('pareto-quant')
  const chartHost = byId('pareto-chart-host')
  const readoutHost = byId('pareto-readout')
  if (!xAxisHost || !fleetHost || !quantHost || !chartHost || !readoutHost) return

  const refGpuId = refPolicy?.reference_gpu ?? 'rtx-5090-32gb'
  const refShort = compactGpuName(refPolicy?.reference_gpu_name ?? refGpuId)
  const judgeLabel = formatJudgeName(canonicalJudge)
  const fleetFilters = [
    ['all', 'All Stacks'],
    ['rtx-5090', `${refShort} Reference`],
    ['production', 'Production Fleet'],
  ]

  const items = runs.map(run => ({
    run,
    id: run.recipe_id,
    gpuName: normalizeGpuName(run.gpu, run.recipe_id),
    shortLabel: shortStackLabel(run),
    quantKey: quantGroupKey(run.weights_quant, run.kv_quant),
    quantLabel: quantDisplayLabel(run.weights_quant, run.kv_quant),
    is5090: isReference5090Run(run, refGpuId),
    rentUsdPerHr: gpuHourlyRent(run, economics),
  }))

  const xAxisButtons = PARETO_AXES.map(axis => choiceButton(axis.label, axis.id))
  const fleetButtons = fleetFilters.map(([val, label]) => choiceButton(label, val))
  const quantButtons = PARETO_QUANT_FILTERS.map(([val, label]) => choiceButton(label, val))

  xAxisHost.replaceChildren(...xAxisButtons)
  fleetHost.replaceChildren(...fleetButtons)
  quantHost.replaceChildren(...quantButtons)

  function syncPressed() {
    for (const btn of xAxisButtons) btn.setAttribute('aria-pressed', String(btn.value === state.axis))
    for (const btn of fleetButtons) btn.setAttribute('aria-pressed', String(btn.value === state.fleet))
    for (const btn of quantButtons) btn.setAttribute('aria-pressed', String(btn.value === state.quant))
  }

  function renderReadout(selected, frontierIds) {
    if (!selected) {
      readoutHost.replaceChildren(
        node('p', 'pareto-empty-note',
          'No Wave 3 stacks match this GPU and quantization combination yet.'
          + ' Choose All Stacks or All Quants to inspect live runs.'),
      )
      return
    }
    const { run } = selected
    const header = node('div', 'pareto-readout-head')
    const titleWrap = node('div')
    titleWrap.append(
      node('p', 'eyebrow', selected.is5090
        ? `Selected · ${refShort} Reference Stack`
        : 'Selected · Wave 3 Full-Think Stack'),
      node('h3', '', `${selected.gpuName} · ${run.engine}`),
    )
    const tagRow = node('div', 'badges')
    if (selected.is5090) tagRow.append(badge(`${refShort} Reference`, 'ka-role-badge'))
    if (frontierIds.has(selected.id)) tagRow.append(badge('Pareto Frontier', 'live'))
    const sceneTone = run.full_suite ? 'live' : 'proposal'
    tagRow.append(badge(`${run.scenes_passed}/${run.scenes_total} scenes passed`, sceneTone))
    header.append(titleWrap, tagRow)

    const avgCraft = number(run.avg_judge_score, 2)
    const peakCraft = number(run.peak_scene_judge_score, 1, 1)
    const craftScore = `${avgCraft} / ${peakCraft}`
    const speedText = `${number(run.effective_tok_per_s, 1, 1)} tok/s`
    const rentText = selected.rentUsdPerHr != null ? `${usd(selected.rentUsdPerHr, 3)}/hr` : '—'
    const metrics = metricList('pareto-readout-grid', [
      ['Craft avg / peak', craftScore, `${formatJudgeName(run.judge_model)} (0–100)`],
      ['Effective speed', speedText, `${number(run.avg_fps, 1, 1)} avg WebGL FPS`],
      ['Quantization', selected.quantLabel, run.weights_quant],
      ['Cloud rent & recipe', rentText, run.recipe_id],
    ])
    readoutHost.replaceChildren(header, metrics)
  }

  function paint() {
    syncPressed()
    const axis = PARETO_AXES.find(candidate => candidate.id === state.axis) ?? PARETO_AXES[0]
    const filtered = items.filter(item => {
      if (state.fleet === 'rtx-5090' && !item.is5090) return false
      if (state.fleet === 'production' && item.is5090) return false
      if (state.quant !== 'all' && item.quantKey !== state.quant) return false
      return Number.isFinite(axis.read(item)) && Number.isFinite(item.run.avg_judge_score)
    })

    if (!filtered.length) {
      chartHost.replaceChildren(
        node('div', 'pareto-empty', 'No Wave 3 stacks match the active filter combination.'),
      )
      renderReadout(null, new Set())
      return
    }

    const plotted = filtered.map(item => ({
      ...item,
      x: axis.read(item),
      y: item.run.avg_judge_score,
    }))
    const frontier = computeParetoFrontier(plotted, { lowerXBetter: axis.lowerXBetter })
    const frontierIds = new Set(frontier.map(point => point.id))

    if (!plotted.some(point => point.id === state.selectedId)) {
      state.selectedId = plotted[0].id
    }

    const width = 820
    const height = 370
    const pad = { left: 66, right: 34, top: 36, bottom: 56 }
    const plotW = width - pad.left - pad.right
    const plotH = height - pad.top - pad.bottom

    const xBounds = axis.id === 'rent_usd_per_hr'
      ? niceBounds(plotted.map(p => p.x), { minSpan: 0.4, clampMin: 0 })
      : niceBounds(plotted.map(p => p.x), { minSpan: 60, clampMin: 0 })
    const yBounds = niceBounds(plotted.map(p => p.y), { minSpan: 18, clampMin: 0, clampMax: 100 })

    const sx = val => pad.left + ((val - xBounds.min) / (xBounds.max - xBounds.min)) * plotW
    const sy = val => pad.top + plotH - ((val - yBounds.min) / (yBounds.max - yBounds.min)) * plotH

    const svg = svgNode('svg', {
      class: 'pareto-svg',
      viewBox: `0 0 ${width} ${height}`,
      role: 'group',
      'aria-label': `Interactive Pareto chart plotting ${judgeLabel} craft score against`
        + ` ${axis.label} across ${plotted.length} clean Wave 3 stacks.`,
    })

    // Parchment plot surface
    svg.append(svgNode('rect', {
      x: pad.left, y: pad.top, width: plotW, height: plotH, rx: 6,
      class: 'pareto-bg',
    }))

    // Gridlines & ticks
    const yTicks = buildTicks(yBounds.min, yBounds.max, 4)
    for (const tick of yTicks) {
      const py = sy(tick)
      svg.append(
        svgNode('line', { x1: pad.left, y1: py, x2: pad.left + plotW, y2: py, class: 'pareto-gridline' }),
        svgNode('text', { x: pad.left - 10, y: py + 4, 'text-anchor': 'end', class: 'pareto-tick' }, tick.toFixed(0)),
      )
    }

    const xTicks = buildTicks(xBounds.min, xBounds.max, 4)
    for (const tick of xTicks) {
      const px = sx(tick)
      svg.append(
        svgNode('line', { x1: px, y1: pad.top, x2: px, y2: pad.top + plotH, class: 'pareto-gridline' }),
        svgNode('text', { x: px, y: pad.top + plotH + 20, 'text-anchor': 'middle', class: 'pareto-tick' }, axis.formatTick(tick)),
      )
    }

    // Axes lines
    svg.append(
      svgNode('line', { x1: pad.left, y1: pad.top + plotH, x2: pad.left + plotW, y2: pad.top + plotH, class: 'pareto-axis' }),
      svgNode('line', { x1: pad.left, y1: pad.top, x2: pad.left, y2: pad.top + plotH, class: 'pareto-axis' }),
      svgNode('text', { x: pad.left + plotW / 2, y: height - 10, 'text-anchor': 'middle', class: 'pareto-axis-label' }, axis.axisTitle),
      svgNode('text', {
        x: 18, y: pad.top + plotH / 2, 'text-anchor': 'middle',
        transform: `rotate(-90 18 ${pad.top + plotH / 2})`, class: 'pareto-axis-label',
      }, `${judgeLabel} Craft Score (0–100)`),
      svgNode('text', {
        x: axis.lowerXBetter ? pad.left + 12 : pad.left + plotW - 12,
        y: pad.top + 18,
        'text-anchor': axis.lowerXBetter ? 'start' : 'end',
        class: 'pareto-direction',
      }, axis.direction),
    )

    // Pareto frontier curve
    if (frontier.length >= 2) {
      const pts = frontier.map(point => `${sx(point.x).toFixed(1)},${sy(point.y).toFixed(1)}`).join(' ')
      const firstX = sx(frontier[0].x).toFixed(1)
      const lastX = sx(frontier.at(-1).x).toFixed(1)
      const baseY = (pad.top + plotH).toFixed(1)
      svg.append(
        svgNode('polygon', { points: `${firstX},${baseY} ${pts} ${lastX},${baseY}`, class: 'pareto-area' }),
        svgNode('polyline', { points: pts, class: 'pareto-curve' }),
      )
    }

    // Compute collision-free label positions
    const coords = plotted.map(point => {
      const px = sx(point.x)
      const py = sy(point.y)
      const nearRight = px > pad.left + plotW - 150
      const anchor = nearRight ? 'end' : 'start'
      const lx = nearRight ? px - 16 : px + 14
      const ly = nearRight ? py + 24 : py - 8
      return { point, px, py, lx, ly, anchor }
    })

    for (let pass = 0; pass < 6; pass++) {
      for (let i = 0; i < coords.length; i++) {
        for (let j = i + 1; j < coords.length; j++) {
          const a = coords[i]
          const b = coords[j]
          if (Math.abs(a.lx - b.lx) < 150 && Math.abs(a.ly - b.ly) < 22) {
            if (a.ly <= b.ly) {
              a.ly = Math.max(pad.top + 26, a.ly - 12)
              b.ly = Math.min(pad.top + plotH - 12, b.ly + 12)
            } else {
              b.ly = Math.max(pad.top + 26, b.ly - 12)
              a.ly = Math.min(pad.top + plotH - 12, a.ly + 12)
            }
          }
        }
      }
    }

    const pointGroups = []
    for (const item of coords) {
      const { point, px, py, lx, ly, anchor } = item
      const isFrontier = frontierIds.has(point.id)
      const isSelected = point.id === state.selectedId
      const group = svgNode('g', {
        class: `pareto-point${point.is5090 ? ' is-5090' : ''}${isFrontier ? ' is-frontier' : ''}${isSelected ? ' is-selected' : ''}`,
        tabindex: '0',
        role: 'button',
        'data-recipe': point.id,
        'aria-label': `${point.gpuName}, ${point.run.engine}, ${point.quantLabel}: craft ${number(point.y, 2)} of 100, ${axis.formatValue(point.x)}, ${point.run.scenes_passed} of ${point.run.scenes_total} scenes passed.`,
      })

      if (point.is5090) {
        group.append(
          svgNode('circle', { cx: px, cy: py, r: 15, class: 'pareto-halo-5090' }),
          svgNode('circle', { cx: px, cy: py, r: 11, class: 'pareto-halo-5090-inner' }),
        )
      }
      group.append(
        svgNode('circle', { cx: px, cy: py, r: 18, class: 'pareto-hit' }),
        svgNode('circle', { cx: px, cy: py, r: point.is5090 ? 19 : 13, class: 'pareto-selected-ring' }),
        svgNode('circle', {
          cx: px, cy: py, r: point.is5090 ? 7.5 : (isFrontier ? 6.5 : 5.5),
          class: point.is5090 ? 'pareto-dot-5090' : (isFrontier ? 'pareto-dot-optimal' : 'pareto-dot-fleet'),
        }),
        svgNode('text', {
          x: lx, y: ly, 'text-anchor': anchor,
          class: `pareto-point-label${point.is5090 ? ' is-5090' : ''}`,
        }, `${point.shortLabel} (${number(point.y, 1, 1)})`),
      )

      const selectPoint = () => {
        if (state.selectedId === point.id) {
          renderReadout(point, frontierIds)
          return
        }
        state.selectedId = point.id
        for (const other of pointGroups) {
          other.classList.toggle('is-selected', other.getAttribute('data-recipe') === point.id)
        }
        renderReadout(point, frontierIds)
      }
      group.addEventListener('click', selectPoint)
      group.addEventListener('mouseenter', selectPoint)
      group.addEventListener('focus', selectPoint)
      group.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          selectPoint()
        }
      })

      pointGroups.push(group)
      svg.append(group)
    }

    chartHost.replaceChildren(svg)
    const activePoint = plotted.find(point => point.id === state.selectedId) ?? plotted[0]
    renderReadout(activePoint, frontierIds)
  }

  xAxisHost.onclick = event => {
    const btn = event.target.closest('button')
    if (!btn) return
    state.axis = btn.value
    paint()
  }
  fleetHost.onclick = event => {
    const btn = event.target.closest('button')
    if (!btn) return
    state.fleet = btn.value
    paint()
  }
  quantHost.onclick = event => {
    const btn = event.target.closest('button')
    if (!btn) return
    state.quant = btn.value
    paint()
  }

  paint()
}

function mountThinkingComparator(alexBench, state) {
  const filtersHost = byId('thinking-filters')
  const legendHost = byId('thinking-legend')
  const barsHost = byId('thinking-bars')
  const stripHost = byId('unfold-verified-strip')
  const subtitle = byId('comparator-subtitle')
  if (!filtersHost || !legendHost || !barsHost || !stripHost) return

  const lead = alexBench.models[0]
  const unfold = lead.pillars.unfold_bench
  const upstream = alexBench.pillars.unfold_bench.upstream_summary
  const topLocal = upstream.voice_expression_top_local
  const topCloud = upstream.voice_expression_top_cloud
  const pairs = pairUnfoldVoiceArms(unfold.voice_expression.arms)

  if (subtitle) {
    subtitle.textContent = `${unfold.arms_completed} verified arms (${unfold.cases_completed} EN + PT-BR cases, ${unfold.errors} errors) comparing Thinking ON vs. Thinking OFF across quantization recipes.`
  }

  const legendItems = [
    ['think-swatch think-swatch-on', 'Thinking ON'],
    ['think-swatch think-swatch-off', 'Thinking OFF'],
    ['think-swatch think-swatch-local', `#1 Local Upstream (${topLocal.model.split(',')[0]} · ${number(topLocal.expression_score, 1, 1)})`],
    ['think-swatch think-swatch-cloud', `Top Cloud (${topCloud.model} · ${number(topCloud.expression_score, 1, 1)})`],
  ]
  legendHost.replaceChildren(...legendItems.map(([cls, label]) => {
    const li = node('li')
    const swatch = node('span', cls)
    swatch.setAttribute('aria-hidden', 'true')
    li.append(swatch, document.createTextNode(label))
    return li
  }))

  const refPolicy = alexBench.reference_benchmark_policy
  const refShort = compactGpuName(refPolicy?.reference_gpu_name ?? refPolicy?.reference_gpu ?? '')
  const thinkingFilters = [
    ['paired', 'Paired Comparison'],
    ['on', 'Thinking ON'],
    ['off', 'Thinking OFF'],
    ['rtx-5090', refShort],
  ]
  const filterButtons = thinkingFilters.map(([val, label]) => choiceButton(label, val))
  filtersHost.replaceChildren(...filterButtons)

  function buildTrackRow(labelText, score, barClass) {
    const row = node('div', 'think-track-row')
    const trackLabel = node('span', 'think-track-label', labelText)
    const track = node('div', 'think-track')
    track.setAttribute('role', 'img')
    track.setAttribute('aria-label', `${labelText}: ${number(score, 1, 1)} of 100. Local upstream ${number(topLocal.expression_score, 1, 1)}, cloud leader ${number(topCloud.expression_score, 1, 1)}.`)

    const fill = node('div', `think-fill ${barClass}`)
    fill.style.width = `${Math.min(100, score)}%`

    const localMark = node('div', 'think-ref-local')
    localMark.style.left = `${Math.min(100, topLocal.expression_score)}%`
    localMark.title = `#1 Local Upstream: ${topLocal.model} (${number(topLocal.expression_score, 1, 1)})`

    const cloudMark = node('div', 'think-ref-cloud')
    cloudMark.style.left = `${Math.min(100, topCloud.expression_score)}%`
    cloudMark.title = `Top Cloud: ${topCloud.model} (${number(topCloud.expression_score, 1, 1)})`

    track.append(fill, localMark, cloudMark)
    const scoreEl = node('strong', 'think-track-score number', number(score, 1, 1))
    row.append(trackLabel, track, scoreEl)
    return row
  }

  function paint() {
    for (const btn of filterButtons) btn.setAttribute('aria-pressed', String(btn.value === state.mode))
    const cards = []

    if (state.mode === 'paired' || state.mode === 'rtx-5090') {
      const activePairs = state.mode === 'rtx-5090' ? pairs.filter(pair => pair.is5090) : pairs
      for (const pair of activePairs) {
        const card = node('article', `think-card${pair.is5090 ? ' think-card-5090' : ''}`)
        card.dataset.quant = quantGroupKey(pair.quant, pair.kv_quant)

        const head = node('div', 'think-card-head')
        const titleWrap = node('div')
        const metaBits = []
        if (pair.on?.say_acc_pct != null) metaBits.push(`Say accuracy ${number(pair.on.say_acc_pct, 1, 1)}%`)
        if (pair.on?.pt_br_pct != null) metaBits.push(`PT-BR ${number(pair.on.pt_br_pct, 0)}%`)
        if (pair.on?.forbid_pct != null) metaBits.push(`Forbid ${number(pair.on.forbid_pct, 1, 1)}%`)
        if (pair.on?.leak_pct != null) metaBits.push(`Leak ${number(pair.on.leak_pct, 1, 1)}%`)
        if (!metaBits.length) metaBits.push(pair.gpu_ref ?? 'Production serving quantization')
        metaBits.push(`${unfold.voice_expression.cases_per_arm} cases/arm`)
        titleWrap.append(
          node('h3', '', pair.label),
          node('p', 'think-card-meta', metaBits.join(' · ')),
        )
        const badges = node('div', 'badges')
        if (pair.is5090) badges.append(badge(`${refShort} Reference`, 'ka-role-badge'))
        if (pair.delta != null) {
          const tone = pair.delta >= 0 ? 'live' : 'proposal'
          badges.append(badge(`${signed(pair.delta, 1)} pts`, tone))
        }
        head.append(titleWrap, badges)

        const tracks = node('div', 'think-tracks')
        if (pair.on) tracks.append(buildTrackRow('Thinking ON', pair.on.expression_score, 'think-fill-on'))
        if (pair.off) tracks.append(buildTrackRow('Thinking OFF', pair.off.expression_score, 'think-fill-off'))

        const vsLocal = pair.on
          ? +(pair.on.expression_score - topLocal.expression_score).toFixed(1)
          : null
        const gapCloud = pair.on
          ? +(topCloud.expression_score - pair.on.expression_score).toFixed(1)
          : null
        const localNote = vsLocal != null
          ? `${signed(vsLocal, 1)} pts ${vsLocal >= 0 ? 'over' : 'vs'} #1 local`
            + ` (${number(topLocal.expression_score, 1, 1)})`
          : ''
        const cloudNote = gapCloud != null
          ? (gapCloud >= 0
            ? `within ${number(gapCloud, 1, 1)} pts of top cloud`
            : `${signed(-gapCloud, 1)} pts above top cloud`)
            + ` (${number(topCloud.expression_score, 1, 1)})`
          : ''
        const foot = node('p', 'think-card-foot', localNote ? `${localNote} · ${cloudNote}` : '')
        card.append(head, tracks, foot)
        cards.push(card)
      }
    } else {
      const wantOn = state.mode === 'on'
      const flat = unfold.voice_expression.arms
        .filter(arm => arm.thinking === wantOn)
        .sort((a, b) => b.expression_score - a.expression_score)
      for (const arm of flat) {
        const is5090 = /5090/i.test(String(arm.gpu_ref ?? ''))
        const card = node('article', `think-card${is5090 ? ' think-card-5090' : ''}`)
        const gpuLabel = arm.gpu_ref ? shortGpuName(arm.gpu_ref) : ''
        const label = gpuLabel
          ? `${quantDisplayLabel(arm.quant, arm.kv_quant)} · ${gpuLabel}`
          : quantDisplayLabel(arm.quant, arm.kv_quant)
        const vsLocal = +(arm.expression_score - topLocal.expression_score).toFixed(1)
        const head = node('div', 'think-card-head')
        head.append(
          node('h3', '', label),
          badge(`${signed(vsLocal, 1)} vs #1 local`, wantOn ? 'live' : 'proposal'),
        )
        const tracks = node('div', 'think-tracks')
        tracks.append(buildTrackRow(wantOn ? 'Thinking ON' : 'Thinking OFF', arm.expression_score, wantOn ? 'think-fill-on' : 'think-fill-off'))
        card.append(head, tracks)
        cards.push(card)
      }
    }

    barsHost.replaceChildren(...cards)
  }

  filtersHost.onclick = event => {
    const btn = event.target.closest('button')
    if (!btn) return
    state.mode = btn.value
    paint()
  }

  const mem = unfold.memory_decide
  const best = unfold.voice_expression.best_arm
  stripHost.replaceChildren(
    definition('memory_decide', `${mem.decisions_ok}/${mem.decisions_total}`, `${number(mem.exact_pct, 0)}% exact · ${number(mem.discriminated_stability_pct, 0)}% stability`),
    definition('Best say accuracy', `${number(best?.say_acc_pct, 1, 1)}%`, `Surpasses top cloud (${number(topCloud.say_acc, 1, 1)}%)`),
    definition('PT-BR accuracy', `${number(best?.pt_br_pct, 1, 1)}%`, 'Bilingual EN + PT-BR voice expression'),
    definition('Verified coverage', `${unfold.arms_completed} arms`, `${unfold.cases_completed} cases · ${unfold.errors} errors`),
  )

  paint()
}

function scenePill(scene) {
  let cls = 'scene-pill scene-queued'
  let value = `${scene.label}: queued`
  if (scene.completed && scene.passed) {
    cls = 'scene-pill scene-pass'
    value = `${scene.label}: ${number(scene.judge_score, 1)}`
  } else if (scene.completed && !scene.passed) {
    cls = 'scene-pill scene-fail'
    value = `${scene.label}: fail`
  }
  const pill = node('span', cls, value)
  pill.title = `${scene.id}${scene.judge_model ? ` · ${scene.judge_model}` : ''}`
  return pill
}

function renderWave3Cards(ranking, refPolicy) {
  const grid = byId('wave3-grid')
  const summary = byId('ranking-summary')
  if (!grid || !summary) return

  const allRuns = [...ranking.ranked_full_runs, ...ranking.in_progress_partial_runs]
  const cleanCutoff = ranking.clean_baseline_policy.min_run_utc
  const judge = ranking.clean_baseline_policy.canonical_judge
  const refGpuId = refPolicy?.reference_gpu ?? 'rtx-5090-32gb'
  const refShort = compactGpuName(refPolicy?.reference_gpu_name ?? refGpuId)

  summary.textContent = ranking.full_runs_count > 0
    ? `${ranking.full_runs_count} ranked 5/5 stacks and ${ranking.partial_runs_count}`
      + ` active Wave 3 arms under ${judge} (>= ${cleanCutoff}).`
    : `${ranking.partial_runs_count} clean Full-Think Wave 3 stacks live under ${judge}`
      + ` (>= ${cleanCutoff}). 0 completed 5/5 suites yet — composite stays null until a`
      + ' clean 5/5 run lands.'

  const cards = allRuns.map(run => {
    const is5090 = isReference5090Run(run, refGpuId)
    const gpuLabel = normalizeGpuName(run.gpu, run.recipe_id)
    const card = node('article', `wave3-card${is5090 ? ' wave3-card-5090' : ''}`)
    card.dataset.recipe = run.recipe_id

    const head = node('div', 'wave3-card-head')
    const titleWrap = node('div')
    titleWrap.append(
      node('p', 'wave3-engine', `${run.engine} · ${quantDisplayLabel(run.weights_quant, run.kv_quant)}${run.effort ? ` · ${run.effort}` : ''}`),
      node('h3', '', gpuLabel),
    )
    const tagWrap = node('div', 'badges')
    if (is5090) tagWrap.append(badge(`${refShort} Reference`, 'ka-role-badge'))
    tagWrap.append(
      run.full_suite
        ? badge(`Ranked #${run.rank} (${run.scenes_passed}/${run.scenes_total})`, 'live')
        : badge(`Wave 3 · ${run.scenes_completed}/${run.scenes_total} scenes`, 'proposal'),
    )
    head.append(titleWrap, tagWrap)

    const metricItems = [
      ['Craft avg', `${number(run.avg_judge_score, 2)} / 100`],
      ['Peak scene', `${number(run.peak_scene_judge_score, 1, 1)}`],
      ['Effective speed', `${number(run.effective_tok_per_s, 1, 1)} tok/s`],
      ['Avg FPS', `${number(run.avg_fps, 1, 1)} FPS`],
    ]
    if (run.wh_per_1m_out != null) {
      metricItems.push(['Energy', `${number(run.wh_per_1m_out, 2)} Wh/1M`])
    }
    const metrics = metricList('wave3-metrics', metricItems)

    const scenesWrap = node('div', 'wave3-scenes')
    scenesWrap.append(node('span', 'wave3-scenes-label', '5-Scene Progress'))
    const pillRow = node('div', 'scene-pills')
    pillRow.append(...run.scenes.map(scenePill))
    scenesWrap.append(pillRow)

    const foot = node('div', 'wave3-card-foot')
    foot.append(
      node('code', 'wave3-recipe', run.recipe_id),
      link('Inspect visual run ↗', 'https://realism.automagik.si'),
    )

    card.append(head, metrics, scenesWrap, foot)
    return card
  })

  grid.replaceChildren(...cards)
}

function renderArtificialAnalysis(alexBench) {
  const indexCard = byId('aa-index-card')
  const mirrorCard = byId('aa-mirror-card')
  if (!indexCard || !mirrorCard) return

  const lead = alexBench.models[0]
  const aa = lead.pillars.artificial_analysis
  const mirror = aa.open_aa_mirror

  // Left card: Full 10-Model Frontier Landscape (or fallback to reference_peers)
  const landscape = alexBench.frontier_landscape
  const indexHead = node('div', 'aa-panel-head')
  const titleWrap = node('div')
  const rawRows = landscape?.models?.length
    ? landscape.models.map(item => ({
      id: item.id,
      name: item.model,
      provider: item.provider,
      openWeights: item.open_weights,
      score: item.aa_intelligence_index_v5_0_2,
      verificationStatus: item.verification_status,
      pricing: item.pricing_usd_per_1m ?? null,
      isAlex: Boolean(item.is_alex_served || item.verification_status === 'alexandria_verified'),
    }))
    : [
      ...aa.reference_peers.map(peer => ({
        id: peer.model.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        name: peer.model,
        provider: peer.provider ?? null,
        openWeights: false,
        score: peer.intelligence_index,
        verificationStatus: peer.verification_status ?? 'external_aa_unverified_by_alexandria',
        pricing: peer.blended_usd_per_1m != null ? { blended_3_to_1: peer.blended_usd_per_1m } : null,
        isAlex: false,
      })),
      {
        id: 'alex-lead',
        name: `${lead.model} (Alex)`,
        provider: 'Alexandria / Automagik',
        openWeights: true,
        score: aa.intelligence_index_0_100,
        verificationStatus: 'alexandria_verified',
        pricing: null,
        isAlex: true,
      },
    ]
  const landscapeRows = rawRows
    .filter(row => !FORBIDDEN_MAX_RE.test(row.id) && !FORBIDDEN_MAX_RE.test(row.name))
    .sort((a, b) => b.score - a.score)

  const effortLabel = landscape?.forbid_max_effort
    ? 'high & xhigh tiers only'
    : `${aa.effort ?? 'xhigh'} effort`
  titleWrap.append(
    node('p', 'eyebrow', `Frontier Landscape · ${landscape?.updated_at ?? aa.snapshot_date ?? '2026-12-06'} · ${effortLabel}`),
    Object.assign(node('h3', '', landscape?.models?.length ? 'Frontier Landscape (AA v5.0.2)' : aa.suite), { id: 'aa-index-heading' }),
  )
  indexHead.append(titleWrap, badge(`${landscapeRows.length} models`, 'ka-role-badge'))

  const landscapeNote = node('p', 'aa-landscape-note',
    'External frontier scores compare real-world high and xhigh tiers from Artificial Analysis v5.0.2'
    + ' & official provider list pricing and are clearly marked as not yet independently audited by Alexandria.')

  const headlineItems = []
  const hc = landscape?.headline_comparisons
  if (hc?.vs_gpt_6_luna_xhigh) {
    const cmp = hc.vs_gpt_6_luna_xhigh
    headlineItems.push(
      `vs GPT-6 Luna (xhigh) ${number(cmp.comparator_aa_index, 1, 1)}: `
      + `${signed(cmp.intelligence_delta_pts, 1)} pts · ${number(cmp.solo_speed_ratio, 2, 2)}× solo speed`
      + ` · ${number(cmp.cost_savings_pct, 1, 1)}% lower cost`,
    )
  }
  if (hc?.vs_gpt_6_luna_high) {
    const cmp = hc.vs_gpt_6_luna_high
    headlineItems.push(
      `vs GPT-6 Luna (high) ${number(cmp.comparator_aa_index, 1, 1)}: `
      + `${signed(cmp.intelligence_delta_pts, 1)} pts · ${number(cmp.solo_speed_ratio, 2, 2)}× solo speed`
      + ` · ${number(cmp.cost_savings_pct, 1, 1)}% lower cost`,
    )
  }
  const headlineNote = headlineItems.length
    ? Object.assign(
      node('p', 'aa-landscape-note', `Alex (${number(aa.intelligence_index_0_100, 1, 1)}) · ${headlineItems.join(' | ')}`),
      { id: 'aa-headline-comparisons' },
    )
    : null

  const maxScore = Math.max(60, ...landscapeRows.map(row => row.score))
  const barList = node('div', 'aa-bars')
  for (const row of landscapeRows) {
    const item = node('div', `aa-bar-item${row.isAlex ? ' is-alex' : ''}`)
    item.dataset.modelId = row.id
    const labelRow = node('div', 'aa-bar-label')
    const identity = node('div', 'aa-bar-identity')
    identity.append(node('span', 'aa-bar-name', row.name))
    if (row.provider) identity.append(node('span', 'aa-bar-provider', row.provider))
    labelRow.append(identity, node('strong', 'aa-bar-score number', number(row.score, 1, 1)))

    const badgeRow = node('div', 'aa-landscape-badges')
    if (row.openWeights) badgeRow.append(badge('Open weights', 'ka-role-badge'))
    if (row.verificationStatus === 'alexandria_verified') {
      badgeRow.append(badge('Alexandria Verified ✓', 'live'))
    } else {
      badgeRow.append(badge('AA + Official (not yet audited by Alexandria)', 'proposal'))
    }

    const track = node('div', 'aa-bar-track')
    track.setAttribute('role', 'img')
    track.setAttribute('aria-label', `${row.name}: ${number(row.score, 1, 1)} on ${aa.suite}`)
    const fill = node('div', `aa-bar-fill${row.isAlex ? ' is-alex' : ''}`)
    fill.style.width = `${Math.min(100, (row.score / maxScore) * 100)}%`
    track.append(fill)

    let priceText = 'Open-weight reference'
    if (row.pricing && row.pricing.blended_3_to_1 != null) {
      priceText = `${formatPriceUsd(row.pricing.blended_3_to_1)}/1M blended`
      if (row.pricing.input != null && row.pricing.output != null) {
        const freeSuffix = row.isAlex ? ' · $0.00 alex-free idle' : ''
        priceText += ` (${formatPriceUsd(row.pricing.input)} in / ${formatPriceUsd(row.pricing.output)} out${freeSuffix})`
      }
    }
    const priceLine = node('p', 'aa-bar-pricing', priceText)

    item.append(labelRow, badgeRow, track, priceLine)
    barList.append(item)
  }

  const indexFoot = node('div', 'card-links')
  indexFoot.append(link('Artificial Analysis ↗', aa.source_url ?? alexBench.pillars.artificial_analysis.url))
  const indexChildren = [indexHead, landscapeNote]
  if (headlineNote) indexChildren.push(headlineNote)
  indexChildren.push(barList, indexFoot)
  indexCard.replaceChildren(...indexChildren)

  // Right card: Open AA-Mirror receipts + roadmap
  const mirrorHead = node('div', 'aa-panel-head')
  const mirrorTitle = node('div')
  mirrorTitle.append(
    node('p', 'eyebrow', 'Open AA-Mirror · Reproducible Quantization Curve'),
    Object.assign(node('h3', '', 'Verified Quantization Receipts'), { id: 'aa-mirror-heading' }),
  )
  mirrorHead.append(mirrorTitle, badge('Live verified', 'live'))

  const receiptsWrap = node('div', 'aa-receipts')
  for (const receipt of mirror.completed_receipts) {
    const box = node('div', 'aa-receipt-hero')
    const top = node('div', 'aa-receipt-top')
    top.append(
      node('span', 'aa-receipt-bench', receipt.benchmark),
      badge(receipt.quant, 'ka-role-badge'),
    )
    const countText = receipt.solved != null
      ? ` (${receipt.solved}/${receipt.total} solved)`
      : ` (${receipt.total} items)`
    const scoreLine = node('p', 'aa-receipt-score')
    scoreLine.append(
      node('strong', 'score-num', `${number(receipt.score_pct, 1, 1)}%`),
      node('span', 'score-unit', countText),
    )
    const detailBits = []
    if (receipt.loose_pct != null) {
      detailBits.push(`${number(receipt.loose_pct, 1, 1)}% loose`)
    }
    if (receipt.non_truncated_solved != null && receipt.non_truncated_total != null) {
      detailBits.push(`${receipt.non_truncated_solved}/${receipt.non_truncated_total} non-truncated solved`)
    } else if (receipt.non_truncated_pct != null) {
      detailBits.push(`${number(receipt.non_truncated_pct, 1, 1)}% non-truncated`)
    }
    if (receipt.gpu_ref) {
      detailBits.push(normalizeGpuName(receipt.gpu_ref))
    }
    box.append(top, scoreLine)
    if (detailBits.length) {
      box.append(node('p', 'aa-receipt-detail', detailBits.join(' · ')))
    }
    receiptsWrap.append(box)
  }

  const roadmapWrap = node('div', 'aa-roadmap')
  roadmapWrap.append(node('p', 'pillar-subhead', 'In-progress quantization suites'))
  const roadmapList = node('ul', 'aa-roadmap-list')
  for (const suite of mirror.in_progress_suites) {
    roadmapList.append(node('li', '', suite))
  }
  roadmapWrap.append(roadmapList)

  mirrorCard.replaceChildren(mirrorHead, receiptsWrap, roadmapWrap)

  // Creator Model Card Reference fidelity strip
  const fidelityHost = byId('creator-fidelity-strip')
  const refCard = lead.official_model_card_reference
  if (fidelityHost && refCard) {
    const entries = Object.entries(refCard.benchmarks)
    const head = node('div', 'creator-fidelity-head')
    const titleBox = node('div')
    titleBox.append(
      node('p', 'eyebrow', `Creator Model Card Reference · ${refCard.creator} · Audited ${refCard.audited_date}`),
      Object.assign(node('h3', '', `Official ${refCard.model_repo} Model Card Baseline`), { id: 'creator-fidelity-heading' }),
    )
    const actions = node('div', 'badges')
    actions.append(
      badge(`${entries.length} audited benchmarks`, 'ka-role-badge'),
      link('Hugging Face Model Card ↗', refCard.source_url),
    )
    head.append(titleBox, actions)

    const grid = node('div', 'fidelity-grid')
    for (const [name, item] of entries) {
      const tile = node('div', `fidelity-tile${item.direct_open_aa_mirror_match ? ' is-mirror-match' : ''}`)
      const scoreText = item.unit === 'elo'
        ? `${number(item.score, 0)} ELO`
        : `${number(item.score, 1, 1)}%`
      const topRow = node('div', 'fidelity-tile-top')
      topRow.append(
        node('span', 'fidelity-name', name),
        node('strong', 'fidelity-score number', scoreText),
      )
      const metaRow = node('div', 'fidelity-tile-meta')
      const metaBits = [item.category]
      if (item.cited_source) metaBits.push(item.cited_source)
      metaRow.append(node('span', '', metaBits.join(' · ')))
      if (item.direct_open_aa_mirror_match) {
        metaRow.append(badge(`Mirror: ${item.direct_open_aa_mirror_match}`, 'live'))
      }
      tile.append(topRow, metaRow)
      grid.append(tile)
    }

    const parts = [head]
    if (alexBench.open_intelligence_fidelity_policy) {
      parts.push(node('p', 'fidelity-policy', alexBench.open_intelligence_fidelity_policy))
    }
    parts.push(grid)
    fidelityHost.replaceChildren(...parts)
  } else if (fidelityHost) {
    fidelityHost.replaceChildren()
  }
}

const QUANT_SUITE_LABELS = Object.freeze({
  ifbench: 'IFBench',
  aime_2025: 'AIME 2025',
  gpqa_diamond: 'GPQA-Diamond',
  unfold_voice_expression_t0: 'Unfold Voice',
})

function quantArmSecondaryMetrics(arm) {
  const items = []
  if (arm.loose_pct != null) items.push(`${number(arm.loose_pct, 1, 1)}% loose`)
  if (arm.non_truncated_pct != null) items.push(`${number(arm.non_truncated_pct, 1, 1)}% non-truncated`)
  if (arm.solved != null) {
    const denom = arm.status === 'completed' ? arm.items_total : arm.items_completed
    items.push(`${arm.solved}/${denom} solved`)
  }
  if (arm.non_truncated_solved != null && arm.non_truncated_total != null) {
    items.push(`${arm.non_truncated_solved}/${arm.non_truncated_total} non-truncated`)
  }
  if (arm.say_acc_pct != null) items.push(`${number(arm.say_acc_pct, 1, 1)}% say acc`)
  if (arm.pt_br_pct != null) items.push(`${number(arm.pt_br_pct, 1, 1)}% PT-BR`)
  if (arm.forbid_pct != null) items.push(`${number(arm.forbid_pct, 1, 1)}% forbid`)
  if (arm.leak_pct != null) items.push(`${number(arm.leak_pct, 1, 1)}% leak`)
  return items
}

function formatMultiRunSummary(arm) {
  if (arm.n_runs == null) return null
  if (arm.n_runs > 1 && arm.median != null && arm.min != null && arm.max != null) {
    return `n=${arm.n_runs} · median ${number(arm.median, 1, 1)} (${number(arm.min, 1, 1)}–${number(arm.max, 1, 1)})`
  }
  return `n=${arm.n_runs}`
}

function mountQuantCurve(alexBench, state) {
  const section = byId('quant-curve-section')
  const subtitle = byId('quant-curve-subtitle')
  const findingsHost = byId('quant-findings')
  const tabsHost = byId('quant-suite-tabs')
  const panelHost = byId('quant-suite-panel')
  const archiveHost = byId('sovereign-archive-receipt')
  if (!section || !findingsHost || !tabsHost || !panelHost || !archiveHost) return

  const qb = alexBench.quant_benchmarks
  const leadModel = alexBench.models[0]?.model
  const modelQuant = qb?.models?.[leadModel] ?? (qb?.models ? Object.values(qb.models)[0] : null)
  if (!qb || !modelQuant?.suites) {
    section.hidden = true
    return
  }
  section.hidden = false

  if (subtitle && qb.purpose) subtitle.textContent = qb.purpose

  const findings = (modelQuant.key_findings ?? []).slice(0, 6)
  if (findings.length) {
    const cards = findings.map(entry => {
      const card = node('article', 'quant-finding-card')
      const colonIdx = entry.indexOf(':')
      if (colonIdx > 0 && colonIdx < 80) {
        card.append(
          node('p', 'quant-finding-title', entry.slice(0, colonIdx)),
          node('p', 'quant-finding-body', entry.slice(colonIdx + 1).trim()),
        )
      } else {
        card.append(node('p', 'quant-finding-body', entry))
      }
      return card
    })
    findingsHost.replaceChildren(...cards)
  } else {
    findingsHost.replaceChildren()
  }

  const suiteEntries = Object.entries(modelQuant.suites)
  if (!suiteEntries.some(([id]) => id === state.suiteId)) {
    state.suiteId = suiteEntries[0]?.[0] ?? null
  }

  const tabButtons = suiteEntries.map(([suiteId, suite]) => choiceButton(
    QUANT_SUITE_LABELS[suiteId] ?? suite.display_name,
    suiteId,
  ))
  tabsHost.replaceChildren(...tabButtons)

  function paintSuite() {
    for (const btn of tabButtons) btn.setAttribute('aria-pressed', String(btn.value === state.suiteId))
    const active = modelQuant.suites[state.suiteId]
    if (!active) {
      panelHost.replaceChildren()
      return
    }

    const header = node('div', 'quant-suite-head')
    const headText = node('div')
    headText.append(
      node('p', 'eyebrow', `${leadModel} · ${active.items_total} items · Schema ${qb.schema_version}`),
      node('h3', '', active.display_name),
    )
    const headBadges = node('div', 'badges')
    headBadges.append(badge(`${active.arms.length} arms`, 'ka-role-badge'))
    if (active.creator_card_reference_pct != null) {
      headBadges.append(badge(`Creator Card Reference: ${number(active.creator_card_reference_pct, 1, 1)}%`, 'proposal'))
    }
    header.append(headText, headBadges)

    const isPct = active.primary_metric.endsWith('_pct')
    const metricLabel = active.primary_metric === 'strict_pct'
      ? 'strict'
      : (active.primary_metric === 'expression_score' ? 'expression' : 'score')

    const grid = node('div', 'quant-arms-grid')
    for (const arm of active.arms) {
      const primary = arm[active.primary_metric]
      const isCompleted = arm.status === 'completed'
      const card = node('article', `quant-arm-card${isCompleted ? '' : ' is-in-progress'}`)
      card.dataset.armId = arm.arm_id

      const armHead = node('div', 'quant-arm-head')
      const titleBox = node('div')
      const quantTitle = quantDisplayLabel(arm.weights_quant, arm.kv_dtype)
      const conditionBits = []
      if (arm.temperature != null) conditionBits.push(`t=${number(arm.temperature, 1, 1)}`)
      if (arm.max_tokens != null) conditionBits.push(`${Math.round(arm.max_tokens / 1024)}K`)
      const headingText = conditionBits.length ? `${quantTitle} · ${conditionBits.join(' · ')}` : quantTitle
      titleBox.append(
        node('h4', '', headingText),
        node('p', 'quant-arm-gpu', normalizeGpuName(arm.gpu_ref)),
      )
      const statusBadge = isCompleted
        ? badge(`Completed (${arm.items_completed}/${arm.items_total})`, 'live')
        : badge(`In progress (${arm.items_completed}/${arm.items_total})`, 'proposal')
      armHead.append(titleBox, statusBadge)

      const scoreRow = node('div', 'quant-metric-row')
      const track = node('div', 'quant-bar-track')
      track.setAttribute('role', 'img')
      track.setAttribute('aria-label', `${headingText}: ${number(primary, 1, 1)}${isPct ? '%' : ''} ${metricLabel}`
        + (active.creator_card_reference_pct != null
          ? ` (creator card reference ${number(active.creator_card_reference_pct, 1, 1)}%)`
          : ''))
      const fill = node('div', `quant-bar-fill${isCompleted ? '' : ' is-in-progress'}`)
      fill.style.width = `${Math.min(100, primary)}%`
      track.append(fill)
      if (active.creator_card_reference_pct != null) {
        const refMarker = node('div', 'quant-ref-marker')
        refMarker.style.left = `${Math.min(100, active.creator_card_reference_pct)}%`
        refMarker.title = `Creator card reference: ${number(active.creator_card_reference_pct, 1, 1)}%`
        track.append(refMarker)
      }
      const primaryReadout = node('strong', 'quant-primary-score number', `${number(primary, 1, 1)}${isPct ? '%' : ''}`)
      scoreRow.append(track, primaryReadout)

      const parts = [armHead, scoreRow]

      const secondary = quantArmSecondaryMetrics(arm)
      if (active.creator_card_reference_pct != null) {
        secondary.push(`Creator card ${number(active.creator_card_reference_pct, 1, 1)}%`)
      }
      if (secondary.length) {
        const secRow = node('p', 'quant-secondary', secondary.join(' · '))
        parts.push(secRow)
      }

      if (arm.notes) {
        parts.push(node('p', 'quant-arm-note', arm.notes))
      }

      const foot = node('div', 'quant-arm-foot')
      const multiRun = formatMultiRunSummary(arm)
      if (multiRun) foot.append(node('span', 'quant-chip', multiRun))
      if (arm.routing_mode) {
        foot.append(node('span', 'quant-chip', arm.routing_mode.replaceAll('_', ' ')))
      }
      if (arm.raw_jsonl_sha256) {
        const shaChip = node('code', 'quant-sha', `sha256: ${arm.raw_jsonl_sha256.slice(0, 8)}…`)
        shaChip.title = `SHA-256: ${arm.raw_jsonl_sha256}`
        foot.append(shaChip)
      }
      if (foot.childNodes.length) parts.push(foot)

      card.append(...parts)
      grid.append(card)
    }

    panelHost.replaceChildren(header, grid)
  }

  tabsHost.onclick = event => {
    const btn = event.target.closest('button')
    if (!btn) return
    state.suiteId = btn.value
    paintSuite()
  }

  const archive = qb.sovereign_archive_receipt
  if (archive) {
    const tokensMillions = number(archive.archived_total_tokens / 1e6, 2, 2)
    const summaryText = `${number(archive.archived_jsonl_files, 0)} raw JSONL files`
      + ` · ${number(archive.archived_requests, 0)} requests`
      + ` · ${tokensMillions}M tokens`
      + ' · SHA-256 attested (zero raw prompts/canaries in public git)'
    const archiveParts = [
      badge('Sovereign Archive Receipt', 'live'),
      node('span', 'sovereign-archive-text', summaryText),
    ]
    if (archive.litellm_spendlog_backfill_sha256) {
      const backfill = node('code', 'quant-sha', `backfill sha256: ${archive.litellm_spendlog_backfill_sha256.slice(0, 8)}…`)
      backfill.title = `Spendlog backfill SHA-256: ${archive.litellm_spendlog_backfill_sha256}`
      archiveParts.push(backfill)
    }
    archiveHost.replaceChildren(...archiveParts)
  } else {
    archiveHost.replaceChildren()
  }

  paintSuite()
}

function renderHardwareGateAndDrawer(alexBench, models) {
  const receipts = models.cards.filter(card => card.live_receipt)
  const passing = receipts.filter(card => card.live_receipt.verdict === 'PASS')
  const tuning = receipts.filter(card => card.live_receipt.verdict !== 'PASS')

  byId('speed-rows').replaceChildren(...passing.map(hardwareRow))

  const tuningNote = byId('speed-tuning-note')
  if (tuningNote) {
    const drawerLink = node('a', '', 'Methodology, Policy Contract & Open Receipts drawer')
    drawerLink.href = '#methodology-drawer'
    drawerLink.addEventListener('click', () => {
      const drawer = byId('methodology-drawer')
      if (drawer) drawer.open = true
    })
    const tuningIds = tuning.map(card => card.model_id).join(', ')
    tuningNote.replaceChildren(
      `${passing.length} passing serving roles verified above. `,
      tuning.length
        ? `${tuning.length} tuning ${tuning.length === 1 ? 'role' : 'roles'} (${tuningIds}) remain transparently inspectable in the `
        : 'Full methodology and raw receipts live in the ',
      drawerLink,
      '.',
    )
  }

  // Methodology & Policy Contract Drawer content
  const {
    clean_baseline_policy: cleanPolicy,
    composite_policy: policy,
    reference_benchmark_policy: refPolicy,
    models: benchModels,
  } = alexBench
  const lead = benchModels[0]
  const pillarSummary = alexBenchPillarSummary(lead)
  const policyEl = byId('alex-bench-policy')
  if (policyEl) {
    const compositeText = !pillarSummary.complete || lead.alex_bench_sum_300 === null
      ? `null (${pillarSummary.label} pillars verified)`
      : `${number(lead.alex_bench_sum_300, 2, 1)} / 300 (${number(lead.alex_bench_mean_100, 2, 1)} mean)`
    const verifiedNames = pillarSummary.verifiedIds.map(id => PILLAR_SHORT_NAMES[id])
    const pendingNames = pillarSummary.pendingIds.map(id => PILLAR_SHORT_NAMES[id])
    const statusNote = pillarSummary.complete
      ? 'All 3 pillars verified live'
      : `${formatList(verifiedNames)} live; ${formatList(pendingNames)} awaiting clean 5/5 completion`

    policyEl.replaceChildren(
      definition('Clean baseline policy', `${cleanPolicy.canonical_judge} · >= ${cleanPolicy.min_run_utc}`,
        `${cleanPolicy.reason} Excluded legacy judges: ${cleanPolicy.excluded_judges.join(', ')}.`),
      definition(`${lead.model} composite`, compositeText,
        `${policy.strict_completeness_rule} (${statusNote})`),
      definition('Reference benchmark GPU', refPolicy.reference_gpu_name,
        `Default ${refPolicy.reference_gpu} · Production fleet stays heterogeneous for turnaround and Wh/1M`),
    )
  }

  const refCallout = byId('reference-5090-callout')
  const refStack = lead.pillars.realism_mark.reference_5090_stack
    ?? lead.pillars.realism_mark.in_progress_reference_5090_stack
  if (refCallout) {
    const head = node('div', 'reference-callout-head')
    const titleWrap = node('div')
    titleWrap.append(
      node('p', 'eyebrow', 'Reference Benchmark Policy & Stack'),
      node('h3', '', `${refPolicy.reference_gpu_name} (${refPolicy.reference_gpu})`),
    )
    const tags = node('div', 'badges')
    tags.append(badge(`Default: ${refPolicy.reference_gpu}`, 'ka-role-badge'))
    if (refPolicy.heterogeneous_production_fleet) {
      tags.append(badge('Heterogeneous production fleet', 'live'))
    }
    head.append(titleWrap, tags)
    const parts = [head, node('p', 'reference-callout-rationale', refPolicy.rationale)]
    if (refStack) {
      parts.push(metricList('reference-stack-metrics', [
        ['Reference engine & quant', `${refStack.engine} · ${refStack.weights_quant}`, `${refStack.kv_quant} KV · ${refStack.gpu}`],
        [
          `${refStack.rank != null ? `Ranked #${refStack.rank}` : 'Wave 3'} ${formatJudgeName(refStack.judge_model)}`,
          `${number(refStack.judge_rubric_0_100, 2, 1)} / 100 avg`,
          `${refStack.scenes_passed}/${refStack.scenes_total} scenes`
            + ` · ${number(refStack.effective_tok_per_s, 1, 1)} tok/s`
            + ` · ${number(refStack.avg_fps, 1, 1)} FPS`,
        ],
        ['Reference recipe', refStack.recipe_id, `${refStack.judge_model} clean baseline`],
      ]))
    }
    refCallout.replaceChildren(...parts)
  }

  const tuningHost = byId('tuning-diagnostics')
  if (tuningHost) {
    if (!tuning.length) {
      tuningHost.replaceChildren()
    } else {
      const heading = node('h3', '', 'Tuning / In-Progress speed_sla Hardware Diagnostics')
      const note = node('p', 'muted', 'Non-passing hardware runs kept outside the public PASS showcase while serving stacks are tuned.')
      const scroll = node('div', 'table-scroll')
      scroll.tabIndex = 0
      scroll.setAttribute('role', 'region')
      scroll.setAttribute('aria-label', 'Tuning hardware diagnostics')
      const table = node('table', 'speed-table')
      const thead = node('thead')
      const headRow = node('tr')
      for (const label of ['Role', 'Verdict', 'Prompts passed', 'Median decode', 'WAN TTFT p95']) {
        const th = node('th', '', label)
        th.scope = 'col'
        headRow.append(th)
      }
      thead.append(headRow)
      const tbody = node('tbody')
      tbody.id = 'tuning-speed-rows'
      tbody.append(...tuning.map(hardwareRow))
      table.append(thead, tbody)
      scroll.append(table)
      tuningHost.replaceChildren(heading, note, scroll)
    }
  }
}

async function loadBenchmarks(fresh) {
  const [alexBench, ranking, models, economics] = await Promise.all([
    loadAlexBench(fresh),
    loadEngineRanking(fresh),
    loadModelCatalog(fresh),
    loadGPUEconomics(),
  ])
  return { alexBench, ranking, models, economics }
}

export function mountBenchmarks() {
  renderKnowledgeAreas(byId('knowledge-areas-bench'), { interactive: true })

  for (const anchor of document.querySelectorAll('a[href="#methodology-drawer"]')) {
    anchor.addEventListener('click', () => {
      const drawer = byId('methodology-drawer')
      if (drawer) drawer.open = true
    })
  }

  const paretoState = { axis: 'effective_tok_per_s', fleet: 'all', quant: 'all', selectedId: null }
  const thinkingState = { mode: 'paired' }
  const quantState = { suiteId: null }

  const renderBenchmarks = ({ alexBench, ranking, models, economics }) => {
    const refPolicy = alexBench.reference_benchmark_policy
    const canonicalJudge = ranking.clean_baseline_policy.canonical_judge
    renderScoreboard(alexBench, ranking)
    renderHeadToHead(byId('h2h-table'), headToHead(alexBench))
    const allRuns = [...ranking.ranked_full_runs, ...ranking.in_progress_partial_runs]
    mountParetoChart(allRuns, economics, paretoState, { canonicalJudge, refPolicy })
    mountThinkingComparator(alexBench, thinkingState)
    renderWave3Cards(ranking, refPolicy)
    renderArtificialAnalysis(alexBench)
    mountQuantCurve(alexBench, quantState)
    renderHardwareGateAndDrawer(alexBench, models)
  }

  return mountRefresh(loadBenchmarks, renderBenchmarks, ({ alexBench, ranking }) =>
    `Alex-Bench v${alexBench.schema_version} dated ${alexBench.updated_at_utc.slice(0, 10)}`
    + ` · Realism Mark v${ranking.schema_version} dated`
    + ` ${ranking.updated_at_utc.slice(0, 10)} (UTC).`,
  { alertId: 'benchmarks-status' })
}
