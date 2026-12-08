// Local Models & GPU Recipes page (/alexandria/recipes/).
// Hardware-ranked local inference leaderboard paired with dedicated Inference Alex advisor,
// live Cloudflare edge metrics hydration, and clear stay-on-API / rent / buy thresholds.
import {
  hydrateFeedsWithMeta, isGPUCatalog, isRecipeCatalog, loadGPUEconomics, loadRecipes, standardGPUIds,
} from './catalogs.js?v=9ac4aa52'
import { badge, byId, choiceButton, link, node, number, renderLiveMetricsBadge, usd } from './dom.js?v=9ac4aa52'
import { mountRecipesChat } from './recipes-chat.js?v=9ac4aa52'
import { mergeLiveHydration } from './refresh.js?v=9ac4aa52'

const SVG_NS = 'http://www.w3.org/2000/svg'

function svgNode(tag, attrs = {}) {
  const element = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) element.setAttribute(key, String(value))
  }
  return element
}

function inlineBar(pct, variant = 'speed') {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0))
  const svg = svgNode('svg', {
    class: `aa-bar-svg aa-bar-${variant}`,
    viewBox: '0 0 100 6',
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  })
  svg.append(
    svgNode('rect', { class: 'aa-bar-bg', x: 0, y: 0, width: 100, height: 6, rx: 3 }),
    svgNode('rect', { class: 'aa-bar-fill', x: 0, y: 0, width: +clamped.toFixed(1), height: 6, rx: 3 }),
  )
  return svg
}

function copyText(text, button) {
  if (!navigator.clipboard?.writeText) {
    button.textContent = 'Unavailable'
    return
  }
  navigator.clipboard.writeText(text).then(() => {
    const prev = button.textContent
    button.textContent = 'Copied!'
    setTimeout(() => { button.textContent = prev }, 1600)
  }).catch(() => {
    button.textContent = 'Unavailable'
  })
}

function classifyRecipe(recipe) {
  const id = String(recipe?.id ?? '')
  if (id.startsWith('alex-power-trio/')) return 'compound'
  if (id.startsWith('decision-router/')) return 'router'
  if (id.startsWith('fishaudio-drama-3/')) return 'tts'
  if (id.startsWith('stt-ptbr-multistt/')) return 'stt'
  return 'llm'
}

function categoryBadge(category) {
  if (category === 'compound') return ['Power-Trio', 'live']
  if (category === 'router') return ['Decision Router', 'live']
  if (category === 'tts') return ['Voice TTS', 'proposal']
  if (category === 'stt') return ['Telephony STT', 'live']
  return null
}

function shortGpuName(raw) {
  return String(raw ?? '')
    .replace(/NVIDIA GeForce /g, '')
    .replace(/NVIDIA /g, '')
    .replace(/Blackwell Max-Q /g, 'Blackwell ')
    .trim()
}

function shortQuant(raw) {
  const q = String(raw ?? '').trim()
  if (q.startsWith('UD-IQ4_XS')) return 'UD-IQ4_XS'
  if (q.includes('DFlash2')) return 'NVFP4 + DFlash2'
  if (q.includes('Marlin') && q.includes('NVFP4')) return 'NVFP4 (Marlin)'
  if (q.startsWith('NVFP4')) return 'NVFP4'
  if (q.includes('GPTQ-Marlin')) return 'INT4 + BF16'
  return q.length > 28 ? `${q.slice(0, 27).trim()}…` : q
}

function kvLabel(kv) {
  const low = String(kv ?? '').toLowerCase()
  if (!low || low === 'none') return { text: '—', pure: false }
  if (low === 'bf16') return { text: 'Pure BF16', pure: true }
  if (low === 'fp16') return { text: 'Pure FP16', pure: true }
  if (low === 'fp8_e4m3') return { text: 'FP8 KV', pure: false }
  if (low === 'q4_0') return { text: 'Q4_0 KV', pure: false }
  return { text: `${String(kv).toUpperCase()} KV`, pure: false }
}

