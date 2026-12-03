import { Worker } from 'node:worker_threads'

const timeouts = { open: 15000, 'list-vaults': 10000, 'list-items': 10000, resolve: 10000 }
const failureCodes = new Set(['auth', 'no-project', 'rate', 'revoked', 'unavailable'])
const fail = code => ({ ok: false, code })
const spawn = (url, options) => new Worker(url, options)

export function createTransport({ state, sdk = '@1password/sdk', timers = globalThis, spawnWorker = spawn }) {
  let active
  let openedGeneration
  const sessions = new Set()
  let starting = Promise.resolve()

  function start(signal) {
    const worker = spawnWorker(new URL('./worker.js', import.meta.url), {
      execArgv: [], env: {}, stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 256 }, workerData: { sdk },
    })
    const pending = new Map()
    const closed = Promise.withResolvers()
    let nextId = 0
    let closingCode
    const session = { signal, request, stop }
    sessions.add(session)
    state.track(closed.promise)

    function settle(id, result) {
      const request = pending.get(id)
      if (!request) return
      pending.delete(id)
      timers.clearTimeout(request.timer)
      request.resolve(result)
    }

    function abort() { void stop('locked') }

    function stop(code) {
      if (closingCode) return closed.promise
      closingCode = code
      signal.removeEventListener('abort', abort)
      for (const id of pending.keys()) settle(id, fail(code))
      void (async () => {
        let joined = false
        try {
          await worker.terminate()
          joined = true
        } catch {
          // Keep the unjoined session registered so a replacement cannot start.
        }
        if (joined) {
          sessions.delete(session)
          if (active === session) active = undefined
        }
        if (code === 'unavailable' && signal === state.signal) void state.invalidate()
        closed.resolve(joined)
      })()
      return closed.promise
    }

    function request(message) {
      if (signal.aborted) return Promise.resolve(fail('locked'))
      if (closingCode) return Promise.resolve(fail(closingCode))
      return new Promise(resolve => {
        const id = ++nextId
        const timer = timers.setTimeout(() => { void stop('unavailable') }, timeouts[message.op])
        pending.set(id, { resolve, timer })
        try {
          worker.postMessage({ id, ...message })
        } catch {
          void stop('unavailable')
        }
      })
    }

    worker.on('message', message => {
      if (signal.aborted || closingCode || !pending.has(message?.id)) return
      const result = message.ok === true
        ? { ok: true, data: message.data }
        : fail(failureCodes.has(message.code) ? message.code : 'unavailable')
      settle(message.id, result)
    })
    worker.on('error', () => { void stop('unavailable') })
    worker.on('exit', () => { void stop('unavailable') })
    signal.addEventListener('abort', abort, { once: true })
    worker.stdout.resume()
    worker.stderr.resume()
    worker.unref()
    if (signal.aborted) abort()
    return session
  }

  async function open(token, { verifyOnly = false, signal = state.signal } = {}) {
    const setup = starting.then(async () => {
      if (state.disposed || signal.aborted || signal !== state.signal) return fail('locked')
      // A different generation may already be current while the old worker is still exiting.
      const old = [...sessions].filter(session => session.signal !== signal)
      const joined = await Promise.all(old.map(session => session.stop('locked')))
      if (state.disposed || signal.aborted || signal !== state.signal) return fail('locked')
      if (!joined.every(Boolean) || (!verifyOnly && openedGeneration === signal)) return fail('unavailable')
      try {
        const session = start(signal)
        if (!verifyOnly) {
          openedGeneration = signal
          active = session
        }
        return { ok: true, session }
      } catch {
        if (signal === state.signal) void state.invalidate()
        return fail('unavailable')
      }
    })
    starting = setup.then(() => {})
    const ready = await setup
    if (!ready.ok) return ready
    const { session } = ready
    try {
      const result = await session.request({ op: 'open', token })
      if (!result.ok) await session.stop('locked')
      return signal.aborted && result.ok ? fail('locked') : result
    } finally {
      if (verifyOnly) await session.stop('locked')
    }
  }

  function call(message, signal) {
    if (!active || signal !== active.signal || signal.aborted) return Promise.resolve(fail('locked'))
    return active.request(message)
  }

  return {
    open,
    listVaults: (signal = state.signal) => call({ op: 'list-vaults' }, signal),
    listItems: (vaultId, signal = state.signal) => call({ op: 'list-items', vaultId }, signal),
    resolve: (reference, signal = state.signal) => call({ op: 'resolve', reference }, signal),
    async cleanup() {
      const joined = await Promise.all([...sessions].map(session => session.stop('locked')))
      return joined.every(Boolean)
    },
  }
}
