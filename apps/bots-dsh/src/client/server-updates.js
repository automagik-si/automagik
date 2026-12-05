const FORCE_KEY = 'omni-ui:server-force'
const CHECK_TIMEOUT = 6 * 60_000
const RUN_TIMEOUT = 15 * 60_000
const RUNNING = new Set(['checking', 'downloading', 'verifying', 'staging', 'switching', 'restarting', 'health', 'rollingBack'])
const RESTARTING = new Set(['restarting', 'health', 'rollingBack'])
const IMAGE_VERSION = /^\d+\.\d+\.\d+$/
const defaultStorage = () => { try { return globalThis.localStorage } catch { return null } }
const refused = reason => ({ code: 'server-refused', params: { reason } })
const runVerdict = run => ({ code: 'server-run', params: { run } })

function forceBlock(status, checked) {
  if (status?.problem) return refused('store-invalid')
  if (status?.run?.phase === 'manualRecovery') return runVerdict(status.run)
  if (RUNNING.has(status?.run?.phase)) return refused('update-running')
  if (status?.available !== true) return refused(status?.reason)
  if (status.startEnabled !== true) return refused('self-update-off')
  if (status.rollback !== true) return refused('rollback-missing')
  if (checked && status.forceRefusal !== null) return refused(status.forceRefusal)
  return null
}

