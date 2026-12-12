// Serious, low-text Artificial Analysis-style Models & Benchmarks Leaderboard + Compact Open-Weight
// Expert Pool Registry. Powered directly by bundled alex-bench.json, open.json, gpu-economics.json,
// and model-cards.json (with live fail-closed GitHub refresh for the 25-expert catalog).
import {
  AA_SELF_EVAL_BADGE, AA_SELF_EVAL_DISCLOSURE, CUSTOMER_MARGIN_NOTE, DIRECT_GPU_COST_LABEL,
  accessBreakdown, accessLabels, hydrateFeedsWithMeta, isPublishedAlexBench, isGPUCatalog, isLiveVerified, isModelCatalog,
  isOpenBooks, licenseLabels, loadAlexBench, loadGPUEconomics, loadModelCatalog, loadOpenBooks, stageLabels,
} from './catalogs.js?v=20d998c0'
import { badge, byId, choiceButton, link, node, number, renderLiveMetricsBadge, usd } from './dom.js?v=20d998c0'
import { mountContextTaxCallout } from './context-tax-chart.js?v=20d998c0'
import { frontierHighEffortModels, parseSpeedSort, price } from './frontier-chart.js?v=20d998c0'
import { mergeLiveHydration, mountRefresh } from './refresh.js?v=20d998c0'
import { buildSiliconEfficiencySeries } from './silicon-efficiency.js?v=20d998c0'
import { mountZeloDemo } from './zelo-demo.js?v=20d998c0'

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgNode(tag, attrs = {}) {
  const element = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) element.setAttribute(key, String(value))
  }
  return element
}

function inlineBar(pct, variant = '') {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0))
  const svg = svgNode('svg', {
    class: `aa-bar-svg${variant ? ` aa-bar-${variant}` : ''}`,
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

export { parseSpeedSort }

// Build normalized rows for the Artificial Analysis-style Frontier & Open-Weight Leaderboard
// (all non-open reference models strictly at real-world `high` reasoning effort).
export function buildLeaderboardRows(alexBench, open, economics) {
  return frontierHighEffortModels(alexBench, open, economics)
}

export function sortLeaderboardRows(rows, sortKey = 'intelligence', sortDir = 'desc') {
  const dir = sortDir === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    if (sortKey === 'model') return a.model.localeCompare(b.model) * dir
    const av = a[sortKey]
    const bv = b[sortKey]
    const aOk = Number.isFinite(av)
    const bOk = Number.isFinite(bv)
    if (!aOk && !bOk) return (b.intelligence ?? 0) - (a.intelligence ?? 0)
    if (!aOk) return 1
    if (!bOk) return -1
    if (av !== bv) return (av - bv) * dir
    return (b.intelligence ?? 0) - (a.intelligence ?? 0)
  })
}

