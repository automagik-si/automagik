// Settings › Usage end to end with fake ACP turns (#2229): synthetic Session logs go through
// the usage host into the page, rendered by the React DSH ships. Claude Code (per prompt)
// shows its tokens; Codex (numbers that may be session totals) shows its turns and its tokens
// as not reported, never as zero.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { compact } from '../src/client/usage-data.js'
import { CLAUDE, CODEX, HOUR, acpTokens, claudeLog, codexLog, header, record, settled, stepStart, turnStart, usageHost } from './support/acp-usage.js'

const CLAUDE_TOTAL = CLAUDE.input + CLAUDE.cacheRead + CLAUDE.cacheWrite + CLAUDE.output

const plugin = dirname(dirname(fileURLToPath(import.meta.url)))
const harness = process.env.DSH_HARNESS
const require = createRequire(join(harness, 'package.json'))
const { JSDOM } = require('jsdom')
// DSH ships React as module-loader seeds (see model-dock-render.test.js): only the seed prefix runs.
const assets = join(harness, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/assets')
const frontend = readFileSync(join(assets, readdirSync(assets).find(name => /^index-.*\.js$/.test(name))), 'utf8')
const seed = /function (\w+)\(\)\{return\{react:[\s\S]*?\}\}/.exec(frontend)
assert.ok(seed, 'the declared native harness supplies its React seed factory')
const seedsBuild = await build({ stdin: { contents: `${frontend.slice(0, seed.index + seed[0].length)}; globalThis.nativeSeeds = ${seed[1]}();`, resolveDir: assets }, bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent' })
const seedDom = new JSDOM('<!doctype html><html><body></body></html>')
const seedContext = { window: seedDom.window, document: seedDom.window.document, navigator: seedDom.window.navigator, MutationObserver: seedDom.window.MutationObserver, fetch: async () => { throw new Error('seed bootstrap must not fetch') }, console, setTimeout, clearTimeout, performance, TextEncoder, TextDecoder }
runInNewContext(seedsBuild.outputFiles[0].text, seedContext)
const nativeRequire = name => seedContext.nativeSeeds[name] ?? require(name)
const React = nativeRequire('react')
const { createRoot } = nativeRequire('react-dom/client')
const { flushSync } = nativeRequire('react-dom')

const { outputFiles } = await build({
  stdin: { contents: "export { UsagePage } from './usage-page.js'", resolveDir: join(plugin, 'src/client') },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const tick = () => new Promise(resolve => setTimeout(resolve, 10))

async function renderUsage(t, view, focusId, { usage = async () => view, ready = '.bt-us-stats', schedulePoll } = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  // Reduced motion: the totals show their value at once, never mid-tween on a busy machine.
  dom.window.matchMedia = query => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  const globals = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'MutationObserver']
  const saved = globals.map(key => Object.getOwnPropertyDescriptor(globalThis, key))
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] })
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, require: nativeRequire,
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    // Each frame lands a second later, so the totals ease to their final value in one frame.
    requestAnimationFrame: fn => setTimeout(() => fn(performance.now() + 1000), 0), cancelAnimationFrame: clearTimeout,
    console, setTimeout: schedulePoll ?? setTimeout, clearTimeout, Promise, Map, Set, Intl, performance,
  })
  const roster = { ready: true, byId: { w: { id: 'w', name: 'Writer' }, c: { id: 'c', name: 'Coder' } } }
  const actions = { usage, openSettings: () => {} }
  const root = createRoot(dom.window.document.getElementById('root'))
  flushSync(() => root.render(React.createElement(module.exports.UsagePage, { roster, actions, focusId })))
  t.after(() => {
    flushSync(() => root.unmount())
    dom.window.close()
    globals.forEach((key, index) => saved[index] ? Object.defineProperty(globalThis, key, saved[index]) : delete globalThis[key])
  })
  await waitForUsage(dom.window.document, ready)
  await tick()
  return dom.window.document
}

async function waitForUsage(document, selector) {
  for (let tries = 0; !document.querySelector(selector); tries += 1) {
    assert.ok(tries < 200, `the page never showed ${selector}`)
    await tick()
  }
}

async function hostView(t, logsAt = time => ({ 's-w': claudeLog(time), 's-c': codexLog(time) })) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-acp-page-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const time = Date.now() - HOUR
  const host = usageHost(home, logsAt(time))
  const view = await host.rt.usageView({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })
  host.close()
  assert.deepEqual(host.warnings, [])
  return view
}

const stat = (document, label) => [...document.querySelectorAll('.bt-us-stat')]
  .find(cell => cell.querySelector('.bt-us-stat-label')?.textContent === label)?.querySelector('.bt-us-stat-value')?.textContent
