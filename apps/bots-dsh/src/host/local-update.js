// A service-user request must go through the running team's admission hold.
// No URLs, executable paths, keys or credentials come from the caller.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { existsSync, unlinkSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { isId, RUNNING } from './supervisor/records.js'
import { isLaneVersion } from './supervisor/release.js'
import { directory, readJson, storeDirOf, usableStore, writeBytesAtomic } from './supervisor/store.js'

const publish = (file, value) => writeBytesAtomic(file, JSON.stringify(value), { exclusive: true, durable: true })
const refused = reason => ({ started: false, reason })
const busy = state => RUNNING.has(state?.phase) || state?.phase === 'manualRecovery'
const resultFile = nonce => `local-result-${nonce}.json`

export async function requestLocal(profileDir, version, id = randomUUID()) {
  if (!isId(id) || !isLaneVersion(version)) return refused('Invalid request ID or release version')
  const check = () => usableStore(profileDir)
  const store = check()
  const read = file => readJson(check, store, file)
  const bootId = read('supervisor.json')?.bootId
  if (!store || !isId(bootId)) return refused('No supervisor')
  if (busy(read('state.json'))) return refused('Update in progress or recovery required')
  const slot = join(store, 'local-request.json')
  const request = { id, version, bootId, nonce: randomUUID(), expires: Date.now() + 120_000 }
  try {
    publish(slot, request)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return refused('Another update request is pending')
  }
  while (Date.now() < request.expires) {
    const file = resultFile(request.nonce)
    const reply = read(file)
    if (reply?.nonce === request.nonce && reply.id === id) {
      unlinkSync(join(store, file))
      return reply.result
    }
    await wait(200)
  }
  return refused('Request timed out. Check the supervisor state before retrying')
}

export async function admitLocal(rt, profileDir, bootId) {
  const check = () => usableStore(profileDir)
  const store = check()
  if (!store) return
  const request = readJson(check, store, 'local-request.json')
  if (request === undefined) return
  const { id, version, expires, nonce } = request ?? {}
  if (!isId(nonce) || readJson(check, store, resultFile(nonce)) !== undefined) {
    unlinkSync(join(store, 'local-request.json'))
    return
  }
  const valid = () => request?.bootId === bootId && Number.isSafeInteger(expires) && Date.now() < expires
  const answer = async () => {
    if (!isId(id) || !isLaneVersion(version) || !valid()) return refused('Expired or invalid update request')
    const history = directory(join(store, 'local-requests'))
    try { publish(join(history, id), { version }) } catch (error) {
      if (error.code !== 'EEXIST') throw error
      return refused('Duplicate update request')
    }
    if (busy(rt.selfUpdateStatus().run) || rt.updateHold.closed) return refused('Update already in progress')
    let result = await rt.selfUpdateCheck()
    while (valid() && result.state === 'checking' && result.runId) {
      await wait(200)
      result = rt.selfUpdateCheckResult(result.runId)
    }
    if (!valid() || result.state !== 'available' || result.laneVersion !== version || result.reinstall) {
      return refused(result.reason ?? 'Requested version is not a newer verified lane release')
    }
    return rt.selfUpdateStart(undefined, { automatic: true, runId: result.runId, localId: id })
  }
  const result = await answer().catch(() => refused('Update check failed'))
  if (check() !== store) return
  publish(join(store, resultFile(nonce)), { id, nonce, result })
  unlinkSync(join(store, 'local-request.json'))
}

export function pollLocal(rt, profileOf, bootId) {
  let active = false
  const timer = setInterval(async () => {
    const profile = profileOf()
    const store = storeDirOf(profile)
    if (active || !store || !existsSync(join(store, 'local-request.json')) || !rt.holdsLock?.()) return
    active = true
    try { await admitLocal(rt, profile, bootId) } catch { rt.warn?.('Local update request unavailable') }
    finally { active = false }
  }, 500)
  timer.unref()
  return () => clearInterval(timer)
}

if (import.meta.main) {
  const result = process.argv.length === 5
    ? await requestLocal(...process.argv.slice(2))
    : refused('Expected PROFILE_DIRECTORY VERSION REQUEST_ID')
  console.log(result.started ? `Update requested: ${result.requestId}` : `Update refused: ${result.reason}`)
  if (!result.started) process.exitCode = 1
}
