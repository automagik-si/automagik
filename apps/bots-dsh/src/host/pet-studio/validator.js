import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { crc32 } from 'node:zlib'
import { isDeepStrictEqual as equal } from 'node:util'
import {
  CELL, DIRECTIONS, LOOK_ROW, NEUTRAL_COLUMN, ROWS, SLEEP,
} from '../../client/pet-poses.js'
import { validStudioManifest, webpSize } from '../pets.js'
import { pngHeaderSize } from './board.js'
import { DRAWING_BYTES, refuse } from './constants.js'

export const CODEX_V2_ATLAS_SIZE = Object.freeze([1536, 2288])
export const CODEX_V2_SLEEP_SIZE = Object.freeze([1152, 208])
export const CODEX_V2_CELL_SIZE = Object.freeze([CELL.width, CELL.height])
export const CODEX_V2_MAX_MANIFEST_BYTES = 256 * 1024
export const CODEX_V2_MAX_SHEET_BYTES = DRAWING_BYTES
export const CODEX_V2_MAX_FRAME_BYTES = 4 * 1024 * 1024

const atlasFile = 'spritesheet.webp'
const sleepFile = 'sleep.webp'
const sizes = { atlas: CODEX_V2_ATLAS_SIZE, sleep: CODEX_V2_SLEEP_SIZE }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function standardCodexV2Plan({ includeNeutral = false, includeSleep = true } = {}) {
  const plan = []
  function add(group, index, row, column) {
    const name = group + '-' + index
    const sheet = group === 'sleep' ? 'sleep' : 'atlas'
    plan.push({ group, name, sheet, row, column, file: 'frames/' + name + '.png' })
  }
  for (const [group, { row, ms }] of Object.entries(ROWS)) {
    ms.forEach((_, i) => add(group, i, row, i))
  }
  if (includeNeutral) add('neutral', 0, ROWS.idle.row, NEUTRAL_COLUMN)
  for (let i = 0; i < DIRECTIONS; i++) {
    add('look', i, LOOK_ROW + Math.floor(i / CELL.columns), i % CELL.columns)
  }
  if (includeSleep) SLEEP.ms.forEach((_, i) => add('sleep', i, 0, i))
  return plan
}

export function buildCodexV2RowsManifest(options) {
  const rows = {}
  for (const { group, sheet, row, column, file } of standardCodexV2Plan(options)) {
    const timing = sheet === 'sleep' ? SLEEP : ROWS[group]
    const entry = rows[group] ??= {
      image: sheet === 'sleep' ? sleepFile : atlasFile,
      frames: 0, ms: timing ? [...timing.ms] : null, cells: [], files: [],
    }
    entry.frames++
    entry.cells.push([row, column])
    entry.files.push(file)
  }
  return rows
}

export function validateCodexV2Manifest(manifest, {
  expectedId, requireRows = false, requireSleep = true,
} = {}) {
  const errors = []
  const fail = message => errors.push({ code: 'manifest', message, path: 'pet.json' })
  if (!record(manifest) || !validStudioManifest(manifest, manifest.id) ||
      manifest.description.includes('\0') ||
      (expectedId !== undefined && manifest.id !== expectedId)) {
    fail('Invalid Codex v2 identity, name, description, version or spritesheet path.')
  }
  const rows = manifest?.rows
  if (manifest?.cell !== undefined && !equal(manifest.cell, CELL)) fail('Invalid cell dimensions.')
  if (rows !== undefined || requireRows) {
    if (!record(rows)) fail('Missing or invalid rows.')
    else {
      const expected = buildCodexV2RowsManifest({
        includeNeutral: Object.hasOwn(rows, 'neutral'),
        includeSleep: requireSleep || Object.hasOwn(rows, 'sleep'),
      })
      const seen = new Set()
      if (Object.keys(rows).some(key => !Object.hasOwn(expected, key))) fail('Unexpected row.')
      for (const [key, row] of Object.entries(expected)) {
        const actual = rows[key]
        if (!record(actual) || actual.image !== row.image || actual.frames !== row.frames ||
            !equal(actual.ms, row.ms) || !equal(actual.cells, row.cells) ||
            !Array.isArray(actual.files) || actual.files.length !== row.frames) {
          fail('Invalid row ' + key + '.')
          continue
        }
        for (const file of actual.files) {
          if (typeof file !== 'string' || !/^frames\/[a-z0-9-]+\.png$/.test(file) ||
              seen.has(file)) fail('Unsafe or duplicate frame in ' + key + '.')
          seen.add(file)
        }
      }
    }
  }
  return { ok: errors.length === 0, errors, manifest }
}

