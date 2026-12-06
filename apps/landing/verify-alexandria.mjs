import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const routes = [
  ['Overview', '/alexandria/', 'Alexandria', 'home'],
  ['Models', '/alexandria/models/', 'Model Cards', 'models'],
  ['Alex-Bench', '/alexandria/benchmarks/', 'Alex-Bench', 'benchmarks'],
  ['Calculator', '/alexandria/calculator/', 'GPU Rent-vs-Buy Calculator', 'calculator'],
  ['Open Books', '/alexandria/open/', 'Open Books', 'open'],
]

const hasText = (page, text) => page.getByText(text, { exact: true }).waitFor()
const text = (page, selector) => page.locator(selector).innerText()
const localData = async file => JSON.parse(await readFile(new URL(`./alexandria/data/${file}`, import.meta.url), 'utf8'))
const refreshURL = 'https://raw.githubusercontent.com/automagik-si/alexandria/dev/**'

async function verifyHome(page, desktop) {
  await hasText(page, '4 live verified')
  const heroImg = await page.locator('.hero-artwork').evaluate(async img => {
    await img.decode()
    const bitmap = await createImageBitmap(img)
    const dims = { bitmapWidth: bitmap.width, bitmapHeight: bitmap.height }
    bitmap.close()
    return { complete: img.complete, naturalWidth: img.naturalWidth, src: img.currentSrc, ...dims }
  })
  assert.equal(heroImg.complete, true)
  assert.ok(heroImg.naturalWidth > 0)
  if (desktop) {
    assert.ok(heroImg.src.endsWith('/alexandria/assets/alexandria-library-hero.webp'), heroImg.src)
    assert.equal(heroImg.bitmapWidth, 1376)
    assert.equal(heroImg.bitmapHeight, 768)
  } else {
    assert.ok(heroImg.bitmapWidth === 960 || heroImg.bitmapWidth === 1376, `mobile hero width=${heroImg.bitmapWidth}`)
  }

  const highlights = await text(page, '#highlights')
  assert.match(highlights, /25 \(23 open access, 2 verified accounts\)/)
  assert.match(highlights, /373\.5 tok\/s solo · \$2,200 · \$0\.567\/hr/)
  assert.match(highlights, /3 Alex-Bench pillars/)
  assert.match(highlights, /Unfold 92\.3 · AA 25\.0 · Realism 41\.6 · 3\/3 verified/)
  assert.match(highlights, /15% fair margin[\s\S]*10% reserve \+ 5% Commons · 0 crypto tokens/)

  const kaSection = await text(page, '#knowledge-areas-home')
  assert.match(kaSection, /Illustrative preview · Mocked evolution targets/)
  assert.match(kaSection, /52\.97\/100/)
  assert.match(kaSection, /96\.7%/)
  assert.match(kaSection, /\+15\.3 pts/)
  assert.match(kaSection, /FinOps & OCR/)
  assert.equal(await page.locator('#knowledge-areas-home .ka-card').count(), 8)
  assert.equal(await page.locator('#knowledge-areas-home .ka-card.ka-surpasses').count(), 2)
  assert.equal(await page.locator('#knowledge-areas-home .ka-card .badge.live').count(), 0)
  for (const readout of await page.locator('#knowledge-areas-home .ka-card .ka-readout').allTextContents()) {
    assert.match(readout, /Illustrative target/)
  }

  assert.deepEqual((await page.locator('#verified-preview li').allTextContents()).sort(),
    ['alex', 'alex-cx', 'alex-fast', 'alex-free'])
  const benchPreview = await text(page, '#benchmark-preview')
  assert.match(benchPreview, /Unfold 92\.3 · AA 25\.0 · Realism 41\.6[\s\S]*3\/3 verified[\s\S]*52\.97\/100/)
  assert.doesNotMatch(benchPreview, /4,586\.0/)
  assert.equal(await page.locator('.model-card, #calculator-content').count(), 0)
  await page.keyboard.press('Tab')
  assert.equal(await page.locator(':focus').textContent(), 'Skip to content')
  assert.equal(await page.locator(':focus').evaluate(element => getComputedStyle(element).outlineStyle), 'solid')
}