function renderLeaderboardRow(row, maxIntel, maxSpeed, maxPrice) {
  const tr = node('tr', `aa-row${row.isAlex ? ' is-alex' : ''}`)
  tr.dataset.lbModel = row.id

  // 1. Model & Provider
  const modelCell = node('th', 'aa-col-model')
  modelCell.scope = 'row'
  const titleWrap = node('div', 'aa-model-title')
  titleWrap.append(node('strong', '', row.model))
  if (row.isAlex) titleWrap.append(' ', badge('model: alex', 'live'))
  const subWrap = node('div', 'aa-model-sub')
  subWrap.append(
    node('span', '', row.provider),
    ' · ',
    node('span', `aa-license${row.openWeights ? ' is-open' : ''}`, row.license),
  )
  modelCell.append(titleWrap, subWrap)

  // 2. Intelligence (AA v5.0.2) + proportional inline bar
  const intelCell = node('td', 'aa-col-num')
  intelCell.dataset.label = 'Intelligence (AA v5.0.2)'
  const intelPct = row.intelligence != null && maxIntel > 0 ? (row.intelligence / maxIntel) * 100 : 0
  intelCell.append(
    node('span', 'aa-val', row.intelligence != null ? number(row.intelligence, row.isAlex ? 2 : 1, row.isAlex ? 2 : 1) : '—'),
    inlineBar(intelPct, row.isAlex ? 'alex' : 'intel'),
  )
  if (row.isAlex) intelCell.append(node('span', 'aa-sub', AA_SELF_EVAL_DISCLOSURE))

  // 3. Speed (tok/s) + proportional bar
  const speedCell = node('td', 'aa-col-num')
  speedCell.dataset.label = 'Speed (tok/s)'
  if (row.speedDisplay) {
    const speedPct = row.speedSort != null && maxSpeed > 0 ? (row.speedSort / maxSpeed) * 100 : 0
    speedCell.append(
      node('span', 'aa-val', row.speedDisplay),
      inlineBar(speedPct, row.isAlex ? 'alex' : 'speed'),
    )
    if (row.speedSub) speedCell.append(node('span', 'aa-sub', row.speedSub))
  } else {
    speedCell.append(node('span', 'aa-val aa-na', '—'))
  }

  // 4. Blended $/1M (3:1) + sqrt-scaled bar so 275x price gap stays crisp & visible
  const priceCell = node('td', 'aa-col-num')
  priceCell.dataset.label = 'Blended $/1M'
  if (row.blendedUsd != null) {
    const pricePct = maxPrice > 0 ? Math.max(2, (Math.sqrt(row.blendedUsd) / Math.sqrt(maxPrice)) * 100) : 0
    priceCell.append(
      node('span', `aa-val${row.isAlex ? ' is-best' : ''}`, price(row.blendedUsd)),
      inlineBar(pricePct, row.isAlex ? 'cost-best' : 'cost'),
    )
    if (row.isAlex) priceCell.append(node('span', 'aa-sub', `${DIRECT_GPU_COST_LABEL}. ${CUSTOMER_MARGIN_NOTE}`))
  } else {
    priceCell.append(node('span', 'aa-val aa-na', '—'), node('span', 'aa-sub', 'Open reference'))
  }

  // 5. In / Out ($/1M)
  const ioCell = node('td', 'aa-col-num aa-col-io')
  ioCell.dataset.label = 'In / Out ($/1M)'
  if (row.inputUsd != null && row.outputUsd != null) {
    ioCell.append(node('span', 'aa-val', `${price(row.inputUsd)} / ${price(row.outputUsd)}`))
    if (row.cacheReadUsd != null) ioCell.append(node('span', 'aa-sub', `${price(row.cacheReadUsd)} cached`))
  } else {
    ioCell.append(node('span', 'aa-val aa-na', '—'))
  }

  // 6. Energy & Silicon %
  const energyCell = node('td', 'aa-col-num')
  energyCell.dataset.label = 'Energy & Silicon'
  if (row.whPer1m != null) {
    energyCell.append(
      node('span', 'aa-val is-best', `${number(row.whPer1m, 2, 2)} Wh/1M`),
      node('span', 'aa-sub', row.siliconEffPct != null ? `${number(row.siliconEffPct, 1, 1)}% silicon` : 'Measured'),
    )
  } else {
    energyCell.append(node('span', 'aa-val aa-na', '—'), node('span', 'aa-sub', 'Undisclosed'))
  }

  // 7. Audit Status
  const auditCell = node('td', 'aa-col-audit')
  auditCell.dataset.label = 'Audit'
  auditCell.append(badge(row.selfEvaluated ? AA_SELF_EVAL_BADGE : 'AA Snapshot', 'proposal'))
  if (row.proofLine) auditCell.append(node('span', 'aa-sub', row.proofLine))

  tr.append(modelCell, intelCell, speedCell, priceCell, ioCell, energyCell, auditCell)
  return tr
}