function rgba(image, [width, height], clean = false) {
  const data = image?.data ?? image
  if (!ArrayBuffer.isView(data) || data.byteLength !== width * height * 4 ||
      (image.data && (image.width !== width || image.height !== height))) {
    throw refuse('Invalid RGBA dimensions.')
  }
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (clean) {
    for (let i = 0; i < bytes.length; i += 4) {
      if (!bytes[i + 3] && (bytes[i] || bytes[i + 1] || bytes[i + 2])) {
        throw refuse('Transparent pixels contain color residue.')
      }
    }
  }
  return bytes
}

function sliceCell(images, { sheet, row, column }) {
  const stride = CELL.width * 4
  const data = Buffer.alloc(stride * CELL.height)
  const width = sizes[sheet][0]
  for (let y = 0; y < CELL.height; y++) {
    const start = (row * CELL.height + y) * width * 4 + column * stride
    images[sheet].copy(data, y * stride, start, start + stride)
  }
  return data
}

async function decoders(codec) {
  if (typeof codec?.decodeWebp === 'function' && typeof codec.decodePng === 'function') {
    return codec
  }
  const { createWebpCodec, decodeImageAsync } = await import('./codec.js')
  const webp = await createWebpCodec(codec)
  return {
    decodeWebp: webp.decode,
    decodePng: async bytes => (await decodeImageAsync(bytes, { codec })).pixels,
  }
}

// Extended WebP has a canvas size as well as a separate compressed image header.
// Check both before handing a potentially much larger bitstream to the decoder.
function checkSheet(bytes, kind, lossless = false) {
  const invalid = () => refuse('Invalid or oversized WebP ' + kind + '.')
  if (!bytes || bytes.length > CODEX_V2_MAX_SHEET_BYTES ||
      !equal(webpSize(bytes), sizes[kind]) || bytes.readUInt32LE(4) + 8 !== bytes.length) {
    throw invalid()
  }
  let found = false
  for (let pos = 12; pos < bytes.length;) {
    if (pos + 8 > bytes.length) throw invalid()
    const type = bytes.toString('latin1', pos, pos + 4)
    const length = bytes.readUInt32LE(pos + 4)
    const next = pos + 8 + length + length % 2
    if (next > bytes.length || type === 'ANMF') throw invalid()
    if (type === 'VP8L' || type === 'VP8 ') {
      if (found || (lossless && type !== 'VP8L')) throw invalid()
      const chunk = bytes.subarray(pos, Math.min(pos + 18, pos + 8 + length))
      const header = Buffer.concat([bytes.subarray(0, 12), chunk])
      if (!equal(webpSize(header), sizes[kind])) throw invalid()
      found = true
    }
    pos = next
  }
  if (!found) throw invalid()
}

function validFrame(bytes) {
  if (!equal(pngHeaderSize(bytes), CODEX_V2_CELL_SIZE)) return false
  let data = false
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const end = pos + 8 + bytes.readUInt32BE(pos)
    if (end + 4 > bytes.length ||
        crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end)) return false
    const type = bytes.toString('latin1', pos + 4, pos + 8)
    if (type === 'IDAT') data = true
    if (type === 'IEND') return data && end === pos + 8 && end + 4 === bytes.length
    pos = end + 4
  }
  return false
}

