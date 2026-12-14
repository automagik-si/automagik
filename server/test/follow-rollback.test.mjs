import assert from 'node:assert/strict'
import test from 'node:test'
import { expectedRollbackCallerStatus } from '../follow-smoke.mjs'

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
