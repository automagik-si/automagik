// The Alexandria pages in a real browser. verify-browser.mjs runs this with the rest of the site;
// `node apps/landing/verify-alexandria.mjs` runs it alone, on its own static server
// (LANDING_CHROME names the browser, LANDING_EVIDENCE the folder for screenshots, and
// ALEXANDRIA_QA a folder for the hero's visual review in both themes). The living orb is drawn
// with WebGL2 where the browser has it (headless Chrome: its software renderer) and checked a
// second time on its Canvas2D painter.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { VOICE_ERRORS, voiceError } from './alexandria/voice.js'
import { onRequest as chatProxy, resetRateLimitForTests } from './functions/api/alexandria/chat.js'

const routes = [
  ['Overview', '/alexandria/', 'Hi, I’m Alex.', 'home'],
  ['Models', '/alexandria/models/', 'Models', 'models'],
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
    // The same for alex-vision: no other route can see a picture, so the proxy has no stand-in.
    if (key.refuseVision && body.model === 'alex-vision') {
      return new Response('{"error":{"message":"key not allowed to access model"}}',
        { status: 403, headers: { 'content-type': 'application/json' } })
    }
    const thinking = body.reasoning_effort === 'low' || body.reasoning_effort === 'high'
    const picture = Array.isArray(body.messages.at(-1).content)
    const chunks = picture ? [
      'data: {"choices":[{"delta":{"content":"A sunset: deep indigo above, "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"gold at the horizon, "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"and one pale disc low on the right."}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":640,"completion_tokens":24}}\n\n',
      'data: [DONE]\n\n',
    ] : [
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

// A picture made in the page, larger than the hero will send: a 1600×1000 sunset, as PNG bytes.
const sunset = async page => Buffer.from(await page.evaluate(() => {
  const canvas = document.createElement('canvas')
  canvas.width = 1600
  canvas.height = 1000
  const context = canvas.getContext('2d')
  const sky = context.createLinearGradient(0, 0, 0, 1000)
  sky.addColorStop(0, '#1c2a6b')
  sky.addColorStop(0.6, '#c2547a')
  sky.addColorStop(1, '#f2b84b')
  context.fillStyle = sky
  context.fillRect(0, 0, 1600, 1000)
  context.fillStyle = '#fff3c4'
  context.beginPath()
  context.arc(1150, 760, 90, 0, 7)
  context.fill()
  return canvas.toDataURL('image/png').split(',')[1]
}), 'base64')

const LISTENING = 'Listening… Your browser turns your voice into text; Alexandria receives only the text.'
const RECEIPT = (route, price = '\\$0\\.\\d+/1M') => new RegExp(`^${route} \\| \\d+ tok/s \\| \\d+ ms \\| ${price} \\| [\\d.,]+ m?Wh \\| free here$`)
const receiptOf = turn => turn.locator('.turn-meta span').allTextContents().then(parts => parts.join(' | '))
const idle = page => page.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'idle')

async function verifyHeroChat(page, context, desktop, origin) {
  const chat = page.locator('#hero-chat')
  const modes = page.locator('#chat-modes button')
  const modeState = () => modes.evaluateAll(buttons => buttons.map(button =>
    [button.querySelector('.mode-name').textContent, button.getAttribute('aria-pressed'), button.dataset.model, button.dataset.effort, button.hidden, button.disabled]))
  assert.deepEqual(await modeState(), [
    ['Instant', 'true', 'alex-voice', 'off', false, false],
    ['Turbo', 'false', 'alex-fast', 'off', false, false],
    ['Think', 'false', 'alex-eco', 'low', false, false],
    ['Deep', 'false', 'alex-eco', 'high', false, false],
    ['Vision', 'false', 'alex-vision', 'off', true, false],
  ])
  const prompts = ['What can you do?', 'How are you this fast?', 'Why only $0.03 per 1M tokens?', 'Fale comigo em português']
  assert.deepEqual(await page.locator('#chat-prompts button').allTextContents(), prompts)
  assert.equal(await page.getByRole('group', { name: 'Things to ask Alex' }).getByRole('button').count(), 4)
  assert.equal(await page.locator('#chat-log').getAttribute('aria-live'), 'polite')
  assert.equal(await page.locator('#chat-log .turn').count(), 0)
  assert.equal(await page.locator('#chat-presence').textContent(), 'Ready · Instant · alex-voice')
  assert.equal(await chat.getAttribute('data-phase'), 'ready')
  assert.equal(await chat.getAttribute('data-started'), null)
  assert.match(await text(page, '.disclosure'), /AI-generated by Qwen\/Qwen4-35B-A3B \(Apache-2\.0\) · Zero private chat storage · \/privacy\//)
  assert.equal(await text(page, '.alex-cue'), 'EXPLORE BENCHMARKS, $0.03/1M PRICING & OPEN BOOKS ↓')
  assert.equal(await page.locator('.alex-cue').getAttribute('href'), '#head-to-head')
  for (const hidden of ['#chat-clear', '#chat-attachment', '#voice-status', '#chat-meter', '#chat-stop', '#chat-status']) {
    assert.equal(await page.locator(hidden).isVisible(), false, hidden)
  }
  assert.equal(await page.locator('#voice-lang').isVisible(), true)
  assert.equal(await page.locator('#voice-lang').textContent(), 'EN')
  // Manual persona toggle swaps Alex (EN) <-> Aléx (PT-BR) cleanly before a conversation starts.
  await page.locator('#voice-lang').click()
  assert.equal(await page.locator('#hero-title').textContent(), 'Oi, eu sou o Aléx.')
  assert.equal(await page.locator('#voice-lang').textContent(), 'PT-BR')
  assert.equal(await page.locator('#chat-conversation span').textContent(), 'Conversa')
  await page.locator('#voice-lang').click()
  assert.equal(await page.locator('#hero-title').textContent(), 'Hi, I’m Alex.')
  assert.equal(await page.locator('#voice-lang').textContent(), 'EN')
  assert.equal(await page.locator('#chat-conversation span').textContent(), 'Conversation')
  for (const [name, selector] of [['Attach an image', '#chat-attach'], ['Dictate a message', '#chat-mic'], ['Conversation', '#chat-conversation'], ['Send', '#chat-send']]) {
    assert.equal(await page.getByRole('button', { name, exact: true }).evaluate(button => `#${button.id}`), selector)
    assert.equal(await page.locator(selector).isVisible(), true, selector)
  }

  // The hero is Alex and nothing else: the greeting, the dotted pill composer with its cue, and
  // no split, picture, sales headline or figures.
  const look = await page.evaluate(() => {
    const style = selector => getComputedStyle(document.querySelector(selector))
    const bar = style('.chatbar')
    return {
      bar: [bar.borderTopStyle, bar.borderTopWidth],
      cue: document.querySelector('.chatbar-cue').textContent,
      send: style('#chat-send').borderTopLeftRadius,
      greeting: document.querySelector('.alex-hero h1').textContent,
      headline: style('#hero-title').fontFamily.split(',')[0].replaceAll('"', ''),
      brochure: document.querySelectorAll('.hero-split, .hero-copy, .hero-spec, .hero-actions, .holo-stage, .holo-image, .console, .telemetry, .alex-hero img, .alex-hero dl, .alex-hero h2, .alex-hero .button').length,
      heroText: document.querySelector('.alex-hero').innerText,
    }
  })
  assert.deepEqual({ ...look, heroText: null }, {
    bar: ['dotted', '2px'], cue: '>', send: '50%', greeting: 'Hi, I’m Alex.', headline: 'Spectral', brochure: 0, heroText: null,
  })
  assert.doesNotMatch(look.heroText, /Open weights|GPT-6|Luna|\d tok\/s/i)

  // It fills the first screen exactly: a centred column no wider than 760px over a canvas that
  // runs edge to edge, with the composer and the cue inside the fold and the proof below it.
  const geometry = () => page.evaluate(() => {
    const rect = selector => {
      const box = document.querySelector(selector).getBoundingClientRect()
      return { top: box.top + scrollY, bottom: box.bottom + scrollY, left: box.left, right: box.right, width: box.width, height: box.height }
    }
    return {
      vw: document.documentElement.clientWidth, vh: innerHeight,
      hero: rect('.alex-hero'), chat: rect('#hero-chat'), canvas: rect('#alex-canvas'), orb: rect('#alex-orb'),
      bar: rect('.chatbar'), cue: rect('.alex-cue'), proof: rect('#hero-proof'), h2h: rect('#head-to-head'),
    }
  })
  const first = await geometry()
  assert.ok(Math.abs(first.hero.bottom - first.vh) <= 1.5, `the hero ends at ${first.hero.bottom}px of ${first.vh}px`)
  assert.ok(first.chat.width <= 760.5 && Math.abs((first.chat.left + first.chat.right) / 2 - first.vw / 2) <= 1, 'one centred column')
  assert.ok(first.canvas.left <= 0.5 && first.canvas.right >= first.vw - 0.5 && first.canvas.height >= first.hero.height - 1, 'the canvas is full-bleed')
  assert.ok(Math.abs((first.orb.left + first.orb.right) / 2 - first.vw / 2) <= 1 && Math.abs(first.orb.width - first.orb.height) <= 0.5, 'a round orb at the centre')
  if (desktop) assert.ok(first.orb.width >= 120 && first.orb.width <= 170, `orb ${first.orb.width}px`)
  else assert.ok(first.orb.width >= 96, `orb ${first.orb.width}px`)
  assert.ok(first.bar.bottom <= first.vh && first.cue.bottom <= first.vh, 'the composer and the cue are in the first screen')
  assert.ok(first.h2h.top >= first.hero.bottom - 1 && first.proof.top >= first.vh, 'the proof sits below the fold')

  const sent = []
  const statuses = []
  const requests = []
  const key = { refuseTurbo: false }
  page.on('response', response => { if (response.url().endsWith('/api/alexandria/chat')) statuses.push(response.status()) })
  page.on('request', request => { if (request.url().endsWith('/api/alexandria/chat')) requests.push(request.postDataJSON()) })
  const live = proxyRoute({ ALEX_HERO_API_KEY: 'browser-test-key' }, sent, key)
  await page.route(chatURL, live)
  try {
    // Instant, by default, from a prompt chip.
    await page.locator('#chat-prompts button').first().click()
    const lastReply = page.locator('#chat-log .turn-alex').last()
    await lastReply.locator('.chat-code').waitFor()
    await idle(page)
    await lastReply.locator('.turn-meta[data-final="true"]').waitFor()
    assert.deepEqual(sent.map(({ model, reasoning_effort: effort, max_tokens: max }) => [model, effort, max]),
      [['alex-voice', 'none', 384]])
    assert.match(sent[0].messages[0].content, /^You are Alex[\s\S]*25\.0 on the Artificial Analysis Intelligence Index[\s\S]*\$0\.0291 per 1M tokens blended[\s\S]*Brazilian Portuguese/)
    assert.deepEqual(sent[0].messages.slice(1), [{ role: 'user', content: prompts[0] }])
    assert.equal(await page.locator('#chat-log .turn-user .turn-body').innerText(), prompts[0])
    assert.equal(await lastReply.locator('.turn-who').textContent(), 'Alex · Instant')
    assert.equal(await lastReply.locator('.chat-code code').textContent(), 'class LRU(dict):\n    pass')
    assert.equal(await lastReply.locator('li code').textContent(), 'OrderedDict')
    assert.equal(await lastReply.locator('li strong').textContent(), 'oldest')
    assert.equal(await page.locator('#chat-stop').isVisible(), false)
    // The reply carries its live speed + energy receipt, Lavoisier knowledge phrase, and session meter.
    assert.match(await receiptOf(lastReply), RECEIPT('alex-voice', '\\$0\\.0521/1M'))
    assert.match(await lastReply.locator('.turn-lavoisier').innerText(),
      /Nothing is created, everything is transformed[\s\S]*m?Wh[\s\S]*9W LED bulb for [\d.]+ seconds?\?/)
    assert.equal(await page.locator('#chat-meter').isVisible(), true)
    assert.match(await page.locator('#chat-meter').innerText(), /SESSION[\s\S]*COST \$[\s\S]*ENERGY [\d.,]+ M?WH[\s\S]*BR HYDRO[\s\S]*SILICON 22\.7% \(77\.3% HEADROOM\)/i)
    assert.match(await lastReply.locator('.turn-meta').getAttribute('title'), /^48 tokens in \d+ ms · [\s\S]*Qwen\/Qwen4-35B-A3B \(Apache-2\.0\)$/)
    assert.match(await page.locator('#chat-presence').textContent(), /^Ready · TTFT \d+ ms · \d+ tok\/s$/)
    assert.equal(await chat.getAttribute('data-phase'), 'ready')
    assert.equal(await chat.getAttribute('data-started'), '')
    assert.equal(await lastReply.evaluate(turn => turn.classList.contains('is-streaming')), false)
    // Once the conversation starts the greeting and the starter prompts make way: the orb
    // compacts, Clear appears, and the hero keeps its place in the viewport.
    await page.waitForFunction(() => Math.round(document.querySelector('#alex-orb').getBoundingClientRect().width) === 58)
    await page.waitForFunction(() => document.querySelector('#hero-title').getBoundingClientRect().height < 2)
    assert.equal(await page.locator('#chat-prompts').isVisible(), false)
    assert.equal(await page.locator('#chat-clear').isVisible(), true)
    const started = await geometry()
    assert.ok(Math.abs(started.hero.bottom - started.vh) <= 1.5 && started.bar.bottom <= started.vh, 'the conversation scrolls inside the hero')
    const bubble = await page.evaluate(() => {
      const you = getComputedStyle(document.querySelector('.turn-user .turn-body'))
      const alex = getComputedStyle(document.querySelector('.turn-alex .turn-body'))
      const youBox = document.querySelector('.turn-user .turn-body').getBoundingClientRect()
      const log = document.querySelector('#chat-log').getBoundingClientRect()
      return [you.borderTopStyle, you.borderTopLeftRadius, alex.borderInlineStartWidth, alex.borderInlineStartStyle,
        alex.fontFamily.split(',')[0].replaceAll('"', ''), log.right - youBox.right < 24]
    })
    assert.deepEqual(bubble, ['dotted', '23px', '2px', 'solid', 'Spectral', true])

    const ask = async (name, message, waitFor = 'evicts the') => {
      const replies = await page.locator('#chat-log .turn-alex').count()
      if (name) {
        const button = page.locator(`#chat-modes button[value="${name.toLowerCase()}"]`)
        await button.click()
        assert.equal(await button.getAttribute('aria-pressed'), 'true')
      }
      await page.getByLabel('Message Alex').fill(message)
      await page.getByLabel('Message Alex').press('Enter')
      await page.locator('#chat-log .turn-alex').nth(replies).filter({ hasText: waitFor }).waitFor()
      await idle(page)
      assert.deepEqual(Object.keys(requests.at(-1)).sort(), ['effort', 'locale', 'messages', 'model'])
      assert.equal(await page.getByLabel('Message Alex').inputValue(), '')
    }

    // Turbo asks the dedicated alex-fast pool, with thinking off.
    await ask('Turbo', 'Mode check Turbo')
    assert.equal(requests.at(-1).messages.at(-1).content, 'Mode check Turbo')
    assert.deepEqual([requests.at(-1).model, requests.at(-1).effort], ['alex-fast', 'off'])
    assert.deepEqual([sent.at(-1).model, sent.at(-1).reasoning_effort], ['alex-fast', 'none'])
    assert.equal(await page.locator('#chat-log .turn-who').last().textContent(), 'Alex · Turbo')
    assert.match(await receiptOf(page.locator('#chat-log .turn-alex').last()), RECEIPT('alex-fast', '\\$0\\.1009/1M'))
    assert.equal(await page.locator('#chat-log .turn-note').count(), 0)
    // A demo key without alex-fast: the proxy asks alex-voice instead and the page says so.
    key.refuseTurbo = true
    await ask('Turbo', 'Mode check Turbo fallback')
    key.refuseTurbo = false
    assert.deepEqual(sent.slice(-2).map(body => body.model), ['alex-fast', 'alex-voice'])
    assert.equal(await page.locator('#chat-log .turn-note').count(), 1)
    assert.equal(await page.locator('#chat-log .turn-note').textContent(),
      'Turbo (alex-fast) is not enabled on this demo key yet, so alex-voice answered.')
    assert.match(await receiptOf(page.locator('#chat-log .turn-alex').last()), RECEIPT('alex-voice', '\\$0\\.0521/1M'))

    // Think and Deep send their own model and effort; the reasoning never reaches the page.
    for (const [label, effort, max] of [['Think', 'low', 384], ['Deep', 'high', 512]]) {
      await ask(label, `Mode check ${label}`)
      const body = requests.at(-1)
      assert.equal(body.model, 'alex-eco')
      assert.equal(body.effort, effort)
      assert.equal(sent.at(-1).reasoning_effort, effort)
      assert.equal(sent.at(-1).max_tokens, max)
      const reply = page.locator('#chat-log .turn-alex').last()
      assert.equal(await reply.locator('.turn-who').textContent(), `Alex · ${label}`)
      assert.match(await receiptOf(reply), RECEIPT('alex-eco', '\\$0\\.0291/1M'))
      assert.match(await reply.locator('.turn-meta').getAttribute('title'), / · thought \d+ ms · /)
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

    // ---- A picture ----------------------------------------------------------------------------
    // The file button: the picture is shrunk in the browser, shown as a removable preview, and
    // the turn goes to alex-vision whatever mode was chosen.
    const png = await sunset(page)
    assert.ok(png.length > 20_000, 'the source picture is a real PNG')
    await page.locator('#chat-file').setInputFiles({ name: 'sunset.png', mimeType: 'image/png', buffer: png })
    await page.locator('#chat-attachment:not([hidden])').waitFor()
    const [, kilobytes] = (await text(page, '#chat-attachment-name')).match(/^1024×640 · (\d+) KB$/) ?? []
    assert.ok(Number(kilobytes) >= 1 && Number(kilobytes) <= 240, `the preview says ${await text(page, '#chat-attachment-name')}`)
    assert.equal(await page.locator('#chat-attachment canvas.attachment-thumb[role="img"]').count(), 1)
    assert.equal(await chat.getAttribute('data-attached'), '')
    assert.equal(await page.getByLabel('Message Alex').getAttribute('placeholder'), 'Ask about this image…')
    assert.equal(await page.locator('#chat-presence').textContent(), 'Ready · Vision · alex-vision')
    assert.deepEqual((await modeState()).map(([name, pressed, , , hidden, disabled]) => [name, pressed, hidden, disabled]), [
      ['Instant', 'false', false, true], ['Turbo', 'false', false, true], ['Think', 'false', false, true],
      ['Deep', 'false', false, true], ['Vision', 'true', false, false],
    ])
    await ask(null, 'What do you see here?', 'pale disc')
    const seen = requests.at(-1)
    assert.deepEqual([seen.model, seen.effort], ['alex-vision', 'off'])
    assert.ok(seen.messages.slice(0, -1).every(message => typeof message.content === 'string'), 'earlier turns are plain text')
    const [words, picture] = seen.messages.at(-1).content
    assert.deepEqual(words, { type: 'text', text: 'What do you see here?' })
    assert.deepEqual(Object.keys(picture), ['type', 'image_url'])
    assert.equal(picture.type, 'image_url')
    assert.deepEqual(Object.keys(picture.image_url), ['url'])
    const [, base64] = picture.image_url.url.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/) ?? []
    const jpeg = Buffer.from(base64 ?? '', 'base64')
    assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], 'a real JPEG')
    assert.ok(jpeg.length > 2000 && jpeg.length <= 240 * 1024, `${jpeg.length} bytes of JPEG`)
    assert.ok(JSON.stringify(seen).length <= 524288)
    // The proxy passed exactly that on, to alex-vision, thinking off and store:false.
    assert.deepEqual([sent.at(-1).model, sent.at(-1).reasoning_effort, sent.at(-1).store], ['alex-vision', 'none', false])
    assert.deepEqual(sent.at(-1).messages.at(-1), { role: 'user', content: [words, { type: 'image_url', image_url: { url: picture.image_url.url } }] })
    // The visitor's pill shows the picture; Alex's reply carries the alex-vision receipt.
    const pill = page.locator('#chat-log .turn-user').last()
    assert.equal(await pill.locator('canvas.turn-thumb[aria-label="Attached image"]').count(), 1)
    assert.equal(await pill.locator('canvas.turn-thumb').evaluate(canvas => {
      const { data } = canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1)
      return data[3] === 255 && data[0] > data[2]
    }), true, 'the thumbnail is the sunset')
    assert.equal(await pill.locator('.turn-body p').textContent(), 'What do you see here?')
    const visionReply = page.locator('#chat-log .turn-alex').last()
    assert.equal(await visionReply.locator('.turn-who').textContent(), 'Alex · Vision')
    assert.equal(await visionReply.locator('.turn-body').innerText(), 'A sunset: deep indigo above, gold at the horizon, and one pale disc low on the right.')
    assert.match(await receiptOf(visionReply), RECEIPT('alex-vision', '\\$0\\.1509/1M'))
    // The picture went with its own turn only: the composer is back to text and the chosen mode.
    assert.equal(await page.locator('#chat-attachment').isVisible(), false)
    assert.equal(await chat.getAttribute('data-attached'), null)
    assert.equal(await page.getByLabel('Message Alex').getAttribute('placeholder'), 'Ask Alex anything…')
    assert.deepEqual((await modeState()).map(([name, pressed, , , hidden, disabled]) => [name, pressed, hidden, disabled]), [
      ['Instant', 'false', false, false], ['Turbo', 'false', false, false], ['Think', 'false', false, false],
      ['Deep', 'true', false, false], ['Vision', 'false', true, false],
    ])
    await ask('Instant', 'And in one word?')
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /image_url|data:image/)
    assert.ok(requests.at(-1).messages.some(message => message.content === 'What do you see here?'))

    // Pasted into the composer, then removed.
    await page.evaluate(base64 => {
      const transfer = new DataTransfer()
      transfer.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], 'pasted.png', { type: 'image/png' }))
      document.querySelector('#chat-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
    }, png.toString('base64'))
    await page.locator('#chat-attachment:not([hidden])').waitFor()
    await page.getByRole('button', { name: 'Remove image', exact: true }).click()
    assert.equal(await page.locator('#chat-attachment').isVisible(), false)
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-input')
    assert.equal(await page.locator('#chat-presence').textContent().then(line => line.startsWith('Ready · ')), true)
    // Dropped on Alex, and sent with no words: the turn asks what the picture shows.
    assert.equal(await page.evaluate(base64 => {
      const transfer = new DataTransfer()
      transfer.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], 'dropped.png', { type: 'image/png' }))
      const root = document.querySelector('#hero-chat')
      const fire = type => root.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }))
      fire('dragenter')
      const marked = root.hasAttribute('data-drop')
      fire('dragover')
      fire('drop')
      return marked && !root.hasAttribute('data-drop')
    }, png.toString('base64')), true, 'the drop target is marked while a file is over it')
    await page.locator('#chat-attachment:not([hidden])').waitFor()
    const replies = await page.locator('#chat-log .turn-alex').count()
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.locator('#chat-log .turn-alex').filter({ hasText: 'pale disc' }).nth(1).waitFor()
    await idle(page)
    assert.equal(await page.locator('#chat-log .turn-alex').count(), replies + 1)
    assert.deepEqual(requests.at(-1).messages.at(-1).content[0], { type: 'text', text: 'What is in this image?' })
    assert.equal(requests.at(-1).model, 'alex-vision')
    // Anything that is not a JPEG, PNG or WebP picture is refused in the page, with a sentence.
    await page.locator('#chat-file').setInputFiles({ name: 'clip.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') })
    await page.locator('#chat-status').filter({ hasText: 'That file is not a JPEG, PNG or WebP picture.' }).waitFor()
    await page.locator('#chat-file').setInputFiles({ name: 'vector.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') })
    await page.locator('#chat-status').filter({ hasText: 'That file is not a JPEG, PNG or WebP picture.' }).waitFor()
    await page.locator('#chat-file').setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not a picture at all') })
    await page.locator('#chat-status').filter({ hasText: 'That picture could not be read.' }).waitFor()
    assert.equal(await page.locator('#chat-attachment').isVisible(), false)
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200])

    // Writing in Brazilian Portuguese automatically swaps Alex -> Aléx (prompt, UI, meter, Lavoisier).
    await ask('Instant', 'Oi Aléx, tudo bem em português?')
    assert.equal(requests.at(-1).locale, 'pt-BR')
    assert.match(sent.at(-1).messages[0].content, /^Você é o Aléx/)
    assert.equal(await page.locator('#voice-lang').textContent(), 'PT-BR')
    assert.equal(await page.locator('#chat-log .turn-alex').last().locator('.turn-who').textContent(), 'Aléx · Instant')
    assert.match(await page.locator('#chat-log .turn-alex').last().locator('.turn-lavoisier').innerText(),
      /Nada se cria, tudo se transforma[\s\S]*lâmpada LED de 9W/)
    assert.match(await page.locator('#chat-meter').innerText(), /SESSÃO[\s\S]*CUSTO \$[\s\S]*ENERGIA/i)
    await page.locator('#voice-lang').click()
    assert.equal(await page.locator('#voice-lang').textContent(), 'EN')

    await page.getByRole('button', { name: 'Clear', exact: true }).click()
    assert.equal(await page.locator('#chat-log .turn').count(), 0)
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-input')
    assert.equal(await chat.getAttribute('data-started'), null)
    assert.equal(await page.locator('#chat-clear').isVisible(), false)
    assert.equal(await page.locator('#chat-meter').isVisible(), false)
    assert.equal(await page.locator('#chat-status').isVisible(), false)
    await page.locator('#chat-prompts button').first().waitFor()
    await page.waitForFunction(() => document.querySelector('#hero-title').getBoundingClientRect().height > 20)
    assert.equal(await page.locator('#chat-presence').textContent(), 'Ready · Instant · alex-voice')
  } finally {
    await page.unroute(chatURL, live)
  }

  // While Alex works, the orb's line, the phase and the orb's own energy say so.
  const orbEnergy = () => page.evaluate(() => document.querySelector('#alex-canvas').alexOrb.peek().energy)
  let releaseSlow = null
  const slowRoute = async route => {
    await new Promise(done => { releaseSlow = done })
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'data: {"type":"meta","route":"alex-voice","requested_route":"alex-voice","fallback":false,"effort":"off","locale":"en-US","persona":"Alex","voice_id":"alex-en","speech_enabled":false,"model":"Qwen/Qwen4-35B-A3B","license":"Apache-2.0","route_usd_per_1m":{"input":0.02763,"output":0.125517,"blended":0.0521},"wh_per_1m_out":109.96}\n\ndata: {"type":"delta","text":"Done."}\n\ndata: {"type":"done","route":"alex-voice","effort":"off","locale":"en-US","persona":"Alex","voice_id":"alex-en","ttft_ms":40,"reasoning_ms":null,"elapsed_ms":80,"completion_tokens":2,"tok_per_s":50,"cost_usd":0,"list_cost_usd":0.000001,"energy_wh":0.0045,"wh_per_1m_out":109.96,"co2_g_br":0.0004}\n\n',
    })
  }
  await page.route(chatURL, slowRoute)
  try {
    assert.equal(await orbEnergy(), 0)
    await page.getByLabel('Message Alex').fill('Phase check')
    await page.getByLabel('Message Alex').press('Enter')
    await page.waitForFunction(() => document.querySelector('#hero-chat').dataset.state === 'streaming')
    assert.equal(await chat.getAttribute('data-phase'), 'connecting')
    assert.equal(await page.locator('#chat-presence').textContent(), 'Connecting…')
    assert.equal(await page.locator('#chat-stop').isVisible(), true)
    assert.equal(await page.locator('#chat-send').isVisible(), false)
    // The receipt is already ticking: the route, the wait so far, the price.
    assert.match(await receiptOf(page.locator('#chat-log .turn-alex').last()), /^alex-voice \| \d+ ms… \| \$0\.0521\/1M \| free here$/)
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().energy === 0.45)
    releaseSlow()
    await idle(page)
    assert.equal(await chat.getAttribute('data-phase'), 'ready')
    assert.equal(await page.locator('#chat-log .turn-alex .turn-body').last().innerText(), 'Done.')
    assert.equal(await receiptOf(page.locator('#chat-log .turn-alex').last()), 'alex-voice | 50 tok/s | 40 ms | $0.0521/1M | 4.5 mWh | free here')
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().energy === 0)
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
    await idle(page)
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
    assert.equal(await errorPage.getByLabel('Message Alex').inputValue(), prompts[1])
    assert.equal(await errorPage.locator('#hero-chat').getAttribute('data-state'), 'idle')
    assert.equal(await errorPage.locator('#hero-chat').getAttribute('data-started'), null)
    await errorPage.unrouteAll()

    // A demo key without alex-vision: no other route can see the picture, so nothing answers in
    // its place. The page says exactly that, and hands the picture and the words back.
    const refused = []
    await errorPage.route(chatURL, proxyRoute({ ALEX_HERO_API_KEY: 'browser-test-key' }, refused, { refuseVision: true }))
    await errorPage.locator('#chat-file').setInputFiles({ name: 'sunset.png', mimeType: 'image/png', buffer: await sunset(errorPage) })
    await errorPage.locator('#chat-attachment:not([hidden])').waitFor()
    await errorPage.getByLabel('Message Alex').fill('Can you see this?')
    await errorPage.getByLabel('Message Alex').press('Enter')
    await status.filter({ hasText: 'Vision is not enabled on this demo key yet.' }).waitFor()
    assert.match(await status.innerText(), /Alex did not see it and nothing was answered/)
    assert.deepEqual(refused.map(body => body.model), ['alex-vision'], 'never retried on a route that cannot see')
    assert.equal(await errorPage.locator('#chat-log .turn').count(), 0)
    assert.equal(await errorPage.getByLabel('Message Alex').inputValue(), 'Can you see this?')
    assert.equal(await errorPage.locator('#chat-attachment').isVisible(), true)
    await errorPage.getByRole('button', { name: 'Remove image', exact: true }).click()
    await errorPage.getByLabel('Message Alex').fill('')
    await errorPage.unrouteAll()

    // Rate limited: a countdown, and nothing can be sent until it ends.
    await errorPage.route(chatURL, route => route.fulfill({
      status: 429, headers: { 'Retry-After': '30' }, json: { error: 'rate_limited', retry_after_s: 30 },
    }))
    await errorPage.getByLabel('Message Alex').fill(prompts[1])
    await errorPage.getByRole('button', { name: 'Send', exact: true }).click()
    await status.filter({ hasText: 'Rate limit reached.' }).waitFor()
    assert.match(await status.innerText(), /Try again in (30|29|28) s\./)
    assert.equal(await errorPage.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true)
    assert.equal(await errorPage.locator('#chat-prompts button:disabled').count(), 4)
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
      assert.equal(await fresh.getByLabel('Message Alex').inputValue(), prompts[2])
      await fresh.getByLabel('Message Alex').fill('A new draft, typed after the failure')
      await fresh.unrouteAll()
      const retried = []
      await fresh.route(chatURL, proxyRoute({ ALEX_HERO_API_KEY: 'browser-test-key' }, retried))
      await fresh.getByRole('button', { name: 'Try again' }).click()
      await fresh.locator('#chat-log .turn-alex .chat-code').waitFor()
      await idle(fresh)
      assert.equal(retried[0].messages.at(-1).content, prompts[2])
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
// visit (theme.js applies it in the head, before the first paint), and turns it back. The orb is
// repainted in each theme's own palette.
async function verifyTheme(page) {
  const state = () => page.evaluate(() => {
    const root = document.documentElement
    const button = document.querySelector('#theme-switch')
    const shown = selector => getComputedStyle(document.querySelector(selector)).display !== 'none'
    return {
      theme: root.dataset.theme,
      stored: localStorage.getItem('alexandria-theme'),
      scheme: getComputedStyle(root).colorScheme,
      ground: getComputedStyle(document.body).backgroundColor,
      greeting: getComputedStyle(document.querySelector('#hero-title')).color,
      lockup: [shown('.brand-cream'), shown('.brand-ink')],
      offers: document.querySelector('#theme-switch-label').textContent,
      label: button.getAttribute('aria-label'),
      now: button.dataset.modeNow,
    }
  })
  // One painted frame, read back: the rosette is there, in several hue families, among stars.
  const orb = async (theme, hues) => {
    const frame = await page.evaluate(() => document.querySelector('#alex-canvas').alexOrb.sample())
    assert.ok(frame.orb > 400 && frame.lit > frame.orb + 20, `${theme}: ${frame.orb} orb pixels of ${frame.lit} lit`)
    assert.ok(frame.hues >= hues, `${theme}: the rosette shows ${frame.hues} hue families`)
    return frame
  }
  const night = {
    theme: 'night', stored: null, scheme: 'dark', ground: 'rgb(11, 13, 18)', greeting: 'rgb(235, 230, 218)',
    lockup: [true, false], offers: 'Day', label: 'Switch to Day theme', now: 'night',
  }
  const day = {
    theme: 'day', stored: 'day', scheme: 'light', ground: 'rgb(239, 230, 213)', greeting: 'rgb(34, 25, 17)',
    lockup: [false, true], offers: 'Night', label: 'Switch to Night theme', now: 'day',
  }
  assert.deepEqual(await state(), night)
  await orb('night', 5)
  // theme.js is a plain blocking script in the head: it runs before anything is painted.
  assert.deepEqual(await page.evaluate(() => {
    const script = document.querySelector('head script[src^="/alexandria/theme.js"]')
    return [script.type, script.async, script.defer, Boolean(script.compareDocumentPosition(document.body) & Node.DOCUMENT_POSITION_FOLLOWING)]
  }), ['', false, false, true])

  await page.getByRole('button', { name: 'Switch to Day theme' }).click()
  assert.deepEqual(await state(), day)
  await orb('day', 3)
  await page.waitForLoadState('networkidle')
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('#hero-chat[data-ready="true"]').waitFor()
  await page.locator('#hero-proof .proof-figure').first().waitFor()
  assert.deepEqual(await state(), day)
  await orb('day', 3)
  await page.getByRole('button', { name: 'Switch to Night theme' }).click()
  assert.deepEqual(await state(), { ...night, stored: 'night' })
  await orb('night', 5)
}

