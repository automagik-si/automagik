import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createDeviceAuthFlow,
  MAX_EXPIRES_IN_SEC,
  MAX_POLL_INTERVAL_SEC,
  MIN_EXPIRES_IN_SEC,
  MIN_POLL_INTERVAL_SEC,
  sanitizeProfile,
  validateVerificationUri,
} from '../src/device-auth.js'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('validateVerificationUri allows only HTTPS id.automagik.si or configured gateway origin', () => {
  assert.equal(
    validateVerificationUri('https://id.automagik.si/device?code=ABCD-1234', {
      gatewayOrigin: 'https://llm.automagik.si',
    }),
    'https://id.automagik.si/device?code=ABCD-1234',
  )
  assert.equal(
    validateVerificationUri('https://llm.automagik.si/oidc/verify', {
      gatewayOrigin: 'https://llm.automagik.si',
    }),
    'https://llm.automagik.si/oidc/verify',
  )
  assert.equal(
    validateVerificationUri('http://127.0.0.1:8787/device', {
      gatewayOrigin: 'http://127.0.0.1:8787',
    }),
    'http://127.0.0.1:8787/device',
  )

  // Rejects phishing origins, downgrade to http, and embedded credentials.
  assert.throws(
    () => validateVerificationUri('https://evil.example.com/device', { gatewayOrigin: 'https://llm.automagik.si' }),
    /hosted on id\.automagik\.si/,
  )
  assert.throws(
    () => validateVerificationUri('http://id.automagik.si/device', { gatewayOrigin: 'https://llm.automagik.si' }),
    /hosted on id\.automagik\.si/,
  )
  assert.throws(
    () => validateVerificationUri(['https://user:pass', 'id.automagik.si/device'].join('@'), { gatewayOrigin: 'https://llm.automagik.si' }),
    /credentials/,
  )
})

test('sanitizeProfile strips control chars and refuses non-https picture URLs', () => {
  assert.deepEqual(
    sanitizeProfile({ name: '  Ada\nLovelace\t ', picture: 'https://id.automagik.si/avatar/ada.png' }),
    { name: 'Ada Lovelace', picture: 'https://id.automagik.si/avatar/ada.png' },
  )
  assert.deepEqual(
    sanitizeProfile({ display_name: 'Dev', avatar_url: 'javascript:alert(1)' }),
    { name: 'Dev', picture: null },
  )
  assert.deepEqual(
    sanitizeProfile({ name: '', picture: 'http://insecure.example/a.png' }),
    { name: null, picture: null },
  )
  assert.deepEqual(sanitizeProfile(null), { name: null, picture: null })
})

test('start() validates device response and bounds interval and expires_in', async () => {
  const calls = []
  const flow = createDeviceAuthFlow({
    gatewayOrigin: 'https://llm.automagik.si/',
    clientName: 'alex-dsh',
    clientVersion: '3.189.5',
    now: () => 1_700_000_000_000,
    fetch: async (url, init) => {
      calls.push({ url, init })
      return jsonResponse({
        device_code: 'dc_opaque_123456',
        user_code: 'WXYZ-1234',
        verification_uri: 'https://id.automagik.si/device',
        verification_uri_complete: 'https://id.automagik.si/device?user_code=WXYZ-1234',
        interval: 1,
        expires_in: 9999,
      })
    },
  })

  const started = await flow.start()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://llm.automagik.si/oidc/cli/device')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.redirect, 'error')
  assert.deepEqual(JSON.parse(calls[0].init.body), { client_name: 'alex-dsh', client_version: '3.189.5' })

  assert.equal(started.deviceCode, 'dc_opaque_123456')
  assert.equal(started.userCode, 'WXYZ-1234')
  assert.equal(started.verificationUri, 'https://id.automagik.si/device')
  assert.equal(started.verificationUriComplete, 'https://id.automagik.si/device?user_code=WXYZ-1234')
  assert.equal(started.intervalSec, MIN_POLL_INTERVAL_SEC)
  assert.equal(started.expiresInSec, MAX_EXPIRES_IN_SEC)
  assert.equal(started.expiresAt, 1_700_000_000_000 + MAX_EXPIRES_IN_SEC * 1000)

  // Upper/lower bounds in reverse direction too.
  const flow2 = createDeviceAuthFlow({
    fetch: async () => jsonResponse({
      device_code: 'dc_opaque_999',
      user_code: 'ABCD-9999',
      verification_uri: 'https://id.automagik.si/device',
      interval: 120,
      expires_in: 5,
    }),
  })
  const started2 = await flow2.start()
  assert.equal(started2.intervalSec, MAX_POLL_INTERVAL_SEC)
  assert.equal(started2.expiresInSec, MIN_EXPIRES_IN_SEC)

  // Rejects bad verification_uri and invalid fields.
  const badUriFlow = createDeviceAuthFlow({
    fetch: async () => jsonResponse({
      device_code: 'dc_opaque_999',
      user_code: 'ABCD-9999',
      verification_uri: 'https://attacker.example/phish',
    }),
  })
  await assert.rejects(badUriFlow.start(), /hosted on id\.automagik\.si/)

  const badCodeFlow = createDeviceAuthFlow({
    fetch: async () => jsonResponse({
      device_code: 'bad code with spaces',
      user_code: 'ABCD-9999',
      verification_uri: 'https://id.automagik.si/device',
    }),
  })
  await assert.rejects(badCodeFlow.start(), /invalid device_code/)
})

