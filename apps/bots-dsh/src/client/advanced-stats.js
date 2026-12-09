import { createElement as h } from 'react'
import { t } from './i18n.js'
import { elapsedLabel, formatTokens } from './text.js'
import { ClockIcon, MessageIcon, StepsIcon } from './icons.js'

// --- Advanced mode's run stats in the composer dock ----------------------------------------
// DSH's own activity and usage pills spell everything out ("14 turns, 41 steps · 52 tok/s"),
// which an ellipsis cuts in a Bot's dock, worst of all in Portuguese. An Advanced Bot gets one
// quiet pill in their place: numbers with small glyphs, every figure spelled out in the tooltip
// and the accessible name. Only what the client already holds is shown: DSH's sessionStats,
// tokenUsage and contextPressure projections. No projection carries a cost, so none is shown.
// The context share stays with DSH's own context meter beside the pill; the tooltip repeats it.

// What DSH's dock folds when the sessionStats projection is not served: one step per assistant
// node, a turn per distinct turn number, model and tool wall time.
export function foldNodes(nodes) {
  if (!Array.isArray(nodes)) return undefined
  const turns = new Set()
  let steps = 0
  let llmMs = 0
  let toolMs = 0
  for (const node of nodes) {
    if (node?.kind === 'tool-result') {
      if (Number.isFinite(node.callTime) && Number.isFinite(node.time)) toolMs += Math.max(0, node.time - node.callTime)
      continue
    }
    if (node?.kind !== 'assistant') continue
    turns.add(node.turn)
    steps += 1
    const timing = node.timing
    if (Number.isFinite(timing?.stepStartTime) && Number.isFinite(timing?.completedTime)) llmMs += Math.max(0, timing.completedTime - timing.stepStartTime)
  }
  return { turns: turns.size, steps, llmMs, toolMs }
}

const measured = value => (Number.isFinite(value) && value > 0 ? value : 0)

// The pill's short segments and the tooltip's full lines, from the three projections.
export function advancedStatsOf({ stats, usage, pressure } = {}) {
  const segments = []
  const lines = []
  const turns = measured(stats?.turns)
  const steps = measured(stats?.steps)
  if (turns > 0) {
    segments.push({ key: 'turns', text: String(turns) })
    lines.push(turns === 1 ? t('1 turn') : t('{count} turns', { count: turns }))
  }
  if (steps > 0) {
    segments.push({ key: 'steps', text: String(steps) })
    lines.push(steps === 1 ? t('1 step') : t('{count} steps', { count: steps }))
  }
  const llmMs = measured(stats?.llmMs)
  const toolMs = measured(stats?.toolMs)
  if (llmMs + toolMs >= 1000) {
    segments.push({ key: 'time', text: elapsedLabel(llmMs + toolMs) })
    lines.push(t('Model time {model} · Tool time {tools}', { model: elapsedLabel(llmMs), tools: elapsedLabel(toolMs) }))
  }
  const decodeMs = measured(stats?.decodeMs)
  const decodeTokens = measured(stats?.decodeTokens)
  if (decodeMs > 0 && decodeTokens > 0) {
    const speed = decodeTokens / (decodeMs / 1000)
    lines.push(t('{speed} tok/s', { speed: speed >= 10 ? Math.round(speed) : Math.round(speed * 10) / 10 }))
  }
  const input = measured(usage?.uncachedInputTokens) + measured(usage?.cacheReadTokens) + measured(usage?.cacheWriteTokens)
  const output = measured(usage?.outputTokens)
  if (input + output > 0) {
    segments.push({ key: 'tokens', text: t('{tokens} tok', { tokens: formatTokens(input + output) }) })
    lines.push(t('{total} tokens: {input} in ({cached} from cache), {output} out', {
      total: formatTokens(input + output), input: formatTokens(input), cached: formatTokens(measured(usage?.cacheReadTokens)), output: formatTokens(output),
    }))
  }
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens
  if (Number.isFinite(used) && measured(pressure?.contextWindow) > 0) {
    lines.push(t('{used} of {total} tokens of context in use', { used: formatTokens(used), total: formatTokens(pressure.contextWindow) }))
  }
  return { segments, lines }
}

const GLYPHS = { turns: MessageIcon, steps: StepsIcon, time: ClockIcon }

// A dock entry (conversation.composer.dock): the slot hands it the Session's projection and
// chat hooks, the Bot face its roster. Hooks run before any return, in the same order.
export function AdvancedStats({ sessionId, useRoster, useProjection, useChat }) {
  const advanced = useRoster(value => value.byId?.[sessionId]?.advanced === true)
  const projected = useProjection?.('sessionStats')
  const usage = useProjection?.('tokenUsage')
  const pressure = useProjection?.('contextPressure')
  const nodes = useChat?.(state => state?.legacy?.nodes)
  if (!advanced) return null
  const { segments, lines } = advancedStatsOf({ stats: projected ?? foldNodes(nodes), usage, pressure })
  if (segments.length === 0) return null
  return h('span', {
    className: 'bt-stats', 'data-bt-stats': '', role: 'img', tabIndex: 0,
    'aria-label': lines.join(', '), title: lines.join('\n'),
  }, segments.map(segment => h('span', { key: segment.key, className: 'bt-stat', 'data-stat': segment.key, 'aria-hidden': true },
    GLYPHS[segment.key] ? h(GLYPHS[segment.key]) : null, segment.text)))
}
