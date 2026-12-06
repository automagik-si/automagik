import { accessLabels, licenseLabels, loadCatalogs, safeHref, stageLabels } from './catalogs.js'
import { WORKLOAD_PRESETS, evaluateGPUEconomics, parseWorthitExport } from './gpu-economics.js'

const byId = id => document.getElementById(id)
const number = (value, digits = 1) => Number.isFinite(value)
  ? value.toLocaleString('en-US', { maximumFractionDigits: digits })
  : '—'
const usd = (value, digits = 2) => Number.isFinite(value)
  ? value.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits })
  : '—'
const payback = months => months === null ? 'No cash payback' : `${number(months)} mo cash payback`
const rigs = count => `${number(count, 0)} rig${count === 1 ? '' : 's'}`

function node(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined) element.textContent = text
  return element
}

function link(text, url) {
  const href = safeHref(url)
  if (!href) return node('span', '', text)
  const anchor = node('a', '', text)
  anchor.href = href
  anchor.rel = 'noopener noreferrer'
  return anchor
}

function badge(text, tone = '') {
  return node('span', `badge ${tone}`, text)
}

function definition(label, value, note) {
  const pair = node('div')
  const content = node('dd')
  content.append(node('span', 'amount', value))
  if (note) content.append(node('small', 'metric-note', note))
  pair.append(node('dt', '', label), content)
  return pair
}

function metricList(className, values) {
  const list = node('dl', className)
  list.append(...values.map(values => definition(...values)))
  return list
}

function labeledParagraph(label, content) {
  const paragraph = node('p')
  paragraph.append(node('strong', '', label), ' ', content)
  return paragraph
}

