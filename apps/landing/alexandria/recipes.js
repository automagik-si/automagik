// Local Inference Recipes page (/alexandria/recipes/).
// Full-width hardware-ranked decision table (defaulting to curated, non-repeating
// Recommended Setups per model & GPU, with an optional All Measured Runs view)
// paired with the dedicated Inference Alex hardware advisor.
import {
  hydrateFeedsWithMeta, isGPUCatalog, isRecipeCatalog, loadGPUEconomics, loadRecipes, standardGPUIds,
} from './catalogs.js?v=6b25bdd5'
import { badge, byId, choiceButton, link, node, number, renderLiveMetricsBadge, usd } from './dom.js?v=6b25bdd5'
import { mountRecipesChat } from './recipes-chat.js?v=6b25bdd5'
import { mergeLiveHydration } from './refresh.js?v=6b25bdd5'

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

// Curated Recommended Setups: strictly 1 best-in-class winner per (curated model x hardware tier),
// eliminating repetitive GPU listings while keeping all 33 runs one click away.
export const CURATED_RECOMMENDED = Object.freeze({
  'qwen4-35b-a3b/rtx-5090-32gb/strata-dedicated-6x131k': {
    order: 1,
    bestFor: 'Best consumer single-GPU solo speed',
    benchExtra: '6,894 prefill · 568 peak tok/s',
  },
  'qwen4-35b-a3b/rtx-4060-ti-16gb-x2/strata-swarm-6x131k-pipedmtp': {
    order: 2,
    bestFor: 'Best budget dual-16GB (no P2P)',
    benchExtra: '145.8 tok/s Realism · 92.9% cache hit',
  },
  'qwen4-35b-a3b/rtx-5070-ti-16gb-x2/strata-swarm-6x131k-pipedmtp': {
    order: 3,
    bestFor: 'Best dual-16GB Blackwell (no P2P)',
    benchExtra: 'Strata beats TP2',
  },
  'qwen4-35b-a3b/rtx-4090-48gb/strata-w24-batch24': {
    order: 4,
    bestFor: 'Best 48GB solo coding speed',
    benchExtra: '277–375 peak tok/s',
  },
  'qwen4-35b-a3b/rtx-pro-5000-48gb/sglang-nvfp4-s64': {
    order: 5,
    bestFor: 'Best 48GB swarm & energy',
    benchExtra: '977K KV · $0.075/1M',
  },
  'qwen4-35b-a3b/cmp-170hx-64gb/sglang-sm80-bf16kv': {
    order: 6,
    bestFor: 'Cheapest Pure BF16 KV API node',
    benchExtra: '859K KV · $0.045/1M',
  },
  'qwen4-35b-a3b/a100-sxm4-80gb/sglang-sm80-nvfp4-bf16kv': {
    order: 7,
    bestFor: 'Best classic 80GB Pure BF16 + Vision',
    benchExtra: '1.23M KV · $0.061/1M',
  },
  'qwen4-35b-a3b/rtx-pro-6000-maxq-96gb/sglang-sm120-nvfp4-bf16kv-vision': {
    order: 8,
    bestFor: 'Flagship 96GB Pure BF16 + Vision',
    benchExtra: '1.59M KV · Native Vision',
  },
  'qwen4-35b-a3b/b200-180gb/sglang-sm100-nvfp4-bf16kv': {
    order: 9,
    bestFor: 'Highest single-GPU throughput',
    benchExtra: '3.55M Pure BF16 KV',
  },
  'alex-power-trio/rtx-pro-6000-maxq-96gb/sglang-v2-flint11-adjudex4b': {
    order: 10,
    bestFor: '1-GPU Frontier Compound (model: alex)',
    benchExtra: 'AIME 96.7% · GPQA 86.4% · IFBench 77.7%',
  },
  'fishaudio-drama-3/rtx-5090-32gb/sglang-omni-int4-streaming': {
    order: 11,
    bestFor: 'Sub-50 ms streaming voice TTS',
    benchExtra: '52.1 ms cloned TTFA · 44.1 kHz',
  },
  'decision-router/rtx-pro-6000-maxq-96gb/adjudex-4b-v7-systemone': {
    order: 12,
    bestFor: 'Production System-1 router',
    benchExtra: '100% Guard & Effort · 96.7% Shuf',
  },
  'stt-ptbr-multistt/rtx-pro-6000-maxq-96gb/4way-g711-consolidator': {
    order: 14,
    bestFor: 'PT-BR G.711 telephony transcription',
    benchExtra: 'Parakeet 56.8 ms · 100% Entity Acc',
  },
})

