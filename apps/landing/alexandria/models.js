import { accessBreakdown, accessLabels, isLiveVerified, licenseLabels, loadModelCatalog, stageLabels } from './catalogs.js?v=280fc226'
import { badge, byId, choiceButton, labeledParagraph, link, metricList, node, number, usd } from './dom.js?v=280fc226'
import { mountRefresh } from './refresh.js?v=280fc226'

function modelCard(card) {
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
  const article = node('article', 'model-card')
  article.dataset.model = card.model_id

  const header = node('header')
  const badges = node('div', 'badges')
  badges.append(badge(stage, verified ? 'live' : ''), badge(licenseLabels.get(choice.license)))
  if (card.access !== 'public') badges.append(badge(accessLabels.get(card.access)))
  header.append(node('p', 'role', card.model_id), node('h3', '', card.display_name), badges)

  const origin = node('div', 'model-origin')
  origin.append(link(choice.repo, choice.huggingface_url), node('p', '', choice.origin.label),
    labeledParagraph('Give It Back.', choice.origin.future_own_weights_commitment))

  const { input_usd_per_1m: inputRate, output_usd_per_1m: outputRate } = economics
  const free = inputRate === 0 && outputRate === 0
  const digits = free ? 2 : 6
  const outputPrice = outputRate === 0 && !free ? 'Input only' : usd(outputRate, digits)
  const prices = audio
    ? [['Audio rate', outputRate > 0 ? `${outputPrice}/hr` : outputPrice],
        ['Energy', `${number(economics.wh_per_1m_out, 2)} Wh/hr`]]
    : [['Input / 1M', usd(inputRate, digits)], ['Output / 1M', outputPrice],
        ['Energy', `${number(economics.wh_per_1m_out, 2)} Wh/1M`]]
  const priceList = metricList('metrics', prices)
  priceList.setAttribute('aria-label', estimated ? 'Fair Economics (Estimated)' : 'Fair Economics')
  const fairEconomics = node('div', 'fair-economics')
  const priceTitle = node('p', '', 'Fair Economics')
  if (estimated) priceTitle.append(' ', badge('Estimated', 'proposal'))
  fairEconomics.append(priceTitle, priceList)
  article.append(header, origin, fairEconomics)

  if (liveReceipt) {
    const { verdict, prompts_passed, prompts_total, median_decode_tps, p95_ttft_ms } = liveReceipt
    const title = verified ? 'Live verified receipt (PASS)'
      : passed ? 'Live measured receipt (PASS)' : `Baseline receipt (${verdict} — tuning)`
    const strip = node('div', `receipt-strip ${verified ? 'live' : passed ? '' : 'warning'}`)
    const receipt = metricList('receipts', [
      ['Prompts passed', `${prompts_passed}/${prompts_total}`],
      ['Median decode', `${number(median_decode_tps, 2)} tok/s`],
      ['P95 TTFT', `${number(p95_ttft_ms, 2)} ms`],
    ])
    receipt.setAttribute('aria-label', title)
    strip.append(node('p', '', `${title}:`), receipt)
    article.append(strip)
  }

  const { promotion_rule, challengers } = card.evolution
  const details = node('details')
  const carbon = labeledParagraph('2× Carbon Removal', badge('Proposal', 'proposal'))
  carbon.append(` ${usd(economics.carbon_2x_usd_per_1m_out, 6)}/${audio ? 'hr' : '1M'} pass-through, 0% margin.`)
  details.append(node('summary', '', `Promotion & challengers (${challengers.length})`),
    labeledParagraph('Promotion rule.', promotion_rule), carbon)
  if (challengers.length) {
    const list = node('ul')
    for (const challenger of challengers) {
      const item = node('li')
      item.append(link(challenger.name, challenger.huggingface_url))
      if (challenger.license) item.append(` (${licenseLabels.get(challenger.license)})`)
      if (challenger.note && challenger.note !== challenger.name) item.append(` · ${challenger.note}`)
      list.append(item)
    }
    details.append(list)
  }

  const footer = node('footer', 'card-links')
  footer.append(link('Weights on HF', card.links.huggingface_weights),
    link('Self-host recipe', card.links.self_host_recipes), link('Raw JSON', card.links.catalog_json))
  article.append(details, footer)
  return article
}

export function mountModels() {
  const modelSearch = byId('model-search')
  const tierButtons = byId('tiers')
  const cards = byId('cards')
  let selectedTier = ''
  let modelEntries = []

  function filterModels() {
    const query = modelSearch.value.toLowerCase().trim()
    let shown = 0
    for (const { element, tier, searchable } of modelEntries) {
      element.hidden = Boolean(selectedTier && tier !== selectedTier) || !searchable.includes(query)
      if (!element.hidden) shown++
    }
    for (const button of tierButtons.children) button.setAttribute('aria-pressed', String(button.value === selectedTier))
    byId('results-count').textContent = shown
      ? `${shown} of ${modelEntries.length} models`
      : 'No models match this search. Try another term or tier.'
  }

  function renderModels(feed) {
    const nextEntries = feed.cards.map(card => ({
      element: modelCard(card),
      tier: card.lane,
      searchable: [card.model_id, card.display_name, card.current_open_choice.repo, card.current_open_choice.license].join(' ').toLowerCase(),
    }))
    const tiers = new Set(nextEntries.map(model => model.tier))
    const buttons = [choiceButton('All models', ''), ...feed.lanes.filter(tier => tiers.has(tier.id))
      .map(tier => choiceButton(tier.label, tier.id))]
    cards.replaceChildren(...nextEntries.map(model => model.element))
    tierButtons.replaceChildren(...buttons)
    byId('model-count').textContent = accessBreakdown(feed)
    byId('tax-rate').textContent = `${number(feed.effective_tax_rate * 100, 2)}%`
    byId('price-version').textContent = feed.price_version
    modelEntries = nextEntries
    if (!tiers.has(selectedTier)) selectedTier = ''
    byId('model-controls').hidden = false
    filterModels()
  }

  tierButtons.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    selectedTier = button.value
    filterModels()
  })
  modelSearch.addEventListener('input', filterModels)

  return mountRefresh(loadModelCatalog, renderModels, feed => `Model cards dated ${feed.updated_at}.`)
}
