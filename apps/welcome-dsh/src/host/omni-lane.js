// Omni's signed release lane (omni-lane/README.md in Omni's repository): channels.json and its
// detached signature on Omni's rolling `omni-lane` GitHub release. It names each release's
// package (automagik-omni-<v>.tgz, the `npm pack` of Omni's CLI) with its URL, size and sha256,
// so the welcome installs Omni from that package instead of from the npm registry.
//
// - Only `releases/download` URLs are read, never api.github.com.
// - The signature (ed25519 over the exact bytes, base64) is checked against the key this plugin
//   pins (publisher-keys.json's `omni`, a copy of Omni's plugin-lane/keys.json) before the bytes
//   are parsed.
// - A lane whose `sequence` is lower than the last one accepted here is refused (the record is
//   <AUTOMAGIK_HOME>/welcome/omni-lane.json).
// - A lane that does not answer, or that does not list the version, leaves the caller on its
//   npm path, with a notice. Anything that answers and does not verify is an error, with no
//   fallback: a signature that does not match, a malformed or older lane, a package whose bytes
//   are not the ones the lane names.
//
// OMNI_RELEASE_CHANNELS_URL, Omni's own switch for a mirror (https, or http on loopback), names
// another lane URL; the pinned key still has to sign it.
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { tarballDir } from './release-lane.js'

const PUBLISHER_KEYS = JSON.parse(readFileSync(new URL('./publisher-keys.json', import.meta.url), 'utf8'))
export const OMNI_LANE_KEYS = Object.freeze(PUBLISHER_KEYS.omni.map(key => Object.freeze({ ...key })))
export const OMNI_LANE_URL = 'https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json'
const VERSION = /^\d+\.\d{6}\.\d+(?:-[0-9A-Za-z.]+)?$/
const SHA256 = /^[0-9a-f]{64}$/
const COMMIT = /^[0-9a-f]{40}$/
const MAX_LANE = 2 * 1024 * 1024
const MAX_SIGNATURE = 4 * 1024
export const MAX_PACKAGE = 256 * 1024 * 1024
const REQUEST_MS = 5000
const RETRY_MS = 2000
const CACHE_MS = 60_000
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

const sha256Of = bytes => createHash('sha256').update(bytes).digest('hex')
// Something answered and did not verify: an error, never a reason to try npm.
export const laneRefusal = message => Object.assign(new Error(message), { code: 'omni-ai/refused', next: 'retry', lane: 'invalid' })
// Nothing answered: the caller stays on its npm path.
const unreachable = message => Object.assign(new Error(message), { lane: 'unreachable' })
export const laneUnreachable = error => error?.lane === 'unreachable'

function allowedUrl(value) {
  const url = URL.parse(String(value ?? '').trim())
  if (!url || url.username || url.password || url.hash) return null
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) ? url : null
}

/** The lane to read: OMNI_RELEASE_CHANNELS_URL when it is https (or http on loopback), else Omni's. */
export function laneUrlOf(env = process.env) {
  return (env.OMNI_RELEASE_CHANNELS_URL?.trim() && allowedUrl(env.OMNI_RELEASE_CHANNELS_URL)?.href) || OMNI_LANE_URL
}

/**
 * The lane in `bytes`, when `signature` (base64, detached ed25519 over exactly those bytes) is
 * one of `keys`'. The signature is checked first; only signed bytes are parsed. Throws a refusal.
 */
export function verifyOmniLane(bytes, signature, keys = OMNI_LANE_KEYS) {
  const data = Buffer.from(bytes)
  const sig = Buffer.from(String(signature).trim(), 'base64')
  const signer = keys.find((key) => {
    try { return verify(null, data, createPublicKey(key.publicKey), sig) } catch { return false }
  })
  if (!signer) throw laneRefusal("Omni's release lane does not match its signature.")
  let lane
  try { lane = JSON.parse(data.toString('utf8')) } catch { throw laneRefusal("Omni's release lane is not JSON.") }
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!object(lane) || lane.schemaVersion !== 1 || lane.publisher !== 'omni' || lane.kind !== 'omni-channels'
    || lane.keyId !== signer.keyId || !Number.isSafeInteger(lane.sequence) || lane.sequence < 0
    || !object(lane.channels) || !Array.isArray(lane.releases)) {
    throw laneRefusal("Omni's release lane is not a channels manifest this Automagik reads.")
  }
  return lane
}

