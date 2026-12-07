// Local Models & GPU Recipes page (/alexandria/recipes/).
// Hardware SKU names live here (and in /alexandria/calculator/), paired with clear decision
// thresholds answering whether it is time to stay on API, rent a dedicated GPU, or buy local.
import {
  hydrateFeedsWithMeta, isGPUCatalog, isRecipeCatalog, loadGPUEconomics, loadRecipes, standardGPUIds,
} from './catalogs.js?v=820ac392'
import { badge, byId, choiceButton, link, node, number, renderLiveMetricsBadge, usd } from './dom.js?v=820ac392'
import { mergeLiveHydration } from './refresh.js?v=820ac392'

function copyText(text, button) {
  if (!navigator.clipboard?.writeText) {
    button.textContent = 'Copy unavailable'
    return
  }
  navigator.clipboard.writeText(text).then(() => {
    const prev = button.textContent
    button.textContent = 'Copied!'
    setTimeout(() => { button.textContent = prev }, 1600)
  }).catch(() => {
    button.textContent = 'Copy unavailable'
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
      ['Live 4-Domain', Number.isFinite(vm.live_4domain_mean_pct)
        ? `${number(vm.live_4domain_mean_pct, 1, 1)}% (+${number(vm.live_gain_pp, 1, 1)} pp)`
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
    const stats = buildRoleStats(category, recipe, vm, { soloTps, satTps, satSlot, whPer1m, rentHr, buyUsd })
    return {
      id: recipe.id,
      category,
      gpuSlug,
      gpuName: recipe.hardware?.gpus ?? gpuInfo?.name ?? gpuSlug,
      arch: recipe.hardware?.arch ?? gpuInfo?.arch ?? '',
      vramGib: recipe.hardware?.vram_gib_total ?? gpuInfo?.vram_gib_total ?? null,
      engine: recipe.engine,
      badgeText: recipe.badge,
      weightsQuant: recipe.weights_quant,
      kvQuant: recipe.kv_quant,
      contextWindow: recipe.context_window,
      parallelSlots: recipe.parallel_slots,
      vision: Boolean(recipe.vision),
      isStandard,
      isSpecialist: category !== 'llm' || recipe.id.includes('voice'),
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
        recipe.id, recipe.hardware?.gpus, recipe.engine, recipe.weights_quant,
        recipe.kv_quant, recipe.badge, category, recipe.vision ? 'vision multimodal' : '',
      ].join(' ').toLowerCase(),
    }
  })
}

function recipeCard(item) {
  const card = node('article', `recipe-card${item.isStandard ? ' is-standard' : ''}`)
  card.dataset.recipeId = item.id
  card.dataset.category = item.category

  const head = node('div', 'recipe-card-head')
  const titleWrap = node('div')
  const kvPart = item.kvQuant && item.kvQuant !== 'none' ? ` · ${String(item.kvQuant).toUpperCase()} KV` : ''
  titleWrap.append(
    node('p', 'recipe-engine', `${item.engine} · ${item.weightsQuant}${kvPart}`),
    node('h3', '', item.gpuName),
  )
  const badges = node('div', 'badges')
  const catBadge = categoryBadge(item.category)
  if (catBadge) badges.append(badge(catBadge[0], catBadge[1]))
  if (item.vramGib) badges.append(badge(`${item.vramGib} GB VRAM`))
  if (item.isStandard) badges.append(badge('Single-GPU', 'live'))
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
  if (item.benchUrl) links.append(link('Hardware Benchmarks', item.benchUrl))
  const copySource = item.deployCmd ?? item.agentPrompt
  if (copySource) {
    const copyBtn = node('button', 'recipe-copy-btn', item.deployCmd ? 'Copy deploy command' : 'Copy agent recipe')
    copyBtn.type = 'button'
    copyBtn.addEventListener('click', () => copyText(copySource, copyBtn))
    foot.append(links, copyBtn)
  } else {
    foot.append(links)
  }

  card.append(head, stats, foot)
  return card
}

export async function mountRecipes() {
  const [recipeCatalog, economics] = await Promise.all([loadRecipes(), loadGPUEconomics()])
  const state = { recipeCatalog, economics }
  let allItems = buildRecipeDirectory(recipeCatalog, economics)
  const filterHost = byId('recipe-filters')
  const searchInput = byId('recipe-search')
  const gridHost = byId('recipes-grid')
  const countHost = byId('recipes-count')
  const statusHost = byId('recipes-status')

  let activeFilter = 'all'

  function rebuildFilters() {
    const filters = [
      ['all', `All recipes (${allItems.length})`],
      ['standard', `Single-GPU (${allItems.filter(i => i.isStandard).length})`],
      ['multi', `Datacenter & Multi-GPU (${allItems.filter(i => !i.isStandard).length})`],
      ['sglang', `SGLang (${allItems.filter(i => i.engine.toLowerCase().includes('sglang')).length})`],
      ['strata', `Strata (${allItems.filter(i => i.engine.toLowerCase().includes('strata')).length})`],
      ['specialist', `Voice, Routers & Trio (${allItems.filter(i => i.isSpecialist).length})`],
      ['vision', `Vision (${allItems.filter(i => i.vision).length})`],
    ]
    filterHost.replaceChildren(...filters.map(([id, label]) => choiceButton(label, id)))
  }

  function render() {
    const query = searchInput.value.toLowerCase().trim()
    const shown = allItems.filter(item => {
      if (activeFilter === 'standard' && !item.isStandard) return false
      if (activeFilter === 'multi' && item.isStandard) return false
      if (activeFilter === 'sglang' && !item.engine.toLowerCase().includes('sglang')) return false
      if (activeFilter === 'strata' && !item.engine.toLowerCase().includes('strata')) return false
      if (activeFilter === 'specialist' && !item.isSpecialist) return false
      if (activeFilter === 'vision' && !item.vision) return false
      return !query || item.searchable.includes(query)
    })
    for (const button of filterHost.children) {
      button.setAttribute('aria-pressed', String(button.value === activeFilter))
    }
    if (shown.length) {
      gridHost.replaceChildren(...shown.map(recipeCard))
    } else {
      gridHost.replaceChildren(node('p', 'muted', 'No GPU recipes match this filter. Try another engine or search term.'))
    }
    countHost.textContent = `${shown.length} of ${allItems.length} verified GPU recipes`
  }

  filterHost.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    activeFilter = button.value
    render()
  })
  searchInput.addEventListener('input', render)

  rebuildFilters()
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
