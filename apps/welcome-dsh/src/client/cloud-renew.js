// Contracts v2 renewal for an Arca Cloud workspace. The welcome client runs in every
// DSH page, including onboarding. The gate's /_gate/sessions cloud field is its only input.
export const RENEW_AHEAD_S = 90
export const RETRY_S = [5, 10, 20, 30]
export const WAKE_GAP_MS = 10_000
export const REQUEST_TIMEOUT_MS = 15_000

export function nextDelay(expiresIn) {
  return expiresIn > 2 * RENEW_AHEAD_S ? expiresIn - RENEW_AHEAD_S : Math.max(1, Math.floor(expiresIn / 2))
}

export function browserEnv() {
  return {
    fetch: globalThis.fetch?.bind(globalThis),
    now: () => globalThis.Date.now(),
    // Monotonic time, so a wall clock set back cannot push a woken timer past the end.
    mono: () => globalThis.performance?.now?.(),
    setTimer: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimer: id => globalThis.clearTimeout(id),
    // The page's own deadline for one gate request; returns its cancel.
    deadline: (fn, ms) => {
      const id = globalThis.setTimeout(fn, ms)
      return () => globalThis.clearTimeout(id)
    },
    location: globalThis.location,
    document: globalThis.document,
    window: globalThis.window,
    locks: globalThis.navigator?.locks,
  }
}

class NotCloud extends Error {}

