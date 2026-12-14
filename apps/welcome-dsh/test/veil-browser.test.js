import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { bootInjections } from '@deepseek-ai/dsh-client-modules'
import { renderIndexInjections } from '@deepseek-ai/dsh-host-webserver'
import { chromium } from 'playwright-core'

const origin = 'http://dsh.test'
const modules = '@deepseek-ai/dsh-client-modules'
const welcome = '@automagik/welcome-dsh'
const renderer = '@deepseek-ai/dsh-client-ui-renderer'
const frontend = join(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-web-frontend/package.json'))), 'dist')
const frontendHtml = readFileSync(join(frontend, 'index.html'), 'utf8')
const react = '@deepseek-ai/dsh-client-ui-react'
const reactDir = dirname(fileURLToPath(import.meta.resolve(`${react}/client`)))
const reactClient = readdirSync(reactDir).filter(file => /^client.*\.js$/.test(file))
  .map(file => readFileSync(join(reactDir, file), 'utf8')).join('\n;\n')
const modulesClient = readFileSync(fileURLToPath(import.meta.resolve(`${modules}/client`)), 'utf8')
const welcomeClient = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// Use DSH's real boot and loader. This renderer exposes the workspace immediately and
// lets the test release the services and first Session separately. The modal is the
// real companion step registered by the shipped bundle.
function fixtureRenderer(require) {
  const { createElement } = require('react')
  const { createRoot } = require('react-dom/client')
  return { apply(ctx) {
    const steps = new Map()
    window.provideWelcomeServices = () => {
      ctx.reflect.provide('slots', {
        inject: (name, register) => name === 'settings.onboarding' ? register() : () => {},
        register: ({ id }, Component) => { steps.set(id, Component); return () => steps.delete(id) },
      })
      ctx.reflect.provide('locale', { register: () => () => {}, bind: () => key => key })
    }
    ctx.reflect.provide('uiRenderer', { mount(container) {
      container.innerHTML = '<main id="workspace">DSH workspace<div id="onboarding"></div></main>'
      const root = createRoot(container.querySelector('#onboarding'))
      window.openWelcomeStep = id => {
        root.render(createElement(steps.get(id), { stepId: id, complete: () => { window.stepCompleted = true } }))
      }
      return () => root.unmount()
    } })
  } }
}

const bootstrapUrl = '/bootstrap.js'
const pluginsUrl = '/onboarding-plugins.js'
const html = renderIndexInjections(frontendHtml, bootInjections({
  rev: 'fixture',
  entries: [modules, react, welcome, renderer].map(id => ({ id, immediately: id === react, rev: 'fixture', url: `/plugin/${id}.js` })),
  batches: [
    { phase: 'bootstrap', url: bootstrapUrl, rev: 'fixture', entries: [modules] },
    { phase: 'application', url: pluginsUrl, rev: 'fixture', entries: [react, welcome, renderer] },
  ],
}))

const explicitChrome = process.env.CHROME ?? process.env.CHROME_BIN
const executablePath = explicitChrome ?? ['/usr/bin/google-chrome', '/usr/bin/chromium', chromium.executablePath()].find(existsSync)

// Starting Chrome is not what the test below times. A job's first Chrome start can take most
// of that test's 20 s on a hosted CI runner, and the 4 s page limit never covers the launch.
// So Chrome starts here, under its own limit, and opens its first page (the first renderer)
// here too: the test's 20 s and its 4 s steps then time the page alone.
const START_MS = 60_000
let browser
let startedIn
before(async () => {
  if (!executablePath || !existsSync(executablePath)) return
  const from = performance.now()
  browser = await chromium.launch({ executablePath, headless: true, timeout: START_MS })
  await (await browser.newPage()).close()
  startedIn = Math.round(performance.now() - from)
}, { timeout: START_MS + 30_000 })
after(() => browser?.close())

test('the first workspace frames are veiled until onboarding, and an onboarded reload has no veil', { timeout: 20_000 }, async t => {
  if (!executablePath && !process.env.CI) return t.skip('Set CHROME to a Chromium executable')
  assert.ok(executablePath && existsSync(executablePath), 'Chromium must be available')
  t.diagnostic(`Chrome started in ${startedIn} ms, before this test's 20 s`)
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(() => assert.deepEqual(errors, []))

  let onboarded = false
  let holdState = null
  await page.route(`${origin}/**`, async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
    if (path === bootstrapUrl) return route.fulfill({ contentType: 'text/javascript', body: modulesClient })
    if (path === pluginsUrl) return route.fulfill({ contentType: 'text/javascript', body: `${reactClient}\n${welcomeClient}\nwindow.__ModuleLoader__.load({id: ${JSON.stringify(renderer)}, factory: ${fixtureRenderer}})` })
    if (path === '/api/omni-ai') {
      const { endpoint } = route.request().postDataJSON()
      if (endpoint === 'state') await holdState
      return route.fulfill({ json: { ok: true, value: endpoint === 'state' ? { companionDone: onboarded, teamDone: onboarded } : null } })
    }
    if (path.startsWith('/assets/')) return route.fulfill({ path: join(frontend, path) })
    return route.fulfill({ status: 404 })
  })
  await page.addInitScript(() => {
    const sight = window.sight = { covered: 0, exposed: 0, veils: 0, firstWorkspaceFrame: null }
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches('.oai-veil')) sight.veils++
      }
    }).observe(document, { childList: true, subtree: true })
    function sample() {
      if (document.querySelector('[aria-modal="true"]')) return
      if (document.getElementById('workspace')) {
        sight.firstWorkspaceFrame ??= performance.now()
        const veil = document.querySelector('.oai-veil')
        const style = veil && getComputedStyle(veil)
        const box = veil?.getBoundingClientRect()
        const allCorners = [[1, 1], [innerWidth - 1, 1], [1, innerHeight - 1], [innerWidth - 1, innerHeight - 1]]
        if (style?.opacity === '1' && style.backgroundColor.startsWith('rgb(')
          && box.left === 0 && box.top === 0 && box.right === innerWidth && box.bottom === innerHeight
          && allCorners.every(([x, y]) => document.elementFromPoint(x, y) === veil)) sight.covered++
        else sight.exposed++
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })

  await page.goto(origin)
  await page.locator('#workspace').waitFor()
  await page.waitForFunction(() => window.sight.firstWorkspaceFrame !== null
    && performance.now() - window.sight.firstWorkspaceFrame >= 1000)
  assert.equal(await page.evaluate(() => window.sight.exposed), 0, 'no workspace frame before slots and locale')
  assert.equal(await page.locator('[aria-modal="true"]').count(), 0)
  await page.evaluate(() => window.provideWelcomeServices())
  await page.evaluate(() => window.openWelcomeStep('omni-companion'))
  await page.locator('[aria-modal="true"]').waitFor()
  await page.locator('.oai-veil').waitFor({ state: 'detached' })
  assert.equal(await page.evaluate(() => window.sight.exposed), 0, 'no workspace frame during the Session handoff')

  onboarded = true
  await page.evaluate(() => window.openWelcomeStep('omni-team'))
  await page.waitForFunction(() => window.stepCompleted)
  const state = Promise.withResolvers()
  holdState = state.promise
  try {
    await page.reload()
    await page.waitForFunction(() => window.sight.covered + window.sight.exposed >= 3)
    assert.equal(await page.evaluate(() => window.sight.veils), 0, 'reload skips the veil before the host answers')
  } finally { state.resolve() }
})
