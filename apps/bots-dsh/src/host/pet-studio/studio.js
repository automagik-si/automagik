import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { PROMPT_MAX } from '../imagegen.js'
import { validStudioManifest } from '../pets.js'
import { BAD_BACKGROUND } from './compose.js'
import { chooseChroma, conceptPrompt, refinePrompt, sheetPrompt } from './prompts.js'
import {
  BOARD_BYTES, DRAWING_BYTES, DRAWING_UNAVAILABLE, REFERENCE_BYTES, cleanReference, decodeDrawing,
  encodePng, fromBase64, readReference, referenceBoard, referenceThumbnail, refuse,
} from './references.js'
import { AGY, CLAUDE, claudeDrawer, createStudioSources, DRAW_CHECK_PROVIDERS } from './sources.js'
import { ACP_READERS, READ_CHECK_MS, cleanBrief, connected, createStudioReader, orderReaders } from './reader.js'

const DRAFT_ID = /^d-[a-z0-9]{16}$/
const DRAFT_AGE = 7 * 24 * 60 * 60 * 1000
const REF_LIMIT = 4
const LIMIT_MESSAGE = 'This draft has reached its 64 MiB storage limit.'
const REF_MESSAGE = 'Use a PNG reference up to 4 MiB, 2048 pixels per side and 4 megapixels.'
const WINDOW_CHANGED = 'This draft belongs to another window.'
const CANCELLED = 'The drawing was stopped.'
const STOPPED_JOB = 'The drawing job stopped. Start it again.'
const ASSEMBLY_FAILED = 'The pet images could not be assembled. Try again.'
const SOURCES_UNAVAILABLE = 'The drawing sources could not be read. Try again.'
const CATALOG_CHECK_MS = 20_000
const QUICK_PART_MS = 750
const JOB_PHASES = new Set(['queued', 'drawing', 'cutting-out', 'animating', 'checking'])
export const DRAFT_LIMITS = Object.freeze({ drafts: 5, bytes: 64 * 1024 * 1024, references: REF_LIMIT, referenceBytes: REFERENCE_BYTES })

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const json = value => Buffer.from(JSON.stringify(value) + '\n')
const loadJson = async path => JSON.parse(await readFile(path, 'utf8'))
const currentError = (error, otherwise) => error?.code === 'bot/refused' ? error : refuse(otherwise)
const dataUrl = (type, data) => 'data:' + type + ';base64,' + data.toString('base64')

function abortable(work, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

async function imageWorker(input, { signal, onPhase = () => {} }) {
  signal?.throwIfAborted()
  const worker = new Worker(new URL('./compose-worker.js', import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
  })
  try {
    const work = new Promise((resolve, reject) => {
      worker.on('message', message => {
        if (message.phase) onPhase(message.phase)
        else if (message.error) reject(refuse(message.error))
        else resolve(message)
      })
      worker.once('error', reject)
      worker.once('exit', () => reject(refuse(ASSEMBLY_FAILED)))
      worker.postMessage(input)
    })
    return await (signal ? abortable(work, signal) : work)
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    throw currentError(error, ASSEMBLY_FAILED)
  } finally {
    await worker.terminate()
  }
}

export async function composeInWorker(input, options = {}) {
  const { sheet, sleep, report } = await imageWorker(input, options)
  return { sheet: Buffer.from(sheet), sleep: Buffer.from(sleep), report }
}

async function matteInWorker(base, baseKey, { signal, maxSide = 512, byteLimit = BOARD_BYTES } = {}) {
  const { png } = await imageWorker({ mode: 'matte', base, baseKey, maxSide, byteLimit }, { signal })
  return Buffer.from(png)
}

async function entries(path) {
  try { return await readdir(path, { withFileTypes: true }) } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return []
  }
}

async function fileBytes(path) {
  try { return (await lstat(path)).size } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return 0
  }
}

async function diskBytes(path) {
  let size = 0
  for (const entry of await entries(path)) {
    const file = join(path, entry.name)
    size += entry.isDirectory() ? await diskBytes(file) : await fileBytes(file)
  }
  return size
}

async function writePrivate(file, bytes) {
  const stage = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(stage, bytes, { mode: 0o600, flag: 'wx' })
    await rename(stage, file)
  } finally {
    await rm(stage, { force: true })
  }
}

async function writeDraftFile(dir, file, bytes) {
  if (await diskBytes(dir) + bytes.length - await fileBytes(file) > DRAFT_LIMITS.bytes) throw refuse(LIMIT_MESSAGE)
  await writePrivate(file, bytes)
}

const draftFile = dir => join(dir, 'draft.json')
const writeDraft = (dir, draft) => writeDraftFile(dir, draftFile(dir), json(draft))
const refFile = (dir, id) => join(dir, 'refs', id + '.png')
const conceptFile = (dir, id) => join(dir, 'concepts', id)
const svgFile = (dir, id) => conceptFile(dir, id) + '.svg'
const optionalFile = path => readFile(path).catch(error => {
  if (error.code !== 'ENOENT') throw error
})
const previewFile = (dir, id) => conceptFile(dir, id) + '.preview.png'
const composeFiles = dir => ({
  atlas: join(dir, 'compose', 'spritesheet.webp'), strip: join(dir, 'compose', 'sleep.webp'),
})

