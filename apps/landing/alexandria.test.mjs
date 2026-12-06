import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { fileText, scan } from '../../herdr/scripts/privacy-check.mjs'
import { weUnfold } from './scripts/build-pages.mjs'
import { isGPUCatalog, isModelCatalog, isRecipeCatalog, safeHref } from './alexandria/catalogs.js'
import {
  DEFAULT_ECONOMICS, HOST_IDLE_WATTS_WHEN_GPU_ONLY, HOST_LOAD_WATTS_WHEN_GPU_ONLY,
  MIN_MONTHLY_SAVINGS_USD, WORKLOAD_PRESETS, evaluateGPUEconomics, parseWorthitExport,
} from './alexandria/gpu-economics.js'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const json = path => JSON.parse(read(path))
const cards = json('./alexandria/data/model-cards.json')
const feed = json('./alexandria/open.json')
const economics = json('./alexandria/data/gpu-economics.json')
const recipes = json('./alexandria/data/recipes.json')
const privacyList = json('../../herdr/scripts/privacy-list.json')
const options = { replaceable_share: .8, always_on: false, need_host_rig: true }

const worthit = {
  schema_version: '1.1', source: 'worthit', period_days: 15, currency: 'USD',
  subscription_usd: 200, list_equivalent_usd: 310.40, has_unpriced: false, proof: 'measured',
  machines: { read: 1, missing: 0, left_out: 0 }, days_with_logs: 12,
  tokens: { input_uncached: 18_500_000, cache_read: 340_000_000, cache_write: 22_000_000, output_total: 9_200_000, output_reasoning: null },
  workload: { active_hours: 140, p95_sessions_per_hour: 3, p95_context_tokens: 48_000, max_context_tokens: 120_000 },
}
const parse = payload => parseWorthitExport(JSON.stringify(payload))
const near = (value, expected) => assert.ok(Math.abs(value - expected) <= 1e-9 * Math.max(1, expected), `${value} ≈ ${expected}`)

test('the bundled roster has 25 distinct public listings with permissive open weights and proposed carbon removal', () => {
  assert.equal(isModelCatalog(cards), true)
  assert.equal(cards.total_public_models, 25)
  assert.equal(cards.cards.length, 25)
  assert.equal(new Set(cards.cards.map(card => card.model_id)).size, 25)
  assert.equal(cards.carbon_credits_status, 'proposal_until_first_public_receipt')
  for (const card of cards.cards) {
    const { model_id: id, current_open_choice: choice } = card
    assert.match(id, /^alex(?:-[a-z0-9]+)*$/)
    assert.ok(['public', 'open_commons', 'verified_accounts_only'].includes(card.access), id)
    assert.ok(['apache-2.0', 'mit', 'bsd-2-clause'].includes(choice.license), id)
    assert.equal(new URL(choice.huggingface_url).origin, 'https://huggingface.co')
    assert.equal(new URL(card.links.huggingface_weights).origin, 'https://huggingface.co')
    assert.equal(card.economics.carbon_status, cards.carbon_credits_status, id)
    assert.ok(card.economics.carbon_2x_usd_per_1m_out >= 0, id)
    assert.equal(card.evolution.will_publish_own_weights_to_hf, true, id)
    assert.match(choice.origin.future_own_weights_commitment, /Hugging Face/)
    for (const challenger of card.evolution.challengers) {
      if (challenger.huggingface_url) assert.equal(new URL(challenger.huggingface_url).origin, 'https://huggingface.co')
      if (challenger.license) assert.ok(['apache-2.0', 'mit', 'bsd-2-clause'].includes(challenger.license), id)
    }
  }
})