async function verifyModels(page, context, desktop) {
  await hasText(page, '25 of 25 models')
  const card = id => page.locator(`[data-model="${id}"]`)
  const visible = page.locator('.model-card:visible')
  assert.equal(await visible.count(), 25)
  assert.equal(await text(page, '#model-count'), '25 (23 open access, 2 verified accounts)')
  assert.equal(await page.locator('.model-card .badge.live').count(), 4)
  assert.equal(await card('alex').locator('.badge.live').textContent(), 'Live verified')
  assert.equal(await card('alex').locator('.receipt-strip.live > p').textContent(), 'Live verified receipt (PASS):')
  assert.equal(await card('alex-eco').locator('.receipt-strip.warning > p').textContent(), 'Baseline receipt (REJECT — tuning):')
  assert.equal(await card('alex-eco').locator('.badge.live').count(), 0)
  assert.equal(await card('alex-swarm').getByText('Live deployed', { exact: true }).count(), 1)
  for (const id of ['alex-stt', 'alex-guard']) {
    assert.equal(await card(id).locator('.fair-economics .badge').textContent(), 'Estimated')
  }
  assert.match(await card('alex-stt').locator('.metrics').innerText(), /Audio rate[\s\S]+Wh\/hr/)
  assert.equal(await card('alex-guard').getByText('Input only', { exact: true }).count(), 1)
  assert.equal(await card('alex-free').getByText('$0.00', { exact: true }).count(), 2)

  await page.getByRole('button', { name: 'Domain Specialists' }).click()
  const specialists = await visible.count()
  assert.ok(specialists > 1 && specialists < 25)
  const search = page.getByRole('searchbox')
  await search.fill('gigaam-multilingual')
  assert.deepEqual(await visible.evaluateAll(cards => cards.map(card => card.dataset.model)), ['alex-stt'])
  await search.fill('zz-no-matches')
  await page.getByText('No models match this search.', { exact: false }).waitFor()
  await search.fill('')
  await page.getByRole('button', { name: 'All models' }).click()
  assert.equal(await visible.count(), 25)

  if (!desktop) return
  const originalVersion = await text(page, '#price-version')
  let refreshRequests = 0
  const mockedModels = async route => {
    assert.equal(new URL(route.request().url()).pathname.endsWith('/web/model-cards/model-cards.json'), true)
    const data = await localData('model-cards.json')
    data.price_version = 'browser-test-refresh'
    for (const id of ['alex-eco', 'alex-swarm']) data.cards.find(card => card.model_id === id).stage = 'live_verified'
    if (++refreshRequests === 1) data.cards[0].links.catalog_json = 'javascript:alert(1)'
    await route.fulfill({ json: data })
  }
  await context.route(refreshURL, mockedModels)
  try {
    const refresh = page.getByRole('button', { name: 'Refresh from GitHub' })
    await refresh.click()
    await page.getByText('GitHub refresh unavailable.', { exact: false }).waitFor()
    assert.equal(await text(page, '#price-version'), originalVersion)
    assert.equal(await visible.count(), 25)

    await page.getByRole('button', { name: 'Domain Specialists' }).click()
    await search.fill('gigaam-multilingual')
    await page.locator('#tiers').evaluate(element => {
      element.replaceChildren = () => {
        delete element.replaceChildren
        throw new Error('Simulated catalog render failure')
      }
    })
    await refresh.click()
    await page.getByText('GitHub refresh unavailable.', { exact: false }).waitFor()
    assert.equal(await text(page, '#price-version'), originalVersion)
    assert.equal(await search.inputValue(), 'gigaam-multilingual')
    assert.equal(await page.getByRole('button', { name: 'Domain Specialists' }).getAttribute('aria-pressed'), 'true')
    assert.deepEqual(await visible.evaluateAll(cards => cards.map(card => card.dataset.model)), ['alex-stt'])
    assert.equal(refreshRequests, 2)

    await refresh.click()
    await page.getByText('GitHub catalogs', { exact: false }).waitFor()
    assert.equal(await text(page, '#price-version'), 'browser-test-refresh')
    assert.equal(refreshRequests, 3)
    await search.fill('')
    await page.getByRole('button', { name: 'All models' }).click()
    assert.equal(await card('alex-eco').getByText('Live tuning', { exact: true }).count(), 1)
    assert.equal(await card('alex-swarm').locator('.badge.live').count(), 0)
    assert.equal(await card('alex-swarm').getByText('Live receipt pending', { exact: true }).count(), 1)
    assert.equal(await visible.count(), 25)
  } finally {
    await context.unroute(refreshURL, mockedModels)
  }
}