function modelCard(card) {
  const choice = card.current_open_choice
  const economics = card.economics
  const audio = economics.billing_mode === 'per_audio_second_estimated'
  const estimated = audio || economics.billing_mode === 'estimated_until_measured_receipt'
  const liveReceipt = card.live_receipt
  const passed = liveReceipt?.verdict === 'PASS'
  const verified = card.stage === 'live_verified' && passed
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
    const title = passed ? 'Live verified receipt (PASS)' : `Baseline receipt (${verdict} — tuning)`
    const strip = node('div', `receipt-strip ${passed ? 'live' : 'warning'}`)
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

function choiceButton(text, value) {
  const button = node('button', '', text)
  button.type = 'button'
  button.value = value
  return button
}

function renderModels(feed) {
  const total = feed.cards.length
  const restricted = feed.cards.filter(card => card.access === 'verified_accounts_only').length
  byId('model-count').textContent =
    `${total} (${total - restricted} open access, ${restricted} verified accounts)`
  byId('tax-rate').textContent = `${number(feed.effective_tax_rate * 100, 2)}%`
  byId('price-version').textContent = feed.price_version

  modelEntries = feed.cards.map(card => ({
    element: modelCard(card),
    tier: card.lane,
    searchable: [card.model_id, card.display_name, card.current_open_choice.repo, card.current_open_choice.license].join(' ').toLowerCase(),
  }))
  const tiers = new Set(modelEntries.map(model => model.tier))
  const buttons = [choiceButton('All models', ''), ...feed.lanes.filter(tier => tiers.has(tier.id))
    .map(tier => choiceButton(tier.label, tier.id))]
  if (!tiers.has(selectedTier)) selectedTier = ''
  tierButtons.replaceChildren(...buttons)
  cards.replaceChildren(...modelEntries.map(model => model.element))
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

const presetButtons = byId('presets')
const presetNames = { solo: 'Solo', power: 'Power', team: 'Team' }
const share = byId('replaceable')
const electricity = byId('electricity')
const missRate = byId('cache-miss')
const showIncompatible = byId('show-incompatible')
const verdict = byId('verdict')
const gpuRows = byId('gpu-rows')
const settingsStatus = byId('settings-status')
const recipeStatus = byId('recipe-status')
const importStatus = byId('import-status')
const verdictLabels = { keep_api: 'KEEP CLOUD API', rent: 'START BY RENTING', buy: 'BUY HARDWARE' }
let catalogs
let preset = 'power'
let workload = WORKLOAD_PRESETS[preset].input

for (const key of Object.keys(WORKLOAD_PRESETS)) presetButtons.append(choiceButton(presetNames[key], key))

function renderVerdict(summary) {
  const { best_rent: rent, best_buy: buy, best_overall: best } = summary
  const badges = node('div', 'badges')
  badges.append(badge(verdictLabels[summary.verdict], summary.verdict === 'keep_api' ? 'proposal' : 'live'))
  if (summary.spend_basis === 'list_equivalent') badges.append(badge('API list-equivalent', 'proposal'))
  if (workload.proof === 'floor') badges.append(badge('Workload floor', 'proposal'))
  if (workload.has_unpriced) badges.append(badge('Some usage unpriced', 'proposal'))

  let title = 'Keep your cloud API for now'
  let rationale = 'The measured configurations do not clear the savings and payback thresholds for this workload.'
  if (summary.verdict === 'buy') {
    title = `Buy ${buy.gpu.name}`
    rationale = `${rigs(buy.rigs_needed)} · ${usd(buy.capex_usd)} upfront · ${payback(buy.cash_payback_months)}.`
  } else if (summary.verdict === 'rent') {
    title = `Rent ${rent.gpu.name}`
    rationale = `${rigs(rent.rigs_needed)} · ${usd(summary.replaceable_api_usd - rent.monthly_rent_usd)} estimated monthly savings.`
  } else if (!best) {
    rationale = 'No measured configuration meets your context, vision, and minimum stream speed requirements.'
  }

  const figures = metricList('verdict-metrics', [
    ['Replaceable API / mo', usd(summary.replaceable_api_usd), `${usd(summary.monthly_api_usd)} total API spend`],
    ['Best rent / mo', rent ? usd(rent.monthly_rent_usd) : '—', rent?.gpu.name],
    ['Best buy / mo', buy ? usd(buy.monthly_buy_usd) : '—', buy && payback(buy.cash_payback_months)],
  ])
  const notes = node('div', 'muted verdict-notes')
  const trial = summary.verdict === 'buy' ? buy : rent
  notes.append(node('p', '', trial
    ? `A one-week rental trial on ${trial.gpu.name} is estimated at ${usd(trial.week_trial_rent_usd)} at this duty cycle.`
    : 'A one-week trial estimate is available when a measured configuration fits.'))
  if (summary.spend_basis === 'list_equivalent') {
    notes.append(node('p', '', 'List-equivalent API prices estimate usage value. Enter actual subscription spend in your Worthit export to compare cash savings.'))
  } else if (workload.subscription_usd > 0) {
    notes.append(node('p', '', 'Subscription savings depend on whether you can downgrade or cancel your plan.'))
  }
  if (workload.proof === 'floor') notes.append(node('p', '', 'The imported logs cover a lower bound of workload activity.'))
  if (summary.duty_sensitive) {
    notes.append(node('p', '', `Switching duty cycle changes the verdict to “${verdictLabels[summary.verdict_if_toggled_duty].toLowerCase()}”.`))
  }
  verdict.replaceChildren(badges, node('h3', '', title), node('p', '', rationale), figures, notes)
}

function cell(primary, secondary, numeric = false) {
  const result = node('td', numeric ? 'number' : '', primary)
  if (secondary) result.append(node('small', '', secondary))
  return result
}

function gpuRow(row, hasOutput) {
  const { entry, gpu } = row
  const result = node('tr')
  result.dataset.fit = row.fits ? 'yes' : 'no'
  const name = node('th', '', gpu.name)
  name.scope = 'row'
  name.append(node('small', '', `${number(gpu.vram_gib_total)} GiB VRAM`))

  const rent = cell(usd(row.monthly_rent_usd), gpu.rent_sku_match === 'approx' ? 'Approximate rental match' : '', true)
  if (gpu.rent_floor_usd_per_hr != null) {
    rent.append(node('small', '', `Market floor ${usd(gpu.rent_floor_usd_per_hr, 3)}/hr`))
  }
  const recipe = node('td')
  const copy = choiceButton('Copy self-host recipe', entry.recipe_id)
  copy.dataset.copyRecipe = ''
  recipe.append(copy)
  result.append(name, cell(entry.engine, [entry.weights_quant, entry.kv_quant && `${entry.kv_quant} KV`].filter(Boolean).join(' · ')),
    cell(row.fits ? `Fits · ${rigs(row.rigs_needed)}` : 'Incompatible',
      row.fits ? `${number(entry.fit.context_tokens_per_slot, 0)} context / slot · ${row.max_c_at_sla} streams / rig at target` : row.fit_failures.join(' · ')),
    cell(number(row.solo_decode_tps), `${number(row.saturated_decode_tps)} aggregate at ${row.saturated_concurrency} concurrent`, true),
    rent, cell(usd(row.monthly_buy_usd), payback(row.cash_payback_months), true),
    cell(hasOutput ? `${usd(row.rent_usd_per_1m_out)} rent` : '—', hasOutput ? `${usd(row.buy_usd_per_1m_out)} buy` : '', true),
    cell(hasOutput ? number(row.wh_per_1m_out) : '—', '', true), recipe)
  return result
}

function renderCalculator() {
  if (!catalogs) return
  for (const button of presetButtons.children) button.setAttribute('aria-pressed', String(button.value === preset))
  byId('workload-summary').textContent = preset
    ? `${WORKLOAD_PRESETS[preset].label} · ${WORKLOAD_PRESETS[preset].desc}`
    : `Imported ${number(workload.period_days)}-day workload · ${number(workload.tokens.output_total, 0)} output tokens`
  byId('replaceable-value').textContent = `${share.value}%`

  const invalid = !electricity.validity.valid || !missRate.validity.valid
  settingsStatus.hidden = !invalid
  settingsStatus.textContent = invalid
    ? 'Enter a nonnegative electricity rate and a cache miss rate from 0% to 100%. Showing the last valid estimate.'
    : ''
  if (invalid) return

  const summary = evaluateGPUEconomics(catalogs.economics, workload, {
    replaceable_share: share.valueAsNumber / 100,
    always_on: document.querySelector('input[name="duty"]:checked').value === 'always',
    need_host_rig: byId('host-rig').checked,
    kwh_rate_usd: electricity.valueAsNumber,
    local_cache_miss_rate: missRate.valueAsNumber / 100,
  })
  renderVerdict(summary)
  const rows = summary.rows.filter(row => showIncompatible.checked || row.fits)
  if (rows.length) {
    gpuRows.replaceChildren(...rows.map(row => gpuRow(row, summary.monthly_output_tokens > 0)))
  } else {
    const message = cell('No configurations fit this workload. Show incompatible GPUs to see why.')
    message.colSpan = 9
    const row = node('tr')
    row.append(message)
    gpuRows.replaceChildren(row)
  }
}

presetButtons.addEventListener('click', event => {
  const button = event.target.closest('button')
  if (!button) return
  preset = button.value
  workload = WORKLOAD_PRESETS[preset].input
  importStatus.replaceChildren()
  renderCalculator()
})

byId('import-workload').addEventListener('click', () => {
  let result
  try {
    result = parseWorthitExport(byId('worthit-json').value)
  } catch {
    result = { ok: false, error: 'Expected numeric values inside a Worthit workload object.' }
  }
  if (!result.ok) {
    importStatus.replaceChildren(node('p', 'warning', result.error))
    return
  }
  preset = ''
  workload = result.data
  importStatus.replaceChildren(node('p', '', 'Worthit workload applied.'))
  if (result.warnings.length) {
    const warnings = node('ul', 'muted')
    warnings.append(...result.warnings.map(warning => node('li', '', warning)))
    importStatus.append(warnings)
  }
  renderCalculator()
})

byId('calculator-controls').addEventListener('input', renderCalculator)
showIncompatible.addEventListener('change', renderCalculator)

gpuRows.addEventListener('click', async event => {
  const button = event.target.closest('button[data-copy-recipe]')
  if (!button) return
  const recipe = catalogs.recipesById.get(button.value)
  const clipboardText = [recipe.agent_prompt, recipe.deploy_cmd].filter(Boolean).join('\n\n')
  try {
    await navigator.clipboard.writeText(clipboardText)
    button.textContent = 'Copied'
    recipeStatus.textContent = `Copied self-host recipe for ${recipe.id}.`
    window.setTimeout(() => { button.textContent = 'Copy self-host recipe' }, 2000)
  } catch {
    const manualCopy = node('textarea')
    manualCopy.readOnly = true
    manualCopy.value = clipboardText
    manualCopy.setAttribute('aria-label', 'Self-host recipe text')
    recipeStatus.replaceChildren(node('p', '', 'Clipboard unavailable. Copy the recipe text below.'), manualCopy)
    manualCopy.focus()
    manualCopy.select()
  }
})

const refresh = byId('refresh-feeds')
const feedStatus = byId('feed-status')

function renderAll() {
  renderModels(catalogs.models)
  const { model, updated_at: date } = catalogs.economics
  byId('methodology').textContent =
    `${model} · receipts dated ${date}. Monthly buy cost includes amortized hardware and `
    + 'electricity. Cash payback compares the upfront cost with replaceable API spend minus '
    + 'electricity.'
  renderCalculator()
  byId('calculator-content').hidden = false
}

async function updateCatalogs(fresh) {
  refresh.disabled = true
  if (fresh) feedStatus.textContent = 'Checking GitHub for updated catalogs…'
  try {
    const next = await loadCatalogs(fresh)
    if (!catalogs) {
      electricity.value = next.economics.defaults.kwh_rate_usd
      missRate.value = next.economics.defaults.local_cache_miss_rate * 100
    }
    const previous = catalogs
    const previousTier = selectedTier
    try {
      catalogs = next
      renderAll()
    } catch (err) {
      catalogs = previous
      selectedTier = previousTier
      if (previous) renderAll()
      throw err
    }
    const source = fresh ? 'GitHub catalogs' : 'Bundled catalogs'
    feedStatus.textContent = `${source} · Model cards dated ${catalogs.models.updated_at}.`
  } catch {
    feedStatus.textContent = catalogs
      ? 'GitHub refresh unavailable. The current catalogs are still in use.'
      : 'Bundled catalogs could not be loaded. Reload the page or try refreshing from GitHub.'
  } finally {
    refresh.disabled = false
  }
}
refresh.addEventListener('click', () => updateCatalogs(true))
updateCatalogs(false)