// The orb is alive. With motion allowed it turns every frame, leans toward the pointer in 3D,
// speeds up while Alex works and sparks on each token; it stops off screen and in a hidden tab;
// with reduced motion it is one still frame; and without WebGL2 the Canvas2D painter draws it.
async function verifyOrb(browser, origin) {
  const open = async (options, init) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options })
    if (init) await context.addInitScript(init)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    await page.goto(origin + '/alexandria/', { waitUntil: 'networkidle' })
    await page.locator('#hero-chat[data-ready="true"]').waitFor()
    await page.locator('#hero-proof .proof-figure').first().waitFor()
    await page.evaluate(() => document.fonts.ready)
    return { context, page, errors }
  }
  const peek = page => page.evaluate(() => document.querySelector('#alex-canvas').alexOrb.peek())
  const sample = page => page.evaluate(() => document.querySelector('#alex-canvas').alexOrb.sample())
  const canvasState = page => page.evaluate(() => {
    const canvas = document.querySelector('#alex-canvas')
    return { renderer: canvas.dataset.renderer, motion: canvas.dataset.motion, width: canvas.width, css: canvas.getBoundingClientRect().width }
  })
  const orbPicture = page => page.locator('#alex-orb').screenshot()
  const painted = (frame, name, hues) => {
    assert.ok(frame.orb > 400 && frame.lit > frame.orb + 20, `${name}: ${frame.orb} orb pixels of ${frame.lit} lit`)
    assert.ok(frame.hues >= hues, `${name}: ${frame.hues} hue families`)
    assert.ok(frame.points > 400, `${name}: ${frame.points} points`)
  }
  const renderers = []

  const moving = await open({})
  try {
    const { page } = moving
    const hasGL = await page.evaluate(() => Boolean(document.createElement('canvas').getContext('webgl2')))
    const state = await canvasState(page)
    assert.equal(state.renderer, hasGL ? 'webgl2' : 'canvas2d', 'WebGL2 is used wherever the browser has it')
    assert.equal(state.motion, 'running')
    renderers.push(state.renderer)
    painted(await sample(page), state.renderer, 5)
    // It moves: the clocks advance, frames are drawn, and two pictures a moment apart differ.
    const before = await peek(page)
    const pictureBefore = await orbPicture(page)
    await page.waitForTimeout(500)
    const after = await peek(page)
    assert.ok(after.frames >= before.frames + 3, `${after.frames - before.frames} frames in half a second`)
    assert.ok(after.turn > before.turn && after.clock > before.clock)
    const idleRate = (after.turn - before.turn) / (after.clock - before.clock)
    assert.ok(idleRate > 0.95 && idleRate < 1.1, `at rest the orbital clock keeps wall time: ${idleRate}`)
    assert.notEqual(Buffer.compare(pictureBefore, await orbPicture(page)), 0, 'the orb is a different picture half a second later')
    assert.ok(after.ratio <= 2, `pixel ratio ${after.ratio}`)

    // 3D parallax: it leans toward the pointer, each way, and returns.
    await page.mouse.move(1270, 450)
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().yaw > 0.25)
    await page.mouse.move(10, 450)
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().yaw < -0.25)
    await page.mouse.move(640, 890)
    await page.waitForFunction(() => {
      const { yaw, pitch } = document.querySelector('#alex-canvas').alexOrb.peek()
      return Math.abs(yaw) < 0.1 && pitch > 0.2
    })
    await page.mouse.move(640, 450)

    // Energy: while Alex connects the orbital clock runs faster; each token adds a spark; and it
    // settles when the reply ends.
    let release = null
    await page.route(chatURL, async route => {
      await new Promise(done => { release = done })
      await route.fulfill({
        status: 200, headers: { 'content-type': 'text/event-stream' },
        body: 'data: {"type":"meta","route":"alex-voice","requested_route":"alex-voice","fallback":false,"effort":"off"}\n\ndata: {"type":"delta","text":"Sparks fly."}\n\ndata: {"type":"done","route":"alex-voice","effort":"off","ttft_ms":40,"elapsed_ms":80,"completion_tokens":3,"tok_per_s":75,"cost_usd":0}\n\n',
      })
    })
    await page.getByLabel('Message Alex').fill('Energy check')
    await page.getByLabel('Message Alex').press('Enter')
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().energy > 0.3)
    const busyFrom = await peek(page)
    await page.waitForTimeout(400)
    const busyTo = await peek(page)
    const busyRate = (busyTo.turn - busyFrom.turn) / (busyTo.clock - busyFrom.clock)
    assert.ok(busyRate > 1.4, `while Alex works the orbital clock runs ${busyRate}× wall time`)
    await page.evaluate(() => {
      window.__spark = 0
      const orb = document.querySelector('#alex-canvas').alexOrb
      const watch = () => {
        window.__spark = Math.max(window.__spark, orb.peek().spark)
        requestAnimationFrame(watch)
      }
      watch()
    })
    release()
    await idle(page)
    await page.waitForFunction(() => window.__spark > 0.1)
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().energy < 0.1)
    await page.unrouteAll()

    // Off screen and in a hidden tab no frame is drawn.
    const frozen = async reason => {
      await page.waitForFunction(() => document.querySelector('#alex-canvas').dataset.motion === 'paused')
      const from = (await peek(page)).frames
      await page.waitForTimeout(250)
      assert.equal((await peek(page)).frames, from, `no frame is drawn ${reason}`)
    }
    const running = () => page.waitForFunction(() => document.querySelector('#alex-canvas').dataset.motion === 'running')
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    await frozen('off screen')
    await page.evaluate(() => window.scrollTo(0, 0))
    await running()
    const hide = hidden => page.evaluate(value => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
    await hide(true)
    await frozen('in a hidden tab')
    await hide(false)
    await running()

    // Day: the same scene in the Day palette, on the pale ground.
    await page.getByRole('button', { name: 'Switch to Day theme' }).click()
    painted(await sample(page), `${state.renderer} day`, 3)
    assert.deepEqual(moving.errors, [])
  } finally {
    await moving.context.close()
  }

  // Reduced motion, on a 3× screen: one still frame, drawn at no more than 2× the CSS size.
  const still = await open({ reducedMotion: 'reduce', deviceScaleFactor: 3 })
  try {
    const { page } = still
    const state = await canvasState(page)
    assert.equal(state.motion, 'still')
    assert.equal(state.width, Math.round(state.css * 2), 'the canvas is capped at a pixel ratio of 2')
    painted(await sample(page), 'still frame', 5)
    const from = await peek(page)
    const picture = await orbPicture(page)
    await page.waitForTimeout(400)
    const to = await peek(page)
    assert.deepEqual([to.frames, to.turn, to.clock], [from.frames, from.turn, from.clock], 'with reduced motion nothing advances')
    assert.equal(Buffer.compare(picture, await orbPicture(page)), 0, 'with reduced motion the orb is one still picture')
    assert.equal(from.ratio, 2)
    assert.deepEqual(still.errors, [])
  } finally {
    await still.context.close()
  }

  // No WebGL2: the Canvas2D painter projects the same scene, and it is just as alive.
  const flat = await open({}, () => {
    const real = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function getContext(type, ...rest) {
      return type === 'webgl2' || type === 'webgl' ? null : real.call(this, type, ...rest)
    }
  })
  try {
    const { page } = flat
    const state = await canvasState(page)
    assert.deepEqual([state.renderer, state.motion], ['canvas2d', 'running'])
    renderers.push(state.renderer)
    painted(await sample(page), 'canvas2d', 5)
    const before = await peek(page)
    await page.waitForTimeout(400)
    const after = await peek(page)
    assert.ok(after.frames >= before.frames + 3 && after.turn > before.turn, 'the 2D painter animates')
    await page.getByRole('button', { name: 'Switch to Day theme' }).click()
    painted(await sample(page), 'canvas2d day', 3)
    assert.deepEqual(flat.errors, [])
  } finally {
    await flat.context.close()
  }
  return renderers
}

