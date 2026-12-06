// The Alexandria pages in a real browser. verify-browser.mjs runs this with the rest of the site;
// `node apps/landing/verify-alexandria.mjs` runs it alone, on its own static server
// (LANDING_CHROME names the browser, LANDING_EVIDENCE the folder for screenshots, and
// ALEXANDRIA_QA a folder for the hero's visual review in both themes).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onRequest as chatProxy, resetRateLimitForTests } from './functions/api/alexandria/chat.js'

const routes = [
  ['Overview', '/alexandria/', 'Open weights, ahead of GPT-6 Luna.', 'home'],
  ['Models', '/alexandria/models/', 'Model Cards', 'models'],
  ['Alex-Bench', '/alexandria/benchmarks/', 'Alex-Bench', 'benchmarks'],
  ['Calculator', '/alexandria/calculator/', 'GPU Rent-vs-Buy Calculator', 'calculator'],
  ['Open Books', '/alexandria/open/', 'Open Books', 'open'],
]

const hasText = (page, text) => page.getByText(text, { exact: true }).waitFor()
const text = (page, selector) => page.locator(selector).innerText()
const localData = async file => JSON.parse(await readFile(new URL(`./alexandria/data/${file}`, import.meta.url), 'utf8'))
const refreshURL = 'https://raw.githubusercontent.com/automagik-si/alexandria/dev/**'
const chatURL = '**/api/alexandria/chat'
// Hero screenshots for the visual review go here (ALEXANDRIA_QA), next to the usual evidence.
const qaDir = process.env.ALEXANDRIA_QA ? resolve(process.env.ALEXANDRIA_QA) : null

// A stand-in for llm.automagik.si: an OpenAI-style SSE stream, with reasoning first when the
// request asked for thinking. The real proxy (functions/api/alexandria/chat.js) sits between it
// and the page, so the browser sees exactly what production would send.
function fakeUpstream(sent, key = {}) {
  return async (_url, init) => {
    const body = JSON.parse(init.body)
    sent.push(body)
    // A demo key whose allowlist does not name alex-fast yet: the upstream refuses the model.
    if (key.refuseTurbo && body.model === 'alex-fast') {
      return new Response('{"error":{"message":"key not allowed to access model"}}',
        { status: 403, headers: { 'content-type': 'application/json' } })
    }
    const thinking = body.reasoning_effort === 'low' || body.reasoning_effort === 'high'
    const chunks = [
      ...(thinking ? ['data: {"choices":[{"delta":{"reasoning_content":"PRIVATE_REASONING_TRACE"}}]}\n\n'] : []),
      'data: {"choices":[{"delta":{"content":"Here is a compact version:\\n\\n"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"```python\\nclass LRU(dict):\\n    pass\\n```\\n\\n"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"- uses `OrderedDict`\\n- evicts the **oldest** key"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":64,"completion_tokens":48}}\n\n',
      'data: [DONE]\n\n',
    ]
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      async start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk))
          await new Promise(done => setTimeout(done, 15))
        }
        controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
}

// Answers the page's POST with the real proxy, configured (env) or not.
function proxyRoute(env, sent, key) {
  return async route => {
    const request = route.request()
    resetRateLimitForTests()
    const response = await chatProxy({
      request: new Request(request.url(), { method: request.method(), headers: request.headers(), body: request.postData() }),
      env,
      fetchImpl: fakeUpstream(sent, key),
    })
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    })
  }
}