async function verifyBenchmarks(page, context, desktop, origin) {
  await page.locator('#wave3-grid .wave3-card').first().waitFor()

  // Drawer is collapsed by default, keeping primary public view clean of tuning & legacy strings
  const drawer = page.locator('#methodology-drawer')
  assert.equal(await drawer.evaluate(el => el.open), false)
  assert.equal(await page.locator('#benchmarks-status').isVisible(), false)
  const visibleMainText = await page.locator('main').innerText()
  assert.doesNotMatch(visibleMainText, /4,586\.0|30\.4|25\.7|Opus rubric|REJECT — tuning/)
  const bodyText = await page.evaluate(() => document.body.innerText)
  assert.doesNotMatch(bodyText, /\bundefined\b|\bNaN\b/)

  // 1. Above-the-Fold 3/3 Composite Banner & 3-Pillar Live Scoreboard Plinth
  const compositeBanner = await text(page, '#composite-banner')
  assert.match(compositeBanner, /Alex-Bench Composite[\s\S]*3\/3 Pillars Live Verified[\s\S]*52\.97[\s\S]*158\.90 \/ 300/i)
  assert.match(compositeBanner, /#1 Public Reference: 1× RTX 5090 32GB[\s\S]*5\/5 pass[\s\S]*41\.6 Neon Judge[\s\S]*4,241 score[\s\S]*272\.8 tok\/s/i)

  const scoreboard = await text(page, '#scoreboard-grid')
  assert.equal(await page.locator('#realism-pillar-status.badge.live').count(), 1)
  assert.match(scoreboard, /Live verified[\s\S]*Realism Mark v2\.0[\s\S]*41\.6\s+\/ 100 avg/)
  assert.match(scoreboard, /#1 1× RTX 5090 32GB[\s\S]*5\/5 pass[\s\S]*4,241 score[\s\S]*272\.8 tok\/s/)
  assert.match(scoreboard, /Live verified[\s\S]*Unfold Bench[\s\S]*92\.3[\s\S]*\+27\.9 vs #1 local[\s\S]*100% PT-BR[\s\S]*24\/24 memory_decide/)
  assert.match(scoreboard, /Live verified[\s\S]*Artificial Analysis[\s\S]*25\.0[\s\S]*83\.3%[\s\S]*AIME 2025 \(32K\)[\s\S]*25\/30/)

  // 2. Interactive Pareto Frontier SVG & Controls
  const paretoSvg = page.locator('#pareto-chart-host svg.pareto-svg')
  assert.equal(await paretoSvg.count(), 1)
  assert.equal(await paretoSvg.getAttribute('role'), 'group')
  const paretoButtons = paretoSvg.getByRole('button')
  assert.equal(await paretoButtons.count(), 6)
  assert.equal(await paretoSvg.locator('.pareto-point').count(), 6)
  assert.equal(await paretoSvg.locator('.pareto-point.is-5090 .pareto-halo-5090').count(), 1)
  assert.equal(await paretoSvg.locator('.pareto-curve').count(), 1)

  await page.locator('#pareto-xaxis').getByRole('button', { name: 'Real-Time FPS' }).click()
  assert.match(await paretoSvg.textContent(), /Average WebGL Real-Time FPS/)
  assert.equal(await paretoSvg.locator('.pareto-point').count(), 6)

  await page.locator('#pareto-xaxis').getByRole('button', { name: 'Cloud Rent ($/hr)' }).click()
  assert.match(await paretoSvg.textContent(), /Measured Cloud GPU Rent/)
  assert.equal(await paretoSvg.locator('.pareto-point').count(), 6)

  await page.locator('#pareto-xaxis').getByRole('button', { name: 'Effective Speed (tok/s)' }).click()
  await page.locator('#pareto-fleet').getByRole('button', { name: '1× RTX 5090 Reference' }).click()
  assert.equal(await paretoSvg.locator('.pareto-point').count(), 1)
  assert.match(await text(page, '#pareto-readout'), /1× NVIDIA GeForce RTX 5090 32GB[\s\S]*272\.8 tok\/s/)

  await page.locator('#pareto-fleet').getByRole('button', { name: 'Production Fleet' }).click()
  assert.equal(await paretoSvg.locator('.pareto-point').count(), 5)
  await page.locator('#pareto-fleet').getByRole('button', { name: 'All Stacks' }).click()
  await page.locator('#pareto-quant').getByRole('button', { name: 'NVFP4 / BF16 KV' }).click()
  assert.equal(await paretoSvg.locator('.pareto-point').count(), 2)
  await page.locator('#pareto-quant').getByRole('button', { name: 'All Quants' }).click()
  assert.equal(await paretoSvg.locator('.pareto-point').count(), 6)

  // Click the RTX 5090 point marker in SVG and confirm live detail readout updates
  await paretoSvg.locator('.pareto-point.is-5090 .pareto-dot-5090').click()
  assert.match(await text(page, '#pareto-readout'), /41\.6 \/ 45\.0/)
  assert.match(await text(page, '#pareto-readout'), /272\.8 tok\/s/)

  // Keyboard focus + Enter activation on a Pareto data point button inside role="group" SVG
  const topPointButton = paretoSvg.getByRole('button', { name: /RTX PRO 6000 Blackwell Server/i })
  await topPointButton.focus()
  await page.keyboard.press('Enter')
  assert.equal(await topPointButton.evaluate(el => el.classList.contains('is-selected')), true)
  assert.match(await text(page, '#pareto-readout'), /1× RTX PRO 6000[\s\S]*51\.5/)

  // 3. Interactive Quantization & Thinking Comparator
  const thinking = page.locator('#thinking-comparator')
  assert.equal(await thinking.locator('.think-card').count(), 4)
  const thinkingText = await thinking.innerText()
  assert.match(thinkingText, /\+9\.7 pts/)
  assert.match(thinkingText, /\+13\.8 pts/)
  assert.match(thinkingText, /\+10\.8 pts/)
  assert.match(thinkingText, /FP8 \/ BF16 KV/)
  assert.match(thinkingText, /64\.4/)
  assert.match(thinkingText, /93\.9/)
  assert.match(await text(page, '#unfold-verified-strip'), /24\/24[\s\S]*98\.1%[\s\S]*100\.0%[\s\S]*960\/960 cases/)

  await page.locator('#thinking-filters').getByRole('button', { name: 'Thinking ON' }).click()
  assert.equal(await thinking.locator('.think-card').count(), 4)
  await page.locator('#thinking-filters').getByRole('button', { name: 'Thinking OFF' }).click()
  assert.equal(await thinking.locator('.think-card').count(), 3)
  await page.locator('#thinking-filters').getByRole('button', { name: '1× RTX 5090' }).click()
  assert.equal(await thinking.locator('.think-card').count(), 1)
  assert.match(await thinking.locator('.think-card').innerText(), /\+10\.8 pts[\s\S]*91\.0[\s\S]*80\.2/)
  await page.locator('#thinking-filters').getByRole('button', { name: 'Paired Comparison' }).click()
  assert.equal(await thinking.locator('.think-card').count(), 4)

  // 4. Clean Wave 3 Realism Mark Stack & Scene Cards (2 ranked 5/5 + 4 partial)
  const wave3Cards = page.locator('#wave3-grid .wave3-card')
  assert.equal(await wave3Cards.count(), 6)
  const wave3Headings = await wave3Cards.locator('h3').allTextContents()
  assert.ok(wave3Headings.includes('1× NVIDIA CMP 170HX 64GB'), 'cmp-170hx-64gb must be normalized')
  assert.ok(!wave3Headings.includes('cmp-170hx-64gb'))
  assert.equal(await wave3Cards.first().locator('.scene-pill').count(), 5)
  assert.match(await wave3Cards.first().innerText(), /Ranked #1 \(5\/5\)[\s\S]*R1: 42[\s\S]*R2: 39[\s\S]*R3: 45/)

  // 5. Full 10-Model Frontier Landscape, Safe Open AA-Mirror & Creator Model Card Fidelity Strip
  const aaIndex = page.locator('#aa-index-card')
  assert.equal(await aaIndex.locator('.aa-bar-item').count(), 10)
  assert.equal(await aaIndex.locator('.aa-landscape-badges .badge.live').count(), 1)
  assert.equal(await aaIndex.locator('.aa-landscape-badges .badge.proposal').count(), 9)
  const aaIndexText = await aaIndex.innerText()
  assert.doesNotMatch(aaIndexText, /\(\s*max\s*\)|\bqwen4\s+max\b/i)
  assert.match(aaIndexText, /not yet independently audited by Alexandria/)
  assert.match(aaIndexText, /Alex \(25\.0\)[\s\S]*vs GPT-6 Luna \(xhigh\) 23\.0[\s\S]*vs GPT-6 Luna \(high\) 21\.0/)
  assert.match(aaIndexText, /Claude Opus 5\.5 \(xhigh\)[\s\S]*58\.0[\s\S]*\$8\.00\/1M blended \(\$4\.00 in \/ \$20\.00 out\)/)
  assert.match(aaIndexText, /Alexandria Verified ✓/)
  assert.match(aaIndexText, /AA \+ Official \(not yet audited by Alexandria\)/)
  assert.match(aaIndexText, /Qwen\/Qwen4-35B-A3B \(Alex Open Weight\)[\s\S]*25\.0[\s\S]*\$0\.149\/1M blended \(\$0\.156 in \/ \$0\.126 out · \$0\.00 alex-free idle\)/)
  assert.match(aaIndexText, /Qwen3\.8-27B[\s\S]*20\.0[\s\S]*Open-weight reference/)

  const aaMirror = page.locator('#aa-mirror-card')
  assert.equal(await aaMirror.locator('.aa-receipt-hero').count(), 4)
  const aaMirrorText = await aaMirror.innerText()
  assert.match(aaMirrorText, /AIME 2025 \(32K\)[\s\S]*83\.3%[\s\S]*25\/30 solved/)
  assert.match(aaMirrorText, /IFBench \(300\/300\)[\s\S]*43\.3%[\s\S]*300 items[\s\S]*51\.7% loose/)
  assert.match(aaMirrorText, /GPQA-Diamond[\s\S]*77\.8%[\s\S]*198 items[\s\S]*92\.2% non-truncated/)
  assert.match(aaMirrorText, /AIME 2025 \(16K baseline\)[\s\S]*73\.3%[\s\S]*22\/30 solved[\s\S]*22\/23 non-truncated/)
  assert.doesNotMatch(aaMirrorText, /\bundefined\b/)

  const fidelityStrip = page.locator('#creator-fidelity-strip')
  assert.equal(await fidelityStrip.locator('.fidelity-tile').count(), 12)
  const fidelityText = await fidelityStrip.innerText()
  assert.match(fidelityText, /12 audited benchmarks[\s\S]*verifiable Open Intelligence/)
  assert.match(fidelityText, /GPQA[\s\S]*86\.9%[\s\S]*Mirror: GPQA-Diamond/)
  assert.match(fidelityText, /DeepSWE v1\.1[\s\S]*61\.8%/)
  assert.match(fidelityText, /APEX Agents v1\.1[\s\S]*59\.0%/)
  assert.match(fidelityText, /AA-Briefcase v1\.1[\s\S]*1,486 ELO/)

  // 5b. Open AA-Mirror Quantization Curve & Sovereign Archive Receipt
  const quantSection = page.locator('#quant-curve-section')
  assert.equal(await quantSection.locator('.quant-finding-card').count(), 4)
  const quantTabs = page.locator('#quant-suite-tabs button')
  assert.equal(await quantTabs.count(), 4)
  assert.equal(await quantTabs.nth(0).getAttribute('aria-pressed'), 'true')
  assert.equal(await quantSection.locator('.quant-arm-card').count(), 4)
  assert.match(await text(page, '#quant-suite-panel'), /NVFP4 \/ BF16 KV[\s\S]*Completed \(300\/300\)[\s\S]*43\.3%[\s\S]*51\.7% loose[\s\S]*sha256: bbb00e85/)

  await page.locator('#quant-suite-tabs').getByRole('button', { name: 'AIME 2025' }).click()
  assert.equal(await quantSection.locator('.quant-arm-card').count(), 3)
  assert.match(await text(page, '#quant-suite-panel'), /FP8 \/ BF16 KV[\s\S]*83\.3%[\s\S]*25\/30 solved/)

  await page.locator('#quant-suite-tabs').getByRole('button', { name: 'GPQA-Diamond' }).click()
  assert.equal(await quantSection.locator('.quant-arm-card').count(), 4)
  assert.match(await text(page, '#quant-suite-panel'), /Creator Card Reference: 86\.9%[\s\S]*In progress \(88\/198\)[\s\S]*86\.4%/)

  await page.locator('#quant-suite-tabs').getByRole('button', { name: 'Unfold Voice' }).click()
  assert.equal(await quantSection.locator('.quant-arm-card').count(), 4)
  assert.match(await text(page, '#quant-suite-panel'), /UD-IQ4_XS \/ FP16 KV[\s\S]*92\.3[\s\S]*98\.1% say acc/)

  await page.locator('#quant-suite-tabs').getByRole('button', { name: 'IFBench' }).click()
  const archiveText = await text(page, '#sovereign-archive-receipt')
  assert.match(archiveText, /32 raw JSONL files · 4,674 requests · 15\.11M tokens · SHA-256 attested/)
  assert.match(archiveText, /backfill sha256: d77727ea/)

  // 6. Knowledge Areas preview ledger (all Opus 5.5 disclosures preserved)
  const kaBench = page.locator('#knowledge-areas-bench')
  assert.equal(await kaBench.locator('.ka-card').count(), 8)
  assert.equal(await kaBench.locator('.ka-card .badge.live').count(), 0)
  for (const readout of await kaBench.locator('.ka-card .ka-readout').allTextContents()) {
    assert.match(readout, /Illustrative target/)
  }
  assert.match(await kaBench.innerText(), /Illustrative preview · Mocked evolution targets/)
  await kaBench.getByRole('button', { name: 'Surpasses frontier (2)' }).click()
  assert.equal(await kaBench.locator('.ka-card').count(), 2)
  await kaBench.getByRole('button', { name: 'All 8 disciplines' }).click()
  assert.equal(await kaBench.locator('.ka-card').count(), 8)

  // 7. Public PASS-only speed_sla Hardware Gate
  const gate = page.locator('#speed-rows tr')
  assert.equal(await gate.count(), 4)
  assert.deepEqual(await gate.locator('th').allTextContents(), ['alex', 'alex-free', 'alex-fast', 'alex-cx'])
  assert.equal(await gate.filter({ has: page.getByText('PASS', { exact: true }) }).count(), 4)
  assert.equal(await gate.filter({ hasText: 'REJECT' }).count(), 0)
  assert.match(await gate.first().innerText(), /421\.37 tok\/s[\s\S]*823\.68 ms/)

  // 8. Collapsible Methodology, Policy Contract & Open Receipts Drawer
  await drawer.locator('summary').click()
  assert.equal(await drawer.evaluate(el => el.open), true)
  const policyText = await text(page, '#alex-bench-policy')
  assert.match(policyText, /gemini-4-neon-medium · >= 2026-12-06T08:00:00Z/)
  assert.match(policyText, /158\.9 \/ 300 \(52\.97 mean\)/)
  assert.match(policyText, /1× NVIDIA GeForce RTX 5090 32GB/)

  const refCalloutText = await text(page, '#reference-5090-callout')
  assert.match(refCalloutText, /1× NVIDIA GeForce RTX 5090 32GB \(rtx-5090-32gb\)/)
  assert.match(refCalloutText, /Heterogeneous production fleet/)
  assert.match(refCalloutText, /272\.8 tok\/s/)

  const tuningRows = page.locator('#tuning-speed-rows tr')
  assert.equal(await tuningRows.count(), 2)
  assert.deepEqual(await tuningRows.locator('th').allTextContents(), ['alex-eco', 'alex-voice'])

  if (!desktop) {
    await drawer.locator('summary').click()
    return
  }

  const requested = []
  const mockBenchmarks = async route => {
    const file = new URL(route.request().url()).pathname.split('/').pop()
    requested.push(file)
    const data = await localData(file)
    if (file === 'engine-quality-ranking.json') {
      const doneRun = structuredClone(data.in_progress_partial_runs[0])
      doneRun.rank = 1
      doneRun.full_suite = true
      doneRun.scenes_completed = 5
      doneRun.scenes_passed = 5
      doneRun.score = 4800.0
      doneRun.avg_judge_score = 54.0
      doneRun.scenes = doneRun.scenes.map(scene => ({
        ...scene, completed: true, passed: true, judge_score: 54, judge_model: 'gemini-4-neon-medium',
      }))
      const existingFull = data.ranked_full_runs.map((run, idx) => ({ ...run, rank: idx + 2 }))
      data.ranked_full_runs = [doneRun, ...existingFull]
      data.full_runs_count = data.ranked_full_runs.length
      data.in_progress_partial_runs = data.in_progress_partial_runs.slice(1)
      data.partial_runs_count = data.in_progress_partial_runs.length
    }
    if (file === 'alex-bench.json') {
      const doneStack = structuredClone(data.models[0].pillars.realism_mark.in_progress_stacks[0])
      doneStack.rank = 1
      doneStack.scenes_completed = 5
      doneStack.scenes_passed = 5
      doneStack.composite_score = 4800.0
      doneStack.judge_rubric_0_100 = 54.0
      data.pillars.realism_mark.status = 'live_verified'
      data.pillars.realism_mark.full_5_of_5_runs = 3
      data.models[0].pillars.realism_mark.status = 'live_verified'
      data.models[0].pillars.realism_mark.full_5_of_5_stacks_evaluated = 3
      data.models[0].pillars.realism_mark.best_judge_rubric_0_100 = 54.0
      data.models[0].pillars.realism_mark.stacks = [
        doneStack,
        ...data.models[0].pillars.realism_mark.stacks.map((s, idx) => ({ ...s, rank: idx + 2 })),
      ]
      data.models[0].pillars_complete = '3/3'
      data.models[0].alex_bench_sum_300 = 171.3
      data.models[0].alex_bench_mean_100 = 57.1
    }
    await route.fulfill({ json: data })
  }
  await context.route(refreshURL, mockBenchmarks)
  try {
    await page.getByRole('button', { name: 'Refresh from GitHub' }).click()
    await page.getByText('GitHub catalogs', { exact: false }).waitFor()
    assert.equal(await text(page, '#realism-pillar-status'), 'Live verified')
    assert.equal(await page.locator('#realism-pillar-status.badge.live').count(), 1)
    assert.match(await text(page, '#realism-hero-score'), /^54\.0\s+\/ 100 avg$/)
    assert.match(await text(page, '#alex-bench-policy'), /171\.3 \/ 300 \(57\.1 mean\)/)
    assert.deepEqual(requested.sort(), ['alex-bench.json', 'engine-quality-ranking.json', 'model-cards.json'])
    assert.equal(await gate.count(), 4)
  } finally {
    await context.unroute(refreshURL, mockBenchmarks)
    await drawer.locator('summary').click()
  }

  // Confirm bundled load failure surfaces a visible alert banner outside the collapsed drawer
  const errorPage = await context.newPage()
  try {
    await errorPage.route('**/alexandria/data/alex-bench.json', route =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }))
    await errorPage.goto(origin + '/alexandria/benchmarks/', { waitUntil: 'load' })
    const alertBanner = errorPage.locator('#benchmarks-status')
    await alertBanner.waitFor({ state: 'visible' })
    assert.equal(await alertBanner.getAttribute('role'), 'alert')
    assert.equal(await errorPage.locator('#methodology-drawer').evaluate(el => el.open), false)
    assert.match(await alertBanner.innerText(), /Bundled catalogs could not be loaded/)
  } finally {
    await errorPage.close()
  }
}

async function verifyCalculator(page, context, desktop) {
  await hasText(page, 'START BY RENTING')
  const verdict = page.locator('#verdict')
  assert.equal(await verdict.locator('h2').textContent(), 'Rent 1× NVIDIA GeForce RTX 5090 32GB')
  assert.doesNotMatch(await verdict.innerText(), /4060 Ti/)
  assert.match(await text(page, '.spotlight'), /32 GB VRAM[\s\S]*\$2,200[\s\S]*\$0\.567\/hr[\s\S]*373\.5 tok\/s with Strata[\s\S]*189\.2 tok\/s with SGLang NVFP4/)
  const configurations = () => page.locator('#gpu-rows tr[data-gpu]').evaluateAll(rows =>
    [...new Set(rows.map(row => row.dataset.gpu))].sort())
  const standard = ['rtx-5090-32gb', 'rtx-pro-5000-48gb', 'rtx-pro-6000-maxq-96gb']
  assert.deepEqual(await configurations(), standard)
  const niche = page.getByLabel('Include multi-GPU, modded & mining rigs')
  assert.equal(await niche.isChecked(), false)
  await niche.check()
  assert.deepEqual(await configurations(),
    [...standard, 'rtx-4060-ti-16gb-x2', 'rtx-5070-ti-16gb-x2', 'rtx-4090-48gb', 'cmp-170hx-64gb'].sort())
  assert.match(await verdict.locator('h2').textContent(), /4060 Ti/)
  await page.getByRole('button', { name: 'Solo', exact: true }).click()
  await hasText(page, 'START BY RENTING')
  await page.getByLabel('24/7 always-on').check()
  await hasText(page, 'KEEP CLOUD API')
  await page.getByLabel('On-demand / sleep').check()
  const incompatible = page.locator('#gpu-rows tr[data-fit="no"]')
  assert.ok(await incompatible.count() > 0)
  await page.getByLabel('Show incompatible GPUs').uncheck()
  assert.equal(await incompatible.count(), 0)
  await page.getByLabel('Show incompatible GPUs').check()
  await niche.uncheck()
  assert.deepEqual(await configurations(), standard)
  await page.getByRole('button', { name: 'Team', exact: true }).click()
  await hasText(page, 'BUY HARDWARE')
  assert.match(await verdict.innerText(), /\$1,135\.68/)

  await page.getByText('Import a Worthit workload').click()
  await page.getByLabel('Worthit JSON').fill('{invalid')
  await page.getByRole('button', { name: 'Apply workload' }).click()
  await page.getByText('Invalid JSON.', { exact: false }).waitFor()
  await page.getByLabel('Worthit JSON').fill(JSON.stringify({
    schema_version: '1.1', source: 'worthit', period_days: 30, subscription_usd: null,
    list_equivalent_usd: 20, proof: 'floor', tokens: { output_total: 100000 },
    workload: { active_hours: 40, p95_sessions_per_hour: 1, max_context_tokens: 32000 },
  }))
  await page.getByRole('button', { name: 'Apply workload' }).click()
  await hasText(page, 'Worthit workload applied.')
  await hasText(page, 'KEEP CLOUD API')
  await hasText(page, 'Workload floor')
  await hasText(page, 'API list-equivalent')
  assert.match(await verdict.innerText(), /\$16\.22/)

  if (!desktop) return
  const firstRecipe = page.getByRole('button', { name: 'Copy self-host recipe' }).first()
  const recipeId = await firstRecipe.getAttribute('value')
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin })
  await firstRecipe.click()
  await page.getByText('Copied self-host recipe', { exact: false }).waitFor()
  assert.ok((await page.evaluate(() => navigator.clipboard.readText())).includes(recipeId))
}

