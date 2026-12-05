import { join } from 'node:path'
import { inWebHost } from './constants.js'
import { rollbackCapable, supervisorOf, usableStore, writeJsonAtomic } from './self-update.js'
import { newerCheckedCandidate, savedResult } from './self-update-check.js'
import { CHECK_FRESH_MS } from '../shared/self-update.js'
import { isLaneVersion } from './supervisor/reinstall-intent.js'
import { RUNNING, runOf } from './supervisor/records.js'
import { readJson } from './supervisor/store.js'

export const FIRST_LOOK_MS = 60_000
export const LOOK_MS = 15 * 60_000
export const IDLE_POLL_MS = 5000
const CHECK_POLL_MS = 2000
const CHECK_TIMEOUT_MS = 6 * 60_000
const PERSON_IDLE_MS = 60_000

export function readAuto(profileDir) {
  const check = () => usableStore(profileDir)
  const store = check()
  const settings = readJson(check, store, 'auto.json')
  const bad = readJson(check, store, 'bad.json')
  // Supervisors predating bad.json still leave a validated rollback verdict across boots.
  const raw = readJson(check, store, 'state.json')
  const run = runOf(raw, [raw?.bootId].filter(Boolean))
  const release = run?.phase === 'rolledBack' ? run.to : bad?.version === 1 ? bad.release : null
  return { auto: settings?.version !== 1 || settings.auto !== false, skip: isLaneVersion(release) ? release : null }
}

export function idleNow(rt, now) {
  try {
    const agents = rt.ctx.get?.('agents')
    if (agents?.list?.().some(agent => agent.status === 'running')) return false
    const acp = rt.ctx.get?.('acpAgents')
    if (acp) {
      if (typeof acp.loginActivity === 'function') {
        const activity = acp.loginActivity()
        if (activity?.active !== 0 || activity.confirming !== 0) return false
      } else if (acp.loginActive?.() !== 0) return false
    }
    return now() - (rt.lastPersonActivityAt ?? -Infinity) >= PERSON_IDLE_MS &&
      !rt.resumeBootPending?.() && !rt.updateHoldView?.()
  } catch { return false }
}

export function install(rt, { env = process.env, now = Date.now, schedule = setTimeout, cancel = clearTimeout } = {}) {
  if (!inWebHost(env) || !supervisorOf(env) || !rollbackCapable(env)) return
  const profileOf = () => rt.ctx.get?.('profileContext')?.dir
  rt.selfUpdateAutoState = () => readAuto(profileOf())
  rt.selfUpdateAutoSet = auto => {
    const profileDir = profileOf()
    const store = usableStore(profileDir)
    if (!store) throw new Error('The update store is unavailable.')
    writeJsonAtomic(join(store, 'auto.json'), { version: 1, auto }, { profileDir, durable: true })
    return { auto }
  }

  let disposed = false, timer
  const later = (fn, delay) => {
    if (disposed) return
    timer = schedule(async () => {
      try { await fn() } catch { later(look, LOOK_MS) }
    }, delay)
    timer?.unref?.()
  }
  const finish = () => later(look, LOOK_MS)
  const ownsTeam = () => !disposed && rt.holdsLock?.() === true
  const admission = () => {
    if (!ownsTeam() || rt.config?.selfUpdate === false || rt.updateHoldView?.()) return null
    const { auto, skip } = rt.selfUpdateAutoState()
    if (!auto) return null
    const status = rt.selfUpdateStatus()
    if (!status.available || status.problem || RUNNING.has(status.run?.phase) || status.run?.phase === 'manualRecovery') return null
    return { status, skip }
  }

  async function look() {
    if (!admission()) return finish()
    const generation = rt.teamGeneration()
    const until = now() + LOOK_MS
    const stillOwns = () => ownsTeam() && rt.sameTeam(generation)
    const eligible = (check, state) => check?.reinstall !== true && newerCheckedCandidate(check, state.status.current) &&
      check.laneVersion !== state.skip

    const waitForIdle = async (candidate) => {
      const state = stillOwns() && admission()
      if (!state || now() >= until || !eligible(candidate, state)) return finish()
      if (!idleNow(rt, now)) return later(() => waitForIdle(candidate), IDLE_POLL_MS)
      const saved = savedResult(profileOf())
      const age = now() - Date.parse(saved?.checkedAt)
      if (saved?.runId !== candidate.runId || !(age >= 0 && age < CHECK_FRESH_MS)) return check()
      // The hold closes synchronously. The start also checks this binding when it publishes the request.
      await rt.selfUpdateStart(stillOwns, { automatic: true, runId: candidate.runId })
      finish()
    }

    const check = async () => {
      const deadline = Math.min(until, now() + CHECK_TIMEOUT_MS)
      const answer = async value => {
        const state = stillOwns() && admission()
        if (!state || now() >= deadline) return finish()
        if (value?.state === 'checking' && typeof value.runId === 'string') {
          return later(() => answer(rt.selfUpdateCheckResult(value.runId)), CHECK_POLL_MS)
        }
        if (!eligible(value, state)) return finish()
        await waitForIdle(value)
      }
      await answer(await rt.selfUpdateCheck())
    }
    await check()
  }

  later(look, FIRST_LOOK_MS)
  return () => { disposed = true; cancel(timer) }
}
