// Signing in to Automagik Alex from the team (client/alex-card.js). @automagik/alex-dsh provides the
// `alex` service with an Automagik ID device-code login and an API-key path; this module runs both
// host-side for the card's owner endpoints (channel.js, alex-login-*) and for connect_alex (tools.js).
//   start: the host calls startDeviceLogin, keeps the device code in this closure only, and answers
//          the page with the verification link and the user code; completeDeviceLogin then polls and
//          saves the key itself, and the attempt's state follows it.
//   key:   a pasted key goes from the card's masked field to connectApiKey and nowhere else.
// The device code and the key never reach a view, a tool result or a log line: every answer is built
// from fixed fields here, and every failure is told by its code in this module's own words, never by
// the service's message (which may carry what the gateway said).
import { randomUUID } from 'node:crypto'
import { refusal } from './refusal.js'

export const NOT_INSTALLED = 'Automagik Alex is not installed. Install it from the plugin market, then sign in.'
const KEY_MAX = 4096
// Finished attempts a page may still ask about, oldest dropped first.
const KEPT = 8

// Each failure the alex service names by code, as the card shows it.
const FAILURES = new Map([
  ['alex/device-expired', ['expired', 'The sign-in code expired. Start again.']],
  ['alex/device-denied', ['denied', 'The sign-in was declined on Automagik ID.']],
  ['alex/device-cancelled', ['cancelled', 'The sign-in was cancelled.']],
  ['alex/device-network-error', ['failed', 'Could not reach Automagik ID. Check the connection and try again.']],
  ['alex/device-timeout', ['failed', 'Could not reach Automagik ID. Check the connection and try again.']],
  ['alex/readonly-credential', ['failed', 'The Alex key is set outside Automagik and cannot be replaced here.']],
  ['alex/unavailable', ['failed', 'This DSH cannot save the Alex key here.']],
])
const FAILED = 'Sign-in with Automagik ID did not complete. Try again.'
const KEY_FAILURES = new Map([
  ['alex/invalid-api-key', 'The key was refused. Paste only the key and try again.'],
  ['alex/readonly-credential', 'The Alex key is set outside Automagik and cannot be replaced here.'],
  ['alex/unavailable', 'This DSH cannot save the Alex key here.'],
])
const KEY_FAILED = 'The key could not be saved. Try again.'

// A code is logged only when it has the service's own shape: never free text.
const safeCode = error => (typeof error?.code === 'string' && /^alex\/[a-z-]{1,40}$/.test(error.code) ? error.code : 'error')
const linkOf = value => {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined
  } catch { return undefined }
}
const userCodeOf = value => (typeof value === 'string' && /^[A-Za-z0-9-]{1,32}$/.test(value.trim()) ? value.trim() : undefined)

