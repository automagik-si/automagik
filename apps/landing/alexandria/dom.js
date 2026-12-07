import { safeHref } from './catalogs.js?v=50a1f45e'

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
