import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, CloseIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { reducedMotion, Segmented } from './motion.js'
import { PetSprite } from './pet.js'
import { petStudio, REFERENCE_TYPES, studioPreview, studioReference } from './pet-studio-api.js'
import { StudioPicker } from './pet-studio-picker.js'
import { STORAGE } from './storage.js'
import { allThemes } from './themes.js'

const SOURCE_KEY = 'bt-pet-studio-source'
const READER_KEY = 'bt-pet-studio-reader'
const WINDOWS = "Codex drawing isn't available on Windows yet."
const CHECKING = 'Checking…'
const UNCHECKED = 'Not checked here yet'
const TERMINAL = new Set(['done', 'failed', 'cancelled'])
const PHASES = {
  queued: 'Drawing the poses', drawing: 'Drawing the poses', 'cutting-out': 'Cutting out',
  animating: 'Animating', checking: 'Checking',
}
const POSES = [
  ['Idle', 'idle'], ['Waving', 'poked'], ['Jumping', 'done'], ['Failed', 'failed'],
  ['Running', 'working'], ['Sleep', 'sleeping'], ['Look', 'idle'],
]
const pause = () => new Promise(resolve => setTimeout(resolve, 200))

function remembered(key) {
  try { return localStorage.getItem(key) } catch { return null }
}

function themeFor(id) {
  const themes = allThemes()
  try { id ??= JSON.parse(remembered(STORAGE.prefs))?.theme } catch { /* A saved theme is optional. */ }
  return Object.hasOwn(themes, id) ? themes[id] : themes.deepseek
}

function segments(label, value, options, pick, disabled = false) {
  return h(Segmented, { label: t(label), value }, options.map(([id, text]) => h('button', {
    key: id, type: 'button', disabled, 'aria-pressed': id === value, onClick: () => pick(id),
  }, t(text))))
}

function defaultModel(rows, rememberedId, usable) {
  return rows.find(row => row.id === rememberedId && (row[usable] || row.pending))?.id
    ?? rows.find(row => row[usable])?.id ?? ''
}

function replaceProvider(rows, belongs, updated) {
  const byId = new Map(updated.map(row => [row.id, row]))
  return rows.flatMap(row => {
    if (!belongs(row)) return [row]
    const next = byId.get(row.id)
    byId.delete(row.id)
    return next ? [{ ...next, ...(row.note ? { note: row.note } : {}) }] : []
  }).concat([...byId.values()])
}

function useStudioLists() {
  const [lists, setLists] = useState({ sources: [], readers: [], loading: true, error: '' })
  const requests = useRef(new Map())

  const request = async (key, payload, success, failure) => {
    requests.current.get(key)?.abort()
    const controller = new AbortController()
    requests.current.set(key, controller)
    try {
      const reply = await petStudio('sources', payload, controller.signal)
      if (!controller.signal.aborted) success(reply)
    } catch (error) {
      if (!controller.signal.aborted) failure(error)
    } finally {
      if (requests.current.get(key) === controller) requests.current.delete(key)
    }
  }

  const setProvider = (list, belongs, rows) => setLists(current => ({
    ...current, [list]: replaceProvider(current[list], belongs, rows),
  }))
  const setProviderState = (list, belongs, pending) => setLists(current => ({
    ...current,
    [list]: current[list].map(row => belongs(row) ? {
      ...row, state: pending ? CHECKING : UNCHECKED, pending, retry: !pending,
    } : row),
  }))

  const checkProvider = (check, provider) => {
    const list = check === 'draw' ? 'sources' : 'readers'
    const belongs = row => provider === (check === 'draw' ? row.id : row.provider)
    setProviderState(list, belongs, true)
    void request(check + '/' + provider, { check, provider },
      view => setProvider(list, belongs, view[list]), () => setProviderState(list, belongs, false))
  }

  const load = () => {
    setLists(current => ({ ...current, error: '', loading: true }))
    void request('quick', { quick: true }, ({ sources, readers }) => {
      setLists({ sources, readers, error: '', loading: false })
      for (const row of sources) if (row.pending) checkProvider('draw', row.id)
      for (const provider of new Set(readers.filter(row => row.pending).map(row => row.provider))) checkProvider('read', provider)
    }, error => setLists(current => ({ ...current, loading: false, error: error.message })))
  }

  useEffect(() => {
    const active = requests.current
    load()
    return () => {
      for (const controller of active.values()) controller.abort()
      active.clear()
    }
  }, [])

  const retry = (check, provider) => {
    if (!provider) load()
    else if (check === 'read' || provider.startsWith('acp-')) checkProvider(check, provider)
    else {
      const belongs = row => row.id === provider
      setProviderState('sources', belongs, true)
      void request('key/' + provider, { quick: true },
        ({ sources }) => setProvider('sources', belongs, sources.filter(belongs)),
        () => setProviderState('sources', belongs, false))
    }
  }
  return { ...lists, retry }
}