test('poll() handles authorization_pending, slow_down backoff, and returns validated apiKey + sanitized profile', async () => {
  let clock = 1_700_000_000_000
  const sleeps = []
  const statuses = []
  const responses = [
    jsonResponse({ error: 'authorization_pending' }, 400),
    jsonResponse({ error: 'slow_down' }, 400),
    jsonResponse({
      api_key: 'ak-provisioned-key-98765',
      profile: {
        name: 'Grace Hopper',
        picture: 'https://id.automagik.si/avatars/grace.png',
      },
    }, 200),
  ]

  const flow = createDeviceAuthFlow({
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    fetch: async (url, init) => {
      assert.equal(url, 'https://llm.automagik.si/oidc/cli/device/poll')
      assert.deepEqual(JSON.parse(init.body), { device_code: 'dc_secret_code_42' })
      return responses.shift()
    },
  })

  const result = await flow.poll({
    deviceCode: 'dc_secret_code_42',
    intervalSec: 4,
    expiresInSec: 120,
    onStatus: status => statuses.push(status),
  })

  assert.deepEqual(statuses, ['authorization_pending', 'slow_down'])
  assert.deepEqual(sleeps, [4000, 9000])
  assert.deepEqual(result, {
    apiKey: 'ak-provisioned-key-98765',
    profile: {
      name: 'Grace Hopper',
      picture: 'https://id.automagik.si/avatars/grace.png',
    },
  })
})

test('poll() handles access_denied, expired_token, hard deadline, network errors, invalid keys, and AbortSignal', async () => {
  // access_denied
  const deniedFlow = createDeviceAuthFlow({
    fetch: async () => jsonResponse({ error: 'access_denied' }, 400),
  })
  await assert.rejects(deniedFlow.poll({ deviceCode: 'dc_denied_1234' }), { code: 'alex/device-denied' })

  // expired_token
  const expiredFlow = createDeviceAuthFlow({
    fetch: async () => jsonResponse({ error: 'expired_token' }, 400),
  })
  await assert.rejects(expiredFlow.poll({ deviceCode: 'dc_expired_1234' }), { code: 'alex/device-expired' })

  // Hard expiry deadline enforced locally even if server keeps returning authorization_pending.
  let clock = 0
  const deadlineFlow = createDeviceAuthFlow({
    now: () => clock,
    sleep: async (ms) => { clock += ms },
    fetch: async () => jsonResponse({ error: 'authorization_pending' }, 400),
  })
  await assert.rejects(
    deadlineFlow.poll({ deviceCode: 'dc_deadline_1234', intervalSec: 15, expiresInSec: 30 }),
    { code: 'alex/device-expired' },
  )

  // Network error scrubs device_code from message.
  const secretCode = 'dc_never_leak_me_9999'
  const netFlow = createDeviceAuthFlow({
    fetch: async () => { throw new Error(`socket hang up for ${secretCode}`) },
  })
  await assert.rejects(
    netFlow.poll({ deviceCode: secretCode }),
    (error) => {
      assert.equal(error.code, 'alex/device-network-error')
      assert.ok(!error.message.includes(secretCode), 'must scrub deviceCode from error')
      return true
    },
  )

  // Invalid api_key returned by server is rejected without leaking raw value.
  const badKeyFlow = createDeviceAuthFlow({
    fetch: async () => jsonResponse({ api_key: 'bad key with spaces' }, 200),
  })
  await assert.rejects(
    badKeyFlow.poll({ deviceCode: 'dc_badkey_1234' }),
    (error) => {
      assert.equal(error.code, 'alex/device-invalid-key')
      assert.ok(!error.message.includes('bad key with spaces'))
      return true
    },
  )

  // AbortSignal cancellation during sleep cleans up cleanly.
  const controller = new AbortController()
  const abortFlow = createDeviceAuthFlow({
    fetch: async () => jsonResponse({ error: 'authorization_pending' }, 400),
  })
  const promise = abortFlow.poll({ deviceCode: 'dc_abort_1234', intervalSec: 30, signal: controller.signal })
  setTimeout(() => controller.abort(), 15)
  await assert.rejects(promise, { code: 'alex/device-cancelled' })
})
