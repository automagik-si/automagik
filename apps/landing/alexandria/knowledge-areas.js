import { badge, choiceButton, node, number } from './dom.js?v=820ac392'

export const KNOWLEDGE_AREAS_BADGE = 'Illustrative preview · Mocked evolution targets'

export const KNOWLEDGE_AREAS_DISCLOSURE =
  'Illustrative target scores showing how Alexandria evolves specialized open-weight disciplines against closed frontier models and publishes weights back to Hugging Face. Live 3/3 Alex-Bench composite receipts (52.97/100 for Qwen/Qwen4-35B-A3B) are published separately from Unfold Bench, Realism Mark v2.0, and Artificial Analysis.'

export const KNOWLEDGE_AREAS = Object.freeze([
  Object.freeze({
    id: 'code',
    name: 'Engineering & Code Craft',
    greek: 'Τέχνη',
    role: 'alex-code',
    license: 'Apache-2.0',
    base: 72.2,
    evolved: 86.4,
    frontier: 91.2,
    shortName: 'Code',
  }),
  Object.freeze({
    id: 'finops',
    name: 'Financial & Cloud Reasoning',
    greek: 'Οἰκονομία',
    role: 'alex-finops',
    license: 'Apache-2.0',
    base: 69.3,
    evolved: 88.9,
    frontier: 87.5,
    shortName: 'FinOps',
  }),
  Object.freeze({
    id: 'cx',
    name: 'Human Conversation & CX (EN / PT-BR)',
    greek: 'Ῥητορική',
    role: 'alex-cx',
    license: 'Apache-2.0',
    base: 72.3,
    evolved: 89.1,
    frontier: 90.4,
    shortName: 'CX',
  }),
  Object.freeze({
    id: 'vision',
    name: 'Visual Craft & 3D Geometry',
    greek: 'Γεωμετρία',
    role: 'alex-vision',
    license: 'Apache-2.0',
    base: 63.9,
    evolved: 82.3,
    frontier: 89.8,
    shortName: 'Vision',
  }),
  Object.freeze({
    id: 'memory',
    name: 'Memory & Personal Agency',
    greek: 'Μνήμη',
    role: 'alex',
    license: 'Apache-2.0',
    base: 69.6,
    evolved: 84.7,
    frontier: 90.1,
    shortName: 'Memory',
  }),
  Object.freeze({
    id: 'decide',
    name: 'Adversarial Audit & Decisions',
    greek: 'Κρίσις',
    role: 'alex-decide',
    license: 'Apache-2.0',
    base: 71.7,
    evolved: 85.6,
    frontier: 91.0,
    shortName: 'Audit',
  }),
  Object.freeze({
    id: 'ocr',
    name: 'Document & Manuscript OCR',
    greek: 'Γραμματική',
    role: 'alex-ocr',
    license: 'Apache-2.0',
    base: 81.9,
    evolved: 93.4,
    frontier: 92.1,
    shortName: 'OCR',
  }),
  Object.freeze({
    id: 'voice',
    name: 'Real-Time Voice & Perception',
    greek: 'Φωνή',
    role: 'alex-voice',
    license: 'Apache-2.0',
    base: 74.5,
    evolved: 87.2,
    frontier: 89.5,
    shortName: 'Voice',
  }),
])

export function disciplineStats(item) {
  const delta = +(item.evolved - item.base).toFixed(1)
  const pctOfFrontier = +(item.evolved / item.frontier * 100).toFixed(1)
  const surpasses = item.evolved > item.frontier
  return { delta, pctOfFrontier, surpasses }
}