test('open.json publishes the public roster and honors the Charter commitments', () => {
  assert.equal(feed.schema_version, '1.0')
  assert.equal(feed.initiative, 'Alexandria')
  assert.equal(feed.total_public_models, 25)
  assert.deepEqual(feed.models.map(model => model.model_id).sort(),
    cards.cards.map(card => card.model_id).sort())
  for (const model of feed.models) {
    assert.ok(['apache-2.0', 'mit', 'bsd-2-clause'].includes(model.license), model.model_id)
  }

  const ledger = feed.sustainability_ledger
  const carbonCredits = feed.fair_economics.carbon_credits
  assert.equal(ledger.status, 'proposal_until_first_public_receipt')
  assert.equal(ledger.first_public_retirement_receipt_url, null)
  assert.equal(ledger.retired_tonnes_verified, 0)
  assert.deepEqual(ledger.receipts, [])
  assert.equal(carbonCredits.status, ledger.status)
  assert.equal(carbonCredits.enabled, false)
  assert.equal(carbonCredits.proposal_mode, true)
  assert.equal(carbonCredits.first_public_retirement_receipt_url, null)
  assert.equal(carbonCredits.no_crypto_carbon_tokens, true)
  assert.equal(ledger.zero_crypto_tokens, true)
  assert.equal(feed.sovereignty_and_privacy.zero_crypto_tokens, true)
})

test('verified stages in both snapshots are backed by passing model-card receipts', () => {
  const cardsById = new Map(cards.cards.map(card => [card.model_id, card]))
  assert.ok(cards.cards.some(card => card.stage === 'live_verified'))
  for (const card of cards.cards) {
    if (card.stage === 'live_verified') {
      assert.equal(card.live_receipt?.verdict, 'PASS', card.model_id)
    }
  }
  for (const model of feed.models) {
    // The summary feed omits per-role receipts. The model-card snapshot carries them.
    const card = cardsById.get(model.model_id)
    assert.equal(model.stage, card.stage, model.model_id)
    assert.equal(model.billing_mode, card.economics.billing_mode, model.model_id)
    if (model.stage === 'live_verified') {
      assert.equal(card.live_receipt?.verdict, 'PASS', model.model_id)
    }
  }
})

test('the transparency feed labels token and audio price estimates', () => {
  const modes = ['estimated_until_measured_receipt', 'per_audio_second_estimated']
  for (const mode of modes) {
    const estimates = feed.models.filter(model => model.billing_mode === mode)
    assert.ok(estimates.length > 0, mode)
    for (const model of estimates) {
      assert.equal(model.pricing_basis, 'estimated_until_measured_receipt', model.model_id)
    }
  }
})

test('alex-guard uses the published Qwen3Guard generative weights in both snapshots', () => {
  const repo = 'Qwen/Qwen3Guard-Gen-0.6B'
  const guard = cards.cards.find(card => card.model_id === 'alex-guard')
  assert.equal(guard.current_open_choice.repo, repo)
  assert.equal(guard.current_open_choice.huggingface_url, `https://huggingface.co/${repo}`)
  assert.equal(guard.links.huggingface_weights, `https://huggingface.co/${repo}`)
  assert.equal(feed.models.find(model => model.model_id === 'alex-guard').base_model, repo)
})

test('catalog validation rejects private roles, nonpermissive weights, unsafe links, and malformed receipts', () => {
  const changed = change => {
    const copy = structuredClone(cards)
    change(copy.cards[0])
    assert.equal(isModelCatalog(copy), false)
  }
  changed(card => { card.access = 'private' })
  changed(card => { card.current_open_choice.license = 'cc-by-nc-4.0' })
  changed(card => { card.links.catalog_json = 'javascript:alert(1)' })
  changed(card => { card.current_open_choice.huggingface_url = 'https://huggingface.co.example.org/weights' })
  changed(card => { card.live_receipt.prompts_total = 0 })
  for (const unsafe of [null, '/alexandria/', '//example.org', 'http://example.org', 'https://user@example.org', 'https://']) {
    assert.equal(safeHref(unsafe), null)
  }
  assert.equal(safeHref('https://example.org/model'), 'https://example.org/model')
})

test('catalog validation requires a nonempty verdict on each supplied receipt', () => {
  const copy = structuredClone(cards)
  const card = copy.cards.find(card => card.stage === 'live_verified')
  for (const verdict of [undefined, null, 1, '', '   ']) {
    card.live_receipt.verdict = verdict
    assert.equal(isModelCatalog(copy), false, String(verdict))
  }
  for (const verdict of ['PASS', 'REJECT']) {
    card.live_receipt.verdict = verdict
    assert.equal(isModelCatalog(copy), true, verdict)
  }
  card.live_receipt = null
  assert.equal(isModelCatalog(copy), true)
})