async function verifyHeroChat(page, context, desktop, origin, width) {
  const chat = page.locator('#hero-chat')
  const modes = page.locator('#chat-modes button')
  assert.equal(await modes.count(), 4)
  assert.deepEqual(await modes.evaluateAll(buttons => buttons.map(button =>
    [button.querySelector('.mode-name').textContent, button.getAttribute('aria-pressed'), button.dataset.model, button.dataset.effort])), [
    ['Instant', 'true', 'alex-voice', 'off'],
    ['Turbo', 'false', 'alex-fast', 'off'],
    ['Fast Think', 'false', 'alex-eco', 'low'],
    ['Deep', 'false', 'alex-eco', 'high'],
  ])
  assert.deepEqual(await page.locator('#chat-prompts button').allTextContents(), [
    'What are you building right now?',
    'How do you beat GPT-6 Luna?',
    'Write a fast Rust SSE parser',
    'Explain 15% Open Books & zero crypto',
    'Fale em português sobre a Alexandria',
  ])
  assert.equal(await page.getByRole('group', { name: 'See what Alex is up to' }).getByRole('button').count(), 5)
  assert.equal(await page.locator('#chat-log').getAttribute('aria-live'), 'polite')
  assert.equal(await page.locator('#chat-log .turn').count(), 0)
  assert.equal(await text(page, '#tm-cost'), '$0.1786/1M')
  assert.equal(await text(page, '#tm-cost-note'), 'free here · list price')
  assert.equal(await page.locator('#chat-presence').textContent(), 'Ready · Instant · alex-voice')
  assert.equal(await chat.getAttribute('data-phase'), 'ready')
  assert.equal(await chat.getAttribute('data-started'), null)
  assert.match(await text(page, '.disclosure'), /AI-generated by Qwen\/Qwen4-35B-A3B \(Apache-2\.0\) · Zero private chat storage · \/privacy\//)

  // The chat stage is the Unfold one: frosted glass, a pill composer with its gold cue.
  const look = await page.evaluate(() => {
    const style = selector => getComputedStyle(document.querySelector(selector))
    const glass = style('#hero-chat')
    return {
      blur: glass.backdropFilter || glass.webkitBackdropFilter,
      bar: [style('.chatbar').borderTopLeftRadius, parseFloat(style('.chatbar').minHeight)],
      cue: document.querySelector('.chatbar-cue').textContent,
      send: style('#chat-send').borderTopLeftRadius,
      headline: style('#hero-title').fontFamily.split(',')[0].replaceAll('"', ''),
      eyebrow: document.querySelector('.hero-split .eyebrow').textContent,
      spec: [...document.querySelectorAll('.hero-spec span')].map(span => span.textContent),
    }
  })
  assert.deepEqual(look, {
    blur: 'blur(22px) saturate(1.3)',
    bar: ['9999px', 56],
    cue: '>_',
    send: '50%',
    headline: 'Spectral',
    eyebrow: 'Alexandria · Open Intelligence',
    spec: ['Qwen/Qwen4-35B-A3B', 'Apache-2.0', 'Ahead of GPT-6 Luna'],
  })

  // The headline, the proof and the whole chat share the first screen on a desktop.
  const box = async selector => page.locator(selector).boundingBox()
  if (desktop) {
    for (const selector of ['h1', '#hero-proof', '#hero-chat', '.telemetry', '.console-foot', '.hero-actions']) {
      const rect = await box(selector)
      assert.ok(rect.y + rect.height <= 900, `${selector} ends at ${rect.y + rect.height}px, below the 900px fold`)
    }
  } else {
    const rect = await box('#hero-chat')
    assert.ok(rect.y < 844, `chat starts at ${rect.y}px on a phone`)
  }
  const stageHeight = async () => Math.round((await box('.console-stage')).height)
  const idleStage = await stageHeight()
  if (qaDir) await page.screenshot({ path: join(qaDir, `hero-${width}-idle.png`) })

  const sent = []
  const statuses = []
  const key = { refuseTurbo: false }
  page.on('response', response => { if (response.url().endsWith('/api/alexandria/chat')) statuses.push(response.status()) })
  const live = proxyRoute({ ALEX_HERO_API_KEY: 'browser-test-key' }, sent, key)
  await page.route(chatURL, live)
  try {
    // Instant, by default, from a prompt chip.
    await page.locator('#chat-prompts button').first().click()
    const lastReply = page.locator('#chat-log .turn-alex').last()
    await lastReply.locator('.chat-code').waitFor()
    await page.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'idle')
    assert.deepEqual(sent.map(({ model, reasoning_effort: effort, max_tokens: max }) => [model, effort, max]),
      [['alex-voice', 'none', 384]])
    assert.match(sent[0].messages[0].content, /^You are Alex[\s\S]*25\.0 on the Artificial Analysis Intelligence Index[\s\S]*Brazilian Portuguese/)
    assert.deepEqual(sent[0].messages.slice(1), [{ role: 'user', content: 'What are you building right now?' }])
    assert.equal(await page.locator('#chat-log .turn-user .turn-body').textContent(), 'What are you building right now?')
    assert.equal(await lastReply.locator('.turn-who').textContent(), 'Alex · Instant')
    assert.equal(await lastReply.locator('.chat-code code').textContent(), 'class LRU(dict):\n    pass')
    assert.equal(await lastReply.locator('li code').textContent(), 'OrderedDict')
    assert.equal(await lastReply.locator('li strong').textContent(), 'oldest')
    assert.match(await text(page, '#tm-ttft'), /^\d+ ms$/)
    assert.equal(await text(page, '#tm-ttft-note'), 'server-side')
    assert.match(await text(page, '#tm-speed'), /^\d+\.\d tok\/s$/)
    assert.match(await text(page, '#tm-speed-note'), /^48 tokens in \d+ ms$/)
    assert.equal(await text(page, '#tm-model'), 'Qwen/Qwen4-35B-A3B')
    assert.equal(await text(page, '#tm-model-note'), 'Apache-2.0 · alex-voice · off')
    assert.match(await text(page, '#tm-cost'), /^\$0\.0000\d+$/)
    assert.equal(await text(page, '#tm-cost-note'), 'free here · list price')
    assert.equal(await page.locator('#chat-stop').isVisible(), false)
    // The reply carries its own receipt, the orb's line reports what was measured, and the
    // stage kept its height: the chips folded into one row to make room.
    assert.match((await lastReply.locator('.turn-meta span').allTextContents()).join(' | '),
      /^TTFT \d+ ms \| \d+\.\d tok\/s \| alex-voice · off \| \$0 here · list \$0\.0000\d+$/)
    assert.match(await page.locator('#chat-presence').textContent(), /^Ready · TTFT \d+ ms · \d+ tok\/s$/)
    assert.equal(await chat.getAttribute('data-phase'), 'ready')
    assert.equal(await chat.getAttribute('data-started'), '')
    assert.equal(await lastReply.evaluate(turn => turn.classList.contains('is-streaming')), false)
    assert.equal(await page.locator('.chips-label').isVisible(), false)
    assert.equal(await page.locator('#chat-prompts').evaluate(chips => getComputedStyle(chips).flexWrap), 'nowrap')
    if (desktop) assert.equal(await stageHeight(), idleStage)
    const bubble = await page.evaluate(() => {
      const you = getComputedStyle(document.querySelector('.turn-user .turn-body'))
      const alex = getComputedStyle(document.querySelector('.turn-alex .turn-body'))
      return [you.borderRadius, alex.borderInlineStartWidth, alex.borderInlineStartStyle]
    })
    assert.deepEqual(bubble, ['21px 21px 5px', '2px', 'solid'])
    if (qaDir) await page.screenshot({ path: join(qaDir, `hero-${width}.png`) })

    const requests = []
    page.on('request', request => { if (request.url().endsWith('/api/alexandria/chat')) requests.push(request.postDataJSON()) })
    const ask = async (name, message) => {
      const replies = await page.locator('#chat-log .turn-alex').count()
      await modes.filter({ hasText: name }).click()
      assert.equal(await modes.filter({ hasText: name }).getAttribute('aria-pressed'), 'true')
      await page.getByLabel('Message Alex').fill(message)
      await page.getByLabel('Message Alex').press('Enter')
      await page.locator('#chat-log .turn-alex').filter({ hasText: 'evicts the' }).nth(replies).waitFor()
      await page.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'idle')
      assert.equal(requests.at(-1).messages.at(-1).content, message)
      assert.deepEqual(Object.keys(requests.at(-1)).sort(), ['effort', 'messages', 'model'])
      assert.equal(await page.getByLabel('Message Alex').inputValue(), '')
    }

    // Turbo asks the dedicated alex-fast pool, with thinking off.
    await ask('Turbo', 'Mode check Turbo')
    assert.equal(await text(page, '#tm-model-note'), 'Apache-2.0 · alex-fast · off')
    assert.deepEqual([requests.at(-1).model, requests.at(-1).effort], ['alex-fast', 'off'])
    assert.deepEqual([sent.at(-1).model, sent.at(-1).reasoning_effort], ['alex-fast', 'none'])
    assert.equal(await page.locator('#chat-log .turn-who').last().textContent(), 'Alex · Turbo')
    assert.equal(await page.locator('#chat-log .turn-note').count(), 0)
    // A demo key without alex-fast: the proxy asks alex-voice instead and the page says so.
    key.refuseTurbo = true
    await ask('Turbo', 'Mode check Turbo fallback')
    key.refuseTurbo = false
    assert.deepEqual(sent.slice(-2).map(body => body.model), ['alex-fast', 'alex-voice'])
    assert.equal(await text(page, '#tm-model-note'), 'Apache-2.0 · alex-voice · off')
    assert.equal(await page.locator('#chat-log .turn-note').count(), 1)
    assert.equal(await page.locator('#chat-log .turn-note').textContent(),
      'Turbo (alex-fast) is not enabled on this demo key yet, so alex-voice answered.')
    assert.match((await page.locator('#chat-log .turn-alex').last().locator('.turn-meta span').allTextContents()).join(' | '), /\| alex-voice · off \|/)

    // Fast Think and Deep send their own model and effort; the reasoning never reaches the page.
    for (const [label, effort, max] of [['Fast Think', 'low', 384], ['Deep', 'high', 512]]) {
      await ask(label, `Mode check ${label}`)
      const body = requests.at(-1)
      assert.equal(body.model, 'alex-eco')
      assert.equal(body.effort, effort)
      assert.equal(sent.at(-1).reasoning_effort, effort)
      assert.equal(sent.at(-1).max_tokens, max)
      assert.equal(await page.locator('#chat-log .turn-who').last().textContent(), `Alex · ${label}`)
      assert.match(await text(page, '#tm-ttft-note'), /^thought \d+ ms$/)
      assert.equal(await text(page, '#tm-model-note'), `Apache-2.0 · alex-eco · ${effort}`)
      assert.equal(await text(page, '#tm-cost-note'), 'free here · list price')
    }
    assert.doesNotMatch(await chat.innerText(), /PRIVATE_REASONING_TRACE/)
    // Every turn completed: five 200 streams, each read to its done event, none cut short. The
    // upstream saw six calls: the refused alex-fast one was asked again of alex-voice.
    assert.deepEqual(statuses, [200, 200, 200, 200, 200])
    assert.equal(sent.length, 6)
    for (const body of sent) assert.equal(body.store, false)
    // The conversation carries over: the Deep turn sent the earlier exchange too.
    assert.ok(requests.at(-1).messages.length >= 3)
    assert.ok(requests.at(-1).messages.length <= 6)

    await page.getByRole('button', { name: 'Clear', exact: true }).click()
    assert.equal(await page.locator('#chat-log .turn').count(), 0)
    assert.equal(await page.locator('#chat-empty').isVisible(), true)
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-input')
    assert.equal(await chat.getAttribute('data-started'), null)
    assert.equal(await page.locator('.chips-label').isVisible(), true)
    await modes.filter({ hasText: 'Instant' }).click()
    assert.equal(await page.locator('#chat-presence').textContent(), 'Ready · Instant · alex-voice')
  } finally {
    await page.unroute(chatURL, live)
  }

  // While Alex works, the orb's line and the phase say so; nothing of the reasoning is shown.
  let releaseSlow = null
  const slowRoute = async route => {
    await new Promise(done => { releaseSlow = done })
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'data: {"type":"meta","route":"alex-voice","requested_route":"alex-voice","fallback":false,"effort":"off","model":"Qwen/Qwen4-35B-A3B","license":"Apache-2.0"}\n\ndata: {"type":"delta","text":"Done."}\n\ndata: {"type":"done","route":"alex-voice","effort":"off","ttft_ms":40,"reasoning_ms":null,"elapsed_ms":80,"completion_tokens":2,"tok_per_s":50,"cost_usd":0,"list_cost_usd":0.000001}\n\n',
    })
  }
  await page.route(chatURL, slowRoute)
  try {
    await page.getByLabel('Message Alex').fill('Phase check')
    await page.getByLabel('Message Alex').press('Enter')
    await page.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'streaming')
    assert.equal(await chat.getAttribute('data-phase'), 'connecting')
    assert.equal(await page.locator('#chat-presence').textContent(), 'Connecting…')
    assert.equal(await page.locator('#chat-stop').isVisible(), true)
    assert.equal(await page.locator('#chat-send').isVisible(), false)
    releaseSlow()
    await page.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'idle')
    assert.equal(await chat.getAttribute('data-phase'), 'ready')
    assert.equal(await page.locator('#chat-log .turn-alex .turn-body').last().innerText(), 'Done.')
    await page.getByRole('button', { name: 'Clear', exact: true }).click()
  } finally {
    releaseSlow?.()
    await page.unroute(chatURL, slowRoute)
  }

  // Keyboard focus handoff: Send -> Stop (while streaming) -> Input (after Stop abort), never BODY.
  let releasePending = null
  const pendingRoute = async route => {
    await new Promise(resolve => { releasePending = resolve })
    await route.abort('aborted').catch(() => {})
  }
  await page.route(chatURL, pendingRoute)
  try {
    await page.getByLabel('Message Alex').fill('Keyboard focus handoff check')
    await page.locator('#chat-send').focus()
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-send')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'streaming')
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-stop')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'idle')
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-input')
    await page.getByRole('button', { name: 'Clear', exact: true }).click()
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-input')
  } finally {
    releasePending?.()
    await page.unroute(chatURL, pendingRoute)
  }

  // Error states get their own page: a 4xx or 5xx response is logged by Chrome as a console error.
  const errorPage = await context.newPage()
  try {
    await errorPage.goto(origin + '/alexandria/', { waitUntil: 'load' })
    await errorPage.locator('#hero-chat[data-ready="true"]').waitFor()
    const pageErrors = []
    errorPage.on('pageerror', error => pageErrors.push(error.message))

    // Not configured: the real proxy answers 503 and the page says so, with no reply of its own.
    await errorPage.route(chatURL, proxyRoute({}, []))
    await errorPage.locator('#chat-prompts button').nth(1).click()
    const status = errorPage.locator('#chat-status')
    await status.filter({ hasText: 'not connected yet' }).waitFor()
    assert.match(await status.innerText(), /ALEX_HERO_API_KEY/)
    assert.equal(await status.getByRole('link', { name: 'Alex-Bench' }).getAttribute('href'), '/alexandria/benchmarks/')
    assert.equal(await status.getByRole('link', { name: 'llm.automagik.si' }).getAttribute('href'), 'https://llm.automagik.si')
    assert.equal(await errorPage.locator('#chat-log .turn').count(), 0)
    assert.equal(await errorPage.getByLabel('Message Alex').inputValue(), 'How do you beat GPT-6 Luna?')
    assert.equal(await errorPage.locator('#hero-chat').getAttribute('data-state'), 'idle')
    if (qaDir) await errorPage.screenshot({ path: join(qaDir, `hero-${width}-offline.png`) })
    await errorPage.unrouteAll()

    // Rate limited: a countdown, and nothing can be sent until it ends.
    await errorPage.route(chatURL, route => route.fulfill({
      status: 429, headers: { 'Retry-After': '30' }, json: { error: 'rate_limited', retry_after_s: 30 },
    }))
    await errorPage.getByRole('button', { name: 'Send', exact: true }).click()
    await status.filter({ hasText: 'Rate limit reached.' }).waitFor()
    assert.match(await status.innerText(), /Try again in (30|29|28) s\./)
    assert.equal(await errorPage.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true)
    assert.equal(await errorPage.locator('#chat-prompts button:disabled').count(), 5)
    assert.equal(await errorPage.locator('#chat-log .turn').count(), 0)
    await errorPage.unrouteAll()

    // Upstream down: a retry action, again with no invented reply.
    const fresh = await context.newPage()
    try {
      await fresh.goto(origin + '/alexandria/', { waitUntil: 'load' })
      await fresh.locator('#hero-chat[data-ready="true"]').waitFor()
      await fresh.route(chatURL, route => route.fulfill({ status: 502, json: { error: 'upstream_unavailable' } }))
      await fresh.locator('#chat-prompts button').nth(2).click()
      await fresh.locator('#chat-status').filter({ hasText: 'Alex could not be reached.' }).waitFor()
      assert.equal(await fresh.getByRole('button', { name: 'Try again' }).isVisible(), true)
      assert.equal(await fresh.locator('#chat-log .turn').count(), 0)
      // The failed message went back into the composer. A new draft typed over it survives
      // the retry, which sends the message that failed.
      assert.equal(await fresh.getByLabel('Message Alex').inputValue(), 'Write a fast Rust SSE parser')
      await fresh.getByLabel('Message Alex').fill('A new draft, typed after the failure')
      await fresh.unrouteAll()
      const retried = []
      await fresh.route(chatURL, proxyRoute({ ALEX_HERO_API_KEY: 'browser-test-key' }, retried))
      await fresh.getByRole('button', { name: 'Try again' }).click()
      await fresh.locator('#chat-log .turn-alex .chat-code').waitFor()
      await fresh.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'idle')
      assert.equal(retried[0].messages.at(-1).content, 'Write a fast Rust SSE parser')
      assert.equal(await fresh.getByLabel('Message Alex').inputValue(), 'A new draft, typed after the failure')
      assert.equal(await fresh.locator('#chat-status').isVisible(), false)
      await fresh.unrouteAll()

      // Cleared while an error was still arriving: the old turn's error is dropped, not shown.
      let releaseError = null
      await fresh.route(chatURL, async route => {
        await new Promise(done => { releaseError = done })
        await route.fulfill({ status: 502, json: { error: 'upstream_unavailable' } })
      })
      await fresh.getByLabel('Message Alex').fill('This turn is cleared before its error lands')
      await fresh.getByLabel('Message Alex').press('Enter')
      await fresh.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'streaming')
      const landed = fresh.waitForResponse(response => response.url().endsWith('/api/alexandria/chat'))
        .then(() => true, () => false)
      await fresh.getByRole('button', { name: 'Clear', exact: true }).click()
      releaseError()
      await Promise.race([landed, fresh.waitForTimeout(400)])
      await fresh.waitForTimeout(150)
      assert.equal(await fresh.locator('#chat-status').isVisible(), false)
      assert.equal(await fresh.locator('#chat-log .turn').count(), 0)
      assert.equal(await fresh.locator('#hero-chat').getAttribute('data-state'), 'idle')
      await fresh.unrouteAll()
    } finally {
      await fresh.close()
    }
    assert.deepEqual(pageErrors, [])
  } finally {
    await errorPage.close()
  }
}

