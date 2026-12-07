import {
  gpuCatalogForComparison, hydrateFeedsWithMeta, isGPUCatalog, isRecipeCatalog, loadCalculatorCatalogs, referenceGPU,
} from './catalogs.js?v=9f7b4baa'
import {
  badge, byId, cell, choiceButton, definition, metricList, node, number, renderLiveMetricsBadge, usd,
} from './dom.js?v=9f7b4baa'
import { WORKLOAD_PRESETS, evaluateGPUEconomics, parseWorthitExport } from './gpu-economics.js?v=9f7b4baa'

const payback = months => months === null ? 'No cash payback' : `${number(months)} mo cash payback`
const rigs = count => `${number(count, 0)} rig${count === 1 ? '' : 's'}`

export async function mountCalculator() {
  const catalogs = await loadCalculatorCatalogs()
  const presetButtons = byId('presets')
  const presetNames = { solo: 'Solo', power: 'Power', team: 'Team' }
  const share = byId('replaceable')
  const electricity = byId('electricity')
  const missRate = byId('cache-miss')
  const showIncompatible = byId('show-incompatible')
  const includeNiche = byId('include-niche')
  const verdict = byId('verdict')
  const gpuRows = byId('gpu-rows')
  const settingsStatus = byId('settings-status')
  const recipeStatus = byId('recipe-status')
  const importStatus = byId('import-status')
  const verdictLabels = { keep_api: 'KEEP CLOUD API', rent: 'START BY RENTING', buy: 'BUY HARDWARE' }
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
    verdict.replaceChildren(badges, node('h2', '', title), node('p', '', rationale), figures, notes)
  }

  function gpuRow(row, hasOutput, refId) {
    const { entry, gpu } = row
    const result = node('tr')
    result.dataset.fit = row.fits ? 'yes' : 'no'
    result.dataset.gpu = entry.gpu
    const isRef = gpu.is_reference_gpu === true || entry.gpu === refId
    if (isRef) result.dataset.reference = 'true'
    const name = node('th', '', gpu.name)
    name.scope = 'row'
    name.append(node('small', '', `${number(gpu.vram_gib_total)} GiB VRAM${isRef ? ' · Reference GPU' : ''}`))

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

    const summary = evaluateGPUEconomics(gpuCatalogForComparison(catalogs.economics, includeNiche.checked), workload, {
      replaceable_share: share.valueAsNumber / 100,
      always_on: document.querySelector('input[name="duty"]:checked').value === 'always',
      need_host_rig: byId('host-rig').checked,
      kwh_rate_usd: electricity.valueAsNumber,
      local_cache_miss_rate: missRate.valueAsNumber / 100,
    })
    renderVerdict(summary)
    const rows = summary.rows.filter(row => showIncompatible.checked || row.fits)
    if (rows.length) {
      gpuRows.replaceChildren(...rows.map(row => gpuRow(row, summary.monthly_output_tokens > 0, refGPU.id)))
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
  includeNiche.addEventListener('change', renderCalculator)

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

  let refGPU = referenceGPU(catalogs.economics)
  function applyCatalogMeta() {
    const { economics } = catalogs
    refGPU = referenceGPU(economics)
    const { gpu, strata, sglang } = refGPU
    byId('reference-title').textContent = gpu.name
    byId('reference-metrics').replaceChildren(
      definition('Memory', `${number(gpu.vram_gib_total, 0)} GB VRAM`),
      definition('GPU purchase', usd(gpu.config_price_usd, 0)),
      definition('Cloud rent', `${usd(gpu.rent_usd_per_hr, 3)}/hr`),
      definition('Measured solo decode', `${number(strata)} tok/s with Strata`, `${number(sglang)} tok/s with SGLang NVFP4`),
    )
    byId('methodology').textContent =
      `${economics.model} · receipts dated ${economics.updated_at}. Monthly buy cost includes amortized hardware and `
      + 'electricity. Cash payback compares the upfront cost with replaceable API spend minus electricity.'
  }
  applyCatalogMeta()
  electricity.value = catalogs.economics.defaults.kwh_rate_usd
  missRate.value = catalogs.economics.defaults.local_cache_miss_rate * 100
  renderCalculator()
  byId('calculator-status').hidden = true
  byId('calculator-content').hidden = false

  const liveHost = byId('live-metrics-status')
  renderLiveMetricsBadge(liveHost, { source: 'bundled', timestampUtc: catalogs.economics.updated_at })
  hydrateFeedsWithMeta({
    economics: { feed: 'gpu-economics', valid: isGPUCatalog },
    recipes: { feed: 'recipes', valid: isRecipeCatalog },
  }).then(res => {
    if (!res) return
    const nextEcon = res.data.economics ?? catalogs.economics
    const nextRecipesById = res.data.recipes
      ? new Map(res.data.recipes.recipes.map(r => [r.id, r]))
      : catalogs.recipesById
    if (nextEcon.entries.some(entry => !nextRecipesById.has(entry.recipe_id))) return
    catalogs.economics = nextEcon
    catalogs.recipesById = nextRecipesById
    applyCatalogMeta()
    renderCalculator()
    renderLiveMetricsBadge(liveHost, { source: 'live', timestampUtc: res.meta.timestampUtc })
  }).catch(() => {})
}