function bestVerifiedSaturated(metrics) {
  if (!metrics || typeof metrics !== 'object') return { tps: null, slot: null }
  let best = null
  for (const [key, value] of Object.entries(metrics)) {
    const match = /^(?:roofline_\d+_\d+_)?c(\d+)_(?:e2e|steady|out|agg)_tps$/.exec(key)
    if (!match || !Number.isFinite(value) || value <= 0) continue
    const slot = Number(match[1])
    if (!best || slot > best.slot) best = { tps: value, slot }
  }
  if (best) return best
  if (Number.isFinite(metrics.swarm_live_tps) && metrics.swarm_live_tps > 0) {
    return { tps: metrics.swarm_live_tps, slot: Number.isFinite(metrics.swarm_live_slots) ? metrics.swarm_live_slots : null }
  }
  if (Number.isFinite(metrics.peak_e2e_tps) && metrics.peak_e2e_tps > 0) {
    return { tps: metrics.peak_e2e_tps, slot: null }
  }
  return { tps: null, slot: null }
}

function bestVerifiedWhPer1m(metrics) {
  if (!metrics || typeof metrics !== 'object') return null
  if (Number.isFinite(metrics.roofline_1302_384_wh_per_1m_out) && metrics.roofline_1302_384_wh_per_1m_out > 0) {
    return metrics.roofline_1302_384_wh_per_1m_out
  }
  let best = null
  for (const [key, value] of Object.entries(metrics)) {
    const match = /^c(\d+)_wh_per_1m$/.exec(key)
    if (!match || !Number.isFinite(value) || value <= 0) continue
    const slot = Number(match[1])
    if (!best || slot > best.slot) best = { wh: value, slot }
  }
  return best?.wh ?? null
}

function buildRoleStats(category, recipe, vm, { soloTps, satTps, satSlot, whPer1m, rentHr, buyUsd }) {
  const rentBuy = `${rentHr != null ? `${usd(rentHr, 3)}/hr` : '—'} · ${buyUsd != null ? usd(buyUsd, 0) : '—'}`
  const ctxSlots = `${recipe.context_window ? `${Math.round(recipe.context_window / 1024)}K` : '—'} × ${recipe.parallel_slots ?? '—'}`

  if (category === 'compound') {
    return [
      ['Open AA-Mirror', Number.isFinite(vm.open_aa_mirror_3suite_mean_pct)
        ? `${number(vm.open_aa_mirror_3suite_mean_pct, 1, 1)}% (v2 86.9%)`
        : '—'],
      ['Router Acc', Number.isFinite(vm.live_router_acc_84prompts_pct)
        ? `${number(vm.live_router_acc_84prompts_pct, 1, 1)}% (${number(vm.live_router_p50_ms, 1, 1)} ms)`
        : '—'],
      ['MM Prefix Hit', Number.isFinite(vm.live_mm_unseen_png_prefix_hit_pct)
        ? `${number(vm.live_mm_unseen_png_prefix_hit_pct, 0)}% unseen PNG`
        : '—'],
      ['Rent / Buy', rentBuy],
      ['Context × Slots', ctxSlots],
    ]
  }

  if (category === 'router') {
    const p50 = vm.isolated_p50_ms ?? vm.live_p50_ms_fla ?? null
    const vram = vm.peak_vram_gib ?? vm.vram_gib ?? null
    const inv = vm.order_invariance_pct
    return [
      ['Accuracy (Std/Shuf)', Number.isFinite(vm.acc_std_pct)
        ? `${number(vm.acc_std_pct, 1, 1)}% / ${number(vm.acc_shuf_pct ?? vm.acc_std_pct, 1, 1)}%`
        : '—'],
      ['Latency p50', p50 != null ? `${number(p50, 1, 1)} ms` : '—'],
      ['Order Inv / VRAM', `${Number.isFinite(inv) ? `${number(inv, 1, 1)}%` : '—'} · ${vram != null ? `${number(vram, 2, 1)} GiB` : '—'}`],
      ['Rent / Buy', rentBuy],
      ['Context × Slots', ctxSlots],
    ]
  }

  if (category === 'tts') {
    return [
      ['First Audio p50', Number.isFinite(vm.c1_ttfa_p50_ms) ? `${number(vm.c1_ttfa_p50_ms, 1, 1)} ms` : '—'],
      ['Throughput', Number.isFinite(vm.c16_aggregate_x_realtime) ? `${number(vm.c16_aggregate_x_realtime, 1, 1)}× RT (c=16)` : '—'],
      ['Energy / 1k s', Number.isFinite(vm.c16_wh_per_1000_audio_s) ? `${number(vm.c16_wh_per_1000_audio_s, 2, 2)} Wh` : '—'],
      ['Rent / Buy', rentBuy],
      ['Audio × Slots', `${vm.sample_rate_hz ? `${number(vm.sample_rate_hz / 1000, 1, 1)} kHz` : '44.1 kHz'} × ${recipe.parallel_slots ?? '—'}`],
    ]
  }

  if (category === 'stt') {
    return [
      ['Parakeet p50', Number.isFinite(vm.parakeet_g711_p50_ms)
        ? `${number(vm.parakeet_g711_p50_ms, 1, 1)} ms (${number(vm.parakeet_g711_pt_itn_wer_pct, 2, 2)}% WER)`
        : '—'],
      ['4-Way PT-BR WER', Number.isFinite(vm['4way_consolidator_g711_pt_itn_wer_pct'])
        ? `${number(vm['4way_consolidator_g711_pt_itn_wer_pct'], 2, 2)}% ITN-WER`
        : '—'],
      ['Entity Accuracy', Number.isFinite(vm.entity_slot_acc_itn_pct)
        ? `${number(vm.entity_slot_acc_itn_pct, 0)}% · < 4 GiB`
        : '—'],
      ['Rent / Buy', rentBuy],
      ['Pipeline', `${recipe.parallel_slots ?? 4} engines · G.711`],
    ]
  }

  return [
    ['Solo decode', soloTps != null ? `${number(soloTps, 1, 1)} tok/s` : '—'],
    ['Saturated', satTps != null ? `${number(satTps, 0)} tok/s${satSlot ? ` (c=${satSlot})` : ''}` : '—'],
    ['Energy / 1M', whPer1m != null ? `${number(whPer1m, 1, 1)} Wh` : '—'],
    ['Rent / Buy', rentBuy],
    ['Context × Slots', ctxSlots],
  ]
}

