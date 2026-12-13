import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'

import {
  BOARD_BYTES, DRAWING_BYTES, DRAWING_UNAVAILABLE, REFERENCE_BYTES, refuse,
} from './constants.js'
import {
  buildReferenceBoardPixels, buildThumbnailPixels, checkReference, fromBase64, invalidReference,
  jpegHeaderSize, pngHeaderSize, withinBounds,
} from './board.js'

export { BOARD_BYTES, DRAWING_BYTES, DRAWING_UNAVAILABLE, REFERENCE_BYTES, refuse, fromBase64 }

export const encodePng = ({ data, width, height }) => PNG.sync.write({ data, width, height }, { colorType: 6 })

export function cleanReference(bytes, mimeType, decode = PNG.sync.read) {
  checkReference(bytes, mimeType)
  try {
    const pixels = decode(bytes)
    return { pixels, png: encodePng(pixels) }
  } catch {
    throw invalidReference()
  }
}

// The canonical RGBA PNG can be larger than the original compressed upload.
export function readReference(bytes) {
  if (!withinBounds(pngHeaderSize(bytes), 2048, 4_000_000)) {
    throw refuse('This reference could not be read.')
  }
  try { return PNG.sync.read(bytes) } catch { throw refuse('This reference could not be read.') }
}

export function decodeDrawing(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
  if (bytes.length <= DRAWING_BYTES) {
    const png = pngHeaderSize(bytes)
    const size = png ?? jpegHeaderSize(bytes)
    if (withinBounds(size, 4096, 16_000_000)) {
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

export function referenceBoard(pictures, byteLimit = BOARD_BYTES) {
  if (!pictures.length) return undefined
  for (const pixels of buildReferenceBoardPixels(pictures)) {
    const data = encodePng(pixels)
    if (data.length <= byteLimit) return { data, mediaType: 'image/png', pixels }
  }
}

export function referenceThumbnail(picture) {
  return 'data:image/png;base64,' + encodePng(buildThumbnailPixels(picture)).toString('base64')
}