export function createServerUpdates({ call, updates, rollback, storage = defaultStorage(), now = Date.now,
  timers = globalThis, open = url => globalThis.open?.(url, '_blank', 'noopener') }) {
  const owner = updates === 'owner'
  const listeners = new Set()
  const wait = ms => new Promise(resolve => timers.setTimeout(resolve, ms))
  const request = (endpoint, payload, ms = 10_000) => call(endpoint, payload, AbortSignal.timeout(ms))
  let info, status, force, reason, refreshing, flow, timer, checking = false, resumed = false
  const changes = () => owner && status?.check?.newer === true
    ? (status.check.plugins ?? []).filter(change => info?.plugins?.some(plugin => plugin.name === change.name)) : []
  const imageVersion = () => info?.image?.state === 'newer' ? info.image.latest : null
  const presentation = () => ({
    app: checking ? { phase: 'checking' } : imageVersion() ? { phase: 'available', version: imageVersion() } : { phase: 'idle' },
    plugins: owner ? { phase: RUNNING.has(status?.run?.phase) ? 'installing' : changes().length ? 'ready' : 'idle',
      changes: changes(), auto: rollback && info?.update?.auto !== false } : null,
    force,
  })
  const publish = () => { for (const listener of listeners) listener(presentation()) }
  const say = (phase, detail) => { force = { phase, ...detail }; publish() }
  const readStatus = async () => { status = await request('self-update-status'); return status }
  const readInfo = async fresh => { info = await request('app-versions', fresh ? { fresh: true } : undefined) }
  const refresh = () => (refreshing ??= Promise.allSettled([readInfo(), ...(owner ? [readStatus()] : [])])
    .then(() => { publish(); return presentation() }).finally(() => { refreshing = undefined }))

  async function checkPlugins(reinstall = false) {
    const due = now() + CHECK_TIMEOUT
    const start = () => request('self-update-check', reinstall ? { reinstall: true } : undefined)
    let result = await start()
    while (result?.state === 'checking' && now() < due) {
      await wait(2000)
      // A check in the other mode can be in flight without an ID for this request.
      result = typeof result.runId === 'string' ? await request('self-update-check-result', { runId: result.runId }) : await start()
    }
    return result?.state === 'checking' ? { reason: 'check-timeout' } : result
  }

  async function watch({ requestId, at }, onRun) {
    while (now() - at < RUN_TIMEOUT) {
      const latest = await readStatus().catch(() => null)
      const run = latest?.run
      if (run?.requestId === requestId) {
        onRun?.(run)
        if (!RUNNING.has(run.phase)) return run
      }
      publish()
      await wait(5000)
    }
    return null
  }

  function remember(record) {
    try {
      if (record) storage?.setItem(FORCE_KEY, JSON.stringify(record))
      else storage?.removeItem(FORCE_KEY)
    } catch { /* Site storage can be unavailable. */ }
  }
  const remembered = () => {
    try { return JSON.parse(storage?.getItem(FORCE_KEY) ?? 'null') } catch { return null }
  }

  async function finishForce(record) {
    say('installing')
    const run = await watch(record, next => {
      if (RESTARTING.has(next.phase) && force?.phase !== 'restarting') say('restarting')
    })
    if (remembered()?.requestId === record.requestId) remember(null)
    if (run?.phase === 'healthy') say('done', { code: 'updated' })
    else if (run?.phase === 'rolledBack') say('failed', { code: 'plugins-rolled-back' })
    else say('failed', run ? runVerdict(run) : { code: 'restart-failed' })
  }

  const once = work => (flow ??= Promise.resolve().then(work).finally(() => { flow = undefined }))
  const resume = () => {
    if (!owner || resumed) return
    resumed = true
    const record = remembered()
    const age = now() - record?.at
    if (typeof record?.requestId === 'string' && age >= 0 && age < RUN_TIMEOUT) {
      void once(() => finishForce(record))
    }
  }

  const schedulePoll = delay => {
    if (listeners.size && timer === undefined) timer = timers.setTimeout(poll, delay)
  }
  const poll = async () => {
    timer = undefined
    if (!flow) await refresh()
    schedulePoll(flow || RUNNING.has(status?.run?.phase) ? 5000 : 60_000)
  }
  const bridge = {
    server: true,
    status: () => { resume(); return refresh() },
    subscribe(listener) {
      listeners.add(listener)
      if (owner) schedulePoll(5000)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) { timers.clearTimeout(timer); timer = undefined }
      }
    },
    async versions() {
      if (!info) await refresh()
      if (!info) return null
      const skip = info.update?.skip
      return {
        app: info.app ?? info.plugins.find(plugin => plugin.name === '@automagik/bots-dsh')?.version,
        dsh: info.dsh, am: info.am, herdrCore: info.herdrCore, revision: info.revision, image: info.app,
        plugins: info.plugins, updates: updates !== 'off', latest: Object.fromEntries(changes().map(({ name, to }) => [name, to])),
        reason: reason ?? (owner && skip && status?.check?.laneVersion === skip ? { code: 'trial-failed', params: { version: skip } }
          : owner && status?.check?.state === 'refused' ? { code: 'invalid-lane' } : null),
      }
    },
  }
  if (!owner) return bridge
  return Object.assign(bridge, {
    check: () => once(async () => {
      checking = true
      reason = null
      publish()
      try {
        await Promise.all([checkPlugins(), readInfo(true)])
        await readStatus()
      } catch { reason = { code: 'check-failed' } }
      finally { checking = false; publish() }
    }),
    async open() {
      const version = imageVersion()
      if (IMAGE_VERSION.test(version)) open(`https://github.com/automagik-si/automagik/releases/tag/v${version}`)
    },
    applyPlugins: () => once(async () => {
      reason = null
      checking = true
      publish()
      try {
        const check = await checkPlugins()
        if (check?.state === 'current') return
        if (check?.state !== 'available') { reason = refused(check?.reason); return }
        const result = await request('self-update-start', undefined, 30_000)
        if (!result?.started) { reason = refused(result?.reason); return }
        checking = false
        const run = await watch({ requestId: result.requestId, at: now() })
        if (run?.phase !== 'healthy') reason = run ? runVerdict(run) : { code: 'check-failed' }
      } catch { reason = { code: 'check-failed' } }
      finally { checking = false; await refresh() }
    }),
    ...(rollback ? { async setAutoApply(auto) {
      await request('self-update-auto', { auto })
      await refresh()
    } } : {}),
    force: () => once(async () => {
      say('stopping')
      try {
        const before = await readStatus()
        const blocked = forceBlock(before, false)
        if (blocked) return say('failed', blocked)
        say('checking')
        const check = await checkPlugins(before.reinstall === true)
        if (check?.state === 'current') return say('done', { code: 'up-to-date' })
        if (check?.state !== 'available' || typeof check.runId !== 'string') return say('failed', refused(check?.reason))
        const after = await readStatus()
        if (check.reinstall === true && after?.reinstall !== true) return say('failed', refused('reinstall-unsupported'))
        const refusal = forceBlock(after, true)
        if (refusal) return say('failed', refusal)
        const result = await request('self-update-start', { force: true, runId: check.runId, reinstall: check.reinstall === true }, 30_000)
        if (!result?.started) return say('failed', refused(result?.reason))
        const record = { requestId: result.requestId, at: now() }
        remember(record)
        await finishForce(record)
      } catch { say('failed', { code: 'restart-failed' }) }
      finally { void refresh() }
    }),
  })
}
