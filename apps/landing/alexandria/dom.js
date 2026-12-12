import { safeHref } from './catalogs.js?v=20d998c0'

export const byId = id => document.getElementById(id)
export const number = (value, digits = 1, minimumFractionDigits = 0) => Number.isFinite(value)
  ? value.toLocaleString('en-US', { minimumFractionDigits, maximumFractionDigits: digits })
  : '—'
export const usd = (value, digits = 2) => Number.isFinite(value)
  ? value.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits })
  : '—'
export function node(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined) element.textContent = text
  return element
}

export function link(text, url) {
  const href = safeHref(url)
  if (!href) return node('span', '', text)
  const anchor = node('a', '', text)
  anchor.href = href
  anchor.rel = 'noopener noreferrer'
  return anchor
}

export function badge(text, tone = '') {
  return node('span', `badge ${tone}`, text)
}

export function definition(label, value, note) {
  const pair = node('div')
  const content = node('dd')
  const amount = node('span', 'amount')
  amount.append(value)
  content.append(amount)
  if (note) content.append(node('small', 'metric-note', note))
  pair.append(node('dt', '', label), content)
  return pair
}

export function metricList(className, values) {
  const list = node('dl', className)
  list.append(...values.map(values => definition(...values)))
  return list
}

export function labeledParagraph(label, content) {
  const paragraph = node('p')
  paragraph.append(node('strong', '', label), ' ', content)
  return paragraph
}

export function choiceButton(text, value) {
  const button = node('button', '', text)
  button.type = 'button'
  button.value = value
  return button
}

export function cell(primary, secondary, numeric = false) {
  const result = node('td', numeric ? 'number' : '', primary)
  if (secondary) result.append(node('small', '', secondary))
  return result
}

export function formatUtcStamp(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return ''
  const iso = new Date(ms).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

export function formatRelativeAge(raw, nowMs = Date.now()) {
  if (typeof raw !== 'string' || !raw.includes('T')) return ''
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000))
  if (diffSec < 60) return 'just now'
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

export function formatLiveMetricsBadge({ source = 'bundled', timestampUtc = null, nowMs = Date.now() } = {}) {
  const stamp = formatUtcStamp(timestampUtc)
  if (source === 'live') {
    const age = formatRelativeAge(timestampUtc, nowMs)
    return {
      isLive: true,
      label: stamp ? `Live · Updated ${stamp}${age ? ` (${age})` : ''}` : 'Live · Public Metrics DB',
      title: timestampUtc ? `${timestampUtc} · Live Public Metrics DB` : 'Live Public Metrics DB',
    }
  }
  return {
    isLive: false,
    label: stamp ? `Bundled snapshot · ${stamp}` : 'Bundled snapshot',
    title: 'Bundled snapshot · updates automatically when live Metrics DB is reachable',
  }
}

export function renderLiveMetricsBadge(host, info = {}) {
  if (!host) return null
  const formatted = formatLiveMetricsBadge(info)
  const pill = node('span', `metrics-pill ${formatted.isLive ? 'is-live' : 'is-bundled'}`)
  pill.dataset.metricsSource = formatted.isLive ? 'live' : 'bundled'
  pill.title = formatted.title
  const dot = node('span', 'metrics-dot')
  dot.setAttribute('aria-hidden', 'true')
  pill.append(dot, document.createTextNode(formatted.label))
  host.replaceChildren(pill)
  return formatted
}
