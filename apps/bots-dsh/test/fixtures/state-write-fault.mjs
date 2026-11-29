import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

export async function failStatePublication(t, statePath, operation, message = 'injected roster publication failure') {
  let failures = 0
  const intercept = rename => (from, to, ...args) => {
    if (to === statePath && failures === 0) {
      failures++
      throw Object.assign(new Error(message), { code: 'EIO' })
    }
    return rename(from, to, ...args)
  }
  const sync = t.mock.method(fs, 'renameSync', intercept(fs.renameSync))
  const async = t.mock.method(fs.promises, 'rename', intercept(fs.promises.rename))
  syncBuiltinESMExports()
  try {
    const result = await operation()
    assert.equal(failures, 1, 'the roster publication fault must fire')
    return result
  } finally {
    sync.mock.restore()
    async.mock.restore()
    syncBuiltinESMExports()
  }
}