const listRows = (document, title) => {
  const card = [...document.querySelectorAll('.bt-us-card')].find(section => section.querySelector('h3')?.firstChild?.textContent === title)
  assert.ok(card, `the ${title} list is on the page`)
  return [...card.querySelectorAll('.bt-us-row')].map(row => [row.querySelector('.bt-us-row-name').textContent, row.querySelector('.bt-us-row-num').textContent])
}
const chartSeries = document => [...document.querySelectorAll('.bt-us-line[data-series] .bt-us-row-name, .bt-us-legend .bt-us-key')]
  .map(node => node.textContent)
const hints = document => [...document.querySelectorAll('.bt-us-accounting p')].map(hint => hint.textContent)
// Hovers each chart bar or each past day of the Activity map, as a pointer would (React's
// enter rides on mouseover), and returns what each tooltip's total line says.
async function hoverTips(document, targets, tipSelector) {
  const tips = []
  for (const target of document.querySelectorAll(targets)) {
    target.dispatchEvent(new document.defaultView.MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }))
    // A hover is a continuous event: React renders it on its next task, not inside dispatch.
    await new Promise(resolve => setTimeout(resolve, 0))
    tips.push(document.querySelector(`${tipSelector} .bt-us-tip-total`)?.textContent)
  }
  return tips
}
const barTips = document => hoverTips(document, '.bt-us-chart .bt-us-col', '.bt-us-chart')
// The Activity day inspector joins the date and the token line in one element (`<date> · <tokens>`).
async function dayTips(document) {
  const tips = await hoverTips(document, '.bt-us-heat-grid .bt-us-cell:not([data-future])', '.bt-us-heat')
  return tips.map(tip => {
    const sep = tip?.indexOf(' · ') ?? -1
    assert.ok(sep > 0, `expected "<date> · <tokens>" in Activity day inspector, got ${JSON.stringify(tip)}`)
    return tip.slice(sep + 3)
  })
}
const activity = document => document.querySelector('.bt-us-heat .bt-us-head-note').textContent
const share = document => document.querySelector('.bt-us-profile-share').textContent

test('the overview counts Claude Code\'s tokens and both agents\' attempts, and says Codex\'s tokens are not reported', async (t) => {
  const view = await hostView(t)
  const document = await renderUsage(t, view)
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, `${compact(CLAUDE_TOTAL)}tokens`)
  assert.equal(stat(document, 'Attempts'), String(CLAUDE.turns + CODEX.turns))
  assert.deepEqual(hints(document)[0], `${CODEX.turns} calls have no token counts; their tokens are not in these totals.`)
  assert.deepEqual(listRows(document, 'Models'), [['sonnet', `${compact(CLAUDE_TOTAL)}100%`], ['gpt-5', 'Not reported2 calls']])
  assert.deepEqual(listRows(document, 'Bots'), [['Writer', `${compact(CLAUDE_TOTAL)}100%`], ['Coder', 'Not reported2 calls']])
  // The chart draws Claude Code; Codex has no tokens to draw, so it is no series.
  const legend = chartSeries(document)
  assert.ok(!legend.includes('Coder'), `the chart draws no Codex series: ${legend}`)
  assert.equal(document.querySelectorAll('.bt-us-stack').length, 1, 'one bar holds the range\'s tokens')
  assert.deepEqual(legend, ['Writer'])
  // The bar and the day hold both agents: the hover counts Claude Code's tokens and says how
  // many attempts have none.
  const both = `${CLAUDE_TOTAL.toLocaleString()} tokens · ${CLAUDE.turns + CODEX.turns} calls · ${CODEX.turns} calls without token counts`
  assert.deepEqual((await barTips(document)).filter(tip => tip !== '0 tokens'), [both])
  assert.deepEqual((await dayTips(document)).filter(tip => tip !== '0 tokens'), [both])
  // By model, the chart draws Claude Code's model.
  const byModel = [...document.querySelectorAll('.bt-us-chart .bt-us-tabs button')].find(button => button.textContent === 'By model')
  flushSync(() => byModel.click())
  await tick()
  assert.deepEqual(chartSeries(document), ['sonnet'])
})

