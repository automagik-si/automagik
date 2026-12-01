import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stageScratch, sweepBitwardenScratch } from '../src/scratch.js'

test('startup removes a tracked abandoned command and preserves unrelated folders', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bw-cleanup-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const scratch = mkdtempSync(join(home, 'automagik-bw-'))
  const other = mkdtempSync(join(home, 'automagik-bw-'))
  const proof = randomUUID()
  const index = join(home, 'bw-scratch')
  mkdirSync(index, { mode: 0o700 })
  writeFileSync(join(index, proof), JSON.stringify({ pid: process.pid, folder: scratch }), { mode: 0o600 })
  writeFileSync(join(scratch, '.automagik-owner'), proof, { mode: 0o600 })
  writeFileSync(join(scratch, 'data.json'), randomBytes(60), { mode: 0o600 })
  await sweepBitwardenScratch({ home })
  assert.equal(existsSync(scratch), false)
  assert.equal(existsSync(other), true)
})

test('scratch work starts only after its ownership record and marker are on disk, and the Vault writes no state file', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bw-stage-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const index = join(home, 'bw-scratch')
  let staged
  const result = await stageScratch('fixture', async folder => {
    const entries = readdirSync(index)
    assert.equal(entries.length, 1)
    const [entry] = entries
    assert.deepEqual(JSON.parse(readFileSync(join(index, entry), 'utf8')), { folder, pid: process.pid, sequence: 'fixture' })
    assert.equal(readFileSync(join(folder, '.automagik-owner'), 'utf8'), entry)
    assert.equal(existsSync(join(folder, 'data.json')), false)
    await sweepBitwardenScratch({ home })
    assert.equal(existsSync(folder), true)
    staged = folder
    return 'fixture result'
  }, { home, env: {}, systemTemp: home })
  assert.equal(result, 'fixture result')
  assert.equal(existsSync(staged), false)
  assert.deepEqual(readdirSync(index), [])
  await sweepBitwardenScratch({ home })
  assert.deepEqual(readdirSync(index), [])
})
