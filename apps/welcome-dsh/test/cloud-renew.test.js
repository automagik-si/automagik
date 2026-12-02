import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { nextDelay, RENEW_AHEAD_S, REQUEST_TIMEOUT_MS, RETRY_S, startCloudRenewal, WAKE_GAP_MS } from '../src/client/cloud-renew.js'

const SESSIONS = '/_gate/sessions'
const RENEW = '/_gate/cloud/renew'
const json = (body, status = 200) => Response.json(body, { status })
const session = expires_in => json({ cloud: { workspace: 'workspace-a', expires_in } })
const read = (expires_in, current) => json({ current, cloud: { workspace: 'workspace-a', expires_in } })
function sharedLocks() {
  let tail = Promise.resolve()
  return {
    request(name, fn) {
      const run = tail.then(() => fn())
      tail = run.catch(() => {})
      return run
    },
  }
}
const turns = async () => { await setImmediate(); await setImmediate() }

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

test('a first answer whose body breaks off retries; a body that is not JSON ends discovery', async t => {
  const broken = { status: 200, ok: true, headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.reject(new TypeError('terminated')) }
  const f = fake(t, [broken, session(300)])
  const malformed = fake(t, [new Response('{"cloud":', { headers: { 'content-type': 'application/json' } })])
  await turns()
  assert.deepEqual(f.delays(), [5_000])
  assert.equal(f.window.listeners.size, 3)
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS])
  assert.deepEqual(f.delays(), [210_000])
  assert.deepEqual(malformed.delays(), [])
  assert.equal(malformed.window.listeners.size, 0)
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

test('without a session id, a short first read renews at once, then waits before another POST', async t => {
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

test('a page renews only a session it saw on its previous read', async t => {
  const f = fake(t, [read(60, 'a'), read(30, 'a'), json({}), read(60, 'b'), read(30, 'b'), json({}), read(60, 'c')])
  await setImmediate()
  assert.deepEqual(f.routes(), [SESSIONS])
  assert.deepEqual(f.delays(), [30_000])
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [30_000])
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [30_000])
})

test('a session another tab renewed is not renewed again at once', async t => {
  const f = fake(t, [read(300, 'a'), read(60, 'b'), read(30, 'b'), json({}), read(60, 'c')])
  await setImmediate()
  assert.deepEqual(f.delays(), [210_000])
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS])
  assert.deepEqual(f.delays(), [30_000])
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [30_000])
})

test('a refusal is lifted by a different session inside the renewal window', async t => {
  const f = fake(t, [read(60, 'a'), read(30, 'a'), json({}, 401), read(60, 'b'), read(30, 'b'), json({}), read(60, 'c')])
  await setImmediate()
  assert.deepEqual(f.delays(), [30_000])
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [30_000])
  await f.fire()
  assert.deepEqual(f.routes().slice(-3), [SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [30_000])
})

