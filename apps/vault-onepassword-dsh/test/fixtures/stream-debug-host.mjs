import assert from 'node:assert/strict'
import { debuglog } from 'node:util'
import { createLifecycle } from '../../../vault-dsh/src/lifecycle.js'
import { createTransport } from '../../src/transport.js'

assert.equal(debuglog('stream').enabled, true)
const state = createLifecycle({ idleLock: false, cleanup: () => transport.cleanup() })
const sdk = new URL('./fake-sdk.mjs', import.meta.url).href
const transport = createTransport({ state, sdk })
try {
  const token = ['ops', 'synthetic', 'open', 'stream-noise'].join('_')
  const result = await transport.open(token, { verifyOnly: true })
  process.stdout.write(JSON.stringify(result))
} finally {
  await state.dispose()
}
