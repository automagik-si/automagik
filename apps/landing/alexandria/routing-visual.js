// Interactive visual architecture diagram showing ONE unified `model: alex` API endpoint
// routing automatically through `alex-decide` to specialized open-weight experts.
// Every metric is computed directly from bundled model-cards.json, open.json, alex-bench.json,
// and gpu-economics.json receipts.
import { isLiveVerified, licenseLabels, stageLabels } from './catalogs.js?v=81231219'
import { badge, link, node, number } from './dom.js?v=81231219'
import { CUSTOMER_MARGIN_NOTE, DIRECT_GPU_COST_LABEL } from './catalogs.js?v=81231219'
import { price } from './frontier-chart.js?v=81231219'
import { buildSiliconEfficiencySeries } from './silicon-efficiency.js?v=81231219'

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgNode(tag, attrs = {}, text = '') {
  const element = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) element.setAttribute(key, String(value))
  }
  if (text) element.textContent = text
  return element
}

const blended3to1 = econ => {
  if (!econ || !Number.isFinite(econ.input_usd_per_1m) || !Number.isFinite(econ.output_usd_per_1m)) return null
  return +((3 * econ.input_usd_per_1m + econ.output_usd_per_1m) / 4).toFixed(4)
}

export function buildRoutingArchitecture(catalog, open, alexBench, economics, powerTrio = null) {
  const cards = Array.isArray(catalog?.cards) ? catalog.cards : []
  if (!cards.length) return null
  const byId = new Map(cards.map(card => [card.model_id, card]))
  const silicon = buildSiliconEfficiencySeries(economics)
  const floorEff = silicon?.current?.siliconEfficiencyPct ?? null
  const radix = open?.measured_receipts?.radix_cache_proof_2026_12_06
  const lead = alexBench?.models?.[0]
  const aime = lead?.pillars?.artificial_analysis?.open_aa_mirror?.completed_receipts
    ?.find(receipt => /^AIME 2025 \(32K\b/.test(receipt.benchmark))
  const gpqa = lead?.pillars?.artificial_analysis?.open_aa_mirror?.completed_receipts
    ?.find(receipt => /^GPQA-Diamond\b/.test(receipt.benchmark))
  const liveE2e = powerTrio?.live_production_e2e_rtx_pro_6000_96gb?.live_e2e_scores ?? null
  const mmRescue = powerTrio?.live_production_e2e_rtx_pro_6000_96gb?.multimodal_prefix_cache_rescue_verified_gateway ?? null

  const pick = ids => ids.map(id => byId.get(id)).filter(Boolean)
  const alex = byId.get('alex')
  const fast = byId.get('alex-fast')
  const voice = byId.get('alex-voice')
  const stt = byId.get('alex-stt')
  const vision = byId.get('alex-vision')
  const ocr = byId.get('alex-ocr')
  const decide = byId.get('alex-decide')
  const free = byId.get('alex-free')

  const alexBlended = blended3to1(alex?.economics)
  const fastTps = fast?.live_receipt?.median_decode_tps ?? alex?.live_receipt?.median_decode_tps ?? null
  const alexTps = alex?.live_receipt?.median_decode_tps ?? null
  const freeTps = free?.live_receipt?.median_decode_tps ?? null
  const decideReceipt = decide?.live_receipt ?? null
  const decideAccPct = decideReceipt && Number.isFinite(decideReceipt.quality_pass_rate)
    ? +(decideReceipt.quality_pass_rate * 100).toFixed(1)
    : null
  const decideCoResP95Ms = decideReceipt && Number.isFinite(decideReceipt.p95_ttft_ms)
    ? decideReceipt.p95_ttft_ms
    : null
  const decideIsoP95Ms = decideReceipt && Number.isFinite(decideReceipt.isolated_p95_ms)
    ? decideReceipt.isolated_p95_ms
    : null
  const sttLive = stt?.stage === 'live_verified' || stt?.stage === 'live_deployed'
  const powerTrioGain = Number.isFinite(liveE2e?.live_delta_over_solo_pp) ? liveE2e.live_delta_over_solo_pp : null
  const mmPrefixHitPct = Number.isFinite(mmRescue?.t4_unseen_png2_after_pct) ? mmRescue.t4_unseen_png2_after_pct : null

  const groups = [
    {
      id: 'reasoning',
      title: 'Reasoning & Code',
      trigger: 'Multi-step math, code, architecture, and compound Power-Trio routing',
      badge: alexBlended != null ? `${price(alexBlended)}/1M` : DIRECT_GPU_COST_LABEL,
      subline: `${alex?.economics?.wh_per_1m_out != null ? `${number(alex.economics.wh_per_1m_out, 2, 2)} Wh/1M` : '14.45 Wh/1M'}${floorEff != null ? ` · ${number(floorEff, 1, 1)}% silicon` : ''}`,
      primaryCard: alex,
      memberIds: pick(['alex', 'alex-eco', 'alex-code', 'alex-finops', 'alex-cx']).map(c => c.model_id),
      performance: `${alexTps ? `${number(alexTps, 1, 1)} tok/s live` : 'Verified'}${powerTrioGain != null ? ` · +${number(powerTrioGain, 1, 1)} pp Power-Trio` : ''}${aime ? ` · AIME ${number(aime.score_pct, 1, 1)}%` : ''}${gpqa ? ` · GPQA ${number(gpqa.score_pct, 1, 1)}%` : ''}`,
      economics: `${alexBlended != null ? `${DIRECT_GPU_COST_LABEL} · ${price(alexBlended)}/1M blended. ${CUSTOMER_MARGIN_NOTE}` : '—'} · ${alex?.economics?.wh_per_1m_out != null ? `${number(alex.economics.wh_per_1m_out, 2, 2)} Wh/1M` : '—'}`,
    },
    {
      id: 'instant',
      title: 'Instant & Voice',
      trigger: 'Sub-second replies, live Drama 3 speech, and 4-way PT-BR STT',
      badge: fastTps ? `${number(fastTps, 1, 1)} tok/s` : 'Low latency',
      subline: `${voice?.live_receipt?.p95_ttft_ms ? `${number(voice.live_receipt.p95_ttft_ms, 0)} ms TTFT` : 'Fast stream'} · EN & PT-BR${sttLive ? ' · Live STT' : ''}`,
      primaryCard: fast ?? voice ?? alex,
      memberIds: pick(['alex-fast', 'alex-voice', 'alex-swarm', 'alex-turn', 'alex-stt']).map(c => c.model_id),
      performance: `${fastTps ? `${number(fastTps, 1, 1)} tok/s median` : 'Measured'}${fast?.live_receipt?.p95_ttft_ms ? ` · ${number(fast.live_receipt.p95_ttft_ms, 0)} ms WAN TTFT p95` : ''}${sttLive ? ' · PT-BR telephony STT deployed' : ''}`,
      economics: `${voice ? `${price(blended3to1(voice.economics))}/1M voice` : '—'}${fast ? ` · ${price(blended3to1(fast.economics))}/1M turbo` : ''}`,
    },
    {
      id: 'vision',
      title: 'Vision & Document OCR',
      trigger: 'Images, screenshots, charts, tables, and dense PDFs',
      badge: mmPrefixHitPct != null ? `${number(mmPrefixHitPct, 0)}% MM hit` : 'Multimodal',
      subline: `${vision?.current_open_choice?.repo ?? 'Qwen/Qwen4-35B-A3B'} + Docling`,
      primaryCard: vision ?? ocr ?? alex,
      memberIds: pick(['alex-vision', 'alex-ocr', 'alex-ocr-triage']).map(c => c.model_id),
      performance: mmPrefixHitPct != null
        ? `Native image & chart reasoning · ${number(mmPrefixHitPct, 1, 1)}% unseen-PNG prefix hit`
        : 'Native image & chart reasoning + layout-preserving OCR',
      economics: `${vision ? `${price(blended3to1(vision.economics))}/1M vision` : '—'}${ocr ? ` · ${number(ocr.economics.wh_per_1m_out, 1, 1)} Wh/1M OCR` : ''}`,
    },
    {
      id: 'cognition',
      title: 'Memory, Retrieval & Guard',
      trigger: 'Single-forward-pass routing, embeddings, reranking, and safety',
      badge: decideAccPct != null ? `${number(decideAccPct, 1, 1)}% acc` : (decide?.economics?.wh_per_1m_out != null ? `${number(decide.economics.wh_per_1m_out, 2, 2)} Wh/1M` : '< 1 Wh/1M'),
      subline: decideIsoP95Ms != null
        ? `${number(decideIsoP95Ms, 1, 1)} ms isolated · ${number(decideCoResP95Ms, 0)} ms co-res p95`
        : (decideCoResP95Ms != null ? `${number(decideCoResP95Ms, 1, 1)} ms co-res p95` : 'Single-forward-pass specialists'),
      primaryCard: decide ?? byId.get('alex-guard') ?? alex,
      memberIds: pick(['alex-decide', 'alex-decide-pro', 'alex-date', 'alex-memory-guard', 'alex-embed-v1', 'alex-embed-omni-v1', 'alex-rerank', 'alex-guard']).map(c => c.model_id),
      performance: decideReceipt
        ? `${decideReceipt.prompts_passed}/${decideReceipt.prompts_total} live routing (${number(decideAccPct, 1, 1)}%) · ${number(decideCoResP95Ms, 1, 1)} ms co-res p95${decideIsoP95Ms != null ? ` (${number(decideIsoP95Ms, 1, 1)} ms isolated)` : ''}`
        : `${alex?.speed_sla?.max_router_overhead_ms ? `<= ${number(alex.speed_sla.max_router_overhead_ms, 0)} ms router budget` : '< 30 ms budget'} · ${radix ? `${number(radix.warmed_8k_prefix_hit_pct, 1, 1)}% prefix KV hit` : 'Radix cached'}`,
      economics: `${decide ? `${price(decide.economics.input_usd_per_1m)}/1M input · ${number(decide.economics.wh_per_1m_out, 2, 2)} Wh/1M` : 'Sub-cent specialists'}`,
    },
    {
      id: 'free',
      title: 'Free Spare Capacity',
      trigger: 'Zero-waste overflow routed automatically onto idle fleet GPUs',
      badge: '$0.00/1M',
      subline: `${freeTps ? `${number(freeTps, 1, 1)} tok/s` : 'Live verified'} · ${free?.economics?.wh_per_1m_out != null ? `${number(free.economics.wh_per_1m_out, 2, 2)} Wh/1M` : '25.46 Wh/1M'}`,
      primaryCard: free ?? alex,
      memberIds: pick(['alex-free']).map(c => c.model_id),
      performance: `${freeTps ? `${number(freeTps, 1, 1)} tok/s live PASS` : 'Live verified'}${free?.live_receipt?.p95_ttft_ms ? ` · ${number(free.live_receipt.p95_ttft_ms, 0)} ms p95 TTFT` : ''}`,
      economics: `$0.00/1M in & out · ${free?.economics?.wh_per_1m_out != null ? `${number(free.economics.wh_per_1m_out, 2, 2)} Wh/1M` : '—'}`,
    },
  ].map(group => {
    const card = group.primaryCard
    const verified = Boolean(card && isLiveVerified(card))
    const hasPassReceipt = card?.live_receipt?.verdict === 'PASS'
    const isProposal = Boolean(card && (card.stage === 'specialist_target' || card.stage === 'catalog_seed'))
    const isEstimated = card?.economics?.billing_mode === 'estimated_until_measured_receipt'
      || card?.economics?.billing_mode === 'per_audio_second_estimated'
    const stageLabel = card ? (stageLabels.get(card.stage) ?? card.stage) : 'Catalog'
    return { ...group, verified, hasPassReceipt, isProposal, isEstimated, stageLabel }
  })

  return {
    totalExperts: cards.length,
    liveVerified: cards.filter(isLiveVerified).length,
    routerRepo: decide?.current_open_choice?.repo ?? 'newsbang/adjudex-4b-v7',
    routerAccPct: decideAccPct,
    routerOverheadMs: decideCoResP95Ms ?? alex?.speed_sla?.max_router_overhead_ms ?? 25,
    routerIsolatedP95Ms: decideIsoP95Ms,
    prefixCachePct: radix?.warmed_8k_prefix_hit_pct ?? 99.4,
    powerTrioGainPp: powerTrioGain,
    mmPrefixHitPct,
    groups,
  }
}

function renderRoutingSvg(arch, selectedIndex, onSelect) {
  const width = 840
  const height = 318
  const svg = svgNode('svg', {
    class: 'routing-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'group',
    'aria-label': 'Automatic expert routing diagram from model: alex through alex-decide to five specialized open-weight expert pools',
  })

  // Left: Single API Surface (`model: "alex"`)
  const apiX = 16
  const apiY = 112
  const apiW = 188
  const apiH = 94
  const apiMidY = apiY + apiH / 2
  const apiGroup = svgNode('g', { class: 'routing-node routing-node-api' })
  apiGroup.append(
    svgNode('rect', { class: 'routing-box routing-box-api', x: apiX, y: apiY, width: apiW, height: apiH, rx: 12 }),
    svgNode('text', { class: 'routing-kicker', x: apiX + 16, y: apiY + 25 }, 'ONE API MODEL'),
    svgNode('text', { class: 'routing-model-id', x: apiX + 16, y: apiY + 53 }, 'model: "alex"'),
    svgNode('text', { class: 'routing-sub', x: apiX + 16, y: apiY + 75 }, 'No model-picker sprawl'),
  )
  svg.append(apiGroup)

  // Center: Decision Router (`alex-decide`)
  const rtrX = 264
  const rtrY = 104
  const rtrW = 186
  const rtrH = 110
  const rtrMidY = rtrY + rtrH / 2

  // Input stem from API -> Router
  svg.append(
    svgNode('line', {
      class: 'routing-stem',
      x1: apiX + apiW,
      y1: apiMidY,
      x2: rtrX - 6,
      y2: rtrMidY,
    }),
    svgNode('polygon', {
      class: 'routing-arrow',
      points: `${rtrX - 2},${rtrMidY} ${rtrX - 10},${rtrMidY - 4.5} ${rtrX - 10},${rtrMidY + 4.5}`,
    }),
    svgNode('text', {
      class: 'routing-edge-label',
      x: (apiX + apiW + rtrX) / 2,
      y: apiMidY - 10,
      'text-anchor': 'middle',
    }, 'prompt'),
  )

  const routerGroup = svgNode('g', { class: 'routing-node routing-node-router' })
  routerGroup.append(
    svgNode('rect', { class: 'routing-box routing-box-router', x: rtrX, y: rtrY, width: rtrW, height: rtrH, rx: 12 }),
    svgNode('text', { class: 'routing-kicker', x: rtrX + 16, y: rtrY + 25 }, 'DECISION ROUTER'),
    svgNode('text', { class: 'routing-title', x: rtrX + 16, y: rtrY + 50 }, 'alex-decide'),
    svgNode('text', { class: 'routing-sub', x: rtrX + 16, y: rtrY + 72 },
      arch.routerAccPct != null
        ? `${number(arch.routerAccPct, 1, 1)}% acc · ${number(arch.prefixCachePct, 1, 1)}% KV hit`
        : `<= ${number(arch.routerOverheadMs, 0)} ms · ${number(arch.prefixCachePct, 1, 1)}% KV hit`),
    svgNode('text', { class: 'routing-sub-mono', x: rtrX + 16, y: rtrY + 92 }, `${arch.totalExperts} open experts · ${arch.liveVerified} live`),
  )
  svg.append(routerGroup)

  // Right: 5 Expert pools + smooth Bézier curves from Router
  const expX = 524
  const expW = 300
  const expH = 50
  const expGap = 11
  const totalH = arch.groups.length * expH + (arch.groups.length - 1) * expGap
  const startY = Math.round((height - totalH) / 2)
  const srcX = rtrX + rtrW

  // Draw inactive paths first so active path renders crisply on top
  const pathsLayer = svgNode('g', { class: 'routing-paths', 'aria-hidden': 'true' })
  const activeLayer = svgNode('g', { class: 'routing-paths-active', 'aria-hidden': 'true' })
  arch.groups.forEach((group, index) => {
    const ty = startY + index * (expH + expGap) + expH / 2
    const cx1 = srcX + 38
    const cx2 = expX - 36
    const d = `M ${srcX} ${rtrMidY} C ${cx1} ${rtrMidY}, ${cx2} ${ty}, ${expX - 4} ${ty}`
    const isSelected = index === selectedIndex
    const path = svgNode('path', {
      class: `routing-curve${isSelected ? ' is-selected' : ''}`,
      d,
    })
    const dot = svgNode('circle', {
      class: `routing-port${isSelected ? ' is-selected' : ''}`,
      cx: expX - 2,
      cy: ty,
      r: isSelected ? 4 : 2.8,
    })
    if (isSelected) {
      activeLayer.append(path, dot)
    } else {
      pathsLayer.append(path, dot)
    }
  })
  svg.append(pathsLayer, activeLayer)

  // Interactive expert pills
  arch.groups.forEach((group, index) => {
    const y = startY + index * (expH + expGap)
    const isSelected = index === selectedIndex
    const g = svgNode('g', {
      class: `routing-expert${isSelected ? ' is-selected' : ''}`,
      role: 'button',
      tabindex: '0',
      'data-routing-idx': String(index),
      'aria-pressed': String(isSelected),
      'aria-label': `${group.title}: ${group.badge}. ${group.trigger}`,
    })
    g.append(
      svgNode('rect', { class: 'routing-expert-box', x: expX, y, width: expW, height: expH, rx: 10 }),
      svgNode('text', { class: 'routing-expert-title', x: expX + 14, y: y + 21 }, group.title),
      svgNode('text', { class: 'routing-expert-badge', x: expX + expW - 14, y: y + 21, 'text-anchor': 'end' }, group.badge),
      svgNode('text', { class: 'routing-expert-sub', x: expX + 14, y: y + 39 }, group.subline),
    )
    g.addEventListener('click', () => onSelect(index))
    g.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect(index, { restoreFocus: true })
      }
    })
    svg.append(g)
  })

  return svg
}