test('a refusal stops renewal when the same session id is still current', async t => {
  const f = fake(t, [read(60, 'a'), read(30, 'a'), json({}, 401), read(30, 'a')])
  await setImmediate()
  await f.fire()
  assert.deepEqual(f.delays(), [])
  assert.equal(f.document.listeners.size, 0)
  assert.equal(f.window.listeners.size, 0)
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

test('disposal releases the shared lock while a read stalls', async t => {
  const locks = sharedLocks()
  const stalled = fake(t, [new Promise(() => {})], { locks })
  const waiting = fake(t, [session(300)], { locks })
  await turns()
  assert.deepEqual(stalled.routes(), [SESSIONS])
  assert.deepEqual(waiting.routes(), [])
  stalled.dispose()
  await turns()
  assert.deepEqual(waiting.routes(), [SESSIONS])
  assert.deepEqual(waiting.delays(), [210_000])
  assert.deepEqual(stalled.delays(), [])
})

test('a stalled renewal gives up the lock at the deadline and is retried', async t => {
  assert.equal(REQUEST_TIMEOUT_MS, 15_000)
  const locks = sharedLocks()
  const deadlines = []
  const deadline = (fn, ms) => {
    const entry = { fn, ms, cancelled: false }
    deadlines.push(entry)
    return () => { entry.cancelled = true }
  }
  const stalled = fake(t, [session(60), new Promise(() => {}), session(60), json({}), session(300)], { locks, deadline })
  const waiting = fake(t, [session(300)], { locks, deadline })
  await turns()
  assert.deepEqual(stalled.routes(), [SESSIONS, RENEW])
  assert.deepEqual(waiting.routes(), [])
  assert.deepEqual(deadlines.map(({ ms, cancelled }) => [ms, cancelled]), [[15_000, true], [15_000, false]])
  deadlines[1].fn()
  await turns()
  assert.deepEqual(stalled.delays(), [5_000])
  assert.deepEqual(waiting.routes(), [SESSIONS])
  assert.deepEqual(waiting.delays(), [210_000])
  await stalled.fire()
  assert.deepEqual(stalled.routes(), [SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(stalled.delays(), [210_000])
})

test('a renewal answered after the deadline is read again instead of ending on the old cookie', async t => {
  const deadlines = []
  const deadline = (fn, ms) => {
    const entry = { fn, ms, cancelled: false }
    deadlines.push(entry)
    return () => { entry.cancelled = true }
  }
  const post = Promise.withResolvers()
  const f = fake(t, [read(300, 'a'), read(90, 'a'), post.promise, json({}, 401), read(300, 'b'), new Error('offline')], { deadline })
  await turns()
  assert.deepEqual(f.delays(), [210_000])
  const pending = f.fire()
  await turns()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW])
  f.advance(REQUEST_TIMEOUT_MS)
  deadlines.findLast(entry => !entry.cancelled).fn()
  await pending
  assert.deepEqual(f.delays(), [5_000])
  // The old cookie's 401: the renewed cookie has not arrived yet.
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [10_000])
  assert.equal(f.window.listeners.size, 3)
  post.resolve(json({}))
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS, SESSIONS])
  assert.deepEqual(f.delays(), [210_000])
  // Recovered: the next failure backs off from 5 seconds again.
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS, SESSIONS, SESSIONS])
  assert.deepEqual(f.delays(), [5_000])
})

test('a 401 inside the renewal window is read again until the session last seen ends', async t => {
  const waited = fake(t, [read(300, 'a'), json({}, 401), read(300, 'b')])
  const ended = fake(t, [read(300, 'a'), json({}, 401), json({}, 401)])
  const due = fake(t, [read(300, 'a'), json({}, 401)])
  await turns()
  for (const tab of [waited, ended]) {
    tab.advance(15_000)            // the timer ran late: the tab waited for another tab's lock
    await tab.fire()
    assert.deepEqual(tab.delays(), [5_000])
    assert.equal(tab.window.listeners.size, 3)
  }
  await waited.fire()
  assert.deepEqual(waited.routes(), [SESSIONS, SESSIONS, SESSIONS])
  assert.deepEqual(waited.delays(), [210_000])
  ended.advance(70_000)
  await ended.fire()               // the session last seen has ended: stop
  assert.deepEqual(ended.delays(), [])
  assert.equal(ended.window.listeners.size, 0)
  await due.fire()                 // a 401 at a normal check, nothing in flight: stop at once
  assert.deepEqual(due.delays(), [])
  assert.equal(due.window.listeners.size, 0)
})