function ownerOf(caller) {
  if (caller?.role !== undefined && caller.role !== 'owner') throw refuse('This is not available to you.')
  return caller?.id ?? 'local'
}

function drawingPrompt(value) {
  if (typeof value !== 'string' || !value.trim()) throw refuse('Say what to draw.')
  return value.trim()
}

const fitPrompt = (template, text) => template(text.slice(0, PROMPT_MAX - template('').length))

export function createPetStudio({ rt, pets, now = Date.now, platform, timeoutSignal = AbortSignal.timeout, syncWearers }) {
  const within = (ms, work) => abortable(Promise.resolve().then(work), timeoutSignal(ms))
  const sources = createStudioSources({ rt, platform, within })
  const reader = createStudioReader(rt, within)
  const live = new Map()
  const reading = new Map()
  let disposed = false
  let catalogWarm
  let operations = Promise.resolve()
  let queue = Promise.resolve()

  const rootOf = () => join(rt.home, 'pet-studio')
  function assertTeam(generation, root) {
    if (rootOf() !== root || rt.sameTeam(generation) !== true || rt.readOnly() !== undefined) throw refuse(WINDOW_CHANGED)
  }

  function operation(action) {
    const result = operations.then(action).catch(error => { throw currentError(error, 'The pet studio could not complete this action. Try again.') })
    operations = result.catch(() => undefined)
    return result
  }

  function enqueue(action) {
    const result = queue.then(action)
    queue = result.catch(() => undefined)
    return result
  }

  async function openDraft(id, caller) {
    const owner = ownerOf(caller)
    if (!DRAFT_ID.test(id ?? '')) throw refuse('That draft is no longer available.')
    const root = rootOf()
    const dir = join(root, id)
    const draft = await loadJson(draftFile(dir)).catch(() => undefined)
    if (!draft) throw refuse('That draft is no longer available.')
    if (draft.owner !== owner) throw refuse(WINDOW_CHANGED)
    const check = () => assertTeam(draft.generation, root)
    check()
    return { dir, draft, root, check }
  }

  async function forget(dir, id) {
    const read = reading.get(id)
    if (read?.dir === dir) {
      read.controller.abort(new DOMException(CANCELLED, 'AbortError'))
      reading.delete(id)
    }
    for (const [jobId, job] of live) {
      if (job.dir !== dir || job.draftId !== id) continue
      job.controller.abort(new DOMException(CANCELLED, 'AbortError'))
      live.delete(jobId)
    }
    await rm(dir, { recursive: true, force: true })
  }

  async function sweep(root) {
    let drafts = 0
    for (const entry of await entries(root)) {
      if (!entry.isDirectory() || !DRAFT_ID.test(entry.name)) continue
      const dir = join(root, entry.name)
      const draft = await loadJson(draftFile(dir)).catch(() => undefined)
      const created = draft?.created ?? (await lstat(dir)).mtimeMs
      if (now() - created > DRAFT_AGE) await forget(dir, entry.name)
      else drafts++
    }
    return drafts
  }

  async function openStudio(caller, id) {
    const owner = ownerOf(caller)
    const opened = await operation(async () => {
      const generation = rt.teamGeneration()
      const root = rootOf()
      assertTeam(generation, root)
      const prior = id === undefined ? undefined : await pets.studioOf(id)
      await mkdir(root, { recursive: true, mode: 0o700 })
      if (await sweep(root) >= DRAFT_LIMITS.drafts) throw refuse('The studio can keep five drafts. Discard a draft before starting another.')
      const draftId = 'd-' + randomBytes(8).toString('hex')
      const dir = join(root, draftId)
      assertTeam(generation, root)
      await mkdir(dir, { mode: 0o700 })
      try {
        for (const child of ['refs', 'concepts', 'compose']) await mkdir(join(dir, child), { mode: 0o700 })
        const draft = { owner, generation, created: now(), refs: [], concepts: [], jobs: [] }
        if (prior) {
          const { pet, base, sheet, meta, svgSource } = prior
          decodeDrawing(base)
          decodeDrawing(sheet)
          const chosen = 'c-' + randomUUID()
          const jobId = 'job-' + randomUUID()
          const { style, baseKey, sheetKey } = meta
          const prompt = pet.description
          Object.assign(draft, { replacing: { id, rev: pet.rev, name: pet.name }, style, prompt, chosen,
            sheet: { key: sheetKey, jobId, sha256: sha256(sheet) },
            concepts: [{ id: chosen, key: baseKey, mediaType: 'image/png', description: prompt, style }],
            jobs: [{ id: jobId, step: 'sheet', phase: 'done', results: [] }] })
          await writeDraftFile(dir, conceptFile(dir, chosen), base)
          if (svgSource) await writeDraftFile(dir, svgFile(dir, chosen), svgSource)
          await writeDraftFile(dir, join(dir, 'sheet.png'), sheet)
        }
        assertTeam(generation, root)
        await writeDraft(dir, draft)
        if (prior) {
          return { draftId, limits: DRAFT_LIMITS, pet: prior.pet, style: draft.style, prompt: draft.prompt,
            sheetJobId: draft.sheet.jobId, dir, chosen: draft.concepts[0] }
        }
      } catch (error) {
        await forget(dir, draftId)
        throw error
      }
      return { draftId, limits: DRAFT_LIMITS }
    })
    if (!opened.chosen) return opened
    const { chosen, dir, ...view } = opened
    try {
      const concept = await conceptView(dir, chosen, () => cachePreview(view.draftId, caller, chosen))
      await openDraft(view.draftId, caller)
      return { ...view, concept }
    } catch (error) {
      await operation(() => forget(dir, view.draftId))
      throw error
    }
  }

  async function resumeDraft(caller, keep, view) {
    const owner = ownerOf(caller)
    const root = rootOf(), generation = rt.teamGeneration()
    const newest = await operation(async () => {
      assertTeam(generation, root)
      let newest
      for (const entry of await entries(root)) {
        if (!entry.isDirectory() || !DRAFT_ID.test(entry.name)) continue
        const dir = join(root, entry.name)
        const draft = await loadJson(draftFile(dir)).catch(() => undefined)
        if (draft?.owner !== owner || !rt.sameTeam(draft.generation) || !keep(draft, reading.get(entry.name))) continue
        if (!newest || draft.created > newest.draft.created) newest = { dir, draft, draftId: entry.name }
      }
      return newest
    })
    const result = newest ? await view({ ...newest, caller }) : {}
    assertTeam(generation, root)
    return result
  }

  function jobState(record) {
    const current = live.get(record.id)
    const job = current ?? record
    const phase = !current && JOB_PHASES.has(job.phase) ? 'failed' : job.phase
    const error = !current && phase !== job.phase ? STOPPED_JOB : job.error
    return { job, phase, error }
  }

  async function conceptView(dir, concept, derive) {
    const { id, key, mediaType, previewError } = concept
    if (!key) return { id, image: dataUrl(mediaType, await readFile(conceptFile(dir, id))) }
    if (previewError) return { id, previewError }
    const preview = await optionalFile(previewFile(dir, id))
    if (preview) return { id, image: dataUrl('image/png', preview) }
    return derive ? derive() : { id, previewError: BAD_BACKGROUND }
  }

  async function cachePreview(draftId, caller, { id, key }) {
    const { dir } = await openDraft(draftId, caller)
    let preview
    try { preview = await matteInWorker(await readFile(conceptFile(dir, id)), key) }
    catch (error) {
      if (error.message === BAD_BACKGROUND) return { id, previewError: BAD_BACKGROUND }
      throw error
    }
    await operation(async () => {
      const current = await openDraft(draftId, caller)
      if (current.dir !== dir || !current.draft.concepts.some(concept => concept.id === id)) throw refuse(WINDOW_CHANGED)
      current.check()
      // Older drafts may already be at quota. The transient preview is still usable.
      await writeDraftFile(dir, previewFile(dir, id), preview).catch(error => {
        if (error.message !== LIMIT_MESSAGE) throw error
      })
    })
    return { id, image: dataUrl('image/png', preview) }
  }

  async function draftView({ dir, draft, draftId, caller }) {
    let brief = draft.brief
    if (brief === undefined && draft.prompt?.startsWith('{')) {
      try { brief = cleanBrief(JSON.parse(draft.prompt)) } catch { /* Older drafts can contain an ordinary prompt. */ }
    }
    const concepts = await Promise.all(draft.concepts.map(concept =>
      conceptView(dir, concept, () => cachePreview(draftId, caller, concept))))
    const record = draft.jobs.at(-1)
    const state = record && jobState(record)
    const activeRead = reading.get(draftId)
    return {
      draftId, limits: DRAFT_LIMITS, ...await refsView(dir, draft.refs), concepts,
      prompt: draft.prompt, style: draft.style, brief, chosen: draft.chosen, sheet: !!draft.sheet,
      pet: draft.replacing && { id: draft.replacing.id, name: draft.replacing.name },
      readChoice: draft.readChoice, reading: !!activeRead, readError: draft.readError,
      job: state && {
        jobId: record.id, step: record.step, source: record.source, model: record.model, effort: record.effort,
        started: state.job.started, phase: state.phase, error: state.error,
      },
    }
  }

  function start(payload, caller) {
    if (payload?.resume === true) {
      return resumeDraft(caller, (draft, read) => draft.refs.length || draft.concepts.length || draft.jobs.length || read, draftView)
    }
    return openStudio(caller)
  }

  function edit({ id }, caller) {
    if (typeof id !== 'string') throw refuse('Unknown pet')
    return openStudio(caller, id)
  }

  async function read({ draftId, source, effort }, caller) {
    const active = await operation(async () => {
      const { dir, draft, check } = await openDraft(draftId, caller)
      if (disposed || reading.has(draftId)) throw refuse(STOPPED_JOB)
      const refs = await Promise.all(draft.refs.map(ref => readFile(refFile(dir, ref.id))))
      check()
      if (disposed) throw refuse(STOPPED_JOB)
      const entry = { dir, refs, check, source, effort, controller: new AbortController() }
      reading.set(draftId, entry)
      return entry
    })
    const signal = active.controller.signal
    const trace = { model: 'unknown', effort: 'default', step: 'catalog' }
    let outcome = 'refused'
    try {
      const answer = await reader.read(source, effort, active.refs, active.check, signal, trace)
      const saved = await operation(async () => {
        const { dir, draft, check } = await openDraft(draftId, caller)
        signal.throwIfAborted()
        check()
        draft.brief = answer.brief
        draft.readChoice = { ref: source, effort }
        delete draft.readError
        await writeDraft(dir, draft)
        return answer
      })
      outcome = 'done'
      return saved
    } catch (error) {
      const failure = signal.aborted ? refuse(signal.reason.message) : error
      await operation(async () => {
        if (signal.aborted || reading.get(draftId) !== active) return
        const { dir, draft, check } = await openDraft(draftId, caller)
        check()
        draft.readError = failure.message
        await writeDraft(dir, draft)
      }).catch(() => {})
      throw failure
    } finally {
      if (reading.get(draftId) === active) reading.delete(draftId)
      const end = Date.now()
      const seconds = (start, finish) => start === undefined ? 0 : Math.round((finish - start) / 1000)
      try {
        console.error(`Pet studio read: ${outcome}; model ${trace.model}, effort ${trace.effort}; step ${trace.step}`
          + `; check ${seconds(trace.checkStarted, trace.answerStarted ?? end)} s`
          + `, answer ${seconds(trace.answerStarted, trace.answerEnded ?? end)} s`)
      } catch {}
    }
  }

  async function refsView(dir, refs) {
    return { refs: await Promise.all(refs.map(async ref => {
      const pixels = readReference(await readFile(refFile(dir, ref.id)))
      return { ...ref, thumb: referenceThumbnail(pixels) }
    })) }
  }

  function reference({ draftId, mimeType, base64, remove }, caller) {
    return operation(async () => {
      const { dir, draft, check } = await openDraft(draftId, caller)
      if (remove !== undefined) {
        const found = draft.refs.find(ref => ref.id === remove)
        if (found) {
          draft.refs = draft.refs.filter(ref => ref !== found)
          check()
          await writeDraft(dir, draft)
          await rm(refFile(dir, found.id), { force: true })
        }
      } else {
        if (draft.refs.length >= REF_LIMIT) throw refuse('A draft can hold up to four references.')
        const bytes = fromBase64(base64, REFERENCE_BYTES, REF_MESSAGE)
        const { pixels, png } = cleanReference(bytes, mimeType)
        const id = 'ref-' + randomUUID()
        const path = refFile(dir, id)
        check()
        await writeDraftFile(dir, path, png)
        draft.refs.push({ id, width: pixels.width, height: pixels.height })
        try { await writeDraft(dir, draft) } catch (error) {
          await rm(path, { force: true })
          throw error
        }
      }
      const view = await refsView(dir, draft.refs)
      check()
      return view
    })
  }

  function jobRecord({ id, step, source, model, effort, phase, started, error, results }) {
    return { id, step, source, model, effort, phase, started, error, results }
  }

  function requireJob(draft, id) {
    const record = draft.jobs.find(job => job.id === id)
    if (!record) throw refuse('That studio job is no longer available.')
    return record
  }

  async function finishJob(dir, draft, job, phase, error) {
    try {
      Object.assign(requireJob(draft, job.id), jobRecord({ ...job, phase, error }))
      await writeDraft(dir, draft)
    } finally {
      // Progress reads the terminal record only after all of the job's writes finish.
      live.delete(job.id)
    }
  }

  function settleJob(job, phase, error) {
    return operation(async () => {
      if (live.get(job.id) !== job) return
      try {
        const { dir, draft } = await openDraft(job.draftId, job.caller)
        await finishJob(dir, draft, job, phase, error)
      } catch {
        // A discarded, inaccessible or unwritable draft cannot keep a live job.
        live.delete(job.id)
      }
    })
  }

  function snapshotForJob(job) {
    return operation(async () => {
      const { dir, draft, check } = await openDraft(job.draftId, job.caller)
      const from = draft.concepts.find(concept => concept.id === job.from)
      if (job.refs.some(id => !draft.refs.some(ref => ref.id === id))) {
        throw refuse('The references changed. Start the drawing again.')
      }
      const refs = await Promise.all(job.refs.map(async id => readReference(await readFile(refFile(dir, id)))))
      if (job.step !== 'concepts' && !from) throw refuse('Choose a concept first.')
      const chosen = from && decodeDrawing(await readFile(conceptFile(dir, from.id)))
      const svgSource = from && job.source === CLAUDE && await optionalFile(svgFile(dir, from.id))
      check()
      return { board: referenceBoard(refs), chosen, from, svgSource: svgSource?.toString('utf8') }
    })
  }

  function acceptPartial(job, signal, base64) {
    if (signal.aborted || job.partials.length >= job.count * 2 || !live.has(job.id)) return
    try {
      const image = decodeDrawing(fromBase64(base64, BOARD_BYTES, DRAWING_UNAVAILABLE))
      if (job.partialBytes + image.data.length > BOARD_BYTES) return
      job.partialBytes += image.data.length
      job.partials.push({ index: job.partials.length, image: dataUrl(image.mediaType, image.data) })
    } catch { /* A streamed partial can arrive incomplete. */ }
  }

  async function saveDrawing(job, drawing, key, signal) {
    let preview
    let previewError
    if (job.step !== 'sheet' && key) {
      try { preview = await matteInWorker(drawing.data, key, { signal }) }
      catch (error) {
        if (error.message !== BAD_BACKGROUND) throw error
        previewError = BAD_BACKGROUND
      }
    }
    await operation(async () => {
      const { dir, draft, check } = await openDraft(job.draftId, job.caller)
      signal.throwIfAborted()
      if (live.get(job.id) !== job || dir !== job.dir) throw refuse(STOPPED_JOB)
      if (job.step === 'sheet') {
        const canonical = drawing.mediaType === 'image/png' ? drawing.data : encodePng(drawing.pixels)
        if (canonical.length > DRAWING_BYTES) throw refuse(DRAWING_UNAVAILABLE)
        const previousFiles = composeFiles(dir)
        check()
        await writeDraftFile(dir, join(dir, 'sheet.png'), canonical)
        await rm(previousFiles.atlas, { force: true })
        await rm(previousFiles.strip, { force: true })
        draft.sheet = { key, jobId: job.id, sha256: sha256(canonical) }
        draft.chosen = job.from
        draft.composed = undefined
      } else {
        const id = 'c-' + randomUUID()
        const path = conceptFile(dir, id)
        check()
        try {
          await writeDraftFile(dir, path, drawing.data)
          if (drawing.svgSource) await writeDraftFile(dir, svgFile(dir, id), Buffer.from(drawing.svgSource))
          if (preview) await writeDraftFile(dir, previewFile(dir, id), preview)
          signal.throwIfAborted()
          check()
          draft.concepts.push({ id, key, mediaType: drawing.mediaType, description: job.description, style: job.style, previewError })
          draft.key = key
          requireJob(draft, job.id).results = [...job.results, id]
          await writeDraft(dir, draft)
          job.results.push(id)
        } catch (error) {
          await Promise.all([path, previewFile(dir, id), svgFile(dir, id)].map(file => rm(file, { force: true })))
          throw error
        }
        return
      }
      await writeDraft(dir, draft)
    })
  }

  async function performDraw(job, signal) {
    const callCheck = () => {
      signal.throwIfAborted()
      job.check()
    }
    return sources.run(job.bound, callCheck, async () => {
      const { board, chosen, from, svgSource } = await snapshotForJob(job)
      callCheck()
      let input = job.step === 'concepts' ? board : chosen
      if (chosen && from?.key && job.source === CLAUDE && !svgSource) {
        input = decodeDrawing(await matteInWorker(chosen.data, from.key, {
          signal, maxSide: 4096, byteLimit: REFERENCE_BYTES,
        }))
      }
      const key = job.bound.nativeAlpha ? undefined : chooseChroma(job.description, input?.pixels, from?.key)
      const matteKey = key && job.source === AGY ? { ...key, borderConnected: true } : key
      const prompt = job.step === 'concepts'
        ? fitPrompt(text => conceptPrompt(text, job.style, key, !!board, job.brief), job.prompt)
        : job.step === 'refine' ? fitPrompt(text => refinePrompt(text, job.style, key), job.prompt) : sheetPrompt(key)
      for (let i = 0; i < job.count; i++) {
        callCheck()
        const result = await sources.draw(job.bound, {
          prompt, size: '1024x1024', input, signal, check: callCheck, svgSource, step: job.step, style: job.style,
          onPartial: job.bound.nativeAlpha ? base64 => acceptPartial(job, signal, base64) : undefined,
        })
        callCheck()
        const drawing = decodeDrawing(fromBase64(result.base64, DRAWING_BYTES, DRAWING_UNAVAILABLE))
        if (result.mimeType !== undefined && result.mimeType !== drawing.mediaType) throw refuse(DRAWING_UNAVAILABLE)
        const svg = job.source === CLAUDE ? result.svgSource : undefined
        await saveDrawing(job, { ...drawing, svgSource: svg }, matteKey, signal)
      }
    }, signal)
  }

  async function runDraw(job) {
    if (job.controller.signal.aborted) return
    const signal = job.controller.signal
    job.started = now()
    job.phase = 'drawing'
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted()
      job.check()
      return performDraw(job, signal)
    })
    try {
      await abortable(work, signal)
      await settleJob(job, 'done')
    } catch (error) {
      const cancelled = job.controller.signal.aborted
      const message = cancelled ? CANCELLED : currentError(error, DRAWING_UNAVAILABLE).message
      await settleJob(job, cancelled ? 'cancelled' : 'failed', message)
    } finally {
      // An aborted call keeps its turn until the provider settles.
      await work.catch(() => undefined)
    }
  }

  async function draw(payload, caller) {
    const { draftId, step, source, model, effort, from } = payload
    if (!['concepts', 'refine', 'sheet'].includes(step)) throw refuse('Choose which part of the pet to draw.')
    const count = step === 'concepts' ? payload.count ?? 2 : 1
    if (!Number.isInteger(count) || count < 1 || count > 3) throw refuse('Choose one to three concepts.')
    const brief = step === 'concepts' && payload.brief !== undefined ? cleanBrief(payload.brief) : undefined
    const prompt = step === 'sheet' ? undefined : brief ? JSON.stringify(brief) : drawingPrompt(payload.prompt)
    await operation(() => openDraft(draftId, caller))
    const bound = await sources.bind(source, { model, effort }).catch(error => { throw currentError(error, DRAWING_UNAVAILABLE) })
    return operation(async () => {
      const { dir, draft, check } = await openDraft(draftId, caller)
      if (disposed) throw refuse(STOPPED_JOB)
      const selected = draft.concepts.find(concept => concept.id === from)
      if (step !== 'concepts' && !selected) throw refuse('Choose a concept first.')
      const style = (brief?.style ?? payload.style ?? selected?.style ?? draft.style) === 'clay' ? 'clay' : 'freeform'
      const description = step === 'concepts' ? prompt : [selected.description, prompt].filter(Boolean).join(' ')
      const id = 'job-' + randomUUID()
      const job = { id, dir, draftId, caller, check, step, source, model, effort, bound, from, style, count, prompt, description, brief: !!brief,
        refs: step === 'concepts' ? draft.refs.map(ref => ref.id) : [],
        phase: 'queued', results: [], partials: [], partialBytes: 0, controller: new AbortController() }
      if (step === 'concepts') {
        draft.prompt = prompt
        draft.style = style
        draft.brief = brief
      }
      draft.jobs.push(jobRecord(job))
      await writeDraft(dir, draft)
      if (disposed) throw refuse(STOPPED_JOB)
      live.set(id, job)
      void enqueue(() => runDraw(job)).catch(() => undefined)
      return { jobId: id }
    })
  }

  function progress({ draftId, jobId, seen = 0 }, caller) {
    return operation(async () => {
      const { dir, draft, check } = await openDraft(draftId, caller)
      const record = requireJob(draft, jobId)
      const { job, phase, error } = jobState(record)
      const offset = Number.isSafeInteger(seen) ? Math.max(0, seen) : 0
      const results = await Promise.all(job.results.map(async id => {
        const concept = draft.concepts.find(value => value.id === id)
        return conceptView(dir, concept)
      }))
      check()
      return { phase, started: job.started, partials: job.partials?.slice(offset) ?? [], results, ...(error ? { error } : {}) }
    })
  }

  function cancel({ draftId, jobId }, caller) {
    return operation(async () => {
      const { dir, draft } = await openDraft(draftId, caller)
      if (jobId === undefined) {
        reading.get(draftId)?.controller.abort(new DOMException(CANCELLED, 'AbortError'))
        return {}
      }
      requireJob(draft, jobId)
      const job = live.get(jobId)
      if (job) {
        job.controller.abort(new DOMException(CANCELLED, 'AbortError'))
        await finishJob(dir, draft, job, 'cancelled', CANCELLED)
      }
      return {}
    })
  }

  async function assemble({ draftId }, caller) {
    return enqueue(async () => {
      const input = await operation(async () => {
        const { dir, draft, check } = await openDraft(draftId, caller)
        const chosen = draft.concepts.find(concept => concept.id === draft.chosen)
        if (!chosen || !draft.sheet || live.has(draft.sheet.jobId)) throw refuse('Draw the poses before assembling the pet.')
        const [base, sheet] = await Promise.all([readFile(conceptFile(dir, chosen.id)), readFile(join(dir, 'sheet.png'))])
        if (sha256(sheet) !== draft.sheet.sha256) throw refuse('Draw the poses before assembling the pet.')
        const job = { ...requireJob(draft, draft.sheet.jobId), dir, draftId, caller, phase: 'cutting-out',
          started: now(), controller: new AbortController() }
        if (disposed) throw refuse(STOPPED_JOB)
        live.set(job.id, job)
        return { base, sheet, baseKey: chosen.key, sheetKey: draft.sheet.key, job, check }
      })
      const { job, check, ...art } = input
      const signal = job.controller.signal
      try {
        const output = await composeInWorker(art, { signal, onPhase: phase => {
          if (!signal.aborted) job.phase = phase
        } })
        const { report, sheet, sleep } = output
        if (sheet.length + sleep.length > BOARD_BYTES) throw refuse('The pet preview is too large. Draw the poses again.')
        return await operation(async () => {
          const { dir, draft } = await openDraft(draftId, caller)
          signal.throwIfAborted()
          check()
          const files = composeFiles(dir)
          await writeDraftFile(dir, files.atlas, sheet)
          try {
            await writeDraftFile(dir, files.strip, sleep)
            draft.composed = { sheetSha256: sha256(sheet), sleepSha256: sha256(sleep), report }
            await finishJob(dir, draft, job, 'done')
          } catch (error) {
            await rm(files.atlas, { force: true })
            await rm(files.strip, { force: true })
            throw error
          }
          check()
          return { report, preview: { sheet: sheet.toString('base64'), sleep: sleep.toString('base64') } }
        })
      } catch (error) {
        const message = signal.aborted ? CANCELLED : currentError(error, ASSEMBLY_FAILED).message
        await settleJob(job, signal.aborted ? 'cancelled' : 'failed', message)
        throw refuse(message)
      }
    })
  }

  async function exportSaved(pet, selected) {
    if (selected !== true) return { pet }
    try {
      await pets.exportToCodex(pet.id)
      return { pet, exported: { ok: true } }
    } catch (error) {
      return { pet, exported: { ok: false, error: currentError(error, 'The pet could not be added to Codex. Try again.').message } }
    }
  }

  async function finishExport(pet, metaPath, meta, check) {
    check()
    if (meta.replacing) await syncWearers?.(pet, check)
    if (meta.exported) return { pet, exported: meta.exported }
    const result = await exportSaved(pet, meta.exportToCodex)
    if (result.exported) {
      check()
      await writePrivate(metaPath, json({ ...meta, exported: result.exported }))
    }
    return result
  }

  async function savedFor(draftId, caller) {
    const owner = ownerOf(caller)
    if (!DRAFT_ID.test(draftId ?? '')) return undefined
    const root = rootOf(), gen = rt.teamGeneration()
    assertTeam(gen, root)
    const made = await loadJson(join(root, 'made.json')).catch(() => ({}))
    for (const pet of await pets.list()) {
      if (!pet.made || !Object.hasOwn(made, pet.id) || made[pet.id]?.draft !== draftId) continue
      const metaPath = join(rt.home, 'pets', pet.id, 'studio', 'meta.json')
      const meta = await loadJson(metaPath).catch(() => undefined)
      if (meta?.owner !== owner || rt.sameTeam(meta.generation) !== true) throw refuse(WINDOW_CHANGED)
      assertTeam(gen, root)
      return { pet, metaPath, meta, check: () => assertTeam(gen, root) }
    }
  }

  function save({ draftId, name, description = '', exportToCodex }, caller) {
    return operation(async () => {
      const saved = await savedFor(draftId, caller)
      if (saved) {
        const result = await finishExport(saved.pet, saved.metaPath, saved.meta, saved.check)
        const { dir, check } = await openDraft(draftId, caller).catch(error => {
          if (error.message !== 'That draft is no longer available.') throw error
          return {}
        })
        if (dir) {
          check()
          await forget(dir, draftId)
        }
        return result
      }
      const { dir, draft, check } = await openDraft(draftId, caller)
      const displayName = typeof name === 'string' ? name.trim() : ''
      const manifest = { id: 'custom-pet', displayName, description, spriteVersionNumber: 2, spritesheetPath: 'spritesheet.webp' }
      if (!validStudioManifest(manifest, manifest.id)) throw refuse('Use a name of 1 to 60 characters and a description up to 240 characters.')
      const validated = draft.composed
      if (!validated || validated.report.some(line => !line.ok)) throw refuse('Assemble and check the pet before saving it.')
      const files = composeFiles(dir)
      const [sheet, sleep, base, poses, svgSource] = await Promise.all([
        readFile(files.atlas), readFile(files.strip), readFile(conceptFile(dir, draft.chosen)), readFile(join(dir, 'sheet.png')),
        optionalFile(svgFile(dir, draft.chosen)),
      ])
      if (sha256(sheet) !== validated.sheetSha256 || sha256(sleep) !== validated.sleepSha256 || sha256(poses) !== draft.sheet?.sha256) {
        throw refuse('Assemble and check the pet before saving it.')
      }
      const baseDrawing = decodeDrawing(base)
      const basePng = baseDrawing.mediaType === 'image/png' ? base : encodePng(baseDrawing.pixels)
      check()
      const pet = await pets.create(displayName, { description, sheet, sleep, replacing: draft.replacing, studio: {
        draft: draftId, base: basePng, sheet: poses, svgSource, check,
        meta: { owner: draft.owner, generation: draft.generation, style: draft.style, replacing: !!draft.replacing,
          baseKey: draft.concepts.find(value => value.id === draft.chosen)?.key,
          sheetKey: draft.sheet.key, exportToCodex: exportToCodex === true },
      } })
      draft.savedPetId = pet.id
      await writeDraft(dir, draft)
      check()
      const metaPath = join(rt.home, 'pets', pet.id, 'studio', 'meta.json')
      const result = await finishExport(pet, metaPath, await loadJson(metaPath), check)
      check()
      await forget(dir, draftId)
      return result
    })
  }

  function discard({ draftId }, caller) {
    return operation(async () => {
      const { dir, check } = await openDraft(draftId, caller)
      check()
      await forget(dir, draftId)
      return {}
    })
  }

  function warmCatalog() {
    if (catalogWarm === undefined) {
      catalogWarm = Promise.resolve().then(() => rt.catalog()).finally(() => { catalogWarm = undefined })
      catalogWarm.catch(() => {})
    }
    return catalogWarm
  }

  async function quickView(models, service, { fast = true } = {}) {
    const partMs = fast ? QUICK_PART_MS : 2_000
    const initial = sources.quick(models, service, partMs)
    const initialRows = initial.then(view => view.sources)
    const [rows, readers] = await Promise.all([
      initialRows,
      reader.list(models, initialRows, service, { quick: true, partMs, keepPending: fast }),
    ])
    return { initial, rows, readers }
  }

  async function sourceView(payload) {
    const { quick, check, provider } = payload ?? {}
    const service = rt.ctx?.get?.('acpAgents')
    const held = rt.cachedCatalog?.() ?? []
    if (check !== undefined || provider !== undefined) {
      if (quick === true) throw refuse(SOURCES_UNAVAILABLE)
      if (check === 'catalog' && provider === undefined) {
        const models = await within(CATALOG_CHECK_MS, warmCatalog)
        const { rows, readers } = await quickView(models, service)
        return { sources: rows, readers }
      }
      const drawCheck = check === 'draw' && DRAW_CHECK_PROVIDERS.has(provider)
      const readCheck = check === 'read' && typeof provider === 'string'
      if (!drawCheck && !readCheck) throw refuse(SOURCES_UNAVAILABLE)
      const models = held.length ? held : await within(CATALOG_CHECK_MS, warmCatalog)
      if (provider === CLAUDE) {
        const readers = await reader.list(models, [], service, { provider, timeoutMs: READ_CHECK_MS, keepPending: true })
        return { sources: [claudeDrawer(readers, service)], readers }
      }
      if (drawCheck) return sources.check(provider, models, service)
      if (!ACP_READERS.has(provider) && !models.some(model => model.provider === provider && connected(model))) {
        throw refuse(SOURCES_UNAVAILABLE)
      }
      return { readers: await reader.list(models, [], service, { provider, timeoutMs: READ_CHECK_MS, keepPending: true }) }
    }
    if (quick === true) {
      void warmCatalog()
      const { rows, readers } = await quickView(held, service)
      return { sources: rows, readers, ...(!held.length && { listing: true }) }
    }

    const models = await rt.catalog({ fresh: true })
    const { initial, rows, readers } = await quickView(models, service, { fast: false })
    const providers = [...new Set(readers.filter(row => row.pending).map(row => row.provider))]
    const [drawers, ...checks] = await Promise.allSettled([
      sources.list(models, service, initial),
      ...providers.map(provider => reader.list(models, rows, service, { provider, timeoutMs: READ_CHECK_MS })),
    ])
    const byId = new Map(readers.map(row => [row.id, row]))
    for (const [index, result] of checks.entries()) {
      if (result.status === 'fulfilled') {
        for (const row of result.value) byId.set(row.id, row)
      } else {
        for (const { pending, ...row } of readers.filter(row => row.provider === providers[index] && row.pending)) {
          byId.set(row.id, { ...row, state: 'Not checked here yet', retry: true })
        }
      }
    }
    const checkedReaders = orderReaders(models.map(model => byId.get(model.ref)).filter(Boolean))
    const checkedSources = drawers.status === 'fulfilled' ? drawers.value.sources : rows
    return {
      sources: checkedSources.map(row => row.id === CLAUDE
        ? claudeDrawer(checkedReaders.filter(reader => reader.provider === CLAUDE), service) : row),
      readers: checkedReaders,
    }
  }

  return {
    sources: async (payload, caller) => {
      ownerOf(caller)
      const root = rootOf(), generation = rt.teamGeneration()
      assertTeam(generation, root)
      const view = await sourceView(payload).catch(error => { throw currentError(error, SOURCES_UNAVAILABLE) })
      assertTeam(generation, root)
      return view
    },
    start, edit, read, reference, draw, progress, cancel, compose: assemble, save, discard,
    dispose() {
      disposed = true
      const reason = new DOMException(STOPPED_JOB, 'AbortError')
      for (const job of live.values()) job.controller.abort(reason)
      for (const read of reading.values()) read.controller.abort(reason)
      live.clear()
      reading.clear()
    },
  }
}