export const KNOWLEDGE_AREAS_SUMMARY = Object.freeze((() => {
  const enriched = KNOWLEDGE_AREAS.map(item => ({ ...item, ...disciplineStats(item) }))
  const meanPct = +(enriched.reduce((sum, item) => sum + item.pctOfFrontier, 0) / enriched.length).toFixed(1)
  const meanDelta = +(enriched.reduce((sum, item) => sum + item.delta, 0) / enriched.length).toFixed(1)
  const surpassing = enriched.filter(item => item.surpasses)
  return {
    count: enriched.length,
    meanPct,
    meanDelta,
    surpassingCount: surpassing.length,
    surpassingNames: surpassing.map(item => item.shortName),
  }
})())

function summaryStrip() {
  const { meanPct, meanDelta, surpassingCount, surpassingNames, count } = KNOWLEDGE_AREAS_SUMMARY
  const strip = node('dl', 'ka-summary')
  const items = [
    ['Mean vs. frontier', `${number(meanPct, 1, 1)}%`, `Across ${count} disciplines · Illustrative preview`],
    ['Average evolution gain', `+${number(meanDelta, 1, 1)} pts`, 'Over base open-weight starting points · Illustrative preview'],
    ['Surpassing closed frontier', `${surpassingCount} of ${count}`, `${surpassingNames.join(' & ')} · Illustrative preview`],
  ]
  for (const [label, value, note] of items) {
    const cell = node('div', 'ka-summary-item')
    const dd = node('dd')
    dd.append(node('span', 'ka-summary-value', value), node('small', 'ka-summary-note', note))
    cell.append(node('dt', '', label), dd)
    strip.append(cell)
  }
  return strip
}

function legendBar() {
  const legend = node('ul', 'ka-legend')
  legend.setAttribute('aria-label', 'Comparison bar legend')
  const items = [
    ['ka-swatch ka-swatch-base', 'Base open-weight'],
    ['ka-swatch ka-swatch-evolved', 'Alexandria evolved'],
    ['ka-swatch ka-swatch-frontier', 'Closed frontier'],
  ]
  for (const [cls, label] of items) {
    const li = node('li')
    const swatch = node('span', cls)
    swatch.setAttribute('aria-hidden', 'true')
    li.append(swatch, document.createTextNode(label))
    legend.append(li)
  }
  return legend
}

function disciplineCard(item) {
  const { delta, pctOfFrontier, surpasses } = disciplineStats(item)
  const card = node('article', `ka-card${surpasses ? ' ka-surpasses' : ''}`)
  card.dataset.discipline = item.id

  const head = node('div', 'ka-card-head')
  const titleGroup = node('div', 'ka-card-title')
  const epigraph = node('p', 'ka-greek')
  epigraph.lang = 'el'
  epigraph.textContent = item.greek
  titleGroup.append(epigraph, node('h3', '', item.name))

  const tags = node('div', 'badges')
  tags.append(badge(item.role, 'ka-role-badge'), badge(item.license))
  if (surpasses) tags.append(badge('Surpasses frontier (target)', 'proposal'))
  head.append(titleGroup, tags)

  const track = node('div', 'ka-track')
  track.setAttribute('role', 'img')
  track.setAttribute('aria-label',
    `${item.name} (${item.role}): base open-weight ${number(item.base, 1, 1)}, Alexandria evolved ${number(item.evolved, 1, 1)} (+${number(delta, 1, 1)}), closed frontier ${number(item.frontier, 1, 1)} (${number(pctOfFrontier, 1, 1)}% of frontier${surpasses ? ', surpasses frontier' : ''}; illustrative preview).`)

  const evolvedFill = node('div', 'ka-bar-evolved')
  evolvedFill.style.width = `${Math.min(100, item.evolved)}%`

  const baseFill = node('div', 'ka-bar-base')
  baseFill.style.width = `${Math.min(100, item.base)}%`

  const baseMark = node('div', 'ka-mark-base')
  baseMark.style.left = `${Math.min(100, item.base)}%`

  const frontierMark = node('div', 'ka-mark-frontier')
  frontierMark.style.left = `${Math.min(100, item.frontier)}%`

  track.append(evolvedFill, baseFill, baseMark, frontierMark)

  const readout = node('p', 'ka-readout')
  const evolvedStrong = node('strong', 'ka-readout-evolved',
    `Evolved ${number(item.evolved, 1, 1)} (+${number(delta, 1, 1)})`)
  const baseSpan = node('span', 'ka-readout-base', `Base ${number(item.base, 1, 1)}`)
  const frontierSpan = node('span', 'ka-readout-frontier', `Frontier ${number(item.frontier, 1, 1)}`)
  const pctSpan = node('span', `ka-readout-pct${surpasses ? ' ka-readout-surpass' : ''}`,
    `${number(pctOfFrontier, 1, 1)}% of frontier`)
  const targetSpan = node('span', 'ka-readout-illustrative', 'Illustrative target')
  readout.append(evolvedStrong, ' · ', baseSpan, ' · ', frontierSpan, ' · ', pctSpan, ' · ', targetSpan)

  card.append(head, track, readout)
  return card
}

