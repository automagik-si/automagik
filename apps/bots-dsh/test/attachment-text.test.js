import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { attachmentText } from '../src/host/attachment-text.js'

function fixture(bytes, name = 'notes.txt') {
  const ref = { attachmentId: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, name, bytes: bytes.length }
  let reads = 0, closed = 0, reachedEnd = 0
  const read = async function* () {
    reads++
    try {
      yield bytes.subarray(0, 2)
      yield bytes.subarray(2)
      reachedEnd++
    } finally { closed++ }
  }
  return { ref, read, reads: () => reads, closed: () => closed, reachedEnd: () => reachedEnd }
}

const reading = (text, encoding, cut = false) => ({ kind: 'text', text, shown: text.length, cut, type: 'text', encoding })

for (const [encoding, bytes] of [
  ['UTF-8', Buffer.from('\ufeffText')],
  ['UTF-16LE', Buffer.from('\ufeffText', 'utf16le')],
  ['UTF-16BE', Buffer.from('\ufeffText', 'utf16le').swap16()],
]) {
  test(`${encoding} BOM selects the decoder and stays out of the text`, async () => {
    const { ref, read } = fixture(bytes)
    assert.deepEqual(await attachmentText(ref, { read, maxChars: 100 }), reading('Text', encoding))
  })
}

test('a Windows-1252 CSV containing ç decodes as text', async () => {
  const { ref, read } = fixture(Buffer.from('country,place\nFrance,Besan\xe7on\n', 'latin1'), 'cities.csv')
  assert.deepEqual(await attachmentText(ref, { read, maxChars: 100 }), reading('country,place\nFrance,Besançon\n', 'Windows-1252'))
})

test('a split UTF-8 character at the byte cap stays UTF-8 and closes the reader', async () => {
  const f = fixture(Buffer.from('abcd€tail'))
  assert.deepEqual(await attachmentText(f.ref, { read: f.read, maxChars: 1 }), reading('a', 'UTF-8', true))
  assert.equal(f.closed(), 1)
  assert.equal(f.reachedEnd(), 0)
})

test('the character cap preserves a surrogate pair and an exact byte limit reaches EOF', async () => {
  const f = fixture(Buffer.from('😀'))
  assert.deepEqual(await attachmentText(f.ref, { read: f.read, maxChars: 1 }), reading('', 'UTF-8', true))
  assert.equal(f.reachedEnd(), 1)
  assert.deepEqual(await attachmentText(f.ref, { read: f.read, maxChars: 2 }), reading('😀', 'UTF-8'))
  assert.equal(f.reads(), 2)
  assert.deepEqual(await attachmentText(f.ref, { read: f.read, maxChars: 2 }), reading('😀', 'UTF-8'))
  assert.equal(f.reads(), 2)
})

for (const [name, bytes, type] of [
  ['file.txt', Buffer.from('%PDF-1.7\n'), 'PDF document'],
  ['report.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'Word document'],
  ['sheet.xlsx', Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'Excel workbook'],
  ['slides.pptx', Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'PowerPoint presentation'],
  ['compressed.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'ZIP archive'],
  ['compressed.gz', Buffer.from([0x1f, 0x8b]), 'gzip archive'],
  ['file.bin', Buffer.from([0x61, 0x00, 0x62]), 'BIN file'],
  ['file', Buffer.from([0xff, 0x01]), 'file of unknown type'],
]) {
  test(`${name} with binary contents reports ${type}`, async () => {
    const { ref, read } = fixture(bytes, name)
    assert.deepEqual(await attachmentText(ref, { read, maxChars: 100 }), { kind: 'not-text', type })
  })
}

test('a cached signature still uses the current filename to identify an Office file', async () => {
  const f = fixture(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'one.docx')
  assert.deepEqual(await attachmentText(f.ref, { read: f.read, maxChars: 100 }), { kind: 'not-text', type: 'Word document' })
  assert.deepEqual(await attachmentText({ ...f.ref, name: 'two.zip' }, { read: f.read, maxChars: 100 }), { kind: 'not-text', type: 'ZIP archive' })
  assert.equal(f.reads(), 1)
})

test('the PDF signature is recognized with only one display unit left', async () => {
  const { ref, read } = fixture(Buffer.from('%PDF-1.7'), 'named.txt')
  assert.deepEqual(await attachmentText(ref, { read, maxChars: 1 }), { kind: 'not-text', type: 'PDF document' })
})