// Compact tabular row for the 25 underlying open-weight experts behind `model: alex`.
function expertRow(card) {
  const choice = card.current_open_choice
  const economics = card.economics
  const audio = economics.billing_mode === 'per_audio_second_estimated'
  const estimated = audio || economics.billing_mode === 'estimated_until_measured_receipt'
  const liveReceipt = card.live_receipt
  const passed = liveReceipt?.verdict === 'PASS'
  const verified = isLiveVerified(card)
  let stage = stageLabels.get(card.stage)
  if (card.stage === 'live_verified' && !verified) {
    stage = liveReceipt ? stageLabels.get('live_tuning') : 'Live receipt pending'
  }

  const tr = node('tr', `expert-row${verified ? ' is-verified' : ''}`)
  tr.dataset.model = card.model_id

  // 1. Expert ID & display name
  const roleCell = node('th', 'exp-col-role')
  roleCell.scope = 'row'
  const roleTop = node('div', 'exp-role-top')
  roleTop.append(node('code', 'exp-id', card.model_id))
  if (card.access !== 'public') roleTop.append(' ', badge(accessLabels.get(card.access)))
  roleCell.append(roleTop, node('span', 'exp-name', card.display_name))

  // 2. Open Weights & License
  const weightsCell = node('td', 'exp-col-weights')
  weightsCell.dataset.label = 'Open Weights'
  weightsCell.append(
    link(choice.repo, choice.huggingface_url),
    ' ',
    badge(licenseLabels.get(choice.license)),
  )

  // 3. Stage & Receipt Verdict
  const statusCell = node('td', 'exp-col-status')
  statusCell.dataset.label = 'Status'
  statusCell.append(badge(stage, verified ? 'live' : ''))
  if (liveReceipt) {
    const verdictLabel = passed
      ? `PASS ${liveReceipt.prompts_passed}/${liveReceipt.prompts_total}`
      : `${liveReceipt.verdict} — tuning`
    statusCell.append(node('span', `exp-receipt${passed ? ' is-pass' : ' is-warn'}`, verdictLabel))
  }

  // 4. Measured Speed & TTFT (single-forward-pass routers report co-resident & isolated p95 explicitly)
  const speedCell = node('td', 'exp-col-num')
  speedCell.dataset.label = 'Measured Speed'
  if (liveReceipt && liveReceipt.median_decode_tps > 0) {
    speedCell.append(
      node('span', 'aa-val', `${number(liveReceipt.median_decode_tps, 1, 1)} tok/s`),
      node('span', 'aa-sub', `${number(liveReceipt.p95_ttft_ms, 0)} ms p95 TTFT`),
    )
  } else if (liveReceipt && liveReceipt.p95_ttft_ms > 0) {
    const scopeLabel = liveReceipt.latency_scope === 'co_resident_live_audit' ? 'co-res p95' : 'p95'
    const subLabel = Number.isFinite(liveReceipt.isolated_p95_ms)
      ? `${number(liveReceipt.isolated_p95_ms, 1, 1)} ms isolated p95`
      : `${number(liveReceipt.quality_pass_rate * 100, 1, 1)}% pass rate`
    speedCell.append(
      node('span', 'aa-val', `${number(liveReceipt.p95_ttft_ms, 1, 1)} ms ${scopeLabel}`),
      node('span', 'aa-sub', subLabel),
    )
  } else {
    speedCell.append(node('span', 'aa-val aa-na', '—'))
  }

  // 5. Fair Economics Price
  const priceCell = node('td', 'exp-col-num')
  priceCell.dataset.label = 'Price'
  const { input_usd_per_1m: inputRate, output_usd_per_1m: outputRate } = economics
  const free = inputRate === 0 && outputRate === 0
  if (audio) {
    priceCell.append(node('span', 'aa-val', `${usd(outputRate, 4)}/hr`))
  } else if (free) {
    priceCell.append(node('span', 'aa-val is-best', '$0.00 / $0.00'))
  } else if (outputRate === 0) {
    priceCell.append(
      node('span', 'aa-val', usd(inputRate, 5)),
      node('span', 'aa-sub', 'Input only'),
    )
  } else {
    priceCell.append(
      node('span', 'aa-val', `${usd(inputRate, 4)} / ${usd(outputRate, 4)}`),
      node('span', 'aa-sub', 'in / out per 1M'),
    )
  }
  if (estimated) priceCell.append(' ', badge('Estimated', 'proposal'))

  // 6. Energy & 2x Carbon Proposal
  const energyCell = node('td', 'exp-col-num')
  energyCell.dataset.label = 'Energy'
  energyCell.append(
    node('span', 'aa-val', `${number(economics.wh_per_1m_out, 2)} ${audio ? 'Wh/hr' : 'Wh/1M'}`),
    node('span', 'aa-sub', `2× CO₂ prop. ${usd(economics.carbon_2x_usd_per_1m_out, 5)}`),
  )

  // 7. Links
  const linksCell = node('td', 'exp-col-links')
  linksCell.dataset.label = 'Sources'
  const wrap = node('div', 'exp-links')
  wrap.append(
    link('HF', card.links.huggingface_weights),
    link('Recipe', card.links.self_host_recipes),
    link('JSON', card.links.catalog_json),
  )
  linksCell.append(wrap)

  tr.append(roleCell, weightsCell, statusCell, speedCell, priceCell, energyCell, linksCell)
  return tr
}