test('a Bot that ran only on Codex shows its attempts and its model, with its tokens not reported, never zero', async (t) => {
  const view = await hostView(t)
  const document = await renderUsage(t, view, 'owner:c')
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, 'Not reported')
  assert.equal(stat(document, 'Output'), 'Not reported')
  assert.equal(stat(document, 'Attempts'), String(CODEX.turns))
  assert.deepEqual(listRows(document, 'Models'), [['gpt-5', 'Not reported2 calls']])
  // Hovering the bar or the day its attempts ran says their tokens are not reported, never
  // "0 tokens"; a bar or a day with no attempts still reads 0.
  const notReported = `Tokens not reported · ${CODEX.turns} calls`
  assert.deepEqual((await barTips(document)).filter(tip => tip !== '0 tokens'), [notReported])
  assert.deepEqual((await dayTips(document)).filter(tip => tip !== '0 tokens'), [notReported])
  assert.equal(activity(document), 'Active on 1 day in the last year')
  // Its share of the range's tokens is not a 0%: it has no counted tokens to share.
  assert.equal(share(document), notReported)
})

test('a model that ran only on Codex shows its attempts with its tokens not reported, never a 0% share', async (t) => {
  const view = await hostView(t)
  const key = view.models.find(model => model.key.endsWith('/gpt-5'))?.key
  assert.ok(key, `the view names Codex's model: ${view.models.map(model => model.key)}`)
  const document = await renderUsage(t, view, `model:${key}`)
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, 'Not reported')
  assert.equal(stat(document, 'Attempts'), String(CODEX.turns))
  assert.equal(share(document), `Tokens not reported · ${CODEX.turns} calls`)
})

test('a Bot that ran on Claude Code shows its model and its tokens', async (t) => {
  const view = await hostView(t)
  const document = await renderUsage(t, view, 'owner:w')
  assert.match(share(document), /^100% of all usage /)
  assert.equal(stat(document, 'Output'), String(CLAUDE.output))
  assert.equal(stat(document, 'Attempts'), String(CLAUDE.turns))
  // Every attempt has its counts: no hint about attempts without them.
  assert.deepEqual(hints(document).filter(text => /token counts|not report/.test(text)), [])
  assert.deepEqual(listRows(document, 'Models'), [['sonnet', `${compact(CLAUDE_TOTAL)}100%`]])
})

test('one attempt whose tokens are not reported reads as 1 call', async (t) => {
  // Codex's first turn alone: its header, the turn and its record (an unknown-semantics prompt).
  const view = await hostView(t, time => ({ 's-c': codexLog(time).slice(0, 5) }))
  const document = await renderUsage(t, view, 'owner:c')
  assert.equal(stat(document, 'Attempts'), '1')
  assert.equal(share(document), 'Tokens not reported · 1 call')
  assert.deepEqual((await barTips(document)).filter(tip => tip !== '0 tokens'), ['Tokens not reported · 1 call'])
})

// One Claude Code turn that reported zero tokens (a prompt interrupted before its result: the
// adapter sends four zeros and their sum), with Codex's first turn, unreported, beside it.
const zeroLog = time => [
  header('acp-claude', 'sonnet'),
  turnStart(1), stepStart(1, 1), record('acp-claude', 'z', 1, 'per-prompt', acpTokens(0, 0, 0, 0), time), settled(1, 1, { time }),
]

test('a Claude Code turn that reported zero tokens still lists its Bot and model, and its day is active', async (t) => {
  const view = await hostView(t, time => ({ 's-w': zeroLog(time) }))
  const document = await renderUsage(t, view)
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, '0tokens')
  assert.equal(stat(document, 'Attempts'), '1')
  assert.deepEqual(listRows(document, 'Models'), [['sonnet', '00%']])
  assert.deepEqual(listRows(document, 'Bots'), [['Writer', '00%']])
  assert.equal(activity(document), 'Active on 1 day in the last year')
  assert.equal(document.querySelector('.bt-us-row').title, '0 tokens · 1 call')
  assert.deepEqual(hints(document).filter(text => /token counts/.test(text)), [])
})

test('a reported zero beside an unreported attempt shows the zero and how many attempts have no counts', async (t) => {
  const view = await hostView(t, time => ({ 's-w': zeroLog(time), 's-c': codexLog(time).slice(0, 5) }))
  const document = await renderUsage(t, view)
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, '0tokens')
  assert.equal(stat(document, 'Attempts'), '2')
  assert.deepEqual(hints(document)[0], '1 call has no token counts; its tokens are not in these totals.')
  // Both have one attempt and no counted tokens, so their order is a tie: compare them as a set.
  assert.deepEqual(listRows(document, 'Models').sort(), [['gpt-5', 'Not reported1 call'], ['sonnet', '00%']])
  const mixed = '0 tokens · 2 calls · 1 call without token counts'
  assert.deepEqual((await dayTips(document)).filter(tip => tip !== '0 tokens'), [mixed])
})