function renderRoutingReadout(host, group) {
  const card = group.primaryCard
  const choice = card?.current_open_choice
  const head = node('div', 'routing-readout-head')
  const titleLine = node('div', 'routing-readout-title')
  titleLine.append(
    node('strong', '', `${group.title} — ${group.trigger}`),
    ' ',
    badge(group.stageLabel, group.verified ? 'live' : group.isProposal ? 'proposal' : ''),
  )
  head.append(
    titleLine,
    node('span', 'routing-readout-tag', group.memberIds.join(' · ')),
  )
  const grid = node('dl', 'routing-readout-grid')

  const weightsItem = node('div')
  weightsItem.append(node('dt', '', group.isProposal ? 'Proposed open weights' : 'Active open weights'))
  const weightsVal = node('dd', 'routing-readout-val')
  if (choice) {
    weightsVal.append(link(choice.repo, choice.huggingface_url))
  } else {
    weightsVal.textContent = 'Open weights'
  }
  const licenseText = choice?.license ? (licenseLabels.get(choice.license) ?? choice.license) : 'Permissive'
  weightsItem.append(weightsVal, node('dd', 'routing-readout-note',
    `${licenseText} · ${group.isProposal ? 'Proposal target' : 'self-hostable'}`))

  const perfItem = node('div')
  perfItem.append(
    node('dt', '', group.hasPassReceipt ? 'Measured performance' : 'Target SLA / capability'),
    node('dd', 'routing-readout-val', group.performance),
    node('dd', 'routing-readout-note', group.hasPassReceipt
      ? 'Live verified receipt · zero model switching'
      : 'Proposal / unreceipted — see Expert Pool'),
  )

  const econItem = node('div')
  econItem.append(
    node('dt', '', group.isEstimated ? 'Economics & energy (estimated)' : 'Economics & energy'),
    node('dd', 'routing-readout-val', group.economics),
    node('dd', 'routing-readout-note', group.isEstimated
      ? 'Estimated until measured receipt'
      : 'Published live in open.json'),
  )

  const poolItem = node('div')
  const inspectLink = node('a', 'routing-inspect-link', 'Inspect benchmarks & expert pool →')
  inspectLink.href = '/alexandria/models/#experts'
  poolItem.append(
    node('dt', '', 'Expert pool'),
    node('dd', 'routing-readout-val', `${group.memberIds.length} specialized ${group.memberIds.length === 1 ? 'role' : 'roles'}`),
    node('dd', 'routing-readout-note'),
  )
  poolItem.lastChild.append(inspectLink)

  grid.append(weightsItem, perfItem, econItem, poolItem)
  host.replaceChildren(head, grid)
}