const CURATED_EDGE_ROUTER = Object.freeze({
  order: 13,
  bestFor: 'Co-resident 2.2B edge router',
  benchExtra: '100% Order Inv · PT/EN Route',
})

function curatedMetaFor(id) {
  if (Object.hasOwn(CURATED_RECOMMENDED, id)) return CURATED_RECOMMENDED[id]
  if (String(id ?? '').startsWith('decision-router/rtx-5090-32gb/')) return CURATED_EDGE_ROUTER
  return null
}

function classifyRecipe(recipe) {
  const id = String(recipe?.id ?? '')
  if (id.startsWith('alex-power-trio/')) return 'compound'
  if (id.startsWith('decision-router/')) return 'router'
  if (id.startsWith('fishaudio-drama-3/')) return 'tts'
  if (id.startsWith('stt-ptbr-multistt/')) return 'stt'
  return 'llm'
}

function modelDisplayFor(category, recipe) {
  const id = String(recipe?.id ?? '')
  if (category === 'compound') return { group: 'compound', name: 'Clean Power-Trio', sub: 'model: alex (Qwen4 + Flint + Adjudex)' }
  if (category === 'tts') return { group: 'tts', name: 'FishAudio Drama 3', sub: 'Streaming Voice TTS (FACL v1.0)' }
  if (category === 'stt') return { group: 'stt', name: '4-Way PT-BR STT', sub: 'Parakeet + GigaAM-v2 + ROVER' }
  if (category === 'router') {
    if (id.includes('adjudex')) return { group: 'router', name: 'Adjudex-4B-v7', sub: 'Apache-2.0 Decision Router' }
    return { group: 'router', name: 'Edge Router 2.2B', sub: 'Apache-2.0 Co-Resident Router' }
  }
  return { group: 'qwen4', name: 'Qwen4-35B-A3B', sub: 'Apache-2.0 MoE (3B active)' }
}