function specialistHighlight(category, vm) {
  if (category === 'compound') {
    return Number.isFinite(vm.open_aa_mirror_3suite_mean_pct)
      ? `AA-Mirror ${number(vm.open_aa_mirror_3suite_mean_pct, 1, 1)}% (v2 86.9%)`
      : 'Clean Power-Trio'
  }
  if (category === 'tts') {
    return Number.isFinite(vm.c1_ttfa_p50_ms)
      ? `${number(vm.c1_ttfa_p50_ms, 1, 1)} ms TTFA · ${Number.isFinite(vm.c16_aggregate_x_realtime) ? `${number(vm.c16_aggregate_x_realtime, 1, 1)}× RT` : '44.1 kHz'}`
      : 'Streaming TTS'
  }
  if (category === 'router') {
    const p50 = vm.isolated_p50_ms ?? vm.live_p50_ms_fla
    return Number.isFinite(vm.acc_std_pct)
      ? `${number(vm.acc_std_pct, 1, 1)}% acc · ${p50 != null ? `${number(p50, 1, 1)} ms` : '—'}`
      : 'Decision Router'
  }
  if (category === 'stt') {
    return Number.isFinite(vm['4way_consolidator_g711_pt_itn_wer_pct'])
      ? `${number(vm['4way_consolidator_g711_pt_itn_wer_pct'], 2, 2)}% WER · <4 GiB`
      : 'Telephony STT'
  }
  return null
}

