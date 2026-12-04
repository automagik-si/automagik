import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeftIcon, ChevronRightIcon, PlusIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { servedPet } from './mark.js'
import { PetSprite } from './pet.js'
import { PetStudio, useBackgroundStudioDraw } from './pet-studio.js'
import { onPetLibraryChange, petLibrary } from './pet-studio-api.js'
import { canManagePets, madePets, PetLibraryForm } from './pet-library.js'

// -------------------------------------------------------------------------
// Settings → Pets: the pets made in Customized, one row each, as the Bots page lists Bots. A row opens
// its pet here: every animation it has and, for the owner, Edit (the same studio), Rename and Delete.
// "+ Create" opens the same studio with no Bot: the pet goes to the library and no Bot wears it.
// The list is this page's own: it reads it again after any change made in this window and when the
// window comes back, and a late reply or a late error never overwrites a newer one.

// Every animation a pet has: its atlas rows in their order (pet-poses.js ROWS), then its sleep strip
// and, on a v2 pet, its look rows (they follow the pointer).
const animationsOf = pet => [
  ['idle', t('Idle'), { row: 'idle' }],
  ['running-right', t('Running right'), { row: 'running-right' }],
  ['running-left', t('Running left'), { row: 'running-left' }],
  ['waving', t('Waving'), { row: 'waving' }],
  ['jumping', t('Jumping'), { row: 'jumping' }],
  ['failed', t('Failed'), { row: 'failed' }],
  ['waiting', t('Waiting'), { row: 'waiting' }],
  ['running', t('Running'), { row: 'running' }],
  ['review', t('Reviewing'), { row: 'review' }],
  ...(pet.sleep ? [['sleep', t('Sleep'), { state: 'sleeping' }]] : []),
  ...(pet.version === 2 ? [['look', t('Look'), { gaze: true }]] : []),
]