function shortGpuName(raw) {
  return String(raw ?? '')
    .replace(/NVIDIA GeForce /g, '')
    .replace(/NVIDIA /g, '')
    .replace(/Blackwell Max-Q /g, '')
    .replace(/Blackwell /g, '')
    .replace(/\s*\(co-resident[^)]*\)/gi, '')
    .replace(/\s*\(<4 GiB VRAM\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function shortEngineName(raw) {
  const s = String(raw ?? '').trim()
  if (s.includes('Constrained Consolidator')) return 'NeMo + ROVER'
  if (s.startsWith('SGLang + llama-server')) return 'SGLang + llama.cpp'
  if (s.startsWith('AutoJev + PyTorch')) return 'AutoJev + FLA'
  if (s.startsWith('Transformers + PyTorch')) return 'PyTorch + FLA'
  return s
}

function shortQuant(raw) {
  const q = String(raw ?? '').trim()
  if (q.startsWith('UD-IQ4_XS')) return 'UD-IQ4_XS'
  if (q.includes('DFlash2')) return 'NVFP4 + DFlash2'
  if (q.includes('Marlin') && q.includes('NVFP4')) return 'NVFP4 (Marlin)'
  if (q.startsWith('NVFP4')) return 'NVFP4'
  if (q.includes('GPTQ-Marlin')) return 'INT4 + BF16'
  if (q.startsWith('Pristine Base Qwen4')) return 'NVFP4 + GGUF + BF16'
  if (q.startsWith('BF16')) return 'BF16'
  return q.length > 26 ? `${q.slice(0, 25).trim()}…` : q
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

function vramNeededInfo(category, recipe, gpuInfo, vm) {
  const hostVram = recipe.hardware?.vram_gib_total ?? gpuInfo?.vram_gib_total ?? null
  if (category === 'stt') return { label: '< 4 GB', sub: 'Co-resident', sortGib: 4, hostVram }
  if (category === 'router') {
    const used = vm.peak_vram_gib ?? vm.vram_gib ?? null
    if (Number.isFinite(used)) return { label: `${number(used, 1, 1)} GB`, sub: 'Co-resident', sortGib: used, hostVram }
  }
  if (hostVram != null) {
    const isDual = String(recipe.hardware?.gpus ?? '').startsWith('2×')
    return { label: `${hostVram} GB`, sub: isDual ? '2× 16 GB' : 'Single GPU', sortGib: hostVram, hostVram }
  }
  return { label: '—', sub: '', sortGib: null, hostVram: null }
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

function buildBenchmarkHeadline(category, vm, { soloTps, satTps, satSlot, whPer1m, curated }) {
  if (category === 'compound') {
    const mean = Number.isFinite(vm.open_aa_mirror_3suite_mean_pct)
      ? `86.9% v2 (v1 ${number(vm.open_aa_mirror_3suite_mean_pct, 1, 1)}%) Open AA-Mirror`
      : '86.9% Open AA-Mirror'
    return { primary: mean, secondary: curated?.benchExtra ?? 'Router 97.6% · 95% unseen PNG prefix hit' }
  }
  if (category === 'tts') {
    const ttfa = Number.isFinite(vm.c1_ttfa_p50_ms) ? `${number(vm.c1_ttfa_p50_ms, 1, 1)} ms TTFA` : 'Streaming TTS'
    const rt = Number.isFinite(vm.c16_aggregate_x_realtime) ? `${number(vm.c16_aggregate_x_realtime, 1, 1)}× RT (c=16)` : ''
    return { primary: [ttfa, rt].filter(Boolean).join(' · '), secondary: curated?.benchExtra ?? '44.1 kHz streaming' }
  }
  if (category === 'router') {
    const p50 = vm.isolated_p50_ms ?? vm.live_p50_ms_fla
    const acc = Number.isFinite(vm.acc_std_pct) ? `${number(vm.acc_std_pct, 1, 1)}% acc` : ''
    const ms = p50 != null ? `${number(p50, 1, 1)} ms p50` : ''
    return { primary: [acc, ms].filter(Boolean).join(' · '), secondary: curated?.benchExtra ?? 'Order-invariant routing' }
  }
  if (category === 'stt') {
    const wer = Number.isFinite(vm['4way_consolidator_g711_pt_itn_wer_pct'])
      ? `${number(vm['4way_consolidator_g711_pt_itn_wer_pct'], 2, 2)}% 4-Way ITN-WER`
      : '4-Way PT-BR STT'
    return { primary: wer, secondary: curated?.benchExtra ?? 'G.711 telephony' }
  }
  const primaryParts = []
  if (soloTps != null) primaryParts.push(`${number(soloTps, 1, 1)} tok/s solo`)
  if (satTps != null) primaryParts.push(`${number(satTps, 0)} tok/s${satSlot ? ` c=${satSlot}` : ''}`)
  const secondaryParts = []
  if (whPer1m != null) secondaryParts.push(`${number(whPer1m, 1, 1)} Wh/1M`)
  if (curated?.benchExtra) secondaryParts.push(curated.benchExtra)
  return {
    primary: primaryParts.join(' · ') || '—',
    secondary: secondaryParts.join(' · ') || '',
  }
}

export function buildRecipeDirectory(recipeCatalog, economics) {
  const recipes = Array.isArray(recipeCatalog?.recipes) ? recipeCatalog.recipes : []
  const econById = new Map((economics?.entries ?? []).map(entry => [entry.recipe_id, entry]))
  const gpus = economics?.gpus ?? {}
  const standardSet = new Set(standardGPUIds(economics))

  return recipes.map(recipe => {
    const category = classifyRecipe(recipe)
    const curated = curatedMetaFor(recipe.id)
    const modelInfo = modelDisplayFor(category, recipe)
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
    const vramInfo = vramNeededInfo(category, recipe, gpuInfo, vm)
    const kv = kvLabel(recipe.kv_quant)
    const stats = buildRoleStats(category, recipe, vm, { soloTps, satTps, satSlot, whPer1m, rentHr, buyUsd })
    const bench = buildBenchmarkHeadline(category, vm, { soloTps, satTps, satSlot, whPer1m, curated })
    const ctxSlots = recipe.context_window
      ? `${Math.round(recipe.context_window / 1024)}K${recipe.parallel_slots ? ` × ${recipe.parallel_slots}` : ''}`
      : '—'
    const profileSlug = String(recipe.id ?? '').split('/').at(-1) ?? recipe.id

    return {
      id: recipe.id,
      profileSlug,
      category,
      modelGroup: modelInfo.group,
      modelName: modelInfo.name,
      modelSub: modelInfo.sub,
      isRecommended: Boolean(curated),
      recommendedOrder: curated?.order ?? 999,
      bestFor: curated?.bestFor ?? (recipe.id.includes('voice') ? 'Low-TTFT Voice AI' : ''),
      gpuSlug,
      gpuName: recipe.hardware?.gpus ?? gpuInfo?.name ?? gpuSlug,
      shortGpu: shortGpuName(recipe.hardware?.gpus ?? gpuInfo?.name ?? gpuSlug),
      arch: recipe.hardware?.arch ?? gpuInfo?.arch ?? '',
      vramGib: vramInfo.hostVram,
      vramNeededLabel: vramInfo.label,
      vramNeededSub: vramInfo.sub,
      vramSortGib: vramInfo.sortGib,
      engine: recipe.engine ?? '',
      shortEngine: shortEngineName(recipe.engine),
      badgeText: recipe.badge ?? '',
      weightsQuant: recipe.weights_quant ?? '',
      shortQuant: shortQuant(recipe.weights_quant),
      kvQuant: recipe.kv_quant ?? '',
      kvText: kv.text,
      pureKv: kv.pure,
      contextWindow: recipe.context_window,
      parallelSlots: recipe.parallel_slots,
      ctxSlots,
      vision: Boolean(recipe.vision),
      isStandard,
      isSpecialist: category !== 'llm' || recipe.id.includes('voice'),
      benchPrimary: bench.primary,
      benchSecondary: bench.secondary,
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
        recipe.id, modelInfo.name, modelInfo.sub, curated?.bestFor ?? '',
        recipe.hardware?.gpus, recipe.hardware?.arch, recipe.engine, recipe.weights_quant,
        recipe.kv_quant, kv.text, recipe.badge, category, vramInfo.label,
        vramInfo.hostVram ? `${vramInfo.hostVram}gb` : '',
        recipe.vision ? 'vision multimodal' : '',
      ].join(' ').toLowerCase(),
    }
  })
}

export function filterRecipeDirectory(items, { scope = 'recommended', model = 'all', filter = 'all', query = '' } = {}) {
  const q = String(query ?? '').toLowerCase().trim()
  return items.filter(item => {
    if (scope === 'recommended' && !item.isRecommended) return false
    if (model !== 'all' && item.modelGroup !== model) return false
    if (filter === 'vram32' && !(item.vramSortGib != null && item.vramSortGib <= 32)) return false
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

export function sortRecipeDirectory(items, sortKey = 'recommended') {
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
    if (sortKey === 'solo') {
      diff = cmpNum(a.soloTps, b.soloTps, false) || cmpNum(a.satTps, b.satTps, false)
    } else if (sortKey === 'swarm') {
      diff = cmpNum(a.satTps, b.satTps, false) || cmpNum(a.soloTps, b.soloTps, false)
    } else if (sortKey === 'energy') {
      diff = cmpNum(a.whPer1m, b.whPer1m, true) || cmpNum(a.satTps, b.satTps, false)
    } else if (sortKey === 'rent') {
      diff = cmpNum(a.rentHr, b.rentHr, true) || cmpNum(a.soloTps, b.soloTps, false)
    } else if (sortKey === 'buy') {
      diff = cmpNum(a.buyUsd, b.buyUsd, true) || cmpNum(a.soloTps, b.soloTps, false)
    } else if (sortKey === 'vram') {
      diff = cmpNum(a.vramSortGib, b.vramSortGib, true) || cmpNum(a.soloTps, b.soloTps, false)
    } else {
      diff = (a.recommendedOrder - b.recommendedOrder) || cmpNum(a.soloTps, b.soloTps, false)
    }
    return diff || a.id.localeCompare(b.id)
  })
}

function askPromptForRecipe(item) {
  return `Walk me through recipe ${item.id} (${item.modelName} on ${item.shortGpu}, ${item.engine}, ${item.kvText}): VRAM headroom, expected benchmark throughput, exact launch steps, and whether a better recipe fits my hardware.`
}

function recipeTableRow(item, rank, { maxSolo, maxSat, showPickBadge, onAsk }) {
  const tr = node('tr', `aa-row recipe-rank-row${item.isRecommended ? ' is-recommended' : ''}`)
  tr.dataset.recipeId = item.id
  tr.dataset.category = item.category
  tr.dataset.modelGroup = item.modelGroup

  // 1. Rank
  const rankCell = node('td', 'rcp-col-rank')
  rankCell.dataset.label = 'Rank'
  rankCell.append(node('span', `rcp-rank-pill${rank <= 3 ? ` rank-${rank}` : ''}`, `#${rank}`))

  // 2. Curated Model & Best For
  const modelCell = node('th', 'rcp-col-model')
  modelCell.scope = 'row'
  const modelHead = node('div', 'rcp-hw-title')
  modelHead.append(node('strong', '', item.modelName))
  if (showPickBadge && item.isRecommended) modelHead.append(' ', badge('Pick', 'live'))
  modelCell.append(modelHead)
  if (item.bestFor) modelCell.append(node('div', 'rcp-best-for', item.bestFor))
  else modelCell.append(node('div', 'aa-model-sub', item.modelSub))

  // 3. VRAM Needed
  const vramCell = node('td', 'rcp-col-vram')
  vramCell.dataset.label = 'VRAM Needed'
  vramCell.append(
    node('span', 'aa-val', item.vramNeededLabel),
    item.vramNeededSub ? node('span', 'aa-sub', item.vramNeededSub) : '',
  )

  // 4. GPU Used
  const gpuCell = node('td', 'rcp-col-gpu')
  gpuCell.dataset.label = 'GPU Used'
  gpuCell.append(
    node('strong', 'rcp-gpu-name', item.shortGpu),
    item.arch ? node('span', 'aa-sub', item.arch) : '',
  )

  // 5. Inference Engine & KV
  const engineCell = node('td', 'rcp-col-stack')
  engineCell.dataset.label = 'Inference Engine'
  const stackTop = node('div', 'rcp-stack-top')
  const engineSpan = node('span', 'rcp-engine-name', item.shortEngine)
  if (item.engine && item.engine !== item.shortEngine) engineSpan.title = item.engine
  stackTop.append(engineSpan, ' · ', node('span', 'rcp-quant', item.shortQuant))
  const stackBadges = node('div', 'rcp-stack-badges')
  if (item.kvText !== '—') stackBadges.append(badge(item.kvText, item.pureKv ? 'live' : 'neutral'))
  if (item.vision) stackBadges.append(badge('Vision', 'proposal'))
  engineCell.append(stackTop, stackBadges)

  // 6. Recipe (profile slug, context, copy & card link)
  const recipeCell = node('td', 'rcp-col-recipe')
  recipeCell.dataset.label = 'Recipe'
  recipeCell.append(
    node('code', 'rcp-slug', item.profileSlug),
    node('span', 'aa-sub', item.ctxSlots !== '—' ? `Ctx ${item.ctxSlots}` : 'Co-resident pipeline'),
  )
  const recLinks = node('div', 'rcp-actions rcp-recipe-btns')
  const copySource = item.deployCmd ?? item.agentPrompt
  if (copySource) {
    const copyBtn = node('button', 'rcp-act-btn', item.deployCmd ? 'Copy cmd' : 'Copy prompt')
    copyBtn.type = 'button'
    copyBtn.addEventListener('click', () => copyText(copySource, copyBtn))
    recLinks.append(copyBtn)
  }
  if (item.recipeUrl) {
    const cardLink = link('Card ↗', item.recipeUrl)
    cardLink.className = 'rcp-card-link'
    recLinks.append(cardLink)
  }
  recipeCell.append(recLinks)

  // 7. Benchmark Results
  const benchCell = node('td', 'rcp-col-bench')
  benchCell.dataset.label = 'Benchmark Results'
  benchCell.append(node('span', 'aa-val rcp-bench-primary', item.benchPrimary))
  if (item.soloTps != null && maxSolo > 0) {
    benchCell.append(inlineBar((item.soloTps / maxSolo) * 100, rank === 1 ? 'alex' : 'speed'))
  } else if (item.satTps != null && maxSat > 0) {
    benchCell.append(inlineBar(Math.max(4, (Math.sqrt(item.satTps) / Math.sqrt(maxSat)) * 100), 'intel'))
  }
  if (item.benchSecondary) benchCell.append(node('span', 'aa-sub rcp-bench-sub', item.benchSecondary))

  // 8. Cost & Ask Alex
  const costCell = node('td', 'rcp-col-actions')
  costCell.dataset.label = 'Cost & Advisor'
  const costLine = [
    item.rentHr != null ? `${usd(item.rentHr, 2)}/hr` : '',
    item.buyUsd != null ? usd(item.buyUsd, 0) : '',
  ].filter(Boolean).join(' · ')
  costCell.append(node('span', 'aa-sub rcp-cost-line', costLine || '—'))
  const askBtn = node('button', 'rcp-act-btn is-ask', 'Ask Alex')
  askBtn.type = 'button'
  askBtn.addEventListener('click', () => onAsk(askPromptForRecipe(item)))
  costCell.append(askBtn)

  tr.append(rankCell, modelCell, vramCell, gpuCell, engineCell, recipeCell, benchCell, costCell)
  return tr
}

const MODEL_OPTIONS = [
  ['all', 'All Curated Models'],
  ['qwen4', 'Qwen4-35B-A3B'],
  ['compound', 'Power-Trio (alex)'],
  ['tts', 'Voice TTS'],
  ['router', 'Decision Routers'],
  ['stt', 'PT-BR STT'],
]

const SORT_OPTIONS = [
  ['recommended', 'Recommended'],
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

  const scopeHost = byId('recipe-scope-tabs')
  const modelHost = byId('recipe-model-filters')
  const filterHost = byId('recipe-filters')
  const sortHost = byId('recipe-sort')
  const searchInput = byId('recipe-search')
  const tableBody = byId('recipes-table-body')
  const countHost = byId('recipes-count')
  const statusHost = byId('recipes-status')

  let activeScope = 'recommended'
  let activeModel = 'all'
  let activeFilter = 'all'
  let activeSort = 'recommended'

  function rebuildControls() {
    const recCount = allItems.filter(i => i.isRecommended).length
    if (scopeHost) {
      scopeHost.replaceChildren(
        choiceButton(`Recommended Setups (${recCount})`, 'recommended'),
        choiceButton(`All Measured Runs (${allItems.length})`, 'all'),
      )
    }
    if (modelHost) {
      modelHost.replaceChildren(...MODEL_OPTIONS.map(([id, label]) => choiceButton(label, id)))
    }
    const baseItems = activeScope === 'recommended' ? allItems.filter(i => i.isRecommended) : allItems
    const filters = [
      ['all', 'Any VRAM'],
      ['vram32', `≤ 32 GB (${baseItems.filter(i => i.vramSortGib != null && i.vramSortGib <= 32).length})`],
      ['vram48_64', `48–64 GB (${baseItems.filter(i => i.vramGib >= 48 && i.vramGib <= 64).length})`],
      ['vram80_96', `80–96 GB (${baseItems.filter(i => i.vramGib >= 80 && i.vramGib <= 96).length})`],
      ['vram180', `180 GB (${baseItems.filter(i => i.vramGib >= 180).length})`],
      ['purekv', `Pure BF16/FP16 KV (${baseItems.filter(i => i.pureKv).length})`],
      ['vision', `Vision (${baseItems.filter(i => i.vision).length})`],
    ]
    filterHost.replaceChildren(...filters.map(([id, label]) => choiceButton(label, id)))
    if (sortHost) {
      sortHost.replaceChildren(...SORT_OPTIONS.map(([id, label]) => choiceButton(label, id)))
    }
  }

  function render() {
    const filtered = filterRecipeDirectory(allItems, {
      scope: activeScope,
      model: activeModel,
      filter: activeFilter,
      query: searchInput.value,
    })
    const shown = sortRecipeDirectory(filtered, activeSort)

    for (const button of scopeHost?.children ?? []) button.setAttribute('aria-pressed', String(button.value === activeScope))
    for (const button of modelHost?.children ?? []) button.setAttribute('aria-pressed', String(button.value === activeModel))
    for (const button of filterHost.children) button.setAttribute('aria-pressed', String(button.value === activeFilter))
    for (const button of sortHost?.children ?? []) button.setAttribute('aria-pressed', String(button.value === activeSort))

    const maxSolo = Math.max(...shown.map(i => i.soloTps ?? 0), 1)
    const maxSat = Math.max(...shown.map(i => i.satTps ?? 0), 1)

    if (tableBody) {
      if (shown.length) {
        tableBody.replaceChildren(
          ...shown.map((item, idx) => recipeTableRow(item, idx + 1, {
            maxSolo,
            maxSat,
            showPickBadge: activeScope === 'all',
            onAsk: prompt => recipesChat.ask(prompt),
          })),
        )
      } else {
        const tr = node('tr')
        const td = node('td', 'muted', 'No recipes match this combination. Switch to All Measured Runs or ask Inference Alex above for your hardware.')
        td.colSpan = 8
        tr.append(td)
        tableBody.replaceChildren(tr)
      }
    }

    const totalInScope = activeScope === 'recommended'
      ? allItems.filter(i => i.isRecommended).length
      : allItems.length
    const scopeLabel = activeScope === 'recommended' ? 'recommended setups (1 best per hardware × model)' : 'total measured runs'
    const sortLabel = SORT_OPTIONS.find(([id]) => id === activeSort)?.[1] ?? 'Recommended'
    countHost.textContent = `${shown.length} of ${totalInScope} ${scopeLabel} · sorted by ${sortLabel}`
  }

  scopeHost?.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    activeScope = button.value
    rebuildControls()
    render()
  })
  modelHost?.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    activeModel = button.value
    render()
  })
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
  searchInput.addEventListener('input', render)

  rebuildControls()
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
    rebuildControls()
    render()
    renderLiveMetricsBadge(liveHost, { source: 'live', timestampUtc: res.meta.timestampUtc })
  }).catch(() => {})
}
