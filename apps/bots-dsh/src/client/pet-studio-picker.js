import { createElement as h, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { call } from './api.js'
import { CheckIcon, SearchIcon } from './icons.js'
import { t } from './i18n.js'
import { AgentMark, DshMarkIcon } from './marks.js'
import { askEfforts, Caret, DOCK_WIDTH, knownEfforts, levelRows, useAnchoredMenu } from './model-menu.js'
import { adjacentModelPickerProvider, FAVORITES, matchesModelSearch, moveBetweenRows } from './model-picker-t3.js'

const NATIVE = 'native'
const pickable = row => row.draws
const rowProvider = row => row.provider ?? row.id
const providerName = row => row.providerName ?? row.name.split(' · ')[0]
const rowTab = row => rowProvider(row).startsWith('acp-') ? rowProvider(row) : NATIVE
const rowName = row => t(row.model ?? row.name)

const CHECKING = 'Checking…'
const CANNOT_DRAW = "Can't draw"
const CANNOT_READ = "Can't read images here"
const keyRoute = row => row.id === 'openai' || (row.id === 'llm-pi-ai/google' && row.name.startsWith('Google key · '))

export function studioModels(sources, readers) {
  const drawers = new Map(sources.map(row => [row.id, row]))
  const grouped = new Set(readers.map(row => row.provider))
  const models = readers.map(row => {
    const source = drawers.get(row.provider)
    const drawer = source && !keyRoute(source) && row.drawEligible !== false ? source : undefined
    return {
      ...row, ref: row.id, source: row.provider, draws: drawer?.draws === true, drawState: drawer?.state ?? CANNOT_DRAW,
      drawPending: drawer?.pending, drawRetry: drawer?.retry, note: drawer?.note,
      readState: row.state, readPending: row.pending, readRetry: row.retry, pending: row.pending || drawer?.pending,
    }
  })
  for (const drawer of sources) {
    if (grouped.has(drawer.id) && !keyRoute(drawer)) continue
    models.push({ ...drawer, source: drawer.id, reads: false, readState: CANNOT_READ,
      drawState: drawer.state, drawPending: drawer.pending, drawRetry: drawer.retry })
  }
  const order = new Map(sources.map((row, index) => [row.id, index]))
  return models.filter(row => row.draws || row.drawPending || row.drawRetry).sort((a, b) => (order.get(a.source) ?? sources.length) - (order.get(b.source) ?? sources.length))
}

const effortActions = { efforts: ref => call('efforts', { ref }) }
export function useStudioReasoning(row) {
  const ref = row?.ref
  const known = knownEfforts(row)
  const [fetched, setFetched] = useState(null)
  useEffect(() => {
    if (ref === undefined || known !== undefined) return
    let active = true
    void askEfforts(ref, effortActions).then(reasoning => {
      if (active) setFetched({ ref, reasoning })
    })
    return () => { active = false }
  }, [ref, known])
  if (ref === undefined) return null
  if (known !== undefined) return known
  return fetched?.ref === ref ? fetched.reasoning : undefined
}

function rowHint(row) {
  const capabilities = [row.reads && t('Reads images'), row.draws && t('Draws and edits')].filter(Boolean)
  if (row.pending) capabilities.push(t(CHECKING))
  if (row.readRetry && row.draws) capabilities.push(t(row.readState))
  if (row.drawRetry && row.reads) capabilities.push(t(row.drawState))
  if (capabilities.length) return capabilities.join(' · ')
  return t(row.drawState === CANNOT_DRAW && row.readRetry ? row.readState : row.drawState)
}

function providerTabs(rows) {
  const tabs = new Map()
  for (const row of rows) {
    const id = rowTab(row)
    if (!tabs.has(id)) tabs.set(id, { id, name: t(id === NATIVE ? 'Native' : providerName(row)), rows: [] })
    tabs.get(id).rows.push(row)
  }
  return [...tabs.values()].sort((a, b) => Number(b.rows.some(pickable)) - Number(a.rows.some(pickable)))
}

function rowGroups(tabs, tab, query) {
  const groups = new Map()
  for (const entry of tabs) {
    if (!query && entry.id !== tab) continue
    for (const row of entry.rows) {
      const name = t(providerName(row))
      if (!matchesModelSearch(query, [rowName(row), row.name, row.id, name, entry.name])) continue
      const id = rowProvider(row)
      if (!groups.has(id)) groups.set(id, { id, tab: entry, name, rows: [] })
      groups.get(id).rows.push(row)
    }
  }
  return [...groups.values()]
}

const mark = (tab, size) => tab?.id === NATIVE
  ? h(DshMarkIcon, { size })
  : h(AgentMark, { id: tab?.id, name: tab?.name, size })

export function StudioPicker({ rows, value, reasoning, loading, error, errorPart, emptyReason, onPick, onRetry, layer, disabled }) {
  const field = t('Model')
  const id = useId()
  const { isOpen, shownPlace, button, menu, open, close } = useAnchoredMenu({
    minWidth: DOCK_WIDTH, clamp: true, bounds: () => button.current?.closest('.bt-cs'),
  })
  const search = useRef(null)
  const rail = useRef(null)
  const column = useRef(null)
  const focusAfterPick = useRef(false)
  const [tabId, setTab] = useState()
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState()
  const tabs = providerTabs(rows)
  const selected = rows.find(row => row.id === value?.id)
  const selectedTab = selected && rowTab(selected)
  const tab = tabs.some(entry => entry.id === tabId) ? tabId : selectedTab ?? tabs[0]?.id
  const groups = rowGroups(tabs, tab, query.trim())
  const choices = groups.flatMap(group => group.rows.filter(pickable))
  const activeRow = choices.find(row => row.id === highlight)
  const shown = activeRow ?? selected
  const shownReasoning = useStudioReasoning(isOpen ? shown : undefined)
  const currentReasoning = shown?.id === selected?.id ? reasoning : shownReasoning
  const levels = levelRows(currentReasoning)
  const checked = levels.findIndex(level => level.effort === (shown?.id === value?.id ? value.effort : undefined))
  const focusLevels = () => (column.current?.querySelector('[aria-checked="true"]') ??
    column.current?.querySelector('[data-effort-row]'))?.focus()
  const optionId = row => id + '-option-' + row.id
  const listId = id + '-list'

  useLayoutEffect(() => { if (isOpen) search.current?.focus() }, [isOpen])
  useLayoutEffect(() => {
    if (isOpen && activeRow) document.getElementById(optionId(activeRow))?.scrollIntoView?.({ block: 'nearest' })
  }, [isOpen, activeRow?.id])

  const closeAndFocus = () => { focusAfterPick.current = false; close(); button.current?.focus() }
  useLayoutEffect(() => {
    if (!isOpen) {
      focusAfterPick.current = false
      return
    }
    if (!focusAfterPick.current || !shown || shown.id !== value?.id) return
    if (shown.ref && reasoning === undefined) return
    focusAfterPick.current = false
    if (levels.length) focusLevels()
    else closeAndFocus()
  }, [isOpen, shown?.id, value?.id, reasoning, levels.length])
  const openPicker = () => {
    setTab(selectedTab)
    setQuery('')
    setHighlight(undefined)
    open()
  }
  const changeTab = next => {
    focusAfterPick.current = false
    setTab(next)
    setQuery('')
    setHighlight(undefined)
  }
  const pick = row => {
    if (!pickable(row)) return
    if (!row.ref) {
      onPick({ id: row.id })
      closeAndFocus()
      return
    }
    focusAfterPick.current = true
    setHighlight(row.id)
    onPick({ id: row.id })
    // A click on the already selected default row does not change the effect's inputs.
    const known = knownEfforts(row)
    if (shown?.id === row.id && selected?.id === row.id && known !== undefined) {
      focusAfterPick.current = false
      if (levels.length) focusLevels()
      else closeAndFocus()
    }
  }
  const pickLevel = (row, effort) => {
    if (row && pickable(row)) onPick({ id: row.id, effort })
    closeAndFocus()
  }
  const onTriggerKey = event => {
    if (!['Enter', ' ', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (isOpen) search.current?.focus()
    else openPicker()
  }
  const retryButtons = () => Array.from(menu.current?.querySelectorAll('[data-studio-retry]') ?? [])
  const onMenuKey = event => {
    const { key, target, shiftKey } = event
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const move = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0
    const handle = () => { event.preventDefault(); event.stopPropagation() }
    if (column.current?.contains(target)) {
      if (key === 'ArrowLeft') {
        handle()
        search.current?.focus()
      } else if ((key === 'Enter' || key === ' ') && target.matches('[data-effort-row]')) {
        handle()
        target.click()
      } else if (key === 'Tab') {
        handle()
        closeAndFocus()
      } else moveBetweenRows(event, column.current)
    } else if (target === search.current) {
      if (move) {
        handle()
        const current = choices.indexOf(activeRow)
        const next = current < 0 && move < 0 ? choices.length - 1
          : Math.min(choices.length - 1, Math.max(0, current + move))
        setHighlight(choices[next]?.id)
      } else if (key === 'Enter') {
        handle()
        if (activeRow) pick(activeRow)
      } else if (key === 'ArrowRight' && !shiftKey && target.selectionStart === query.length && levels.length) {
        handle()
        focusLevels()
      } else if ((key === 'ArrowLeft' && !shiftKey && !query) || (key === 'Tab' && shiftKey)) {
        handle()
        const activeTab = rail.current?.querySelector('[aria-pressed="true"]')
        if (activeTab) activeTab.focus()
        else if (key === 'Tab') closeAndFocus()
      } else if (key === 'Tab') {
        handle()
        const [retry] = retryButtons()
        if (retry) retry.focus()
        else closeAndFocus()
      }
    } else if (rail.current?.contains(target)) {
      if (move) {
        handle()
        let next = adjacentModelPickerProvider({ tabs, selected: tab, direction: move })
        if (next === FAVORITES) next = adjacentModelPickerProvider({ tabs, selected: next, direction: move })
        changeTab(next)
        rail.current.children.namedItem(id + '-tab-' + next)?.focus()
      } else if (key === 'ArrowRight' || key === 'Tab') {
        handle()
        search.current?.focus()
      }
    } else if (key === 'Tab') {
      handle()
      const buttons = retryButtons()
      const current = buttons.indexOf(target)
      const next = current < 0 ? undefined : buttons[current + (shiftKey ? -1 : 1)]
      if (next) next.focus()
      else if (shiftKey && current === 0) search.current?.focus()
      else closeAndFocus()
    }
  }

  const showChecking = loading || rows.some(row => row.pending)
  const effortLabel = levelRows(reasoning).find(level => level.effort === value?.effort)?.label
  const status = [selected && t(providerName(selected)), effortLabel,
    (selected?.pending || (!selected && showChecking)) && t(CHECKING)].filter(Boolean).join(' · ')
  const renderRow = (row, entry) => {
    const unavailable = !pickable(row)
    const name = rowName(row), state = rowHint(row)
    return h('div', {
      key: row.id, id: optionId(row), className: 'bt-mp-row', role: 'option', 'data-row-id': row.id,
      'aria-selected': row.id === value?.id, 'aria-disabled': unavailable || undefined, 'aria-busy': row.pending || undefined,
      'aria-label': unavailable ? name + ' · ' + state : undefined, 'data-unavailable': unavailable ? '' : undefined,
      'data-highlighted': row.id === activeRow?.id ? '' : undefined,
      onMouseMove: () => { if (!unavailable) setHighlight(row.id) }, onClick: () => pick(row),
    },
    h('span', { className: 'bt-mp-row-mark' }, mark(entry, 16)),
    h('span', { className: 'bt-mp-row-name' }, name),
    row.id === value?.id ? h('span', { className: 'bt-mp-row-check', 'aria-hidden': true }, h(CheckIcon)) : null,
    h('span', { className: 'bt-mp-row-hint' }, state,
      row.drawRetry || row.readRetry ? h('button', { type: 'button', className: 'bt-cs-link', 'data-studio-retry': '',
        onClick: event => {
          event.stopPropagation()
          search.current?.focus()
          if (row.drawRetry) onRetry('draw', row.source)
          if (row.readRetry && !(row.drawRetry && row.provider === 'acp-claude')) onRetry('read', row.provider)
        } }, t('Try again')) : null))
  }

  return h('div', { className: 'bt-field' },
    h('span', { id: id + '-label', className: 'bt-field-label' }, field),
    h('button', {
      ref: button, type: 'button', className: 'bt-model-trigger', 'data-wide': '',
      'data-studio-picker': 'model',
      'aria-haspopup': 'dialog', 'aria-expanded': isOpen, 'aria-labelledby': id + '-label ' + id + '-value',
      onClick: isOpen ? closeAndFocus : openPicker, onKeyDown: onTriggerKey, disabled,
    },
    h('span', { className: 'bt-model-copy' },
      h('span', { id: id + '-value', className: 'bt-model-name' }, selected ? rowName(selected) : t('Choose a model')),
      status ? h('span', { className: 'bt-model-provider' }, status) : null),
    h(Caret)),
    isOpen && layer.current ? createPortal(h('div', { ref: menu, style: shownPlace,
      className: 'bt-menu bt-model-menu', 'data-docked': '', role: 'dialog', 'aria-label': field, onKeyDown: onMenuKey,
    }, h('div', { className: 'bt-mp' }, h('div', { className: 'bt-mp-body' }, h('div', { className: 'bt-mp-picker' },
      h('div', { ref: rail, className: 'bt-mp-rail', role: 'toolbar', 'aria-orientation': 'vertical', 'aria-label': t('Providers') },
        tabs.map(entry => h('button', {
          key: entry.id, id: id + '-tab-' + entry.id, type: 'button', className: 'bt-mp-tab',
          title: entry.name, 'aria-label': entry.name, 'aria-pressed': tab === entry.id,
          tabIndex: tab === entry.id ? 0 : -1, onClick: () => { changeTab(entry.id); search.current?.focus() },
        }, mark(entry, 18)))),
      h('div', { className: 'bt-mp-main' },
        h('label', { className: 'bt-mp-search' }, h(SearchIcon),
          h('input', {
            ref: search, type: 'text', role: 'combobox', 'aria-expanded': true, 'aria-autocomplete': 'list',
            'aria-controls': listId, 'aria-activedescendant': activeRow ? optionId(activeRow) : undefined,
            'aria-label': t('Search models'), placeholder: t('Search models...'),
            value: query, spellCheck: false, autoComplete: 'off',
            onChange: event => {
              focusAfterPick.current = false
              setQuery(event.target.value)
              setHighlight(undefined)
            },
          })),
        error ? h('div', { className: 'bt-mp-empty', role: 'alert' }, error, ' ',
          h('button', { type: 'button', className: 'bt-cs-link', onClick: () => { search.current?.focus(); onRetry(errorPart) } }, t('Try again')))
          : null,
        h('div', { id: listId, className: 'bt-mp-list', role: 'listbox', 'aria-label': field },
          loading ? h('div', { className: 'bt-mp-empty', role: 'status' }, t(CHECKING))
            : !error && !groups.length && (query.trim() || emptyReason)
              ? h('div', { className: 'bt-mp-empty' }, query.trim() ? t('No models match your search.') : emptyReason) : null,
          groups.flatMap(group => [
            group.tab.id === NATIVE || query.trim() ? h('div', { key: 'heading-' + group.id, className: 'bt-mp-heading', role: 'presentation' }, group.name) : null,
            ...group.rows.map(row => renderRow(row, group.tab)),
          ]))),
      h('div', { className: 'bt-mp-effort', ref: column, 'data-model-picker-effort': '' },
        h('div', { className: 'bt-mp-effort-head' }, h('span', null, t('Reasoning')),
          h('span', { className: 'bt-mp-effort-model' }, shown ? rowName(shown) : '')),
        h('div', { className: 'bt-mp-effort-rows', role: 'radiogroup', 'aria-label': t('Reasoning') },
          levels.length === 0 ? h('div', { className: 'bt-mp-effort-none' },
            t(shown?.ref && currentReasoning === undefined ? CHECKING : 'No effort levels'))
            : levels.map((level, index) => h('button', {
              key: level.id ?? 'default', type: 'button', role: 'radio', className: 'bt-mp-level',
              'aria-checked': checked === index, 'data-effort-row': '', 'data-effort-level': level.label,
              tabIndex: (checked < 0 ? index === 0 : checked === index) ? 0 : -1,
              onClick: () => pickLevel(shown, level.effort),
            }, h('span', { className: 'bt-mp-level-name' }, level.label),
            level.isDefault && level.id !== undefined ? h('span', { className: 'bt-mp-level-default' }, t('Default')) : null,
            checked === index ? h('span', { className: 'bt-mp-level-check', 'aria-hidden': true }, h(CheckIcon)) : null)))))))),
    layer.current) : null)
}
