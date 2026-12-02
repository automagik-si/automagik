// Contracts v2 renewal for an Arca Cloud workspace. The welcome client runs in every
// DSH page, including onboarding. The gate's /_gate/sessions cloud field is its only input.
export const RENEW_AHEAD_S = 90
export const RETRY_S = [5, 10, 20, 30]
export const WAKE_GAP_MS = 10_000

export function nextDelay(expiresIn) {
  return expiresIn > 2 * RENEW_AHEAD_S ? expiresIn - RENEW_AHEAD_S : Math.max(5, Math.floor(expiresIn / 2))
}

export function browserEnv() {
  return {
    fetch: globalThis.fetch?.bind(globalThis),
    now: () => globalThis.Date.now(),
    setTimer: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimer: id => globalThis.clearTimeout(id),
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
  let running
  let timer
  let dueAt = null
  let lastWake = -Infinity
  let retries = 0

  async function read() {
    const response = await env.fetch('/_gate/sessions', {
      credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' },
    })
    if (stopped) return
    if (response.status === 401 || response.status === 403) return null
    const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (!response.ok || type !== 'application/json') throw new NotCloud()
    const body = await response.json().catch(() => { throw new NotCloud() })
    if (stopped) return
    const cloud = body?.cloud
    if (typeof cloud?.workspace !== 'string' || !Number.isSafeInteger(cloud.expires_in)) throw new NotCloud()
    return cloud
  }

  function locked(fn) {
    return env.locks ? env.locks.request('automagik.cloud-renew', fn) : fn()
  }

  function clearTimer() {
    if (timer !== undefined) env.clearTimer(timer)
    timer = undefined
  }

  function stop() {
    stopped = true
    clearTimer()
    dueAt = null
    document?.removeEventListener('visibilitychange', visible)
    for (const event of wakeEvents) window?.removeEventListener(event, wake)
  }

  function schedule(ms) {
    dueAt = env.now() + ms
    timer = env.setTimer(() => step(false), ms)
  }

  function retry() {
    schedule(RETRY_S[Math.min(retries, RETRY_S.length - 1)] * 1000)
    retries++
  }

  function step(first) {
    if (stopped || running) return
    clearTimer()
    dueAt = null
    running = Promise.resolve().then(() => locked(async () => {
      if (stopped) return
      let session
      try {
        session = await read()
        if (stopped) return
      } catch (error) {
        if (stopped) return
        if (first && error instanceof NotCloud) { stop(); return }
        throw error
      }
      if (!session || session.expires_in <= 0) { stop(); return }
      if (session.expires_in > RENEW_AHEAD_S) { schedule(nextDelay(session.expires_in) * 1000); return }

      const response = await env.fetch('/_gate/cloud/renew', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 2, renew: true, workspace: session.workspace }),
      })
      if (stopped) return
      if (response.status === 429 || response.status >= 500) { retry(); return }
      if (response.status === 200) retries = 0
      const current = await read()
      if (stopped) return
      if (current && (response.status === 200 || current.expires_in > RENEW_AHEAD_S)) {
        schedule(nextDelay(current.expires_in) * 1000)
      } else stop()
    })).catch(() => {
      if (!stopped) retry()
    }).finally(() => { running = undefined })
    return running
  }

  function wake() {
    const now = env.now()
    if (stopped || now - lastWake < WAKE_GAP_MS) return
    lastWake = now
    if (dueAt === null || running) return
    if (now >= dueAt) { step(false); return }
    clearTimer()
    timer = env.setTimer(() => step(false), dueAt - now)
  }

  function visible() {
    if (document.visibilityState === 'visible') wake()
  }

  document?.addEventListener('visibilitychange', visible)
  for (const event of wakeEvents) window?.addEventListener(event, wake)
  step(true)
  return stop
}