test('a renewal answered after the session last seen ended starts the stopped page again', async t => {
  const deadlines = []
  const deadline = (fn, ms) => {
    const entry = { fn, ms, cancelled: false }
    deadlines.push(entry)
    return () => { entry.cancelled = true }
  }
  const post = Promise.withResolvers()
  const f = fake(t, [read(30, 'a'), read(15, 'a'), post.promise, json({}, 401), read(300, 'b')], { deadline })
  await turns()
  assert.deepEqual(f.delays(), [15_000])
  const pending = f.fire()
  await turns()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW])
  f.advance(REQUEST_TIMEOUT_MS)
  deadlines.findLast(entry => !entry.cancelled).fn()
  await pending
  assert.deepEqual(f.delays(), [5_000])
  // The old cookie's 401 after the session last seen has ended: the page stops.
  await f.fire()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(f.delays(), [])
  assert.equal(f.document.listeners.size, 0)
  assert.equal(f.window.listeners.size, 0)
  // The renewal's success arrives: one fresh read, no second post, timer and listeners back.
  post.resolve(json({}))
  await turns()
  assert.deepEqual(f.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS, SESSIONS])
  assert.deepEqual(f.delays(), [210_000])
  assert.equal(f.document.listeners.size, 1)
  assert.equal(f.window.listeners.size, 3)
})

test('a disposed page ignores a renewal answered after it stopped or while it waited', async t => {
  const deadlines = []
  const deadline = (fn, ms) => {
    const entry = { fn, ms, cancelled: false }
    deadlines.push(entry)
    return () => { entry.cancelled = true }
  }
  const late = Promise.withResolvers()
  const stopped = fake(t, [read(30, 'a'), read(15, 'a'), late.promise, json({}, 401), read(300, 'b')], { deadline })
  const waiting = Promise.withResolvers()
  const inFlight = fake(t, [session(60), waiting.promise, session(300)])
  await turns()
  const pending = stopped.fire()
  await turns()
  stopped.advance(REQUEST_TIMEOUT_MS)
  deadlines.findLast(entry => !entry.cancelled).fn()
  await pending
  await stopped.fire()
  assert.deepEqual(stopped.delays(), [])
  assert.deepEqual(inFlight.routes(), [SESSIONS, RENEW])
  stopped.dispose()
  inFlight.dispose()
  late.resolve(json({}))
  waiting.resolve(json({}))
  await turns()
  assert.deepEqual(stopped.routes(), [SESSIONS, SESSIONS, RENEW, SESSIONS])
  assert.deepEqual(inFlight.routes(), [SESSIONS, RENEW])
  for (const f of [stopped, inFlight]) {
    assert.deepEqual(f.delays(), [])
    assert.equal(f.document.listeners.size, 0)
    assert.equal(f.window.listeners.size, 0)
  }
})

test('429, 503 and a rejected fetch back off; a 401 stops once the session last seen has ended', async t => {
  assert.deepEqual(RETRY_S, [5, 10, 20, 30])
  const f = fake(t, [session(60), json({}, 429), session(60), json({}, 503), session(60), new Error('offline'),
    session(60), json({}, 429), session(60), json({}, 503), json({}, 401), json({}, 401)])
  await setImmediate()
  for (const delay of [5_000, 10_000, 20_000, 30_000, 30_000, 30_000]) {
    assert.deepEqual(f.delays(), [delay])
    await f.fire()
  }
  assert.deepEqual(f.routes(), [SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS, RENEW, SESSIONS, SESSIONS])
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

test('a wall clock set back cannot push a woken timer past the end', async t => {
  let mono = 0
  const f = fake(t, [session(300)], { mono: () => mono })
  await setImmediate()
  f.advance(100_000); mono += 100_000
  f.advance(-120_000)
  f.window.emit('focus')
  assert.deepEqual(f.delays(), [110_000])
})

test('sleep still wakes on the wall clock when the monotonic clock paused', async t => {
  const f = fake(t, [session(300)], { mono: () => 0 })
  await setImmediate()
  f.advance(150_000)
  f.window.emit('focus')
  assert.deepEqual(f.delays(), [60_000])
})

test('a wall clock set back does not swallow the next wake', async t => {
  let mono = 0
  const f = fake(t, [session(300)], { mono: () => mono })
  await setImmediate()
  f.advance(150_000); mono += 150_000
  f.window.emit('focus')
  f.advance(-120_000); mono += 1_000
  f.window.emit('pageshow')
  assert.deepEqual(f.scheduled, [210_000, 60_000, 59_000])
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