export function buildRecipeDirectory(recipeCatalog, economics) {
  const recipes = Array.isArray(recipeCatalog?.recipes) ? recipeCatalog.recipes : []
  const econById = new Map((economics?.entries ?? []).map(entry => [entry.recipe_id, entry]))
  const gpus = economics?.gpus ?? {}
  const standardSet = new Set(standardGPUIds(economics))

  return recipes.map(recipe => {
    const category = classifyRecipe(recipe)
    const econ = econById.get(recipe.id) ?? null
    const gpuSlug = recipe.hardware?.gpu_slug ?? econ?.gpu ?? ''
    const gpuInfo = gpus[gpuSlug] ?? null
    const decodePoints = econ?.measured?.decode_tps ?? {}
    const vm = recipe.verified_metrics ?? {}
    const soloTps = decodePoints['1']
      ?? vm.c1_decode_tps
      ?? vm.roofline_1302_384_c1_usr_tps
      ?? vm.c1_code_dec_tps
      ?? vm.c1_code_en_tps
      ?? vm.c1_chat_en_tps
      ?? null
    const econSatSlot = Object.keys(decodePoints).map(Number).filter(Number.isFinite).sort((a, b) => b - a)[0]
    const fallbackSat = bestVerifiedSaturated(vm)
    const satSlot = econSatSlot ?? fallbackSat.slot
    const satTps = econSatSlot != null ? decodePoints[String(econSatSlot)] : fallbackSat.tps
    const satWatts = econ?.measured?.wall_watts?.saturated ?? vm.c128_gpu_watts ?? vm.c64_gpu_watts ?? null
    const whPer1m = Number.isFinite(satWatts) && Number.isFinite(satTps) && satTps > 0
      ? +((satWatts * 1e6) / (satTps * 3600)).toFixed(1)
      : bestVerifiedWhPer1m(vm)
    const isStandard = standardSet.has(gpuSlug)
    const rentHr = Number.isFinite(vm.cloud_rent_usd_per_hr) ? vm.cloud_rent_usd_per_hr : (gpuInfo?.rent_usd_per_hr ?? null)
    const buyUsd = gpuInfo?.config_price_usd ?? null
    const vramGib = recipe.hardware?.vram_gib_total ?? gpuInfo?.vram_gib_total ?? null
    const kv = kvLabel(recipe.kv_quant)
    const stats = buildRoleStats(category, recipe, vm, { soloTps, satTps, satSlot, whPer1m, rentHr, buyUsd })
    const ctxSlots = recipe.context_window
      ? `${Math.round(recipe.context_window / 1024)}K${recipe.parallel_slots ? ` × ${recipe.parallel_slots}` : ''}`
      : '—'
    return {
      id: recipe.id,
      category,
      gpuSlug,
      gpuName: recipe.hardware?.gpus ?? gpuInfo?.name ?? gpuSlug,
      shortGpu: shortGpuName(recipe.hardware?.gpus ?? gpuInfo?.name ?? gpuSlug),
      arch: recipe.hardware?.arch ?? gpuInfo?.arch ?? '',
      vramGib,
      engine: recipe.engine,
      badgeText: recipe.badge,
      weightsQuant: recipe.weights_quant,
      shortQuant: shortQuant(recipe.weights_quant),
      kvQuant: recipe.kv_quant,
      kvText: kv.text,
      pureKv: kv.pure,
      contextWindow: recipe.context_window,
      parallelSlots: recipe.parallel_slots,
      ctxSlots,
      vision: Boolean(recipe.vision),
      isStandard,
      isSpecialist: category !== 'llm' || recipe.id.includes('voice'),
      roleHighlight: specialistHighlight(category, vm),
      soloTps,
      satTps,
      satSlot: satSlot ?? recipe.parallel_slots ?? null,
      whPer1m,
      rentHr,
      buyUsd,
      stats,
      deployCmd: recipe.deploy_cmd ?? null,
      agentPrompt: recipe.agent_prompt ?? null,
      recipeUrl: recipe.recipe_card_url ?? null,
      benchUrl: recipe.benchmarks_url ?? null,
      searchable: [
        recipe.id, recipe.hardware?.gpus, recipe.hardware?.arch, recipe.engine, recipe.weights_quant,
        recipe.kv_quant, kv.text, recipe.badge, category,
        vramGib ? `${vramGib}gb` : '',
        recipe.vision ? 'vision multimodal' : '',
      ].join(' ').toLowerCase(),
    }
  })
}

