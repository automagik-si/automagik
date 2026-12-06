import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Config as PiAiConfig } from '@deepseek-ai/dsh-llm-pi-ai'
import * as alexPlugin from '../index.js'
import { API_KEY_ENV, DEFAULT_BASE_URL, PROVIDER_ID } from '../src/models.js'
import { PI_AI_NS } from '../src/provider.js'

function createDshContext({ keys = {}, user = {} } = {}) {
  const store = { ...keys }
  let revision = 1
  let piUser = structuredClone(user)
  const listeners = new Map()
  const services = {
    settings: {
      describe: () => [
        {
          ns: PI_AI_NS,
          revision,
          value: { providers: structuredClone(piUser.providers ?? {}) },
          user: structuredClone(piUser),
          base: {},
        },
      ],
      mutate: async (ns, ops, expected) => {
        if (expected !== revision) throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
        const next = structuredClone(piUser)
        for (const op of ops) {
          const parent = op.path.slice(0, -1).reduce((obj, key) => (obj[key] ??= {}), next)
          if (op.op === 'set') parent[op.path.at(-1)] = structuredClone(op.value)
          else delete parent[op.path.at(-1)]
        }
        // Validate every write through real DSH llm-pi-ai schema!
        PiAiConfig({ providers: next.providers ?? {} })
        piUser = next
        revision += 1
      },
    },
    credentials: {
      describe: async ref => ({ configured: ref in store, writable: true }),
      resolve: async ref => (ref in store ? { source: 'file', value: store[ref] } : undefined),
      set: async (ref, value) => { store[ref] = value },
      unset: async (ref) => { delete store[ref] },
    },
  }

  const ctx = {
    get: name => services[name],
    provide: (name, value) => { ctx[name] = value; services[name] = value },
    on: (event, fn) => {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    effect: () => {},
  }

  return { ctx, store, listeners, getRoute: () => piUser.providers?.[PROVIDER_ID] }
}

test('mounts cleanly on a real Cordis Context without crashing when DSH services are absent', async () => {
  assert.equal(alexPlugin.name, 'automagik-alex')
  const config = alexPlugin.Config({})
  assert.equal(config.baseURL, DEFAULT_BASE_URL)
  assert.equal(config.apiKeyEnv, API_KEY_ENV)
  assert.equal(config.autoActivate, true)

  const root = new Context()
  const fork = root.plugin(alexPlugin)
  await fork.await()

  assert.ok(root.alex, 'ctx.alex service is provided')
  const activation = await root.alex.ready
  assert.deepEqual(activation, { activated: false, reason: 'unavailable' })
  const status = await root.alex.status()
  assert.equal(status.available, false)
  assert.equal(root.alex.models().length, 12)
  assert.equal(root.alex.playbooks().length, 6)

  await fork.dispose()
})

test('auto-activates on startup when AUTOMAGIK_LLM_API_KEY is already configured and on credential updates', async () => {
  // Already configured at startup
  const preconfigured = createDshContext({ keys: { [API_KEY_ENV]: 'ak-cloud-provisioned' } })
  alexPlugin.apply(preconfigured.ctx)
  const result = await preconfigured.ctx.alex.ready
  assert.equal(result.activated, true)
  assert.equal(result.changed, true)
  assert.equal(preconfigured.getRoute()?.models.length, 12)
  assert.equal((await preconfigured.ctx.alex.status()).configured, true)

  // Configured later via credentials/reference-updated event
  const delayed = createDshContext()
  alexPlugin.apply(delayed.ctx)
  assert.deepEqual(await delayed.ctx.alex.ready, { activated: false, reason: 'no-key' })
  assert.equal(delayed.getRoute(), undefined)

  delayed.store[API_KEY_ENV] = 'ak-arrived-later'
  delayed.listeners.get('credentials/reference-updated')()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(delayed.getRoute()?.models.length, 12)
})

test('end-to-end Automagik ID device-code login stores provisioned key, wires validated route, and never returns raw apiKey', async () => {
  const env = createDshContext()
  const provisionedKey = 'ak-device-provisioned-key-777'
  let pollCount = 0

  const fetchMock = async (url) => {
    if (url.endsWith('/oidc/cli/device')) {
      return new Response(JSON.stringify({
        device_code: 'dc_e2e_test_1234',
        user_code: 'ALEX-2026',
        verification_uri: 'https://id.automagik.si/device',
        interval: 2,
        expires_in: 300,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/oidc/cli/device/poll')) {
      pollCount += 1
      if (pollCount === 1) {
        return new Response(JSON.stringify({ error: 'authorization_pending' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({
        api_key: provisionedKey,
        profile: { name: 'Alex User', picture: 'https://id.automagik.si/u/alex.png' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected URL ${url}`)
  }

  alexPlugin.apply(env.ctx, {}, { fetch: fetchMock, sleep: async () => {} })
  await env.ctx.alex.ready

  const started = await env.ctx.alex.startDeviceLogin()
  assert.equal(started.userCode, 'ALEX-2026')
  assert.equal(started.verificationUri, 'https://id.automagik.si/device')

  const completed = await env.ctx.alex.completeDeviceLogin({
    deviceCode: started.deviceCode,
    intervalSec: started.intervalSec,
    expiresInSec: started.expiresInSec,
  })
  assert.equal(completed.connected, true)
  assert.equal(completed.providerId, PROVIDER_ID)
  assert.equal(completed.models, 12)
  assert.deepEqual(completed.profile, { name: 'Alex User', picture: 'https://id.automagik.si/u/alex.png' })
  assert.equal('apiKey' in completed, false, 'completeDeviceLogin must not return raw API key to UI callers')

  assert.equal(env.store[API_KEY_ENV], provisionedKey)
  assert.equal(env.getRoute()?.apiKeyEnv, API_KEY_ENV)
  assert.equal(env.getRoute()?.models.length, 12)

  // Disconnect cleans up both route and key.
  const disc = await env.ctx.alex.disconnect()
  assert.equal(disc.routeRemoved, true)
  assert.equal(disc.keyRemoved, true)
  assert.equal(env.getRoute(), undefined)
  assert.equal(API_KEY_ENV in env.store, false)
})