export function install(rt) {
  const service = () => {
    try { return rt.ctx.get('alex') ?? undefined } catch { return undefined }
  }
  const attempts = new Map()
  let live

  const connectedNow = async alex => {
    try { return (await alex.status())?.keyConfigured === true } catch { return false }
  }

  // The page's view of one attempt: fixed fields only.
  const view = (attempt, connected) => ({
    available: true,
    connected,
    attemptId: attempt.id,
    state: attempt.state,
    ...(attempt.state === 'waiting' ? { userCode: attempt.userCode, verificationUri: attempt.verificationUri, expiresAt: attempt.expiresAt } : {}),
    ...(attempt.error === undefined ? {} : { error: attempt.error }),
  })

  const keep = (attempt) => {
    attempts.set(attempt.id, attempt)
    while (attempts.size > KEPT) attempts.delete(attempts.keys().next().value)
  }

  const finish = (attempt, state, error) => {
    if (attempt.state !== 'waiting') return
    attempt.state = state
    attempt.error = error
    attempt.controller = undefined
    if (live === attempt) live = undefined
  }

  async function status({ attemptId } = {}) {
    const alex = service()
    if (alex === undefined) return { available: false, connected: false }
    const connected = await connectedNow(alex)
    const attempt = typeof attemptId === 'string' ? attempts.get(attemptId) : live
    if (attempt !== undefined) return view(attempt, connected)
    return { available: true, connected }
  }

  async function start() {
    const alex = service()
    if (alex === undefined) throw refusal(NOT_INSTALLED)
    const connected = await connectedNow(alex)
    if (connected) return { available: true, connected: true, state: 'connected' }
    if (live?.state === 'waiting') return view(live, false)
    let begun
    try { begun = await alex.startDeviceLogin() } catch (error) {
      rt.warn('ds-bot: Automagik ID sign-in did not start (%s)', safeCode(error))
      throw refusal(FAILURES.get(error?.code)?.[1] ?? 'Could not start the sign-in with Automagik ID. Try again.')
    }
    // Another view may have started one while this one waited for the gateway.
    if (live?.state === 'waiting') return view(live, false)
    const deviceCode = begun?.deviceCode
    const verificationUri = linkOf(begun?.verificationUriComplete) ?? linkOf(begun?.verificationUri)
    const userCode = userCodeOf(begun?.userCode)
    if (typeof deviceCode !== 'string' || deviceCode === '' || verificationUri === undefined || userCode === undefined) {
      rt.warn('ds-bot: Automagik ID sign-in answered without a usable link or code')
      throw refusal('Automagik ID did not answer as expected. Try again.')
    }
    const controller = new AbortController()
    const attempt = {
      id: randomUUID(), state: 'waiting', userCode, verificationUri, controller,
      expiresAt: Number.isFinite(begun.expiresAt) ? begun.expiresAt : undefined,
    }
    keep(attempt)
    live = attempt
    let polling
    try {
      polling = Promise.resolve(alex.completeDeviceLogin({
        deviceCode, intervalSec: begun.intervalSec, expiresInSec: begun.expiresInSec, signal: controller.signal,
      }))
    } catch (error) { polling = Promise.reject(error) }
    polling.then(() => finish(attempt, 'connected'), (error) => {
      if (attempt.state !== 'waiting') return
      const [state, text] = FAILURES.get(error?.code) ?? ['failed', FAILED]
      if (state === 'failed') rt.warn('ds-bot: Automagik ID sign-in failed (%s)', safeCode(error))
      finish(attempt, state, state === 'cancelled' ? undefined : text)
    })
    return view(attempt, false)
  }

  async function cancel({ attemptId } = {}) {
    const alex = service()
    if (alex === undefined) return { available: false, connected: false }
    const attempt = typeof attemptId === 'string' ? attempts.get(attemptId) : live
    if (attempt === undefined) return status()
    if (attempt.state === 'waiting') {
      const { controller } = attempt
      finish(attempt, 'cancelled')
      controller?.abort()
    }
    return view(attempt, await connectedNow(alex))
  }

  async function key({ apiKey } = {}) {
    const alex = service()
    if (alex === undefined) throw refusal(NOT_INSTALLED)
    const text = typeof apiKey === 'string' ? apiKey.trim() : ''
    if (text === '' || text.length > KEY_MAX) throw refusal('Enter your Automagik Alex API key.')
    try { await alex.connectApiKey(text) } catch (error) {
      rt.warn('ds-bot: the Alex API key was not saved (%s)', safeCode(error))
      throw refusal(KEY_FAILURES.get(error?.code) ?? KEY_FAILED)
    }
    // A key ends any sign-in still waiting.
    if (live?.state === 'waiting') {
      const { controller } = live
      finish(live, 'cancelled')
      controller?.abort()
    }
    return { available: true, connected: true, state: 'connected' }
  }

  const actions = {
    'alex-login-status': status,
    'alex-login-start': start,
    'alex-login-cancel': cancel,
    'alex-login-key': key,
  }
  Object.assign(rt, { alexLoginActions: actions, alexLoginStatus: status })
  return () => {
    for (const attempt of attempts.values()) attempt.controller?.abort()
    attempts.clear()
    live = undefined
  }
}