export function filterRecipeDirectory(items, { filter = 'all', query = '' } = {}) {
  const q = String(query ?? '').toLowerCase().trim()
  return items.filter(item => {
    if (filter === 'vram32' && item.vramGib !== 32) return false
    if (filter === 'vram48_64' && !(item.vramGib >= 48 && item.vramGib <= 64)) return false
    if (filter === 'vram80_96' && !(item.vramGib >= 80 && item.vramGib <= 96)) return false
    if (filter === 'vram180' && !(item.vramGib >= 180)) return false
    if (filter === 'purekv' && !item.pureKv) return false
    if (filter === 'standard' && !item.isStandard) return false
    if (filter === 'sglang' && !String(item.engine ?? '').toLowerCase().includes('sglang')) return false
    if (filter === 'strata' && !String(item.engine ?? '').toLowerCase().includes('strata')) return false
    if (filter === 'specialist' && !item.isSpecialist) return false
    if (filter === 'vision' && !item.vision) return false
    return !q || item.searchable.includes(q)
  })
}

export function sortRecipeDirectory(items, sortKey = 'solo') {
  const cmpNum = (a, b, asc = false) => {
    const aOk = Number.isFinite(a)
    const bOk = Number.isFinite(b)
    if (!aOk && !bOk) return 0
    if (!aOk) return 1
    if (!bOk) return -1
    return asc ? a - b : b - a
  }
  return [...items].sort((a, b) => {
    let diff = 0
    if (sortKey === 'swarm') {
      diff = cmpNum(a.satTps, b.satTps, false) || cmpNum(a.soloTps, b.soloTps, false)
    } else if (sortKey === 'energy') {
      diff = cmpNum(a.whPer1m, b.whPer1m, true) || cmpNum(a.satTps, b.satTps, false)
    } else if (sortKey === 'rent') {
      diff = cmpNum(a.rentHr, b.rentHr, true) || cmpNum(a.soloTps, b.soloTps, false)
    } else if (sortKey === 'buy') {
      diff = cmpNum(a.buyUsd, b.buyUsd, true) || cmpNum(a.soloTps, b.soloTps, false)
    } else if (sortKey === 'vram') {
      diff = cmpNum(a.vramGib, b.vramGib, true) || cmpNum(a.soloTps, b.soloTps, false)
    } else {
      diff = cmpNum(a.soloTps, b.soloTps, false) || cmpNum(a.satTps, b.satTps, false)
    }
    return diff || a.id.localeCompare(b.id)
  })
}

function askPromptForRecipe(item) {
  return `Walk me through recipe ${item.id} (${item.shortGpu}, ${item.engine}, ${item.kvText}): expected speed, VRAM headroom, exact launch steps, and whether a better recipe fits this hardware.`
}

