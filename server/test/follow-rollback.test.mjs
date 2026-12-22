import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { expectedRollbackCallerStatus, readLaunch } from '../follow-smoke.mjs'

test('expectedRollbackCallerStatus returns 401 within the same DSH compatibility series', () => {
  assert.equal(expectedRollbackCallerStatus('0.2.2-rc.2', '0.2.2-rc.5'), 401)
  assert.equal(expectedRollbackCallerStatus('0.3.0-rc.1', '0.3.0-rc.2'), 401)
  assert.equal(expectedRollbackCallerStatus('1.0.0', '1.4.2'), 401)
})

test('expectedRollbackCallerStatus returns 404 across DSH compatibility series boundaries', () => {
  assert.equal(expectedRollbackCallerStatus('0.2.2-rc.2', '0.3.0-rc.2'), 404)
  assert.equal(expectedRollbackCallerStatus('0.3.0', '1.0.0'), 404)
  assert.equal(expectedRollbackCallerStatus('1.2.0', '2.0.0'), 404)
})

test('expectedRollbackCallerStatus defaults strictly to 401 for malformed inputs', () => {
  assert.equal(expectedRollbackCallerStatus(null, '0.3.0-rc.2'), 401)
  assert.equal(expectedRollbackCallerStatus('0.2.2-rc.2', undefined), 401)
  assert.equal(expectedRollbackCallerStatus('', '0.3.0-rc.2'), 401)
  assert.equal(expectedRollbackCallerStatus('0.2', '0.3.0-rc.2'), 401)
  assert.equal(expectedRollbackCallerStatus('not-a-version', '0.3.0-rc.2'), 401)
  assert.equal(expectedRollbackCallerStatus('0.2.2-rc.2', 'bad'), 401)
  assert.equal(expectedRollbackCallerStatus(2, 3), 401)
})

test('readLaunch waits for a launch URL written after the healthy report, and says when none comes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'follow-launch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'launch-url')
  await assert.rejects(readLaunch(file, 50), /the launch URL was not written within 50 ms of a healthy report/)
  const reading = readLaunch(file)
  writeFileSync(file + '.new', 'http://127.0.0.1:3081/?token=fixture\n')
  renameSync(file + '.new', file)
  assert.equal(await reading, 'http://127.0.0.1:3081/?token=fixture')
})