test('measured GPU shape, decode points, defaults, and recipe references validate', () => {
  assert.equal(isGPUCatalog(economics), true)
  assert.equal(isRecipeCatalog(recipes), true)
  const ids = new Set(recipes.recipes.map(recipe => recipe.id))
  for (const entry of economics.entries) assert.ok(ids.has(entry.recipe_id), entry.recipe_id)
  const copy = structuredClone(economics)
  copy.entries[0].fit.parallel_slots = 1e100
  assert.equal(isGPUCatalog(copy), false)
  assert.equal(isGPUCatalog({ ...economics, defaults: { ...economics.defaults, horizon_months: 0 } }), false)
  assert.equal(isRecipeCatalog({ ...recipes, recipes: [{ id: 'missing-copy-text' }] }), false)
})

test('all presets preserve the measured rankings and compare the same workload at both duty cycles', () => {
  const expected = {
    solo: ['rent', 'keep_api', 97.344, 28.7276],
    power: ['rent', 'buy', 243.36, 42.96416],
    team: ['buy', 'buy', 1135.68, 161.85664],
  }
  assert.deepEqual(Object.keys(WORKLOAD_PRESETS), Object.keys(expected))
  for (const [key, { input }] of Object.entries(WORKLOAD_PRESETS)) {
    const [sleepVerdict, alwaysVerdict, api, rent] = expected[key]
    const sleep = evaluateGPUEconomics(economics, input, options)
    const always = evaluateGPUEconomics(economics, input, { ...options, always_on: true })
    assert.equal(sleep.rows.length, economics.entries.length)
    assert.equal(sleep.verdict, sleepVerdict, key)
    assert.equal(always.verdict, alwaysVerdict, key)
    assert.equal(sleep.verdict_if_toggled_duty, always.verdict, key)
    assert.equal(always.verdict_if_toggled_duty, sleep.verdict, key)
    assert.equal(sleep.duty_sensitive, sleepVerdict !== alwaysVerdict, key)
    near(sleep.replaceable_api_usd, api)
    near(sleep.best_rent.monthly_rent_usd, rent)
    near(sleep.monthly_output_tokens, always.monthly_output_tokens)
    const alwaysById = new Map(always.rows.map(row => [row.entry.recipe_id, row]))
    for (const row of sleep.rows) {
      const counterpart = alwaysById.get(row.entry.recipe_id)
      assert.equal(row.fits, counterpart.fits)
      assert.equal(row.rigs_needed, counterpart.rigs_needed)
      assert.ok(row.monthly_rent_usd <= counterpart.monthly_rent_usd)
      assert.ok(row.monthly_power_usd <= counterpart.monthly_power_usd)
    }
    for (const summary of [sleep, always]) {
      assert.ok(summary.best_buy.fits && summary.best_rent.fits)
      const outMillions = summary.monthly_output_tokens / 1e6
      for (const row of summary.rows) {
        near(row.monthly_rent_usd, row.rent_usd_per_1m_out * outMillions)
        near(row.monthly_buy_usd, row.buy_usd_per_1m_out * outMillions)
        near(row.monthly_kwh * 1000, row.wh_per_1m_out * outMillions)
      }
    }
  }
})

