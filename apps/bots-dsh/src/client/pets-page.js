import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeftIcon, PlusIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { markArt } from './clay-art.js'
import { servedPet } from './mark.js'
import { Segmented } from './motion.js'
import { directionOf, ONCE, PetSprite, quiet } from './pet.js'
import { PetStage, StagePet, cardShadow, poseTimes, themeFor, usePoseClock, useScrub } from './pet-stage.js'
import { PetStudio, useBackgroundStudioDraw } from './pet-studio.js'
import { onPetLibraryChange, petLibrary } from './pet-studio-api.js'
import { canManagePets, madePets, PetLibraryForm } from './pet-library.js'
import { titleHeader } from './title-header.js'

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
const STILL = { waving: 1, jumping: 2, sleep: 2 }

let mounts = 0
const windowOf = event => event.currentTarget.querySelector('.bt-plist-window')
const moveKeyLight = (event) => {
  if (quiet() || event.pointerType === 'touch') return
  const stage = windowOf(event)
  const box = stage?.getBoundingClientRect()
  if (!box?.width) return
  const x = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width))
  const y = Math.max(0, Math.min(1, (event.clientY - box.top) / box.height))
  stage.style.setProperty('--key-x', `calc(50% + ${(x - 0.5) * 12}px)`)
  stage.style.setProperty('--key-y', `calc(26% + ${(y - 0.5) * 12}px)`)
}
const resetKeyLight = (event) => {
  const stage = windowOf(event)
  stage?.style.removeProperty('--key-x')
  stage?.style.removeProperty('--key-y')
}
const pressKey = (event) => { if (event.key === ' ' || event.key === 'Enter') event.currentTarget.setAttribute('data-key-press', '') }
const releaseKey = event => event.currentTarget.removeAttribute('data-key-press')