function recipeTableRow(item, rank, { maxSolo, maxSat, onAsk }) {
  const tr = node('tr', `aa-row recipe-rank-row${rank <= 3 ? ' is-top-rank' : ''}`)
  tr.dataset.recipeId = item.id
  tr.dataset.category = item.category

  // 1. Rank
  const rankCell = node('td', 'rcp-col-rank')
  rankCell.dataset.label = 'Rank'
  rankCell.append(node('span', `rcp-rank-pill${rank <= 3 ? ` rank-${rank}` : ''}`, `#${rank}`))

  // 2. Hardware & VRAM
  const hwCell = node('th', 'rcp-col-hw')
  hwCell.scope = 'row'
  const hwTitle = node('div', 'rcp-hw-title')
  hwTitle.append(node('strong', '', item.shortGpu))
  const catBadge = categoryBadge(item.category)
  if (catBadge) hwTitle.append(' ', badge(catBadge[0], catBadge[1]))
  const hwSub = node('div', 'aa-model-sub')
  const metaParts = [
    item.vramGib ? `${item.vramGib} GB VRAM` : '',
    item.arch || '',
    item.isStandard ? 'Single-GPU' : '',
  ].filter(Boolean)
  hwSub.textContent = metaParts.join(' · ')
  hwCell.append(hwTitle, hwSub)

  // 3. Engine, Weights & KV
  const stackCell = node('td', 'rcp-col-stack')
  stackCell.dataset.label = 'Engine & KV'
  const stackTop = node('div', 'rcp-stack-top')
  stackTop.append(node('span', 'rcp-engine-name', item.engine), ' · ', node('span', 'rcp-quant', item.shortQuant))
  const stackBadges = node('div', 'rcp-stack-badges')
  if (item.kvText !== '—') stackBadges.append(badge(item.kvText, item.pureKv ? 'live' : 'neutral'))
  if (item.vision) stackBadges.append(badge('Vision', 'proposal'))
  stackCell.append(stackTop, stackBadges)

  // 4. Solo c=1 tok/s
  const soloCell = node('td', 'aa-col-num')
  soloCell.dataset.label = 'Solo (c=1)'
  if (item.soloTps != null) {
    const pct = maxSolo > 0 ? (item.soloTps / maxSolo) * 100 : 0
    soloCell.append(
      node('span', 'aa-val', `${number(item.soloTps, 1, 1)} tok/s`),
      inlineBar(pct, rank === 1 ? 'alex' : 'speed'),
    )
  } else if (item.roleHighlight) {
    soloCell.append(node('span', 'aa-sub rcp-role-note', item.roleHighlight))
  } else {
    soloCell.append(node('span', 'aa-val aa-na', '—'))
  }

  // 5. Swarm tok/s
  const satCell = node('td', 'aa-col-num')
  satCell.dataset.label = 'Swarm'
  if (item.satTps != null) {
    const pct = maxSat > 0 ? Math.max(4, (Math.sqrt(item.satTps) / Math.sqrt(maxSat)) * 100) : 0
    satCell.append(
      node('span', 'aa-val', `${number(item.satTps, 0)} tok/s`),
      inlineBar(pct, 'intel'),
    )
    if (item.satSlot) satCell.append(node('span', 'aa-sub', `c=${item.satSlot}`))
  } else {
    satCell.append(node('span', 'aa-val aa-na', '—'))
  }

  // 6. Energy (Wh/1M) & Context
  const energyCell = node('td', 'aa-col-num')
  energyCell.dataset.label = 'Energy / Context'
  energyCell.append(
    node('span', `aa-val${item.whPer1m != null && item.whPer1m <= 35 ? ' is-best' : ''}`,
      item.whPer1m != null ? `${number(item.whPer1m, 1, 1)} Wh` : '—'),
    node('span', 'aa-sub', item.ctxSlots),
  )

  // 7. Rent / Buy
  const priceCell = node('td', 'aa-col-num')
  priceCell.dataset.label = 'Rent / Buy'
  priceCell.append(
    node('span', 'aa-val', item.rentHr != null ? `${usd(item.rentHr, 2)}/hr` : '—'),
    node('span', 'aa-sub', item.buyUsd != null ? usd(item.buyUsd, 0) : '—'),
  )

  // 8. Actions
  const actCell = node('td', 'rcp-col-actions')
  actCell.dataset.label = 'Actions'
  const actWrap = node('div', 'rcp-actions')
  const copySource = item.deployCmd ?? item.agentPrompt
  if (copySource) {
    const copyBtn = node('button', 'rcp-act-btn', item.deployCmd ? 'Copy cmd' : 'Copy prompt')
    copyBtn.type = 'button'
    copyBtn.addEventListener('click', () => copyText(copySource, copyBtn))
    actWrap.append(copyBtn)
  }
  const askBtn = node('button', 'rcp-act-btn is-ask', 'Ask Alex')
  askBtn.type = 'button'
  askBtn.addEventListener('click', () => onAsk(askPromptForRecipe(item)))
  actWrap.append(askBtn)
  if (item.recipeUrl) {
    const cardLink = link('Card ↗', item.recipeUrl)
    cardLink.className = 'rcp-card-link'
    actWrap.append(cardLink)
  }
  actCell.append(actWrap)

  tr.append(rankCell, hwCell, stackCell, soloCell, satCell, energyCell, priceCell, actCell)
  return tr
}