export function PetsPage({ roster, actions, Section, Row }) {
  const manage = canManagePets()
  const [pets, setPets] = useState(null)          // null until the first list arrives
  const [loadError, setLoadError] = useState('')
  const [openId, setOpenId] = useState(null)      // the pet shown in place of the list
  const [change, setChange] = useState(null)      // { action: 'rename' | 'delete', id }
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')            // the studio's Codex export failure, as Choose a character shows it
  const [studio, setStudio] = useState(null)      // { trigger, petId }
  const [focusTo, setFocusTo] = useState(null)    // { row: id } | { to: 'create' | 'back' | 'rename' | 'delete' }, ifLost?
  const [plays, setPlays] = useState({})          // replays of the once-rows (waving, jumping)
  const drawing = useBackgroundStudioDraw()
  const alive = useRef(true)
  const requestId = useRef(0)
  const form = useRef(0)                           // which form a reply belongs to
  const rows = useRef(new Map())
  const createButton = useRef(null)
  const backButton = useRef(null)
  const actionButtons = useRef({})

  const load = () => {
    const id = ++requestId.current
    return actions.pets().then((list) => {
      if (!alive.current || id !== requestId.current) return undefined
      const made = madePets(list)
      setPets(made)
      setLoadError('')
      return made
    }, (failure) => {
      if (alive.current && id === requestId.current) setLoadError(hostText(failure?.message ?? String(failure)))
      return undefined
    })
  }
  useEffect(() => {
    alive.current = true
    void load()
    const off = onPetLibraryChange(() => { void load() })
    const back = () => { if (document.visibilityState === 'visible') void load() }
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      alive.current = false
      off()
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, [])
  useLayoutEffect(() => {
    if (focusTo === null) return
    setFocusTo(null)
    if (focusTo.ifLost && document.activeElement && document.activeElement !== document.body) return
    const node = focusTo.row !== undefined ? rows.current.get(focusTo.row)
      : focusTo.to === 'create' ? createButton.current
        : focusTo.to === 'back' ? backButton.current
          : actionButtons.current[focusTo.to]
    node?.focus()
  }, [focusTo])

  // The open pet left the list (deleted in another card, in Choose a character or in another window).
  const shown = openId === null || pets === null ? undefined : pets.find(pet => pet.id === openId)
  if (openId !== null && pets !== null && shown === undefined) {
    form.current++
    setOpenId(null)
    setChange(null)
    setError('')
    setFocusTo(pets[0] ? { row: pets[0].id, ifLost: true } : manage ? { to: 'create', ifLost: true } : null)
  }

  const openPet = (id) => {
    form.current++
    setOpenId(id)
    setChange(null)
    setError('')
    setNote('')
    setFocusTo({ to: 'back' })
  }
  const closePet = () => {
    form.current++
    setFocusTo({ row: openId })
    setOpenId(null)
    setChange(null)
    setError('')
  }
  const ask = (action) => {
    form.current++
    setChange({ action, id: shown.id })
    setName(shown.name)
    setError('')
  }
  const cancel = () => {
    if (busy || !change) return
    form.current++
    setFocusTo({ to: change.action })
    setChange(null)
    setError('')
  }
  const submit = async (event) => {
    event.preventDefault()
    if (busy || !change) return
    const { action, id } = change
    const token = form.current
    const index = pets.findIndex(pet => pet.id === id)
    const next = pets[index + 1] ?? pets[index - 1]
    setBusy(true)
    setError('')
    try {
      const reply = await petLibrary(action, { id, ...(action === 'rename' ? { name } : {}) })
      if (!alive.current) return
      setPets(list => list && (action === 'rename'
        ? list.map(pet => (pet.id === id ? reply : pet))
        : list.filter(pet => pet.id !== id)))
      if (form.current !== token) return
      setChange(null)
      if (action === 'rename') setFocusTo({ to: 'rename' })
      else {
        setOpenId(null)
        setFocusTo(next ? { row: next.id } : { to: 'create' })
      }
    } catch (failure) {
      if (alive.current && form.current === token) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  // Escape inside the open pet: first the form (never while its change is out), then the pet itself.
  // Settings never hears it (its Escape is a window listener).
  const onViewKeyDown = (event) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    if (change) cancel()
    else closePet()
  }
  const hatch = async (pet, exportError) => {
    const created = studio?.petId === undefined
    const list = await load()
    if (!alive.current) return
    // A list that could not be read again still shows the new pet.
    if (list === undefined) setPets(current => [...(current ?? []).filter(item => item.id !== pet.id), pet])
    setNote(exportError ?? '')
    setStudio(null)
    if (created) setFocusTo({ row: pet.id })
  }

  // Create focuses the new pet's row (focusHatched); Edit hands focus back to its Edit button (the studio's own close).
  const studioLayer = studio !== null && manage ? h(PetStudio, {
    key: 'studio', trigger: studio.trigger, petId: studio.petId, theme: roster.prefs?.theme,
    focusHatched: studio.petId === undefined, onClose: () => setStudio(null), onHatch: hatch,
  }) : null
  const noteLine = note ? h('p', { key: 'note', className: 'bt-set-hint', role: 'status' }, note) : null
  const actionRef = key => (node) => { actionButtons.current[key] = node }

  if (shown !== undefined) {
    const served = servedPet(shown)
    return [
      h('div', { key: 'pet', className: 'bt-app-sub', 'data-pet-view': shown.id, onKeyDown: onViewKeyDown },
        h('div', { className: 'bt-app-sub-head' },
          h('button', { ref: backButton, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back'), onClick: closePet }, h(ChevronLeftIcon)),
          h('h3', null, shown.name)),
        // The list's load error, here too (a failed refresh keeps this view); "Try again" hands focus to Back.
        loadError ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, loadError) : null,
        loadError ? h('div', { className: 'bt-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setLoadError(''); setFocusTo({ to: 'back' }); void load() } }, t('Try again'))) : null,
        h('div', { className: 'bt-cs-proof-art' }, animationsOf(served).map(([id, label, play]) =>
          h('div', { key: id, 'data-animation': id },
            h(PetSprite, { key: `${id}:${plays[id] ?? 0}`, pet: served, size: 104, live: true, ...play,
              onOnce: () => setPlays(current => ({ ...current, [id]: (current[id] ?? 0) + 1 })) }),
            h('div', null, label)))),
        manage && change ? h(PetLibraryForm, { change, name, setName, busy, error, onSubmit: submit, onCancel: cancel }) : null,
        manage && !change ? h('div', { className: 'bt-actions', role: 'group', 'aria-label': shown.name },
          h('button', { ref: actionRef('edit'), type: 'button', className: 'bt-soft bt-soft-sm',
            onClick: event => setStudio({ trigger: event.currentTarget, petId: shown.id }) }, t('Edit')),
          h('button', { ref: actionRef('rename'), type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => ask('rename') }, t('Rename')),
          h('button', { ref: actionRef('delete'), type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => ask('delete') }, t('Delete'))) : null,
        noteLine),
      studioLayer,
    ]
  }
  return [
    manage ? h('div', { key: 'new', className: 'bt-actions' },
      h('button', { ref: createButton, type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'aria-busy': drawing || undefined,
        onClick: event => setStudio({ trigger: event.currentTarget, petId: undefined }) }, h(PlusIcon), t('Create')),
      drawing ? h('span', { className: 'bt-set-hint', role: 'status' }, t('Drawing…')) : null) : null,
    noteLine,
    loadError ? h('div', { key: 'error', className: 'bt-error', role: 'alert', style: { padding: 0 } }, loadError) : null,
    loadError ? h('div', { key: 'retry', className: 'bt-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setLoadError(''); void load() } }, t('Try again'))) : null,
    pets !== null || !loadError ? h(Section, { key: 'pets', title: t('Your pets') },
      pets === null ? h('p', { className: 'bt-set-hint', role: 'status' }, t('Loading…'))
        : pets.length === 0 ? h(Row, { label: t('No pets yet.') })
          : pets.map(pet => h('button', {
            key: pet.id, type: 'button', className: 'bt-set-row', 'data-pet-row': pet.id, onClick: () => openPet(pet.id),
            ref: (node) => { if (node) rows.current.set(pet.id, node); else rows.current.delete(pet.id) },
          },
          h('span', { className: 'bt-set-bot' },
            h(PetSprite, { pet: servedPet(pet), size: 28 }),
            h('span', { className: 'bt-row-title' }, pet.name)),
          h('span', { className: 'bt-chevron' }, h(ChevronRightIcon))))) : null,
    studioLayer,
  ]
}