export function PetsPage({ roster, actions }) {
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
  const [pinned, setPinned] = useState('idle')
  const [hovered, setHovered] = useState(null)
  const [backdrop, setBackdrop] = useState('stage')
  const [jumping, setJumping] = useState(false)
  const [scrubbing, setScrubbing] = useState(false)
  const [dip, setDip] = useState(false)
  const [shelfStates, setShelfStates] = useState({})
  const [shelfFrames, setShelfFrames] = useState({})
  const [newcomer, setNewcomer] = useState(null)
  const [uid] = useState(() => `bt-plist-${++mounts}`)
  const [lookDir, setLookDir] = useState(undefined)
  const drawing = useBackgroundStudioDraw()
  const alive = useRef(true)
  const requestId = useRef(0)
  const form = useRef(0)                           // which form a reply belongs to
  const rows = useRef(new Map())
  const listScroll = useRef(0)
  const createButton = useRef(null)
  const backButton = useRef(null)
  const actionButtons = useRef({})
  const previewReturn = useRef()
  const previewEnter = useRef()
  const viewRef = useRef(null)
  const lastPointer = useRef(null)
  const lastWave = useRef(new Map())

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
    if (focusTo.scroll !== undefined && node) {
      const pane = node.closest('.bt-settings-scroll, .bt-setcard-body')
      if (pane) pane.scrollTop = focusTo.scroll
      node.focus({ preventScroll: true })
    } else {
      node?.focus()
    }
  }, [focusTo])

  // The open pet left the list (deleted in another card, in Choose a character or in another window).
  const shown = openId === null || pets === null ? undefined : pets.find(pet => pet.id === openId)
  const served = shown && servedPet(shown)
  const animations = served ? animationsOf(served) : []
  const pose = change?.action === 'rename' ? 'idle'
    : change?.action === 'delete' ? 'failed'
      : jumping ? 'jumping' : hovered ?? pinned
  const [animation, poseLabel, poseProps] = animations.find(([id]) => id === pose) ?? animations[0] ?? []
  const row = animation === 'look' ? 'idle' : animation
  const length = poseTimes(row).length
  const heroLook = change?.action === 'rename' && !quiet() ? 14
    : animation === 'look' && !scrubbing && !quiet() && !change ? lookDir : undefined
  const [frame, setFrame] = usePoseClock(row, {
    running: !scrubbing && heroLook === undefined, once: jumping, onOnce: jumping ? () => setJumping(false) : undefined,
  })
  const jump = () => {
    if (change || quiet()) return
    setFrame(0)
    setJumping(true)
  }
  const scrub = useScrub(length, frame, setFrame, setScrubbing, jump)
  const lively = document.body?.dataset?.btMotion === 'lively' && !quiet()
  const newIndex = newcomer === null ? -1 : (pets?.findIndex(pet => pet.id === newcomer) ?? -1)
  useLayoutEffect(() => {
    if (!animation || quiet()) { setDip(false); return undefined }
    setDip(true)
    const timer = setTimeout(() => setDip(false), 60)
    return () => clearTimeout(timer)
  }, [animation])
  useEffect(() => () => {
    clearTimeout(previewEnter.current)
    clearTimeout(previewReturn.current)
  }, [])
  useEffect(() => {
    if (!shown) {
      lastPointer.current = null
      setLookDir(undefined)
      return undefined
    }
    const lookToward = (point) => {
      const box = viewRef.current?.querySelector('.bt-pet-hero')?.getBoundingClientRect?.()
      if (!point || !box || !box.width) return undefined
      return directionOf(point.x - box.left - box.width / 2, point.y - box.top - box.height / 2)
    }
    const looking = animation === 'look' && !scrubbing && !quiet() && !change
    setLookDir(looking ? lookToward(lastPointer.current) ?? 4 : undefined)
    const onMove = (event) => {
      lastPointer.current = { x: event.clientX, y: event.clientY }
      if (looking) setLookDir(lookToward(lastPointer.current))
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => window.removeEventListener('pointermove', onMove)
  }, [shown?.id, animation, scrubbing, change?.action])
  useEffect(() => {
    if (newcomer === null) return undefined
    const timer = setTimeout(() => setNewcomer(null), 1200)
    return () => clearTimeout(timer)
  }, [newcomer])

  if (openId !== null && pets !== null && shown === undefined) {
    form.current++
    setOpenId(null)
    setChange(null)
    setError('')
    setFocusTo(pets[0] ? { row: pets[0].id, ifLost: true } : manage ? { to: 'create', ifLost: true } : null)
  }

  const openPet = (id) => {
    const pane = rows.current.get(id)?.closest('.bt-settings-scroll, .bt-setcard-body')
    listScroll.current = pane?.scrollTop ?? 0
    if (pane) pane.scrollTop = 0
    form.current++
    setOpenId(id)
    setChange(null)
    setError('')
    setNote('')
    clearTimeout(previewEnter.current)
    clearTimeout(previewReturn.current)
    setPinned('idle')
    setHovered(null)
    setLookDir(undefined)
    setJumping(false)
    setScrubbing(false)
    setFrame(0)
    setFocusTo({ to: 'back' })
  }
  const closePet = () => {
    form.current++
    setFocusTo({ row: openId, scroll: listScroll.current })
    setOpenId(null)
    setChange(null)
    setError('')
  }
  const ask = (action) => {
    form.current++
    setChange({ action, id: shown.id })
    setName(shown.name)
    setError('')
    setJumping(false)
  }
  const cancel = () => {
    if (busy || !change) return
    form.current++
    setFocusTo({ to: change.action })
    setChange(null)
    setError('')
    if (change.action === 'delete' && !quiet()) {
      setFrame(0)
      setJumping(true)
    }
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
    if (created) {
      if (!quiet()) {
        setShelfStates(current => ({ ...current, [pet.id]: 'done' }))
        setNewcomer(pet.id)
      }
      setFocusTo({ row: pet.id })
    }
  }

  const wave = (id) => {
    const now = Date.now()
    if (quiet() || newcomer === id || Object.hasOwn(shelfStates, id) || now - (lastWave.current.get(id) ?? -Infinity) < 8000) return
    lastWave.current.set(id, now)
    setShelfStates(current => ({ ...current, [id]: 'poked' }))
  }
  const stopShelfPose = (id) => setShelfStates(current => {
    const next = { ...current }
    delete next[id]
    return next
  })
  const previewPose = (id) => {
    if (change) return
    clearTimeout(previewEnter.current)
    clearTimeout(previewReturn.current)
    if (hovered !== null) setHovered(id)
    else previewEnter.current = setTimeout(() => setHovered(id), 120)
  }
  const leavePose = () => {
    clearTimeout(previewEnter.current)
    clearTimeout(previewReturn.current)
    previewReturn.current = setTimeout(() => setHovered(null), 300)
  }
  const pinPose = (id) => {
    if (busy) return
    clearTimeout(previewEnter.current)
    clearTimeout(previewReturn.current)
    if (change) {
      form.current++
      setChange(null)
      setError('')
    }
    setHovered(null)
    setJumping(false)
    setPinned(id)
    if (ONCE.includes(id)) setFrame(0)
  }

  // Create focuses the new pet's row (focusHatched); Edit hands focus back to its Edit button (the studio's own close).
  const studioLayer = studio !== null && manage ? h(PetStudio, {
    key: 'studio', trigger: studio.trigger, petId: studio.petId, theme: roster.prefs?.theme,
    focusHatched: studio.petId === undefined, onClose: () => setStudio(null), onHatch: hatch,
  }) : null
  const noteLine = note ? h('p', { key: 'note', className: 'bt-set-hint', role: 'status' }, note) : null
  const actionRef = key => (node) => { actionButtons.current[key] = node }

  if (shown !== undefined) {
    const mode = backdrop === 'stage' ? null : themeFor(roster.prefs?.theme)[backdrop]
    const actionGroup = manage && !change ? h('div', { className: 'bt-actions', role: 'group', 'aria-label': shown.name },
      h('button', { ref: actionRef('edit'), type: 'button', className: 'bt-soft bt-soft-sm bt-pets-primary',
        onClick: event => setStudio({ trigger: event.currentTarget, petId: shown.id }) }, t('Edit')),
      h('button', { ref: actionRef('rename'), type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => ask('rename') }, t('Rename')),
      h('button', { ref: actionRef('delete'), type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => ask('delete') }, t('Delete'))) : null
    return [
      titleHeader({ key: 'title', title: t('Pets') }),
      h('div', { key: 'pet', ref: viewRef, className: 'bt-app-sub', 'data-pet-view': shown.id, onKeyDown: onViewKeyDown },
        h('div', { className: 'bt-app-sub-head' },
          h('button', { ref: backButton, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back'), onClick: closePet }, h(ChevronLeftIcon)),
          h('h3', null, shown.name), actionGroup),
        manage && change ? h(PetLibraryForm, { change, name, setName, busy, error, onSubmit: submit, onCancel: cancel }) : null,
        // The list's load error, here too (a failed refresh keeps this view); "Try again" hands focus to Back.
        loadError ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, loadError) : null,
        loadError ? h('div', { className: 'bt-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setLoadError(''); setFocusTo({ to: 'back' }); void load() } }, t('Try again'))) : null,
        h(PetStage, {
          ...scrub, className: 'bt-pet-hero', tabIndex: 0, 'aria-label': poseLabel, mood: row, backdrop,
          style: mode ? {
            background: mode.bg, color: mode.text, '--pet-proof-card': mode.card, '--pet-proof-selected': mode.bubble,
            '--bt-ink': mode.text, '--bt-accent': mode.accent,
          } : undefined,
        },
        h('div', { className: 'bt-pet-hero-top' },
          h('span', { className: 'bt-pstage-tag' }, poseLabel),
          h(Segmented, { label: t('Stage'), value: backdrop },
            [['stage', t('Stage')], ['light', t('On light')], ['dark', t('On dark')]].map(([id, label]) =>
              h('button', { key: id, type: 'button', 'aria-pressed': id === backdrop, onClick: () => setBackdrop(id) }, label)))),
        h(StagePet, { row, frame, size: 214, dip }, h(PetSprite, {
          pet: served, size: 214, live: true, ...poseProps, frame,
          gaze: animation === 'idle' && !scrubbing && !quiet() && change?.action !== 'delete',
          look: heroLook,
        })),
        h('div', { className: 'bt-pet-dots', 'aria-hidden': true }, Array.from({ length }, (_, index) =>
          h('i', { key: index, 'data-current': index === frame || undefined })))),
        shown.description ? h('p', { className: 'bt-pet-description' }, shown.description) : null,
        h('div', { className: 'bt-pet-deck' }, animations.map(([id, label, play]) =>
          h('button', {
            key: id, type: 'button', 'data-animation': id, 'aria-pressed': id === pinned,
            onPointerEnter: () => previewPose(id), onPointerLeave: leavePose,
            onClick: () => pinPose(id),
          },
            h(PetSprite, { key: `${id}:${plays[id] ?? 0}`, pet: served, size: 54, live: lively, ...play,
              frame: lively ? undefined : STILL[id] ?? 0,
              onOnce: () => setPlays(current => ({ ...current, [id]: (current[id] ?? 0) + 1 })) }),
            h('span', null, label)))),
        noteLine),
      studioLayer,
    ]
  }
  const drawingStatus = manage && drawing ? h('span', { className: 'bt-plist-copy', role: 'status' }, t('Drawing…')) : null
  const section = pets !== null || !loadError
  const stageArt = [h('span', { key: 'glow', className: 'bt-plist-glow' }), h('span', { key: 'shadow', className: 'bt-plist-shadow' })]
  const painterTile = section && drawingStatus ? h('div', { key: 'painter', className: 'bt-plist-tile bt-plist-painter-tile' },
    h('span', { className: 'bt-plist-window' },
      h('span', { className: 'bt-plist-painter', 'aria-hidden': true }, h('i'), h('i'), h('i'), h('i'),
        h('img', { src: markArt(44), width: 44, height: 44, alt: '', draggable: false }))),
    h('div', { className: 'bt-plist-caption' }, drawingStatus)) : null
  return [
    titleHeader({ key: 'title', title: t('Pets') }),
    h('div', { key: 'list', className: 'bt-pets-list' },
      h('div', { className: 'bt-plist-bar' },
        section ? h('h3', null, t('Your pets')) : null,
        manage ? h('div', { className: 'bt-plist-create' },
          h('button', { ref: createButton, type: 'button', className: 'bt-plist-control bt-plist-primary', 'aria-busy': drawing || undefined,
            onClick: event => setStudio({ trigger: event.currentTarget, petId: undefined }) }, h(PlusIcon), t('Create')),
          section ? null : drawingStatus) : null),
      note ? h('div', { className: 'bt-plist-strip' }, h('p', { className: 'bt-plist-copy', role: 'status' }, note)) : null,
      loadError ? h('div', { className: 'bt-plist-strip bt-plist-error' },
        h('p', { className: 'bt-plist-copy', role: 'alert' }, loadError),
        h('button', { type: 'button', className: 'bt-plist-control',
          onClick: () => { setLoadError(''); if (manage) setFocusTo({ to: 'create' }); void load() } }, t('Try again'))) : null,
      section && pets === null ? h('p', { className: 'bt-plist-copy bt-plist-loading', role: 'status' }, t('Loading…')) : null,
      section && pets === null ? h('div', { className: 'bt-plist-grid' },
        [0, 1, 2, 3].map(key => h('div', { key, className: 'bt-plist-tile bt-plist-ghost', 'aria-hidden': true }, h('span', { className: 'bt-plist-window' }))),
        painterTile) : null,
      pets?.length === 0 ? h('div', { className: 'bt-plist-tile bt-plist-empty' },
        h('span', { className: 'bt-plist-window', 'aria-hidden': true }, h('span', { className: 'bt-plist-actor' }, stageArt)),
        h('span', { className: 'bt-plist-caption' }, t('No pets yet.'))) : null,
      pets?.length === 0 && painterTile ? h('div', { className: 'bt-plist-grid' }, painterTile) : null,
      pets?.length ? h('div', { className: 'bt-plist-grid' },
        pets.map((pet, index) => {
          const state = quiet() || !Object.hasOwn(shelfStates, pet.id) ? 'idle' : shelfStates[pet.id]
          const [shownFrame, shownRow] = Object.hasOwn(shelfFrames, pet.id) ? shelfFrames[pet.id] : [0, 'idle']
          const [shadowScale, shadowOpacity] = cardShadow(shownRow, shownFrame)
          const look = newIndex >= 0 && newIndex !== index && !quiet() ? (index < newIndex ? 4 : 12) : undefined
          const nameId = `${uid}-${pet.id}-name`
          const descriptionId = pet.description ? `${uid}-${pet.id}-description` : undefined
          return h('button', {
            key: pet.id, type: 'button', className: 'bt-plist-tile bt-plist-card', 'data-pet-row': pet.id,
            'aria-labelledby': nameId, 'aria-describedby': descriptionId,
            'data-arriving': newcomer === pet.id ? '' : undefined,
            style: { '--shadow-scale': shadowScale, '--shadow-opacity': shadowOpacity },
            onClick: () => openPet(pet.id),
            onPointerEnter: (event) => { if (event.pointerType !== 'touch') wave(pet.id) }, onFocus: () => wave(pet.id),
            onPointerMove: moveKeyLight, onPointerLeave: resetKeyLight,
            onKeyDown: pressKey, onKeyUp: releaseKey, onBlur: releaseKey,
            ref: (node) => { if (node) rows.current.set(pet.id, node); else rows.current.delete(pet.id) },
          },
          h('span', { className: 'bt-plist-window', 'aria-hidden': true },
            h('span', { className: 'bt-plist-actor' }, stageArt,
              h(PetSprite, {
                key: 'pet', pet: servedPet(pet), fluid: true, state, live: true, gaze: !quiet(), look,
                delay: state === 'idle' ? index * 180 : 0,
                onOnce: () => stopShelfPose(pet.id),
                onFrame: (frame, row) => setShelfFrames(current => (current[pet.id]?.[0] === frame && current[pet.id]?.[1] === row
                  ? current : { ...current, [pet.id]: [frame, row] })),
              }))),
          h('span', { className: 'bt-plist-caption' },
            h('span', { className: 'bt-plist-name', id: nameId }, pet.name),
            pet.description ? h('span', { className: 'bt-plist-desc', id: descriptionId }, pet.description) : null))
        }),
        painterTile) : null),
    studioLayer,
  ]
}
