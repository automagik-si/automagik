import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const COPY = join(PLUGIN, 'src', 'host', 'live-chat')
const SHARED_VECTORS = join(PLUGIN, '..', '..', 'herdr', 'test', 'fixtures', 'transcript-folder-rule.json')
const COPIED_VECTORS = join(PLUGIN, 'test', 'fixtures', 'transcript-folder-rule.json')

test('the copied folder-rule test reads the pack\'s shared vectors, byte for byte', () => {
  assert.equal(readFileSync(COPIED_VECTORS).equals(readFileSync(SHARED_VECTORS)), true,
    'test/fixtures/transcript-folder-rule.json is the pack\'s shared vectors (herdr/test/fixtures)')
})

test('the desktop engine keeps its upstream credit and its Apache-2.0 package marker', () => {
  const upstream = readFileSync(join(COPY, 'UPSTREAM.md'), 'utf8')
  assert.match(upstream, /e1dfc022bd9fb9c49ea831f65d631f4c21405edb/)
  assert.match(upstream, /stablyai\/orca/)
  assert.match(readFileSync(join(COPY, 'LICENSE-upstream'), 'utf8'), /MIT License/)
  assert.equal(JSON.parse(readFileSync(join(COPY, 'package.json'), 'utf8')).license, 'Apache-2.0')
})
