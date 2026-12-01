import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classify } from '../src/bws/classify.js'

test('bws 2.1.0 classifies a 404 as absent only at the item get await site', () => {
  const stderr = 'Error: \n' +
    '   0: Received error message from server: [404 Not Found] {"message":"Secret not found."}\n\n' +
    'Location:\n   crates/bws/src/command/secret.rs:133\n'
  const result = { code: 1, stdout: '', stderr }
  assert.equal(classify('2.1.0', result, { itemGet: true }), 'absent')
  assert.equal(classify('2.1.0', { ...result, stderr: stderr.replace('command/secret.rs:133', 'main.rs:107') },
    { itemGet: true }), 'unavailable')
  assert.equal(classify('2.1.0', { ...result, stderr: stderr.replace('secret.rs:133', 'secret.rs:130') },
    { itemGet: true }), 'unavailable')
  assert.equal(classify('2.1.0', result, { itemGet: false }), 'unavailable')
})