async function boundedFile(path, limit) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) throw refuse('Invalid or oversized file.')
    const data = Buffer.alloc(info.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset)
      if (!bytesRead) throw refuse('Incomplete file.')
      offset += bytesRead
    }
    return data
  } finally { await handle.close() }
}

async function inspect(dir, frames, strictLayout) {
  if (!(await lstat(dir)).isDirectory()) throw refuse('Expected a directory.')
  const names = await readdir(dir)
  for (const name of names) {
    const info = await lstat(join(dir, name))
    const known = ['pet.json', atlasFile, sleepFile, 'frames'].includes(name)
    const directory = !frames && (name === 'frames' || (!known && !strictLayout))
    if (info.isDirectory() ? !directory : !info.isFile() || (!frames && name === 'frames')) {
      throw refuse('Unexpected file type or symbolic link.')
    }
    if (!frames && strictLayout && !known) throw refuse('Unexpected entry in pet folder.')
  }
  return names
}

export async function validateCodexV2PetFolder(dir, options = {}) {
  const {
    requireSleep = true, requireFrames = false, strictLayout = false, verifyPixels = false, codec,
  } = options
  const checks = []
  const errors = []
  const result = {
    ok: false, dir, version: null, id: null, manifest: null, hasSleep: false, hasFrames: false,
    frameCount: 0, checks, errors,
  }
  let path = '.'
  const pass = message => checks.push({ id: path, ok: true, message })
  try {
    const entries = await inspect(dir, false, strictLayout)
    result.hasSleep = entries.includes(sleepFile)
    result.hasFrames = entries.includes('frames')
    pass('Folder layout')
    path = 'pet.json'
    const json = await boundedFile(join(dir, path), CODEX_V2_MAX_MANIFEST_BYTES)
    const manifest = JSON.parse(json.toString('utf8'))
    result.manifest = manifest
    result.id = manifest?.id ?? null
    result.version = manifest?.spriteVersionNumber ?? null
    const validation = validateCodexV2Manifest(manifest, options)
    if (!validation.ok) {
      errors.push(...validation.errors)
      checks.push({ id: path, ok: false, message: errors[0].message })
      return result
    }
    pass('Codex v2 manifest')
    const decoder = verifyPixels ? await decoders(codec) : undefined
    const images = {}
    for (const [kind, file] of [['atlas', atlasFile], ['sleep', sleepFile]]) {
      if (kind === 'sleep' && !requireSleep && !result.hasSleep && !manifest.rows?.sleep) continue
      path = file
      const bytes = await boundedFile(join(dir, file), CODEX_V2_MAX_SHEET_BYTES)
      checkSheet(bytes, kind, verifyPixels)
      if (decoder) images[kind] = rgba(await decoder.decodeWebp(bytes), sizes[kind], true)
      pass('WebP ' + kind)
    }
    if (requireFrames || result.hasFrames || manifest.rows) {
      path = 'frames'
      const files = await inspect(join(dir, path), true, strictLayout)
      result.frameCount = files.length
      const { rows } = manifest
      const plan = standardCodexV2Plan({
        includeNeutral: rows ? !!rows.neutral : files.includes('neutral-0.png'),
        includeSleep: rows ? !!rows.sleep : result.hasSleep,
      })
      if (files.length !== plan.length) throw refuse('Unexpected frame count.')
      const indices = {}
      const listed = new Set(files.map(name => 'frames/' + name))
      for (const cell of plan) {
        const index = indices[cell.group] ?? 0
        indices[cell.group] = index + 1
        path = rows ? rows[cell.group].files[index] : cell.file
        if (!listed.delete(path)) throw refuse('Missing frame.')
        const bytes = await boundedFile(join(dir, path), CODEX_V2_MAX_FRAME_BYTES)
        if (!validFrame(bytes)) throw refuse('Invalid PNG frame.')
        if (decoder) {
          const frame = rgba(await decoder.decodePng(bytes), CODEX_V2_CELL_SIZE, true)
          if (!frame.equals(sliceCell(images, cell))) throw refuse('Frame differs from its cell.')
        }
        pass('PNG frame')
      }
    }
    result.ok = true
  } catch (error) {
    const message = error?.code === 'bot/refused' ? error.message
      : 'Invalid or unreadable pet file.'
    errors.push({ code: 'invalid-file', message, path })
    checks.push({ id: path, ok: false, message })
  }
  return result
}