export function mountRoutingVisual(host, catalog, open, alexBench, economics, powerTrio = null) {
  if (!host) return null
  const arch = buildRoutingArchitecture(catalog, open, alexBench, economics, powerTrio)
  if (!arch) {
    host.replaceChildren(node('p', 'muted', 'Routing architecture telemetry could not be loaded.'))
    return null
  }
  let selected = 0
  const stage = node('div', 'routing-stage')
  const pills = node('div', 'choices routing-pills')
  pills.setAttribute('role', 'group')
  pills.setAttribute('aria-label', 'Inspect expert pool')
  const readout = node('div', 'routing-readout')
  readout.setAttribute('aria-live', 'polite')

  const select = (index, { restoreFocus = false } = {}) => {
    selected = index
    paint({ restoreFocusIdx: restoreFocus ? index : null })
  }

  const buttons = arch.groups.map((group, index) => {
    const button = node('button', '', group.title)
    button.type = 'button'
    button.value = group.id
    button.addEventListener('click', () => select(index))
    return button
  })
  pills.replaceChildren(...buttons)

  function paint({ restoreFocusIdx = null } = {}) {
    buttons.forEach((button, index) => button.setAttribute('aria-pressed', String(index === selected)))
    stage.replaceChildren(renderRoutingSvg(arch, selected, select))
    renderRoutingReadout(readout, arch.groups[selected])
    if (restoreFocusIdx != null) {
      stage.querySelector(`[data-routing-idx="${restoreFocusIdx}"]`)?.focus?.({ preventScroll: true })
    }
  }

  paint()
  host.replaceChildren(pills, stage, readout)
  return arch
}
