// The typing pane's resume rule in a real browser with the real xterm (RFC 0030 delivery 2):
// nothing typed before typing is confirmed is sent. A waking Enter only retakes; keys during
// the retake are dropped; a paste in the ended state only retakes; after confirmation the next
// key reaches the input route. Every name and terminal here is made up.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app, seeds, BUILDER, LIVE_TREE, barTree } from './fixtures/code-side-pane-bundle.js'
import { sharedBrowserPage } from './browser-guard.js'

const browserPage = sharedBrowserPage()

const calls = page => page.evaluate(() => window.__calls.filter(call => call.url.includes('/code/')))
const note = page => page.locator('.cs-paste-note').textContent().catch(() => '')

test('a waking key or paste only retakes; nothing typed before confirmation is sent', async (t) => {
  const page = await browserPage(t, { viewport: { width: 1000, height: 700 } })
  if (!page) return
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', (route) => {
    if (route.request().url() === 'https://automagik.test/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' })
    return route.abort()
  })
  await page.goto('https://automagik.test/')
  await page.addScriptTag({ content: seeds.outputFiles[0].text })
  await page.addScriptTag({ content: 'window.require=name=>window.nativeSeeds[name];' })
  await page.addScriptTag({ content: app.outputFiles[0].text })
  await page.evaluate(() => window.mountPane())
  await page.locator('.cs-screen').click()
  await page.waitForFunction(() => document.querySelector('.cs-screen')?.dataset.codeMode === 'typing')

  // Make the next batch answer 409 (the lease ended) without a second key event: paste.
  const endTyping = async () => {
    await page.evaluate(() => { window.__inputStatus = 409; window.__calls.length = 0 })
    await page.evaluate(() => {
      const target = document.querySelector('.cs-screen')
      const data = new DataTransfer()
      data.setData('text/plain', 'x')
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await page.waitForFunction(() => document.querySelector('.cs-screen')?.dataset.codeMode === 'ended')
    assert.match(await note(page), /Typing paused after 60 s idle/)
  }
  // A waking Enter only retakes; it is not sent, before or after the confirmation.
  await endTyping()
  await page.evaluate(() => { window.__calls.length = 0 })
  await page.locator('.xterm-helper-textarea').focus()
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelector('.cs-screen')?.dataset.codeMode === 'typing')
  let recorded = await calls(page)
  assert.equal(recorded.filter(call => call.url.includes('/take')).length, 1, 'the waking Enter retakes once')
  assert.equal(recorded.filter(call => call.url.includes('/input')).length, 0, 'the waking Enter is never sent')
  assert.match(await note(page), /Typing is back: type again/)

  // After the confirmation, the next key goes through normally.
  await page.evaluate(() => { window.__inputStatus = 204; window.__calls.length = 0 })
  await page.keyboard.type('a')
  await page.waitForFunction(() => window.__calls.some(call => call.url.includes('/input')))
  recorded = await calls(page)
  const input = recorded.find(call => call.url.includes('/input'))
  assert.equal(Buffer.from(input.body.data, 'base64').toString('utf8'), 'a')

  // Keys typed during the retake are dropped: they are not sent after it either.
  await endTyping()
  await page.evaluate(() => { window.__calls.length = 0; window.__takeDelay = 300 })
  await page.keyboard.press('c')
  await page.keyboard.press('d')
  await page.waitForFunction(() => document.querySelector('.cs-screen')?.dataset.codeMode === 'typing')
  recorded = await calls(page)
  assert.equal(recorded.filter(call => call.url.includes('/input')).length, 0, 'keys during the retake are never sent')
  assert.match(await note(page), /Typing is back: type again/)

  // A paste in the ended state only retakes; its text is not sent.
  await page.evaluate(() => { window.__takeDelay = 0 })
  await endTyping()
  await page.evaluate(() => {
    window.__calls.length = 0
    const target = document.querySelector('.cs-screen')
    const data = new DataTransfer()
    data.setData('text/plain', 'echo PASTED\n')
    target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await page.waitForFunction(() => document.querySelector('.cs-screen')?.dataset.codeMode === 'typing')
  recorded = await calls(page)
  assert.equal(recorded.filter(call => call.url.includes('/take')).length, 1, 'the paste retakes')
  assert.equal(recorded.filter(call => call.url.includes('/input')).length, 0, 'the paste is never sent')
  assert.match(await note(page), /Typing is back: type again/)

  assert.deepEqual(errors, [], 'the pane throws nothing')
})

async function paneBrowser(t) {
  const page = await browserPage(t, { viewport: { width: 1800, height: 1100 } })
  if (!page) return null
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => (route.request().url() === 'https://automagik.test/'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root" style="display:flex;width:520px;height:240px"></div>' })
    : route.abort()))
  await page.goto('https://automagik.test/')
  await page.addScriptTag({ content: seeds.outputFiles[0].text })
  await page.addScriptTag({ content: 'window.require=name=>window.nativeSeeds[name];' })
  await page.addScriptTag({ content: app.outputFiles[0].text })
  t.after(() => assert.deepEqual(errors, [], 'the panes throw nothing'))
  return page
}

