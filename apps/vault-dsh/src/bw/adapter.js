import { classifySync, envelope, isAuthFailure, supportedVersion } from './classify.js'
import { guid, itemFields } from './fields.js'
import { runBw, tracing } from './run.js'
import { bitwardenAccount, loginBitwarden, sessionKey } from './connect.js'
import { createLifecycle, untilAbort } from '../lifecycle.js'

const fail = code => ({ ok: false, code })
const unavailable = () => new Error('The vault did not answer.')
const validConnection = value => typeof value === 'string' && value.length > 0
const validField = field => ['login.username', 'login.password', 'notes'].includes(field)
  || (typeof field === 'string' && field.startsWith('field:') && field.length > 6 && field.length <= 512)
const isoDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const timeouts = { version: 5000, status: 10000, sync: 10000, get: 10000, list: 10000, unlock: 30000, lock: 5000, logout: 10000 }

function raw(result) {
  if (result.failure === undefined && result.code === 0 && result.stderr === '') return result.stdout.replace(/\r?\n$/, '')
}

export function createVault({ idleLockMinutes = 5 } = {}, { run = runBw, timers = globalThis, managed = false } = {}) {
  let needsLock = false
  let pinnedVersion
  const lifetime = createLifecycle({ idleLockMinutes, timers, run, timeouts, cleanup })
  const { child, invalidate, finish, lock: lockSession, lifecycle, reads, renewIdle } = lifetime

  async function cleanup() {
    if (!needsLock) return true
    const result = await run(['lock'], { timeout: timeouts.lock })
    if (result.failure !== undefined || result.code !== 0) return false
    needsLock = false
    return true
  }

  async function version(signal) {
    if (pinnedVersion !== undefined) {
      // The cached answer holds only for the CLI file it came from.
      if (run.identity?.() === pinnedVersion.identity) return { ok: true, value: pinnedVersion.value }
      pinnedVersion = undefined
      return fail('version')
    }
    const identity = run.identity?.()
    const result = await child(['--version'], 'version', signal, { response: false })
    if (result.failure !== undefined) return fail(result.failure)
    const value = raw(result)
    if (!supportedVersion(value)) return fail('version')
    if (managed && run.identity?.() === identity) pinnedVersion = { value, identity }
    return { ok: true, value }
  }

  async function cliStatus(signal) {
    const result = await child(['status'], 'status', signal, { session: lifetime.credential })
    if (result.failure !== undefined) return fail(result.failure)
    const answer = envelope(result)
    if (isAuthFailure(answer)) return fail('auth')
    const data = answer?.data?.template
    const state = data?.status
    if (!['unlocked', 'locked', 'unauthenticated'].includes(state)) return fail('unavailable')
    const lastSync = typeof data.lastSync === 'string' && isoDate.test(data.lastSync) ? Date.parse(data.lastSync) : NaN
    return {
      ok: true, state: state === 'unlocked' && lifetime.credential === undefined ? 'locked' : state,
      ...(Number.isFinite(lastSync) ? { lastSync } : {}),
      ...(managed ? { account: bitwardenAccount(result) } : {}),
    }
  }

  function login(options = {}) {
    if (!managed || lifetime.disposed || options.signal?.aborted) return Promise.resolve(fail('locked'))
    const closing = invalidate()
    const signal = options.signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, options.signal])
    return lifecycle(async () => {
      await closing
      if (signal.aborted) return fail('locked')
      let account
      const answer = await loginBitwarden({ ...options, signal }, async (args, limits) => {
        const result = await child(args, 'unlock', signal, { ...limits, review: options.review })
        account = result.account
        return result
      })
      if (!answer.ok || signal.aborted || account === undefined) return answer.ok ? fail('locked') : answer
      needsLock = true
      lifetime.set(answer.session, account.identity)
      return { ok: true }
    })
  }

  function signout(options = {}) {
    if (!managed || lifetime.disposed) return Promise.resolve(fail('locked'))
    const closing = invalidate()
    const signal = lifetime.signal
    return lifecycle(async () => {
      await closing
      if (signal.aborted) return fail('locked')
      const result = await child(['logout'], 'logout', signal, { review: options.review })
      needsLock = false
      return result.failure === undefined ? { ok: true } : fail('unavailable')
    })
  }

  async function status() {
    const deadline = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, deadline.signal])
    const timer = timers.setTimeout(() => deadline.abort(), 12000)
    const probe = async () => {
      if (lifetime.disposed) return undefined
      const checked = await version(signal)
      if (signal.aborted) return undefined
      if (!checked.ok) {
        if (checked.code === 'version') void lockSession()
        return undefined
      }
      const result = await cliStatus(signal)
      if (signal.aborted) return undefined
      if (!result.ok) {
        if (result.code === 'auth') void lockSession()
        return undefined
      }
      const { ok, ...answer } = result
      if (answer.state !== 'unlocked' && lifetime.credential !== undefined) void lockSession()
      return answer
    }
    try {
      const answer = await untilAbort(probe(), deadline.signal, undefined)
      if (answer === undefined) throw unavailable()
      return answer
    } finally {
      timers.clearTimeout(timer)
    }
  }

  function unlock({ password, connection: label, signal: caller } = {}) {
    if (!validConnection(label) || typeof password !== 'string' || password.length === 0 || password.includes('\0')) {
      return Promise.resolve(fail('refused'))
    }
    const withCaller = signal => caller === undefined ? signal : AbortSignal.any([signal, caller])
    const requested = lifetime.signal
    return lifecycle(async () => {
      let current = requested
      let signal = withCaller(current)
      if (lifetime.disposed || signal.aborted) return fail('locked')
      if (tracing()) return fail('refused')
      const checked = await version(signal)
      if (signal.aborted) return fail('locked')
      if (!checked.ok) {
        await finish(invalidate())
        return fail(checked.code === 'version' ? 'version' : 'unavailable')
      }
      if (managed && (await cliStatus(signal)).account?.identity !== label) return fail('refused')
      if (needsLock) {
        const switchConnection = label !== lifetime.connection
        const closing = invalidate()
        current = lifetime.signal
        signal = withCaller(current)
        if (switchConnection && !await finish(closing)) return fail('unlock')
        await closing
        if (signal.aborted) return fail('locked')
      }
      if (tracing()) return fail('refused')
      needsLock = true
      const result = await child(['unlock', '--raw', '--passwordenv', 'BW_PASSWORD'], 'unlock', signal, { password, response: false })
      password = undefined
      if (signal.aborted) {
        if (!current.aborted) await finish(invalidate())
        return fail('locked')
      }
      const key = sessionKey(result)
      if (key === undefined) {
        await finish(invalidate())
        return fail(result.failure === 'refused' ? 'refused' : 'unlock')
      }
      lifetime.set(key, label)
      return { ok: true }
    }).finally(() => { password = undefined })
  }

  const failedChild = result => fail(result.failure === 'refused' ? 'refused' : 'unavailable')
  async function read(ref, { signal: caller, fresh = false } = {}) {
    if (ref?.provider !== 'bitwarden' || !validConnection(ref.connection) || !guid(ref.item)) return fail('refused')
    if (lifetime.credential === undefined) return fail('locked')
    if (ref.connection !== lifetime.connection) return fail('refused')
    if (!validField(ref.field)) return fail('field')
    const id = ref.item.toLowerCase()
    const selector = ref.field
    const current = lifetime.signal
    const signal = caller === undefined ? current : AbortSignal.any([current, caller])
    const cancelled = () => fail(current.aborted ? 'locked' : 'refused')
    const work = async () => {
      if (signal.aborted) return cancelled()
      const checked = await version(signal)
      if (signal.aborted) return cancelled()
      if (!checked.ok) {
        await lockSession()
        return fail(checked.code === 'version' ? 'version' : 'unavailable')
      }
      const before = await cliStatus(signal)
      if (signal.aborted) return cancelled()
      if (before.code === 'auth') {
        await lockSession()
        return fail('auth')
      }
      if (!before.ok) return failedChild({ failure: before.code })
      if (before.state !== 'unlocked') {
        await lockSession()
        return fail('locked')
      }
      if (managed && before.account?.identity !== lifetime.connection) return fail('refused')
      const sync = await child(['sync', '--force'], 'sync', signal, { session: lifetime.credential })
      if (signal.aborted) return cancelled()
      const freshness = classifySync(checked.value, sync)
      if (freshness !== 'ok' && freshness !== 'stale-network') {
        await lockSession()
        return fail(freshness === 'auth' ? 'auth' : 'refused')
      }
      if (fresh && freshness !== 'ok') return fail('stale')
      const definitive = answer => fresh ? { ...answer, fresh: true } : answer
      const got = await child(['get', 'item', id], 'get', signal, { session: lifetime.credential })
      if (signal.aborted) return cancelled()
      const result = envelope(got)
      if (isAuthFailure(result)) {
        await lockSession()
        return fail('auth')
      }
      if (result?.message === 'Not found.') return definitive(fail('revoked'))
      const item = result?.data
      if (!guid(item?.id) || item.id.toLowerCase() !== id) return failedChild(got)
      if (item.deletedDate != null) return definitive(fail('revoked'))
      const value = itemFields(item).get(selector)
      if (value === undefined) return definitive(fail('field'))
      return freshness === 'stale-network' ? { ok: true, value, stale: true } : definitive({ ok: true, value })
    }
    // Race the user's cancellation only. A refusal that itself locks the session
    // still reports its original reason after the lock finishes.
    const job = reads(work)
    const answer = await (caller === undefined ? job : untilAbort(job, caller, undefined))
    if (answer === undefined || ((answer.ok || answer.fresh === true) && signal.aborted)) return cancelled()
    if (answer.ok) renewIdle()
    return answer
  }

  async function listItems({ connection: label, search = '' } = {}) {
    if (lifetime.credential === undefined) return fail('locked')
    if (label !== lifetime.connection || typeof search !== 'string' || search.includes('\0')) return fail('refused')
    const signal = lifetime.signal
    const checked = await version(signal)
    if (signal.aborted) return fail('locked')
    if (!checked.ok) {
      await lockSession()
      return fail(checked.code === 'version' ? 'version' : 'unavailable')
    }
    const args = ['list', 'items', ...(search ? ['--search=' + search] : [])]
    const result = await child(args, 'list', signal, { session: lifetime.credential })
    if (signal.aborted) return fail('locked')
    const answer = envelope(result)
    if (isAuthFailure(answer)) {
      await lockSession()
      return fail('auth')
    }
    const list = answer?.data
    if (list?.object !== 'list' || !Array.isArray(list.data)) return failedChild(result)
    const items = []
    for (const item of list.data) {
      if (!guid(item?.id) || item.deletedDate != null || typeof item.name !== 'string' || item.name === '') continue
      const fields = [...itemFields(item).keys()]
      if (fields.length === 0) continue
      items.push({ id: item.id.toLowerCase(), name: item.name, fields })
      if (items.length === 50) break
    }
    return { ok: true, items }
  }

  return {
    version: 1, managed, status, unlock, login, signout, async lock() { await lockSession() }, read, listItems,
    retire: lockSession, get connection() { return lifetime.connection },
    get identity() { return managed ? lifetime.connection : undefined },
    prepareQuit: lifetime.dispose, dispose: lifetime.dispose,
  }
}
