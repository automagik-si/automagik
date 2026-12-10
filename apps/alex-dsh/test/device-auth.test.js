import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createDeviceAuthFlow,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_EXPIRES_IN_SEC,
  MAX_POLL_INTERVAL_SEC,
  MAX_RESPONSE_BYTES,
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

const orgBaseURL = 'https://org-llm.automagik.si/v1'
const apiKey = 'ak-device-base-url-key'
const deviceCode = 'dc_base_url_1234'

function pollWithBaseURL(fields, options) {
  const flow = createDeviceAuthFlow({
    ...options,
    fetch: async () => jsonResponse({ api_key: apiKey, ...fields }),
  })
  return flow.poll({ deviceCode })
}

test('poll() normalizes trusted base URLs and accepts either field spelling', async () => {
  const multiLabelBaseURL = 'https://eu.org-llm.automagik.si/v1'
  const selfHostedBaseURL = 'https://llm.example.com/v1'
  const localBaseURL = 'http://127.0.0.1:4000/v1'
  const cases = [
    [{ base_url: orgBaseURL }, orgBaseURL],
    [{ base_url: `${orgBaseURL}/` }, orgBaseURL],
    [{ baseUrl: multiLabelBaseURL }, multiLabelBaseURL],
    [{ base_url: `${orgBaseURL}/`, baseUrl: orgBaseURL }, orgBaseURL],
    [{ base_url: null, baseUrl: orgBaseURL }, orgBaseURL],
    [{ base_url: orgBaseURL, baseUrl: null }, orgBaseURL],
    [{ base_url: selfHostedBaseURL }, selfHostedBaseURL, 'https://llm.example.com/'],
    [{ base_url: localBaseURL }, localBaseURL, 'http://127.0.0.1:4000'],
  ]

  for (const [fields, baseURL, gatewayOrigin] of cases) {
    assert.deepEqual(await pollWithBaseURL(fields, { gatewayOrigin }), {
      apiKey,
      profile: { name: null, picture: null },
      baseURL,
    }, JSON.stringify(fields))
  }
})

test('poll() omits baseURL when both fields are absent or null', async () => {
  for (const fields of [{}, { base_url: null, baseUrl: null }]) {
    assert.deepEqual(await pollWithBaseURL(fields), { apiKey, profile: { name: null, picture: null } })
  }
})

