// Coordinated session lifecycle hooks (release, unarchive, in-flight await) so
// every module releases per-session runtime state cleanly when a Session is unloaded
// from V8, archived, or retired.

export function install(rt) {
  const { ctx } = rt
  const releasedListeners = new Set()
  const unarchivingListeners = new Set()
  const releasingSessions = new Map()
  const releaseEpoch = new Map()

  const onSessionReleased = (listener) => {
    releasedListeners.add(listener)
    return () => releasedListeners.delete(listener)
  }

  const onSessionUnarchiving = (listener) => {
    unarchivingListeners.add(listener)
    return () => unarchivingListeners.delete(listener)
  }

  const emitSessionReleased = (sessionId, meta = {}) => {
    for (const listener of [...releasedListeners]) {
      try {
        listener(sessionId, meta)
      } catch (error) {
        rt.warn?.('omni-ui: session release listener failed for %s: %s', sessionId, error?.message ?? error)
      }
    }
  }

  const emitSessionUnarchiving = (sessionId, meta = {}) => {
    for (const listener of [...unarchivingListeners]) {
      try {
        listener(sessionId, meta)
      } catch (error) {
        rt.warn?.('omni-ui: session unarchive listener failed for %s: %s', sessionId, error?.message ?? error)
      }
    }
  }

  const releaseSession = async (sessionId, meta = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const inFlight = releasingSessions.get(sessionId)
    if (inFlight !== undefined) return inFlight

    const run = (async () => {
      releaseEpoch.set(sessionId, (releaseEpoch.get(sessionId) ?? 0) + 1)
      let releaseFailed = false
      const releaseError = (label, error) => {
        releaseFailed = true
        rt.warn?.('omni-ui: %s for %s failed: %s', label, sessionId, error?.message ?? error)
      }

      const poolResult = await rt.releasePooledSession?.(sessionId, { reason: meta.reason ?? 'release' })
        .catch((error) => { releaseError('session pool release', error); return undefined })

      if (poolResult !== true) {
        const agents = ctx.get?.('agents')
        const agent = agents?.get?.(sessionId)
        if (agent !== undefined && typeof agents?.dispose === 'function') {
          await agents.dispose(sessionId, { reason: meta.reason ?? 'release' })
            .catch((error) => releaseError('agent dispose', error))
        } else {
          const sessions = ctx.get?.('sessions') ?? ctx.sessions
          const session = sessions?.get?.(sessionId)
          if (session !== undefined) {
            await session.dispose?.({ reason: meta.reason ?? 'release' })
              .catch((error) => releaseError('session dispose', error))
          }
        }
      }

      if (releaseFailed) return false
      emitSessionReleased(sessionId, meta)
      return true
    })().finally(() => {
      releasingSessions.delete(sessionId)
    })

    releasingSessions.set(sessionId, run)
    return run
  }

  const awaitSessionRelease = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return releasingSessions.get(sessionId)
  }

  ctx.effect?.(() => () => {
    releasedListeners.clear()
    unarchivingListeners.clear()
    releasingSessions.clear()
    releaseEpoch.clear()
  }, 'omni-ui: session lifecycle')

  Object.assign(rt, {
    onSessionReleased,
    onSessionUnarchiving,
    emitSessionReleased,
    emitSessionUnarchiving,
    releaseSession,
    awaitSessionRelease,
    sessionReleaseEpoch: id => releaseEpoch.get(id) ?? 0,
  })
}
