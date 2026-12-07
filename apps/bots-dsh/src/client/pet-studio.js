import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, CloseIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { LogoPaints } from './image-cell.js'
import { Segmented } from './motion.js'
import { directionOf, PetSprite, petRowOf, quiet } from './pet.js'
import { PET_STAGE_CSS, PetStage, StagePet, poseTimes, themeFor, usePoseClock, useScrub } from './pet-stage.js'
import { petStudio, REFERENCE_TYPES, studioPreview, studioReference } from './pet-studio-api.js'
import { StudioPicker, studioModels, useStudioReasoning } from './pet-studio-picker.js'

const MODEL_KEY = 'bt-pet-studio-model'
const LEGACY_READER_KEY = 'bt-pet-studio-reader'
const WINDOWS = "Codex drawing isn't available on Windows yet."
const CHECKING = 'Checking…'
const UNCHECKED = 'Not checked here yet'
const DRAWING_MARK_SIZE = 48
// Below this art box height the 48 px mark would sway out of the box (48 x 1.1034 = 52.97 px), so the
// drawing card shows its second painter instead.
const LARGE_MARK_ROOM = 53
// The second painter's mark, up to 90% of the art box: 47 px is the largest size the brand gives the 32 px
// drawing (clay-art.js), so a mark under 48 px never shows a larger drawing scaled down.
const DRAWING_MARK_NARROW = 47
// Cancel in the drawing card (a 16 px line with 2 px above and below) and the card's 4 px gap: kept free
// under the status line until Cancel arrives, so nothing in the card moves when it does.
const CANCEL_SLOT = 24
const TERMINAL = new Set(['done', 'failed', 'cancelled'])
const PHASES = {
  queued: 'Drawing the poses', drawing: 'Drawing the poses', 'cutting-out': 'Cutting out',
  animating: 'Animating', checking: 'Checking',
}
const PHASE_INDEX = { queued: 0, drawing: 0, 'cutting-out': 1, animating: 2, checking: 3 }
const POSES = [
  ['Idle', 'idle'], ['Waving', 'poked'], ['Jumping', 'done'], ['Failed', 'failed'],
  ['Running', 'working'], ['Sleep', 'sleeping'], ['Look', 'idle'],
]
const pause = (ms = 200) => new Promise(resolve => setTimeout(resolve, ms))

function remembered(key) {
  try { return localStorage.getItem(key) } catch { return null }
}

function segments(label, value, options, pick, disabled = false) {
  return h(Segmented, { label: t(label), value }, options.map(([id, text]) => h('button', {
    key: id, type: 'button', disabled, 'aria-pressed': id === value, onClick: () => pick(id),
  }, t(text))))
}

function rememberedChoice() {
  const stored = remembered(MODEL_KEY)
  if (stored === null) return { ref: remembered(LEGACY_READER_KEY) }
  try { return JSON.parse(stored) ?? {} } catch { return {} }
}

function rememberChoice(choice) {
  if (!choice?.ref) return
  try { localStorage.setItem(MODEL_KEY, JSON.stringify(choice)) } catch { /* Storage is optional. */ }
}

function defaultChoice(rows, remembered) {
  const prior = rows.find(row => row.id === remembered.ref && (row.draws || row.drawPending))
  if (prior) return { id: prior.id, effort: remembered.effort }
  const available = rows.find(row => row.draws) ?? rows.find(row => row.drawPending)
  return { id: available?.id }
}

let backgroundRun = null
const backgroundListeners = new Set()
function setBackgroundRun(run) {
  backgroundRun = run
  for (const listen of backgroundListeners) listen(!!run)
}

export function useBackgroundStudioDraw() {
  const [drawing, setDrawing] = useState(() => !!backgroundRun)
  useEffect(() => {
    backgroundListeners.add(setDrawing)
    setDrawing(!!backgroundRun)
    return () => { backgroundListeners.delete(setDrawing) }
  }, [])
  return drawing
}

