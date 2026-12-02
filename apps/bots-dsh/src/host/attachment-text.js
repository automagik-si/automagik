import { extname } from 'node:path'

const CACHE_MAX = 32
const caches = new WeakMap()
const PDF = Buffer.from('%PDF-')
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const GZIP = Buffer.from([0x1f, 0x8b])
const OFFICE_TYPES = new Map([
  ['.docx', 'Word document'],
  ['.xlsx', 'Excel workbook'],
  ['.pptx', 'PowerPoint presentation'],
])

// Observe late failures without waiting for a store or policy lookup that ignores Stop.
export async function abortable(work, signal) {
  signal?.throwIfAborted()
  let stop
  const cancelled = new Promise((_, reject) => {
    stop = () => reject(signal.reason)
    signal?.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal?.throwIfAborted()
      return work()
    }), cancelled])
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}

async function readPrefix(ref, read, signal, limit) {
  const source = await abortable(() => read(ref, signal), signal)
  const iterator = source[Symbol.asyncIterator]()
  const chunks = []
  let size = 0
  let capped = false
  let done = false
  try {
    while (!done) {
      const next = await abortable(() => iterator.next(), signal)
      done = next.done
      if (done) break
      const chunk = next.value
      const kept = Math.min(chunk.byteLength, limit - size)
      chunks.push(chunk.subarray(0, kept))
      size += kept
      // At the advertised EOF let the reader finish its integrity check.
      if (kept < chunk.byteLength || (size === limit && ref.bytes > size)) {
        capped = true
        break
      }
    }
  } finally {
    if (!done) {
      const close = () => iterator.return?.()
      if (signal?.aborted) void Promise.resolve().then(close).catch(() => {})
      else await abortable(close, signal)
    }
  }
  return { bytes: Buffer.concat(chunks, size), capped }
}

function decodeText(bytes, capped) {
  let encoding = 'UTF-8'
  let bom = false
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'UTF-16LE'
    bom = true
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = 'UTF-16BE'
    bom = true
  } else {
    bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  }
  let text
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: capped })
  } catch {
    if (bom || bytes.some(byte => byte <= 0x08 || byte === 0x0b ||
        (byte >= 0x0e && byte <= 0x1f) || byte === 0x7f)) return undefined
    encoding = 'Windows-1252'
    text = new TextDecoder(encoding).decode(bytes)
  }
  if (text.includes('\u0000')) return undefined
  return { text, encoding }
}

async function extract(ref, read, signal, limit) {
  const { bytes, capped } = await readPrefix(ref, read, signal, limit)
  if (bytes.subarray(0, PDF.length).equals(PDF)) return { format: 'pdf' }
  if (bytes.subarray(0, ZIP.length).equals(ZIP)) return { format: 'zip' }
  if (bytes.subarray(0, GZIP.length).equals(GZIP)) return { format: 'gzip' }
  return { ...decodeText(bytes, capped), capped }
}

// Map one attachment to its text or a named type. Future extractors can use the
// detected format here. The display name can differ for the same stored bytes.
export async function prepareAttachmentText(ref, { read, signal, maxChars, mask }) {
  signal?.throwIfAborted()
  let cache = caches.get(read)
  if (cache === undefined) caches.set(read, cache = new Map())
  let entry = cache.get(ref.attachmentId)
  const limit = Math.max(PDF.length, (maxChars + (mask?.lookahead ?? 0)) * 4)
  if (entry?.limit !== limit) {
    const result = await extract(ref, read, signal, limit)
    signal?.throwIfAborted()
    entry = { limit, result }
    cache.set(ref.attachmentId, entry)
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
  }
  const { format, text: raw, capped, encoding } = entry.result
  if (raw !== undefined) return (maxChars, mask, redact) => {
    const masked = (capped ? mask?.cut?.(raw) : undefined) ?? mask?.(raw) ?? raw
    const text = redact?.(masked) ?? masked
    let shown = Math.min(text.length, maxChars)
    const last = text.charCodeAt(shown - 1)
    if (shown < text.length && last >= 0xd800 && last <= 0xdbff) shown--
    return { kind: 'text', type: 'text', text: text.slice(0, shown), shown, cut: capped || shown < text.length, encoding }
  }
  const ext = extname(ref.name ?? '').toLowerCase()
  let type
  if (format === 'pdf') type = 'PDF document'
  else if (format === 'zip') type = OFFICE_TYPES.get(ext) ?? 'ZIP archive'
  else if (format === 'gzip') type = 'gzip archive'
  else type = ext.length > 1 ? `${ext.slice(1).toUpperCase()} file` : 'file of unknown type'
  return () => ({ kind: 'not-text', type })
}

export async function attachmentText(ref, options) {
  const render = await prepareAttachmentText(ref, options)
  return render(options.maxChars, options.mask)
}