export async function assertCodexV2PetFolder(dir, options) {
  const validation = await validateCodexV2PetFolder(dir, options)
  if (!validation.ok) throw Object.assign(refuse(validation.errors[0].message), { validation })
  return validation
}

export async function extractCodexV2Frames(sheetRgba, sleepRgba, {
  includeNeutral = false, codec = 'auto',
} = {}) {
  const { encodePngAsync } = await import('./codec.js')
  const options = { includeNeutral, includeSleep: Boolean(sleepRgba) }
  const images = { atlas: rgba(sheetRgba, sizes.atlas) }
  if (sleepRgba) images.sleep = rgba(sleepRgba, sizes.sleep)
  const frames = []
  for (const cell of standardCodexV2Plan(options)) {
    const data = sliceCell(images, cell)
    const png = await encodePngAsync({ ...CELL, data }, { codec })
    frames.push({ name: cell.name, file: cell.file, png })
  }
  return { rows: buildCodexV2RowsManifest(options), frames }
}

export async function writeCodexV2PetFolder(targetDir, {
  id, displayName, description = '', sheet, sleep, includeFrames = true, includeNeutral = false,
  codec = 'auto', verifyPixels = false, extraManifest,
}) {
  const manifest = {
    ...extraManifest, id, displayName, description, spriteVersionNumber: 2,
    spritesheetPath: atlasFile,
  }
  delete manifest.rows
  delete manifest.cell
  const target = resolve(targetDir)
  if (!targetDir || !basename(target) || target === process.cwd() ||
      process.cwd().startsWith(target + sep) || !validateCodexV2Manifest(manifest).ok) {
    throw refuse('Invalid pet destination or manifest.')
  }
  const atlas = Buffer.from(sheet)
  const strip = Buffer.from(sleep)
  checkSheet(atlas, 'atlas')
  checkSheet(strip, 'sleep')
  const parent = dirname(target)
  const prefix = '.' + basename(target) + '.' + process.pid + '.' + randomUUID()
  const stage = join(parent, prefix + '.tmp')
  const old = join(parent, prefix + '.old')
  await mkdir(parent, { recursive: true })
  await mkdir(stage, { mode: 0o700 })
  try {
    if (includeFrames) {
      const decoder = await decoders(codec)
      const { rows, frames } = await extractCodexV2Frames(
        await decoder.decodeWebp(atlas), await decoder.decodeWebp(strip), { includeNeutral, codec })
      manifest.rows = rows
      manifest.cell = { ...CELL }
      await mkdir(join(stage, 'frames'))
      for (const { file, png } of frames) await writeFile(join(stage, file), png)
    }
    await writeFile(join(stage, 'pet.json'), JSON.stringify(manifest, null, 2) + '\n')
    await writeFile(join(stage, atlasFile), atlas)
    await writeFile(join(stage, sleepFile), strip)
    const validation = await assertCodexV2PetFolder(stage, {
      expectedId: id, requireSleep: true, requireFrames: includeFrames, requireRows: includeFrames,
      strictLayout: true, verifyPixels, codec,
    })
    const prior = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (prior && !prior.isDirectory()) throw refuse('Expected a pet folder.')
    if (prior) await rename(target, old)
    try { await rename(stage, target) } catch (error) {
      if (prior) await rename(old, target)
      throw error
    }
    if (prior) await rm(old, { recursive: true, force: true })
    validation.dir = targetDir
    return { ok: true, dir: targetDir, id, manifest: validation.manifest, validation }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