function watchBackground(run) {
  if (backgroundRun === run) return
  setBackgroundRun(run)
  void (async () => {
    if (run.assembly) {
      await run.assembly
      return
    }
    const jobId = run.jobId ?? (await run.accepted)?.jobId
    while (jobId && backgroundRun === run) {
      const view = await petStudio('progress', { draftId: run.draftId, jobId })
      if (TERMINAL.has(view.phase)) {
        if (view.phase === 'done') rememberChoice(run.choice)
        return
      }
      await pause(1000)
    }
  })().catch(() => {}).finally(() => {
    if (backgroundRun === run) setBackgroundRun(null)
  })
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
  const [lists, setLists] = useState({ sources: [], readers: [], loading: true, error: '', errorPart: 'quick' })
  const requests = useRef(new Map())
  const seenDrawers = useRef(new Set())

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
    if (provider === 'acp-claude') {
      const isDrawer = row => row.id === provider
      const isReader = row => row.provider === provider
      setProviderState('sources', isDrawer, true)
      setProviderState('readers', isReader, true)
      void request('draw/' + provider, { check: 'draw', provider }, view => {
        setProvider('sources', isDrawer, view.sources)
        if (view.readers) setProvider('readers', isReader, view.readers)
      }, () => {
        setProviderState('sources', isDrawer, false)
        setProviderState('readers', isReader, false)
      })
      return
    }
    const list = check === 'draw' ? 'sources' : 'readers'
    const belongs = row => provider === (check === 'draw' ? row.id : row.provider)
    setProviderState(list, belongs, true)
    void request(check + '/' + provider, { check, provider },
      view => setProvider(list, belongs, view[list]), () => setProviderState(list, belongs, false))
  }

  const checks = (sources, readers) => {
    for (const row of sources) {
      if (!seenDrawers.current.has(row.id) && row.pending) checkProvider('draw', row.id)
      seenDrawers.current.add(row.id)
    }
    for (const provider of new Set(readers.filter(row => row.pending).map(row => row.provider))) {
      if (provider === 'acp-claude' && seenDrawers.current.has(provider)) continue
      checkProvider('read', provider)
    }
  }

  const loadCatalog = () => {
    setLists(current => ({ ...current, error: '', loading: true }))
    void request('catalog', { check: 'catalog' }, ({ sources, readers }) => {
      setLists(current => {
        const known = new Set(current.sources.map(row => row.id))
        return { ...current, sources: [...current.sources, ...sources.filter(row => !known.has(row.id))],
          readers: readers.map(row => current.readers.find(old => old.id === row.id &&
            old.provider === 'acp-claude' && !old.pending) ?? row), error: '', loading: false }
      })
      checks(sources, readers)
    }, error => setLists(current => ({ ...current, loading: false, error: error.message, errorPart: 'catalog' })))
  }

  const load = () => {
    seenDrawers.current.clear()
    setLists(current => ({ ...current, error: '', loading: true }))
    void request('quick', { quick: true }, ({ sources, readers, listing }) => {
      setLists({ sources, readers, error: '', errorPart: 'quick', loading: !!listing })
      checks(sources, readers)
      if (listing) loadCatalog()
    }, error => setLists(current => ({ ...current, loading: false, error: error.message, errorPart: 'quick' })))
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
    if (check === 'catalog') loadCatalog()
    else if (!provider) load()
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

export function PetStudio({ trigger, theme, onClose, onHatch, petId, focusHatched = false }) {
  const { sources, readers, loading, error: listsError, errorPart, retry } = useStudioLists()
  const [lastChoice, setLastChoice] = useState(rememberedChoice)
  const [picked, setPicked] = useState(null)
  const models = studioModels(sources, readers)
  const pickedValid = models.some(row => row.id === picked?.id && (row.draws || row.drawPending))
  const choice = pickedValid ? picked : defaultChoice(models, lastChoice)
  useEffect(() => {
    if (picked && !pickedValid && !loading) setPicked(null)
  }, [picked, pickedValid, loading])
  const selected = models.find(row => row.id === choice?.id)
  const reasoning = useStudioReasoning(selected)
  const effort = reasoning?.efforts?.some(level => level.id === choice?.effort) ? choice.effort : undefined
  const value = { id: choice?.id, effort }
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
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const [assemblyFailed, setAssemblyFailed] = useState(false)
  const [askDiscard, setAskDiscard] = useState(false)
  const [preview, setPreview] = useState(null)
  const [pose, setPose] = useState('Idle')
  const [flash, setFlash] = useState(false)
  const [details, showDetails] = useState(false)
  const [nameFocused, setNameFocused] = useState(false)
  const [proofLook, setProofLook] = useState(undefined)
  const [scrubbing, setScrubbing] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [exportToCodex, setExportToCodex] = useState(false)
  const layer = useRef(null)
  const closeButton = useRef(null)
  const keepEditing = useRef(null)
  const fileInput = useRef(null)
  const conceptGrid = useRef(null)
  const draft = useRef(null)
  const opening = useRef(null)
  const run = useRef(null)
  const keep = useRef(false)
  const working = useRef(false)
  const unsaved = useRef(false)
  const saved = useRef(false)
  const alive = useRef(true)
  const savedSheetConcept = useRef(null)
  const savedSheetJob = useRef(null)

  useLayoutEffect(() => {
    closeButton.current?.focus()
    return () => { if (!focusHatched || !saved.current) trigger?.focus() }
  }, [trigger, focusHatched])
  useLayoutEffect(() => { if (askDiscard) keepEditing.current?.focus() }, [askDiscard])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (!saved.current && run.current) {
        keep.current = true
        if (run.current.kind === 'draw') watchBackground(run.current)
      }
      if (!saved.current && !keep.current) {
        void draft.current?.then(({ draftId }) => petStudio('discard', { draftId })).catch(() => {})
      }
    }
  }, [])
  useEffect(() => () => {
    if (preview) {
      URL.revokeObjectURL(preview.pet.sheet)
      URL.revokeObjectURL(preview.pet.sleep)
    }
  }, [preview])

  const activeConcept = concepts.find(concept => concept.id === chosen)
  const revealing = flash && !quiet()
  const spriteState = revealing ? 'done' : POSES.find(([label]) => label === pose)[1]
  const proofRow = spriteState === 'sleeping' ? 'sleep' : petRowOf(spriteState)
  const [proofFrame, setProofFrame] = usePoseClock(preview ? proofRow : undefined, {
    running: !scrubbing, once: revealing, onOnce: () => setFlash(false),
  })
  const scrubProof = useScrub(poseTimes(proofRow).length, proofFrame, setProofFrame, setScrubbing)
  const lookAtPointer = (event) => {
    if (pose !== 'Look' || scrubbing || quiet()) return
    const box = event.currentTarget.getBoundingClientRect()
    setProofLook(directionOf(event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2))
  }
  const proofDirection = quiet() ? undefined : nameFocused ? 12 : pose === 'Look' && !scrubbing ? proofLook : undefined
  const chooseConcept = (id) => {
    setChosen(id)
    setAssemblyFailed(false)
  }
  const windows = !sources.some(row => row.draws) && sources.some(row => row.state === WINDOWS)

  const draftOf = async () => {
    await opening.current
    return draft.current ??= (petId === undefined ? petStudio('start') : petStudio('edit', { id: petId })).catch(error => {
      draft.current = null
      throw error
    })
  }
  const perform = async (action, restoring = false) => {
    if (!restoring) await opening.current
    if (!alive.current || working.current) return
    working.current = true
    setBusy(true)
    setError('')
    setAssemblyFailed(false)
    try { await action() } catch (error) {
      if (alive.current) setError(error.message)
    } finally {
      working.current = false
      if (alive.current) setBusy(false)
    }
  }
  useEffect(() => {
    if (petId !== undefined) {
      void perform(async () => {
        const { pet, concept, prompt, style, sheetJobId } = await draftOf()
        if (!alive.current) return
        setConcepts([concept])
        setChosen(concept.id)
        savedSheetConcept.current = concept.id
        savedSheetJob.current = sheetJobId
        setName(pet.name)
        setDescription(pet.description)
        setPrompt(prompt)
        setStyle(style ?? 'freeform')
      })
      return
    }
    const previous = backgroundRun
    opening.current = (async () => {
      if (previous?.accepted) await previous.accepted.catch(() => {})
      const view = await petStudio('start', { resume: true })
      if (!alive.current) return
      if (backgroundRun === previous && previous) setBackgroundRun(null)
      if (!view.draftId) return
      draft.current = Promise.resolve(view)
      restoreDraft(view, previous)
      if (view.reading) void perform(() => followRead(view), true)
      else if (view.job && !TERMINAL.has(view.job.phase)) {
        void perform(() => followJob({ ...view.job, kind: 'draw', draftId: view.draftId, choice: jobChoice(view.job),
          from: view.chosen, assembly: previous?.jobId === view.job.jobId ? previous.assembly : undefined }), true)
      } else if (view.job?.phase === 'done' && view.job.step === 'sheet' && view.sheet) {
        void perform(() => followAssembly({ ...view.job, kind: 'draw', draftId: view.draftId, choice: jobChoice(view.job),
          assembly: previous?.jobId === view.job.jobId ? previous.assembly : undefined }), true)
      } else if (view.job?.error) setError(hostText(view.job.error))
    })().catch(error => { if (alive.current) setError(error.message) })
  }, [petId])

  const close = () => {
    if (saved.current) return
    if (run.current) {
      keep.current = true
      if (run.current.kind === 'draw') watchBackground(run.current)
      onClose()
    } else if (unsaved.current) setAskDiscard(true)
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
        .filter(node => !node.disabled && node.tabIndex >= 0 && !node.closest('[hidden],[inert]'))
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
    chooseConcept(next.dataset.concept)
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

  const useBrief = brief => {
    setName(brief.name)
    setDescription(brief.description)
    setStyle(brief.style)
    setBrief({ colors: brief.colors.join(', '), features: brief.features.join('\n') })
  }

  const jobChoice = ({ source, model, effort }) => source
    ? { ref: model === undefined ? source : source + '/' + model, effort }
    : undefined

  const restoreDraft = (view, previous) => {
    setRefs(view.refs)
    setConcepts(view.concepts)
    setChosen(view.chosen ?? view.concepts[0]?.id ?? null)
    setAssemblyFailed(view.job?.phase === 'failed' && view.job?.step === 'sheet')
    setStyle(view.style ?? 'freeform')
    setPrompt(view.brief ? '' : view.prompt ?? '')
    if (view.brief) useBrief(view.brief)
    else if (view.pet) {
      setName(view.pet.name)
      setDescription(view.prompt ?? '')
    }
    if (view.sheet) {
      savedSheetConcept.current = view.chosen
      savedSheetJob.current = view.job?.jobId
    }
    const finished = view.job?.phase === 'done' ? jobChoice(view.job) : undefined
    const stored = rememberedChoice()
    const completed = previous?.draftId === view.draftId ? finished
      : !stored.ref ? finished ?? view.readChoice : undefined
    if (completed) rememberChoice(completed)
    setLastChoice(completed ?? stored)
    if (view.readError && !view.reading) setError(hostText(view.readError))
    unsaved.current = true
  }

  const read = () => perform(async () => {
    const { draftId } = await draftOf()
    if (!alive.current) return
    const selection = { ref: selected.id, effort }
    run.current = { kind: 'read', draftId }
    unsaved.current = true
    setReading(true)
    try {
      const { brief } = await petStudio('read', { draftId, source: selection.ref, effort })
      rememberChoice(selection)
      if (alive.current) { useBrief(brief); setLastChoice(selection) }
    } finally {
      run.current = null
      if (alive.current) setReading(false)
    }
  })

  const followRead = async ({ draftId }) => {
    run.current = { kind: 'read', draftId }
    setReading(true)
    try {
      while (alive.current) {
        const view = await petStudio('start', { resume: true })
        if (!alive.current || view.draftId !== draftId) return
        if (!view.reading) {
          if (view.readError) throw new Error(hostText(view.readError))
          if (view.brief) useBrief(view.brief)
          rememberChoice(view.readChoice)
          if (view.readChoice) setLastChoice(view.readChoice)
          return
        }
        await pause(1000)
      }
    } finally {
      run.current = null
      if (alive.current) setReading(false)
    }
  }

  const stop = async () => {
    const current = run.current
    if (!current || (current.kind === 'draw' && !current.jobId)) return
    try {
      await petStudio('cancel', { draftId: current.draftId, ...(current.jobId ? { jobId: current.jobId } : {}) })
    } catch (error) { if (alive.current) setError(error.message) }
  }

  const showPreview = ({ preview, report }) => {
    const reveal = !quiet()
    setPreview({ pet: studioPreview(preview), report, reveal })
    setAssemblyFailed(false)
    setNameFocused(false)
    setProofLook(undefined)
    setScrubbing(false)
    showDetails(false)
    setPose('Idle')
    setFlash(reveal)
  }

  const followAssembly = async pending => {
    const { draftId, jobId } = pending
    run.current = pending
    setJob({ ...pending, phase: 'cutting-out', elapsed: 0 })
    try {
      pending.assembly ??= petStudio('compose', { draftId }).then(value => ({ value }), error => ({ error }))
      while (alive.current) {
        const result = await Promise.race([pending.assembly, pause().then(() => null)])
        if (!alive.current) return
        if (result) {
          if (result.error) throw result.error
          showPreview(result.value)
          return
        }
        if (jobId) {
          const view = await petStudio('progress', { draftId, jobId })
          if (alive.current && ['cutting-out', 'animating', 'checking'].includes(view.phase)) {
            setJob({ ...pending, phase: view.phase, elapsed: (Date.now() - (view.started ?? pending.started)) / 1000 })
          }
        }
      }
    } catch (error) {
      if (alive.current) setAssemblyFailed(true)
      throw error
    } finally {
      run.current = null
      if (alive.current) setJob(null)
    }
  }

  const useSavedPoses = () => perform(async () => {
    const { draftId } = await draftOf()
    if (!alive.current) return
    unsaved.current = true
    await followAssembly({ kind: 'draw', draftId, jobId: savedSheetJob.current, step: 'sheet', started: Date.now() })
  })

  const followJob = async pending => {
    const { draftId, jobId, step, from } = pending
    run.current = pending
    setJob(pending)
    let seen = 0, partial
    try {
      if (pending.assembly) {
        await followAssembly(pending)
        return
      }
      while (alive.current) {
        const view = await petStudio('progress', { draftId, jobId, seen })
        if (!alive.current) return
        seen += view.partials.length
        partial = view.partials.at(-1)?.image ?? partial
        if (view.results.length) {
          setConcepts(current => {
            const results = new Set(view.results.map(concept => concept.id))
            const previous = current.filter(concept => !results.has(concept.id))
            const index = step === 'refine' ? previous.findIndex(concept => concept.id === from) + 1 : previous.length
            return [...previous.slice(0, index), ...view.results, ...previous.slice(index)]
          })
          setChosen(current => current ?? view.results[0].id)
        }
        if (view.error) throw new Error(hostText(view.error))
        if (view.phase === 'done') {
          rememberChoice(pending.choice)
          if (pending.choice) setLastChoice(pending.choice)
          if (step === 'sheet') {
            savedSheetConcept.current = from
            savedSheetJob.current = jobId
            await followAssembly(pending)
          }
          return
        }
        if (TERMINAL.has(view.phase)) return
        setJob({ ...pending, phase: view.phase, partial, elapsed: (Date.now() - (view.started ?? pending.started)) / 1000 })
        await pause()
      }
    } finally {
      run.current = null
      if (alive.current) setJob(null)
    }
  }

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
      savedSheetJob.current = null
    }
    const source = selected.source
    const model = selected.ref?.slice(source.length + 1)
    const pending = { kind: 'draw', draftId, step, from: fields.from, started: Date.now(), phase: 'queued',
      choice: { ref: selected.id, effort } }
    run.current = pending
    setJob(pending)
    try {
      pending.accepted = petStudio('draw', { draftId, step, source, model, effort, ...fields })
      const { jobId } = await pending.accepted
      pending.jobId = jobId
      if (alive.current) await followJob(pending)
    } finally {
      run.current = null
      if (alive.current) setJob(null)
    }
  })
  const hatch = () => perform(async () => {
    const { draftId } = await draftOf()
    const { pet, exported } = await petStudio('save', { draftId, name, description, exportToCodex })
    saved.current = true
    if (alive.current) await onHatch(pet, exported?.ok === false ? hostText(exported.error) : undefined)
  })

  const elapsed = t('{seconds} s', { seconds: Math.max(0, Math.floor(job?.elapsed ?? 0)) })
  const stopLink = job?.jobId || reading ? h('button', { type: 'button', className: 'bt-cs-link', onClick: () => void stop() }, t('Cancel')) : null
  const resolvingEffort = choice?.effort !== undefined && reasoning === undefined
  const canRead = refs.length > 0 && selected?.draws && selected.reads && !busy && !resolvingEffort
  const canDraw = selected?.draws && !busy && !resolvingEffort
  const readReason = !refs.length ? t('Add a reference image before reading.')
    : selected && !selected.reads ? t(selected.readState) : undefined
  const drawReason = selected && !selected.draws ? t(selected.drawState) : undefined
  const missingDescription = brief ? !name.trim() || !description.trim() : !prompt.trim()
  const canDescribe = !missingDescription && canDraw
  const descriptionHint = missingDescription && selected?.draws ? t('Describe your character') : undefined
  const emptyReason = !models.length && !loading && !listsError
    ? t(sources.find(row => /^(?:Sign in|Confirm|Update)/.test(row.state))?.state
      ?? 'Choose a drawing source that can draw and edit.') : undefined
  const conceptTile = concept => h('button', {
    key: concept.id, type: 'button', className: 'bt-cs-tile', 'data-concept': concept.id,
    'data-focus': concept.id === chosen || undefined, 'aria-pressed': concept.id === chosen,
    onClick: () => chooseConcept(concept.id),
  },
  h('span', { className: 'bt-cs-face' }, concept.image
    ? h('img', { className: 'bt-cs-poster', src: concept.image, alt: t('Concept {number}', { number: concepts.indexOf(concept) + 1 }) })
    : h('span', { className: 'bt-cs-note' }, hostText(concept.previewError))),
  concept.id === chosen ? h('span', { className: 'bt-cs-p1', 'aria-hidden': true }, 'P1') : null)

  const translatedRead = t('Read images')
  const readLabel = translatedRead === 'Read images' ? 'Read' : translatedRead
  const references = h('section', { className: 'bt-cs-sec bt-cs-card bt-cs-references' },
    h('div', { className: 'bt-cs-ref-head' },
      h('h3', { className: 'bt-cs-label' }, t('References')),
      h('p', { className: 'bt-cs-note' }, t('Up to 4 images. They go only to the model you choose.'))),
    h('div', { className: 'bt-cs-ref-bar' },
      h('button', { type: 'button', className: 'bt-cs-browse', disabled: busy,
        onClick: () => fileInput.current?.click(), onDragOver: event => event.preventDefault(),
        onDrop: event => { event.preventDefault(); void addRefs([...event.dataTransfer.files]) },
      }, h('span', { className: 'bt-cs-browse-title' }, t('Add images'))),
      h('input', { ref: fileInput, type: 'file', hidden: true, multiple: true, accept: REFERENCE_TYPES,
        onChange: event => { const files = [...event.target.files]; event.target.value = ''; void addRefs(files) } }),
      refs.length ? h('div', { className: 'bt-cs-grid' }, refs.map(ref => h('div', { className: 'bt-cs-tile', key: ref.id },
        h('span', { className: 'bt-cs-face' }, h('img', { className: 'bt-cs-poster', src: ref.thumb, alt: t('Reference image') })),
        h('button', { type: 'button', className: 'bt-icon-btn', disabled: busy, 'aria-label': t('Remove reference'), onClick: () => void removeRef(ref.id) }, h(CloseIcon))))) : null,
      h('div', { className: 'bt-actions' }, reading ? stopLink : h('button', { type: 'button', className: 'bt-soft bt-soft-sm',
        disabled: !canRead, title: readReason, onClick: () => void read() }, readLabel))),
    refs.length > 0 && readReason ? h('p', { className: 'bt-cs-note' }, readReason) : null)
  const briefField = (label, control, fields) => h('label', { className: 'bt-field' },
    h('span', { className: 'bt-field-label' }, t(label)),
    h(control, { className: 'bt-input', 'aria-label': t(label), disabled: busy, ...fields }))
  const describe = h(Fragment, null, h('section', { className: 'bt-cs-sec bt-cs-card' },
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
        onChange: event => setPrompt(event.target.value) }))),
    h('section', { className: 'bt-cs-sec bt-cs-card' },
      h('h3', { className: 'bt-cs-label' }, t('Style')),
      h('div', { className: 'bt-cs-styles', role: 'group', 'aria-label': t('Style') },
        [['freeform', t('Freeform')], ['clay', t('Automagik clay')]].map(([id, label]) =>
          h('button', { key: id, type: 'button', 'aria-pressed': id === style, disabled: busy, onClick: () => setStyle(id) },
            h('i', { 'data-style': id, 'aria-hidden': true }), label)))),
    references)

  const pick = h(Fragment, null,
    h('section', { className: 'bt-cs-sec bt-cs-card' },
      h('h3', { className: 'bt-cs-label' }, t('Concepts')),
      h('div', { className: 'bt-cs-grid bt-cs-casting', ref: conceptGrid }, concepts.map(conceptTile),
        job && job.step !== 'sheet' ? h('div', { className: 'bt-cs-tile bt-cs-drawing-tile' },
          h('div', { className: 'bt-cs-drawing-art' }, job.partial
            ? h('img', { className: 'bt-cs-poster', src: job.partial, alt: t('Drawing in progress') })
            : h(Fragment, null, h(LogoPaints, { size: DRAWING_MARK_SIZE }), h(LogoPaints, { size: DRAWING_MARK_NARROW }))),
          h('span', { className: 'bt-cs-tile-name', role: 'status' }, t('Drawing…'), ' ', elapsed),
          stopLink) : concepts.length ? h('button', { type: 'button', className: 'bt-cs-draw-more', disabled: !canDescribe,
            title: drawReason, onClick: () => void draw('concepts') }, t('Draw more')) : null)),
    concepts.length ? h('section', { className: 'bt-cs-sec bt-cs-card bt-cs-composer' },
      h('label', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Change it')),
        h('textarea', { className: 'bt-input', rows: 2, value: change, onChange: event => setChange(event.target.value) })),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canDraw || !chosen || !change.trim(),
        title: drawReason, onClick: () => void draw('refine') }, t('Redraw'))) : null)

  const variants = preview && themeFor(theme)
  const proofSprite = size => h(PetSprite, {
    pet: preview.pet, size, state: spriteState, live: true, frame: proofFrame, look: proofDirection,
  })
  const proofs = preview && h('div', {
    className: 'bt-cs-stage bt-cs-proofs', 'data-picking': revealing || undefined,
    onPointerMove: lookAtPointer, onPointerLeave: () => setProofLook(undefined),
  },
  [['On light', variants.light], ['On dark', variants.dark]].map(([label, mode], index) =>
    h('section', {
      key: label, className: 'bt-cs-proof', 'data-backdrop': index === 0 ? 'light' : 'dark',
      style: { background: mode.bg, color: mode.text, '--bt-ink': mode.text, '--bt-accent': mode.accent }, ...scrubProof,
    },
    h('h3', { className: 'bt-cs-label' }, t(label)),
    h('div', { className: 'bt-cs-proof-art' },
      h('div', null,
        h('div', { className: 'bt-cs-proof-sidebar', style: { background: mode.stage ?? mode.sidebar } },
          proofSprite(48), name.trim() ? h('strong', null, name.trim()) : null),
        h('div', { className: 'bt-cs-caption' }, t('Sidebar size'))),
      h('div', null,
        h('div', { className: index === 0 ? 'bt-cs-fighter' : undefined },
          h(StagePet, { row: proofRow, frame: proofFrame, size: 138 }, proofSprite(138))),
        h('div', { className: 'bt-cs-caption' }, t('Stage size')))))),
  preview.reveal ? h('div', { className: 'bt-cs-reveal', 'aria-hidden': true }, h('i'), h('i'), h('i')) : null)
  const previewCards = preview && h(Fragment, null,
    segments('Preview', pose, POSES.map(([label]) => [label, label]), (value) => {
      setFlash(false)
      setProofFrame(0)
      setProofLook(undefined)
      setPose(value)
    }),
    h('section', { className: 'bt-cs-sec bt-cs-card' },
      h('div', { className: 'bt-cs-quality' },
        h('h3', { className: 'bt-cs-label' }, t('Quality checks')),
        h('span', { className: 'bt-cs-ticks', 'aria-hidden': true },
          preview.report.map(line => line.ok ? h(CheckIcon, { key: line.id }) : null)),
        h('button', { type: 'button', className: 'bt-cs-link', 'aria-expanded': details,
          onClick: () => showDetails(!details) }, t('Details'))),
      details ? h('ul', { className: 'bt-cs-checks' }, preview.report.map(line =>
        h('li', { className: 'bt-note', key: line.id }, line.ok ? h(CheckIcon) : null, t(line.text)))) : null,
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canDraw, title: drawReason, onClick: () => void draw('sheet') }, t('Redo the poses')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
          onClick: () => { setPreview(null); setFlash(false) } }, t('Back to concepts')))),
    h('section', { className: 'bt-cs-sec bt-cs-card' },
      h('label', { className: 'bt-field' }, h('span', { className: 'bt-field-label' }, t('Name')),
        h('input', { className: 'bt-input', 'aria-label': t('Name'), maxLength: 60, value: name,
          onFocus: () => setNameFocused(true), onBlur: () => setNameFocused(false), onChange: event => setName(event.target.value) })),
      h('label', { className: 'bt-field' }, h('span', { className: 'bt-field-label' }, t('Description')),
        h('textarea', { className: 'bt-input', rows: 2, maxLength: 240, value: description, onChange: event => setDescription(event.target.value) })),
      h('label', { className: 'bt-note' },
        h('input', { type: 'checkbox', checked: exportToCodex, onChange: event => setExportToCodex(event.target.checked) }),
        t("Also add to Codex's pets"))))

  const picking = concepts.length > 0 || !!job
  const step = preview ? 'review' : picking ? 'concepts' : 'describe'
  const assembling = job?.step === 'sheet'
  const phase = assembling ? PHASE_INDEX[job.phase] : undefined
  const briefLength = (brief ? `${name} ${description}` : prompt).trim().length
  const conceptImage = activeConcept?.image ?? job?.partial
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
      h('div', { className: 'bt-cs-head' },
        h('h2', { className: 'bt-cs-title' }, t('Customized')),
        h('ol', { className: 'bt-cs-steps' },
          [['describe', t('Describe')], ['concepts', t('Concepts')], ['review', t('Review')]].map(([id, label]) =>
            h('li', { key: id, 'aria-current': id === step ? 'step' : undefined }, label))),
        h(StudioPicker, {
          rows: models, value, reasoning, loading, error: listsError, errorPart, emptyReason, layer,
          onPick: setPicked, onRetry: retry,
        }),
        h('button', { ref: closeButton, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: close }, h(CloseIcon))),
      h('div', { className: 'bt-cs-body' },
        h('div', { className: 'bt-cs-scroll', inert: assembling || undefined, 'data-dimmed': assembling || undefined },
          askDiscard ? h('section', { className: 'bt-cs-sec' },
            h('p', { className: 'bt-note' }, t('Discard this character?')),
            h('div', { className: 'bt-actions' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onClose }, t('Discard')),
              h('button', { ref: keepEditing, type: 'button', className: 'bt-soft bt-soft-sm', onClick: resume }, t('Keep editing')))) : null,
          error ? h('div', { className: 'bt-error', role: 'alert' }, error,
            assemblyFailed ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canDraw,
              title: drawReason, onClick: () => void draw('sheet') }, t('Redo the poses')) : null) : null,
          emptyReason ? h('p', { className: 'bt-cs-note' }, emptyReason) : null,
          drawReason && !windows ? h('p', { className: 'bt-cs-note' }, drawReason) : null,
          windows ? h('p', { className: 'bt-note' }, t(WINDOWS)) : null,
          sources.filter(row => row.note).map(row => h('p', { key: row.id, className: 'bt-note' }, t(row.note))),
          preview ? previewCards : picking ? pick : describe),
        h('div', { className: 'bt-cs-stage-col' },
          proofs || h(PetStage, {
            className: 'bt-cs-stage', style: step === 'describe' ? { '--key-op': 0.55 + Math.min(briefLength, 80) / 80 * 0.45 } : undefined,
            mood: assemblyFailed ? 'failed' : undefined, dim: phase === undefined ? undefined : phase + 1,
          },
          step === 'describe' ? h(Fragment, null,
            h('div', { className: 'bt-cs-spots', 'data-style': style, 'aria-hidden': true },
              Array.from({ length: count }, (_, index) => h('div', { key: index }, h('span', null, `P${index + 1}`), h('i')))),
            refs.length ? h('div', { className: 'bt-cs-prints', 'aria-hidden': true },
              refs.map(ref => h('img', { key: ref.id, src: ref.thumb, alt: '' }))) : null)
            : h(Fragment, null,
              h('div', { className: 'bt-cs-fighter' }, conceptImage
                ? h(StagePet, { size: 228 }, h('img', { src: conceptImage, alt: t('Character concept') }))
                : activeConcept?.previewError ? h('p', { className: 'bt-cs-note', role: 'status' }, hostText(activeConcept.previewError)) : null),
              name.trim() ? h('div', { className: 'bt-cs-name bt-pstage-tag' }, name.trim()) : null)),
          h('div', { className: 'bt-cs-stage-foot', 'data-step': step },
            step === 'describe' ? h('div', { className: 'bt-cs-count' },
              h('span', { className: 'bt-cs-label' }, t('Concepts')),
              segments('Concepts', count, [[1, '1'], [2, '2'], [3, '3']], setCount, busy)) : null,
            assembling ? h('div', { className: 'bt-cs-phase' },
              h('div', { className: 'bt-cs-beads', 'aria-hidden': true },
                Array.from({ length: 4 }, (_, index) => h('i', {
                  key: index, 'data-filled': index <= phase || undefined, 'data-active': index === phase || undefined,
                }))),
              h('p', { className: 'bt-cs-note', role: 'status', 'aria-live': 'polite' },
                t(PHASES[job.phase]), ' ', h('span', { className: 'bt-cs-elapsed' }, elapsed)),
              stopLink) : null,
            h('button', { type: 'button', className: 'bt-cs-go', disabled: !primary.enabled || askDiscard,
              title: primary.label === 'Draw' && descriptionHint ? descriptionHint : !preview && !hasSavedPoses ? drawReason : undefined,
              onClick: () => void primary.act() }, t(primary.label)),
            primary.label === 'Draw' && descriptionHint ? h('p', { className: 'bt-cs-note' }, descriptionHint) : null))))), document.body)
}