// Voice. In this browser as it is (headless Chrome has no microphone to give) the buttons answer
// with a sentence and nothing throws. With no speech API at all the page says so. And with a
// stand-in recogniser, synthesiser and microphone the whole hands-free conversation runs: heard,
// sent, spoken sentence by sentence, the orb pulsing with the microphone's level through a real
// AnalyserNode, interrupted when the visitor talks over Alex, and resting after a long silence.
async function verifyVoice(browser, origin) {
  const open = async (init, options = {}) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options })
    if (init) await context.addInitScript(init)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    await page.route(chatURL, proxyRoute({ ALEX_HERO_API_KEY: 'browser-test-key' }, []))
    await page.goto(origin + '/alexandria/', { waitUntil: 'networkidle' })
    await page.locator('#hero-chat[data-ready="true"]').waitFor()
    return { context, page, errors }
  }
  const pressed = (page, selector) => page.locator(selector).getAttribute('aria-pressed')
  const stillChats = async page => {
    await page.locator('#chat-prompts button').first().click()
    await page.locator('#chat-log .turn-alex .chat-code').waitFor()
    await idle(page)
  }

  // As the browser is: whatever its speech API does without a microphone, the page stays whole.
  const native = await open(null, { reducedMotion: 'reduce' })
  try {
    const { page } = native
    const known = new Set([...Object.values(VOICE_ERRORS), voiceError('anything-else'), LISTENING,
      'This browser cannot speak replies aloud, so Alex will answer in text.'])
    for (const selector of ['#chat-mic', '#chat-conversation']) {
      await page.locator(selector).click()
      await page.locator('#voice-status:not([hidden])').waitFor()
      // A refusal can arrive a moment after the recogniser started.
      await page.waitForTimeout(600)
      const said = await page.locator('#voice-status').textContent()
      assert.ok(known.has(said), `${selector}: “${said}”`)
      if (await pressed(page, selector) === 'true') await page.keyboard.press('Escape')
      if (await pressed(page, selector) === 'true') await page.locator(selector).click()
      assert.equal(await pressed(page, selector), 'false', selector)
    }
    assert.equal(await page.locator('#hero-chat').getAttribute('data-voice'), null)
    await stillChats(page)
    assert.deepEqual(native.errors, [])
  } finally {
    await native.context.close()
  }

  // No speech API: a plain sentence, and Alex still answers what is typed.
  const without = await open(() => {
    for (const name of ['SpeechRecognition', 'webkitSpeechRecognition']) {
      Object.defineProperty(window, name, { configurable: true, value: undefined })
    }
  }, { reducedMotion: 'reduce' })
  try {
    const { page } = without
    for (const selector of ['#chat-mic', '#chat-conversation']) {
      await page.locator(selector).click()
      assert.equal(await page.locator('#voice-status').textContent(), VOICE_ERRORS.unsupported)
      assert.equal(await page.locator('#voice-status').evaluate(status => status.classList.contains('error')), true)
      assert.equal(await pressed(page, selector), 'false')
    }
    await stillChats(page)
    assert.deepEqual(without.errors, [])
  } finally {
    await without.context.close()
  }

  // The whole conversation, on stand-ins the test drives.
  const hands = await open(() => {
    const voice = { starts: [], spoken: [], interrupted: 0, current: null, tone() {} }
    window.__voice = voice
    class Recognition {
      start() {
        voice.starts.push(this.lang)
        voice.current = this
      }
      stop() { this.onend?.() }
      abort() {}
    }
    voice.say = text => {
      const heard = voice.current
      heard.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] })
      heard.onend?.()
    }
    voice.silence = () => voice.current.onend?.()
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: Recognition })
    Object.defineProperty(window, 'webkitSpeechRecognition', { configurable: true, value: Recognition })
    // A synthesiser that takes 1.2 s a sentence, one at a time, and can be cut off.
    const queue = []
    let playing = null, timer = 0
    const next = () => {
      playing = queue.shift() ?? null
      if (!playing) return
      playing.onstart?.()
      timer = setTimeout(() => {
        const said = playing
        playing = null
        said.onend?.()
        next()
      }, 1200)
    }
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        speak(utterance) {
          voice.spoken.push([utterance.lang, utterance.text])
          queue.push(utterance)
          if (!playing) next()
        },
        cancel() {
          clearTimeout(timer)
          const cut = [playing, ...queue.splice(0)].filter(Boolean)
          playing = null
          voice.interrupted += cut.length
          for (const utterance of cut) setTimeout(() => utterance.onerror?.({ error: 'interrupted' }), 0)
        },
        getVoices: () => [],
      },
    })
    window.SpeechSynthesisUtterance = class Utterance {
      constructor(text) { this.text = text }
    }
    // A microphone the test can raise and lower: an oscillator through a real Web Audio graph.
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      await context.resume()
      const oscillator = context.createOscillator()
      const gain = context.createGain()
      gain.gain.value = 0
      const out = context.createMediaStreamDestination()
      oscillator.connect(gain).connect(out)
      oscillator.start()
      voice.tone = level => { gain.gain.value = level }
      return out.stream
    }
  })
  try {
    const { page } = hands
    const chat = page.locator('#hero-chat')
    const starts = count => page.waitForFunction(wanted => window.__voice.starts.length === wanted, count)
    const level = () => page.evaluate(() => document.querySelector('#alex-canvas').alexOrb.peek().level)
    await page.getByRole('button', { name: 'Conversation', exact: true }).click()
    await starts(1)
    await page.locator('#hero-chat[data-voice="listening"]').waitFor()
    assert.equal(await pressed(page, '#chat-conversation'), 'true')
    assert.equal(await chat.getAttribute('data-conversation'), '')
    assert.equal(await page.locator('#voice-status').textContent(), LISTENING)
    assert.equal(await page.locator('#chat-presence').textContent(), 'Listening…')
    assert.equal(await page.locator('#voice-lang').textContent(), 'EN')
    assert.deepEqual(await page.evaluate(() => window.__voice.starts), ['en-US'])
    // The orb swells with the microphone's level, read from the analyser, and falls with it.
    assert.ok(await level() < 0.05, 'a silent microphone')
    await page.evaluate(() => window.__voice.tone(0.8))
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().level > 0.5)
    await page.evaluate(() => window.__voice.tone(0))
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().level < 0.05)
    // Brazilian Portuguese and back: the recogniser is restarted in the chosen language.
    await page.locator('#voice-lang').click()
    await starts(2)
    assert.equal(await page.locator('#voice-lang').textContent(), 'PT-BR')
    await page.locator('#voice-lang').click()
    await starts(3)
    assert.deepEqual(await page.evaluate(() => window.__voice.starts), ['en-US', 'pt-BR', 'en-US'])

    // What was heard is sent as the turn; the reply is spoken as it streams, code left out.
    await page.evaluate(() => window.__voice.say('Hello from voice'))
    await page.locator('#chat-log .turn-user').filter({ hasText: 'Hello from voice' }).waitFor()
    await page.locator('#hero-chat[data-voice="speaking"]').waitFor()
    await page.locator('#chat-log .turn-alex .chat-code').waitFor()
    await idle(page)
    assert.deepEqual(await page.evaluate(() => window.__voice.spoken),
      [['en-US', 'Here is a compact version:'], ['en-US', 'uses OrderedDict'], ['en-US', 'evicts the oldest key']])
    assert.equal(await page.locator('#chat-presence').textContent(), 'Speaking…')
    await page.waitForFunction(() => document.querySelector('#alex-canvas').alexOrb.peek().level > 0.15)
    assert.equal(await page.evaluate(() => window.__voice.starts.length), 3, 'Alex does not listen to itself')

    // Barge-in: the visitor talks over Alex. The speech stops at once and Alex listens again.
    await page.waitForTimeout(700)
    assert.equal(await page.evaluate(() => window.__voice.interrupted), 0)
    await page.evaluate(() => window.__voice.tone(0.9))
    await starts(4)
    await page.evaluate(() => window.__voice.tone(0))
    assert.ok(await page.evaluate(() => window.__voice.interrupted) >= 1, 'the sentence being spoken was cut')
    await page.locator('#hero-chat[data-voice="listening"]').waitFor()
    assert.equal(await page.locator('#chat-presence').textContent(), 'Listening…')

    // Three quiet rounds: the conversation rests instead of holding the microphone.
    await page.evaluate(() => window.__voice.silence())
    await starts(5)
    await page.evaluate(() => window.__voice.silence())
    await starts(6)
    await page.evaluate(() => window.__voice.silence())
    await page.locator('#voice-status').filter({ hasText: 'Conversation paused after a long silence.' }).waitFor()
    assert.equal(await pressed(page, '#chat-conversation'), 'false')
    assert.equal(await chat.getAttribute('data-voice'), null)
    assert.equal(await chat.getAttribute('data-conversation'), null)
    assert.equal(await page.locator('#voice-lang').isVisible(), true)
    assert.equal(await page.evaluate(() => window.__voice.starts.length), 6)

    // Dictation: the microphone button writes what was heard into the composer and sends nothing.
    const turns = await page.locator('#chat-log .turn').count()
    await page.getByRole('button', { name: 'Dictate a message', exact: true }).click()
    await starts(7)
    assert.equal(await pressed(page, '#chat-mic'), 'true')
    await page.evaluate(() => window.__voice.say('typed by voice'))
    await page.waitForFunction(() => document.querySelector('#chat-input').value === 'typed by voice')
    assert.equal(await pressed(page, '#chat-mic'), 'false')
    assert.equal(await page.locator('#chat-log .turn').count(), turns)
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'chat-input')
    assert.deepEqual(hands.errors, [])
  } finally {
    await hands.context.close()
  }
}

