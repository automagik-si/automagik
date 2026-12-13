import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { abortable } from '../attachment-text.js'
import { fromBase64 } from './board.js'
import {
  cleanReferenceAsync, decodeImageAsync, encodePngAsync, readReferenceAsync,
  referenceBoardAsync, referenceThumbnailAsync,
} from './codec.js'
import { BAD_BACKGROUND } from './compose.js'
import {
  BOARD_BYTES, DRAFT_LIMITS, DRAWING_BYTES, DRAWING_UNAVAILABLE, PROMPT_MAX, refuse,
} from './constants.js'
import { entries, writeDraftFile } from './draft-files.js'
import { assertImageProvider } from './http-provider.js'
import { runImageTask } from './image-task.js'
import { chooseChroma, cleanBrief, conceptPrompt, refinePrompt, sheetPrompt } from './prompts.js'
import { writeCodexV2PetFolder } from './validator.js'
import { imageWorker } from './worker.js'

export * from './prompts.js'
export * from './compose.js'
export * from './validator.js'
export * from './http-provider.js'
export * from './codec.js'
export {
  DRAFT_LIMITS, REFERENCE_BYTES, BOARD_BYTES, DRAWING_BYTES, DRAWING_UNAVAILABLE, refuse,
} from './constants.js'

export const loadSvgDraw = () => import('./svg-draw.js')

async function task(input, { useWorker = true, signal, onPhase }) {
  signal?.throwIfAborted()
  if (useWorker) {
    if (typeof input.codec !== 'string') throw refuse('Use a custom codec with useWorker: false.')
    return imageWorker(input, { signal, onPhase })
  }
  return abortable(() => runImageTask(input, onPhase), signal)
}

export async function mattePreview({
  base, baseKey, maxSide = 512, byteLimit = BOARD_BYTES, codec = 'auto', useWorker, signal,
}) {
  const input = { mode: 'matte', base, baseKey, maxSide, byteLimit, codec }
  return Buffer.from((await task(input, { useWorker, signal })).png)
}

export async function composePet({
  base, sheet, baseKey, sheetKey, codec = 'auto', useWorker, signal, onPhase,
}) {
  // Check the provisional manifest at V8. Export checks the caller's final metadata separately.
  const manifest = {
    id: 'draft', displayName: 'Draft', description: '',
    spriteVersionNumber: 2, spritesheetPath: 'spritesheet.webp',
  }
  const result = await task({ base, sheet, baseKey, sheetKey, codec, manifest },
    { useWorker, signal, onPhase })
  const { sheet: atlas, sleep, report } = result
  return { sheet: Buffer.from(atlas), sleep: Buffer.from(sleep), report }
}

export async function composeAndExportPet(options) {
  const output = await composePet(options)
  options.signal?.throwIfAborted()
  const { targetDir, id, displayName, description, includeFrames, verifyPixels, codec } = options
  const saved = await writeCodexV2PetFolder(targetDir, {
    id, displayName, description, includeFrames, verifyPixels, codec, ...output,
  })
  return { ...saved, ...output }
}

const ageLimit = 7 * 24 * 60 * 60 * 1000
const draftPattern = /^d-[0-9a-f]{16}$/
const folders = ['refs', 'concepts', 'compose']
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const invalid = () => refuse('This draft is missing or has changed.')
const conceptPath = id => join('concepts', id)
const refPath = id => join('refs', id + '.png')
const atlas = join('compose', 'spritesheet.webp')
const strip = join('compose', 'sleep.webp')

