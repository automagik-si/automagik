import { createElement as h, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, SearchIcon } from './icons.js'
import { t } from './i18n.js'
import { AgentMark, DshMarkIcon } from './marks.js'
import { Caret, useAnchoredMenu } from './model-menu.js'
import { adjacentModelPickerProvider, FAVORITES, matchesModelSearch } from './model-picker-t3.js'

const NATIVE = 'native'
const pickable = row => !row.pending && (row.draws || row.reads)
const rowProvider = row => row.provider ?? row.id
const providerName = row => row.providerName ?? row.name.split(' · ')[0]
const rowTab = row => rowProvider(row).startsWith('acp-') ? rowProvider(row) : NATIVE
const rowName = row => t(row.model ?? row.name)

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

export function StudioPicker({ label, rows, value, loading, error, onPick, onRetry, layer, disabled }) {
  const field = t(label)
  const id = useId()
  const { isOpen, shownPlace, button, menu, open, close } = useAnchoredMenu({ minWidth: 360, clamp: true })
  const search = useRef(null)
  const rail = useRef(null)
  const [tabId, setTab] = useState()
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState()
  const tabs = providerTabs(rows)
  const selected = rows.find(row => row.id === value)
  const selectedTab = selected && rowTab(selected)
  const tab = tabs.some(entry => entry.id === tabId) ? tabId : selectedTab ?? tabs[0]?.id
  const groups = rowGroups(tabs, tab, query.trim())
  const choices = groups.flatMap(group => group.rows.filter(pickable))
  const activeRow = choices.find(row => row.id === highlight)
  const optionId = row => id + '-option-' + row.id
  const listId = id + '-list'

  useLayoutEffect(() => { if (isOpen) search.current?.focus() }, [isOpen])
  useLayoutEffect(() => {
    if (isOpen && activeRow) document.getElementById(optionId(activeRow))?.scrollIntoView?.({ block: 'nearest' })
  }, [isOpen, activeRow?.id])

  const closeAndFocus = () => { close(); button.current?.focus() }
  const openPicker = () => {
    setTab(selectedTab)
    setQuery('')
    setHighlight(undefined)
    open()
  }
  const changeTab = next => {
    setTab(next)
    setQuery('')
    setHighlight(undefined)
  }
  const pick = row => {
    if (!pickable(row)) return
    onPick(row.id)
    closeAndFocus()
  }
  const onTriggerKey = event => {
    if (!['Enter', ' ', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (isOpen) search.current?.focus()
    else openPicker()
  }
  const onMenuKey = event => {
    const { key, target, shiftKey } = event
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const move = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0
    const handle = () => { event.preventDefault(); event.stopPropagation() }
    if (target === search.current) {
      if (move) {
        handle()
        const current = choices.indexOf(activeRow)
        const next = current < 0 && move < 0 ? choices.length - 1
          : Math.min(choices.length - 1, Math.max(0, current + move))
        setHighlight(choices[next]?.id)
      } else if (key === 'Enter') {
        handle()
        if (activeRow) pick(activeRow)
      } else if ((key === 'ArrowLeft' && !shiftKey && !query) || (key === 'Tab' && shiftKey)) {
        handle()
        rail.current?.querySelector('[aria-pressed="true"]')?.focus()
      } else if (key === 'Tab') {
        handle()
        closeAndFocus()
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
      closeAndFocus()
    }
  }

  const showChecking = loading || rows.some(row => row.pending)
  const status = selected && [selected.model && t(providerName(selected)), t(selected.state)].filter(Boolean).join(' · ')
  const renderRow = (row, entry) => {
    const unavailable = !pickable(row)
    const name = rowName(row), state = t(row.state)
    return h('div', {
      key: row.id, id: optionId(row), className: 'bt-mp-row', role: 'option', 'data-row-id': row.id,
      'aria-selected': row.id === value, 'aria-disabled': unavailable || undefined, 'aria-busy': row.pending || undefined,
      'aria-label': unavailable ? name + ' · ' + state : undefined, 'data-unavailable': unavailable ? '' : undefined,
      'data-highlighted': row.id === activeRow?.id ? '' : undefined,
      onMouseMove: () => { if (!unavailable) setHighlight(row.id) }, onClick: () => pick(row),
    },
    h('span', { className: 'bt-mp-row-mark' }, mark(entry, 16)),
    h('span', { className: 'bt-mp-row-name' }, name),
    row.id === value ? h('span', { className: 'bt-mp-row-check', 'aria-hidden': true }, h(CheckIcon)) : null,
    h('span', { className: 'bt-mp-row-hint' }, state,
      row.retry ? h('button', { type: 'button', className: 'bt-cs-link', tabIndex: -1,
        onClick: event => { event.stopPropagation(); search.current?.focus(); onRetry(rowProvider(row)) } }, t('Try again')) : null))
  }

  return h('div', { className: 'bt-field' },
    h('span', { id: id + '-label', className: 'bt-field-label' }, field),
    h('button', {
      ref: button, type: 'button', className: 'bt-model-trigger', 'data-wide': '',
      'data-studio-picker': label === 'Draw with' ? 'draw' : 'read',
      'aria-haspopup': 'dialog', 'aria-expanded': isOpen, 'aria-labelledby': id + '-label ' + id + '-value',
      onClick: isOpen ? closeAndFocus : openPicker, onKeyDown: onTriggerKey, disabled,
    },
    h('span', { className: 'bt-model-copy' },
      h('span', { id: id + '-value', className: 'bt-model-name' }, selected ? rowName(selected) : t(showChecking ? 'Checking…' : 'Choose a model')),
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
            onChange: event => { setQuery(event.target.value); setHighlight(undefined) },
          })),
        error ? h('div', { className: 'bt-mp-empty', role: 'alert' }, error, ' ',
          h('button', { type: 'button', className: 'bt-cs-link', onClick: () => { search.current?.focus(); onRetry() } }, t('Try again')))
          : null,
        h('div', { id: listId, className: 'bt-mp-list', role: 'listbox', 'aria-label': field },
          !error && !groups.length ? h('div', { className: 'bt-mp-empty' }, t(loading ? 'Checking…' : 'No models match your search.')) : null,
          groups.flatMap(group => [
            group.tab.id === NATIVE || query.trim() ? h('div', { key: 'heading-' + group.id, className: 'bt-mp-heading', role: 'presentation' }, group.name) : null,
            ...group.rows.map(row => renderRow(row, group.tab)),
          ]))))))), layer.current) : null)
}
