import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AGENT_TOOLS } from '../src/host/agent-access.js'

test('external agent tools expose compatibility membership and keep the chief route owner-only', () => {
  assert.equal(AGENT_TOOLS.some(tool => tool.name === 'set_main'), true)
  assert.equal(AGENT_TOOLS.some(tool => ['set-chief', 'set_chief', 'prepare_omni_operator'].includes(tool.name)), false)
})