test('GPU-only power includes measured overhead, and payback uses full capex over cash savings', () => {
  assert.equal(HOST_IDLE_WATTS_WHEN_GPU_ONLY, 65)
  assert.equal(HOST_LOAD_WATTS_WHEN_GPU_ONLY, 85)
  assert.equal(MIN_MONTHLY_SAVINGS_USD, 15)
  const input = WORKLOAD_PRESETS.power.input
  const summary = evaluateGPUEconomics(economics, input, options)
  const row = summary.best_buy
  const { measured } = row.entry
  assert.equal(measured.power_scope, 'gpu')
  const hoursOn = Math.max(summary.monthly_active_hours, row.busy_hours_month / row.rigs_needed)
  const idleHours = row.rigs_needed * hoursOn - row.busy_hours_month
  const idleWatts = measured.wall_watts.idle + HOST_IDLE_WATTS_WHEN_GPU_ONLY
  const busyWatts = measured.wall_watts.saturated + HOST_LOAD_WATTS_WHEN_GPU_ONLY
  const expectedKwh = (idleHours * idleWatts + row.busy_hours_month * busyWatts) * DEFAULT_ECONOMICS.power_overhead / 1000
  near(row.monthly_kwh, expectedKwh)
  near(row.monthly_power_usd, expectedKwh * DEFAULT_ECONOMICS.kwh_rate_usd)
  near(row.capex_usd, row.rigs_needed * (row.gpu.host_rig_price_usd + row.gpu.config_price_usd))
  near(row.monthly_buy_usd, row.capex_usd * (1 - DEFAULT_ECONOMICS.residual_pct) / DEFAULT_ECONOMICS.horizon_months + row.monthly_power_usd)
  near(row.cash_payback_months, row.capex_usd / (summary.replaceable_api_usd - row.monthly_power_usd))

  const existingRig = evaluateGPUEconomics(economics, input, { ...options, need_host_rig: false })
  const sameGPU = existingRig.rows.find(candidate => candidate.entry.recipe_id === row.entry.recipe_id)
  near(sameGPU.capex_usd, row.rigs_needed * row.gpu.config_price_usd)
  const noSpend = evaluateGPUEconomics(economics, input, { ...options, replaceable_share: 0 })
  assert.equal(noSpend.verdict, 'keep_api')
  assert.ok(noSpend.rows.every(row => row.cash_payback_months === null))
})

test('context, vision, and stream speed failures exclude incompatible GPUs from the verdict', () => {
  const workload = structuredClone(WORKLOAD_PRESETS.power.input)
  workload.workload.max_context_tokens = 1_000_000
  workload.workload.needs_vision = true
  const summary = evaluateGPUEconomics(economics, workload, { ...options, min_stream_tps: 1e6 })
  assert.equal(summary.verdict, 'keep_api')
  assert.equal(summary.best_rent, null)
  assert.equal(summary.best_buy, null)
  for (const row of summary.rows) {
    assert.equal(row.fits, false)
    assert.match(row.fit_failures.join(' '), /Context .* exceeds .* slot/)
    assert.match(row.fit_failures.join(' '), /Below .* tok\/s stream SLA/)
    if (!row.entry.fit.vision) assert.ok(row.fit_failures.includes('No native vision'))
  }
})

test('the Worthit v1.1 parser preserves monthly subscription and normalizes list-equivalent spend', () => {
  const result = parse(worthit)
  assert.equal(result.ok, true)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.data.spend_basis, 'billed')
  assert.equal(result.data.spend_is_monthly, true)
  assert.equal(result.data.workload.p95_concurrency, 3)
  assert.equal(result.data.proof, 'measured')
  assert.deepEqual(result.data.machines, worthit.machines)
  const summary = evaluateGPUEconomics(economics, result.data, options)
  assert.equal(summary.monthly_api_usd, 200)
  near(summary.monthly_list_equivalent_usd, 310.40 * 30.42 / 15)

  const floor = parse({
    ...worthit, subscription_usd: null, proof: 'floor', has_unpriced: true,
    workload: { p95_sessions_per_hour: null, p95_context_tokens: null, max_context_tokens: null },
  })
  assert.equal(floor.ok, true)
  assert.equal(floor.data.proof, 'floor')
  assert.equal(floor.data.has_unpriced, true)
  assert.equal(floor.data.spend_basis, 'list_equivalent')
  assert.equal(floor.data.spend_is_monthly, false)
  assert.equal(floor.data.workload.max_context_tokens, 32768)
  assert.match(floor.warnings.join(' '), /list-equivalent.*defaulted parallel sessions.*defaulted context/)
  near(evaluateGPUEconomics(economics, floor.data, options).monthly_api_usd, 310.40 * 30.42 / 15)
})