/**
 * The lane's package for `version`: `{ version, commit, name, url, sha256, size }`, or null when
 * the lane does not list that version. A listed entry that is malformed is a refusal.
 */
export function laneRelease(lane, version) {
  const entry = lane?.releases?.find(release => release?.version === version)
  if (!entry) return null
  const pkg = entry.package
  const url = allowedUrl(pkg?.url)
  if (typeof version !== 'string' || !VERSION.test(version) || pkg?.name !== `automagik-omni-${version}.tgz`
    || !url || typeof pkg.sha256 !== 'string' || !SHA256.test(pkg.sha256)
    || !Number.isSafeInteger(pkg.size) || pkg.size <= 0 || pkg.size > MAX_PACKAGE) {
    throw laneRefusal(`Omni's release lane lists ${version} without a package this Automagik can check.`)
  }
  const commit = typeof entry.commit === 'string' && COMMIT.test(entry.commit) ? entry.commit : null
  return { version, commit, name: pkg.name, url: url.href, sha256: pkg.sha256, size: pkg.size }
}

const recordOf = env => join(dirname(tarballDir(env)), 'omni-lane.json')

function lastSequence(env) {
  let text
  try { text = readFileSync(recordOf(env), 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw laneRefusal("Could not read the record of Omni's release lane: " + error.message)
  }
  try {
    const { sequence } = JSON.parse(text)
    if (Number.isSafeInteger(sequence)) return sequence
  } catch {}
  throw laneRefusal("The record of Omni's release lane is damaged: " + recordOf(env) + '. Remove it to read the lane again.')
}

function recordSequence(env, sequence) {
  const file = recordOf(env)
  const part = `${file}.${randomUUID()}.part`
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(part, JSON.stringify({ sequence }) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(part, file)
  } finally {
    rmSync(part, { force: true })
  }
}

async function readCapped(response, max) {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw unreachable('HTTP ' + response.status)
  }
  const reader = response.body.getReader()
  const parts = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(parts, size)
      size += value.byteLength
      if (size > max) throw laneRefusal("Omni's release lane answered with more than it can be.")
      parts.push(value)
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/**
 * Reads Omni's lane: `read(signal)` resolves to `{ state: 'ok', lane, url }` or
 * `{ state: 'unreachable', url, error }`, and throws a refusal when it answers and does not verify
 * (once more after `retryMs`, for the seconds while the lane's two files are replaced). Answers
 * are kept for a minute; concurrent callers share one read.
 */
export function createOmniLane({
  fetch = globalThis.fetch, env = process.env, keys = OMNI_LANE_KEYS, now = Date.now,
  requestMs = REQUEST_MS, retryMs = RETRY_MS, wait = sleep,
} = {}) {
  let known = null
  let inFlight = null
  const url = laneUrlOf(env)

  async function once(signal) {
    const get = async (target, max) => {
      const request = AbortSignal.any([signal, AbortSignal.timeout(requestMs)])
      let response
      try { response = await fetch(target, { signal: request, redirect: 'follow' }) } catch (error) {
        signal.throwIfAborted()
        throw unreachable(error?.message ?? String(error))
      }
      try { return await readCapped(response, max) } catch (error) {
        signal.throwIfAborted()
        if (error?.lane) throw error
        throw unreachable(error?.message ?? String(error))
      }
    }
    const [bytes, signature] = await Promise.all([get(url, MAX_LANE), get(url + '.sig', MAX_SIGNATURE)])
    return verifyOmniLane(bytes, signature.toString('utf8'), keys)
  }

  async function fresh(signal) {
    let lane
    try {
      try { lane = await once(signal) } catch (error) {
        if (error?.lane !== 'invalid' || !(retryMs >= 0)) throw error
        await wait(retryMs, undefined, { signal })
        lane = await once(signal)
      }
    } catch (error) {
      signal.throwIfAborted()
      if (laneUnreachable(error)) return { state: 'unreachable', url, error: error.message }
      throw error
    }
    const last = lastSequence(env)
    if (last !== null && lane.sequence < last) {
      throw laneRefusal(`Omni's release lane is older (sequence ${lane.sequence}) than the one already taken here (${last}).`)
    }
    if (last === null || lane.sequence > last) recordSequence(env, lane.sequence)
    return { state: 'ok', lane, url }
  }

  // The shared read runs on its own deadline, so one caller giving up never ends another's.
  async function read(signal) {
    signal?.throwIfAborted()
    if (known && now() < known.until) {
      if (known.error) throw known.error
      return known.value
    }
    inFlight ??= fresh(AbortSignal.timeout(requestMs * 2 + retryMs + 1000)).then((value) => {
      known = { value, until: now() + CACHE_MS }
      return value
    }, (error) => {
      if (error?.lane === 'invalid') known = { error, until: now() + CACHE_MS }
      throw error
    }).finally(() => { inFlight = null })
    if (!signal) return inFlight
    let listener
    try {
      return await Promise.race([inFlight, new Promise((_, reject) => {
        listener = () => reject(signal.reason)
        signal.addEventListener('abort', listener, { once: true })
      })])
    } finally {
      signal.removeEventListener('abort', listener)
    }
  }

  /**
   * Where `version` installs from: `{ lane: 'listed', release }`, `{ lane: 'unlisted' }` or
   * `{ lane: 'unreachable' }`. Throws a refusal when the lane does not verify.
   */
  async function find(version, signal) {
    const answer = await read(signal)
    if (answer.state !== 'ok') return { lane: 'unreachable' }
    const release = laneRelease(answer.lane, version)
    return release ? { lane: 'listed', release } : { lane: 'unlisted' }
  }

  return { read, find, url }
}

function regular(path) {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw laneRefusal('Unsafe Omni package path: ' + path)
    return stat
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/** Where a release package is kept in `dir`, as Omni's CLI, plugin and install.sh keep it. */
export const packagePathOf = (dir, release) => join(dir, release.name)

/**
 * The release's package in `dir` (`<name>` and `<name>.sha256`), kept or downloaded, once its
 * bytes match the lane's size and sha256; resolves to its path. A download that does not answer
 * throws an error `laneUnreachable` accepts; bytes that do not match throw a refusal, and
 * nothing is kept.
 */
export async function ensureOmniPackage(release, { dir, fetch = globalThis.fetch, signal }) {
  const target = packagePathOf(dir, release)
  const checksum = target + '.sha256'
  const line = `${release.sha256}  ${release.name}\n`
  const kept = regular(target)
  if (kept?.size === release.size) {
    let recorded = null
    try { recorded = regular(checksum) && readFileSync(checksum, 'utf8').split(/\s+/)[0] } catch {}
    if (recorded === release.sha256 && sha256Of(readFileSync(target)) === release.sha256) return target
  }
  let response
  try { response = await fetch(release.url, { signal, redirect: 'follow' }) } catch (error) {
    signal?.throwIfAborted()
    throw unreachable(`Could not download ${release.name}: ${error?.message ?? error}`)
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw unreachable(`Could not download ${release.name}: HTTP ${response.status}`)
  }
  const reader = response.body.getReader()
  const parts = []
  let size = 0
  try {
    for (;;) {
      let chunk
      try { chunk = await reader.read() } catch (error) {
        signal?.throwIfAborted()
        throw unreachable(`The download of ${release.name} stopped: ${error?.message ?? error}`)
      }
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > release.size) throw laneRefusal(`${release.name} is larger than Omni's release lane says. Nothing was installed.`)
      parts.push(chunk.value)
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const bytes = Buffer.concat(parts, size)
  if (bytes.length !== release.size || sha256Of(bytes) !== release.sha256) {
    throw laneRefusal(`${release.name} does not match Omni's signed release lane. Nothing was installed.`)
  }
  signal?.throwIfAborted()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const [path, body] of [[target, bytes], [checksum, line]]) {
    const part = `${path}.${randomUUID()}.part`
    try {
      writeFileSync(part, body, { flag: 'wx', mode: 0o600 })
      renameSync(part, path)
    } finally {
      rmSync(part, { force: true })
    }
  }
  return target
}