function recipeCard(item, { onAsk }) {
  const card = node('article', `recipe-card${item.isStandard ? ' is-standard' : ''}`)
  card.dataset.recipeId = item.id
  card.dataset.category = item.category

  const head = node('div', 'recipe-card-head')
  const titleWrap = node('div')
  const kvPart = item.kvText !== '—' ? ` · ${item.kvText}` : ''
  titleWrap.append(
    node('p', 'recipe-engine', `${item.engine} · ${item.shortQuant}${kvPart}`),
    node('h3', '', item.gpuName),
  )
  const badges = node('div', 'badges')
  const catBadge = categoryBadge(item.category)
  if (catBadge) badges.append(badge(catBadge[0], catBadge[1]))
  if (item.vramGib) badges.append(badge(`${item.vramGib} GB VRAM`))
  if (item.pureKv) badges.append(badge(item.kvText, 'live'))
  if (item.vision) badges.append(badge('Vision', 'proposal'))
  head.append(titleWrap, badges)

  const stats = node('dl', 'recipe-stats')
  for (const [label, value] of item.stats) {
    const wrap = node('div')
    wrap.append(node('dt', '', label), node('dd', '', value))
    stats.append(wrap)
  }

  const foot = node('div', 'recipe-foot')
  const links = node('div', 'exp-links')
  if (item.recipeUrl) links.append(link('Recipe Card', item.recipeUrl))
  if (item.benchUrl && item.benchUrl !== item.recipeUrl) links.append(link('Hardware Benchmarks', item.benchUrl))
  const btnGroup = node('div', 'rcp-actions')
  const copySource = item.deployCmd ?? item.agentPrompt
  if (copySource) {
    const copyBtn = node('button', 'recipe-copy-btn', item.deployCmd ? 'Copy deploy command' : 'Copy agent recipe')
    copyBtn.type = 'button'
    copyBtn.addEventListener('click', () => copyText(copySource, copyBtn))
    btnGroup.append(copyBtn)
  }
  const askBtn = node('button', 'recipe-copy-btn is-ask', 'Ask Alex')
  askBtn.type = 'button'
  askBtn.addEventListener('click', () => onAsk(askPromptForRecipe(item)))
  btnGroup.append(askBtn)
  foot.append(links, btnGroup)

  card.append(head, stats, foot)
  return card
}

const SORT_OPTIONS = [
  ['solo', 'Solo Speed (tok/s)'],
  ['swarm', 'Swarm (tok/s)'],
  ['energy', 'Lowest Energy (Wh/1M)'],
  ['rent', 'Lowest Rent ($/hr)'],
  ['buy', 'Lowest CapEx ($)'],
  ['vram', 'VRAM (Low → High)'],
]