test('a 120×40 grid shrinks, scrolls to the last cell if needed, grows back and resets in write order', async (t) => {
  const page = await paneBrowser(t)
  if (!page) return
  await page.evaluate(async () => {
    await window.inspectTerms()
    window.__initialGrid = { cols: 120, rows: 40 }
    window.mountPane()
  })
  await page.waitForFunction(() => window.__terms[0]?.options.fontSize < 12)
  assert.deepEqual(await page.evaluate(() => [window.__terms[0].cols, window.__terms[0].rows]), [120, 40])
  const reachable = await page.locator('.cs-screen').evaluate((box) => {
    const screen = box.querySelector('.xterm-screen')
    box.scrollLeft = box.scrollWidth
    box.scrollTop = box.scrollHeight
    const area = box.getBoundingClientRect()
    const grid = screen.getBoundingClientRect()
    return grid.right <= area.left + box.clientWidth + 1 && grid.bottom <= area.top + box.clientHeight + 1
  })
  assert.equal(reachable, true)

  await page.locator('#root').evaluate((root) => { root.style.width = '1500px'; root.style.height = '1000px' })
  await page.waitForFunction(() => window.__terms[0].options.fontSize === 12)
  await page.evaluate(() => {
    const stream = window.__streams[0]
    stream.emit('data', 'discard this old paint')
    stream.emit('reset', { cols: 95, rows: 30 })
    stream.emit('data', '\x1b[3;5Hnew paint')
  })
  await page.waitForFunction(() => window.__terms[0].buffer.active.getLine(2)?.translateToString(true) === '    new paint')
  assert.deepEqual(await page.evaluate(() => [window.__terms[0].cols, window.__terms[0].rows]), [95, 30])
  assert.equal(await page.evaluate(() => window.__terms[0].buffer.active.getLine(0).translateToString(true)), '')
})

test('reverse take replies send the next key to the latest pane and release the stale session', async (t) => {
  const page = await paneBrowser(t)
  if (!page) return
  await page.evaluate(() => {
    window.__pending = {}
    window.__takeAnswer = ({ bot }) => new Promise(resolve => {
      window.__pending[bot] = session => resolve(Response.json({ session }))
    })
    window.mountTwoPanes()
  })
  const screens = page.locator('.cs-screen')
  await page.waitForFunction(() => document.querySelectorAll('.cs-screen[aria-label="View only · click to type"]').length === 2)
  await screens.first().click()
  await screens.last().evaluate(node => node.click())
  await page.evaluate(() => window.__pending['b-bbbbbbbbbb']('latest'))
  await page.locator('.cs-screen[data-code-mode=typing]').waitFor()
  await page.evaluate(() => window.__pending['b-aaaaaaaaaa']('stale'))
  await page.waitForFunction(() => window.__calls.some(call => call.url.endsWith('/release') && call.body.session === 'stale'))
  await page.keyboard.press('x')
  await page.waitForFunction(() => window.__calls.some(call => call.url.endsWith('/input')))
  const recorded = await calls(page)
  const attempts = recorded.filter(call => call.url.endsWith('/take'))
  assert.notEqual(attempts[0].body.viewer, attempts[1].body.viewer)
  const viewers = await page.evaluate(() => window.__streams.map(stream => new URLSearchParams(stream.url.split('?')[1]).get('viewer')))
  assert.deepEqual(attempts.map(call => call.body.viewer), viewers)
  assert.deepEqual(recorded.filter(call => call.url.endsWith('/input')).map(call => [call.body.session, Buffer.from(call.body.data, 'base64').toString()]), [['latest', 'x']])
})

test('a stream error cancels a pending take and reopening requires the pane handshake', async (t) => {
  const page = await paneBrowser(t)
  if (!page) return
  await page.evaluate(async () => {
    await window.inspectTerms()
    window.__takeAnswer = () => new Promise(resolve => { window.__finishTake = () => resolve(Response.json({ session: 'lost' })) })
    window.mountPane()
  })
  const screen = page.locator('.cs-screen')
  await page.getByLabel('View only · click to type', { exact: true }).click()
  await page.evaluate(() => {
    window.__streams[0].onerror()
    window.__finishTake()
  })
  await page.waitForFunction(() => window.__calls.some(call => call.url.endsWith('/release') && call.body.session === 'lost'))
  assert.equal(await screen.getAttribute('aria-label'), 'The terminal could not be reached')
  // The click itself focuses xterm's own textarea; what matters is that the late take left
  // input off, so a key typed now reaches no session.
  assert.equal(await page.evaluate(() => window.__terms[0].options.disableStdin), true)
  await page.keyboard.type('x')
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal((await calls(page)).filter(call => call.url.endsWith('/input')).length, 0)
  await screen.click()
  assert.equal((await calls(page)).filter(call => call.url.endsWith('/take')).length, 1)

  await page.evaluate(() => { window.__manualPane = true })
  await page.getByRole('button', { name: 'Reconnect' }).click()
  await page.waitForFunction(() => window.__streams.length === 2)
  await screen.click()
  assert.equal((await calls(page)).filter(call => call.url.endsWith('/take')).length, 1)
  await page.evaluate(() => window.__streams[1].emit('pane', {}))
  await page.getByLabel('View only · click to type', { exact: true }).waitFor()
})

