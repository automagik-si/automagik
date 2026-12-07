// The Privacy page in Alex's own instance (AUTOMAGIK_HOST=alex, bots-dsh privacy.js): Alex's
// Privacy controls what is shared, and the page says so in pt-BR.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { omniKeys } from '../scripts/copy-check.mjs'
import { loadDictionaries } from '../scripts/dictionaries.mjs'

const ALEX_PRIVACY = [
  'Your Bots, chats, memory and files stay on this computer.',
  'What is shared',
  "Alex's Privacy controls this",
  "To see or change what is shared, open Alex's settings.",
]

test('the Privacy page under Alex reads in pt-BR', async () => {
  const keys = await omniKeys()
  assert.deepEqual(ALEX_PRIVACY.filter((key) => !keys.has(key)), [], 'no longer the Bot team\'s keys')
  const omni = loadDictionaries()['omni-ui']
  assert.deepEqual(ALEX_PRIVACY.filter((key) => typeof omni[key] !== 'string' || omni[key] === ''), [])
})
