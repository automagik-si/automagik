// Pets: animated Bot avatars in the Codex pet format, the one codex-pets.net shares and Codex
// keeps in ~/.codex/pets: a folder with a pet.json and one spritesheet.webp atlas of 192x208
// cells, eight to a row (v1: 9 rows; v2: 11, the last two the sixteen directions a pet looks
// in). A pet may also carry the DSH extension's sleep strip (sleep.webp). Three places hold
// them: the pets this plugin ships (Genie first), the team's own (<home>/pets: installed from
// codex-pets.net, or copied from Codex's folder when picked), and Codex's folder, read only.
// Nothing reaches codex-pets.net until the person opens the Pets tab or picks a pet there.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { direntKind, readDirWithFallback } from './dirent-kind.js'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inUnfoldInstance } from './constants.js'
import { isWindowsReservedName } from '../shared/windows-names.js'

export const MARKET = 'https://codex-pets.net'
const MARKET_ASSETS = `${MARKET}/assets/`
export const CELL = Object.freeze({ width: 192, height: 208, columns: 8 })
// The atlas sizes, by format version.
const ATLAS = Object.freeze({ 1: [1536, 1872], 2: [1536, 2288] })
const SLEEP = [1152, 208]
const MAX_SHEET = 12 * 1024 * 1024
const BUILTIN = fileURLToPath(new URL('./pets/', import.meta.url))
export const SOURCES = Object.freeze(['builtin', 'team', 'codex'])
export const SORTS = Object.freeze(['popular', 'new', 'views', 'random'])
const PAGE_SIZE = 24
const TIMEOUT_MS = 15_000

export const cleanPetId = id => (typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) && !id.includes('..') ? id : undefined)
/**
 * Genie, the pet a Bot of kind genie wears (the client's GENIE_PET), and the one a Bot falls
 * back to: the approved full-body figure (dev/art/genie-approved-v5), a v2 atlas with its
 * sleep strip. Its id is the one installed teams already keep.
 */
export const GENIE_CLAY = Object.freeze({ source: 'builtin', id: 'genie-clay', version: 2, sleep: true })
/**
 * A Bot's pet as this plugin ships it. Genie's atlas was v1 (nine rows) before the approved
 * figure; a pet kept from then names that version, and a v2 atlas read as v1 draws the wrong
 * cells. So Genie is always the Genie shipped; any other pet is returned as it is.
 */
export const shippedPet = pet => (pet?.source === 'builtin' && pet.id === GENIE_CLAY.id ? { ...GENIE_CLAY } : pet)
/** Whether this plugin ships the builtin pet `id` (a folder of its own with a pet.json), whatever the instance lists. */
export const shipsPet = id => cleanPetId(id) !== undefined && existsSync(join(BUILTIN, id, 'pet.json'))
const fail = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })

/** A WebP's width and height, from its header (VP8, VP8L or VP8X), or undefined. */
export function webpSize(bytes) {
  if (bytes.length < 30 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') return undefined
  const chunk = bytes.toString('latin1', 12, 16)
  if (chunk === 'VP8X') return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)]
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21)
    return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)]
  }
  if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
  return undefined
}

/** The Codex format version of a spritesheet's bytes (1 or 2), or undefined for anything else. */
export function sheetVersion(bytes) {
  const size = webpSize(bytes)
  if (!size) return undefined
  const found = Object.entries(ATLAS).find(([, [width, height]]) => size[0] === width && size[1] === height)
  return found ? Number(found[0]) : undefined
}
export const isSleepStrip = (bytes) => { const size = webpSize(bytes); return size?.[0] === SLEEP[0] && size?.[1] === SLEEP[1] }

const refused = message => fail(message, 'bot/refused')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const ADOPT_MADE = 'A pet you made already uses this name.'
const EXISTS = new Set(['EEXIST', 'ENOTEMPTY'])
const DRAFT_ID = /^d-[a-z0-9]{16}$/
const STAGE_AGE = 24 * 60 * 60 * 1000
const PET_BACKUP = /^\.(.+)\.\d+\.[a-f\d-]{36}\.old$/i