export const PET_STUDIO_CSS = `
.bt-cs-studio{z-index:76}
.bt-cs-studio .bt-cs{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);border-radius:var(--st-r-dialog,22px)}
.bt-cs-studio .bt-cs-head{align-items:center;justify-content:flex-start;flex-wrap:wrap;gap:12px;padding:12px 18px;
  background:var(--st-raised,var(--bt-sidebar));border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-cs-studio .bt-cs-title{font:var(--bt-weight-title,536) 19px/24px var(--bt-head-font,var(--bt-font));letter-spacing:-.015em}
.bt-cs-studio .bt-cs-head>.bt-field{min-width:0;margin-inline-start:auto}
.bt-cs-studio .bt-cs-head>.bt-field>.bt-field-label{position:absolute;width:1px;height:1px;padding:0;margin:-1px;
  overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.bt-cs-studio .bt-cs-head .bt-model-trigger[data-wide]{width:auto;max-width:100%;min-height:34px;padding:5px 12px;
  border:1px solid var(--st-line-2,var(--bt-line-2));border-radius:10px;box-shadow:none;background:var(--st-paper,var(--bt-card));color:var(--bt-ink)}
.bt-cs-studio .bt-cs-head .bt-model-copy{display:flex;flex-direction:row;align-items:center;gap:6px;min-width:0}
.bt-cs-studio .bt-cs-head :is(.bt-model-name,.bt-model-provider){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cs-studio .bt-cs-head .bt-model-name{font-size:12.5px;font-weight:600}
.bt-cs-studio .bt-cs-head .bt-model-provider{font-size:12px;color:var(--bt-ink-2)}
.bt-cs-studio .bt-cs-head>.bt-icon-btn{width:34px;height:34px;border-radius:10px;
  border:1px solid var(--st-line,var(--bt-line));background:var(--st-paper,var(--bt-card));color:var(--bt-ink)}
.bt-cs-studio .bt-cs-steps{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px;margin:0;padding:3px;border-radius:12px;
  list-style:none;background:var(--st-sunk,var(--bt-hover))}
.bt-cs-studio .bt-cs-steps li{padding:5px 11px;border-radius:var(--st-r-seg,8px);
  font:var(--bt-weight-strong,600) 12.5px/16px var(--bt-head-font,var(--bt-font));color:var(--bt-ink-2)}
.bt-cs-studio .bt-cs-steps li[aria-current=step]{background:var(--st-lilac,var(--bt-bubble));color:var(--st-lilac-ink,var(--bt-ink));
  box-shadow:0 2px 8px -4px var(--st-cast,rgba(0,0,0,.25))}
.bt-cs-studio .bt-cs-body{display:grid;grid-template-columns:minmax(0,55fr) minmax(0,45fr);min-height:0}
.bt-cs-studio .bt-cs-scroll{border-inline-end:1px solid var(--st-line,var(--bt-line));padding:16px 20px 18px;gap:12px;transition:opacity .22s ease}
.bt-cs-studio .bt-cs-scroll[data-dimmed]{opacity:.62}
.bt-cs-studio .bt-cs-stage-col{display:flex;flex-direction:column;min-width:0;min-height:0}
.bt-cs-studio .bt-cs-stage{flex:1;min-height:0;justify-content:center;padding:12px;color:var(--bt-ink);background:var(--st-stage,var(--bt-bubble))}
.bt-cs-studio .bt-cs-stage:before,.bt-cs-studio .bt-cs-stage[data-picking]:after{display:none}
.bt-cs-studio .bt-cs-stage .bt-cs-note{color:var(--bt-ink-2)}
.bt-cs-studio .bt-cs-fighter{flex:none;height:auto;max-width:100%;margin:0;filter:none}
.bt-cs-studio .bt-cs-fighter img{display:block;width:228px;height:228px;max-width:100%;object-fit:contain}
.bt-cs-studio .bt-cs-name{max-width:100%;overflow-wrap:anywhere;font:var(--bt-weight-strong,600) 14px/20px var(--bt-head-font,var(--bt-font));
  letter-spacing:normal;text-transform:none;background:var(--st-tag,var(--bt-card));color:var(--bt-ink);filter:none}
.bt-cs-studio .bt-cs-stage-foot{display:grid;gap:8px;padding:13px 18px 15px;border-top:1px solid var(--st-line,var(--bt-line));
  background:var(--st-paper,var(--bt-card))}
.bt-cs-studio .bt-cs-stage-foot[data-step=describe]{grid-template-columns:1fr auto;align-items:center}
.bt-cs-studio .bt-cs-stage-foot>.bt-cs-note{grid-column:1/-1;text-align:end;font-size:11.5px}
.bt-cs-studio .bt-cs-count,.bt-cs-studio .bt-cs-phase{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-cs-studio .bt-cs-count .bt-seg button{min-width:34px;padding:0 10px;font:var(--bt-weight-strong,600) 12.5px/28px var(--bt-head-font,var(--bt-font))}
.bt-cs-studio .bt-cs-phase>.bt-cs-link{margin-inline-start:auto;color:var(--bt-ink)}
.bt-cs-studio .bt-cs-beads{display:flex;gap:6px;align-items:center}
.bt-cs-studio .bt-cs-beads i{width:9px;height:9px;border-radius:50%;background:var(--st-sunk,var(--bt-hover));border:1px solid var(--st-line-2,var(--bt-line-2))}
.bt-cs-studio .bt-cs-beads i[data-filled]{background:var(--st-work,var(--bt-accent));border-color:var(--st-work,var(--bt-accent))}
.bt-cs-studio .bt-cs-beads i[data-active]{transform:scale(1.22);box-shadow:0 0 0 3px color-mix(in srgb,var(--st-work,var(--bt-accent)) 24%,transparent)}
.bt-cs-studio .bt-cs-phase>.bt-cs-note{color:var(--bt-ink);font:var(--bt-weight-strong,600) 12.5px/18px var(--bt-head-font,var(--bt-font))}
.bt-cs-studio .bt-cs-elapsed{font:500 12px/16px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--bt-accent);margin-inline-start:4px}
.bt-cs-studio .bt-cs-go{margin:0;min-width:128px;min-height:42px;padding:8px 22px;border:1px solid transparent;border-radius:12px;
  box-shadow:0 2px 0 rgba(0,0,0,.18),0 10px 22px -12px var(--st-cast,rgba(0,0,0,.45));background:var(--bt-ink);
  color:var(--bt-main);font:var(--bt-weight-strong,600) 14px/20px var(--bt-head-font,var(--bt-font));
  letter-spacing:normal;text-transform:none;transition:background .12s ease}
.bt-cs-studio .bt-cs-go:hover:not(:disabled){transform:none;filter:none;
  background:color-mix(in srgb,var(--bt-ink),var(--st-ring,var(--bt-accent)) 10%)}
.bt-cs-studio .bt-cs-go:disabled{opacity:.42;box-shadow:none}
.bt-cs-studio .bt-cs-card{padding:13px 15px;border:1px solid var(--st-line,var(--bt-line));border-radius:16px;background:var(--st-paper,var(--bt-card))}
.bt-cs-studio .bt-cs-scroll>.bt-error{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:11px 14px;
  border:1.5px solid color-mix(in srgb,var(--st-bad,var(--bt-danger)) 52%,transparent);border-radius:12px;color:var(--st-bad-strong,var(--bt-danger));
  background:color-mix(in srgb,var(--st-bad,var(--bt-danger)) 8%,var(--st-paper,var(--bt-card)));font-size:12.5px;font-weight:600;line-height:1.38}
.bt-cs-studio :is(.bt-cs-scroll>.bt-error,.bt-cs-composer,.bt-cs-references .bt-actions,.bt-cs-card>.bt-actions) .bt-soft{
  height:34px;padding:0 14px;background:var(--st-paper,var(--bt-card));font:var(--bt-weight-strong,600) 12.5px/18px var(--bt-head-font,var(--bt-font))}
.bt-cs-studio .bt-field-label{font:var(--bt-weight-strong,600) 12.5px/18px var(--bt-head-font,var(--bt-font));color:var(--bt-ink)}
.bt-cs-studio textarea.bt-input{height:auto;min-height:76px;padding:9px 12px;font-size:13.5px;line-height:1.44;resize:vertical}
.bt-cs-studio textarea.bt-input[rows="2"]{min-height:64px}
.bt-cs-studio .bt-cs-composer textarea.bt-input{min-height:60px}
.bt-cs-studio input.bt-input{min-height:38px;padding:0 12px;font-size:13.5px}
.bt-cs-studio .bt-cs-styles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.bt-cs-studio .bt-cs-styles button{display:flex;align-items:center;gap:10px;min-width:0;padding:11px 12px;border-radius:12px;
  border:1.5px solid var(--st-line,var(--bt-line));background:var(--st-raised,var(--bt-sidebar));color:var(--bt-ink);text-align:start;
  font:var(--bt-weight-strong,600) 13.5px/18px var(--bt-head-font,var(--bt-font));cursor:pointer}
.bt-cs-studio .bt-cs-styles button[aria-pressed=true]{border-color:var(--bt-accent);background:var(--bt-bubble);
  box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-accent) 20%,transparent)}
.bt-cs-studio .bt-cs-styles i{flex:none;width:34px;height:34px;border-radius:10px;border:1px solid var(--st-line,var(--bt-line));
  background:linear-gradient(135deg,var(--st-paper,var(--bt-card)) 0%,var(--bt-bubble) 55%,var(--bt-user) 100%)}
.bt-cs-studio .bt-cs-styles i[data-style=clay]{background:var(--st-stage,var(--bt-bubble));box-shadow:var(--st-clay,none)}
.bt-cs-studio .bt-cs-ref-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
.bt-cs-studio .bt-cs-ref-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-cs-studio .bt-cs-ref-bar>.bt-actions{margin-inline-start:auto}
.bt-cs-studio .bt-cs-references .bt-cs-browse{width:auto;padding:7px 12px;border:1.5px dashed var(--st-line-2,var(--bt-line-2));
  border-radius:10px;background:var(--st-raised,var(--bt-sidebar));font:var(--bt-weight-strong,600) 12.5px/18px var(--bt-head-font,var(--bt-font))}
.bt-cs-studio .bt-cs-references .bt-cs-browse-title{font:inherit}
.bt-cs-studio .bt-cs .bt-cs-references .bt-cs-grid{grid-auto-flow:column;grid-auto-columns:minmax(0,60px);grid-template-columns:none;max-width:100%;gap:6px}
.bt-cs-studio .bt-cs .bt-cs-references .bt-cs-tile{aspect-ratio:auto;min-width:0;flex-direction:row;justify-content:center;gap:0;padding:4px;border-radius:8px}
.bt-cs-studio .bt-cs .bt-cs-references .bt-cs-poster{width:100%;height:30px}
.bt-cs-studio .bt-cs .bt-cs-references .bt-icon-btn{width:20px;height:20px;flex:none}
.bt-cs-studio .bt-cs-prints{position:absolute;inset:auto 12px 10%;display:flex;justify-content:center;gap:6px}
.bt-cs-studio .bt-cs-prints img{width:34px;height:42px;padding:3px;border-radius:4px;object-fit:cover;background:var(--st-paper,var(--bt-card));box-shadow:var(--st-lift,none)}
.bt-cs-studio .bt-cs-prints img:nth-child(odd){transform:rotate(-5deg)}
.bt-cs-studio .bt-cs-prints img:nth-child(even){transform:rotate(5deg)}
.bt-cs-studio .bt-cs-spots{display:flex;align-items:flex-end;justify-content:center;gap:20px;width:100%}
.bt-cs-studio .bt-cs-spots>div{display:flex;flex-direction:column;align-items:center;gap:10px;min-width:0}
.bt-cs-studio .bt-cs-spots span{display:grid;place-items:center;width:78px;max-width:100%;height:78px;border-radius:22px;
  border:1.5px dashed color-mix(in srgb,var(--bt-ink) 24%,transparent);background:color-mix(in srgb,var(--st-spot,transparent) 55%,transparent);
  font:var(--bt-weight-title,536) 13px/16px var(--bt-head-font,var(--bt-font));color:var(--bt-ink-2)}
.bt-cs-studio .bt-cs-spots i{width:92px;max-width:100%;height:18px;border-radius:50%;background:var(--st-cast,rgba(0,0,0,.26));
  filter:blur(5px);transition:all .24s ease}
.bt-cs-studio .bt-cs-spots[data-style=clay] i{width:98px;height:22px;filter:none;
  background:linear-gradient(180deg,var(--st-spot,transparent) 0%,color-mix(in srgb,var(--st-paper,var(--bt-card)) 55%,transparent) 100%);
  border:1px solid color-mix(in srgb,var(--st-paper,var(--bt-card)) 85%,transparent);box-shadow:var(--st-clay,none)}
.bt-cs-studio .bt-cs .bt-cs-casting{grid-template-columns:repeat(4,minmax(0,1fr))}
.bt-cs-studio .bt-cs-casting .bt-cs-tile{border-radius:12px;background:var(--st-paper,var(--bt-card));box-shadow:inset 0 0 0 1px var(--st-line,var(--bt-line))}
.bt-cs-studio .bt-cs .bt-cs-casting [data-concept]{background:var(--st-raised,var(--bt-sidebar))}
.bt-cs-studio .bt-cs .bt-cs-casting [data-concept][data-focus]{transform:none;animation:none;background:var(--bt-bubble);
  box-shadow:inset 0 0 0 2px var(--bt-accent),var(--st-lift,0 0 transparent)}
.bt-cs-studio .bt-cs .bt-cs-casting [data-concept] .bt-cs-face{width:100%;border-radius:8px;background:var(--st-stage,var(--bt-bubble));padding:6px}
.bt-cs-studio .bt-cs .bt-cs-casting [data-concept] .bt-cs-poster{width:84px;height:84px;max-width:100%;max-height:100%}
.bt-cs-studio .bt-cs .bt-cs-casting [data-concept] .bt-cs-p1{top:10px;left:10px;background:var(--bt-ink);color:var(--bt-main);
  font:var(--bt-weight-title,536) 10px/14px var(--bt-head-font,var(--bt-font))}
.bt-cs-studio .bt-cs-casting .bt-cs-tile:focus-visible,.bt-cs-studio .bt-cs-draw-more:focus-visible{outline:3px solid var(--st-ring,var(--bt-accent));outline-offset:3px}
.bt-cs-studio .bt-cs-draw-more{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;
  aspect-ratio:1/1.08;min-width:0;padding:4px;border:1.5px dashed var(--st-line-2,var(--bt-line-2));border-radius:12px;
  background:none;color:var(--bt-ink-2);font:var(--bt-weight-strong,600) 12px/16px var(--bt-head-font,var(--bt-font));cursor:pointer}
.bt-cs-studio .bt-cs-draw-more::before{content:"+" / "";font-size:20px;line-height:1;opacity:.72}
.bt-cs-studio .bt-cs-draw-more:disabled,.bt-cs-studio .bt-cs-styles button:disabled{opacity:.6;cursor:default}
.bt-cs-studio .bt-cs-composer{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end}
.bt-cs-studio .bt-cs-tile .bt-cs-link{color:var(--bt-ink)}
.bt-cs-studio .bt-cs-drawing-tile{box-sizing:border-box}
.bt-cs-studio .bt-cs-drawing-tile.bt-cs-tile{background:var(--st-sunk,var(--bt-sidebar));color:var(--bt-ink-2)}
.bt-cs-studio .bt-cs-drawing-tile>.bt-cs-tile-name:last-child{margin-bottom:${CANCEL_SLOT}px}
.bt-cs-studio .bt-cs-drawing-art{position:relative;flex:1;min-height:0;width:min(76px,100%);display:grid;container:bt-cs-drawing/size}
.bt-cs-studio .bt-cs-drawing-art .bt-img-paint{grid-template-rows:minmax(0,1fr)}
.bt-cs-studio .bt-cs-drawing-art .bt-img-logo{width:${DRAWING_MARK_SIZE}px;height:${DRAWING_MARK_SIZE}px}
.bt-cs-studio .bt-cs-drawing-art .bt-img-dab{width:8px;height:8px}
.bt-cs-studio .bt-cs-drawing-art .bt-img-dab:nth-child(odd){left:6%}
.bt-cs-studio .bt-cs-drawing-art .bt-img-dab:nth-child(even){right:6%}
.bt-cs-studio .bt-cs-drawing-art>.bt-img-paint:last-child{display:none}
.bt-cs-studio .bt-cs-drawing-art>.bt-img-paint:last-child .bt-img-logo{width:min(${DRAWING_MARK_NARROW}px,90cqh);height:min(${DRAWING_MARK_NARROW}px,90cqh)}
.bt-cs-studio .bt-cs-drawing-art>.bt-img-paint:last-child .bt-img-mark{width:100%;height:100%}
@container bt-cs-drawing (height < ${LARGE_MARK_ROOM}px){.bt-cs-studio .bt-cs-drawing-art>.bt-img-paint:first-child{display:none}.bt-cs-studio .bt-cs-drawing-art>.bt-img-paint:last-child{display:grid}}
.bt-cs-studio .bt-cs-drawing-art>.bt-cs-poster{align-self:end;justify-self:center;width:min(58px,100cqmin);height:min(58px,100cqmin)}
.bt-cs-studio .bt-cs-proofs{display:grid;grid-template-rows:repeat(2,minmax(0,1fr));padding:0;gap:0;align-items:stretch;justify-content:stretch}
.bt-cs-studio .bt-cs-proof{display:flex;flex-direction:column;justify-content:space-between;min-width:0;padding:12px 18px 14px;
  cursor:ew-resize;touch-action:pan-y;user-select:none}
.bt-cs-studio .bt-cs-proof[data-backdrop=light]{border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent)}
.bt-cs-studio .bt-cs-proof .bt-cs-label,.bt-cs-studio .bt-cs-caption{color:color-mix(in srgb,currentColor 74%,transparent)}
.bt-cs-studio .bt-cs-proof-art{flex:1;display:grid;grid-template-columns:minmax(0,1fr) 156px;gap:12px;align-items:center;text-align:start}
.bt-cs-studio .bt-cs-proof-art>div:last-child{display:flex;flex-direction:column;align-items:center;text-align:center}
.bt-cs-studio .bt-cs-proof-sidebar{display:inline-flex;align-items:center;gap:10px;width:fit-content;min-width:156px;max-width:100%;
  padding:7px 14px 7px 8px;border-radius:16px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);
  font:600 13.5px/18px var(--bt-font);margin-bottom:4px}
.bt-cs-studio .bt-cs-proof-sidebar strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cs-studio .bt-cs-caption{font-size:11px;line-height:16px}
.bt-cs-studio .bt-cs-scroll>.bt-seg button{font:var(--bt-weight-strong,600) 12px/16px var(--bt-head-font,var(--bt-font))}
.bt-cs-studio .bt-cs-quality{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--st-line,var(--bt-line))}
.bt-cs-studio .bt-cs-quality .bt-cs-link{margin-inline-start:auto;padding:4px 10px;color:var(--bt-ink);
  border:1px solid var(--st-line-2,var(--bt-line-2));border-radius:8px;background:var(--st-raised,var(--bt-sidebar));
  text-decoration:none;font:var(--bt-weight-strong,600) 12px/16px var(--bt-head-font,var(--bt-font))}
.bt-cs-studio label.bt-note{display:inline-flex;align-items:center;gap:8px;font-size:12.5px;color:var(--bt-ink-2);cursor:pointer}
.bt-cs-studio label.bt-note input[type=checkbox]{width:15px;height:15px;margin:0;accent-color:var(--bt-accent)}
.bt-cs-studio .bt-cs-ticks{display:flex;gap:2px;color:var(--st-ok,var(--bt-green))}
.bt-cs-studio .bt-cs-checks{display:grid;gap:4px;margin:0;padding:0;list-style:none}
.bt-cs-studio .bt-cs-checks li{display:flex;gap:6px;align-items:center}
.bt-cs-studio :is(.bt-cs-checks,.bt-cs-ticks) svg{width:14px;height:14px;flex:none}
.bt-cs-studio .bt-cs-checks svg{color:var(--st-ok,var(--bt-green))}
.bt-cs-studio .bt-cs-reveal{position:absolute;inset:0;pointer-events:none}
.bt-cs-studio .bt-cs-reveal i{position:absolute;width:12px;height:12px;border-radius:50%;opacity:0;box-shadow:var(--st-clay,none);
  animation:bt-cs-reveal .9s cubic-bezier(.3,1.5,.5,1) both}
.bt-cs-studio .bt-cs-reveal i:nth-child(1){inset:25% 12% auto auto;background:var(--st-cyan,var(--bt-accent))}
.bt-cs-studio .bt-cs-reveal i:nth-child(2){inset:39% 40% auto auto;background:var(--st-lilac,var(--bt-bubble));animation-delay:80ms}
.bt-cs-studio .bt-cs-reveal i:nth-child(3){inset:64% 12% auto auto;background:var(--bt-user);animation-delay:160ms}
@keyframes bt-cs-reveal{0%{opacity:0;transform:translateY(8px) scale(.4)}25%{opacity:1;transform:translateY(0) scale(1)}100%{opacity:0;transform:translateY(-14px) scale(.8)}}
.bt-cs-studio .bt-seg{flex-wrap:wrap}
.bt-cs-studio .bt-cs .bt-seg button[aria-pressed=true]{box-shadow:inset 0 0 0 1.5px var(--bt-accent),var(--st-lift,0 0 transparent)}
.bt-cs-studio .bt-mp-row-hint{white-space:normal;max-width:55%;text-align:right}
body[data-bt-motion=quiet] .bt-cs-studio :is(.bt-cs,.bt-cs-reveal i,.bt-cs-tile,.bt-cs-go,.bt-cs-scroll,.bt-cs-spots i){animation:none;transition:none}
@media (prefers-reduced-motion:reduce){
  .bt-cs-studio :is(.bt-cs,.bt-cs-reveal i,.bt-cs-tile,.bt-cs-go,.bt-cs-scroll,.bt-cs-spots i){animation:none;transition:none}}
@media (max-width:760px){
  .bt-cs-studio .bt-cs-body{display:flex;flex-direction:column;overflow-y:auto}
  .bt-cs-studio .bt-cs-scroll{flex:none;overflow:visible;border-inline-end:0}
  .bt-cs-studio .bt-cs-stage-col{order:-1;flex:none}
  .bt-cs-studio .bt-cs-stage{min-height:250px}
  .bt-cs-studio .bt-cs-proofs{min-height:370px}}
@media (max-width:640px){
  .bt-cs-studio .bt-cs{width:100vw;max-width:100vw;height:100dvh;border-radius:0;border:0}
  .bt-cs-studio .bt-cs-head>.bt-field{max-width:calc(100% - 44px)}}
@media (max-width:420px){
  .bt-cs-studio .bt-cs-proof-art{grid-template-columns:minmax(0,1fr) minmax(0,138px)}
  .bt-cs-studio .bt-cs-proof-sidebar{min-width:0}}
${PET_STAGE_CSS}
`
