import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installSecretShellCapture } from '../src/host/secret-shell-capture.js'
import { fakeContext } from './fake-ctx.js'

test('secret shell capture is ready with services from the harness', t => {
  const services = {
    shell: { execute() {} },
    subprocess: { spawn() {} },
  }
  const ctx = fakeContext({ services })
  ctx.inject = (names, mount) => {
    if (names.every(name => Object.hasOwn(services, name))) {
      mount({ ...services, get: ctx.get, effect: ctx.effect })
    }
  }
  t.after(() => ctx.dispose())

  const captureReady = installSecretShellCapture(ctx, {
    currentFrame: () => undefined,
    redact: error => error,
    failed: () => new Error('Secret shell capture failed'),
  })

  assert.equal(captureReady(), true)
})