test('Worthit rejects malformed or empty exports and clamps negative and invalid numerical fields', () => {
  for (const raw of ['', '{invalid', 'null', '[]', '{}', '{"tokens":{"output_total":-12},"subscription_usd":-1}']) {
    assert.equal(parseWorthitExport(raw).ok, false, raw)
  }
  const result = parse({
    ...worthit, period_days: -4,
    tokens: { input_uncached: -50, cache_read: 'garbage', cache_write: -1, output_total: 10, output_reasoning: 15 },
    workload: { active_hours: -5, p95_sessions_per_hour: -5, p95_context_tokens: -5, max_context_tokens: 'garbage' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.data.period_days, 1)
  assert.deepEqual(result.data.tokens, { input_uncached: 0, cache_read: 0, cache_write: 0, output_total: 10, output_reasoning: 10 })
  assert.equal(result.data.workload.active_hours, 1)
  assert.equal(result.data.workload.p95_concurrency, 1)
  assert.equal(result.data.workload.max_context_tokens, 1024)
})

test('Alexandria HTML, CSS, discovery, local assets, and privacy follow the static site contract', () => {
  const html = read('./alexandria/index.html')
  const css = read('./alexandria/alexandria.css')
  assert.equal([...html.matchAll(/<h1\b/gi)].length, 1)
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi)].map(match => match[0]),
    ['<script type="module" src="./alexandria.js"></script>'])
  assert.doesNotMatch(html, /\son[\w-]+\s*=|\b(?:D[1-9]|GTM|rail|release\s+lane|lanes?)\b/i)
  assert.match(html, /<a class="brand" href="\/"[\s\S]*?src="\/assets\/brand\/automagik-lockup-three-colours-ink-header\.svg"/)
  assert.match(html, /<img src="\/assets\/brand\/open-intelligence\/open-intelligence-tag\.svg"/)
  assert.match(html, /rel="canonical" href="https:\/\/automagik\.si\/alexandria\/"/)
  assert.match(read('./sitemap.xml'), /<url><loc>https:\/\/automagik\.si\/alexandria\/<\/loc><\/url>/)
  const llms = read('./llms.txt')
  const listing = '- [Alexandria](https://automagik.si/alexandria/): Open Intelligence'
  assert.ok(llms.includes(`${listing} model cards and measured GPU economics.`))
  for (const source of [html, llms]) {
    for (const [term] of source.matchAll(/open intelligence/gi)) {
      assert.equal(term, 'Open Intelligence')
    }
  }
  const footer = html.slice(html.indexOf('<footer'))
  const footerText = footer.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
  assert.ok(footerText.includes(weUnfold.partOf))
  assert.ok(footerText.includes(weUnfold.openIntelligence))
  assert.match(html, /\(Proposal for roles still in catalog_seed or specialist_target\)/)
  const openJsonUrl = 'https://automagik.si/alexandria/open.json'
  assert.ok(html.includes('<a href="./open.json">Open transparency feed (open.json)</a>'))
  assert.ok(read('./sitemap.xml').includes(`<url><loc>${openJsonUrl}</loc></url>`))
  assert.ok(llms.includes(`- [Alexandria open.json](${openJsonUrl}):`))
  assert.doesNotMatch(css, /@import|url\(\s*['"]?(?:https?:)?\/\//i)
  assert.match(css, /prefers-reduced-motion/)
  assert.match(css, /:focus-visible/)
  const landingRoot = new URL('./', import.meta.url)
  for (const [, href] of html.matchAll(/\b(?:src|href)="([^"]+)"/g)) {
    if (href.startsWith('https://')) continue
    if (href.startsWith('#')) {
      assert.ok(html.includes(`id="${href.slice(1)}"`), href)
      continue
    }
    const asset = new URL(href.replace(/^\//, '../'), new URL('alexandria/', landingRoot))
    assert.ok(statSync(asset.pathname.endsWith('/') ? new URL('index.html', asset) : asset).isFile(), href)
  }
  assert.doesNotMatch(read('./alexandria/alexandria.js'), /innerHTML|outerHTML|insertAdjacentHTML/)
  for (const entry of readdirSync(new URL('alexandria/', landingRoot), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = `${entry.parentPath}/${entry.name}`
    assert.deepEqual(scan(`apps/landing/${file.slice(fileURLToPath(landingRoot).length)}`, fileText(readFileSync(file)), privacyList), [])
  }
})