export function validStudioManifest(raw, id) {
  return !!cleanPetId(id) && raw?.id === id && typeof raw.displayName === 'string' &&
    raw.displayName === raw.displayName.trim() && raw.displayName.length >= 1 && raw.displayName.length <= 60 &&
    !/\p{Cc}/u.test(raw.displayName) && typeof raw.description === 'string' && raw.description.length <= 240 &&
    raw.spriteVersionNumber === 2 && raw.spritesheetPath === 'spritesheet.webp'
}

function studioSlug(name) {
  const ascii = name.normalize('NFKD').replace(/\p{Mark}/gu, '').toLowerCase()
  const slug = ascii.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'custom-pet'
  return (isWindowsReservedName(slug) ? 'pet-' + slug : slug).slice(0, 40).replace(/-+$/, '')
}

async function directoryNames(dir, options) {
  try {
    return options?.withFileTypes ? await readDirWithFallback(dir) : await readdir(dir, options)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return []
  }
}

async function pathExists(file) {
  try { await lstat(file); return true } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return false
  }
}

const madeFile = teamDir => join(dirname(teamDir), 'pet-studio', 'made.json')
async function madeOf(teamDir) {
  let raw
  try { raw = JSON.parse(await readFile(madeFile(teamDir), 'utf8')) } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return Object.create(null)
  }
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') throw refused('The pet library could not be read.')
  return Object.assign(Object.create(null), raw)
}

const privateFile = (file, contents) => writeFile(file, contents, { mode: 0o600, flag: 'wx' })
const pretty = value => JSON.stringify(value, null, 2) + '\n'

async function writeMade(teamDir, made) {
  const file = madeFile(teamDir)
  const stage = join(dirname(file), '.made.' + randomUUID() + '.tmp')
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  try {
    await privateFile(stage, pretty(made))
    await rename(stage, file)
  } finally {
    await rm(stage, { force: true })
  }
}

async function sweepStaging(dir) {
  const cutoff = Date.now() - STAGE_AGE
  for (const rawEntry of await directoryNames(dir, { withFileTypes: true })) {
    const entry = await direntKind(dir, rawEntry)
    if (!entry.isDirectory || !/^\..+\.tmp$/.test(entry.name)) continue
    const path = join(dir, entry.name)
    const info = await lstat(path).catch(() => undefined)
    if (info?.isDirectory() && info.mtimeMs < cutoff) await rm(path, { recursive: true, force: true })
  }
}

// A pet.json, kept to what the team shows; its sheet must be a file beside it.
function manifestOf(raw, fallbackId) {
  const id = cleanPetId(raw?.id) ?? cleanPetId(fallbackId)
  const sheet = typeof raw?.spritesheetPath === 'string' && /^[\w.-]+\.webp$/i.test(raw.spritesheetPath) ? raw.spritesheetPath : 'spritesheet.webp'
  if (!id) return undefined
  const name = String(raw?.displayName ?? raw?.name ?? id).trim().slice(0, 60) || id
  return { id, name, description: String(raw?.description ?? '').trim().slice(0, 240), sheet, from: typeof raw?.from === 'string' ? raw.from : undefined }
}

