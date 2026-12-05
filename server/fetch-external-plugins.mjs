#!/usr/bin/env node
// Fetch external DSH plugins bundled in the server image from their signed release lanes:
//
//   - Omni plugin lane: @automagik/omni-channels-dsh, @automagik/omni-canvas-dsh
//   - Genie plugin lane: @automagik/genie-dsh
//
// Every lane manifest is verified with its publisher's pinned Ed25519 public key
// (apps/welcome-dsh/src/host/publisher-keys.json) before parsing, and every tarball is
// checked against the signed manifest's exact size, sha256 and sha512 integrity before
// it is written into `out` under its canonical vendor filename.
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseVersion } from './profile-state.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const DEFAULT_KEYS_PATH = join(REPO, 'apps', 'welcome-dsh', 'src', 'host', 'publisher-keys.json')

export const EXTERNAL_LANES = Object.freeze([
  Object.freeze({
    publisher: 'omni',
    laneUrl: 'https://github.com/automagik-si/omni/releases/download/plugin-lane/lane.json',
    plugins: Object.freeze(['@automagik/omni-channels-dsh', '@automagik/omni-canvas-dsh']),
  }),
  Object.freeze({
    publisher: 'genie',
    laneUrl: 'https://raw.githubusercontent.com/automagik-si/genie/lane/lane.json',
    plugins: Object.freeze(['@automagik/genie-dsh']),
  }),
])

const SCHEMA_VERSION = 1
const MAX_LANE_BYTES = 2 * 1024 * 1024
const MAX_SIG_BYTES = 4 * 1024
const MAX_TARBALL_BYTES = 64 * 1024 * 1024
const SHA256 = /^[0-9a-f]{64}$/

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex')
const integrityOf = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`
export const vendorFileFor = (name, version) => `automagik-${name.split('/')[1]}-${version}.tgz`

export function loadPublisherKeys(file = DEFAULT_KEYS_PATH) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function allowedHttpsUrl(value) {
  let url
  try { url = new URL(String(value ?? '').trim()) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null
  return url.href
}

/** Verify a detached base64 Ed25519 signature over the exact lane bytes before JSON parsing. */
export function verifyExternalLane(bytes, signature, { publisher, keys }) {
  const data = Buffer.from(bytes)
  const sig = Buffer.from(String(signature).trim(), 'base64')
  const list = Array.isArray(keys) ? keys : []
  const signer = list.find((entry) => {
    try { return verify(null, data, createPublicKey(entry.publicKey), sig) } catch { return false }
  })
  if (!signer) throw new Error(`${publisher} plugin lane signature does not match any pinned key`)
  let lane
  try { lane = JSON.parse(data.toString('utf8')) } catch { throw new Error(`${publisher} plugin lane is not valid JSON`) }
  if (!lane || typeof lane !== 'object' || Array.isArray(lane)) throw new Error(`${publisher} plugin lane is malformed`)
  if (lane.schemaVersion !== SCHEMA_VERSION) throw new Error(`${publisher} plugin lane schema ${lane.schemaVersion} is unsupported`)
  if (lane.publisher !== publisher) throw new Error(`${publisher} plugin lane publisher ${lane.publisher} mismatch`)
  if (lane.keyId !== signer.keyId) throw new Error(`${publisher} plugin lane keyId ${lane.keyId} does not match signer ${signer.keyId}`)
  if (!Array.isArray(lane.plugins)) throw new Error(`${publisher} plugin lane lists no plugins`)
  return lane
}

async function downloadBytes(fetchImpl, url, { maxBytes, timeout, attempts, retryDelay, delay }) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(timeout) })
      if (!response.ok) {
        const retryable = response.status >= 500
        const err = Object.assign(new Error(`${url}: HTTP ${response.status}`), { retryable })
        if (!retryable) throw err
        throw err
      }
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.byteLength > maxBytes) throw Object.assign(new Error(`${url}: exceeds ${maxBytes} bytes`), { retryable: false })
      return bytes
    } catch (error) {
      if (error?.retryable === false) throw error
      lastError = error
      if (attempt < attempts) await delay(retryDelay * attempt)
    }
  }
  throw lastError
}

/**
 * Fetch and cryptographically verify every bundled external plugin from its signed release lane,
 * writing verified tarballs into `out` under canonical `automagik-<name>-<version>.tgz` names.
 */
export async function fetchExternalPlugins({
  out,
  lanes = EXTERNAL_LANES,
  publisherKeys = loadPublisherKeys(),
  fetch: fetchImpl = globalThis.fetch,
  log = console.log,
  timeout = 120_000,
  attempts = 3,
  retryDelay = 500,
  delay = (ms) => new Promise((done) => setTimeout(done, ms)),
}) {
  const retry = { timeout, attempts: Math.max(1, attempts), retryDelay, delay }
  const verified = []
  for (const spec of lanes) {
    const keys = publisherKeys?.[spec.publisher]
    if (!Array.isArray(keys) || keys.length === 0) {
      throw new Error(`no pinned publisher keys for ${spec.publisher}`)
    }
    const laneBytes = await downloadBytes(fetchImpl, spec.laneUrl, { ...retry, maxBytes: MAX_LANE_BYTES })
    const sigBytes = await downloadBytes(fetchImpl, `${spec.laneUrl}.sig`, { ...retry, maxBytes: MAX_SIG_BYTES })
    const lane = verifyExternalLane(laneBytes, sigBytes.toString('utf8'), { publisher: spec.publisher, keys })
    for (const name of spec.plugins) {
      const entry = lane.plugins.find((plugin) => plugin?.name === name)
      if (!entry) throw new Error(`${spec.publisher} plugin lane lists no ${name}`)
      if (!releaseVersion(entry.version)) throw new Error(`${name}: invalid lane version ${entry.version}`)
      const url = allowedHttpsUrl(entry.url)
      if (!url) throw new Error(`${name}: lane tarball URL must be https without credentials`)
      if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) {
        throw new Error(`${name}: lane entry lacks a valid sha256`)
      }
      if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > MAX_TARBALL_BYTES) {
        throw new Error(`${name}: lane entry has invalid size ${entry.size}`)
      }
      const bytes = await downloadBytes(fetchImpl, url, { ...retry, maxBytes: MAX_TARBALL_BYTES })
      if (bytes.byteLength !== entry.size) {
        throw new Error(`${name}: ${bytes.byteLength} bytes, not the lane's ${entry.size}`)
      }
      const digest = sha256Of(bytes)
      if (digest !== entry.sha256) throw new Error(`${name}: sha256 does not match signed lane`)
      if (integrityOf(bytes) !== entry.integrity) {
        throw new Error(`${name}: sha512 integrity does not match signed lane`)
      }
      const file = vendorFileFor(name, entry.version)
      verified.push({ name, version: entry.version, file, size: bytes.byteLength, sha256: digest, bytes })
      log(`${name} ${entry.version} verified from ${spec.publisher} signed lane (${bytes.byteLength} bytes)`)
    }
  }
  mkdirSync(out, { recursive: true })
  const plugins = {}
  for (const item of verified) {
    writeFileSync(join(out, item.file), item.bytes, { mode: 0o644 })
    plugins[item.name] = { file: item.file, version: item.version, size: item.size, sha256: item.sha256 }
  }
  return { plugins }
}