export async function mountRecipes() {
  const recipesChat = mountRecipesChat()
  const [recipeCatalog, economics] = await Promise.all([loadRecipes(), loadGPUEconomics()])
  const state = { recipeCatalog, economics }
  let allItems = buildRecipeDirectory(recipeCatalog, economics)

  const filterHost = byId('recipe-filters')
  const sortHost = byId('recipe-sort')
  const viewHost = byId('recipe-view-tabs')
  const searchInput = byId('recipe-search')
  const tableWrap = byId('recipes-table-wrap')
  const tableBody = byId('recipes-table-body')
  const gridHost = byId('recipes-grid')
  const countHost = byId('recipes-count')
  const statusHost = byId('recipes-status')

  let activeFilter = 'all'
  let activeSort = 'solo'
  let activeView = 'table'

  function rebuildFilters() {
    const filters = [
      ['all', `All (${allItems.length})`],
      ['vram32', `32 GB Consumer (${allItems.filter(i => i.vramGib === 32).length})`],
      ['vram48_64', `48–64 GB (${allItems.filter(i => i.vramGib >= 48 && i.vramGib <= 64).length})`],
      ['vram80_96', `80–96 GB (${allItems.filter(i => i.vramGib >= 80 && i.vramGib <= 96).length})`],
      ['vram180', `180 GB (${allItems.filter(i => i.vramGib >= 180).length})`],
      ['purekv', `Pure BF16/FP16 KV (${allItems.filter(i => i.pureKv).length})`],
      ['vision', `Vision (${allItems.filter(i => i.vision).length})`],
      ['specialist', `Specialists (${allItems.filter(i => i.isSpecialist).length})`],
    ]
    filterHost.replaceChildren(...filters.map(([id, label]) => choiceButton(label, id)))
  }

  function rebuildSortAndView() {
    if (sortHost) {
      sortHost.replaceChildren(...SORT_OPTIONS.map(([id, label]) => choiceButton(label, id)))
    }
    if (viewHost) {
      viewHost.replaceChildren(
        choiceButton('Ranked Table', 'table'),
        choiceButton('Recipe Cards', 'cards'),
      )
    }
  }

  function render() {
    const filtered = filterRecipeDirectory(allItems, { filter: activeFilter, query: searchInput.value })
    const shown = sortRecipeDirectory(filtered, activeSort)

    for (const button of filterHost.children) {
      button.setAttribute('aria-pressed', String(button.value === activeFilter))
    }
    for (const button of sortHost?.children ?? []) {
      button.setAttribute('aria-pressed', String(button.value === activeSort))
    }
    for (const button of viewHost?.children ?? []) {
      button.setAttribute('aria-pressed', String(button.value === activeView))
    }

    const maxSolo = Math.max(...shown.map(i => i.soloTps ?? 0), 1)
    const maxSat = Math.max(...shown.map(i => i.satTps ?? 0), 1)

    if (tableWrap && tableBody) {
      tableWrap.hidden = activeView !== 'table'
      if (activeView === 'table') {
        if (shown.length) {
          tableBody.replaceChildren(
            ...shown.map((item, idx) => recipeTableRow(item, idx + 1, {
              maxSolo,
              maxSat,
              onAsk: prompt => recipesChat.ask(prompt),
            })),
          )
        } else {
          const tr = node('tr')
          const td = node('td', 'muted', 'No GPU recipes match this filter. Ask Inference Alex above for your hardware!')
          td.colSpan = 8
          tr.append(td)
          tableBody.replaceChildren(tr)
        }
      }
    }

    if (gridHost) {
      gridHost.hidden = activeView !== 'cards'
      if (activeView === 'cards') {
        if (shown.length) {
          gridHost.replaceChildren(...shown.map(item => recipeCard(item, { onAsk: prompt => recipesChat.ask(prompt) })))
        } else {
          gridHost.replaceChildren(node('p', 'muted', 'No GPU recipes match this filter. Try another VRAM tier or ask Inference Alex above.'))
        }
      }
    }

    const sortLabel = SORT_OPTIONS.find(([id]) => id === activeSort)?.[1] ?? 'Solo Speed'
    countHost.textContent = `${shown.length} of ${allItems.length} verified GPU recipes · ranked by ${sortLabel}`
  }

  filterHost.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    activeFilter = button.value
    render()
  })
  sortHost?.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    activeSort = button.value
    render()
  })
  viewHost?.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    activeView = button.value
    render()
  })
  searchInput.addEventListener('input', render)

  rebuildFilters()
  rebuildSortAndView()
  byId('recipes-controls').hidden = false
  if (statusHost) statusHost.hidden = true
  render()

  const liveHost = byId('live-metrics-status')
  renderLiveMetricsBadge(liveHost, { source: 'bundled', timestampUtc: recipeCatalog.updated_at ?? economics.updated_at })
  hydrateFeedsWithMeta({
    recipeCatalog: { feed: 'recipes', valid: isRecipeCatalog },
    economics: { feed: 'gpu-economics', valid: isGPUCatalog },
  }).then(res => {
    if (!res) return
    Object.assign(state, mergeLiveHydration(state, res.data))
    allItems = buildRecipeDirectory(state.recipeCatalog, state.economics)
    rebuildFilters()
    render()
    renderLiveMetricsBadge(liveHost, { source: 'live', timestampUtc: res.meta.timestampUtc })
  }).catch(() => {})
}