// The visual review set (ALEXANDRIA_QA), in Night and Day at 1440×900 and 390×844, with motion
// on as a visitor sees it: the idle hero, a multimodal turn (a picture, Alex's reply and its live
// speed receipt), the proof right below the fold, and Alex-Bench. The upstream is a stand-in, so
// the speeds in these pictures are this machine's, not production's.
async function captureQA(browser, origin) {
  const reply = 'That is a sunset: deep indigo at the top melting through rose into gold at the horizon, with one pale disc low on the right. No people, text or landmarks that I can make out.'
  const upstream = async () => {
    const encoder = new TextEncoder()
    const lines = [
      ...reply.match(/\S+\s*/g).map(word => `data: ${JSON.stringify({ choices: [{ delta: { content: word } }] })}\n\n`),
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":640,"completion_tokens":44}}\n\n',
      'data: [DONE]\n\n',
    ]
    return new Response(new ReadableStream({
      async start(controller) {
        // A stand-in latency, so the receipt in the review pictures reads like a real turn.
        await new Promise(done => setTimeout(done, 90))
        for (const line of lines) {
          controller.enqueue(encoder.encode(line))
          await new Promise(done => setTimeout(done, 8))
        }
        controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const shots = []
  for (const theme of ['night', 'day']) {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: width < 600 ? 2 : 1 })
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
        await page.waitForTimeout(900)
        await shot('hero')
        if (theme === 'night' && width === 1440) {
          await page.locator('#voice-lang').click()
          await page.waitForTimeout(250)
          await shot('hero-ptbr')
          await page.locator('#voice-lang').click()
          await page.waitForTimeout(200)
        }
        await page.locator('#chat-file').setInputFiles({ name: 'sunset.png', mimeType: 'image/png', buffer: await sunset(page) })
        await page.locator('#chat-attachment:not([hidden])').waitFor()
        await page.getByLabel('Message Alex').fill('What do you see here?')
        await page.getByLabel('Message Alex').press('Enter')
        await page.locator('#chat-log .turn-meta[data-final="true"]').waitFor()
        await page.waitForTimeout(1100)
        await shot('chat')
        await page.evaluate(() => {
          const header = document.querySelector('.site-header').getBoundingClientRect().height
          // At once: a picture taken while a smooth scroll is still easing shows the header mid-way.
          window.scrollTo({ top: document.querySelector('#head-to-head').getBoundingClientRect().top + scrollY - header - 12, behavior: 'instant' })
        })
        await page.locator('#h2h-table table').waitFor()
        await page.waitForTimeout(400)
        await shot('below-fold')
        if (width === 1440) {
          await page.evaluate(() => {
            const header = document.querySelector('.site-header').getBoundingClientRect().height
            window.scrollTo({ top: document.querySelector('#alex-routing').getBoundingClientRect().top + scrollY - header - 12, behavior: 'instant' })
          })
          await page.locator('#alex-routing-home svg.routing-svg').waitFor()
          await page.waitForTimeout(250)
          await shot('routing')
          await page.evaluate(() => {
            const header = document.querySelector('.site-header').getBoundingClientRect().height
            window.scrollTo({ top: document.querySelector('#silicon-efficiency').getBoundingClientRect().top + scrollY - header - 12, behavior: 'instant' })
          })
          await page.locator('#silicon-efficiency-home svg.silicon-svg').waitFor()
          await page.waitForTimeout(300)
          await shot('silicon')
        }
        await page.goto(origin + '/alexandria/models/', { waitUntil: 'networkidle' })
        await page.locator('#lb-rows tr.aa-row').first().waitFor()
        await page.evaluate(() => document.fonts.ready)
        await page.waitForTimeout(250)
        await shot('models')
        if (width === 1440) {
          await page.evaluate(() => {
            const header = document.querySelector('.site-header').getBoundingClientRect().height
            window.scrollTo({ top: document.querySelector('.models-board-section').getBoundingClientRect().top + scrollY - header - 8, behavior: 'instant' })
          })
          await page.waitForTimeout(200)
          await shot('models-table')
          await page.locator('#models-view-tabs button[value="experts"]').click()
          await page.locator('#cards tr.expert-row').first().waitFor()
          await page.waitForTimeout(200)
          await shot('models-experts')
        }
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

async function verifyHome(page, context, desktop, origin) {
  await page.locator('#alex-routing-home svg.routing-svg').waitFor()
  await page.keyboard.press('Tab')
  assert.equal(await page.locator(':focus').textContent(), 'Skip to content')
  assert.equal(await page.locator(':focus').evaluate(element => getComputedStyle(element).outlineStyle), 'solid')
  await page.locator(':focus').blur()
  await page.locator('#hero-proof .proof-figure').first().waitFor()
  assert.equal(await page.locator('#hero-proof .proof-figure').count(), 4)
  assert.match(await text(page, '#hero-proof'),
    /AA Index v5\.0\.2[\s\S]*25\.0[\s\S]*Luna xhigh 23\.0 · high 21\.0[\s\S]*391–568[\s\S]*4\.8× Luna’s ~119 tok\/s[\s\S]*per 1M · at-cost launch[\s\S]*\$0\.0291[\s\S]*85% under Luna’s \$0\.20[\s\S]*1× RTX 5090[\s\S]*Apache-2\.0 open weights/i)
  const h2h = await text(page, '#h2h-table')
  assert.match(h2h, /Intelligence \(AA v5\.0\.2\)[\s\S]*25\.0[\s\S]*23\.0[\s\S]*Alex \+2\.0[\s\S]*21\.0[\s\S]*Alex \+4\.0/)
  assert.match(h2h, /391–568 tok\/s solo \(1x RTX 5090\)[\s\S]*~119 tok\/s[\s\S]*~112–127 tok\/s/)
  assert.match(h2h, /\$0\.0291[\s\S]*\$0 on alex-free[\s\S]*\$0\.20[\s\S]*\$0\.20/)
  assert.match(h2h, /Alex's price is the at-cost launch rate: 0% margin over the measured RTX PRO 6000 compute floor \(\$0\.0291\/1M raw blended\)\. Applicable taxes & 6\.38% Brazil intl card IOF are itemized at checkout\./)
  assert.match(h2h, /4,681 tok\/s cluster across the fleet/)
  assert.doesNotMatch(h2h, /\(\s*max\s*\)|\bmax\b/i)
  assert.match(await text(page, '#proof-strip'),
    /99\.4%[\s\S]*134\/134 HTTP 200[\s\S]*4,681 tok\/s[\s\S]*548\/548 HTTP 200 · 0 reasoning leaks[\s\S]*52\.97\/100[\s\S]*AIME 2025 \(32K\) 90\.0% · Unfold 92\.3 · Realism 41\.6, #1 on 1× RTX 5090[\s\S]*Apache-2\.0/)
  await verifyTheme(page)
  await verifyHeroChat(page, context, desktop, origin)
  const highlights = await text(page, '#highlights')
  assert.match(highlights, /model: alex[\s\S]*25 \(23 open access, 2 verified accounts\) · 4 live verified/)
  assert.match(highlights, /373\.5 tok\/s solo · \$2,200 · \$0\.567\/hr/)
  assert.match(highlights, /3 Alex-Bench pillars/)
  assert.match(highlights, /Unfold 92\.3 · AA 25\.0 · Realism 41\.6 · 3\/3 verified/)
  assert.match(highlights, /\$0\.0291\/1M at-cost launch[\s\S]*0% launch margin · 15% steady-state cap \(10% reserve \+ 5% Commons\) · 0 crypto tokens/)

  // Interactive visual `model: alex` automatic expert routing diagram replaces frontpage model-card lists.
  const routing = page.locator('#alex-routing-home')
  assert.equal(await routing.locator('svg.routing-svg .routing-expert').count(), 5)
  assert.match(await routing.locator('svg.routing-svg').textContent(), /model: "alex"[\s\S]*alex-decide[\s\S]*99\.4% KV hit[\s\S]*25 open experts/)
  assert.match(await routing.locator('.routing-readout').innerText(), /Reasoning & Code[\s\S]*Qwen\/Qwen4-35B-A3B[\s\S]*\$0\.0291\/1M/)
  await routing.locator('.routing-pills').getByRole('button', { name: 'Free Spare Capacity' }).click()
  assert.match(await routing.locator('.routing-readout').innerText(), /Free Spare Capacity[\s\S]*110\.3 tok\/s[\s\S]*\$0\.00\/1M/)
  await routing.locator('.routing-pills').getByRole('button', { name: 'Instant & Voice' }).click()
  assert.match(await routing.locator('.routing-readout').innerText(), /Instant & Voice[\s\S]*443\.7 tok\/s/)
  await routing.locator('.routing-pills').getByRole('button', { name: 'Memory, Retrieval & Guard' }).click()
  assert.match(await routing.locator('.routing-readout').innerText(), /Specialist target[\s\S]*PROPOSED OPEN WEIGHTS[\s\S]*TARGET SLA \/ CAPABILITY[\s\S]*ECONOMICS & ENERGY \(ESTIMATED\)/i)
  assert.equal(await page.locator('#verified-preview').count(), 0)

  // Live Silicon Efficiency % & Energy Evolution SVG chart on Overview (below the fold).
  const silicon = page.locator('#silicon-efficiency-home')
  await silicon.locator('svg.silicon-svg').waitFor()
  const siliconText = await silicon.innerText()
  assert.match(siliconText, /65\.1%[\s\S]*34\.9%[\s\S]*14\.5×[\s\S]*-93\.1%/)
  assert.equal(await silicon.locator('.silicon-point').count(), 7)
  await silicon.getByRole('button', { name: 'Silicon % vs Physical Headroom' }).click()
  assert.equal(await silicon.locator('.silicon-bar-row').count(), 7)
  await silicon.locator('.silicon-bar-row').first().click()
  assert.match(await silicon.locator('.silicon-readout').innerText(), /13\.6%[\s\S]*86\.4%[\s\S]*209\.86 Wh\/1M/)
  await silicon.getByRole('button', { name: 'Energy Evolution (Wh / 1M)' }).click()
  await silicon.locator('.silicon-point').last().click()
  assert.match(await silicon.locator('.silicon-readout').innerText(), /65\.1%[\s\S]*34\.9%[\s\S]*14\.45 Wh\/1M/)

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

  const benchPreview = await text(page, '#benchmark-preview')
  assert.match(benchPreview, /Unfold 92\.3 · AA 25\.0 · Realism 41\.6[\s\S]*3\/3 verified[\s\S]*52\.97\/100/)
  assert.doesNotMatch(benchPreview, /4,586\.0/)
  assert.equal(await page.locator('.model-card, #calculator-content').count(), 0)
}

async function verifyModels(page, context, desktop) {
  // Default view: serious Artificial Analysis-style Frontier & Open-Weight Leaderboard (10 models).
  await page.locator('#lb-rows tr.aa-row').first().waitFor()
  assert.equal(await page.locator('#leaderboard-panel').isVisible(), true)
  assert.equal(await page.locator('#experts-panel').isVisible(), false)
  assert.equal(await text(page, '#model-count'), '25 (23 open access, 2 verified accounts)')
  assert.match(await text(page, '#models-kpis'), /model: alex[\s\S]*25\.0[\s\S]*\$0\.0291[\s\S]*65\.1%/)

  const lbRows = page.locator('#lb-rows tr.aa-row')
  assert.equal(await lbRows.count(), 10)
  const alexLbRow = page.locator('#lb-rows tr.aa-row.is-alex')
  assert.equal(await alexLbRow.count(), 1)
  assert.match(await alexLbRow.innerText(), /Alex · Qwen\/Qwen4-35B-A3B[\s\S]*25\.0[\s\S]*391–568 tok\/s[\s\S]*\$0\.0291[\s\S]*14\.45 Wh\/1M[\s\S]*65\.1% silicon[\s\S]*Alexandria Verified/)
  assert.doesNotMatch(await page.locator('#leaderboard-panel').innerText(), /\(\s*max\s*\)|\bqwen4\s+max\b/i)

  // Interactive column sorting: Blended $/1M puts Alex (#1 lowest) first; Speed desc puts Alex (#1 fastest) first.
  await page.locator('#lb-head button[data-sort="blendedUsd"]').click()
  assert.equal(await lbRows.first().getAttribute('data-lb-model'), 'alex-qwen4-35b-a3b')
  await page.locator('#lb-head button[data-sort="speedSort"]').click()
  assert.equal(await lbRows.first().getAttribute('data-lb-model'), 'alex-qwen4-35b-a3b')
  await page.locator('#lb-head button[data-sort="intelligence"]').click()
  assert.equal(await lbRows.first().getAttribute('data-lb-model'), 'claude-opus-5.5-xhigh')

  // Scope filters & search on the leaderboard.
  await page.locator('#lb-scope').getByRole('button', { name: 'Alex & Open Weights (3)' }).click()
  assert.equal(await lbRows.count(), 3)
  await page.locator('#lb-scope').getByRole('button', { name: 'Closed Frontier (7)' }).click()
  assert.equal(await lbRows.count(), 7)
  await page.locator('#lb-scope').getByRole('button', { name: 'All (10)' }).click()
  assert.equal(await lbRows.count(), 10)
  await page.locator('#lb-search').fill('luna')
  assert.equal(await lbRows.count(), 2)
  await page.locator('#lb-search').fill('')
  assert.equal(await lbRows.count(), 10)

  // Secondary tab: compact tabular Open-Weight Expert Pool Registry (25 underlying experts).
  await page.locator('#models-view-tabs button[value="experts"]').click()
  assert.equal(await page.locator('#experts-panel').isVisible(), true)
  await hasText(page, '25 of 25 open-weight experts')
  const row = id => page.locator(`tr.expert-row[data-model="${id}"]`)
  const visible = page.locator('tr.expert-row:visible')
  assert.equal(await visible.count(), 25)
  assert.equal(await page.locator('tr.expert-row .badge.live').count(), 4)
  assert.equal(await row('alex').locator('.badge.live').textContent(), 'Live verified')
  assert.match(await row('alex').innerText(), /PASS 5\/5[\s\S]*421\.4 tok\/s/)
  assert.match(await row('alex-eco').innerText(), /REJECT — tuning/)
  assert.equal(await row('alex-eco').locator('.badge.live').count(), 0)
  assert.equal(await row('alex-swarm').getByText('Live deployed', { exact: true }).count(), 1)
  for (const id of ['alex-stt', 'alex-guard']) {
    assert.equal(await row(id).locator('.badge.proposal').textContent(), 'Estimated')
  }
  assert.match(await row('alex-stt').innerText(), /\/hr[\s\S]+Wh\/hr/)
  assert.equal(await row('alex-guard').getByText('Input only', { exact: true }).count(), 1)
  assert.match(await row('alex-free').innerText(), /\$0\.00 \/ \$0\.00/)

  await page.getByRole('button', { name: 'Domain Specialists' }).click()
  const specialists = await visible.count()
  assert.ok(specialists > 1 && specialists < 25)
  const search = page.locator('#model-search')
  await search.fill('gigaam-multilingual')
  assert.deepEqual(await visible.evaluateAll(rows => rows.map(el => el.dataset.model)), ['alex-stt'])
  await search.fill('zz-no-matches')
  await page.getByText('No experts match this search.', { exact: false }).waitFor()
  await search.fill('')
  await page.getByRole('button', { name: 'All experts' }).click()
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
    assert.deepEqual(await visible.evaluateAll(rows => rows.map(el => el.dataset.model)), ['alex-stt'])
    assert.equal(refreshRequests, 2)

    await refresh.click()
    await page.getByText('GitHub catalogs', { exact: false }).waitFor()
    assert.equal(await text(page, '#price-version'), 'browser-test-refresh')
    assert.equal(refreshRequests, 3)
    await search.fill('')
    await page.getByRole('button', { name: 'All experts' }).click()
    assert.equal(await row('alex-eco').getByText('Live tuning', { exact: true }).count(), 1)
    assert.equal(await row('alex-swarm').locator('.badge.live').count(), 0)
    assert.equal(await row('alex-swarm').getByText('Live receipt pending', { exact: true }).count(), 1)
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
  assert.match(aaIndexText, /Qwen\/Qwen4-35B-A3B \(Alex Open Weight\)[\s\S]*25\.0[\s\S]*\$0\.029\/1M blended \(\$0\.023 in \/ \$0\.047 out · \$0\.00 alex-free idle\)/)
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
  assert.match(await text(page, '#open-economics'), /^\s*Launch pricing\s*At-cost launch · \$0\.0291\/1M blended\s*0% launch margin over our \$0\.029\/1M RTX PRO 6000 compute floor \(\$0\.0232 in · \$0\.0023 cached · \$0\.0466 out\)\. Applicable taxes & 6\.38% Brazil intl card IOF are itemized at checkout\. The steady-state 15% Open Books cap stays published and applies with 30 days’ notice when the launch ends\.[\s\S]*Fair margin/i)
  assert.match(await text(page, '#open-economics'), /0% at-cost launch \(15% steady-state cap\)[\s\S]*10% infrastructure reserve, capped at 6 months[\s\S]*5% for Commons/)
  assert.match(await text(page, '#open-economics'), /50% to users \/ 50% to the reserve[\s\S]*100%[\s\S]*Checkout taxes & IOF[\s\S]*Itemized at checkout \(0% in token list price\) · 6\.38% Brazil intl card IOF \(0% PIX\)[\s\S]*10% of the uncached input price/)
  await page.locator('#silicon-efficiency-open svg.silicon-svg').waitFor()
  assert.match(await text(page, '#silicon-efficiency-open'), /65\.1%[\s\S]*34\.9%[\s\S]*14\.5×/)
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
        home: () => verifyHome(page, context, desktop, origin),
        models: () => verifyModels(page, context, desktop),
        benchmarks: () => verifyBenchmarks(page, context, desktop, origin),
        calculator: () => verifyCalculator(page, context, desktop),
        open: () => verifyOpenBooks(page, origin),
      }
      const ready = {
        home: '#highlights dd',
        models: '#lb-rows tr.aa-row',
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
      await page.locator('#alex-routing-home svg.routing-svg').waitFor()
      assert.deepEqual([consoleErrors, pageErrors, failedRequests, outside], [[], [], [], []])
      console.log(`PASS Alexandria ${width}×${height}: all 5 pages and navigation; full-viewport Alex hero (one centred column over a full-bleed living orb canvas, no split, no sales headline, no figures above the fold) with Night/Day switch and content-hashed assets; live Alex chat (Instant, Turbo with alex-voice fallback, Think, Deep; one picture by file, paste or drop to alex-vision with a truthful refusal when the key lacks it; a live speed receipt at $0.03/1M on every reply; 4 chips; retry and clear); 25 model cards; visual-first Open Artificial Analysis benchmarks (3-pillar scoreboard, Pareto SVG, Thinking comparator, 6 Wave 3 stacks, AA v5.0.2 Zero-Max + 5-arm quantization curve, 4 PASS hardware receipts + drawer); RTX 5090 default, 7-GPU opt-in and Worthit import; Open Books and open.json HTTP 200; zero console errors, page errors, failed local requests, outbound network requests or page overflow`)
    } finally {
      await context.close()
    }
  }
  const renderers = await verifyOrb(browser, origin)
  console.log(`PASS Alexandria orb (${renderers.join(', then ')}): animates when motion is allowed, leans to the pointer, speeds up while Alex works, sparks on tokens, stops off screen and in a hidden tab, pixel ratio capped at 2, one still frame with reduced motion, Night and Day palettes`)
  await verifyVoice(browser, origin)
  console.log('PASS Alexandria voice: never throws in this browser, says so when there is no speech API, and on stand-ins runs the hands-free conversation (heard, sent, spoken by sentence, orb level from a real AnalyserNode, barge-in, PT-BR, rest after silence) and dictation')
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
