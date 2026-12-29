import assert from 'node:assert/strict'
import test from 'node:test'
import { expectedRollbackCallerStatus } from '../follow-smoke.mjs'
import { waitForLaunch } from '../smoke-launch.mjs'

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

test('waitForLaunch waits for this container\'s startup line, and says when none comes', async () => {
  const other = 'automagik-web: image follow: updated; matching-image\n'
  await assert.rejects(waitForLaunch(async () => other, 50), /no startup line within 50 ms of a healthy report/)
  const unwritten = other + 'automagik-web: startup: dsh is up, but the launch URL could not be written\n'
  await assert.rejects(waitForLaunch(async () => unwritten, 50), /no startup line/)
  let reads = 0
  await waitForLaunch(async () => ++reads < 3 ? other
    : other + 'automagik-web: startup: http://127.0.0.1:3081/ (token in /data/dsh/launch-url)\n')
  assert.equal(reads, 3)
})
