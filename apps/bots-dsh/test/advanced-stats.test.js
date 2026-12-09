import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/advanced-stats.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false, external: ['react'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, URL, URLSearchParams, setTimeout, clearTimeout,
  require: (name) => {
    if (name !== 'react') throw new Error(`no platform module ${name}`)
    return { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }) }
  },
})
const exported = module.exports
// The bundle runs in its own realm: its arrays and objects are compared as plain JSON.
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const { AdvancedStats } = exported
const advancedStatsOf = input => plain(exported.advancedStatsOf(input))
const foldNodes = nodes => plain(exported.foldNodes(nodes))

const hook = value => select => select(value)
const projections = values => name => values[name]
const advanced = { byId: { s: { id: 'bot', advanced: true } } }
const textOf = node => (node === null || node === undefined ? '' : typeof node !== 'object' ? String(node) : (node.children ?? []).map(textOf).join(''))

const STATS = { turns: 14, steps: 41, llmMs: 150_000, toolMs: 12_000, decodeMs: 4_000, decodeTokens: 208 }
const USAGE = { uncachedInputTokens: 12_000, cacheReadTokens: 38_000, cacheWriteTokens: 0, outputTokens: 2_100 }
const PRESSURE = { projectedTokens: 40_000, contextWindow: 128_000 }

test('the pill keeps numbers short and the tooltip spells every figure out', () => {
  const { segments, lines } = advancedStatsOf({ stats: STATS, usage: USAGE, pressure: PRESSURE })
  assert.deepEqual(segments.map(segment => [segment.key, segment.text]), [['turns', '14'], ['steps', '41'], ['time', '2m 42s'], ['tokens', '52.1K tok']])
  assert.deepEqual(lines, [
    '14 turns', '41 steps', 'Model time 2m 30s · Tool time 12s', '52 tok/s',
    '52.1K tokens: 50.0K in (38.0K from cache), 2.1K out', '40.0K of 128.0K tokens of context in use',
  ])
})

test('figures the client does not have yet are left out, never shown as zero', () => {
  assert.deepEqual(advancedStatsOf({}), { segments: [], lines: [] })
  const { segments, lines } = advancedStatsOf({ stats: { turns: 1, steps: 1, llmMs: 400 } })
  assert.deepEqual(segments.map(segment => segment.key), ['turns', 'steps'], 'under a second of work shows no clock')
  assert.deepEqual(lines, ['1 turn', '1 step'])
  assert.deepEqual(advancedStatsOf({ usage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }).segments, [])
  assert.deepEqual(advancedStatsOf({ pressure: { pressureTokens: 10 } }).lines, [], 'no context line without a window')
})

test('without the sessionStats projection the pill folds the chat nodes as DSH does', () => {
  const nodes = [
    { kind: 'assistant', turn: 1, timing: { stepStartTime: 0, completedTime: 2_000 } },
    { kind: 'tool-result', callTime: 2_000, time: 3_000 },
    { kind: 'assistant', turn: 1 },
    { kind: 'assistant', turn: 2 },
    { kind: 'user', turn: 2 },
  ]
  assert.deepEqual(foldNodes(nodes), { turns: 2, steps: 3, llmMs: 2_000, toolMs: 1_000 })
  assert.equal(foldNodes(undefined), undefined)
  const node = AdvancedStats({ sessionId: 's', useRoster: hook(advanced), useProjection: projections({}), useChat: hook({ legacy: { nodes } }) })
  assert.equal(node.props.title, '2 turns\n3 steps\nModel time 2s · Tool time 1s')
})

test('an Advanced Bot shows one labelled pill; any other chat shows none', () => {
  const props = { sessionId: 's', useProjection: projections({ sessionStats: STATS, tokenUsage: USAGE, contextPressure: PRESSURE }), useChat: hook({ legacy: { nodes: [] } }) }
  const node = AdvancedStats({ ...props, useRoster: hook(advanced) })
  assert.equal(node.props.className, 'bt-stats')
  assert.equal(node.props.role, 'img')
  assert.equal(node.props.tabIndex, 0, 'keyboard users reach the tooltip too')
  assert.match(node.props['aria-label'], /^14 turns, 41 steps, /)
  assert.equal(node.props.title.split('\n').length, 6)
  assert.equal(textOf(node), '14412m 42s52.1K tok', 'no words beside the numbers but the token unit')
  assert.ok(node.children.every(child => child.props['aria-hidden'] === true), 'the label speaks for the segments')
  assert.equal(AdvancedStats({ ...props, useRoster: hook({ byId: { s: { id: 'bot' } } }) }), null)
  assert.equal(AdvancedStats({ ...props, useRoster: hook({ byId: {} }) }), null, 'a group or plain chat keeps no stats pill')
  assert.equal(AdvancedStats({ ...props, useProjection: projections({}), useRoster: hook(advanced) }), null, 'nothing counted yet, nothing shown')
})

test('the Advanced dock styles follow the team tokens and fold on a phone', () => {
  const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.match(css, /\.bt-stats\{[^}]*color:var\(--bt-ink-2\)/)
  assert.match(css, /\.bt-stats:hover,\.bt-stats:focus-visible\{background:var\(--bt-hover\);color:var\(--bt-ink\)\}/)
  assert.match(css, /@media \(max-width:520px\)\{[^\n]*\.bt-stat\[data-stat="time"\],\.bt-stat\[data-stat="tokens"\]\{display:none\}/)
  assert.doesNotMatch(css, /bt-native-tool-word/)
})
