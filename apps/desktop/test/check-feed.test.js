import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { feedProblems, parseFeed } from '../scripts/check-feed.mjs'

const sha512 = bytes => createHash('sha512').update(bytes).digest('base64')
// The shape electron-builder writes for NSIS (latest.yml).
const feedOf = ({ exe = 'Automagik-3.65.0-win-x64.exe', sum, size, path = exe }) => `version: 3.65.0
files:
  - url: ${exe}
    sha512: ${sum}
    size: ${size}
path: ${path}
sha512: ${sum}
releaseDate: '2026-11-03T12:00:00.000Z'
`

test('a feed is read for its files, its path and its sha512', () => {
  assert.deepEqual(parseFeed(feedOf({ sum: 'abc==', size: 12 }).replaceAll('\n', '\r\n')), {
    files: [{ url: 'Automagik-3.65.0-win-x64.exe', sha512: 'abc==', size: 12 }], path: 'Automagik-3.65.0-win-x64.exe', sha512: 'abc==',
  })
})

test('the Windows feed must name the installer beside it, with its sha512 and size', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-feed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bytes = Buffer.from('an installer')
  writeFileSync(join(dir, 'Automagik-3.65.0-win-x64.exe'), bytes)
  assert.deepEqual(feedProblems(feedOf({ sum: sha512(bytes), size: bytes.length }), dir), [])
  assert.match(feedProblems(feedOf({ sum: sha512('another build'), size: bytes.length }), dir).join('\n'), /the feed says sha512/)
  assert.match(feedProblems(feedOf({ sum: sha512(bytes), size: 1 }), dir).join('\n'), /the feed says 1 bytes/)
  assert.match(feedProblems(feedOf({ exe: 'Automagik-3.64.0-win-x64.exe', sum: sha512(bytes), size: bytes.length }), dir).join('\n'), /is not beside the feed/)
  assert.match(feedProblems(feedOf({ sum: sha512(bytes), size: bytes.length, path: 'other.exe' }), dir).join('\n'), /path other\.exe is not one of its files/)
  assert.deepEqual(feedProblems('version: 1.0.0\n', dir).slice(0, 1), ['the feed lists no files'])
})

test('a feed must list every kind of download it is asked for: latest-linux.yml the AppImage and the deb', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-feed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bytes = Buffer.from('a package')
  const image = 'Automagik-3.65.0-linux-x86_64.AppImage'
  const deb = 'Automagik-3.65.0-linux-amd64.deb'
  for (const name of [image, deb]) writeFileSync(join(dir, name), bytes)
  const alone = feedOf({ exe: image, sum: sha512(bytes), size: bytes.length })
  const both = alone.replace('\npath:', `\n  - url: ${deb}\n    sha512: ${sha512(bytes)}\n    size: ${bytes.length}\npath:`)
  assert.deepEqual(feedProblems(both, dir, ['.AppImage', '.deb']), [])
  assert.deepEqual(feedProblems(alone, dir), [])
  assert.deepEqual(feedProblems(alone, dir, ['.AppImage', '.deb']), ['the feed lists no .deb'])
  const script = fileURLToPath(new URL('../scripts/check-feed.mjs', import.meta.url))
  const run = text => {
    writeFileSync(join(dir, 'latest-linux.yml'), text)
    return spawnSync(process.execPath, [script, join(dir, 'latest-linux.yml'), '.AppImage', '.deb'], { encoding: 'utf8' })
  }
  assert.equal(run(both).status, 0)
  const refused = run(alone)
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /the feed lists no \.deb/)
})

test('desktop-build.yml refuses a Linux build whose feed leaves out the deb, before its files are kept', () => {
  const text = readFileSync(new URL('../../../.github/workflows/desktop-build.yml', import.meta.url), 'utf8')
  const step = text.slice(text.indexOf('- name: Build Linux AppImage and deb'), text.indexOf('- name: Build macOS dmg'))
  assert.match(step, /electron-builder --linux AppImage deb --publish never\r?\n\s+node scripts\/check-feed\.mjs dist\/latest-linux\.yml \.AppImage \.deb\r?\n/)
  assert.ok(text.indexOf('node scripts/check-feed.mjs dist/latest-linux.yml') < text.indexOf('name: desktop-${{ matrix.target }}'))
})