export function PetStudio({ trigger, theme, onClose, onHatch, petId }) {
  const { sources, readers, loading, error: listsError, retry } = useStudioLists()
  const [lastSource] = useState(() => remembered(SOURCE_KEY))
  const [lastReader] = useState(() => remembered(READER_KEY))
  const [pickedSource, setSource] = useState('')
  const [pickedReader, setReader] = useState('')
  const touchedSource = useRef(false)
  const touchedReader = useRef(false)
  const source = touchedSource.current ? pickedSource : defaultModel(sources, lastSource, 'draws')
  const reader = touchedReader.current ? pickedReader : defaultModel(readers, lastReader, 'reads')
  const [brief, setBrief] = useState(null)
  const [prompt, setPrompt] = useState('')
  const [style, setStyle] = useState('freeform')
  const [count, setCount] = useState(2)
  const [refs, setRefs] = useState([])
  const [concepts, setConcepts] = useState([])
  const [chosen, setChosen] = useState(null)
  const [change, setChange] = useState('')
  const [busy, setBusy] = useState(petId !== undefined)
  const [job, setJob] = useState(null)
  const [error, setError] = useState('')
  const [askDiscard, setAskDiscard] = useState(false)
  const [preview, setPreview] = useState(null)
  const [pose, setPose] = useState('Idle')
  const [flash, setFlash] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [exportToCodex, setExportToCodex] = useState(false)
  const layer = useRef(null)
  const closeButton = useRef(null)
  const keepEditing = useRef(null)
  const fileInput = useRef(null)
  const conceptGrid = useRef(null)
  const draft = useRef(null)
  const working = useRef(false)
  const unsaved = useRef(false)
  const saved = useRef(false)
  const alive = useRef(true)
  const readRequest = useRef(null)
  const savedSheetConcept = useRef(null)

  useLayoutEffect(() => {
    closeButton.current?.focus()
    return () => { trigger?.focus() }
  }, [trigger])
  useLayoutEffect(() => { if (askDiscard) keepEditing.current?.focus() }, [askDiscard])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      readRequest.current?.abort()
      if (!saved.current) void draft.current?.then(({ draftId }) => petStudio('discard', { draftId })).catch(() => {})
    }
  }, [])
  useEffect(() => () => {
    if (preview) {
      URL.revokeObjectURL(preview.pet.sheet)
      URL.revokeObjectURL(preview.pet.sleep)
    }
  }, [preview])

  const activeConcept = concepts.find(concept => concept.id === chosen)
  const windows = !sources.some(row => row.draws) && sources.some(row => row.state === WINDOWS)

  const draftOf = () => draft.current ??= (petId === undefined ? petStudio('start') : petStudio('edit', { id: petId })).catch(error => {
    draft.current = null
    throw error
  })
  const perform = async action => {
    if (working.current) return
    working.current = true
    setBusy(true)
    setError('')
    try { await action() } catch (error) {
      if (alive.current) setError(error.message)
    } finally {
      working.current = false
      if (alive.current) setBusy(false)
    }
  }
  useEffect(() => {
    if (petId === undefined) return
    void perform(async () => {
      const { pet, concept, prompt, style } = await draftOf()
      if (!alive.current) return
      setConcepts([concept])
      setChosen(concept.id)
      savedSheetConcept.current = concept.id
      setName(pet.name)
      setDescription(pet.description)
      setPrompt(prompt)
      setStyle(style ?? 'freeform')
    })
  }, [petId])
  const close = () => {
    if (saved.current) return
    if (unsaved.current) setAskDiscard(true)
    else onClose()
  }
  const resume = () => {
    setAskDiscard(false)
    closeButton.current?.focus()
  }

  const onKeyDown = event => {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      if (askDiscard) resume()
      else close()
      return
    }
    if (event.key === 'Tab') {
      const focusable = [...layer.current.querySelectorAll('button, input, select, textarea, [tabindex]')]
        .filter(node => !node.disabled && node.tabIndex >= 0 && !node.closest('[hidden]'))
      const last = focusable.length - 1
      const index = focusable.indexOf(event.target)
      if (index < 0 || index === (event.shiftKey ? 0 : last)) {
        event.preventDefault()
        focusable[event.shiftKey ? last : 0]?.focus()
      }
      return
    }
    if (!event.target.dataset.concept || !event.key.startsWith('Arrow')) return
    const tiles = [...conceptGrid.current.querySelectorAll('[data-concept]')]
    const index = tiles.indexOf(event.target)
    const row = tiles.filter(tile => tile.offsetTop === event.target.offsetTop)
    const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -row.length, ArrowDown: row.length }[event.key]
    if (offset === undefined) return
    event.preventDefault()
    const next = tiles[Math.max(0, Math.min(index + offset, tiles.length - 1))]
    setChosen(next.dataset.concept)
    next.focus()
  }

  const addRefs = files => perform(async () => {
    if (!files.length) return
    const { draftId, limits } = await draftOf()
    if (files.length + refs.length > limits.references) throw new Error(t('A draft can hold up to four references.'))
    for (const file of files) {
      const fields = await studioReference(file, limits.referenceBytes)
      if (!alive.current) return
      const { refs } = await petStudio('reference', { draftId, ...fields })
      if (alive.current) setRefs(refs)
    }
  })
  const removeRef = id => perform(async () => {
    const { draftId } = await draftOf()
    const reply = await petStudio('reference', { draftId, remove: id })
    if (alive.current) setRefs(reply.refs)
  })

  const read = () => perform(async () => {
    const { draftId } = await draftOf()
    if (!alive.current) return
    const controller = new AbortController()
    readRequest.current = controller
    try {
      const { brief } = await petStudio('read', { draftId, source: reader }, controller.signal)
      if (!alive.current) return
      try { localStorage.setItem(READER_KEY, reader) } catch { /* Storage is optional. */ }
      setName(brief.name)
      setDescription(brief.description)
      setStyle(brief.style)
      setBrief({ colors: brief.colors.join(', '), features: brief.features.join('\n') })
      unsaved.current = true
    } finally { readRequest.current = null }
  })

  const stop = async () => {
    if (!job?.jobId) return
    try {
      await petStudio('cancel', { draftId: job.draftId, jobId: job.jobId })
    } catch (error) { if (alive.current) setError(error.message) }
  }

  const showPreview = ({ preview, report }) => {
    setPreview({ pet: studioPreview(preview), report })
    setPose('Idle')
    setFlash(!reducedMotion() && document.body.dataset.btMotion !== 'quiet')
  }

  const useSavedPoses = () => perform(async () => {
    const { draftId } = await draftOf()
    if (!alive.current) return
    unsaved.current = true
    setJob({ draftId, step: 'sheet', phase: 'cutting-out' })
    try {
      const result = await petStudio('compose', { draftId })
      if (alive.current) showPreview(result)
    } finally {
      if (alive.current) setJob(null)
    }
  })

  const draw = step => perform(async () => {
    const { draftId } = await draftOf()
    if (!alive.current) return
    unsaved.current = true
    const fields = step === 'concepts' ? { prompt, style, count, ...(brief ? { brief: {
      name, description, style, colors: brief.colors.split(/[\s,]+/).filter(Boolean),
      features: brief.features.split('\n').map(value => value.trim()).filter(Boolean),
    } } : {}) }
      : step === 'refine' ? { prompt: change, from: chosen } : { from: chosen }
    if (step === 'sheet') {
      setPreview(null)
      setFlash(false)
      savedSheetConcept.current = null
    }
    setJob({ draftId, step, phase: 'queued', started: Date.now() })
    try {
      const { jobId } = await petStudio('draw', { draftId, step, source, ...fields })
      if (!alive.current) return
      try { localStorage.setItem(SOURCE_KEY, source) } catch { /* Storage is optional. */ }
      const pending = { draftId, jobId, step, started: Date.now(), phase: 'queued' }
      setJob(pending)
      let seen = 0, partial
      const progress = () => petStudio('progress', { draftId, jobId, seen })
      while (alive.current) {
        const view = await progress()
        if (!alive.current) return
        seen += view.partials.length
        partial = view.partials.at(-1)?.image ?? partial
        if (view.results.length) {
          const index = step === 'refine' ? concepts.findIndex(concept => concept.id === chosen) + 1 : concepts.length
          setConcepts([...concepts.slice(0, index), ...view.results, ...concepts.slice(index)])
          setChosen(current => current ?? view.results[0].id)
        }
        if (view.error) throw new Error(hostText(view.error))
        if (view.phase === 'done') break
        if (TERMINAL.has(view.phase)) return
        setJob({ ...pending, phase: view.phase, partial, elapsed: (Date.now() - (view.started ?? pending.started)) / 1000 })
        await pause()
      }
      if (step !== 'sheet' || !alive.current) return
      setJob({ ...pending, phase: 'cutting-out', elapsed: 0 })
      const assembly = petStudio('compose', { draftId }).then(value => ({ value }), error => ({ error }))
      while (alive.current) {
        const result = await Promise.race([assembly, pause().then(() => null)])
        if (!alive.current) return
        if (result) {
          if (result.error) throw result.error
          showPreview(result.value)
          return
        }
        const view = await progress()
        if (alive.current && ['cutting-out', 'animating', 'checking'].includes(view.phase)) {
          setJob({ ...pending, phase: view.phase, elapsed: (Date.now() - (view.started ?? pending.started)) / 1000 })
        }
      }
    } finally { if (alive.current) setJob(null) }
  })
  const hatch = () => perform(async () => {
    const { draftId } = await draftOf()
    const { pet, exported } = await petStudio('save', { draftId, name, description, exportToCodex })
    saved.current = true
    if (alive.current) await onHatch(pet, exported?.ok === false ? hostText(exported.error) : undefined)
  })

  const elapsed = t('{seconds} s', { seconds: Math.max(0, Math.floor(job?.elapsed ?? 0)) })
  const stopLink = job?.jobId ? h('button', { type: 'button', className: 'bt-cs-link', onClick: () => void stop() }, t('Stop')) : null
  const canDraw = sources.some(row => row.id === source && row.draws) && !busy
  const canDescribe = (brief ? !!name.trim() && !!description.trim() : !!prompt.trim()) && canDraw
  const showGaze = pose === 'Idle' || pose === 'Look'
  const spriteState = POSES.find(([label]) => label === pose)[1]
  const conceptTile = concept => h('button', {
    key: concept.id, type: 'button', className: 'bt-cs-tile', 'data-concept': concept.id,
    'data-focus': concept.id === chosen || undefined, 'aria-pressed': concept.id === chosen,
    onClick: () => setChosen(concept.id),
  },
  h('span', { className: 'bt-cs-face' }, h('img', { className: 'bt-cs-poster', src: concept.image, alt: t('Concept {number}', { number: concepts.indexOf(concept) + 1 }) })),
  concept.id === chosen ? h('span', { className: 'bt-cs-p1', 'aria-hidden': true }, 'P1') : null)

  const references = h('section', { className: 'bt-cs-sec' },
    h('h3', { className: 'bt-cs-label' }, t('References')),
    h('button', { type: 'button', className: 'bt-cs-browse', disabled: busy,
      onClick: () => fileInput.current?.click(), onDragOver: event => event.preventDefault(),
      onDrop: event => { event.preventDefault(); void addRefs([...event.dataTransfer.files]) },
    }, h('span', { className: 'bt-cs-browse-title' }, t('Add images'))),
    h('input', { ref: fileInput, type: 'file', hidden: true, multiple: true, accept: REFERENCE_TYPES,
      onChange: event => { const files = [...event.target.files]; event.target.value = ''; void addRefs(files) } }),
    h('p', { className: 'bt-cs-note' }, t('Up to 4 images. They go only to the model you choose.')),
    refs.length ? h('div', { className: 'bt-cs-grid' }, refs.map(ref => h('div', { className: 'bt-cs-tile', key: ref.id },
      h('span', { className: 'bt-cs-face' }, h('img', { className: 'bt-cs-poster', src: ref.thumb, alt: t('Reference image') })),
      h('button', { type: 'button', className: 'bt-icon-btn', disabled: busy, 'aria-label': t('Remove reference'), onClick: () => void removeRef(ref.id) }, h(CloseIcon))))) : null)
  const briefField = (label, control, fields) => h('label', { className: 'bt-field' },
    h('span', { className: 'bt-field-label' }, t(label)),
    h(control, { className: 'bt-input', 'aria-label': t(label), disabled: busy, ...fields }))
  const translatedRead = t('Read images')
  const readLabel = translatedRead === 'Read images' ? 'Read' : translatedRead
  const describe = h('section', { className: 'bt-cs-sec' },
    brief ? h(Fragment, null,
      briefField('Name', 'input', { maxLength: 60, value: name, onChange: event => setName(event.target.value) }),
      briefField('Description', 'textarea', { maxLength: 240, rows: 3, value: description, onChange: event => setDescription(event.target.value) }),
      briefField('Colors', 'input', { maxLength: 72, value: brief.colors,
        onChange: event => setBrief({ ...brief, colors: event.target.value }) }),
      briefField('Features', 'textarea', { maxLength: 647, rows: 3, value: brief.features,
        onChange: event => setBrief({ ...brief, features: event.target.value }) }))
    : h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Describe your character')),
      h('textarea', { className: 'bt-input', 'aria-label': t('Describe your character'), rows: 3, value: prompt,
        onChange: event => setPrompt(event.target.value) })),
    segments('Style', style, [['freeform', 'Freeform'], ['clay', 'Automagik clay']], setStyle, busy),
    references,
    h(StudioPicker, {
      label: 'Read with', rows: readers, value: reader, loading, error: listsError, layer, disabled: busy,
      onPick: id => { touchedReader.current = true; setReader(id) },
      onRetry: provider => retry('read', provider),
    }),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm',
      disabled: busy || !refs.length || !readers.some(row => row.id === reader && row.reads),
      onClick: () => void read() }, readLabel),
    h('div', { className: 'bt-cs-label' }, t('Concepts')),
    segments('Concepts', count, [[1, '1'], [2, '2'], [3, '3']], setCount, busy))

  const pick = h(Fragment, null,
    h('section', { className: 'bt-cs-sec' },
      h('h3', { className: 'bt-cs-label' }, t('Concepts')),
      h('div', { className: 'bt-cs-grid', ref: conceptGrid }, concepts.map(conceptTile),
        job && job.step !== 'sheet' ? h('div', { className: 'bt-cs-tile' },
          job.partial ? h('img', { className: 'bt-cs-poster', src: job.partial, alt: t('Drawing in progress') }) : null,
          h('span', { className: 'bt-cs-tile-name', role: 'status' }, t('Drawing…'), ' ', elapsed),
          stopLink) : null)),
    concepts.length ? h('section', { className: 'bt-cs-sec' },
      h('label', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Change it')),
        h('textarea', { className: 'bt-input', rows: 2, value: change, onChange: event => setChange(event.target.value) })),
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canDraw || !chosen || !change.trim(), onClick: () => void draw('refine') }, t('Redraw')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canDescribe, onClick: () => void draw('concepts') }, t('Draw more')))) : null)

  const variants = preview && themeFor(theme)
  const previewCards = preview && h(Fragment, null,
    segments('Preview', pose, POSES.map(([label]) => [label, label]), setPose),
    [['On light', variants.light], ['On dark', variants.dark]].map(([label, mode]) =>
      h('section', { key: label, className: 'bt-cs-sec bt-cs-proof' },
        h('h3', { className: 'bt-cs-label' }, t(label)),
        h('div', { className: 'bt-cs-proof-art', style: { background: mode.bg, color: mode.text } },
          [[48, 'Sidebar size'], [256, 'Stage size']].map(([size, caption]) =>
            h('div', { key: size }, h(PetSprite, { pet: preview.pet, size, state: spriteState, live: true, gaze: pose === 'Look', key: pose }),
              h('div', null, t(caption))))))),
    h('ul', { className: 'bt-cs-checks' }, preview.report.map(line =>
      h('li', { className: 'bt-note', key: line.id }, line.ok ? h(CheckIcon) : null, t(line.text)))),
    h('div', { className: 'bt-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canDraw, onClick: () => void draw('sheet') }, t('Redo the poses')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { setPreview(null); setFlash(false) } }, t('Back to concepts'))),
    h('label', { className: 'bt-field' }, h('span', { className: 'bt-field-label' }, t('Name')),
      h('input', { className: 'bt-input', 'aria-label': t('Name'), maxLength: 60, value: name, onChange: event => setName(event.target.value) })),
    h('label', { className: 'bt-field' }, h('span', { className: 'bt-field-label' }, t('Description')),
      h('textarea', { className: 'bt-input', rows: 2, maxLength: 240, value: description, onChange: event => setDescription(event.target.value) })),
    h('label', { className: 'bt-note' },
      h('input', { type: 'checkbox', checked: exportToCodex, onChange: event => setExportToCodex(event.target.checked) }),
      t("Also add to Codex's pets")))

  const picking = concepts.length > 0 || !!job
  const hasSavedPoses = !!chosen && chosen === savedSheetConcept.current
  const primary = preview
    ? { label: 'Hatch', enabled: !busy && !!name.trim(), act: hatch }
    : concepts.length
      ? { label: 'Bring it to life', enabled: !busy && (hasSavedPoses || (canDraw && !!chosen)),
          act: hasSavedPoses ? useSavedPoses : () => draw('sheet') }
      : { label: 'Draw', enabled: canDescribe, act: () => draw('concepts') }
  return createPortal(h('div', { className: 'bt-cs-layer bt-cs-studio', ref: layer, onKeyDown },
    h('div', { className: 'bt-scrim', onMouseDown: close }),
    h('div', { className: 'bt-cs', role: 'dialog', 'aria-modal': true, 'aria-label': t('Customized') },
      h('div', { className: 'bt-cs-stage', 'data-picking': flash || undefined },
        h('div', { className: 'bt-cs-spot', 'aria-hidden': true }),
        h('div', { className: 'bt-cs-floor', 'aria-hidden': true }),
        h('div', { className: 'bt-cs-fighter' }, preview
          ? h(PetSprite, { key: flash ? 'hatch' : pose, pet: preview.pet, size: 256, state: flash ? 'done' : spriteState,
            live: true, gaze: !flash && showGaze, onOnce: flash ? () => setFlash(false) : undefined })
          : activeConcept || job?.partial ? h('img', { src: activeConcept?.image ?? job.partial, alt: t('Character concept') }) : null),
        h('div', { className: 'bt-cs-plate' }, name.trim() ? h('div', { className: 'bt-cs-name' }, name.trim()) : null),
        job?.step === 'sheet' ? h(Fragment, null,
          h('p', { className: 'bt-cs-note', role: 'status', 'aria-live': 'polite' }, t(PHASES[job.phase]), ' ', elapsed), stopLink) : null,
        h('button', { type: 'button', className: 'bt-cs-go', disabled: !primary.enabled || askDiscard, onClick: () => void primary.act() }, t(primary.label))),
      h('div', { className: 'bt-cs-roster' },
        h('div', { className: 'bt-cs-head' },
          h('h2', { className: 'bt-cs-title' }, t('Customized')),
          h('button', { ref: closeButton, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: close }, h(CloseIcon))),
        h('div', { className: 'bt-cs-scroll' },
          askDiscard ? h('section', { className: 'bt-cs-sec' },
            h('p', { className: 'bt-note' }, t('Discard this character?')),
            h('div', { className: 'bt-actions' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onClose }, t('Discard')),
              h('button', { ref: keepEditing, type: 'button', className: 'bt-soft bt-soft-sm', onClick: resume }, t('Keep editing')))) : null,
          error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
          h(StudioPicker, {
            label: 'Draw with', rows: sources, value: source, loading, error: listsError, layer,
            onPick: id => { touchedSource.current = true; setSource(id) },
            onRetry: provider => retry('draw', provider),
          }),
          windows ? h('p', { className: 'bt-note' }, t(WINDOWS)) : null,
          sources.filter(row => row.note).map(row => h('p', { key: row.id, className: 'bt-note' }, t(row.note))),
          preview ? previewCards : picking ? pick : describe)))), document.body)
}