test('a turn whose model changed while it ran shows both models with their tokens, and one attempt', async (t) => {
  const view = await hostView(t, time => ({ 's-w': [
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1),
    record('acp-claude', 'm', 1, 'per-prompt', acpTokens(300, 400, 0, 0), time), settled(1, 1, { time }),
    stepStart(1, 2), header('acp-claude', 'opus'),
    record('acp-claude', 'm', 2, 'per-prompt', acpTokens(500, 600, 0, 0), time), settled(1, 2, { time }),
  ] }))
  const document = await renderUsage(t, view)
  assert.equal(stat(document, 'Attempts'), '1')
  assert.deepEqual(listRows(document, 'Models'), [['opus', '1.1K61%'], ['sonnet', '70039%']])
  const byModel = [...document.querySelectorAll('.bt-us-chart .bt-us-tabs button')].find(button => button.textContent === 'By model')
  flushSync(() => byModel.click())
  await tick()
  assert.deepEqual(chartSeries(document), ['opus', 'sonnet'])
})

test('a model whose counted tokens come from a turn that changed away from it shows them, beside its unreported attempt', async (t) => {
  const view = await hostView(t, time => ({ 's-w': [
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1),
    record('acp-claude', 'm', 1, 'per-prompt', acpTokens(3, 4, 0, 0), time), settled(1, 1, { time }),
    stepStart(1, 2), header('acp-claude', 'opus'),
    record('acp-claude', 'm', 2, 'per-prompt', acpTokens(5, 6, 0, 0), time), settled(1, 2, { time }),
    // A later Sonnet turn with no record: one attempt without counts.
    header('acp-claude', 'sonnet'), turnStart(2), stepStart(2, 3), settled(2, 3, { time }),
  ] }))
  const key = view.models.find(model => model.key.endsWith('/sonnet'))?.key
  const document = await renderUsage(t, view, `model:${key}`)
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, '7tokens')
  assert.equal(stat(document, 'Attempts'), '1')
  assert.deepEqual(hints(document)[0], '1 call has no token counts; its tokens are not in these totals.')
  assert.doesNotMatch(share(document), /not reported/)
  assert.deepEqual((await dayTips(document)).filter(tip => tip !== '0 tokens'), ['7 tokens · 2 calls · 1 call without token counts'])
})

test('a turn that ran an unreported prompt on one agent, then a counted one on another, lists both models', async (t) => {
  const view = await hostView(t, time => ({ 's-w': [
    header('acp-codex', 'gpt-5'), turnStart(1), stepStart(1, 1),
    record('acp-codex', 'z', 1, 'unknown', acpTokens(9000, 1, 0, 0), time), settled(1, 1, { time }),
    stepStart(1, 2), header('acp-claude', 'sonnet'),
    record('acp-claude', 'a', 1, 'per-prompt', acpTokens(6, 7, 0, 0), time), settled(1, 2, { time }),
  ] }))
  const document = await renderUsage(t, view)
  assert.equal(stat(document, 'Attempts'), '1')
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, '13tokens')
  assert.equal(hints(document)[0], '1 call has no token counts; its tokens are not in these totals.')
  assert.deepEqual(listRows(document, 'Models'), [['sonnet', '13100%'], ['gpt-5', 'Not reported1 call']])
})

test('a measured zero stays listed when a later prompt of its turn has no counts', async (t) => {
  const view = await hostView(t, time => ({ 's-w': [
    header('acp-claude', 'sonnet'), turnStart(1), stepStart(1, 1),
    record('acp-claude', 'a', 1, 'per-prompt', acpTokens(0, 0, 0, 0), time), settled(1, 1, { time }),
    stepStart(1, 2), header('acp-codex', 'gpt-5'),
    record('acp-codex', 'z', 1, 'unknown', acpTokens(9000, 1, 0, 0), time), settled(1, 2, { time }),
  ] }))
  const document = await renderUsage(t, view)
  assert.equal(stat(document, 'Attempts'), '1')
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, '0tokens')
  // The attempt (Codex's, unreported) ranks first; the zero Claude Code measured stays listed.
  assert.deepEqual(listRows(document, 'Models'), [['gpt-5', 'Not reported1 call'], ['sonnet', '00%']])
})