// Night is the default. The header switch turns the page to Day, keeps the choice for the next
// visit (theme.js applies it in the head, before the first paint), and turns it back.
async function verifyTheme(page, desktop) {
  const state = () => page.evaluate(() => {
    const root = document.documentElement
    const button = document.querySelector('#theme-switch')
    const shown = selector => getComputedStyle(document.querySelector(selector)).display !== 'none'
    const canvas = document.querySelector('.alex-dust')
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
    let lit = 0
    for (let index = 3; index < pixels.length; index += 4) if (pixels[index]) lit += 1
    return {
      theme: root.dataset.theme,
      stored: localStorage.getItem('alexandria-theme'),
      scheme: getComputedStyle(root).colorScheme,
      ground: getComputedStyle(document.body).backgroundColor,
      picture: getComputedStyle(document.querySelector('.holo-image')).backgroundImage.match(/alexandria-hologram-[\w-]+\.webp/)?.[0],
      lockup: [shown('.brand-cream'), shown('.brand-ink')],
      offers: document.querySelector('#theme-switch-label').textContent,
      label: button.getAttribute('aria-label'),
      now: button.dataset.modeNow,
      dust: lit > 0,
    }
  })
  const size = desktop ? '' : '-960'
  const night = {
    theme: 'night', stored: null, scheme: 'dark', ground: 'rgb(11, 13, 18)',
    picture: `alexandria-hologram-night${size}.webp`, lockup: [true, false],
    offers: 'Day', label: 'Switch to Day theme', now: 'night', dust: true,
  }
  const day = {
    theme: 'day', stored: 'day', scheme: 'light', ground: 'rgb(239, 230, 213)',
    picture: `alexandria-hologram-day${size}.webp`, lockup: [false, true],
    offers: 'Night', label: 'Switch to Night theme', now: 'day', dust: true,
  }
  assert.deepEqual(await state(), night)
  // theme.js is a plain blocking script in the head: it runs before anything is painted.
  assert.deepEqual(await page.evaluate(() => {
    const script = document.querySelector('head script[src^="/alexandria/theme.js"]')
    return [script.type, script.async, script.defer, Boolean(script.compareDocumentPosition(document.body) & Node.DOCUMENT_POSITION_FOLLOWING)]
  }), ['', false, false, true])

  // Each step waits for the theme's picture to arrive, so the next step never cancels its request.
  const dayPicture = page.waitForResponse(response => response.url().endsWith(`/alexandria/assets/${day.picture}`))
  await page.getByRole('button', { name: 'Switch to Day theme' }).click()
  assert.deepEqual(await state(), day)
  assert.equal((await dayPicture).status(), 200)
  await page.waitForLoadState('networkidle')
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('#hero-chat[data-ready="true"]').waitFor()
  await page.locator('#hero-proof .proof-figure').first().waitFor()
  assert.deepEqual(await state(), day)
  // Text stays readable on the Day ground: the headline is ink, not the Night ivory.
  assert.equal(await page.locator('.hero-lead').evaluate(element => getComputedStyle(element).color), 'rgb(90, 70, 51)')
  await page.getByRole('button', { name: 'Switch to Night theme' }).click()
  assert.deepEqual(await state(), { ...night, stored: 'night' })
  assert.equal(await page.locator('.hero-lead').evaluate(element => getComputedStyle(element).color), 'rgb(167, 171, 185)')
}