export async function mountModels() {
  mountZeloDemo()
  const viewTabs = byId('models-view-tabs')
  const lbPanel = byId('leaderboard-panel')
  const expertsPanel = byId('experts-panel')
  const lbScope = byId('lb-scope')
  const lbSearch = byId('lb-search')
  const lbBody = byId('lb-rows')
  const lbCount = byId('lb-count')
  const lbHead = byId('lb-head')
  const modelSearch = byId('model-search')
  const tierButtons = byId('tiers')
  const cardsHost = byId('cards')

  let activeView = window.location.hash === '#experts' ? 'experts' : 'leaderboard'
  let selectedScope = 'all'
  let sortKey = 'intelligence'
  let sortDir = 'desc'
  let allLeaderboardRows = []
  let selectedTier = ''
  let expertEntries = []

  function applyView(next) {
    activeView = next === 'experts' ? 'experts' : 'leaderboard'
    lbPanel.hidden = activeView !== 'leaderboard'
    expertsPanel.hidden = activeView !== 'experts'
    for (const button of viewTabs.children) {
      button.setAttribute('aria-pressed', String(button.value === activeView))
    }
  }

  function renderLeaderboard() {
    const query = lbSearch.value.toLowerCase().trim()
    const filtered = allLeaderboardRows.filter(row => {
      if (selectedScope === 'open' && !row.openWeights) return false
      if (selectedScope === 'closed' && row.openWeights) return false
      return !query || row.searchable.includes(query)
    })
    const sorted = sortLeaderboardRows(filtered, sortKey, sortDir)
    const maxIntel = Math.max(60, ...allLeaderboardRows.map(r => r.intelligence ?? 0))
    const maxSpeed = Math.max(600, ...allLeaderboardRows.map(r => r.speedSort ?? 0))
    const maxPrice = Math.max(8, ...allLeaderboardRows.map(r => r.blendedUsd ?? 0))

    if (sorted.length) {
      lbBody.replaceChildren(...sorted.map(row => renderLeaderboardRow(row, maxIntel, maxSpeed, maxPrice)))
    } else {
      const emptyTr = node('tr')
      const emptyTd = node('td', 'aa-empty', 'No models match this filter.')
      emptyTd.colSpan = 7
      emptyTr.append(emptyTd)
      lbBody.replaceChildren(emptyTr)
    }

    lbCount.textContent = `${sorted.length} of ${allLeaderboardRows.length} models · sorted by ${sortKey === 'blendedUsd' ? 'blended price' : sortKey === 'whPer1m' ? 'energy' : sortKey === 'speedSort' ? 'speed' : sortKey} (${sortDir === 'asc' ? 'low → high' : 'high → low'})`
    for (const button of lbScope.children) {
      button.setAttribute('aria-pressed', String(button.value === selectedScope))
    }
    for (const th of lbHead.querySelectorAll('th[data-sort]')) {
      const key = th.dataset.sort
      th.setAttribute('aria-sort', key === sortKey ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none')
      const indicator = th.querySelector('.sort-dir')
      if (indicator) indicator.textContent = key === sortKey ? (sortDir === 'asc' ? '↑' : '↓') : '↕'
    }
  }

  function filterExperts() {
    const query = modelSearch.value.toLowerCase().trim()
    let shown = 0
    for (const { element, tier, searchable } of expertEntries) {
      element.hidden = Boolean(selectedTier && tier !== selectedTier) || !searchable.includes(query)
      if (!element.hidden) shown++
    }
    for (const button of tierButtons.children) button.setAttribute('aria-pressed', String(button.value === selectedTier))
    byId('results-count').textContent = shown
      ? `${shown} of ${expertEntries.length} open-weight experts`
      : 'No experts match this search. Try another term or group.'
  }

  function renderExperts(feed) {
    const nextEntries = feed.cards.map(card => ({
      element: expertRow(card),
      tier: card.lane,
      searchable: [card.model_id, card.display_name, card.current_open_choice.repo, card.current_open_choice.license].join(' ').toLowerCase(),
    }))
    const tiers = new Set(nextEntries.map(model => model.tier))
    const buttons = [choiceButton('All experts', ''), ...feed.lanes.filter(tier => tiers.has(tier.id))
      .map(tier => choiceButton(tier.label, tier.id))]
    cardsHost.replaceChildren(...nextEntries.map(model => model.element))
    tierButtons.replaceChildren(...buttons)
    byId('model-count').textContent = accessBreakdown(feed)
    byId('tax-rate').textContent = `${number(feed.effective_tax_rate * 100, 2)}%`
    byId('price-version').textContent = feed.price_version
    expertEntries = nextEntries
    if (!tiers.has(selectedTier)) selectedTier = ''
    byId('model-controls').hidden = false
    const expTab = viewTabs.querySelector('button[value="experts"]')
    if (expTab) expTab.textContent = `Expert Pool (${feed.cards.length})`
    filterExperts()
  }

  viewTabs.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    applyView(button.value)
  })
  lbScope.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    selectedScope = button.value
    renderLeaderboard()
  })
  lbSearch.addEventListener('input', renderLeaderboard)
  lbHead.addEventListener('click', event => {
    const button = event.target.closest('button[data-sort]')
    if (!button) return
    const nextKey = button.dataset.sort
    if (sortKey === nextKey) {
      sortDir = sortDir === 'desc' ? 'asc' : 'desc'
    } else {
      sortKey = nextKey
      sortDir = nextKey === 'blendedUsd' || nextKey === 'whPer1m' || nextKey === 'model' ? 'asc' : 'desc'
    }
    renderLeaderboard()
  })
  tierButtons.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    selectedTier = button.value
    filterExperts()
  })
  modelSearch.addEventListener('input', filterExperts)
  window.addEventListener('hashchange', () => {
    if (window.location.hash === '#experts') applyView('experts')
  })

  applyView(activeView)

  const [alexBench, open, economics] = await Promise.all([
    loadAlexBench(),
    loadOpenBooks(),
    loadGPUEconomics(),
    mountRefresh(
      loadModelCatalog,
      renderExperts,
      feed => `Catalog & receipts dated ${feed.updated_at}.`,
      {
        hydrateSpecs: { feed: 'model-cards', valid: isModelCatalog },
        bundledTimestamp: feed => feed.updated_at,
      },
    ),
  ])

  const lbState = { alexBench, open, economics }
  function applyLeaderboardFeeds(cur) {
    allLeaderboardRows = buildLeaderboardRows(cur.alexBench, cur.open, cur.economics)
    const openCount = allLeaderboardRows.filter(r => r.openWeights).length
    const closedCount = allLeaderboardRows.length - openCount
    lbScope.replaceChildren(
      choiceButton(`All (${allLeaderboardRows.length})`, 'all'),
      choiceButton(`Alex & Open Weights (${openCount})`, 'open'),
      choiceButton(`Closed Frontier (${closedCount})`, 'closed'),
    )
    const lbTab = viewTabs.querySelector('button[value="leaderboard"]')
    if (lbTab) lbTab.textContent = `Leaderboard (${allLeaderboardRows.length})`

    // Crisp 4-KPI strip at top of Models page (standalone metrics, zero single-competitor hype)
    const alexRow = allLeaderboardRows.find(r => r.isAlex)
    const kpiHost = byId('models-kpis')
    if (kpiHost && alexRow) {
      const silicon = buildSiliconEfficiencySeries(cur.economics)
      kpiHost.replaceChildren(
        kpiCell('Unified API', 'model: alex', `Auto-routed · ${expertEntries.length || 25} open experts`),
        kpiCell('AA Intelligence v5.0.2', number(alexRow.intelligence, 2, 2), AA_SELF_EVAL_DISCLOSURE),
        kpiCell(DIRECT_GPU_COST_LABEL, `${price(alexRow.blendedUsd)}/1M`,
          `${price(alexRow.inputUsd)} in · ${price(alexRow.cacheReadUsd)} cached · ${price(alexRow.outputUsd)} out. ${CUSTOMER_MARGIN_NOTE}`),
        kpiCell('Silicon Efficiency', silicon ? `${number(silicon.current.siliconEfficiencyPct, 1, 1)}%` : '—',
          silicon ? `${number(silicon.current.measuredWhPer1m, 2, 2)} Wh/1M · ${number(silicon.current.physicalHeadroomPct, 1, 1)}% headroom` : 'Measured'),
      )
    }
    renderLeaderboard()
    mountContextTaxCallout(byId('alex-context-tax-callout'), cur.alexBench)
  }

  applyLeaderboardFeeds(lbState)
  hydrateFeedsWithMeta({
    alexBench: { feed: 'alex-bench', valid: isPublishedAlexBench },
    open: { feed: 'open', valid: isOpenBooks },
    economics: { feed: 'gpu-economics', valid: isGPUCatalog },
  }).then(res => {
    if (!res) return
    Object.assign(lbState, mergeLiveHydration(lbState, res.data))
    applyLeaderboardFeeds(lbState)
    renderLiveMetricsBadge(byId('live-metrics-status'), { source: 'live', timestampUtc: res.meta.timestampUtc })
  }).catch(() => {})
}

function kpiCell(label, value, note) {
  const item = node('div', 'proof-figure')
  item.append(node('dt', '', label), node('dd', 'proof-value', value), node('dd', 'proof-note', note))
  return item
}