test('a prompt that reported nothing stays listed, under its own agent and model, beside a counted one', async (t) => {
  const view = await hostView(t, time => ({ 's-w': [
    header('acp-codex', 'gpt-5'), turnStart(1), stepStart(1, 1), record('acp-codex', 'c', 1, 'unknown', undefined, time), settled(1, 1, { time }),
    stepStart(1, 2), header('acp-claude', 'sonnet'),
    record('acp-claude', 'a', 1, 'per-prompt', acpTokens(6, 7, 0, 0), time), settled(1, 2, { time }),
  ] }))
  const document = await renderUsage(t, view)
  assert.equal(stat(document, 'Attempts'), '1')
  assert.equal(document.querySelector('.bt-us-stat-main .bt-us-stat-value').textContent, '13tokens')
  assert.equal(hints(document)[0], '1 call has no token counts; its tokens are not in these totals.')
  assert.deepEqual(listRows(document, 'Models'), [['sonnet', '13100%'], ['gpt-5', 'Not reported1 call']])
})

test('a turn with two prompts and no token counts says two calls in its hint and its hover, and one attempt', async (t) => {
  const view = await hostView(t, time => ({ 's-w': [
    header('acp-codex', 'small'), turnStart(1), stepStart(1, 1), record('acp-codex', 'c', 1, 'unknown', undefined, time), settled(1, 1, { time, tool: true }),
    stepStart(1, 2), header('acp-codex', 'large'), record('acp-codex', 'c', 2, 'unknown', undefined, time), settled(1, 2, { time }),
  ] }))
  const document = await renderUsage(t, view)
  assert.equal(stat(document, 'Attempts'), '1')
  assert.equal(hints(document)[0], '2 calls have no token counts; their tokens are not in these totals.')
  assert.deepEqual((await barTips(document)).filter(tip => tip !== '0 tokens'), ['Tokens not reported · 2 calls'])
})


// Component render fixtures exercise the client states without a host.
const renderView = {
  now: '2026-10-09 10',
  owners: [{ kind: 'bot', key: 'w', id: 'w', name: 'Writer' }],
  models: [{ key: 'test-model', name: 'Test model' }],
  kinds: ['chat'],
  rows: [['2026-10-09 09', 0, 0, 0, 6, 0, 0, 4, 1]],
}

for (const [scanning, heading] of [[false, 'No usage yet.'], [true, 'Reading your chats…']]) {
  test(`Usage renders its empty state with scanning=${scanning}`, async t => {
    const document = await renderUsage(t, { ...renderView, rows: [], scanning }, undefined, { ready: '.bt-us-empty' })
    assert.equal(document.querySelector('.bt-us-empty h2').textContent, heading)
    assert.equal(document.querySelector('.bt-us-empty p').textContent, 'Token usage shows up here after a model is called.')
  })
}

test('the populated page discloses scanning and reports unknown cache accounting below the stats', async t => {
  const document = await renderUsage(t, { ...renderView, scanning: true })
  assert.equal(document.querySelector('.bt-us-top .bt-us-note[role=status]').textContent, 'Still reading older chats; totals may grow.')
  assert.equal(stat(document, 'Cache reporting'), undefined)
  assert.ok(hints(document).includes('Cache reporting · Unknown'))
})

test('the initial Usage error shows the failure message', async t => {
  const document = await renderUsage(t, null, undefined, {
    usage: async () => { throw new Error('Usage read failed') },
    ready: '.bt-us-error[role=alert]',
  })
  assert.equal(document.querySelector('.bt-us-error strong').textContent, 'Usage read failed')
})

test('a failed Usage poll shows the stale warning above the retained chart', async t => {
  let poll
  let reads = 0
  const document = await renderUsage(t, null, undefined, {
    usage: async () => {
      if (reads++ === 0) return renderView
      throw new Error('Usage refresh failed')
    },
    schedulePoll(callback, delay) {
      if (delay === 20000) poll = callback
    },
  })
  assert.equal(typeof poll, 'function')
  await poll()
  await waitForUsage(document, '.bt-us-stale')
  const sheet = document.querySelector('.bt-us-sheet')
  assert.equal(sheet.firstElementChild.textContent, 'Usage refresh failed')
  assert.ok(sheet.firstElementChild.matches('.bt-us-stale[role=alert]'))
  assert.ok(sheet.querySelector('.bt-us-chart .bt-us-stack'))
  assert.equal(stat(document, 'Attempts'), '1')
})

for (const [calls, labels] of [[1, ['1', '0']], [3, ['3', '1', '0']]]) {
  test(`the Calls plot has integer axis labels for a peak of ${calls}`, async t => {
    const view = { ...renderView, rows: [['2026-10-09 09', 0, 0, 0, 0, 0, 0, 0, calls, calls]] }
    const document = await renderUsage(t, view, 'owner:w')
    assert.equal(document.querySelector('.bt-us-chart-title h2').textContent, 'Calls')
    assert.deepEqual([...document.querySelectorAll('.bt-us-plot[data-calls] .bt-us-yaxis span')].map(tick => tick.textContent), labels)
  })
}