export function createPets({ home, codexHome = join(homedir(), '.codex'), builtinDir = BUILTIN, fetch: get = globalThis.fetch, warn = () => {}, unfold = inUnfoldInstance, canRecover = () => true }) {
  // The team's home may be settled after the channel is made, so it is read on use.
  const teamDirOf = () => join(typeof home === 'function' ? home() : home, 'pets')
  const dirOf = source => (source === 'builtin' ? builtinDir : source === 'team' ? teamDirOf() : join(codexHome, 'pets'))
  let mutations = Promise.resolve()
  const removing = new Set()
  function mutate(action) {
    const teamDir = teamDirOf()
    const next = mutations.then(() => action(teamDir))
    mutations = next.catch(() => undefined)
    return next
  }

  async function readPet(source, id, root = dirOf(source), made, dir = join(root, id)) {
    let raw
    try { raw = JSON.parse(await readFile(join(dir, 'pet.json'), 'utf8')) } catch { return undefined }
    const manifest = manifestOf(raw, id)
    if (!manifest || manifest.id !== id) return undefined
    let bytes
    try {
      if ((await stat(join(dir, manifest.sheet))).size > MAX_SHEET) return undefined
      bytes = await readFile(join(dir, manifest.sheet))
    } catch { return undefined }
    const version = sheetVersion(bytes)
    if (version === undefined) return undefined
    const strip = await readFile(join(dir, 'sleep.webp')).catch(() => undefined)
    const sleep = strip !== undefined && isSleepStrip(strip)
    const isMade = typeof made?.sheetSha256 === 'string' && sha256(bytes) === made.sheetSha256
    const rev = isMade && sleep ? createHash('sha256').update(bytes).update(strip).digest('hex').slice(0, 16) : undefined
    return { ...manifest, source, version, sleep, dir,
      ...(isMade ? { made: true } : {}), ...(rev ? { rev } : {}) }
  }

  async function completePet(teamDir, id, record, dir) {
    if (!record) return undefined
    const pet = await readPet('team', id, teamDir, record, dir)
    if (!pet?.made || pet.version !== 2 || !pet.sleep) return undefined
    const [strip, base, poses, meta] = await Promise.all([
      readFile(join(pet.dir, 'sleep.webp')), isFile(join(pet.dir, 'studio', 'base.png')),
      isFile(join(pet.dir, 'studio', 'sheet.png')), isFile(join(pet.dir, 'studio', 'meta.json')),
    ])
    if (sha256(strip) === record.sleepSha256 && base && poses && meta) return pet
  }

  const isFile = async path => (await lstat(path).catch(() => undefined))?.isFile() === true

  // made.json is the commit point for a replacement or deletion. A backup
  // matching that record can put back the last complete version after a crash.
  async function recover(teamDir, made) {
    if (!canRecover()) return
    for (const rawEntry of await directoryNames(teamDir, { withFileTypes: true })) {
      const entry = await direntKind(teamDir, rawEntry)
      const id = entry.isDirectory && PET_BACKUP.exec(entry.name)?.[1]
      if (!id || !cleanPetId(id)) continue
      const backup = join(teamDir, entry.name)
      const target = join(teamDir, id)
      if (!made[id]) {
        const meta = await readFile(join(backup, 'studio', 'meta.json'), 'utf8').then(JSON.parse).catch(() => undefined)
        if (await completePet(teamDir, id, meta?.made, backup) && canRecover()) {
          await rm(backup, { recursive: true, force: true })
        }
      } else if (await completePet(teamDir, id, made[id])) {
        if (canRecover()) await rm(backup, { recursive: true, force: true })
      } else if (await completePet(teamDir, id, made[id], backup) && canRecover()) {
        await rm(target, { recursive: true, force: true })
        await rename(backup, target)
      }
    }
  }

  async function recovered(teamDir) {
    const made = await madeOf(teamDir)
    await recover(teamDir, made)
    return made
  }

  async function listIn(source, root = dirOf(source), made) {
    let names = []
    try {
      const entries = await readDirWithFallback(root)
      names = (await Promise.all(entries.map(entry => direntKind(root, entry))))
        .filter(entry => entry.isDirectory)
        .map(entry => entry.name)
    } catch { return [] }
    const pets = await Promise.all(names.filter(cleanPetId).map(async name => {
      const verified = made?.[name] && await completePet(root, name, made[name])
      return verified || readPet(source, name, root)
    }))
    return pets.filter(Boolean)
  }

  const view = ({ dir: _dir, sheet: _sheet, ...pet }) => pet

  /** The pets on this computer: the plugin's own, the team's, then Codex's not copied yet. */
  async function list() {
    const [builtin, team, codex] = await Promise.all([
      listIn('builtin'),
      mutate(async teamDir => listIn('team', teamDir, await recovered(teamDir).catch(() => undefined))),
      listIn('codex'),
    ])
    const kept = new Set(team.map(pet => pet.id))
    // Unfold's pet is listed only in Unfold's own instance; the character select follows this list.
    const ours = unfold() ? builtin : builtin.filter(pet => pet.id !== 'unfold')
    return [...ours, ...team, ...codex.filter(pet => !kept.has(pet.id))].map(view)
  }

  /** A pet's sheet (or `part: 'sleep'`, its sleep strip) for the route, or undefined. */
  async function file(source, id, part = 'sheet') {
    if (!SOURCES.includes(source) || !cleanPetId(id)) return undefined
    const read = async root => {
      const pet = await readPet(source, id, root)
      if (!pet || (part === 'sleep' && !pet.sleep)) return undefined
      return readFile(join(pet.dir, part === 'sleep' ? 'sleep.webp' : pet.sheet))
    }
    if (source !== 'team') return read(dirOf(source))
    return mutate(async teamDir => {
      await recovered(teamDir).catch(() => undefined)
      return read(teamDir)
    })
  }

  const timed = () => AbortSignal.timeout(TIMEOUT_MS)
  async function marketJson(path) {
    const response = await get(`${MARKET}${path}`, { headers: { accept: 'application/json' }, signal: timed() })
    if (!response.ok) throw fail(`codex-pets.net answered ${response.status}`, 'bot/unavailable')
    return response.json()
  }
  const assetUrl = url => (typeof url === 'string' && url.startsWith(MARKET_ASSETS) ? url : undefined)
  const marketView = pet => ({
    id: pet.id,
    name: String(pet.displayName ?? pet.id).slice(0, 60),
    description: String(pet.description ?? '').slice(0, 240),
    kind: typeof pet.kind === 'string' ? pet.kind : undefined,
    by: typeof pet.ownerName === 'string' ? pet.ownerName.slice(0, 60) : undefined,
    version: pet.spriteVersionNumber === 2 ? 2 : 1,
    poster: assetUrl(pet.posterUrl),
    // Its sheet, for the character select's preview before it is picked.
    sheet: assetUrl(pet.spritesheetUrl),
    likes: Number(pet.likeCount) || 0,
  })

  /** One page of codex-pets.net, safe content only. */
  async function browse({ query = '', page = 1, sort = 'popular' } = {}) {
    const params = new URLSearchParams({ page: String(Math.max(1, Math.floor(Number(page)) || 1)), pageSize: String(PAGE_SIZE) })
    const q = String(query ?? '').trim().slice(0, 80)
    if (q) params.set('q', q)
    if (SORTS.includes(sort) && sort !== 'new') params.set('sort', sort)
    const answer = await marketJson(`/api/pets?${params}`)
    const pets = (Array.isArray(answer?.pets) ? answer.pets : []).filter(pet => cleanPetId(pet?.id) && pet.ownerShadowbanned !== true)
    return { pets: pets.map(marketView), page: Number(answer?.page) || 1, pages: Number(answer?.totalPages) || 1, total: Number(answer?.total) || 0 }
  }

  // A pet is written beside the others under a temporary name and moved in whole.
  function keep(id, manifest, sheet, sleep) {
    return mutate(async teamDir => {
      const made = await recovered(teamDir)
      if (Object.keys(made).some(name => name.toLowerCase() === id.toLowerCase())) throw refused(ADOPT_MADE)
      await mkdir(teamDir, { recursive: true })
      await sweepStaging(teamDir)
      const next = join(teamDir, `.${id}.${process.pid}.${randomUUID()}.tmp`)
      await mkdir(next)
      try {
        await writeFile(join(next, 'pet.json'), pretty({ id, displayName: manifest.name, description: manifest.description,
          spriteVersionNumber: sheetVersion(sheet), spritesheetPath: 'spritesheet.webp', ...(manifest.from ? { from: manifest.from } : {}) }))
        await writeFile(join(next, 'spritesheet.webp'), sheet)
        if (sleep) await writeFile(join(next, 'sleep.webp'), sleep)
        await rm(join(teamDir, id), { recursive: true, force: true })
        await rename(next, join(teamDir, id))
      } finally {
        await rm(next, { recursive: true, force: true })
      }
      const pet = await readPet('team', id, teamDir)
      if (!pet) throw fail('That pet could not be kept')
      return view(pet)
    })
  }

  function sameCreation(record, expected) {
    return record?.draft === expected.draft && record.sheetSha256 === expected.sheetSha256 &&
      record.sleepSha256 === expected.sleepSha256
  }

  async function previousCreation(teamDir, teamNames, made, expected) {
    for (const id of teamNames.filter(cleanPetId)) {
      let record = made[id]
      if (!record) {
        // A crash after the directory rename can leave the discovery record unwritten.
        try { record = JSON.parse(await readFile(join(teamDir, id, 'studio', 'meta.json'), 'utf8')).made } catch { continue }
      }
      if (!sameCreation(record, expected)) continue
      const pet = await readPet('team', id, teamDir, record)
      if (pet?.made && pet.version === 2 && pet.sleep && sha256(await readFile(join(pet.dir, 'sleep.webp'))) === record.sleepSha256) {
        if (!made[id]) {
          made[id] = record
          await writeMade(teamDir, made)
        }
        return view(pet)
      }
    }
  }

  async function withStage(teamDir, id, manifest, sheet, sleep, studio, made, publish) {
    const stage = join(teamDir, `.${id}.${process.pid}.${randomUUID()}.tmp`)
    const artDir = join(stage, 'studio')
    await mkdir(stage, { mode: 0o700 })
    try {
      await mkdir(artDir, { mode: 0o700 })
      await privateFile(join(stage, 'pet.json'), pretty(manifest))
      await privateFile(join(stage, 'spritesheet.webp'), sheet)
      await privateFile(join(stage, 'sleep.webp'), sleep)
      await privateFile(join(artDir, 'base.png'), studio.base)
      if (studio.svgSource) await privateFile(join(artDir, 'base.svg'), studio.svgSource)
      await privateFile(join(artDir, 'sheet.png'), studio.sheet)
      await privateFile(join(artDir, 'meta.json'), pretty({ ...studio.meta, made }))
      return await publish(stage)
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }

  function create(name, { description = '', sheet, sleep, studio, replacing } = {}) {
    return mutate(async teamDir => {
      const displayName = typeof name === 'string' ? name.trim() : ''
      const slug = studioSlug(displayName)
      const manifest = { id: slug, displayName, description, spriteVersionNumber: 2, spritesheetPath: 'spritesheet.webp' }
      if (!validStudioManifest(manifest, slug)) throw refused('Use a name of 1 to 60 characters and a description up to 240 characters.')
      if (!Buffer.isBuffer(sheet) || sheet.length > MAX_SHEET || sheetVersion(sheet) !== 2 ||
          !Buffer.isBuffer(sleep) || sleep.length > MAX_SHEET || !isSleepStrip(sleep) ||
          !DRAFT_ID.test(studio?.draft ?? '') || !Buffer.isBuffer(studio.base) || !Buffer.isBuffer(studio.sheet)) {
        throw refused('The pet images are incomplete. Assemble the pet again.')
      }
      studio.check?.()
      const made = await recovered(teamDir)
      await mkdir(teamDir, { recursive: true })
      await sweepStaging(teamDir)
      const record = { draft: studio.draft, sheetSha256: sha256(sheet), sleepSha256: sha256(sleep), at: Date.now() }
      const teamNames = await directoryNames(teamDir)
      const previous = await previousCreation(teamDir, teamNames, made, record)
      if (previous && (!replacing || previous.id === replacing.id)) return previous
      if (replacing) {
        const { id, rev } = replacing
        const current = await requireMade(teamDir, id, made)
        if (current.rev !== rev || current.name !== replacing.name) throw refused('This pet changed. Open it again to edit it.')
        record.replaced = true
        return withStage(teamDir, id, { ...manifest, id }, sheet, sleep, studio, record, stage =>
          withBackup(teamDir, id, studio.check, async target => {
            await rename(stage, target)
            const pet = await completePet(teamDir, id, record)
            if (!pet) throw refused('The saved pet could not be read. Try again.')
            studio.check?.()
            made[id] = record
            await writeMade(teamDir, made)
            return view(pet)
          }))
      }
      const taken = new Set([...teamNames, ...await directoryNames(builtinDir), ...await directoryNames(dirOf('codex')),
        ...Object.keys(made)].map(id => id.toLowerCase()))
      for (let index = 1; ; index++) {
        const suffix = index === 1 ? '' : `-${index}`
        const id = slug.slice(0, 40 - suffix.length).replace(/-+$/, '') + suffix
        if (taken.has(id)) continue
        const created = await withStage(teamDir, id, { ...manifest, id }, sheet, sleep, studio, record, async stage => {
          if ((await directoryNames(teamDir)).some(name => name.toLowerCase() === id)) return false
          studio.check?.()
          try { await rename(stage, join(teamDir, id)) } catch (error) {
            if (EXISTS.has(error?.code)) return false
            throw error
          }
          return true
        })
        if (!created) continue
        const pet = await readPet('team', id, teamDir, record)
        if (pet?.version !== 2 || !pet.sleep) throw refused('The saved pet could not be read. Try again.')
        made[id] = record
        await writeMade(teamDir, made)
        return view(pet)
      }
    })
  }

  async function requireMade(teamDir, id, made) {
    if (!cleanPetId(id)) throw refused('Unknown pet')
    const pet = await completePet(teamDir, id, made[id])
    if (!pet) throw refused('Only pets you made can be changed here.')
    return pet
  }

  async function withBackup(teamDir, id, check, change) {
    const target = join(teamDir, id)
    const backup = join(teamDir, `.${id}.${process.pid}.${randomUUID()}.old`)
    check?.()
    await rename(target, backup)
    let result
    try {
      result = await change(target)
    } catch (error) {
      await rm(target, { recursive: true, force: true })
      await rename(backup, target)
      throw error
    }
    // A failed cleanup is retried by recovery. The registry commit already succeeded.
    await rm(backup, { recursive: true, force: true }).catch(() => {})
    return result
  }

  function studioOf(id) {
    return mutate(async teamDir => {
      const pet = await requireMade(teamDir, id, await recovered(teamDir))
      const studio = join(pet.dir, 'studio')
      const [base, sheet, meta, svgSource] = await Promise.all([
        readFile(join(studio, 'base.png')), readFile(join(studio, 'sheet.png')),
        readFile(join(studio, 'meta.json'), 'utf8').then(JSON.parse),
        readFile(join(studio, 'base.svg')).catch(error => { if (error.code !== 'ENOENT') throw error }),
      ])
      return { pet: view(pet), base, sheet, meta, svgSource }
    })
  }

  function renamePet(id, name, check) {
    return mutate(async teamDir => {
      const pet = await requireMade(teamDir, id, await recovered(teamDir))
      const file = join(pet.dir, 'pet.json')
      const manifest = JSON.parse(await readFile(file, 'utf8'))
      manifest.displayName = typeof name === 'string' ? name.trim() : ''
      if (!validStudioManifest(manifest, id)) throw refused('Use a name of 1 to 60 characters and a description up to 240 characters.')
      const stage = join(pet.dir, '.pet.' + randomUUID() + '.tmp')
      try {
        await privateFile(stage, pretty(manifest))
        check?.()
        await rename(stage, file)
      } finally {
        await rm(stage, { force: true })
      }
      return view({ ...pet, name: manifest.displayName })
    })
  }

  function remove(id, { check, releaseWearers }) {
    return mutate(async teamDir => {
      const made = await recovered(teamDir)
      if (cleanPetId(id) && !Object.hasOwn(made, id) && !await pathExists(join(teamDir, id))) return
      await requireMade(teamDir, id, made)
      check()
      const key = join(teamDir, id)
      removing.add(key)
      try {
        await releaseWearers()
        await withBackup(teamDir, id, check, async () => {
          delete made[id]
          await writeMade(teamDir, made)
        })
      } finally {
        removing.delete(key)
      }
    })
  }

  function exportToCodex(id) {
    return mutate(async teamDir => {
      if (!cleanPetId(id)) throw refused('Unknown pet')
      await recovered(teamDir)
      const pet = await readPet('team', id, teamDir)
      if (pet?.version !== 2 || !pet.sleep) throw refused('The team pet is missing its atlas or sleep strip.')
      const dir = dirOf('codex')
      const target = join(dir, id)
      const occupied = () => refused(`Codex already has a pet named ${id}; it was left as it is.`)
      await mkdir(dir, { recursive: true })
      await sweepStaging(dir)
      const exists = async () => await pathExists(target) ||
        (await directoryNames(dir)).some(name => name.toLowerCase() === id.toLowerCase())
      if (await exists()) throw occupied()
      const stage = join(dir, `.${id}.${randomUUID()}.tmp`)
      await mkdir(stage, { mode: 0o700 })
      try {
        await privateFile(join(stage, 'pet.json'), await readFile(join(pet.dir, 'pet.json')))
        await privateFile(join(stage, 'spritesheet.webp'), await readFile(join(pet.dir, pet.sheet)))
        await privateFile(join(stage, 'sleep.webp'), await readFile(join(pet.dir, 'sleep.webp')))
        if (await exists()) throw occupied()
        try { await rename(stage, target) } catch (error) {
          if (EXISTS.has(error?.code)) throw occupied()
          throw error
        }
        return { id }
      } finally {
        await rm(stage, { recursive: true, force: true })
      }
    })
  }

  async function download(url) {
    const response = await get(url, { signal: timed() })
    if (!response.ok) throw fail(`codex-pets.net answered ${response.status}`, 'bot/unavailable')
    if (Number(response.headers.get('content-length')) > MAX_SHEET) throw fail('That pet\'s spritesheet is too large')
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length > MAX_SHEET) throw fail('That pet\'s spritesheet is too large')
    return bytes
  }

  /**
   * Makes a pet the team's, so a Bot wearing it never depends on the network or Codex's
   * folder: from codex-pets.net (`market`), or copied from Codex's own (`codex`). The plugin's
   * own pets are used where they are.
   */
  async function verifiedStudioPet(source, id) {
    if (source !== 'team' || !cleanPetId(id)) return undefined
    const teamDir = teamDirOf()
    const key = join(teamDir, id)
    if (removing.has(key)) return undefined
    // Roster admission may hold a wearer lock while removal holds the mutation queue.
    const pet = await completePet(teamDir, id, (await madeOf(teamDir))[id])
    if (pet && teamDirOf() === teamDir && !removing.has(key)) return view(pet)
  }

  async function adopt(source, id) {
    const clean = cleanPetId(id)
    if (!clean) throw fail('Unknown pet')
    if (source === 'builtin' || source === 'team') {
      const pet = source === 'builtin' ? await readPet(source, clean) : await mutate(async teamDir => {
        const record = (await recovered(teamDir).catch(() => undefined))?.[clean]
        const made = await completePet(teamDir, clean, record)
        if (!made) return readPet(source, clean, teamDir)
        return record.replaced ? made : { ...made, rev: undefined }
      })
      if (!pet) throw fail('That pet is gone', 'bot/not-found')
      return view(pet)
    }
    if (source === 'codex') {
      const pet = await readPet('codex', clean)
      if (!pet) throw fail('That pet is gone from Codex\'s folder', 'bot/not-found')
      let sleep
      try { sleep = pet.sleep ? await readFile(join(pet.dir, 'sleep.webp')) : undefined } catch { sleep = undefined }
      return keep(clean, { ...pet, from: 'codex' }, await readFile(join(pet.dir, pet.sheet)), sleep)
    }
    if (source !== 'market') throw fail('Unknown pet source')
    const answer = await marketJson(`/api/pets/${encodeURIComponent(clean)}`)
    const listed = answer?.pet
    const url = assetUrl(listed?.spritesheetUrl)
    if (!listed || listed.id !== clean || !url) throw fail('codex-pets.net does not list that pet', 'bot/not-found')
    const sheet = await download(url)
    if (sheetVersion(sheet) === undefined) throw fail('That pet\'s spritesheet is not in the Codex format (1536x1872 or 1536x2288 WebP)')
    const manifest = manifestOf(listed, clean)
    warn('ds-bot: pet %s installed from codex-pets.net', clean)
    return keep(clean, { ...manifest, from: `${MARKET}/#/pets/${clean}` }, sheet)
  }

  /**
   * Writes a pet the team made (a character baked into an atlas) to Codex's own folder, so
   * Codex's pet picker lists it: its sheet with a pet.json, or (`part: 'sleep'`) the sleep
   * strip beside a sheet written before.
   */
  async function toCodex(id, { name, description = '', bytes, part = 'sheet' }) {
    const clean = cleanPetId(id)
    if (!clean) throw fail('Unknown pet')
    const dir = join(codexHome, 'pets', clean)
    if (part === 'sleep') {
      if (!isSleepStrip(bytes)) throw fail('The sleep strip is not 1152x208 WebP')
      await stat(join(dir, 'pet.json')).catch(() => { throw fail('Write the pet before its sleep strip') })
      await writeFile(join(dir, 'sleep.webp'), bytes)
      return { id: clean, dir }
    }
    const version = sheetVersion(bytes)
    if (version === undefined) throw fail('The spritesheet is not in the Codex format')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'spritesheet.webp'), bytes)
    await writeFile(join(dir, 'pet.json'), `${JSON.stringify({ id: clean, displayName: String(name ?? clean).slice(0, 60), description: String(description).slice(0, 240), spriteVersionNumber: version, spritesheetPath: 'spritesheet.webp' }, null, 2)}\n`)
    return { id: clean, dir }
  }

  return { list, file, browse, adopt, verifiedStudioPet, toCodex, create, exportToCodex, studioOf, rename: renamePet, remove }
}