export const PET_STUDIO_CSS = `
.bt-cs-studio{z-index:63}
.bt-cs-studio .bt-cs-stage{overflow:auto}
.bt-cs-studio .bt-cs-fighter{flex:none}
.bt-cs-studio .bt-cs-fighter img{display:block;width:min(256px,100%);height:100%;object-fit:contain}
.bt-cs-studio textarea.bt-input{height:auto;resize:vertical}
.bt-cs-studio .bt-cs-tile .bt-cs-link{color:var(--bt-ink)}
.bt-cs-proof-art{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:center;gap:10px;text-align:center}
.bt-cs-checks{display:grid;gap:4px;margin:0;padding:0;list-style:none}
.bt-cs-checks li{display:flex;gap:6px;align-items:center}
.bt-cs-checks svg{width:16px;height:16px;flex:none}
.bt-cs-studio .bt-seg{flex-wrap:wrap}
.bt-cs-studio .bt-mp-row-hint{white-space:normal;max-width:55%;text-align:right}
body[data-bt-motion=quiet] .bt-cs-studio .bt-cs-stage[data-picking]:after{display:none}
@media (max-width:760px){.bt-cs-studio .bt-cs{grid-template-rows:minmax(0,1fr) minmax(0,1fr)}.bt-cs-studio .bt-cs-fighter{height:auto;margin-top:0}.bt-cs-studio .bt-cs-fighter img{height:auto;max-height:256px}}
`