// With motion allowed the dust drifts: two frames a moment apart are not the same picture. The
// rest of the run asks for reduced motion, where the field is one still frame.
async function verifyDustMotion(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  try {
    const page = await context.newPage()
    await page.goto(origin + '/alexandria/', { waitUntil: 'load' })
    await page.locator('#hero-chat[data-ready="true"]').waitFor()
    const frame = () => page.evaluate(() => {
      const canvas = document.querySelector('.alex-dust')
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let sum = 0
      for (let index = 0; index < pixels.length; index += 4) sum = (sum * 31 + pixels[index + 3] * (index + 1)) % 2147483647
      return sum
    })
    const frames = new Set()
    for (let sample = 0; sample < 4; sample += 1) {
      frames.add(await frame())
      await page.waitForTimeout(220)
    }
    assert.ok(frames.size > 1, 'the dust canvas animates when motion is allowed')
    const still = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' })
    try {
      const quiet = await still.newPage()
      // Wait until the page has settled: the field is drawn again when the hero changes size.
      await quiet.goto(origin + '/alexandria/', { waitUntil: 'networkidle' })
      await quiet.locator('#hero-chat[data-ready="true"]').waitFor()
      await quiet.locator('#hero-proof .proof-figure').first().waitFor()
      await quiet.evaluate(() => document.fonts.ready)
      await quiet.waitForTimeout(200)
      const hash = () => quiet.evaluate(() => {
        const canvas = document.querySelector('.alex-dust')
        return [...canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data].reduce((sum, value, index) => (sum * 31 + value * (index + 1)) % 2147483647, 0)
      })
      const first = await hash()
      await quiet.waitForTimeout(300)
      assert.equal(await hash(), first, 'with reduced motion the dust is one still frame')
      assert.equal(await quiet.locator('.orb').evaluate(orb => getComputedStyle(orb).animationName), 'none')
    } finally {
      await still.close()
    }
  } finally {
    await context.close()
  }
}