test('poll() rejects invalid base URLs without disclosing the key or device code', async () => {
  const invalidValues = [
    'https://evil.example.com/v1',
    'https://evilautomagik.si/v1',
    'https://automagik.si.evil.com/v1',
    'https://automagik.si/v1',
    'https://org-llm.automagik.si./v1',
    'https://org_llm.automagik.si/v1',
    'https://org..automagik.si/v1',
    'https://-org.automagik.si/v1',
    `https://${'a'.repeat(64)}.automagik.si/v1`,
    'http://org-llm.automagik.si/v1',
    'https://org-llm.automagik.si:8443/v1',
    'https://127.0.0.1/v1',
    'http://127.0.0.1:8080/v1',
    'http://localhost:8080/v1',
    `https://${apiKey}:${deviceCode}@org-llm.automagik.si/v1`,
    `${orgBaseURL}?key=${apiKey}`,
    `${orgBaseURL}#${deviceCode}`,
    `${orgBaseURL}?`,
    `${orgBaseURL}#`,
    'https://org-llm.automagik.si',
    'https://org-llm.automagik.si/admin',
    'https://org-llm.automagik.si/V1',
    `${orgBaseURL}/extra`,
    'https://org-llm.automagik.si/../v1',
    'https://org-llm.automagik.si/%2e%2e/v1',
    `${orgBaseURL}\n`,
    '',
    '   ',
    123,
    {},
  ]
  const cases = [
    ...invalidValues.map(base_url => [{ base_url }]),
    [{ base_url: orgBaseURL, baseUrl: '' }],
    [{ base_url: orgBaseURL, baseUrl: 'https://tenant-llm.automagik.si/v1' }],
    [{ baseUrl: 'http://127.0.0.1:4001/v1' }, { gatewayOrigin: 'http://127.0.0.1:4000' }],
  ]

  for (const [fields, options] of cases) {
    await assert.rejects(pollWithBaseURL(fields, options), (error) => {
      assert.equal(error.code, 'alex/device-invalid-base-url')
      assert.equal(error.stack.includes(apiKey), false)
      assert.equal(error.stack.includes(deviceCode), false)
      return true
    }, JSON.stringify(fields))
  }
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

test('HTTP hardening: enforces per-request timeout, 64 KiB body byte cap, and retries transient non-JSON 5xx during poll', async () => {
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 15_000)
  assert.equal(MAX_RESPONSE_BYTES, 64 * 1024)

  // 1. Bounded per-request timeout on start() and poll()
  let startSignalAborted = false
  const hangingStartFlow = createDeviceAuthFlow({
    requestTimeoutMs: 25,
    fetch: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        startSignalAborted = true
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }, { once: true })
    }),
  })
  await assert.rejects(hangingStartFlow.start(), { code: 'alex/device-timeout' })
  assert.equal(startSignalAborted, true)

  const hangingPollFlow = createDeviceAuthFlow({
    requestTimeoutMs: 25,
    fetch: async () => new Promise(() => {}),
  })
  await assert.rejects(hangingPollFlow.poll({ deviceCode: 'dc_timeout_1234' }), { code: 'alex/device-timeout' })

  // 2. Max response body byte cap enforced BEFORE JSON parsing
  const oversizedPayload = JSON.stringify({
    device_code: 'dc_huge_1234',
    user_code: 'HUGE-1234',
    verification_uri: 'https://id.automagik.si/device',
    padding: 'x'.repeat(MAX_RESPONSE_BYTES + 1024),
  })
  const oversizedStartFlow = createDeviceAuthFlow({
    fetch: async () => new Response(oversizedPayload, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  })
  await assert.rejects(oversizedStartFlow.start(), { code: 'alex/device-response-too-large' })

  const oversizedContentLengthPollFlow = createDeviceAuthFlow({
    fetch: async () => new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(MAX_RESPONSE_BYTES + 1) },
    }),
  })
  await assert.rejects(
    oversizedContentLengthPollFlow.poll({ deviceCode: 'dc_big_header_1234' }),
    { code: 'alex/device-response-too-large' },
  )

  // 3. Transient non-JSON 502/503/504/500 responses retry cleanly during poll until approval
  let clock = 1_700_000_000_000
  const sleeps = []
  const statuses = []
  const responses = [
    new Response('<html><body>502 Bad Gateway</body></html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    }),
    new Response('Service Temporarily Unavailable ' + 'x'.repeat(MAX_RESPONSE_BYTES + 512), {
      status: 503,
      headers: { 'content-type': 'text/plain' },
    }),
    new Response('', { status: 504 }),
    jsonResponse({
      api_key: 'ak-recovered-after-5xx-key',
      profile: { name: 'Resilient User' },
    }, 200),
  ]

  const retryFlow = createDeviceAuthFlow({
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    fetch: async () => responses.shift(),
  })

  const recovered = await retryFlow.poll({
    deviceCode: 'dc_retry_5xx_1234',
    intervalSec: 3,
    expiresInSec: 120,
    onStatus: status => statuses.push(status),
  })
  assert.deepEqual(statuses, ['transient_error', 'transient_error', 'transient_error'])
  assert.deepEqual(sleeps, [3000, 3000, 3000])
  assert.equal(recovered.apiKey, 'ak-recovered-after-5xx-key')
  assert.deepEqual(recovered.profile, { name: 'Resilient User', picture: null })

  // Persistent 5xx stops cleanly at the local expiry deadline.
  let expireClock = 0
  const persistent503Flow = createDeviceAuthFlow({
    now: () => expireClock,
    sleep: async (ms) => { expireClock += ms },
    fetch: async () => new Response('<html>503</html>', { status: 503 }),
  })
  await assert.rejects(
    persistent503Flow.poll({ deviceCode: 'dc_expire_503_1234', intervalSec: 15, expiresInSec: 30 }),
    { code: 'alex/device-expired' },
  )
})
