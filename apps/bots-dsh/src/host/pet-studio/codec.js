import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BOARD_BYTES, DRAWING_BYTES, DRAWING_UNAVAILABLE, refuse } from './constants.js'
import {
  buildReferenceBoardPixels, buildThumbnailPixels, checkReference, invalidReference,
  jpegHeaderSize, pngHeaderSize, withinBounds,
} from './board.js'

function available(name) {
  try { return import.meta.resolve(name) } catch { return undefined }
}

// A checkout can install just the sibling bake tool. Node otherwise only searches
// ancestors of this module, including when called from a worker.
async function sharpModule() {
  const url = available('sharp')
  if (url) return (await import(url)).default
  const pets = createRequire(new URL('../../../../automagik-pets/package.json', import.meta.url))
  let path
  try { path = pets.resolve('sharp') } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    // A mounted checkout may be separate from the app that installed Sharp.
    path = createRequire(join(process.cwd(), 'package.json')).resolve('sharp')
  }
  return (await import(pathToFileURL(path).href)).default
}

const raw = ({ data, width, height }) => [
  Buffer.from(data.buffer, data.byteOffset, data.byteLength),
  { raw: { width, height, channels: 4 } },
]

async function decodeSharp(bytes) {
  const sharp = await sharpModule()
  const { data, info } = await sharp(Buffer.from(bytes), { limitInputPixels: 16_000_000 })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { width: info.width, height: info.height, data }
}

async function wasmCodec() {
  const encoderPath = import.meta.resolve('@jsquash/webp/encode.js')
  // Resolve the codec's dependency from its own install, including in pnpm's layout.
  const { simd } = createRequire(encoderPath)('wasm-feature-detect')
  const [encoder, decoder, useSimd] = await Promise.all([
    import(encoderPath), import('@jsquash/webp/decode.js'), simd(),
  ])
  const compile = async path => WebAssembly.compile(await readFile(new URL(path, encoderPath)))
  const [encodeWasm, decodeWasm] = await Promise.all([
    compile(useSimd ? './codec/enc/webp_enc_simd.wasm' : './codec/enc/webp_enc.wasm'),
    compile('./codec/dec/webp_dec.wasm'),
  ])
  await encoder.init(encodeWasm)
  decoder.init(decodeWasm)
  return {
    kind: 'wasm',
    encode: (image, options) => encoder.default(image, { ...options, lossless: 1, exact: 1 }),
    decode: bytes => decoder.default(new Uint8Array(bytes).slice().buffer),
  }
}

let wasm
export async function createWebpCodec(preference = 'auto') {
  if (preference === 'auto') preference = available('@jsquash/webp/encode.js') ? 'wasm' : 'sharp'
  if (preference === 'wasm') return wasm ??= wasmCodec()
  if (preference === 'sharp') {
    const sharp = await sharpModule()
    return {
      kind: 'sharp',
      encode: image => sharp(...raw(image)).webp({ lossless: true, exact: true }).toBuffer(),
      async decode(bytes) {
        const { width, height, data } = await decodeSharp(bytes)
        return { width, height, data: new Uint8ClampedArray(data) }
      },
    }
  }
  if (typeof preference?.encode !== 'function' || typeof preference.decode !== 'function') {
    throw refuse('Choose a valid WebP codec.')
  }
  return {
    kind: 'custom', encode: preference.encode.bind(preference),
    decode: preference.decode.bind(preference),
  }
}

async function decode(bytes, png, size, codec) {
  let pixels
  if (codec !== 'sharp' && png && available('pngjs')) {
    const { PNG } = await import('pngjs')
    pixels = PNG.sync.read(bytes)
  } else if (codec !== 'sharp' && !png && available('jpeg-js')) {
    const { default: jpeg } = await import('jpeg-js')
    pixels = jpeg.decode(bytes, {
      formatAsRGBA: true, maxResolutionInMP: 16, maxMemoryUsageInMB: 256,
    })
  } else {
    pixels = await decodeSharp(bytes)
  }
  const { width, height, data } = pixels
  if (width !== size[0] || height !== size[1] || data.length !== width * height * 4) {
    throw refuse(DRAWING_UNAVAILABLE)
  }
  return { width, height, data }
}

export async function decodeImageAsync(data, { codec = 'auto' } = {}) {
  if (data?.byteLength <= DRAWING_BYTES) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const png = pngHeaderSize(bytes)
    const size = png ?? jpegHeaderSize(bytes)
    if (withinBounds(size, 4096, 16_000_000)) {
      try {
        const pixels = await decode(bytes, png, size, codec)
        return { data: bytes, mediaType: png ? 'image/png' : 'image/jpeg', pixels }
      } catch { /* Keep decoder details private. */ }
    }
  }
  throw refuse(DRAWING_UNAVAILABLE)
}

export async function encodePngAsync(pixels, { codec = 'auto' } = {}) {
  if (codec !== 'sharp' && available('pngjs')) {
    const { PNG } = await import('pngjs')
    return PNG.sync.write({ ...pixels, data: raw(pixels)[0] }, { colorType: 6 })
  }
  return (await sharpModule())(...raw(pixels)).png().toBuffer()
}

export async function readReferenceAsync(bytes, { codec = 'auto' } = {}) {
  // A canonical RGBA copy can be larger than the bounded upload.
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const size = pngHeaderSize(data)
  if (withinBounds(size, 2048, 4_000_000)) {
    try { return await decode(data, true, size, codec) } catch { /* invalid reference */ }
  }
  throw refuse('This reference could not be read.')
}

export async function cleanReferenceAsync(bytes, mimeType, options = {}) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  checkReference(data, mimeType)
  try {
    const pixels = await readReferenceAsync(data, options)
    return { pixels, png: await encodePngAsync(pixels, options) }
  } catch { throw invalidReference() }
}

export async function referenceBoardAsync(pictures, { byteLimit = BOARD_BYTES, codec } = {}) {
  if (!pictures.length) return undefined
  for (const pixels of buildReferenceBoardPixels(pictures)) {
    const data = await encodePngAsync(pixels, { codec })
    if (data.length <= byteLimit) return { data, mediaType: 'image/png', pixels }
  }
}

export async function referenceThumbnailAsync(picture, options = {}) {
  const png = await encodePngAsync(buildThumbnailPixels(picture), options)
  return 'data:image/png;base64,' + png.toString('base64')
}