async function verifyOpenBooks(page, origin) {
  await hasText(page, 'Proposal (not yet active)')
  assert.match(await text(page, '#open-economics'), /15%[\s\S]*10% infrastructure reserve, capped at 6 months[\s\S]*5% for Commons/)
  assert.match(await text(page, '#open-economics'), /50% to users \/ 50% to the reserve[\s\S]*100%[\s\S]*15% default gross-up rate[\s\S]*10% of the uncached input price/)
  assert.match(await text(page, '#open-ledger'), /0 verified tonnes retired[\s\S]*Zero Crypto Tokens[\s\S]*None yet[\s\S]*draft 0\.19[\s\S]*SHA-256 [a-f0-9]{64}/)
  assert.equal(await page.getByRole('link', { name: 'Read draft 0.19' }).getAttribute('href'), 'https://weunfold.ai/manifesto.html')
  const dataLink = page.getByRole('link', { name: 'Open transparency feed (open.json)' })
  const response = await page.request.get(origin + await dataLink.getAttribute('href'))
  assert.equal(response.status(), 200)
  assert.match(response.headers()['content-type'] ?? '', /^application\/json\b/)
  assert.equal((await response.json()).initiative, 'Alexandria')
}

export async function verifyAlexandria(browser, origin, evidence) {
  for (const [width, height] of [[1280, 900], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce' })
    try {
      const outside = []
      await context.route('**/*', route => {
        const url = route.request().url()
        if (new URL(url).origin === origin) return route.continue()
        outside.push(url)
        return route.abort()
      })
      const page = await context.newPage()
      const consoleErrors = [], pageErrors = [], failedRequests = []
      page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
      page.on('pageerror', error => pageErrors.push(error.message))
      page.on('requestfailed', request => { if (new URL(request.url()).origin === origin) failedRequests.push(request.url()) })
      page.on('response', response => { if (new URL(response.url()).origin === origin && !response.ok()) failedRequests.push(response.url()) })
      const nav = page.getByRole('navigation', { name: 'Alexandria' })
      const desktop = width === 1280
      const verify = {
        home: () => verifyHome(page, desktop),
        models: () => verifyModels(page, context, desktop),
        benchmarks: () => verifyBenchmarks(page, context, desktop, origin),
        calculator: () => verifyCalculator(page, context, desktop),
        open: () => verifyOpenBooks(page, origin),
      }
      const ready = {
        home: '#highlights dd',
        models: '#cards .model-card',
        benchmarks: '#wave3-grid .wave3-card',
        calculator: '#verdict h2',
        open: '#open-ledger dd',
      }

      for (const [label, route, heading, id] of routes) {
        if (id === 'home') await page.goto(origin + route, { waitUntil: 'load' })
        else await nav.getByRole('link', { name: label, exact: true }).click()
        await page.waitForURL(origin + route)
        await page.getByRole('heading', { level: 1, name: heading, exact: true }).waitFor()
        assert.equal(await page.locator('h1').count(), 1)
        assert.equal(await nav.locator('[aria-current="page"]').textContent(), label)
        assert.deepEqual(await nav.getByRole('link').allTextContents(), routes.map(([name]) => name))
        const brand = await page.locator('.oi-tag svg').evaluate(async tag => {
          await document.fonts.ready
          const { width, height } = tag.getBoundingClientRect()
          return {
            width,
            height,
            font: document.fonts.check('600 18px "IBM Plex Mono"'),
            cinzel: document.fonts.check('700 32px "Cinzel"'),
            garamond: document.fonts.check('400 18px "EB Garamond"'),
          }
        })
        assert.deepEqual(brand, { width: 170, height: 32, font: true, cinzel: true, garamond: true })
        await page.locator(ready[id]).first().waitFor()
        await page.screenshot({ path: join(evidence, `alexandria-${id}-${width}.png`) })
        if (id === 'home' || id === 'benchmarks') {
          await page.screenshot({ path: join(evidence, `alexandria-${id}-${width}-full.png`), fullPage: true })
        }
        await verify[id]()
        await page.waitForLoadState('networkidle')
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
        assert.equal(overflow, 0, route)
        assert.deepEqual(consoleErrors, [], route)
        assert.deepEqual(pageErrors, [], route)
        assert.deepEqual(failedRequests, [], route)
        assert.deepEqual(outside, [], route)
      }
      await nav.getByRole('link', { name: 'Overview', exact: true }).click()
      await page.waitForURL(origin + '/alexandria/')
      await hasText(page, '4 live verified')
      assert.deepEqual([consoleErrors, pageErrors, failedRequests, outside], [[], [], [], []])
      console.log(`PASS Alexandria ${width}×${height}: all 5 pages and navigation; 25 model cards; visual-first Open Artificial Analysis benchmarks (3-pillar scoreboard, Pareto SVG, Thinking comparator, 6 Wave 3 stacks, AA v5.0.2 Zero-Max + AIME 2025, 4 PASS hardware receipts + drawer); RTX 5090 default, 7-GPU opt-in and Worthit import; Open Books and open.json HTTP 200; zero console errors, page errors, failed local requests, outbound network requests or page overflow`)
    } finally {
      await context.close()
    }
  }
}