// The visual review set (ALEXANDRIA_QA): the hero idle and mid-conversation, and Alex-Bench, in
// Night and Day at 1440×900 and 390×844, with motion on as a visitor sees it.
async function captureQA(browser, origin) {
  const reply = [
    'Right now I am shipping three things:\n\n',
    '- **alex**, a serverless-first Rust CLI and agent harness that runs inside Arca sandboxes\n',
    '- a bilingual EN / PT-BR voice pipeline built for sub-500 ms turns\n',
    '- `RadixAttention` prefix caching at 99.4% warmed-prefix hits\n\n',
    'Ask me for code and I will stream it.',
  ]
  const upstream = async () => {
    const encoder = new TextEncoder()
    const lines = [
      ...reply.map(text => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`),
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":410,"completion_tokens":96}}\n\n',
      'data: [DONE]\n\n',
    ]
    return new Response(new ReadableStream({
      async start(controller) {
        // A stand-in latency, so the telemetry in the review pictures reads like a real turn.
        await new Promise(done => setTimeout(done, 280))
        for (const line of lines) {
          controller.enqueue(encoder.encode(line))
          await new Promise(done => setTimeout(done, 40))
        }
        controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const shots = []
  for (const theme of ['night', 'day']) {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
      try {
        await context.addInitScript(value => { try { localStorage.setItem('alexandria-theme', value) } catch {} }, theme)
        const page = await context.newPage()
        const shot = async name => {
          const path = join(qaDir, `${theme}-${width}x${height}-${name}.png`)
          await page.screenshot({ path })
          shots.push(path)
        }
        await page.route(chatURL, async route => {
          const request = route.request()
          resetRateLimitForTests()
          const response = await chatProxy({
            request: new Request(request.url(), { method: 'POST', headers: request.headers(), body: request.postData() }),
            env: { ALEX_HERO_API_KEY: 'browser-test-key' },
            fetchImpl: upstream,
          })
          await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) })
        })
        await page.goto(origin + '/alexandria/', { waitUntil: 'networkidle' })
        await page.locator('#hero-chat[data-ready="true"]').waitFor()
        await page.locator('#hero-proof .proof-figure').first().waitFor()
        await page.evaluate(() => document.fonts.ready)
        await page.waitForTimeout(400)
        await shot('hero')
        await page.locator('#chat-prompts button').first().click()
        await page.locator('#chat-log .turn-meta').waitFor()
        if (width < 900) await page.locator('#hero-chat').evaluate(chat => window.scrollTo(0, chat.getBoundingClientRect().top + scrollY - 104))
        await page.waitForTimeout(400)
        await shot('chat')
        await page.goto(origin + '/alexandria/benchmarks/', { waitUntil: 'networkidle' })
        await page.locator('#h2h-table table').waitFor()
        await page.locator('#wave3-grid .wave3-card').first().waitFor()
        await page.evaluate(() => document.fonts.ready)
        await page.waitForTimeout(300)
        await shot('benchmarks')
      } finally {
        await context.close()
      }
    }
  }
  return shots
}

async function verifyHome(page, context, desktop, origin, width) {
  await hasText(page, '4 live verified')
  await page.keyboard.press('Tab')
  assert.equal(await page.locator(':focus').textContent(), 'Skip to content')
  assert.equal(await page.locator(':focus').evaluate(element => getComputedStyle(element).outlineStyle), 'solid')
  await page.locator(':focus').blur()
  await page.locator('#hero-proof .proof-figure').first().waitFor()
  assert.equal(await page.locator('#hero-proof .proof-figure').count(), 4)
  assert.match(await text(page, '#hero-proof'),
    /AA Index v5\.0\.2[\s\S]*25\.0[\s\S]*Luna xhigh 23\.0 · high 21\.0[\s\S]*391–568[\s\S]*4\.8× Luna’s ~119 tok\/s[\s\S]*\$0\.1485[\s\S]*26% under Luna’s \$0\.20[\s\S]*1× RTX 5090[\s\S]*Apache-2\.0 open weights/i)
  const h2h = await text(page, '#h2h-table')
  assert.match(h2h, /Intelligence \(AA v5\.0\.2\)[\s\S]*25\.0[\s\S]*23\.0[\s\S]*Alex \+2\.0[\s\S]*21\.0[\s\S]*Alex \+4\.0/)
  assert.match(h2h, /391–568 tok\/s solo \(1x RTX 5090\)[\s\S]*~119 tok\/s[\s\S]*~112–127 tok\/s/)
  assert.match(h2h, /\$0\.1485[\s\S]*\$0 on alex-free[\s\S]*\$0\.20[\s\S]*\$0\.20/)
  assert.match(h2h, /4,681 tok\/s cluster across the fleet/)
  assert.doesNotMatch(h2h, /\(\s*max\s*\)|\bmax\b/i)
  assert.match(await text(page, '#proof-strip'),
    /99\.4%[\s\S]*134\/134 HTTP 200[\s\S]*4,681 tok\/s[\s\S]*548\/548 HTTP 200 · 0 reasoning leaks[\s\S]*52\.97\/100[\s\S]*AIME 2025 \(32K\) 90\.0% · Unfold 92\.3 · Realism 41\.6, #1 on 1× RTX 5090[\s\S]*Apache-2\.0/)
  await verifyTheme(page, desktop)
  await verifyHeroChat(page, context, desktop, origin, width)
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
  const benchH2h = await text(page, '#h2h-table')
  assert.match(benchH2h, /Alex · Qwen4-35B-A3B[\s\S]*GPT-6 Luna \(xhigh\)[\s\S]*GPT-6 Luna \(high\)/i)
  assert.match(benchH2h, /25\.0[\s\S]*23\.0[\s\S]*Alex \+2\.0[\s\S]*21\.0[\s\S]*Alex \+4\.0/)
  assert.doesNotMatch(benchH2h, /\(\s*max\s*\)|\bmax\b/i)
  const compositeBanner = await text(page, '#composite-banner')
  assert.match(compositeBanner, /Alex-Bench Composite[\s\S]*3\/3 Pillars Live Verified[\s\S]*52\.97[\s\S]*158\.90 \/ 300/i)
  assert.match(compositeBanner, /#1 Public Reference: 1× RTX 5090 32GB[\s\S]*5\/5 pass[\s\S]*41\.6 Neon Judge[\s\S]*4,241 score[\s\S]*272\.8 tok\/s/i)

  const scoreboard = await text(page, '#scoreboard-grid')
  assert.equal(await page.locator('#realism-pillar-status.badge.live').count(), 1)
  assert.match(scoreboard, /Live verified[\s\S]*Realism Mark v2\.0[\s\S]*41\.6\s+\/ 100 avg/)
  assert.match(scoreboard, /#1 1× RTX 5090 32GB[\s\S]*5\/5 pass[\s\S]*4,241 score[\s\S]*272\.8 tok\/s/)
  assert.match(scoreboard, /Live verified[\s\S]*Unfold Bench[\s\S]*92\.3[\s\S]*\+27\.9 vs #1 local[\s\S]*100% PT-BR[\s\S]*24\/24 memory_decide/)
  assert.match(scoreboard, /Live verified[\s\S]*Artificial Analysis[\s\S]*25\.0[\s\S]*90\.0%[\s\S]*AIME 2025 \(32K, 5-arm quant curve\)[\s\S]*27\/30 solved/)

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
  assert.match(aaMirrorText, /AIME 2025 \(32K, 5-arm quant curve\)[\s\S]*Full BF16 TP=2 27\/30[\s\S]*90\.0%[\s\S]*27\/30 solved/)
  assert.match(aaMirrorText, /GPQA-Diamond \(32K, 198\/198 across all 5 arms; creator card 86\.9%\)[\s\S]*84\.3%[\s\S]*198 items[\s\S]*89\.8% non-truncated/)
  assert.match(aaMirrorText, /IFBench \(300\/300 across all 5 arms\)[\s\S]*45\.0%[\s\S]*300 items[\s\S]*52\.7% loose/)
  assert.match(aaMirrorText, /AIME 2025 \(16K initial baseline\)[\s\S]*73\.3%[\s\S]*22\/30 solved[\s\S]*22\/23 non-truncated/)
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
  assert.equal(await quantSection.locator('.quant-finding-card').count(), 6)
  const quantTabs = page.locator('#quant-suite-tabs button')
  assert.equal(await quantTabs.count(), 4)
  assert.equal(await quantTabs.nth(0).getAttribute('aria-pressed'), 'true')
  assert.equal(await quantSection.locator('.quant-arm-card').count(), 6)
  assert.match(await text(page, '#quant-suite-panel'), /Schema 2\.0[\s\S]*FP8 \/ BF16 KV · t=1\.0[\s\S]*Completed \(300\/300\)[\s\S]*45\.0%[\s\S]*52\.7% loose[\s\S]*sha256: 1e4ed6bb[\s\S]*NVFP4 \/ BF16 KV · t=0\.0[\s\S]*43\.3%[\s\S]*51\.7% loose/i)

  await page.locator('#quant-suite-tabs').getByRole('button', { name: 'AIME 2025' }).click()
  assert.equal(await quantSection.locator('.quant-arm-card').count(), 6)
  assert.match(await text(page, '#quant-suite-panel'), /BF16 \/ BF16 KV · 32K[\s\S]*\(TP=2\)[\s\S]*Completed \(30\/30\)[\s\S]*90\.0%[\s\S]*27\/30 solved[\s\S]*NVFP4 \/ BF16 KV · 32K[\s\S]*88\.3%/)

  await page.locator('#quant-suite-tabs').getByRole('button', { name: 'GPQA-Diamond' }).click()
  assert.equal(await quantSection.locator('.quant-arm-card').count(), 8)
  assert.match(await text(page, '#quant-suite-panel'), /Creator Card Reference: 86\.9%[\s\S]*UD-IQ4_XS \/ FP16 KV · 32K[\s\S]*Completed \(198\/198\)[\s\S]*84\.3%[\s\S]*89\.8% non-truncated · 167\/198 solved/)

  await page.locator('#quant-suite-tabs').getByRole('button', { name: 'Unfold Voice' }).click()
  assert.equal(await quantSection.locator('.quant-arm-card').count(), 5)
  assert.match(await text(page, '#quant-suite-panel'), /UD-IQ4_XS \/ FP16 KV[\s\S]*92\.3[\s\S]*98\.1% say acc[\s\S]*BF16 \/ BF16 KV · t=0\.0[\s\S]*\(TP=2\)[\s\S]*91\.8/)
  assert.doesNotMatch(await quantSection.innerText(), /\bundefined\b|\bNaN\b|\(\s*max\s*\)|\bqwen4\s+max\b/i)

  await page.locator('#quant-suite-tabs').getByRole('button', { name: 'IFBench' }).click()
  const archiveText = await text(page, '#sovereign-archive-receipt')
  assert.match(archiveText, /44 raw JSONL files · 7,214 requests · 26\.81M tokens · SHA-256 attested/)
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
  if (qaDir) await mkdir(qaDir, { recursive: true })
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
      page.on('requestfailed', request => {
        if (new URL(request.url()).origin !== origin) return
        const reason = request.failure()?.errorText
        // Chromium now and then reports a fulfilled fetch whose streamed body the page read to
        // the end as ERR_ABORTED. verifyHeroChat proves each chat turn got a 200 and finished.
        if (request.url().endsWith('/api/alexandria/chat') && reason === 'net::ERR_ABORTED') return
        failedRequests.push(`${request.url()} ${reason}`)
      })
      page.on('response', response => { if (new URL(response.url()).origin === origin && !response.ok()) failedRequests.push(response.url()) })
      // Every stylesheet and module address the browser asks for carries its content hash.
      const assets = []
      page.on('request', request => {
        const url = new URL(request.url())
        if (url.origin === origin && /^\/alexandria\/[^/]+\.(?:css|js)$/.test(url.pathname)) assets.push(url.pathname + url.search)
      })
      const nav = page.getByRole('navigation', { name: 'Alexandria' })
      const desktop = width === 1280
      const verify = {
        home: () => verifyHome(page, context, desktop, origin, width),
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
          // Not every page sets text in every face, so each self-hosted file is asked for here.
          await Promise.all(['600 18px "IBM Plex Mono"', '500 12px "IBM Plex Mono"', '700 32px "Cinzel"', '400 18px "EB Garamond"', '300 40px "Spectral"']
            .map(face => document.fonts.load(face)))
          const { width, height } = tag.getBoundingClientRect()
          return {
            width,
            height,
            font: document.fonts.check('600 18px "IBM Plex Mono"'),
            cinzel: document.fonts.check('700 32px "Cinzel"'),
            garamond: document.fonts.check('400 18px "EB Garamond"'),
            spectral: document.fonts.check('300 40px "Spectral"'),
            mono: document.fonts.check('500 12px "IBM Plex Mono"'),
            headline: getComputedStyle(document.querySelector('h1')).fontFamily.split(',')[0].replaceAll('"', ''),
          }
        })
        assert.deepEqual(brand, { width: 170, height: 32, font: true, cinzel: true, garamond: true, spectral: true, mono: true, headline: 'Spectral' })
        await page.locator(ready[id]).first().waitFor()
        assert.ok(assets.some(path => path.startsWith('/alexandria/alexandria.css?v=')), route)
        assert.ok(assets.some(path => path.startsWith('/alexandria/theme.js?v=')), route)
        assert.ok(assets.some(path => path.startsWith('/alexandria/alexandria.js?v=')), route)
        for (const path of assets) assert.match(path, /\?v=[0-9a-f]{8}$/, `${route} asked for ${path} without a content hash`)
        assert.ok(assets.length >= 5, `${route} loaded ${assets.length} hashed assets`)
        assets.length = 0
        await page.screenshot({ path: join(evidence, `alexandria-${id}-${width}.png`) })
        if (id === 'home' || id === 'benchmarks') {
          await page.screenshot({ path: join(evidence, `alexandria-${id}-${width}-full.png`), fullPage: true })
        }
        if (qaDir && (id === 'home' || id === 'benchmarks')) {
          const name = id === 'home' ? 'hero' : 'benchmarks'
          if (id === 'benchmarks') await page.locator('#h2h-table table').waitFor()
          else await page.locator('#hero-proof .proof-figure').first().waitFor()
          await page.screenshot({ path: join(qaDir, `${name}-${width}-full.png`), fullPage: true })
          if (id === 'benchmarks') await page.screenshot({ path: join(qaDir, `benchmarks-${width}.png`) })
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
      console.log(`PASS Alexandria ${width}×${height}: all 5 pages and navigation; holographic hero with Night/Day switch and content-hashed assets; live Alex chat (Instant, Turbo with alex-voice fallback, Fast Think, Deep; 5 chips; retry and clear); 25 model cards; visual-first Open Artificial Analysis benchmarks (3-pillar scoreboard, Pareto SVG, Thinking comparator, 6 Wave 3 stacks, AA v5.0.2 Zero-Max + 5-arm quantization curve, 4 PASS hardware receipts + drawer); RTX 5090 default, 7-GPU opt-in and Worthit import; Open Books and open.json HTTP 200; zero console errors, page errors, failed local requests, outbound network requests or page overflow`)
    } finally {
      await context.close()
    }
  }
  await verifyDustMotion(browser, origin)
  console.log('PASS Alexandria dust: animates when motion is allowed, one still frame with reduced motion')
  if (qaDir) {
    const shots = await captureQA(browser, origin)
    console.log(`PASS Alexandria visual review: ${shots.length} screenshots in ${qaDir}`)
  }
}

// Run alone: a static server for apps/landing and the machine's Chrome.
async function main() {
  const root = dirname(fileURLToPath(import.meta.url))
  const types = {
    '.js': 'text/javascript', '.json': 'application/json', '.ico': 'image/x-icon', '.html': 'text/html; charset=utf-8',
    '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml',
  }
  const server = createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
      const path = resolve(root, `.${pathname.endsWith('/') ? pathname + 'index.html' : pathname}`)
      if (!path.startsWith(root + sep)) return res.writeHead(403).end()
      const body = await readFile(path)
      res.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' }).end(body)
    } catch {
      res.writeHead(404).end()
    }
  })
  const chrome = process.env.LANDING_CHROME ?? [
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(path => existsSync(path))
  assert.ok(chrome, 'no Chrome found: set LANDING_CHROME to its path')
  const evidence = resolve(process.env.LANDING_EVIDENCE ?? join(root, '../../.cache/landing-evidence'))
  const { chromium } = await import('playwright-core')
  let browser
  try {
    await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    await mkdir(evidence, { recursive: true })
    browser = await chromium.launch({ executablePath: chrome, headless: true })
    await verifyAlexandria(browser, `http://127.0.0.1:${server.address().port}`, evidence)
  } finally {
    await browser?.close()
    server.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