test('the seat face toggles beside panes, prunes a gone worker and clears the selection on Back', async (t) => {
  const page = await paneBrowser(t)
  if (!page) return
  const tree = structuredClone(LIVE_TREE)
  const [bot] = tree.projects[0].bots
  bot.workers = ['Reviewer', 'Builder', 'Tester', 'Runner'].map((role, index) => ({
    terminal: `t${index + 2}`, role, status: 'idle', branch: 'refs/heads/feature',
  }))
  await page.locator('#root').evaluate((root) => { root.style.width = '1400px'; root.style.height = '900px' })
  await page.evaluate(value => window.mountSeatFixture(value), tree)
  await page.locator('[data-face=terminal]').click()
  const terminal = page.locator('[data-seat-face=terminal]')
  const pane = terminal.locator('.cs-pane')
  const row = name => terminal.locator('.cs-row', { hasText: name })
  const beside = name => row(name).click({ modifiers: ['Control'] })
  await page.waitForFunction(() => window.__streams.length === 1)
  for (const name of ['Reviewer', 'Builder', 'Tester']) await beside(name)
  await page.waitForFunction(() => window.__streams.length === 4)
  assert.equal(await terminal.locator('.cs-row[aria-current=true]').count(), 4)
  assert.equal(await pane.count(), 4)
  assert.equal(await pane.nth(0).evaluate(el => el.offsetTop), await pane.nth(1).evaluate(el => el.offsetTop))
  assert.ok(await pane.nth(2).evaluate(el => el.offsetTop) > await pane.nth(0).evaluate(el => el.offsetTop))
  await beside('Runner')
  const refusal = terminal.locator('.cs-pane-head .cs-paste-note[data-wrap]')
  assert.match(await refusal.textContent(), /Atlas, Atlas · Reviewer, Atlas · Builder, Atlas · Tester/)
  assert.equal(await refusal.evaluate(el => getComputedStyle(el).whiteSpace), 'normal')
  assert.equal(await page.evaluate(() => window.__streams.length), 4)
  await beside('Atlas')
  await terminal.locator('.cs-panes[data-count="3"]').waitFor()
  assert.equal(await refusal.count(), 0)
  assert.equal(await row('Atlas').getAttribute('aria-current'), null)

  await row('Reviewer').click()
  await terminal.locator('.cs-panes[data-count="1"]').waitFor()
  await row('Runner').focus()
  await page.keyboard.press('Control+Enter')
  await terminal.locator('.cs-panes[data-count="2"]').waitFor()
  assert.equal(await row('Runner').getAttribute('aria-current'), 'true')
  await page.evaluate(async () => {
    const workers = window.__tree.projects[0].bots[0].workers
    window.__tree.projects[0].bots[0].workers = workers.filter(worker => worker.role !== 'Runner')
    await window.refreshCodeTree()
  })
  await terminal.locator('.cs-panes[data-count="1"]').waitFor()
  assert.equal(await row('Runner').count(), 0)
  await beside('Atlas')
  await terminal.locator('.cs-panes[data-count="2"]').waitFor()
  await terminal.getByRole('button', { name: 'Back to chat' }).click()
  await page.locator('[data-seat-face=chat]').waitFor()
  assert.deepEqual(await page.evaluate(() => {
    const state = window.codeSnapshot()
    return [state.selected, state.beside, state.refused]
  }), [null, [], null])
})

test('Open Herdr can be reached by Tab and activated once by Enter and Space without selecting the row', async (t) => {
  const page = await paneBrowser(t)
  if (!page) return
  await page.evaluate(tree => window.mountBarFixture({ tree }), barTree())
  await page.locator('[data-face=code]').click()
  const row = page.locator('.cs-row').filter({ hasText: 'Builder' })
  await row.focus()
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Herdr')
  assert.deepEqual(await page.evaluate(() => window.__herdrOpens), [])
  for (const [index, key] of ['Enter', 'Space'].entries()) {
    await page.keyboard.press(key)
    await page.waitForFunction(count => window.__herdrOpens.length === count, index + 1)
    await page.locator('button.cs-btn:focus').waitFor({ state: 'attached' })
  }
  assert.deepEqual(await page.evaluate(() => window.__herdrOpens), [{ botId: BUILDER }, { botId: BUILDER }])
  assert.deepEqual(await page.evaluate(() => [window.codeSnapshot().barSelected, window.__streams.length]), [null, 0])
})
