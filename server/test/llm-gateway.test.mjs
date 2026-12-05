import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { llmGatewayKey } from '../entrypoint.mjs'
import { redactTokens } from '../lib.mjs'

test('llmGatewayKey reads direct env, 0400/0600 key files, and rejects wide permissions or empty files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'am-gw-key-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  assert.deepEqual(llmGatewayKey({}), { source: 'none' })
  assert.deepEqual(
    llmGatewayKey({ AUTOMAGIK_LLM_GATEWAY_KEY: '  gw-secret-123  ' }),
    { source: 'environment', key: 'gw-secret-123' },
  )

  const file = join(dir, 'gateway-key')
  writeFileSync(file, '  sk-gw-file-secret  \n', { mode: 0o400 })
  assert.deepEqual(
    llmGatewayKey({ AUTOMAGIK_LLM_GATEWAY_KEY_FILE: file }),
    { source: file, key: 'sk-gw-file-secret' },
  )

  const readable = join(dir, 'gateway-key-600')
  writeFileSync(readable, 'gw-600-secret', { mode: 0o600 })
  assert.deepEqual(
    llmGatewayKey({ AUTOMAGIK_LLM_GATEWAY_KEY_FILE: readable }),
    { source: readable, key: 'gw-600-secret' },
  )

  const wide = join(dir, 'gateway-key-wide')
  writeFileSync(wide, 'gw-wide-secret', { mode: 0o644 })
  chmodSync(wide, 0o644)
  assert.throws(() => llmGatewayKey({ AUTOMAGIK_LLM_GATEWAY_KEY_FILE: wide }), /must be 0400 or 0600/)

  const empty = join(dir, 'gateway-key-empty')
  writeFileSync(empty, '   \n', { mode: 0o400 })
  assert.throws(() => llmGatewayKey({ AUTOMAGIK_LLM_GATEWAY_KEY_FILE: empty }), /is empty/)
})

test('redactTokens masks AUTOMAGIK_LLM_GATEWAY_KEY values even without sk- prefix', () => {
  const line = 'env AUTOMAGIK_LLM_GATEWAY_KEY=custom_virtual_key_999 next=ok'
  const safe = redactTokens(line)
  assert.equal(safe.includes('custom_virtual_key_999'), false)
  assert.match(safe, /AUTOMAGIK_LLM_GATEWAY_KEY=<redacted>/)
  assert.match(safe, /next=ok/)
})
