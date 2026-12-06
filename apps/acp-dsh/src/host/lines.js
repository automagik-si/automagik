// Linear bounded NDJSON line splitter to avoid O(n^2) concatenation or oversized lines.
export const MAX_LINE_CHARS = 64 * 1024 * 1024

export function lineSplitter(onLine, { maxLineChars = MAX_LINE_CHARS } = {}) {
  let chunks = []
  let charLen = 0
  let skipping = false
  return {
    push(text) {
      if (typeof text !== 'string' || text.length === 0) return
      let start = 0
      while (start < text.length) {
        const nl = text.indexOf('\n', start)
        if (nl === -1) {
          if (!skipping) {
            const part = text.slice(start)
            if (charLen + part.length > maxLineChars) {
              chunks = []
              charLen = 0
              skipping = true
            } else {
              chunks.push(part)
              charLen += part.length
            }
          }
          break
        }
        if (skipping) {
          skipping = false
        } else {
          const part = text.slice(start, nl)
          if (charLen + part.length <= maxLineChars) {
            chunks.push(part)
            const full = chunks.length === 1 ? chunks[0] : chunks.join('')
            chunks = []
            charLen = 0
            const line = full.endsWith('\r') ? full.slice(0, -1) : full
            if (line.length > 0) onLine(line)
          } else {
            chunks = []
            charLen = 0
          }
        }
        start = nl + 1
      }
    },
    flush() {
      if (!skipping && charLen > 0) {
        const full = chunks.length === 1 ? chunks[0] : chunks.join('')
        const line = full.endsWith('\r') ? full.slice(0, -1) : full
        if (line.length > 0) onLine(line)
      }
      chunks = []
      charLen = 0
      skipping = false
    },
  }
}
