import { REFERENCE_BYTES, refuse } from './constants.js'

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex')

export function pngHeaderSize(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_MAGIC) &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
  }
}

export function jpegHeaderSize(bytes) {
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

export function withinBounds(size, side, pixels) {
  return size !== undefined && size.every(n => n > 0 && n <= side) && size[0] * size[1] <= pixels
}

export function fromBase64(base64, limit, message) {
  if (typeof base64 !== 'string' || base64.length > 4 * Math.ceil(limit / 3)) throw refuse(message)
  const bytes = Buffer.from(base64, 'base64')
  if (!bytes.length || bytes.length > limit || bytes.toString('base64') !== base64) {
    throw refuse(message)
  }
  return bytes
}

// The board fits each reference into one quadrant, preserving its aspect ratio.
export function pasteRgba(source, board, side, left, top) {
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

// Yield smaller candidates until the caller's PNG encoder meets its byte budget.
export function* buildReferenceBoardPixels(pictures) {
  if (pictures.length > 4) throw refuse('Use up to four references.')
  const columns = pictures.length === 1 ? 1 : 2
  const longest = Math.max(...pictures.map(({ width, height }) => Math.max(width, height)))
  for (let side = Math.min(1536 / columns, longest); side > 0; side = Math.floor(side * 0.85)) {
    const width = columns * side
    const pixels = { width, height: width, data: Buffer.alloc(width * width * 4) }
    pictures.forEach((picture, index) => {
      pasteRgba(picture, pixels, side, (index % columns) * side, Math.floor(index / columns) * side)
    })
    yield pixels
  }
  throw refuse('The reference board is too large.')
}

export function buildThumbnailPixels(picture) {
  const side = Math.min(160, Math.max(picture.width, picture.height))
  const pixels = { width: side, height: side, data: Buffer.alloc(side * side * 4) }
  pasteRgba(picture, pixels, side, 0, 0)
  return pixels
}

export function checkReference(bytes, mimeType) {
  if (mimeType !== 'image/png' || bytes.length > REFERENCE_BYTES ||
      !withinBounds(pngHeaderSize(bytes), 2048, 4_000_000)) throw invalidReference()
}

export const invalidReference = () =>
  refuse('Use a PNG reference up to 4 MiB, 2048 pixels per side and 4 megapixels.')