export function renderKnowledgeAreas(container, { interactive = false } = {}) {
  if (!container) return
  const disclosure = node('div', 'ka-disclosure')
  disclosure.append(badge(KNOWLEDGE_AREAS_BADGE, 'proposal'), node('p', '', KNOWLEDGE_AREAS_DISCLOSURE))

  const list = node('div', interactive ? 'ka-grid ka-ledger' : 'ka-grid')
  let activeFilter = 'all'
  let activeSort = 'scroll'

  function visibleItems() {
    let items = KNOWLEDGE_AREAS.map(item => ({ item, ...disciplineStats(item) }))
    if (activeFilter === 'surpasses') items = items.filter(entry => entry.surpasses)
    if (activeSort === 'gain') items.sort((a, b) => b.delta - a.delta)
    else if (activeSort === 'frontier') items.sort((a, b) => b.pctOfFrontier - a.pctOfFrontier)
    return items.map(entry => entry.item)
  }

  function paintList() {
    list.replaceChildren(...visibleItems().map(disciplineCard))
  }

  const children = [disclosure, summaryStrip(), legendBar()]

  if (interactive) {
    const toolbar = node('div', 'ka-toolbar')
    const filterGroup = node('div', 'choices')
    filterGroup.setAttribute('role', 'group')
    filterGroup.setAttribute('aria-label', 'Filter knowledge disciplines')
    const filterButtons = [
      choiceButton(`All ${KNOWLEDGE_AREAS.length} disciplines`, 'all'),
      choiceButton(`Surpasses frontier (${KNOWLEDGE_AREAS_SUMMARY.surpassingCount})`, 'surpasses'),
    ]
    filterGroup.append(...filterButtons)

    const sortGroup = node('div', 'choices')
    sortGroup.setAttribute('role', 'group')
    sortGroup.setAttribute('aria-label', 'Sort knowledge disciplines')
    const sortButtons = [
      choiceButton('Scroll order', 'scroll'),
      choiceButton('Highest gain', 'gain'),
      choiceButton('Closest to frontier', 'frontier'),
    ]
    sortGroup.append(...sortButtons)

    function syncPressed() {
      for (const btn of filterButtons) btn.setAttribute('aria-pressed', String(btn.value === activeFilter))
      for (const btn of sortButtons) btn.setAttribute('aria-pressed', String(btn.value === activeSort))
    }

    filterGroup.addEventListener('click', event => {
      const btn = event.target.closest('button')
      if (!btn) return
      activeFilter = btn.value
      syncPressed()
      paintList()
    })
    sortGroup.addEventListener('click', event => {
      const btn = event.target.closest('button')
      if (!btn) return
      activeSort = btn.value
      syncPressed()
      paintList()
    })

    syncPressed()
    toolbar.append(filterGroup, sortGroup)
    children.push(toolbar)
  }

  paintList()
  children.push(list)
  container.replaceChildren(...children)
}