async function canonical(path) {
  try { return await realpath(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return join(await canonical(dirname(path)), basename(path))
  }
}

async function separate(root, targetDir) {
  const drafts = await realpath(root)
  const target = await canonical(resolve(targetDir))
  const inside = (a, b) => a === b || a.startsWith(b + sep)
  if (inside(target, drafts) || inside(drafts, target)) {
    throw refuse('Keep exported pets separate from private drafts.')
  }
}

function registry(provider, providers) {
  const list = provider ? [provider] : providers instanceof Map
    ? providers.values() : Object.values(providers ?? {})
  const map = new Map()
  for (const item of list) {
    assertImageProvider(item)
    if (map.has(item.id)) throw refuse('Duplicate image provider.')
    map.set(item.id, item)
  }
  return map
}

export function createHeadlessPetStudio({
  draftsDir, provider, providers, defaultProvider, codec = 'auto', useWorker = true,
  now = Date.now, limits = DRAFT_LIMITS,
} = {}) {
  if (typeof draftsDir !== 'string' || !draftsDir.trim()) throw refuse('Choose a drafts folder.')
  const root = resolve(draftsDir)
  if (!basename(root) || root === process.cwd() || process.cwd().startsWith(root + sep)) {
    throw refuse('Choose a dedicated drafts folder.')
  }
  const sources = registry(provider, providers)
  const fallback = defaultProvider ?? sources.keys().next().value
  if (!sources.has(fallback)) throw refuse('Choose an image provider.')
  limits = Object.freeze({ ...DRAFT_LIMITS, ...limits })
  const lifetime = new AbortController()
  let queue = Promise.resolve()

  // Serialize updates so an earlier draw cannot invalidate a later sheet or exported draft.
  function schedule(action, caller) {
    const signal = caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal
    const work = queue.then(() => {
      signal.throwIfAborted()
      return action(signal)
    })
    queue = work.catch(() => {})
    return work
  }

  async function open(draftId) {
    if (typeof draftId !== 'string' || !draftPattern.test(draftId)) throw invalid()
    const dir = join(root, draftId)
    for (const path of [root, dir, ...folders.map(name => join(dir, name))]) {
      if (!(await lstat(path)).isDirectory()) throw invalid()
    }
    const read = async (file, hash) => {
      const path = join(dir, file)
      const info = await lstat(path)
      if (!info.isFile() || info.size > limits.bytes) throw invalid()
      const bytes = await readFile(path)
      if (hash !== undefined && digest(bytes) !== hash) throw invalid()
      return bytes
    }
    const draft = JSON.parse(await read('draft.json'))
    if (draft.draftId !== draftId || !draft.refs.every(ref => /^r-[0-9a-f-]{36}$/.test(ref.id)) ||
        !draft.concepts.every(item => /^c-[0-9a-f-]{36}$/.test(item.id))) throw invalid()
    const put = (file, bytes) => writeDraftFile(dir, join(dir, file), bytes, limits.bytes)
    const save = () => put('draft.json', Buffer.from(JSON.stringify(draft)))
    const remove = file => rm(join(dir, file), { force: true })
    return { dir, draft, read, put, save, remove }
  }

  async function view({ draft, read }) {
    const concepts = []
    for (const item of draft.concepts) {
      const concept = { ...item }
      if (!concept.previewError) {
        const suffix = concept.key ? '.preview.png' : ''
        concept.previewBase64 = (await read(conceptPath(item.id) + suffix)).toString('base64')
      }
      concepts.push(concept)
    }
    const { draftId, refs, prompt, style, brief, chosen, sheet, composed } = draft
    return { draftId, limits, refs, concepts, prompt, style, brief, chosen, sheet, composed }
  }

  async function start({ resume = false } = {}) {
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (!(await lstat(root)).isDirectory()) throw invalid()
    await chmod(root, 0o700)
    const active = []
    for (const entry of await entries(root)) {
      if (!entry.isDirectory() || !draftPattern.test(entry.name)) continue
      const saved = await open(entry.name).catch(() => undefined)
      const path = join(root, entry.name)
      const created = saved?.draft.created ?? (await lstat(path)).mtimeMs
      if (now() - created > ageLimit) await rm(path, { recursive: true, force: true })
      else active.push(saved)
    }
    if (resume) {
      const recent = active.filter(item => item?.draft.refs.length || item?.draft.concepts.length)
        .sort((a, b) => b.draft.created - a.draft.created)[0]
      return recent ? view(recent) : {}
    }
    if (active.length >= limits.drafts) throw refuse('Discard a draft before starting another.')
    const draftId = 'd-' + randomBytes(8).toString('hex')
    const dir = join(root, draftId)
    await mkdir(dir, { mode: 0o700 })
    try {
      for (const child of folders) await mkdir(join(dir, child), { mode: 0o700 })
      const draft = { draftId, created: now(), refs: [], concepts: [] }
      const json = Buffer.from(JSON.stringify(draft))
      await writeDraftFile(dir, join(dir, 'draft.json'), json, limits.bytes)
      return { draftId, limits }
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw error
    }
  }

  async function addReference({ draftId, bytes, base64, mimeType = 'image/png' }) {
    const { draft, put, save, remove } = await open(draftId)
    if (draft.refs.length >= limits.references) throw refuse('Too many references.')
    const data = bytes ?? fromBase64(base64, limits.referenceBytes, 'Invalid reference.')
    if (data.byteLength > limits.referenceBytes) throw refuse('Reference is too large.')
    const { png, pixels } = await cleanReferenceAsync(data, mimeType, { codec })
    const id = 'r-' + randomUUID()
    const thumb = await referenceThumbnailAsync(pixels, { codec })
    await put(refPath(id), png)
    draft.refs.push({ id, thumb })
    try { await save() } catch (error) {
      await remove(refPath(id))
      throw error
    }
    return { refs: draft.refs }
  }

  async function removeReference({ draftId, refId }) {
    const { draft, save, remove } = await open(draftId)
    if (!draft.refs.some(ref => ref.id === refId)) throw invalid()
    draft.refs = draft.refs.filter(ref => ref.id !== refId)
    await save()
    await remove(refPath(refId))
    return { refs: draft.refs }
  }

  async function draw(step, args, signal) {
    const { draftId, from, providerId = fallback, model, onPartial } = args
    const { draft, read, put, save, remove } = await open(draftId)
    const source = sources.get(providerId)
    if (!source) throw refuse('Unknown image provider.')
    const count = step === 'concepts' ? args.count ?? 2 : 1
    if (!Number.isInteger(count) || count < 1 || count > 3) throw refuse('Invalid drawing count.')
    const brief = step === 'concepts' && args.brief !== undefined
      ? cleanBrief(args.brief) : undefined
    let input, prior
    if (step === 'concepts') {
      const pictures = []
      for (const ref of draft.refs) {
        pictures.push(await readReferenceAsync(await read(refPath(ref.id)), { codec }))
      }
      input = await referenceBoardAsync(pictures, { codec })
    } else {
      prior = draft.concepts.find(item => item.id === from)
      if (!prior) throw refuse('Choose a concept in this draft.')
      input = await decodeImageAsync(await read(conceptPath(from), prior.sha256), { codec })
    }
    const text = step === 'sheet' ? prior.description
      : brief ? JSON.stringify(brief) : args.prompt
    if (typeof text !== 'string' || !text.trim()) throw refuse('Say what to draw.')
    const style = (brief?.style ?? args.style ?? prior?.style ?? draft.style) === 'clay'
      ? 'clay' : 'freeform'
    const change = text.trim()
    const description = step === 'refine'
      ? [prior.description, change].filter(Boolean).join(' ').slice(0, PROMPT_MAX)
      : change.slice(0, PROMPT_MAX)
    const key = source.nativeAlpha ? undefined
      : chooseChroma(description, input?.pixels, prior?.key)
    const template = value => step === 'sheet' ? sheetPrompt(key)
      : step === 'refine' ? refinePrompt(value, style, key)
      : conceptPrompt(value, style, key, !!input, !!brief)
    const prompt = template(change.slice(0, PROMPT_MAX - template('').length))
    if (step === 'concepts') Object.assign(draft, { prompt: description, style, brief })
    const concepts = []
    for (let i = 0; i < count; i++) {
      const result = await abortable(() => source.draw({
        prompt, size: '1024x1024', input, signal, step, style, model, onPartial,
      }), signal)
      signal.throwIfAborted()
      const bytes = result.data ?? fromBase64(result.base64, DRAWING_BYTES, DRAWING_UNAVAILABLE)
      const drawing = await decodeImageAsync(bytes, { codec })
      const type = result.mimeType ?? result.mediaType
      if (type && type !== drawing.mediaType) throw refuse(DRAWING_UNAVAILABLE)
      if (step === 'sheet') {
        const png = drawing.mediaType === 'image/png' ? drawing.data
          : await encodePngAsync(drawing.pixels, { codec })
        if (png.length > DRAWING_BYTES) throw refuse(DRAWING_UNAVAILABLE)
        signal.throwIfAborted()
        await put('sheet.png', png)
        draft.sheet = { key, sha256: digest(png) }
        draft.chosen = from
        delete draft.composed
        await save()
        await Promise.all([remove(atlas), remove(strip)])
        return { draftId, chosen: from, sheetSha256: draft.sheet.sha256, key }
      }
      const id = 'c-' + randomUUID()
      const item = {
        id, key, mediaType: drawing.mediaType, description, style, sha256: digest(bytes),
      }
      let preview = drawing.data
      if (key) {
        try {
          preview = await mattePreview({ base: bytes, baseKey: key, codec, useWorker, signal })
        } catch (error) {
          if (error.message !== BAD_BACKGROUND) throw error
          item.previewError = BAD_BACKGROUND
          preview = undefined
        }
      }
      const file = conceptPath(id)
      const previewFile = file + '.preview.png'
      try {
        signal.throwIfAborted()
        await put(file, drawing.data)
        if (key && preview) await put(previewFile, preview)
        draft.concepts.push(item)
        await save()
      } catch (error) {
        await Promise.all([remove(file), remove(previewFile)])
        throw error
      }
      concepts.push({ ...item, previewBase64: preview?.toString('base64') })
    }
    return step === 'refine' ? { draftId, concept: concepts[0] } : { draftId, concepts }
  }

  async function compose({ draftId, codec: selected = codec, onPhase }, signal) {
    const { draft, read, put, save } = await open(draftId)
    const chosen = draft.concepts.find(item => item.id === draft.chosen)
    if (!chosen || !draft.sheet) throw refuse('Draw the poses first.')
    const output = await composePet({
      base: await read(conceptPath(chosen.id), chosen.sha256), baseKey: chosen.key,
      sheet: await read('sheet.png', draft.sheet.sha256), sheetKey: draft.sheet.key,
      codec: selected, useWorker, signal, onPhase,
    })
    signal.throwIfAborted()
    await put(atlas, output.sheet)
    await put(strip, output.sleep)
    draft.composed = {
      sheetSha256: digest(output.sheet), sleepSha256: digest(output.sleep), report: output.report,
    }
    await save()
    return { draftId, ...output }
  }

  async function exportPet({
    draftId, targetDir, id, displayName, description, includeFrames, verifyPixels,
    codec: selected = codec, keepDraft = false,
  }) {
    const { dir, draft, read } = await open(draftId)
    const { report, sheetSha256, sleepSha256 } = draft.composed ?? {}
    if (!Array.isArray(report) || report.length !== 10 ||
        !report.every((check, i) => check?.id === 'V' + (i + 1) && check.ok === true) ||
        !sheetSha256 || !sleepSha256) throw refuse('Assemble and check the pet first.')
    await separate(root, targetDir)
    const saved = await writeCodexV2PetFolder(targetDir, {
      id, displayName, description, includeFrames, verifyPixels, codec: selected,
      sheet: await read(atlas, sheetSha256), sleep: await read(strip, sleepSha256),
    })
    if (!keepDraft) await rm(dir, { recursive: true, force: true })
    return { ...saved, report }
  }

  const drawing = step => args => schedule(signal => draw(step, args, signal), args.signal)
  return {
    listProviders: () => Array.from(sources.values(), ({ id, name = id, nativeAlpha = false }) =>
      ({ id, name, nativeAlpha })),
    start: args => schedule(() => start(args)),
    getDraft: id => schedule(async () => view(await open(id))),
    addReference: args => schedule(() => addReference(args)),
    removeReference: args => schedule(() => removeReference(args)),
    drawConcepts: drawing('concepts'),
    refineConcept: drawing('refine'),
    drawSheet: drawing('sheet'),
    compose: args => schedule(signal => compose(args, signal), args.signal),
    exportPet: args => schedule(() => exportPet(args)),
    discard: id => schedule(async () => {
      const { dir } = await open(id)
      await rm(dir, { recursive: true, force: true })
      return {}
    }),
    dispose: () => lifetime.abort(),
  }
}
