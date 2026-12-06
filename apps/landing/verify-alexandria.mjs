import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function verifyAlexandria(browser, origin, evidence) {
  const feed = await fetch(`${origin}/alexandria/open.json`, { redirect: 'error' })
  assert.equal(feed.status, 200)
  assert.match(feed.headers.get('content-type') ?? '', /^application\/json\b/)
  assert.equal((await feed.json()).initiative, 'Alexandria')
  console.log('PASS Alexandria open.json: HTTP 200, application/json, initiative Alexandria')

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
      page.on('requestfailed', request => { if (request.url().startsWith(origin)) failedRequests.push(request.url()) })
      page.on('response', response => { if (response.url().startsWith(origin) && !response.ok()) failedRequests.push(response.url()) })
      await page.goto(origin + '/alexandria/', { waitUntil: 'load' })
      await page.getByText('25 of 25 models').waitFor()
      await page.getByText('START BY RENTING', { exact: true }).waitFor()
      assert.equal(await page.locator('.model-card:visible').count(), 25)
      assert.equal(await page.locator('[data-model="alex"] .receipts').count(), 1)
      assert.match(await page.locator('[data-model="alex-stt"] .metrics').innerText(), /Audio rate[\s\S]+Wh\/hr/)
      assert.equal(await page.locator('h1').count(), 1)
      const checkOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0)
      await checkOverflow()
      await page.screenshot({ path: join(evidence, `alexandria-${width}.png`) })
      await page.keyboard.press('Tab')
      assert.equal(await page.locator(':focus').textContent(), 'Skip to content')
      assert.equal(await page.locator(':focus').evaluate(element => getComputedStyle(element).outlineStyle), 'solid')
      await page.locator('.site-header a[href="#model-cards"]').click()
      await page.screenshot({ path: join(evidence, `alexandria-models-${width}.png`) })

      await page.getByRole('button', { name: 'Domain Specialists' }).click()
      const specialists = await page.locator('.model-card:visible').count()
      assert.ok(specialists > 1 && specialists < 25)
      const search = page.getByRole('searchbox')
      await search.fill('gigaam-multilingual')
      assert.deepEqual(await page.locator('.model-card:visible').evaluateAll(cards => cards.map(card => card.dataset.model)), ['alex-stt'])
      await search.fill('zz-no-matches')
      await page.getByText('No models match this search.', { exact: false }).waitFor()
      await search.fill('')
      await page.getByRole('button', { name: 'All models' }).click()
      assert.equal(await page.locator('.model-card:visible').count(), 25)

      await page.getByRole('button', { name: 'Team', exact: true }).click()
      await page.getByText('BUY HARDWARE', { exact: true }).waitFor()
      assert.match(await page.locator('#verdict').innerText(), /\$1,135\.68/)
      await page.locator('#verdict').scrollIntoViewIfNeeded()
      await page.screenshot({ path: join(evidence, `alexandria-calculator-${width}.png`) })
      await page.getByRole('button', { name: 'Solo', exact: true }).click()
      await page.getByText('START BY RENTING', { exact: true }).waitFor()
      await page.getByLabel('24/7 always-on').check()
      await page.getByText('KEEP CLOUD API', { exact: true }).waitFor()
      await page.getByLabel('On-demand / sleep').check()
      const incompatible = page.locator('#gpu-rows tr[data-fit="no"]')
      assert.ok(await incompatible.count() > 0)
      await page.getByLabel('Show incompatible GPUs').uncheck()
      assert.equal(await incompatible.count(), 0)
      await page.getByLabel('Show incompatible GPUs').check()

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
      await page.getByText('Worthit workload applied.').waitFor()
      await page.getByText('KEEP CLOUD API', { exact: true }).waitFor()
      await page.getByText('Workload floor', { exact: true }).waitFor()
      await page.getByText('API list-equivalent', { exact: true }).waitFor()
      assert.match(await page.locator('#verdict').innerText(), /\$16\.22/)
      await checkOverflow()

      if (width === 1280) {
        const firstRecipe = page.getByRole('button', { name: 'Copy self-host recipe' }).first()
        const recipeId = await firstRecipe.getAttribute('value')
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
        await firstRecipe.click()
        await page.getByText('Copied self-host recipe', { exact: false }).waitFor()
        assert.ok((await page.evaluate(() => navigator.clipboard.readText())).includes(recipeId))

        // Exercise both refresh outcomes with intercepted responses and no outbound traffic.
        let refreshRequests = 0, invalid = true
        await context.route('https://raw.githubusercontent.com/automagik-si/alexandria/main/**', async route => {
          refreshRequests++
          const file = new URL(route.request().url()).pathname.split('/').pop()
          const data = JSON.parse(await readFile(new URL(`./alexandria/data/${file}`, import.meta.url), 'utf8'))
          if (file === 'model-cards.json') {
            data.price_version = 'browser-test-refresh'
            if (invalid) data.cards[0].links.catalog_json = 'javascript:alert(1)'
          }
          await route.fulfill({ json: data })
        })
        assert.equal(refreshRequests, 0)
        const refresh = page.getByRole('button', { name: 'Refresh from GitHub' })
        await refresh.click()
        await page.getByText('GitHub refresh unavailable.', { exact: false }).waitFor()
        assert.notEqual(await page.locator('#price-version').textContent(), 'browser-test-refresh')
        invalid = false
        await refresh.click()
        await page.getByText('GitHub catalogs', { exact: false }).waitFor()
        assert.equal(await page.locator('#price-version').textContent(), 'browser-test-refresh')
        assert.equal(refreshRequests, 6)
        assert.equal(await page.locator('.model-card:visible').count(), 25)
        await page.getByText('Workload floor', { exact: true }).waitFor()
      }

      assert.deepEqual(outside, [])
      assert.deepEqual(consoleErrors, [])
      assert.deepEqual(pageErrors, [])
      assert.deepEqual(failedRequests, [])
      console.log(`PASS Alexandria ${width}×${height}: 25 cards; tiers, search, presets, duty cycle and Worthit import; zero errors, failed local requests, outbound network or page overflow`)
    } finally {
      await context.close()
    }
  }
}
