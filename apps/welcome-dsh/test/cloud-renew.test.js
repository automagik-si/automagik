import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { nextDelay, RENEW_AHEAD_S, RETRY_S, startCloudRenewal, WAKE_GAP_MS } from '../src/client/cloud-renew.js'

const SESSIONS = '/_gate/sessions'
const RENEW = '/_gate/cloud/renew'
const json = (body, status = 200) => Response.json(body, { status })
const session = expires_in => json({ cloud: { workspace: 'workspace-a', expires_in } })

function events() {
  const listeners = new Map()
  return {
    listeners,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name) },
    emit: name => listeners.get(name)?.(),
  }
}

function fake(t, replies = [], overrides = {}) {
  let now = 0
  const requests = []
  const timers = new Map()
  const scheduled = []
  const document = { ...events(), visibilityState: 'visible' }
  const window = events()
  const dispose = startCloudRenewal({
    location: { protocol: 'https:' }, document, window,
    now: () => now,
    setTimer(fn, ms) {
      const id = Symbol()
      timers.set(id, { fn, ms })
      scheduled.push(ms)
      return id
    },
    clearTimer: id => timers.delete(id),
    async fetch(path, init) {
      requests.push([path, init])
      const response = replies.shift()
      if (response instanceof Error) throw response
      return response
    },
    ...overrides,
  })
  t.after(dispose)
  return { dispose, requests, scheduled, document, window,
    routes: () => requests.map(([path]) => path),
    delays: () => [...timers.values()].map(({ ms }) => ms),
    advance: ms => { now += ms },
    fire() {
      assert.equal(timers.size, 1)
      const [id, { fn, ms }] = timers.entries().next().value
      timers.delete(id)
      now += ms
      return fn()
    },
  }
}

test('HTTP and missing fetch start no requests or listeners', async t => {
  const http = fake(t, [], { location: { protocol: 'http:' } })
  const noFetch = fake(t, [], { fetch: undefined })
  await setImmediate()
  for (const f of [http, noFetch]) {
    assert.deepEqual(f.requests, [])
    assert.deepEqual(f.delays(), [])
    assert.equal(f.document.listeners.size, 0)
    assert.equal(f.window.listeners.size, 0)
  }
})

test('browserEnv and its disposer work without browser globals', () => {
  const source = readFileSync(new URL('../src/client/cloud-renew.js', import.meta.url), 'utf8')
  const dispose = runInNewContext(`${source.replace(/^export /gm, '')}\nstartCloudRenewal(browserEnv())`, {})
  assert.equal(typeof dispose, 'function')
  dispose()
})

test('the initial read stops for a missing route, HTML, non-Cloud JSON or an ended session', async t => {
  const replies = [json({}, 404), new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
    json({ sessions: [] }), json({}, 401), json({}, 403)]
  const clients = replies.map(response => fake(t, [response]))
  await setImmediate()
  for (const f of clients) {
    f.window.emit('focus')
    assert.deepEqual(f.routes(), [SESSIONS])
    assert.deepEqual(f.delays(), [])
    assert.equal(f.document.listeners.size, 0)
    assert.equal(f.window.listeners.size, 0)
  }
})

test('a transient first read retries until the gate answers', async t => {
  const replies = [json({}, 503), json({}, 429), new Error('offline')]
  const clients = replies.map(response => fake(t, [response, session(300)]))
  await setImmediate()
  for (const f of clients) {
    assert.deepEqual(f.routes(), [SESSIONS])
    assert.deepEqual(f.delays(), [5_000])
    assert.equal(f.document.listeners.size, 1)
    assert.equal(f.window.listeners.size, 3)
    await f.fire()
    assert.deepEqual(f.routes(), [SESSIONS, SESSIONS])
    assert.deepEqual(f.delays(), [210_000])
  }
})

test('a non-Cloud answer after a failed first read ends discovery', async t => {
  const f = fake(t, [new Error('offline'), json({ sessions: [] })])
  await setImmediate()
  assert.deepEqual(f.delays(), [5_000])
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS])
  assert.deepEqual(f.delays(), [])
  assert.equal(f.document.listeners.size, 0)
  assert.equal(f.window.listeners.size, 0)
})

test('once Cloud answered, a non-Cloud read retries', async t => {
  const f = fake(t, [session(300), json({ sessions: [] })])
  await setImmediate()
  await f.fire()
  assert.deepEqual(f.delays(), [5_000])
  assert.equal(f.document.listeners.size, 1)
  assert.equal(f.window.listeners.size, 3)
})

test('nextDelay gives long sessions a renewal window and short sessions a floor', () => {
  assert.equal(RENEW_AHEAD_S, 90)
  assert.deepEqual([300, 181, 180, 100, 9, 4, 2, 1].map(nextDelay), [210, 91, 90, 50, 4, 2, 1, 1])
  for (let e = 2; e <= 180; e++) assert.ok(nextDelay(e) >= 1 && nextDelay(e) < e)
})

test('a short first read renews immediately, then waits before another POST', async t => {
  const f = fake(t, [session(60), json({}), session(60), session(30), json({}), session(300)])
  const ended = fake(t, [session(0)])
  await setImmediate()
  assert.deepEqual(f.requests[0], [SESSIONS, {
    credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' },
  }])
  assert.deepEqual(f.requests[1], [RENEW, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 2, renew: true, workspace: 'workspace-a' }),
  }])
  assert.deepEqual(f.routes(), [SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.scheduled, [30_000])
  assert.deepEqual(ended.routes(), [SESSIONS])
  assert.deepEqual(ended.scheduled, [])
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, RENEW, SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [210_000])
})

