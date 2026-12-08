import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { removeSkillFolder, skillFolderPath, skillFolderStamp, verifySkillFolder, writeSkillFolder } from '../src/host/skill-folders.js'
import { skillHash } from '../src/host/skill-library-rules.js'

const entries = [
  { path: 'SKILL.md', bytes: Buffer.from('Write a note.\n') },
  { path: 'references/guide.md', bytes: Buffer.from('A fixture reference.\n') },
  { path: 'scripts/run.sh', bytes: Buffer.from('#!/bin/bash\nprintf "fixture\\n"\n') },
]
const hash = skillHash(entries)
const paths = entries.map(entry => entry.path)
const mode = path => statSync(path).mode & 0o777

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'skill-folders-'))
  const root = join(home, 'skills')
  mkdirSync(root, { mode: 0o700 })
  t.after(() => {
    removeSkillFolder(root)
    rmSync(home, { recursive: true })
  })
  return { home, root }
}

test('publishes a read-only tree with a post-rename stamp and replaces a tampered tree', t => {
  const { root } = fixture(t)
  const target = skillFolderPath(root, 'notes', hash)
  const written = writeSkillFolder(root, 'notes', hash, entries)
  assert.equal(written.stamp, skillFolderStamp(target, paths))
  assert.deepEqual(verifySkillFolder(target, hash, paths), written)
  if (process.platform !== 'win32') {
    for (const dir of ['', 'references', 'scripts']) assert.equal(mode(join(target, dir)), 0o555)
    for (const path of paths) assert.equal(mode(join(target, path)), 0o444)
  }

  const file = join(target, entries[1].path)
  chmodSync(file, 0o644)
  if (process.platform !== 'win32') assert.equal(verifySkillFolder(target, hash, paths), undefined)
  writeFileSync(file, 'X' + entries[1].bytes.toString().slice(1))
  chmodSync(file, 0o444)
  assert.equal(verifySkillFolder(target, hash, paths), undefined)
  const replaced = writeSkillFolder(root, 'notes', hash, entries)
  assert.deepEqual(readFileSync(file), entries[1].bytes)
  assert.equal(replaced.stamp, skillFolderStamp(target, paths))
  assert.deepEqual(verifySkillFolder(target, hash, paths), replaced)
})

test('verification rejects extra files and links, and removal preserves a link target', { skip: process.platform === 'win32' }, t => {
  const { home, root } = fixture(t)
  const { path } = writeSkillFolder(root, 'notes', hash, entries)
  chmodSync(path, 0o755)
  const extra = join(path, 'extra.md')
  writeFileSync(extra, 'Extra reference.')
  chmodSync(path, 0o555)
  assert.equal(verifySkillFolder(path, hash, paths), undefined)
  chmodSync(path, 0o755)
  unlinkSync(extra)

  const outside = join(home, 'outside')
  mkdirSync(outside, { mode: 0o755 })
  chmodSync(outside, 0o755)
  const references = join(path, 'references')
  removeSkillFolder(references)
  symlinkSync(outside, references)
  chmodSync(path, 0o555)
  assert.equal(verifySkillFolder(path, hash, paths), undefined)
  removeSkillFolder(path)
  assert.equal(skillFolderStamp(path, paths), undefined)
  assert.equal(mode(outside), 0o755)
})

test('refuses a path that escapes the skill folder', t => {
  const { root } = fixture(t)
  const escaped = [...entries, { path: '../outside', bytes: Buffer.from('Fixture text.') }]
  assert.throws(() => writeSkillFolder(root, 'notes', skillHash(escaped), escaped), /Unsafe skill path/)
})
