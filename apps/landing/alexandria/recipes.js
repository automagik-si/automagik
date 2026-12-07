// Local Models & GPU Recipes page (/alexandria/recipes/).
// Hardware SKU names live here (and in /alexandria/calculator/), paired with clear decision
// thresholds answering whether it is time to stay on API, rent a dedicated GPU, or buy local.
import { loadGPUEconomics, loadRecipes, standardGPUIds } from './catalogs.js?v=1ace4018'
import { badge, byId, choiceButton, link, node, number, usd } from './dom.js?v=1ace4018'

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

function bestVerifiedSaturated(metrics) {
  if (!metrics || typeof metrics !== 'object') return { tps: null, slot: null }
  let best = null
  for (const [key, value] of Object.entries(metrics)) {
    const match = /^c(\d+)_(?:e2e|steady)_tps$/.exec(key)
    if (!match || !Number.isFinite(value) || value <= 0) continue
    const slot = Number(match[1])
    if (!best || slot > best.slot) best = { tps: value, slot }
  }
  if (best) return best
  if (Number.isFinite(metrics.swarm_live_tps) && metrics.swarm_live_tps > 0) {
    return { tps: metrics.swarm_live_tps, slot: Number.isFinite(metrics.swarm_live_slots) ? metrics.swarm_live_slots : null }
  }
  return { tps: null, slot: null }
}

function bestVerifiedWhPer1m(metrics) {
  if (!metrics || typeof metrics !== 'object') return null
  let best = null
  for (const [key, value] of Object.entries(metrics)) {
    const match = /^c(\d+)_wh_per_1m$/.exec(key)
    if (!match || !Number.isFinite(value) || value <= 0) continue
    const slot = Number(match[1])
    if (!best || slot > best.slot) best = { wh: value, slot }
  }
  return best?.wh ?? null
}

export function buildRecipeDirectory(recipeCatalog, economics) {
  const recipes = Array.isArray(recipeCatalog?.recipes) ? recipeCatalog.recipes : []
  const econById = new Map((economics?.entries ?? []).map(entry => [entry.recipe_id, entry]))
  const gpus = economics?.gpus ?? {}
  const standardSet = new Set(standardGPUIds(economics))

  return recipes.map(recipe => {
    const econ = econById.get(recipe.id) ?? null
    const gpuSlug = recipe.hardware?.gpu_slug ?? econ?.gpu ?? ''
    const gpuInfo = gpus[gpuSlug] ?? null
    const decodePoints = econ?.measured?.decode_tps ?? {}
    const vm = recipe.verified_metrics ?? {}
    const soloTps = decodePoints['1']
      ?? vm.c1_decode_tps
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
    return {
      id: recipe.id,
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
      soloTps,
      satTps,
      satSlot: satSlot ?? recipe.parallel_slots ?? null,
      whPer1m,
      rentHr: gpuInfo?.rent_usd_per_hr ?? null,
      buyUsd: gpuInfo?.config_price_usd ?? null,
      deployCmd: recipe.deploy_cmd ?? null,
      agentPrompt: recipe.agent_prompt ?? null,
      recipeUrl: recipe.recipe_card_url ?? null,
      benchUrl: recipe.benchmarks_url ?? null,
      searchable: [
        recipe.id, recipe.hardware?.gpus, recipe.engine, recipe.weights_quant,
        recipe.kv_quant, recipe.badge, recipe.vision ? 'vision multimodal' : '',
      ].join(' ').toLowerCase(),
    }
  })
}

function recipeCard(item) {
  const card = node('article', `recipe-card${item.isStandard ? ' is-standard' : ''}`)
  card.dataset.recipeId = item.id

  const head = node('div', 'recipe-card-head')
  const titleWrap = node('div')
  titleWrap.append(
    node('p', 'recipe-engine', `${item.engine} · ${item.weightsQuant} · ${String(item.kvQuant ?? '').toUpperCase()} KV`),
    node('h3', '', item.gpuName),
  )
  const badges = node('div', 'badges')
  if (item.vramGib) badges.append(badge(`${item.vramGib} GB VRAM`))
  if (item.isStandard) badges.append(badge('Single-GPU', 'live'))
  if (item.vision) badges.append(badge('Vision', 'proposal'))
  head.append(titleWrap, badges)

  const stats = node('dl', 'recipe-stats')
  const stat = (label, value) => {
    const wrap = node('div')
    wrap.append(node('dt', '', label), node('dd', '', value))
    return wrap
  }
  stats.append(
    stat('Solo decode', item.soloTps != null ? `${number(item.soloTps, 1, 1)} tok/s` : '—'),
    stat('Saturated', item.satTps != null ? `${number(item.satTps, 0)} tok/s${item.satSlot ? ` (c=${item.satSlot})` : ''}` : '—'),
    stat('Energy / 1M', item.whPer1m != null ? `${number(item.whPer1m, 1, 1)} Wh` : '—'),
    stat('Rent / Buy', `${item.rentHr != null ? `${usd(item.rentHr, 3)}/hr` : '—'} · ${item.buyUsd != null ? usd(item.buyUsd, 0) : '—'}`),
    stat('Context × Slots', `${item.contextWindow ? `${Math.round(item.contextWindow / 1024)}K` : '—'} × ${item.parallelSlots ?? '—'}`),
  )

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
  const allItems = buildRecipeDirectory(recipeCatalog, economics)
  const filterHost = byId('recipe-filters')
  const searchInput = byId('recipe-search')
  const gridHost = byId('recipes-grid')
  const countHost = byId('recipes-count')
  const statusHost = byId('recipes-status')

  let activeFilter = 'all'

  const filters = [
    ['all', `All recipes (${allItems.length})`],
    ['standard', `Single-GPU (${allItems.filter(i => i.isStandard).length})`],
    ['multi', `Multi-GPU & Datacenter (${allItems.filter(i => !i.isStandard).length})`],
    ['sglang', `SGLang (${allItems.filter(i => i.engine.toLowerCase() === 'sglang').length})`],
    ['strata', `Strata (${allItems.filter(i => i.engine.toLowerCase() === 'strata').length})`],
    ['vision', `Vision (${allItems.filter(i => i.vision).length})`],
  ]
  filterHost.replaceChildren(...filters.map(([id, label]) => choiceButton(label, id)))

  function render() {
    const query = searchInput.value.toLowerCase().trim()
    const shown = allItems.filter(item => {
      if (activeFilter === 'standard' && !item.isStandard) return false
      if (activeFilter === 'multi' && item.isStandard) return false
      if (activeFilter === 'sglang' && item.engine.toLowerCase() !== 'sglang') return false
      if (activeFilter === 'strata' && item.engine.toLowerCase() !== 'strata') return false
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

  byId('recipes-controls').hidden = false
  if (statusHost) statusHost.hidden = true
  render()
}