test('the first read waits for the Cloud Web Lock', async t => {
  const { promise, resolve } = Promise.withResolvers()
  const names = []
  const f = fake(t, [session(300)], { locks: { request(name, fn) { names.push(name); return promise.then(fn) } } })
  await setImmediate()
  assert.deepEqual(names, ['automagik.cloud-renew'])
  assert.deepEqual(f.routes(), [])
  resolve()
  await setImmediate()
  assert.deepEqual(f.routes(), [SESSIONS])
  assert.deepEqual(f.delays(), [210_000])
})

test('429, 503 and a rejected fetch back off until a later 401 ends the session', async t => {
  assert.deepEqual(RETRY_S, [5, 10, 20, 30])
  const f = fake(t, [session(60), json({}, 429), session(60), json({}, 503), session(60), new Error('offline'),
    session(60), json({}, 429), session(60), json({}, 503), json({}, 401)])
  await setImmediate()
  for (const delay of [5_000, 10_000, 20_000, 30_000, 30_000]) {
    assert.deepEqual(f.delays(), [delay])
    await f.fire()
  }
  assert.deepEqual(f.routes(), [SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [])
})

test('a renewal refusal reschedules only if another tab renewed', async t => {
  const renewed = fake(t, [session(60), json({}, 401), session(300)])
  const refused = fake(t, [session(60), json({}, 401), session(60)])
  await setImmediate()
  assert.deepEqual(renewed.routes(), [SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(renewed.delays(), [210_000])
  refused.document.emit('visibilitychange')
  for (const event of ['focus', 'online', 'pageshow']) refused.window.emit(event)
  await setImmediate()
  assert.deepEqual(refused.routes(), [SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(refused.delays(), [])
})

test('a refused renewal is not posted again when its confirmation read fails', async t => {
  const f = fake(t, [session(60), json({}, 401), json({}, 503), session(55), json({}, 401), session(50)])
  await setImmediate()
  assert.deepEqual(f.routes(), [SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [5_000])
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, RENEW, SESSIONS, SESSIONS])
  assert.deepEqual(f.delays(), [])
  assert.equal(f.document.listeners.size, 0)
  assert.equal(f.window.listeners.size, 0)
})

test('a refusal is lifted when another tab renewed', async t => {
  const f = fake(t, [session(60), json({}, 401), new Error('offline'), session(300), session(60), json({}), session(300)])
  await setImmediate()
  assert.deepEqual(f.delays(), [5_000])
  await f.fire()
  assert.deepEqual(f.delays(), [210_000])
  await f.fire()
  assert.deepEqual(f.routes().slice(-3), [SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [210_000])
})

test('wakes re-arm paused timers and run a due check only once', async t => {
  assert.equal(WAKE_GAP_MS, 10_000)
  const post = Promise.withResolvers()
  const f = fake(t, [session(300), session(80), post.promise, session(300)])
  await setImmediate()
  f.advance(150_000)
  f.document.visibilityState = 'hidden'
  f.document.emit('visibilitychange')
  assert.deepEqual(f.delays(), [210_000])
  f.document.visibilityState = 'visible'
  f.document.emit('visibilitychange')
  assert.deepEqual(f.delays(), [60_000])
  assert.deepEqual(f.routes(), [SESSIONS])
  f.advance(61_000)
  f.window.emit('focus')
  f.window.emit('online')
  await setImmediate()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW])
  f.advance(WAKE_GAP_MS)
  f.window.emit('pageshow')
  await setImmediate()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW])
  post.resolve(json({}))
  await setImmediate()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [210_000])
})

test('two idle wakes within ten seconds re-arm once', async t => {
  const f = fake(t, [session(300)])
  await setImmediate()
  f.advance(150_000)
  f.window.emit('focus')
  assert.deepEqual(f.scheduled, [210_000, 60_000])
  f.advance(WAKE_GAP_MS - 1)
  f.window.emit('online')
  assert.deepEqual(f.scheduled, [210_000, 60_000])
  f.advance(1)
  f.window.emit('pageshow')
  assert.deepEqual(f.scheduled, [210_000, 60_000, 50_000])
  assert.deepEqual(f.routes(), [SESSIONS])
})

test('disposal clears timers and listeners and ignores a late response', async t => {
  const reply = Promise.withResolvers()
  const inFlight = fake(t, [reply.promise])
  const scheduled = fake(t, [session(300)])
  await setImmediate()
  assert.deepEqual([...scheduled.document.listeners.keys()], ['visibilitychange'])
  assert.deepEqual([...scheduled.window.listeners.keys()], ['focus', 'online', 'pageshow'])
  assert.deepEqual(scheduled.delays(), [210_000])
  scheduled.dispose()
  inFlight.dispose()
  reply.resolve(session(300))
  await setImmediate()
  for (const f of [scheduled, inFlight]) {
    assert.deepEqual(f.delays(), [])
    assert.equal(f.document.listeners.size, 0)
    assert.equal(f.window.listeners.size, 0)
    assert.deepEqual(f.routes(), [SESSIONS])
  }
})
