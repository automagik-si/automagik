import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'

const MiB = 1024 * 1024
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex')
export const REFERENCE_BYTES = 4 * MiB
export const BOARD_BYTES = 8 * MiB
export const DRAWING_BYTES = 12 * MiB
export const DRAWING_UNAVAILABLE = 'The drawing service could not draw this. Try again.'
export const refuse = message => Object.assign(new Error(message), { code: 'bot/refused' })

function pngSize(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_MAGIC) &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
  }
}

function jpegSize(bytes) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return undefined
  let offset = 2
  while (offset + 3 < bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return undefined
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) return undefined
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)]
    }
    offset += length
  }
}

function within(size, side, pixels) {
  return size !== undefined && size.every(n => n > 0 && n <= side) && size[0] * size[1] <= pixels
}

export function fromBase64(base64, limit, message) {
  if (typeof base64 !== 'string' || base64.length > 4 * Math.ceil(limit / 3)) throw refuse(message)
  const bytes = Buffer.from(base64, 'base64')
  if (!bytes.length || bytes.length > limit || bytes.toString('base64') !== base64) throw refuse(message)
  return bytes
}

export const encodePng = ({ data, width, height }) => PNG.sync.write({ data, width, height }, { colorType: 6 })

export function cleanReference(bytes, mimeType, decode = PNG.sync.read) {
  const invalid = () => refuse('Use a PNG reference up to 4 MiB, 2048 pixels per side and 4 megapixels.')
  if (mimeType !== 'image/png' || bytes.length > REFERENCE_BYTES || !within(pngSize(bytes), 2048, 4_000_000)) {
    throw invalid()
  }
  try {
    const pixels = decode(bytes)
    return { pixels, png: encodePng(pixels) }
  } catch {
    throw invalid()
  }
}

// The canonical RGBA PNG can be larger than the original compressed upload.
export function readReference(bytes) {
  if (!within(pngSize(bytes), 2048, 4_000_000)) throw refuse('This reference could not be read.')
  try { return PNG.sync.read(bytes) } catch { throw refuse('This reference could not be read.') }
}

export function decodeDrawing(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
  if (bytes.length <= DRAWING_BYTES) {
    const png = pngSize(bytes)
    const size = png ?? jpegSize(bytes)
    if (within(size, 4096, 16_000_000)) {
      try {
        const pixels = png ? PNG.sync.read(bytes) : jpeg.decode(bytes, {
          useTArray: true, formatAsRGBA: true, maxResolutionInMP: 16, maxMemoryUsageInMB: 256,
        })
        if (pixels.width === size[0] && pixels.height === size[1]) {
          return { data: bytes, mediaType: png ? 'image/png' : 'image/jpeg', pixels }
        }
      } catch { /* Only canonical PNG and bounded PNG/JPEG decoders are used here. */ }
    }
  }
  throw refuse(DRAWING_UNAVAILABLE)
}

// The board fits each reference into one quadrant, preserving its aspect ratio.
function paste(source, board, side, left, top) {
  const scale = Math.min(1, side / Math.max(source.width, source.height))
  const width = Math.max(1, Math.round(source.width * scale))
  const height = Math.max(1, Math.round(source.height * scale))
  const x0 = left + Math.floor((side - width) / 2)
  const y0 = top + Math.floor((side - height) / 2)
  for (let y = 0; y < height; y++) {
    const sy = Math.min(source.height - 1, Math.floor((y + 0.5) * source.height / height))
    for (let x = 0; x < width; x++) {
      const sx = Math.min(source.width - 1, Math.floor((x + 0.5) * source.width / width))
      const from = (sy * source.width + sx) * 4
      if (source.data[from + 3] === 0) continue
      board.data.set(source.data.subarray(from, from + 4), ((y + y0) * board.width + x + x0) * 4)
    }
  }
}

export function referenceBoard(pictures, byteLimit = BOARD_BYTES) {
  if (!pictures.length) return undefined
  const columns = pictures.length === 1 ? 1 : 2
  const longest = Math.max(...pictures.map(({ width, height }) => Math.max(width, height)))
  let side = Math.min(1536 / columns, longest)
  for (;;) {
    const width = columns * side
    const pixels = { width, height: width, data: Buffer.alloc(width * width * 4) }
    pictures.forEach((picture, index) => paste(picture, pixels, side, (index % columns) * side, Math.floor(index / columns) * side))
    const data = encodePng(pixels)
    if (data.length <= byteLimit) return { data, mediaType: 'image/png', pixels }
    side = Math.floor(side * 0.85)
  }
}

export function referenceThumbnail(picture) {
  const side = Math.min(160, Math.max(picture.width, picture.height))
  const pixels = { width: side, height: side, data: Buffer.alloc(side * side * 4) }
  paste(picture, pixels, side, 0, 0)
  return 'data:image/png;base64,' + encodePng(pixels).toString('base64')
}