export function startCloudRenewal(env = browserEnv()) {
  if (env.location?.protocol !== 'https:' || !env.fetch) return () => {}

  const { document, window } = env
  const wakeEvents = ['focus', 'online', 'pageshow']
  let stopped = false
  // Set only by the page's own disposer: nothing ever starts a disposed page again.
  let disposed = false
  // A late successful renewal answer that came while a step was running.
  let reconcile = false
  let running
  let timer
  let dueAt = null
  let lastWake = -Infinity
  let retries = 0
  let identified = false
  let refused = false
  let dueMono = null
  let lastId
  // The end of the session the last read saw, on both clocks.
  let endAt = null
  let endMono = null
  const waiting = new Set()

  async function readOnce() {
    const response = await env.fetch('/_gate/sessions', {
      credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' },
    })
    if (stopped) return
    if (response.status === 401 || response.status === 403) return null
    if (response.status === 429 || response.status >= 500) throw new Error('Gate unavailable')
    const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (!response.ok || type !== 'application/json') throw new NotCloud()
    // Only a body that is not JSON is a non-Cloud answer; a body that breaks off is a network error.
    const body = await response.json().catch(error => { throw error?.name === 'SyntaxError' ? new NotCloud() : error })
    if (stopped) return
    const cloud = body?.cloud
    if (typeof cloud?.workspace !== 'string' || !Number.isSafeInteger(cloud.expires_in)) throw new NotCloud()
    identified = true
    return { workspace: cloud.workspace, expires_in: cloud.expires_in, id: typeof body.current === 'string' ? body.current : undefined }
  }

  // The page stops waiting for a gate request after REQUEST_TIMEOUT_MS, or at once when it is
  // disposed, so a stalled request never holds the shared lock. That counts as a transient
  // error; the browser still applies any answer, and its cookie, that arrives later.
  function bounded(promise) {
    return new Promise((resolve, reject) => {
      let cancel
      const give = () => { waiting.delete(give); cancel?.(); reject(new Error('Gate request abandoned')) }
      waiting.add(give)
      cancel = env.deadline?.(give, REQUEST_TIMEOUT_MS)
      promise.then(resolve, reject).finally(() => { waiting.delete(give); cancel?.() })
    })
  }
  const read = () => bounded(readOnce())

  function locked(fn) {
    return env.locks ? env.locks.request('automagik.cloud-renew', fn) : fn()
  }

  function clearTimer() {
    if (timer !== undefined) env.clearTimer(timer)
    timer = undefined
  }

  function remaining(at, atMono) {
    const mono = env.mono?.()
    return atMono !== null && Number.isFinite(mono) ? Math.min(at - env.now(), atMono - mono) : at - env.now()
  }

  function stop() {
    stopped = true
    for (const give of [...waiting]) give()
    clearTimer()
    dueAt = null
    dueMono = null
    document?.removeEventListener('visibilitychange', visible)
    for (const event of wakeEvents) window?.removeEventListener(event, wake)
  }

  function dispose() {
    disposed = true
    reconcile = false
    stop()
  }

  // This page's own renewal answered 200 after the page stopped waiting for it, and the page
  // has stopped since: read again. The new session's id differs from the one last seen, so
  // that read waits for its normal schedule and never posts at once.
  function revive() {
    stopped = false
    retries = 0
    listen()
    step()
  }

  function schedule(ms) {
    dueAt = env.now() + ms
    const mono = env.mono?.()
    dueMono = Number.isFinite(mono) ? mono + ms : null
    timer = env.setTimer(() => step(), ms)
  }

  function retry() {
    schedule(RETRY_S[Math.min(retries, RETRY_S.length - 1)] * 1000)
    retries++
  }

  // After a read: stop, wait, or let the caller renew now. The page renews only a session it
  // also saw on its previous read: a different one was just issued, by another tab's renewal
  // or an Open. A refused renewal is never posted again for the same session; a different
  // session, or one with more than RENEW_AHEAD_S left, lifts the refusal and restarts the
  // backoff. The old cookie's 401 can come before a renewal's new cookie does (an answer this
  // page stopped waiting for, or another tab's): inside the renewal window, until the session
  // last seen ends, read again.
  function settle(session) {
    if (!session) {
      const left = endAt === null ? 0 : remaining(endAt, endMono)
      if (left > 0 && left < RENEW_AHEAD_S * 1000) { retry(); return false }
      stop(); return false
    }
    if (session.expires_in <= 0) { stop(); return false }
    const mono = env.mono?.()
    endAt = env.now() + session.expires_in * 1000
    endMono = Number.isFinite(mono) ? mono + session.expires_in * 1000 : null
    const seen = session.id === undefined || session.id === lastId
    lastId = session.id
    if (!seen || session.expires_in > RENEW_AHEAD_S) {
      refused = false
      retries = 0
      schedule(nextDelay(session.expires_in) * 1000)
      return false
    }
    if (refused) { stop(); return false }
    return true
  }

  function step() {
    if (stopped || running) return
    clearTimer()
    dueAt = null; dueMono = null
    running = Promise.resolve().then(() => locked(async () => {
      if (stopped) return
      let session
      try {
        session = await read()
      } catch (error) {
        if (stopped) return
        // Discovery ends only on a definitive answer: until one Cloud read succeeded, a non-Cloud
        // answer stops; a network error, 429 or 5xx retries.
        if (error instanceof NotCloud && !identified) { stop(); return }
        throw error
      }
      if (stopped || !settle(session)) return

      const pending = env.fetch('/_gate/cloud/renew', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 2, renew: true, workspace: session.workspace }),
      })
      let response
      try {
        response = await bounded(pending)
      } catch (error) {
        // The browser still stores a late answer's cookie. A late success on a page that has
        // stopped meanwhile is reconciled with a fresh read (a running step finishes first).
        if (!disposed) {
          pending.then(late => {
            if (disposed || late?.status !== 200) return
            if (running) { reconcile = true; return }
            if (stopped) revive()
          }, () => {})
        }
        throw error
      }
      if (stopped) return
      if (response.status === 429 || response.status >= 500) { retry(); return }
      if (response.status === 200) retries = 0
      else refused = true
      const current = await read()
      if (stopped) return
      if (settle(current)) schedule(nextDelay(current.expires_in) * 1000)
    })).catch(() => {
      if (!stopped) retry()
    }).finally(() => {
      running = undefined
      if (reconcile) {
        reconcile = false
        if (stopped && !disposed) revive()
      }
    })
    return running
  }

  function wake() {
    const now = env.now()
    if (stopped) return
    // A wall clock set back never swallows a wake.
    if (now >= lastWake && now - lastWake < WAKE_GAP_MS) return
    lastWake = now
    if (dueAt === null || running) return
    const mono = env.mono?.()
    const left = dueMono !== null && Number.isFinite(mono) ? Math.min(dueAt - now, dueMono - mono) : dueAt - now
    if (left <= 0) { step(); return }
    clearTimer()
    timer = env.setTimer(() => step(), left)
  }

  function visible() {
    if (document.visibilityState === 'visible') wake()
  }

  function listen() {
    document?.addEventListener('visibilitychange', visible)
    for (const event of wakeEvents) window?.addEventListener(event, wake)
  }

  listen()
  step()
  return dispose
}
